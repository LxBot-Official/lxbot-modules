'use strict';

const sharp = require('sharp');
const {
  isAllowedPageUrl,
  isAllowedImageUrl,
  buildCanonicalUrl,
  parseNeteaseUrl
} = require('./url.cjs');

sharp.concurrency(2);

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const NETEASE_HEADERS = Object.freeze({
  'User-Agent': USER_AGENT,
  Referer: 'https://music.163.com/',
  Origin: 'https://music.163.com',
  Cookie: 'os=pc; appver=2.9.7',
  'X-Real-IP': '118.88.88.88',
  Accept: 'application/json, text/plain, */*'
});

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_IMAGE_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 5;
const MAX_API_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function buildTimeoutSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return timeoutSignal;
}

async function readResponseBuffer(res, maxBytes, url) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Response too large (${buf.length} > ${maxBytes}): ${url}`);
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response too large (>${maxBytes} bytes): ${url}`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function safeFetch(url, {
  method = 'GET',
  headers = {},
  body,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = MAX_API_BYTES,
  maxRedirects = MAX_REDIRECTS,
  allowUrl = isAllowedPageUrl,
  fetchImpl = globalThis.fetch,
  signal
} = {}) {
  let currentUrl = String(url || '');
  let currentMethod = method;
  let currentBody = body;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!allowUrl(currentUrl)) {
      throw new Error(`Disallowed URL host or format: ${currentUrl}`);
    }

    const res = await fetchImpl(currentUrl, {
      method: currentMethod,
      headers: {
        ...NETEASE_HEADERS,
        ...headers
      },
      body: currentBody,
      redirect: 'manual',
      signal: buildTimeoutSignal(timeoutMs, signal)
    });

    if (res.status >= 300 && res.status < 400 && res.headers?.get?.('location')) {
      const location = res.headers.get('location');
      res.body?.cancel?.().catch(() => {});
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects}) for ${url}`);
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new Error(`Invalid redirect location: ${location}`);
      }
      if (!allowUrl(nextUrl)) {
        throw new Error(`Disallowed redirect target: ${nextUrl}`);
      }
      currentUrl = nextUrl;
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      res.body?.cancel?.().catch(() => {});
      const err = new Error(`HTTP ${res.status} for ${currentUrl}`);
      err.statusCode = res.status;
      throw err;
    }

    const buffer = await readResponseBuffer(res, maxBytes, currentUrl);
    return {
      status: res.status,
      url: currentUrl,
      contentType: res.headers?.get?.('content-type') || '',
      buffer
    };
  }

  throw new Error(`Too many redirects for ${url}`);
}

async function resolveShortUrl(shortUrl, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRedirects = MAX_REDIRECTS,
  fetchImpl = globalThis.fetch,
  signal
} = {}) {
  let currentUrl = String(shortUrl || '');

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowedPageUrl(currentUrl)) {
      throw new Error(`Disallowed URL during short-link resolution: ${currentUrl}`);
    }

    const parsed = parseNeteaseUrl(currentUrl);
    if (parsed && parsed.kind !== 'short') {
      return parsed;
    }

    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://music.163.com/'
      },
      redirect: 'manual',
      signal: buildTimeoutSignal(timeoutMs, signal)
    });

    const location = res.headers?.get?.('location') || '';
    res.body?.cancel?.().catch(() => {});

    if (res.status >= 300 && res.status < 400 && location) {
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects}) for ${shortUrl}`);
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new Error(`Invalid redirect target: ${location}`);
      }
      if (!isAllowedPageUrl(nextUrl)) {
        throw new Error(`Blocked redirect to non-NetEase host: ${nextUrl}`);
      }
      const nextParsed = parseNeteaseUrl(nextUrl);
      if (nextParsed && nextParsed.kind !== 'short') {
        return nextParsed;
      }
      currentUrl = nextUrl;
      continue;
    }

    return null;
  }

  return null;
}

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, num) => {
      const cp = Number(num);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/gi, '&');
}

