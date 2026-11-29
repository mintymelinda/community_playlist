import { normalizePlaylistItem, normalizeSpotifyTrack, parseSpotifyTrackInput, parseYouTubeVideoInput } from '../lib/spotify-track.js';

export class SpotifyClient {
  constructor({ auth, fetchImpl = globalThis.fetch.bind(globalThis) }) {
    this.auth = auth;
    this.fetch = fetchImpl;
  }

  async api(path, { method = 'GET', body } = {}, retry = true) {
    const token = await this.auth.getAccessToken();
    const response = await this.fetch('https://api.spotify.com/v1' + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });

    if (response.status === 204) return null;

    // Read the body once as text so non-JSON and empty Spotify responses
    // remain diagnosable instead of collapsing into an unhelpful "unknown error".
    const responseText = await response.text().catch(() => '');
    let data = {};
    try { data = responseText ? JSON.parse(responseText) : {}; } catch {}
    const challenge = response.headers?.get?.('WWW-Authenticate') || '';
    const spotifyStatus = Number(data.error?.status) || null;
    const tokenRejected = response.status === 401 ||
      spotifyStatus === 401 ||
      /error\s*=\s*"(?:missing_token|invalid_token)"/i.test(challenge);

    if (tokenRejected && retry && this.auth.session?.refreshToken) {
      await this.auth.refresh();
      return this.api(path, { method, body }, false);
    }
    if (response.status === 429 && retry) {
      const seconds = Math.min(30, Math.max(1, Number(response.headers.get('Retry-After')) || 2));
      await new Promise(resolve => setTimeout(resolve, seconds * 1000));
      return this.api(path, { method, body }, false);
    }
    if (!response.ok) {
      const reason = data.error?.reason || data.error?.code || null;
      const detail = data.error?.message || data.message || data.error_description ||
        responseText || (reason ? 'Spotify rejected the request (' + reason + ')' : response.statusText || 'empty response body');
      const error = new Error('Spotify API ' + path + ' failed (HTTP ' + response.status + '): ' + detail);
      error.status = response.status;
      error.spotifyStatus = spotifyStatus;
      error.spotifyReason = reason;
      error.wwwAuthenticate = challenge || null;
      error.responseBody = data;
      error.responseText = responseText;
      error.requestId = response.headers?.get?.('Spotify-Request-Id') || response.headers?.get?.('x-request-id') || null;
      throw error;
    }
    return data;
  }

  getDevices() {
    return this.api('/me/player/devices').then(result => result?.devices || []);
  }

  getPlaybackState() {
    return this.api('/me/player');
  }

  async getTrack(uri) {
    const parsed = parseSpotifyTrackInput(uri);
    if (!parsed) throw new Error('A valid Spotify track URI is required.');
    return normalizeSpotifyTrack(await this.api('/tracks/' + encodeURIComponent(parsed.id)));
  }

  resumePlayback(deviceId) {
    const query = deviceId ? '?device_id=' + encodeURIComponent(deviceId) : '';
    return this.api('/me/player/play' + query, { method: 'PUT' });
  }

  setShuffle(enabled, deviceId) {
    const params = new URLSearchParams({ state: String(Boolean(enabled)) });
    if (deviceId) params.set('device_id', deviceId);
    return this.api('/me/player/shuffle?' + params, { method: 'PUT' });
  }

  setRepeat(mode, deviceId) {
    if (!['off', 'track', 'context'].includes(mode)) {
      throw new Error('Spotify repeat mode must be off, track, or context.');
    }
    const params = new URLSearchParams({ state: mode });
    if (deviceId) params.set('device_id', deviceId);
    return this.api('/me/player/repeat?' + params, { method: 'PUT' });
  }

  getQueue() {
    return this.api('/me/player/queue').then(result => result?.queue || []);
  }

  async getPlaylistItems(playlistId) {
    const items = [];
    let offset = 0;
    let total = Infinity;
    while (offset < total && offset < 10000) {
      const page = await this.api('/playlists/' + encodeURIComponent(playlistId) + '/items?limit=50&offset=' + offset);
      const batch = Array.isArray(page?.items) ? page.items : [];
      items.push(...batch.map(normalizePlaylistItem));
      total = Number(page?.total) || 0;
      offset += batch.length;
      if (!batch.length) break;
    }
    if (offset < total) throw new Error('The playlist is too large to safely map its current playback position.');
    return items;
  }

  async searchTrack(query) {
    const result = await this.api('/search?' + new URLSearchParams({
      q: query,
      type: 'track',
      limit: '10'
    }));
    // Search relevance and market availability are independent: Spotify can
    // rank an unavailable edition first even when a playable edition of the
    // same recording is immediately below it. Select the first playable
    // result rather than rejecting the entire redemption on item zero.
    const normalized = (result?.tracks?.items || [])
      .map(normalizeSpotifyTrack)
      .find(Boolean);
    if (!normalized) throw new Error('Spotify could not find an available track for: ' + query);
    return normalized;
  }

  async resolveYouTubeTrack(video) {
    const params = new URLSearchParams({
      url: video.url,
      format: 'json'
    });
    const response = await this.fetch('https://www.youtube.com/oembed?' + params, {
      method: 'GET',
      credentials: 'omit'
    });
    if (!response.ok) {
      const error = new Error('YouTube video metadata lookup failed (HTTP ' + response.status + ').');
      error.status = response.status;
      throw error;
    }

    const metadata = await response.json();
    const title = String(metadata?.title || '').trim();
    const creator = String(metadata?.author_name || '').trim();
    if (!title) throw new Error('YouTube did not provide a title for this video.');
    const query = [title, creator].filter(Boolean).join(' ');
    try {
      return await this.searchTrack(query);
    } catch (error) {
      // Some channels do not use the performing artist's name. If adding the
      // channel hurts Spotify search relevance, retry against the video title.
      if (!creator || !String(error.message || '').startsWith('Spotify could not find an available track')) {
        throw error;
      }
      return this.searchTrack(title);
    }
  }

  async resolveTrack(input) {
    const parsed = parseSpotifyTrackInput(input);
    if (parsed) {
      const track = await this.api('/tracks/' + encodeURIComponent(parsed.id));
      const normalized = normalizeSpotifyTrack(track);
      if (!normalized) throw new Error('The supplied Spotify track is unavailable or unplayable.');
      return normalized;
    }

    const youtubeVideo = parseYouTubeVideoInput(input);
    if (youtubeVideo) return this.resolveYouTubeTrack(youtubeVideo);

    const query = String(input || '').trim();
    if (!query) throw new Error('Enter a Spotify track link or a song title and artist.');
    return this.searchTrack(query);
  }

  skipToNext(deviceId) {
    const query = deviceId ? '?device_id=' + encodeURIComponent(deviceId) : '';
    return this.api('/me/player/next' + query, { method: 'POST' });
  }

  playTrack(uri, deviceId) {
    const query = deviceId ? '?device_id=' + encodeURIComponent(deviceId) : '';
    return this.api('/me/player/play' + query, {
      method: 'PUT',
      body: { uris: [uri] }
    });
  }

  playPlaylistAt(playlistUri, offset, deviceId) {
    const query = deviceId ? '?device_id=' + encodeURIComponent(deviceId) : '';
    return this.api('/me/player/play' + query, {
      method: 'PUT',
      body: {
        context_uri: playlistUri,
        offset: { position: offset },
        position_ms: 0
      }
    });
  }

  extractPlaylistId(uri) {
    const value = String(uri || '').trim();
    const uriMatch = value.match(/^spotify:playlist:([A-Za-z0-9]+)$/i);
    if (uriMatch) return uriMatch[1];

    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error('Configure playlistUri as a Spotify playlist URI or URL.');
    }
    if (!['open.spotify.com', 'www.open.spotify.com'].includes(url.hostname.toLowerCase())) {
      throw new Error('Configure playlistUri as a Spotify playlist URI or URL.');
    }

    const parts = url.pathname.split('/').filter(Boolean);
    const offset = parts[0]?.startsWith('intl-') ? 1 : 0;
    const id = parts[offset + 1] || '';
    if (parts.length !== offset + 2 || parts[offset] !== 'playlist' || !/^[A-Za-z0-9]+$/.test(id)) {
      throw new Error('Configure playlistUri as a Spotify playlist URI or URL.');
    }
    return id;
  }
}
