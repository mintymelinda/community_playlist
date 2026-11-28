const BASE62_SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const SPOTIFY_ID = /^[A-Za-z0-9]+$/;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be']);

export function parseSpotifyTrackInput(input) {
  const value = String(input || '').trim();
  if (!value) throw new Error('The Power-up did not include a song request.');

  const uriMatch = value.match(/^spotify:track:([A-Za-z0-9]+)$/i);
  if (uriMatch) return { id: uriMatch[1], uri: 'spotify:track:' + uriMatch[1] };
  if (BASE62_SPOTIFY_ID.test(value)) return { id: value, uri: 'spotify:track:' + value };

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (!['open.spotify.com', 'www.open.spotify.com'].includes(url.hostname.toLowerCase())) {
    return null;
  }

  const parts = url.pathname.split('/').filter(Boolean);
  const offset = parts[0]?.startsWith('intl-') ? 1 : 0;
  const id = parts[offset + 1] || '';
  if (parts.length !== offset + 2 || parts[offset] !== 'track' || !SPOTIFY_ID.test(id)) {
    throw new Error('Only Spotify track links are supported.');
  }
  return { id, uri: 'spotify:track:' + id };
}

export function parseYouTubeVideoInput(input) {
  const value = String(input || '').trim();
  if (!value) return null;
  if (YOUTUBE_VIDEO_ID.test(value)) {
    return { id: value, url: 'https://www.youtube.com/watch?v=' + value };
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  const hostname = url.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(hostname)) return null;

  let id = '';
  if (hostname === 'youtu.be' || hostname === 'www.youtu.be') {
    id = url.pathname.split('/').filter(Boolean)[0] || '';
  } else if (url.pathname === '/watch') {
    id = url.searchParams.get('v') || '';
  } else {
    const [kind, candidate] = url.pathname.split('/').filter(Boolean);
    if (['shorts', 'embed', 'live', 'v'].includes(String(kind || '').toLowerCase())) {
      id = candidate || '';
    }
  }

  if (!YOUTUBE_VIDEO_ID.test(id)) {
    throw new Error('Only YouTube video IDs and video links are supported.');
  }
  return { id, url: 'https://www.youtube.com/watch?v=' + id };
}

export function parseSpotifyPlaylistInput(input) {
  const value = String(input || '').trim();
  if (!value) throw new Error('SPOTIFY_PLAYLIST_URI is required.');

  const uriMatch = value.match(/^spotify:playlist:([A-Za-z0-9]+)$/i);
  if (uriMatch) return { id: uriMatch[1], uri: 'spotify:playlist:' + uriMatch[1] };
  if (BASE62_SPOTIFY_ID.test(value)) return { id: value, uri: 'spotify:playlist:' + value };

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (!['open.spotify.com', 'www.open.spotify.com'].includes(url.hostname.toLowerCase())) {
    return null;
  }

  const parts = url.pathname.split('/').filter(Boolean);
  const offset = parts[0]?.startsWith('intl-') ? 1 : 0;
  const id = parts[offset + 1] || '';
  if (parts.length !== offset + 2 || parts[offset] !== 'playlist' || !SPOTIFY_ID.test(id)) {
    throw new Error('Configure SPOTIFY_PLAYLIST_URI as a Spotify playlist ID, URI, or URL.');
  }
  return { id, uri: 'spotify:playlist:' + id };
}

export function normalizeSpotifyTrack(item) {
  if (!item || item.type && item.type !== 'track') return null;
  if (!item.id || !item.uri || item.is_playable === false || item.is_local) return null;
  return {
    id: item.id,
    uri: item.uri,
    name: item.name || 'Unknown track',
    artists: Array.isArray(item.artists) ? item.artists.map(artist => artist.name).filter(Boolean) : [],
    durationMs: Number(item.duration_ms) || 0,
    isrc: item.external_ids?.isrc || null
  };
}

export function normalizePlaylistItem(entry) {
  const item = entry?.item ?? entry?.track ?? entry;
  if (!item || typeof item !== 'object' || !item.uri || item.is_playable === false ||
      entry?.is_local === true || item.is_local === true) {
    return null;
  }

  if (item.type === 'episode') {
    return {
      id: item.id || null,
      uri: item.uri,
      type: 'episode',
      name: item.name || 'Unknown episode',
      artists: [],
      durationMs: Number(item.duration_ms) || 0
    };
  }

  if (item.type && item.type !== 'track') return null;
  return normalizeSpotifyTrack(item);
}