function cleanText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDurationMs(ms) {
  const numeric = Number(ms);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  const totalSec = Math.round(numeric / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatDateFromMs(ms) {
  const numeric = Number(ms);
  if (!Number.isFinite(numeric) || numeric <= 0) return { year: '', date: '' };
  // Use UTC+8 (China Standard Time) since NetEase publishTime timestamps are midnight CST.
  const cst = new Date(numeric + 8 * 3600 * 1000);
  const year = cst.getUTCFullYear();
  if (year < 1900 || year > 2100) return { year: '', date: '' };
  const month = String(cst.getUTCMonth() + 1).padStart(2, '0');
  const day = String(cst.getUTCDate()).padStart(2, '0');
  return {
    year: String(year),
    date: `${year}-${month}-${day}`
  };
}

function formatCount(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, '')}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}万`;
  return String(Math.floor(n));
}

function normalizeCoverUrl(rawUrl) {
  const trimmed = cleanText(rawUrl);
  if (!trimmed) return '';
  const httpsUrl = trimmed.startsWith('http://') ? `https://${trimmed.slice(7)}` : trimmed;
  if (!isAllowedImageUrl(httpsUrl)) return '';
  return httpsUrl;
}

function pickSubtitle(title, tnsList, aliasList) {
  const normalizedTitle = cleanText(title).toLowerCase();
  const candidates = [];
  for (const list of [tnsList, aliasList]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const cleaned = cleanText(item);
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (lower === normalizedTitle) continue;
      if (candidates.some((existing) => existing.toLowerCase() === lower)) continue;
      candidates.push(cleaned);
    }
  }
  return candidates[0] || '';
}

function resolveSongStatusBadge(fee, privilege) {
  if (privilege && typeof privilege.st === 'number' && privilege.st === -200) {
    return { label: '暂无版权', tone: 'muted' };
  }
  const effectiveFee = typeof privilege?.fee === 'number' && privilege.fee > 0 ? privilege.fee : fee;
  if (effectiveFee === 1) {
    return { label: 'VIP', tone: 'vip' };
  }
  if (effectiveFee === 4) {
    return { label: '付费专辑', tone: 'paid' };
  }
  return null;
}

function parseMetaTag(html, propertyName) {
  const escaped = propertyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i')
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return cleanText(decodeHtmlEntities(m[1]));
  }
  return '';
}

function parseJsonLd(html) {
  const match = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) return null;
  const raw = match[1].replace(/[\u0000-\u001f]/g, ' ').trim();
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseSongFromHtml(id, html) {
  if (typeof html !== 'string' || !html) return null;
  const ld = parseJsonLd(html);
  const ogTitle = parseMetaTag(html, 'og:title');
  const ogDesc = parseMetaTag(html, 'og:description');
  const ogImage = parseMetaTag(html, 'og:image');

  const rawTitle = ogTitle || cleanText(ld?.title || '');
  if (!rawTitle || rawTitle === '网易云音乐') return null;

  const desc = ogDesc || cleanText(ld?.description || '');
  let subtitle = '';
  let artists = [];
  let album = '';

  const descMatch = desc.match(
    /歌曲名《[^》]+》，(?:别名《([^》]+)》，)?由\s*(.+?)\s*演唱，收录于《([^》]+)》专辑中/
  );
  if (descMatch) {
    if (descMatch[1]) subtitle = cleanText(descMatch[1]);
    if (descMatch[2]) {
      artists = descMatch[2]
        .split(/\s*[/、,，]\s*/)
        .map(cleanText)
        .filter(Boolean);
    }
    if (descMatch[3]) album = cleanText(descMatch[3]);
  }

  const coverUrl = normalizeCoverUrl(ogImage || ld?.images?.[0] || '');

  return {
    kind: 'song',
    id: String(id),
    title: rawTitle,
    subtitle: pickSubtitle(rawTitle, [], [subtitle]),
    artists,
    artistText: artists.join(' / ') || '未知歌手',
    album,
    durationMs: 0,
    durationText: '',
    publishYear: '',
    publishDate: '',
    statusBadge: null,
    coverUrl,
    url: buildCanonicalUrl('song', id),
    source: 'html'
  };
}

