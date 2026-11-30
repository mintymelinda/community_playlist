const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{10,80}$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"]);

export function parseYouTubeVideoInput(input) {
  const value = String(input || "").trim();
  if (!value) return null;
  if (VIDEO_ID.test(value)) return { id: value };

  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host)) return null;

  let id = "";
  if (host === "youtu.be" || host === "www.youtu.be") {
    id = url.pathname.split("/").filter(Boolean)[0] || "";
  } else if (url.pathname === "/watch") {
    id = url.searchParams.get("v") || "";
  } else {
    const [kind, candidate] = url.pathname.split("/").filter(Boolean);
    if (["shorts", "embed", "live", "v"].includes(String(kind || "").toLowerCase())) id = candidate || "";
  }
  if (!VIDEO_ID.test(id)) throw new Error("Only YouTube video IDs and video links are supported.");
  return { id };
}

export function parseYouTubePlaylistInput(input) {
  const value = String(input || "").trim();
  if (!value) throw new Error("A YouTube playlist URL or ID is required.");
  if (PLAYLIST_ID.test(value) && !/^https?:/i.test(value)) return { id: value };

  let url;
  try { url = new URL(value); } catch {
    throw new Error("Enter a YouTube playlist URL or playlist ID.");
  }
  if (!YOUTUBE_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error("Only YouTube playlist URLs are supported.");
  }
  const id = url.searchParams.get("list") || "";
  if (!PLAYLIST_ID.test(id)) throw new Error("The YouTube URL does not contain a valid playlist ID.");
  return { id };
}

function normalizeVideo(video) {
  if (!video?.videoId || !VIDEO_ID.test(video.videoId)) return null;
  return {
    id: video.videoId,
    uri: "youtube:video:" + video.videoId,
    name: String(video.title || "Unknown video"),
    artists: [String(video.author || "Unknown channel")],
    durationMs: Math.max(0, Number(video.lengthSeconds) || 0) * 1000,
    duration_ms: Math.max(0, Number(video.lengthSeconds) || 0) * 1000,
    isrc: null
  };
}

function videoIdFromUri(uri) {
  const match = String(uri || "").match(/^youtube:video:([A-Za-z0-9_-]{11})$/);
  return match?.[1] || "";
}

