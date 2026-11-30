const MAX_BYTES = 2 * 1024 * 1024;
const SOURCES = new Set(['youtube', 'spotify', 'deezer', 'public-vk', 'vk', 'unknown']);
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value;
}

function string(value, field, max, required = false) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`${field} must be a string of at most ${max} characters without control characters`);
  }
  if (required && !value.trim()) throw new TypeError(`${field} must not be empty`);
  return value;
}

function artwork(value = '') {
  string(value, 'cover', 2048);
  if (!value) return '';
  let url;
  try { url = new URL(value); } catch { throw new TypeError('cover must be an HTTPS URL'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || /[\\\s]/u.test(value)) {
    throw new TypeError('cover must be an HTTPS URL without credentials');
  }
  return url.href;
}

function metadata(playlist) {
  object(playlist, 'playlist');
  const title = string(playlist.title, 'title', 300, true);
  if (!Array.isArray(playlist.tracks) || playlist.tracks.length > 500) {
    throw new TypeError('tracks must be an array of at most 500 tracks');
  }
  const tracks = Array.from(playlist.tracks, (value) => {
    const track = object(value, 'track');
    const id = string(track.id, 'track.id', 256, true);
    // Provider identifiers only: never accept filesystem paths or media URLs as IDs.
    if (!/^[A-Za-z0-9_:-]+$/.test(id)) throw new TypeError('Invalid track.id');
    const source = track.source === undefined ? 'unknown' : track.source;
    if (!SOURCES.has(source)) throw new TypeError('Unsupported track.source');
    if (source === 'youtube' && !YOUTUBE_ID.test(id)) throw new TypeError('Invalid YouTube ID');
    const duration = track.duration === undefined ? 0 : track.duration;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0 || duration > 604800) {
      throw new TypeError('track.duration must be seconds between 0 and 604800');
    }
    const result = {
      id,
      source,
      title: string(track.title, 'track.title', 500, true),
      artist: string(track.artist === undefined ? '' : track.artist, 'track.artist', 500),
      album: string(track.album === undefined ? '' : track.album, 'track.album', 500),
      duration,
      cover: artwork(track.cover),
    };
    if (track.ytId !== undefined) {
      if (typeof track.ytId !== 'string' || !YOUTUBE_ID.test(track.ytId)) throw new TypeError('Invalid track.ytId');
      result.ytId = track.ytId;
    }
    return result;
  });
  return { title, tracks, cover: artwork(playlist.cover) };
}

function checkSize(text) {
  if (new TextEncoder().encode(text).byteLength > MAX_BYTES) {
    throw new RangeError('Playlist exceeds the 2 MB limit');
  }
}

/** Metadata only. Artwork links are not fetched here, but displaying them can
 * disclose the viewer's IP/address and request metadata to external hosts. */
export function encodePlaylist(playlist) {
  const text = JSON.stringify({ format: 'wavely-playlist', version: 1, ...metadata(playlist) }, null, 2);
  checkSize(text);
  return text;
}

/** Callers must check File.size <= 2 * 1024 * 1024 before reading a browser File.
 * JSON is parsed as data only; unknown properties are never copied or executed. */
export function decodePlaylist(text) {
  if (typeof text !== 'string') throw new TypeError('Playlist must be JSON text');
  checkSize(text);
  const data = object(JSON.parse(text), 'playlist');
  if (data.format !== 'wavely-playlist' || data.version !== 1) {
    throw new TypeError('Unsupported playlist format or version');
  }
  return { ...metadata(data), provider: 'custom' };
}

export function downloadPlaylist(playlist) {
  const text = encodePlaylist(playlist);
  const title = playlist.title.normalize('NFKC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, '_')
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu, '').trim().replace(/^[. ]+|[. ]+$/g, '').slice(0, 100);
  const name = !title || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(title) ? 'playlist' : title;
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name}.wavely.json`;
    link.click();
  } finally {
    // Delay revocation so the browser has time to begin the download.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