function parsePlaylistFromHtml(id, html) {
  if (typeof html !== 'string' || !html) return null;
  const ld = parseJsonLd(html);
  const ogTitle = parseMetaTag(html, 'og:title');
  const ogDesc = parseMetaTag(html, 'og:description');
  const ogImage = parseMetaTag(html, 'og:image');

  const rawTitle = ogTitle || cleanText(ld?.title || '');
  if (!rawTitle || rawTitle === '网易云音乐') return null;

  const ldDesc = cleanText(ld?.description || '');
  const creatorMatch = ldDesc.match(/^(.+?)创建的歌单《/);
  const creator = creatorMatch ? cleanText(creatorMatch[1]) : '';
  const description = ogDesc && ogDesc !== rawTitle ? ogDesc : '';
  const coverUrl = normalizeCoverUrl(ogImage || ld?.images?.[0] || '');

  return {
    kind: 'playlist',
    id: String(id),
    title: rawTitle,
    creator,
    trackCount: 0,
    playCount: 0,
    playCountText: '',
    subscribedCount: 0,
    subscribedCountText: '',
    tags: [],
    description,
    tracksPreview: [],
    coverUrl,
    url: buildCanonicalUrl('playlist', id),
    source: 'html'
  };
}

async function fetchJson(url, options = {}) {
  const res = await safeFetch(url, options);
  return JSON.parse(res.buffer.toString('utf8'));
}

async function fetchHtml(url, options = {}) {
  const res = await safeFetch(url, {
    ...options,
    headers: {
      Accept: 'text/html,application/xhtml+xml,*/*',
      ...(options.headers || {})
    }
  });
  return res.buffer.toString('utf8');
}

async function fetchSong(id, {
  requestJson = fetchJson,
  requestHtml = fetchHtml,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal
} = {}) {
  const numId = Number(id);

  // Tier 1: v3 song detail (includes tns, alia, publishTime, and privileges)
  try {
    const v3 = await requestJson('https://music.163.com/api/v3/song/detail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `c=${encodeURIComponent(JSON.stringify([{ id: numId }]))}`,
      timeoutMs,
      fetchImpl,
      signal
    });
    const song = Array.isArray(v3?.songs) ? v3.songs[0] : null;
    if (song && song.name) {
      const priv = Array.isArray(v3?.privileges) ? v3.privileges[0] : null;
      const artists = (Array.isArray(song.ar) ? song.ar : [])
        .map((a) => cleanText(a?.name))
        .filter(Boolean);
      const pub = formatDateFromMs(song.publishTime);
      const title = cleanText(song.name);
      return {
        kind: 'song',
        id: String(song.id || id),
        title,
        subtitle: pickSubtitle(title, song.tns, song.alia),
        artists,
        artistText: artists.join(' / ') || '未知歌手',
        album: cleanText(song.al?.name || ''),
        durationMs: Number(song.dt) || 0,
        durationText: formatDurationMs(song.dt),
        publishYear: pub.year,
        publishDate: pub.date,
        statusBadge: resolveSongStatusBadge(song.fee, priv),
        coverUrl: normalizeCoverUrl(song.al?.picUrl || ''),
        url: buildCanonicalUrl('song', song.id || id),
        source: 'api_v3'
      };
    }
  } catch {
    // Fall through to v1 API
  }

  // Tier 2: v1 song detail
  try {
    const v1Url = `https://music.163.com/api/song/detail/?id=${encodeURIComponent(id)}&ids=${encodeURIComponent(`[${id}]`)}`;
    const v1 = await requestJson(v1Url, { timeoutMs, fetchImpl, signal });
    const song = Array.isArray(v1?.songs) ? v1.songs[0] : null;
    if (song && song.name) {
      const artists = (Array.isArray(song.artists) ? song.artists : [])
        .map((a) => cleanText(a?.name))
        .filter(Boolean);
      const pub = formatDateFromMs(song.album?.publishTime);
      const title = cleanText(song.name);
      const tnsList = song.transName ? [song.transName] : (Array.isArray(song.transNames) ? song.transNames : []);
      return {
        kind: 'song',
        id: String(song.id || id),
        title,
        subtitle: pickSubtitle(title, tnsList, song.alias),
        artists,
        artistText: artists.join(' / ') || '未知歌手',
        album: cleanText(song.album?.name || ''),
        durationMs: Number(song.duration) || 0,
        durationText: formatDurationMs(song.duration),
        publishYear: pub.year,
        publishDate: pub.date,
        statusBadge: resolveSongStatusBadge(song.fee, song.status === -200 ? { st: -200 } : null),
        coverUrl: normalizeCoverUrl(song.album?.picUrl || ''),
        url: buildCanonicalUrl('song', song.id || id),
        source: 'api_v1'
      };
    }
  } catch {
    // Fall through to HTML OG/JSON-LD fallback
  }

  // Tier 3: Webpage OG / JSON-LD fallback
  try {
    const html = await requestHtml(`https://music.163.com/song?id=${encodeURIComponent(id)}`, {
      timeoutMs,
      fetchImpl,
      signal
    });
    const parsed = parseSongFromHtml(id, html);
    if (parsed) return parsed;
  } catch {
    // All tiers failed
  }

  const err = new Error(`NetEase song not found or unavailable: ${id}`);
  err.code = 'NOT_FOUND';
  throw err;
}