export class InvidiousPlaybackClient {
  constructor({ baseUrl, player, fetchImpl = globalThis.fetch.bind(globalThis), timeoutMs = 15000, logger = console, onPlaylistIndex = () => {}, onPlaybackError = () => {} }) {
    const value = String(baseUrl || "").trim();
    if (!value) throw new Error("INVIDIOUS_BASE_URL is required.");
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(parsed.hostname)) {
      throw new Error("The Invidious endpoint must use HTTPS.");
    }
    this.baseUrl = parsed.href.replace(/\/+$/, "");
    this.player = player;
    this.fetch = fetchImpl;
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 15000);
    this.logger = logger;
    this.onPlaylistIndex = onPlaylistIndex;
    this.onPlaybackError = onPlaybackError;
    this.playlistId = "";
    this.playlistUri = "";
    this.playlistTracks = [];
    this.currentIndex = -1;
    this.currentItem = null;
    this.currentContext = null;
    this.lastError = null;
    this.videoCache = new Map();
    this.playlistLoad = null;

    this.player.addEventListener("ended", () => {
      if (this.currentContext === "playlist") {
        this.advancePlaylist().catch(error => this.reportPlaybackError(error));
      }
    });
    this.player.addEventListener("error", () => {
      const mediaError = this.player.error;
      this.lastError = "Browser audio playback failed" + (mediaError?.code ? " (media error " + mediaError.code + ")" : "") + ".";
      this.logger.error("[community-playlist] " + this.lastError);
      this.onPlaybackError(new Error(this.lastError));
    });
  }

  extractPlaylistId(input) {
    return parseYouTubePlaylistInput(input).id;
  }

  async api(path, params = {}) {
    const url = new URL(this.baseUrl + "/api/v1" + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await this.fetch(url.toString(), {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (error) {
      const wrapped = new Error("Could not reach the configured Invidious instance: " + error.message);
      wrapped.cause = error;
      throw wrapped;
    }
    const text = await response.text().catch(() => "");
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch {}
    if (!response.ok) {
      const detail = data.error || data.message || text || response.statusText || "empty response";
      const error = new Error("Invidious API " + path + " failed (HTTP " + response.status + "): " + detail);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async loadPlaylist(playlistId = this.playlistId) {
    if (!playlistId) throw new Error("Configure a YouTube playlist before starting the controller.");
    if (this.playlistLoad) return this.playlistLoad;
    this.playlistLoad = (async () => {
      const tracks = [];
      let expectedCount = Infinity;
      for (let page = 1; page <= 100; page += 1) {
        const data = await this.api("/playlists/" + encodeURIComponent(playlistId), { page });
        if (page === 1) expectedCount = Number(data.videoCount) || Infinity;
        const batch = (Array.isArray(data.videos) ? data.videos : []).map(normalizeVideo).filter(Boolean);
        tracks.push(...batch);
        if (!batch.length || tracks.length >= expectedCount || batch.length < 100) break;
      }
      if (!tracks.length) throw new Error("Invidious returned no playable videos for this playlist. Check that it is public or unlisted.");
      if (tracks.length >= 10000) throw new Error("The playlist is too large to load safely (10,000 video limit).");
      this.playlistId = playlistId;
      this.playlistUri = "invidious:playlist:" + playlistId;
      this.playlistTracks = tracks;
      return tracks;
    })();
    try { return await this.playlistLoad; } finally { this.playlistLoad = null; }
  }

  async getPlaylistItems(playlistId = this.playlistId) {
    if (playlistId !== this.playlistId || !this.playlistTracks.length) return this.loadPlaylist(playlistId);
    return this.playlistTracks;
  }

  async getVideo(videoId) {
    if (!this.videoCache.has(videoId)) {
      const pending = this.api("/videos/" + encodeURIComponent(videoId), { local: "true" })
        .then(video => {
          const audioFormats = (video.adaptiveFormats || [])
            .filter(format => /^audio\//i.test(String(format.type || "")) && format.itag);
          const preferredAudio = audioFormats.sort((a, b) => {
            const score = format => String(format.type || "").toLowerCase().startsWith("audio/mp4") ? 0 : 1;
            return score(a) - score(b);
          })[0];
          const muxedFormats = (video.formatStreams || []).filter(format => format.itag);
          const selected = preferredAudio || muxedFormats.find(format => String(format.container || "").toLowerCase() === "mp4") || muxedFormats[0];
          if (!selected) { const error = new Error("Invidious did not provide a browser-playable audio stream for this video."); error.status = 422; throw error; }
          const streamUrl = new URL(this.baseUrl + "/latest_version");
          streamUrl.searchParams.set("id", videoId);
          streamUrl.searchParams.set("itag", selected.itag);
          streamUrl.searchParams.set("local", "true");
          return {
            videoId,
            title: String(video.title || "Unknown video"),
            author: String(video.author || "Unknown channel"),
            lengthSeconds: Number(video.lengthSeconds) || 0,
            streamUrl: streamUrl.toString()
          };
        });
      this.videoCache.set(videoId, pending);
      pending.catch(() => this.videoCache.delete(videoId));
    }
    return this.videoCache.get(videoId);
  }

  async resolveTrack(input) {
    const parsed = parseYouTubeVideoInput(input);
    if (parsed) {
      const video = await this.getVideo(parsed.id);
      return normalizeVideo({ videoId: parsed.id, title: video.title, author: video.author, lengthSeconds: video.lengthSeconds });
    }
    const query = String(input || "").trim();
    if (!query) throw new Error("Enter a YouTube video link or a song title and artist.");
    const results = await this.api("/search", { q: query, type: "video", page: 1 });
    const matches = (Array.isArray(results) ? results : []).filter(item =>
      item?.type === "video" && item.videoId && !item.liveNow && Number(item.lengthSeconds) > 0
    );
    for (const match of matches.slice(0, 10)) {
      try {
        const video = await this.getVideo(match.videoId);
        return normalizeVideo({
          videoId: match.videoId,
          title: video.title || match.title,
          author: video.author || match.author,
          lengthSeconds: video.lengthSeconds || match.lengthSeconds
        });
      } catch (error) {
        if ([400, 403, 404, 422].includes(Number(error.status)) ||
            /did not provide a browser-playable audio stream/i.test(error.message)) {
          this.logger.warn("[community-playlist] Skipping an unavailable Invidious search result.", {
            videoId: match.videoId, error: error.message
          });
          continue;
        }
        throw error;
      }
    }
    const error = new Error("Invidious could not find a playable video for: " + query);
    error.status = 404;
    throw error;
  }

  async advancePlaylist() {
    for (let next = this.currentIndex + 1; next < this.playlistTracks.length; next += 1) {
      try {
        await this.playPlaylistAt(this.playlistUri, next);
        return;
      } catch (error) {
        if ([400, 403, 404, 422].includes(Number(error.status)) ||
            /did not provide a browser-playable audio stream/i.test(error.message)) {
          this.logger.warn("[community-playlist] Skipping an unavailable playlist entry.", {
            index: next, videoId: this.playlistTracks[next]?.id, error: error.message
          });
          continue;
        }
        throw error;
      }
    }
    this.currentIndex = this.playlistTracks.length;
    this.onPlaylistIndex(this.currentIndex);
    this.currentContext = "playlist";
    const duration = Number(this.currentItem?.durationMs) / 1000 || Number(this.player.duration) || 0;
    if (duration > 0) { try { this.player.currentTime = duration; } catch {} }
    this.player.pause();
    this.logger.info("[community-playlist] Reached the end of the configured YouTube playlist.");
  }

  async getTrack(uri) {
    const id = videoIdFromUri(uri);
    if (!id) throw new Error("A valid YouTube video URI is required.");
    const video = await this.getVideo(id);
    return normalizeVideo({ videoId: id, title: video.title, author: video.author, lengthSeconds: video.lengthSeconds });
  }

  async playVideo(item, context, index = -1) {
    const video = await this.getVideo(item.id || videoIdFromUri(item.uri));
    this.currentItem = item;
    this.currentContext = context;
    this.currentIndex = index;
    if (context === 'playlist') this.onPlaylistIndex(index);
    this.lastError = null;
    this.player.pause();
    this.player.src = video.streamUrl;
    this.player.load();
    try {
      await this.player.play();
    } catch (error) {
      this.lastError = error.message || String(error);
      throw new Error("The OBS browser source could not start audio playback. Check that browser-source audio/autoplay is enabled: " + this.lastError);
    }
    return this.getPlaybackState();
  }

  async startPlaylist(offset = 0) {
    await this.getPlaylistItems(this.playlistId);
    const startOffset = Math.max(0, Math.min(this.playlistTracks.length - 1, Number(offset) || 0));
    this.currentIndex = startOffset - 1;
    this.currentContext = "playlist";
    await this.advancePlaylist();
    if (this.currentIndex >= this.playlistTracks.length && startOffset > 0) {
      this.currentIndex = -1;
      this.currentContext = "playlist";
      await this.advancePlaylist();
    }
    if (this.currentIndex >= this.playlistTracks.length) {
      throw new Error("The configured YouTube playlist contains no playable videos.");
    }
    return this.getPlaybackState();
  }

  async playTrack(uri) {
    const id = videoIdFromUri(uri);
    if (!id) throw new Error("A valid YouTube video URI is required.");
    const item = await this.getTrack(uri);
    return this.playVideo(item, null, -1);
  }

  async playPlaylistAt(playlistUri, offset) {
    const match = String(playlistUri || "").match(/^invidious:playlist:([A-Za-z0-9_-]{10,80})$/);
    const playlistId = match?.[1] || this.playlistId;
    await this.getPlaylistItems(playlistId);
    const index = Number(offset);
    if (!Number.isInteger(index) || index < 0 || index >= this.playlistTracks.length) {
      this.currentContext = null;
      this.currentItem = null;
      this.player.pause();
      this.player.removeAttribute("src");
      this.player.load();
      return null;
    }
    return this.playVideo(this.playlistTracks[index], "playlist", index);
  }

  async skipToNext() {
    if (this.currentContext !== "playlist") return false;
    if (this.currentIndex + 1 < this.playlistTracks.length) {
      try {
        await this.advancePlaylist();
        return this.getPlaybackState();
      } catch (error) {
        this.reportPlaybackError(error);
        throw error;
      }
    }
    this.currentIndex = this.playlistTracks.length;
    this.onPlaylistIndex(this.currentIndex);
    const duration = Number(this.currentItem?.durationMs) / 1000 || Number(this.player.duration) || 0;
    if (duration > 0) {
      try { this.player.currentTime = duration; } catch {}
    }
    this.player.pause();
    return this.getPlaybackState();
  }

  async getQueue() {
    if (this.currentIndex < 0) return [];
    return this.playlistTracks.slice(this.currentIndex + 1);
  }

  async getPlaybackState() {
    if (!this.currentItem) return null;
    const durationMs = Number(this.currentItem.durationMs) || Math.round((Number(this.player.duration) || 0) * 1000);
    return {
      device: { id: "invidious-browser" },
      context: this.currentContext === "playlist" ? { type: "playlist", uri: this.playlistUri, index: this.currentIndex } : null,
      item: {
        id: this.currentItem.id,
        uri: this.currentItem.uri,
        name: this.currentItem.name,
        duration_ms: durationMs
      },
      is_playing: !this.player.paused && !this.player.ended,
      shuffle_state: false,
      repeat_state: "off",
      progress_ms: Math.round((Number(this.player.currentTime) || 0) * 1000),
      error: this.lastError
    };
  }

  stopPlayback() {
    this.player.pause();
    this.player.removeAttribute("src");
    this.player.load();
    this.currentItem = null;
    this.currentContext = null;
    this.currentIndex = -1;
    this.lastError = null;
  }

  async resumePlayback() {
    await this.player.play();
    return this.getPlaybackState();
  }

  reportPlaybackError(error) {
    this.lastError = error?.message || String(error);
    if (this.currentContext === 'playlist') this.currentContext = null;
    this.onPlaybackError(error);
    this.logger.error("[community-playlist] Invidious playlist auto-advance failed:", error);
  }
}
