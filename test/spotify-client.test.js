import test from 'node:test';
import assert from 'node:assert/strict';
import { SpotifyClient } from '../src/spotify/client.js';

test('SpotifyClient can resume playback on the selected Connect device', async () => {
  let request;
  const client = new SpotifyClient({
    auth: { getAccessToken: async () => 'access' },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(null, { status: 204 });
    }
  });

  await client.resumePlayback('device id');

  assert.equal(request.url, 'https://api.spotify.com/v1/me/player/play?device_id=device%20id');
  assert.equal(request.options.method, 'PUT');
  assert.equal(request.options.headers.Authorization, 'Bearer access');
});

test('SpotifyClient can set shuffle and repeat states on a selected device', async () => {
  const requests = [];
  const client = new SpotifyClient({
    auth: { getAccessToken: async () => 'access' },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Response(null, { status: 204 });
    }
  });

  await client.setShuffle(false, 'device-1');
  await client.setRepeat('context', 'device-1');

  assert.equal(requests[0].url, 'https://api.spotify.com/v1/me/player/shuffle?state=false&device_id=device-1');
  assert.equal(requests[0].options.method, 'PUT');
  assert.equal(requests[1].url, 'https://api.spotify.com/v1/me/player/repeat?state=context&device_id=device-1');
  assert.equal(requests[1].options.method, 'PUT');
});

test('SpotifyClient rejects unsupported repeat modes before making a request', async () => {
  let called = false;
  const client = new SpotifyClient({
    auth: { getAccessToken: async () => 'access' },
    fetchImpl: async () => {
      called = true;
      return new Response(null, { status: 204 });
    }
  });

  assert.throws(() => client.setRepeat('all'), /repeat mode must be off, track, or context/);
  assert.equal(called, false);
});

test('SpotifyClient resolves a playable track URI to its recording ISRC', async () => {
  let requestedUrl;
  const client = new SpotifyClient({
    auth: { getAccessToken: async () => 'access' },
    fetchImpl: async url => {
      requestedUrl = url;
      return Response.json({
        id: '4EISOJDYezvr8UtIeOy3sj',
        uri: 'spotify:track:4EISOJDYezvr8UtIeOy3sj',
        type: 'track',
        name: 'SEX MACHINA',
        artists: [{ name: 'Artist' }],
        duration_ms: 180000,
        external_ids: { isrc: 'QZVFR2301719' }
      });
    }
  });

  const track = await client.getTrack('spotify:track:4EISOJDYezvr8UtIeOy3sj');

  assert.equal(requestedUrl, 'https://api.spotify.com/v1/tracks/4EISOJDYezvr8UtIeOy3sj');
  assert.equal(track.uri, 'spotify:track:4EISOJDYezvr8UtIeOy3sj');
  assert.equal(track.isrc, 'QZVFR2301719');
});

test('SpotifyClient resolves a YouTube video ID through metadata and Spotify search', async () => {
  const requests = [];
  const client = new SpotifyClient({
    auth: { getAccessToken: async () => 'access' },
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).startsWith('https://www.youtube.com/oembed?')) {
        return Response.json({ title: 'Song Title (Official Video)', author_name: 'Artist Channel' });
      }
      return Response.json({
        tracks: {
          items: [
            { id: 'unavailable', uri: 'spotify:track:unavailable', type: 'track', is_playable: false },
            {
              id: 'spotify-match',
              uri: 'spotify:track:spotify-match',
              type: 'track',
              name: 'Song Title',
              artists: [{ name: 'Artist' }],
              duration_ms: 185000,
              external_ids: { isrc: 'US1234567890' }
            }
          ]
        }
      });
    }
  });

  const track = await client.resolveTrack('dQw4w9WgXcQ');

  assert.equal(requests.length, 2);
  const youtubeRequest = new URL(requests[0].url);
  assert.equal(youtubeRequest.origin, 'https://www.youtube.com');
  assert.equal(youtubeRequest.pathname, '/oembed');
  assert.equal(youtubeRequest.searchParams.get('url'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(requests[0].options.credentials, 'omit');
  const spotifyRequest = new URL(requests[1].url);
  assert.equal(spotifyRequest.origin, 'https://api.spotify.com');
  assert.equal(spotifyRequest.pathname, '/v1/search');
  assert.equal(spotifyRequest.searchParams.get('q'), 'Song Title (Official Video) Artist Channel');
  assert.equal(spotifyRequest.searchParams.get('type'), 'track');
  assert.equal(track.uri, 'spotify:track:spotify-match');
  assert.equal(track.isrc, 'US1234567890');
});


test('SpotifyClient retries a YouTube match using only the video title when channel name hurts search', async () => {
  const queries = [];
  const client = new SpotifyClient({
    auth: { getAccessToken: async () => 'access' },
    fetchImpl: async url => {
      if (String(url).startsWith('https://www.youtube.com/oembed?')) {
        return Response.json({ title: 'Song Title', author_name: 'Unrelated Channel Name' });
      }
      const query = new URL(String(url)).searchParams.get('q');
      queries.push(query);
      if (queries.length === 1) return Response.json({ tracks: { items: [] } });
      return Response.json({
        tracks: {
          items: [{
            id: 'title-match',
            uri: 'spotify:track:title-match',
            type: 'track',
            name: 'Song Title',
            artists: [{ name: 'Artist' }],
            duration_ms: 180000
          }]
        }
      });
    }
  });

  const track = await client.resolveTrack('dQw4w9WgXcQ');

  assert.deepEqual(queries, ['Song Title Unrelated Channel Name', 'Song Title']);
  assert.equal(track.uri, 'spotify:track:title-match');
});


test('SpotifyClient refreshes when a 403 response carries an authentication failure', async () => {
  let accessToken = 'old-access';
  let refreshes = 0;
  const authorizationHeaders = [];
  const auth = {
    session: { refreshToken: 'refresh-token' },
    getAccessToken: async () => accessToken,
    refresh: async () => {
      refreshes += 1;
      accessToken = 'new-access';
    }
  };
  const client = new SpotifyClient({
    auth,
    fetchImpl: async (url, options) => {
      authorizationHeaders.push(options.headers.Authorization);
      if (authorizationHeaders.length === 1) {
        return new Response(JSON.stringify({
          error: { status: 401, message: 'Missing/invalid/expired access token' }
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer realm="spotify", error="missing_token"' }
        });
      }
      return Response.json({ device: { id: 'device-1' }, is_playing: true });
    }
  });

  const playback = await client.getPlaybackState();

  assert.equal(playback.device.id, 'device-1');
  assert.equal(refreshes, 1);
  assert.deepEqual(authorizationHeaders, ['Bearer old-access', 'Bearer new-access']);
});

test('SpotifyClient preserves Spotify 403 reason instead of treating it as an expired token', async () => {
  let refreshes = 0;
  const client = new SpotifyClient({
    auth: {
      session: { refreshToken: 'refresh-token' },
      getAccessToken: async () => 'access',
      refresh: async () => { refreshes += 1; }
    },
    fetchImpl: async () => Response.json({
      error: { status: 403, message: 'Forbidden', reason: 'PREMIUM_REQUIRED' }
    }, { status: 403 })
  });

  await assert.rejects(client.getPlaybackState(), error => {
    assert.equal(error.status, 403);
    assert.equal(error.spotifyStatus, 403);
    assert.equal(error.spotifyReason, 'PREMIUM_REQUIRED');
    assert.match(error.message, /Forbidden/);
    return true;
  });
  assert.equal(refreshes, 0);
});