function normalizeAlbumData(id, payload, source) {
  const album = payload?.album;
  if (!album || !album.name) return null;
  const rawSongs = Array.isArray(payload?.songs)
    ? payload.songs
    : (Array.isArray(album.songs) ? album.songs : []);
  const artists = (Array.isArray(album.artists) && album.artists.length ? album.artists : [album.artist])
    .map((a) => cleanText(a?.name))
    .filter(Boolean);
  const pub = formatDateFromMs(album.publishTime);
  const title = cleanText(album.name);
  const tracksPreview = rawSongs.slice(0, 3).map((s, idx) => ({
    index: idx + 1,
    name: cleanText(s?.name || ''),
    durationText: formatDurationMs(s?.dt || s?.duration || 0)
  })).filter((t) => t.name);

  return {
    kind: 'album',
    id: String(album.id || id),
    title,
    subtitle: pickSubtitle(title, [], album.alias),
    artists,
    artistText: artists.join(' / ') || '未知歌手',
    trackCount: Number(album.size) || rawSongs.length || 0,
    publishYear: pub.year,
    publishDate: pub.date,
    company: cleanText(album.company || ''),
    subType: cleanText(album.subType || ''),
    description: cleanText(album.description || album.briefDesc || ''),
    tracksPreview,
    coverUrl: normalizeCoverUrl(album.picUrl || ''),
    url: buildCanonicalUrl('album', album.id || id),
    source
  };
}

async function fetchAlbum(id, {
  requestJson = fetchJson,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal
} = {}) {
  const endpoints = [
    { url: `https://music.163.com/api/album/${encodeURIComponent(id)}`, source: 'api_legacy' },
    { url: `https://music.163.com/api/v1/album/${encodeURIComponent(id)}`, source: 'api_v1' }
  ];

  for (const endpoint of endpoints) {
    try {
      const data = await requestJson(endpoint.url, { timeoutMs, fetchImpl, signal });
      const normalized = normalizeAlbumData(id, data, endpoint.source);
      if (normalized) return normalized;
    } catch {
      // Try next endpoint
    }
  }

  const err = new Error(`NetEase album not found or unavailable: ${id}`);
  err.code = 'NOT_FOUND';
  throw err;
}

