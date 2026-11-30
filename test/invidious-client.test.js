import test from "node:test";
import assert from "node:assert/strict";
import { InvidiousPlaybackClient, parseYouTubePlaylistInput, parseYouTubeVideoInput } from "../src/invidious/client.js";

function response(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

class FakePlayer extends EventTarget {
  constructor() {
    super();
    this.paused = true;
    this.ended = false;
    this.currentTime = 0;
    this.duration = 0;
    this.src = "";
    this.attributes = new Map();
  }
  pause() { this.paused = true; }
  load() { this.currentTime = 0; }
  async play() { this.paused = false; }
  removeAttribute(name) { this.attributes.delete(name); this.src = ""; }
}

test("parses YouTube playlist URLs, IDs, and video links", () => {
  assert.deepEqual(parseYouTubePlaylistInput("PL1234567890"), { id: "PL1234567890" });
  assert.deepEqual(parseYouTubePlaylistInput("https://www.youtube.com/playlist?list=PL1234567890"), { id: "PL1234567890" });
  assert.deepEqual(parseYouTubePlaylistInput("https://www.youtube.com/watch?v=abcdefghijk&list=PL1234567890"), { id: "PL1234567890" });
  assert.deepEqual(parseYouTubeVideoInput("abcdefghijk"), { id: "abcdefghijk" });
  assert.deepEqual(parseYouTubeVideoInput("https://youtu.be/abcdefghijk"), { id: "abcdefghijk" });
});

test("loads every public playlist page and normalizes stable video identifiers", async () => {
  const player = new FakePlayer();
  const requests = [];
  const client = new InvidiousPlaybackClient({
    baseUrl: "https://invidious.example.test",
    player,
    fetchImpl: async url => {
      requests.push(String(url));
      const page = Number(new URL(url).searchParams.get("page"));
      return response({
        title: "Playlist",
        videoCount: 101,
        videos: page === 1
          ? Array.from({ length: 100 }, (_, index) => ({ videoId: "abcdefghijk", title: "Track " + index, author: "Artist", lengthSeconds: 180 }))
          : [{ videoId: "lmnopqrstuv", title: "Last", author: "Artist", lengthSeconds: 200 }]
      });
    },
    logger: { error() {} }
  });
  client.playlistId = "PL1234567890";
  assert.equal((await client.getPlaylistItems()).length, 101);
  assert.equal(requests.length, 2);
  assert.equal(client.playlistTracks[0].uri, "youtube:video:abcdefghijk");
  assert.equal(client.playlistTracks[100].durationMs, 200000);
});

test("resolves a direct video URL without searching", async () => {
  const player = new FakePlayer();
  const calls = [];
  const client = new InvidiousPlaybackClient({
    baseUrl: "https://invidious.example.test",
    player,
    fetchImpl: async url => {
      calls.push(String(url));
      return response({
        videoId: "abcdefghijk",
        title: "Song",
        author: "Artist",
        lengthSeconds: 180,
        adaptiveFormats: [{ itag: "140", type: "audio/mp4; codecs=mp4a.40.2" }]
      });
    },
    logger: { error() {} }
  });
  const track = await client.resolveTrack("https://www.youtube.com/watch?v=abcdefghijk");
  assert.equal(track.uri, "youtube:video:abcdefghijk");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/api\/v1\/videos\/abcdefghijk/);
});

test("selects an audio-only stream and proxies it through Invidious latest_version", async () => {
  const player = new FakePlayer();
  const client = new InvidiousPlaybackClient({
    baseUrl: "https://invidious.example.test",
    player,
    fetchImpl: async () => response({
      videoId: "abcdefghijk",
      title: "Song",
      author: "Artist",
      lengthSeconds: 180,
      adaptiveFormats: [
        { itag: "251", type: "audio/webm; codecs=opus" },
        { itag: "140", type: "audio/mp4; codecs=mp4a.40.2" }
      ]
    }),
    logger: { error() {} }
  });
  await client.playTrack("youtube:video:abcdefghijk");
  assert.equal(player.paused, false);
  assert.match(player.src, /\/latest_version\?/);
  assert.equal(new URL(player.src).searchParams.get("itag"), "140");
  assert.equal(new URL(player.src).searchParams.get("local"), "true");
});