async function fetchPlaylist(id, {
  requestJson = fetchJson,
  requestHtml = fetchHtml,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal
} = {}) {
  // Tier 1: v6 playlist detail (compact with n=5)
  try {
    const data = await requestJson(
      `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(id)}&n=5`,
      { timeoutMs, fetchImpl, signal }
    );
    const pl = data?.playlist;
    if (pl && pl.name) {
      const tracks = Array.isArray(pl.tracks) ? pl.tracks : [];
      const tracksPreview = tracks.slice(0, 3).map((s, idx) => ({
        index: idx + 1,
        name: cleanText(s?.name || ''),
        artist: (Array.isArray(s?.ar) ? s.ar : []).map((a) => cleanText(a?.name)).filter(Boolean).join(' / '),
        durationText: formatDurationMs(s?.dt || 0)
      })).filter((t) => t.name);

      return {
        kind: 'playlist',
        id: String(pl.id || id),
        title: cleanText(pl.name),
        creator: cleanText(pl.creator?.nickname || ''),
        trackCount: Number(pl.trackCount) || tracks.length || 0,
        playCount: Number(pl.playCount) || 0,
        playCountText: formatCount(pl.playCount),
        subscribedCount: Number(pl.subscribedCount) || 0,
        subscribedCountText: formatCount(pl.subscribedCount),
        tags: (Array.isArray(pl.tags) ? pl.tags : []).map(cleanText).filter(Boolean).slice(0, 3),
        description: cleanText(pl.description || ''),
        tracksPreview,
        coverUrl: normalizeCoverUrl(pl.coverImgUrl || ''),
        url: buildCanonicalUrl('playlist', pl.id || id),
        source: 'api_v6'
      };
    }
  } catch {
    // Fall through to HTML fallback
  }

  // Tier 2: HTML OG / JSON-LD fallback
  try {
    const html = await requestHtml(`https://music.163.com/playlist?id=${encodeURIComponent(id)}`, {
      timeoutMs,
      fetchImpl,
      signal
    });
    const parsed = parsePlaylistFromHtml(id, html);
    if (parsed) return parsed;
  } catch {
    // All tiers failed
  }

  const err = new Error(`NetEase playlist not found or unavailable: ${id}`);
  err.code = 'NOT_FOUND';
  throw err;
}

async function fetchNeteaseResource(target, options = {}) {
  if (!target || !target.kind || !target.id) {
    throw new Error('Invalid NetEase resource target');
  }
  if (target.kind === 'song') return fetchSong(target.id, options);
  if (target.kind === 'album') return fetchAlbum(target.id, options);
  if (target.kind === 'playlist') return fetchPlaylist(target.id, options);
  throw new Error(`Unsupported NetEase resource kind: ${target.kind}`);
}

async function fetchCoverDataUri(coverUrl, {
  requestBuffer,
  timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal
} = {}) {
  const normalized = normalizeCoverUrl(coverUrl);
  if (!normalized) return '';

  // Request square thumbnail from NetEase CDN if no query params are present.
  const requestUrl = normalized.includes('?') ? normalized : `${normalized}?param=500y500`;
  if (!isAllowedImageUrl(requestUrl)) return '';

  try {
    let rawBuf;
    if (typeof requestBuffer === 'function') {
      rawBuf = await requestBuffer(requestUrl, {
        timeoutMs,
        maxBytes: MAX_IMAGE_BYTES,
        allowUrl: isAllowedImageUrl,
        signal
      });
    } else {
      const res = await safeFetch(requestUrl, {
        timeoutMs,
        maxBytes: MAX_IMAGE_BYTES,
        allowUrl: isAllowedImageUrl,
        headers: { Accept: 'image/*' },
        fetchImpl,
        signal
      });
      rawBuf = res.buffer;
    }

    if (!rawBuf || !rawBuf.length) return '';

    const processed = await sharp(rawBuf)
      .rotate()
      .resize(440, 440, { fit: 'cover', position: 'centre' })
      .jpeg({ quality: 90, mozjpeg: true })
      .toBuffer();

    return `data:image/jpeg;base64,${processed.toString('base64')}`;
  } catch {
    return '';
  }
}

module.exports = {
  USER_AGENT,
  NETEASE_HEADERS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_IMAGE_TIMEOUT_MS,
  MAX_REDIRECTS,
  safeFetch,
  resolveShortUrl,
  fetchJson,
  fetchHtml,
  fetchSong,
  fetchAlbum,
  fetchPlaylist,
  fetchNeteaseResource,
  fetchCoverDataUri,
  parseSongFromHtml,
  parsePlaylistFromHtml,
  decodeHtmlEntities,
  cleanText,
  formatDurationMs,
  formatDateFromMs,
  formatCount,
  normalizeCoverUrl,
  pickSubtitle,
  resolveSongStatusBadge
};