test("reports unavailable videos and invalid playlist URLs clearly", async () => {
  const client = new InvidiousPlaybackClient({
    baseUrl: "https://invidious.example.test",
    player: new FakePlayer(),
    fetchImpl: async () => response({ error: "Video unavailable" }, 404),
    logger: { error() {} }
  });
  await assert.rejects(client.resolveTrack("abcdefghijk"), /Invidious API/);
  assert.throws(() => parseYouTubePlaylistInput("https://example.com/not-a-playlist"), /Only YouTube/);
});


test("search skips unavailable videos and returns the first playable result", async () => {
  const player = new FakePlayer();
  const client = new InvidiousPlaybackClient({
    baseUrl: "https://invidious.example.test",
    player,
    fetchImpl: async url => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/search")) {
        return response([
          { type: "video", videoId: "abcdefghijk", title: "Blocked", author: "Artist", lengthSeconds: 180 },
          { type: "video", videoId: "lmnopqrstuv", title: "Playable", author: "Artist", lengthSeconds: 180 }
        ]);
      }
      if (parsed.pathname.endsWith("/abcdefghijk")) return response({ error: "Unavailable" }, 404);
      return response({
        videoId: "lmnopqrstuv", title: "Playable", author: "Artist", lengthSeconds: 180,
        adaptiveFormats: [{ itag: "140", type: "audio/mp4; codecs=mp4a.40.2" }]
      });
    },
    logger: { warn() {}, error() {} }
  });
  const track = await client.resolveTrack("Song by Artist");
  assert.equal(track.uri, "youtube:video:lmnopqrstuv");
  assert.equal(track.name, "Playable");
});

test("playlist playback skips unavailable entries without losing playlist order", async () => {
  const player = new FakePlayer();
  const client = new InvidiousPlaybackClient({
    baseUrl: "https://invidious.example.test",
    player,
    fetchImpl: async url => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/abcdefghijk")) return response({ error: "Unavailable" }, 404);
      return response({
        videoId: "lmnopqrstuv", title: "Playable", author: "Artist", lengthSeconds: 180,
        adaptiveFormats: [{ itag: "140", type: "audio/mp4; codecs=mp4a.40.2" }]
      });
    },
    logger: { warn() {}, error() {} }
  });
  client.playlistId = "PL1234567890";
  client.playlistUri = "invidious:playlist:PL1234567890";
  client.playlistTracks = [
    { id: "abcdefghijk", uri: "youtube:video:abcdefghijk", name: "Unavailable", durationMs: 180000 },
    { id: "lmnopqrstuv", uri: "youtube:video:lmnopqrstuv", name: "Playable", durationMs: 180000 }
  ];
  await client.startPlaylist();
  assert.equal(client.currentIndex, 1);
  assert.equal((await client.getPlaybackState()).item.uri, "youtube:video:lmnopqrstuv");
});


test("moderator skip advances past unavailable playlist videos", async () => {
  const player = new FakePlayer();
  const client = new InvidiousPlaybackClient({
    baseUrl: "https://invidious.example.test",
    player,
    fetchImpl: async url => {
      const id = new URL(url).pathname.split("/").pop();
      if (id === "lmnopqrstuv") return response({ error: "Unavailable" }, 404);
      return response({
        videoId: id, title: "Playable " + id, author: "Artist", lengthSeconds: 180,
        adaptiveFormats: [{ itag: "140", type: "audio/mp4; codecs=mp4a.40.2" }]
      });
    },
    logger: { warn() {}, error() {}, info() {} }
  });
  client.playlistId = "PL1234567890";
  client.playlistUri = "invidious:playlist:PL1234567890";
  client.playlistTracks = [
    { id: "abcdefghijk", uri: "youtube:video:abcdefghijk", name: "First", durationMs: 180000 },
    { id: "lmnopqrstuv", uri: "youtube:video:lmnopqrstuv", name: "Unavailable", durationMs: 180000 },
    { id: "123456789ab", uri: "youtube:video:123456789ab", name: "Third", durationMs: 180000 }
  ];
  await client.startPlaylist();
  assert.equal(client.currentIndex, 0);
  await client.skipToNext();
  assert.equal(client.currentIndex, 2);
  assert.equal((await client.getPlaybackState()).item.uri, "youtube:video:123456789ab");
});
