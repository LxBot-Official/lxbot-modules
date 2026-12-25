'use strict';

const NETEASE_PAGE_HOSTS = new Set([
  'music.163.com',
  'y.music.163.com',
  'm.music.163.com',
  'interface.music.163.com',
  'interface3.music.163.com'
]);

const NETEASE_SHORT_HOSTS = new Set(['163cn.tv']);

const NETEASE_ALL_PAGE_HOSTS = new Set([
  ...NETEASE_PAGE_HOSTS,
  ...NETEASE_SHORT_HOSTS
]);

const IMAGE_HOST_RE = /^(?:p[1-9]\d?\.)?music\.126\.net$/i;
const VALID_ID_RE = /^[1-9]\d{0,15}$/;
const SHORT_CODE_RE = /^\/([A-Za-z0-9_-]{2,48})\/?$/;

// Stop before parentheses, quotes, brackets, whitespace, and CJK punctuation so share copy like
// "分享xxx的单曲《xxx》: https://y.music.163.com/m/song?id=123(@网易云音乐)" extracts cleanly.
const URL_PATTERN = /https?:\/\/[^\s<>"'`()[\]{}，。；！？、（）【】《》「」『』]+/giu;
const JUMP_URL_PATTERN = /\b(?:jump_url|jumpUrl|share_url|shareUrl|target_url|musicUrl|music_url|url)\s*[:=]\s*["']?(https?:\/\/[^\s<>"'`()[\]{}，。；！？、（）【】《》「」『』]+)/giu;

function decodeBasicEntities(value) {
  return String(value ?? '')
    .replace(/&amp;/gi, '&')
    .replace(/&#x26;/gi, '&')
    .replace(/&#38;/g, '&');
}

function cleanUrlCandidate(raw) {
  if (typeof raw !== 'string') return '';
  return decodeBasicEntities(raw)
    .trim()
    .replace(/^<+|>+$/g, '')
    .replace(/[),.;!?\]}'"，。；！？、（）【】《》「」『』]+$/u, '');
}

function parseSafeHttpUrl(raw) {
  const candidate = cleanUrlCandidate(raw);
  if (!candidate) return null;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.port) return null;
  return url;
}

function isAllowedPageHost(hostname) {
  return typeof hostname === 'string' && NETEASE_ALL_PAGE_HOSTS.has(hostname.toLowerCase());
}

function isAllowedPageUrl(raw) {
  const url = parseSafeHttpUrl(raw);
  return Boolean(url && isAllowedPageHost(url.hostname));
}

function isAllowedImageHost(hostname) {
  return typeof hostname === 'string' && IMAGE_HOST_RE.test(hostname.trim().toLowerCase());
}

function isAllowedImageUrl(raw) {
  const url = parseSafeHttpUrl(raw);
  return Boolean(url && isAllowedImageHost(url.hostname));
}

function buildCanonicalUrl(kind, id) {
  if (!VALID_ID_RE.test(String(id || ''))) return '';
  if (kind === 'song' || kind === 'album' || kind === 'playlist') {
    return `https://music.163.com/#/${kind}?id=${id}`;
  }
  return '';
}

function extractKindAndIdFromPathAndQuery(pathname, searchParams) {
  const cleanPath = String(pathname || '').replace(/\/+/g, '/');
  const queryId = searchParams?.get('id') || '';

  // Match /song, /m/song, /song/12345, /m/song/12345, /album, /playlist, /my/m/music/playlist, /discover/toplist
  const routePatterns = [
    { kind: 'song', re: /^\/(?:m\/)?song(?:\/([1-9]\d{0,15}))?\/?$/i },
    { kind: 'album', re: /^\/(?:m\/)?album(?:\/([1-9]\d{0,15}))?\/?$/i },
    { kind: 'playlist', re: /^\/(?:(?:my\/m\/music|m|discover)\/)?(?:playlist|toplist)(?:\/([1-9]\d{0,15}))?\/?$/i }
  ];

  for (const { kind, re } of routePatterns) {
    const match = cleanPath.match(re);
    if (!match) continue;
    const id = match[1] || queryId;
    if (VALID_ID_RE.test(id)) {
      return {
        kind,
        id,
        key: `${kind}:${id}`,
        url: buildCanonicalUrl(kind, id)
      };
    }
  }

  return null;
}

function parseNeteaseUrl(raw) {
  const url = parseSafeHttpUrl(raw);
  if (!url) return null;

  const host = url.hostname.toLowerCase();

  // Short link: https://163cn.tv/xxxx
  if (NETEASE_SHORT_HOSTS.has(host)) {
    const match = url.pathname.match(SHORT_CODE_RE);
    if (!match) return null;
    const shortCode = match[1];
    return {
      kind: 'short',
      shortCode,
      key: `short:${shortCode}`,
      url: `https://163cn.tv/${shortCode}`
    };
  }

  if (!NETEASE_PAGE_HOSTS.has(host)) return null;

  // 1) Check hash route first: https://music.163.com/#/song?id=186016
  if (url.hash && url.hash.startsWith('#')) {
    const rawHash = url.hash.slice(1).trim();
    if (rawHash.startsWith('/')) {
      try {
        const hashUrl = new URL(`https://music.163.com${rawHash}`);
        const fromHash = extractKindAndIdFromPathAndQuery(hashUrl.pathname, hashUrl.searchParams);
        if (fromHash) return fromHash;
      } catch {
        // ignore malformed hash fragment
      }
    }
  }

  // 2) Check regular path & query: https://music.163.com/song?id=186016 or https://y.music.163.com/m/song?id=186016&...
  const fromPath = extractKindAndIdFromPathAndQuery(url.pathname, url.searchParams);
  if (fromPath) return fromPath;

  return null;
}

function collectCandidateStrings(value, out, depth = 0) {
  if (value === null || value === undefined || depth > 6) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCandidateStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const priorityKeys = [
      'jump_url', 'jumpUrl', 'share_url', 'shareUrl', 'target_url',
      'musicUrl', 'music_url', 'url', 'href'
    ];
    for (const key of priorityKeys) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        collectCandidateStrings(value[key], out, depth + 1);
      }
    }
    for (const [key, val] of Object.entries(value)) {
      if (!priorityKeys.includes(key)) {
        collectCandidateStrings(val, out, depth + 1);
      }
    }
  }
}

function extractNeteaseUrl(...values) {
  const sources = [];
  for (const value of values) {
    collectCandidateStrings(value, sources);
  }

  for (const source of sources) {
    const direct = parseNeteaseUrl(source);
    if (direct) return direct;

    JUMP_URL_PATTERN.lastIndex = 0;
    let jumpMatch;
    while ((jumpMatch = JUMP_URL_PATTERN.exec(source)) !== null) {
      const parsed = parseNeteaseUrl(jumpMatch[1]);
      if (parsed) return parsed;
    }

    URL_PATTERN.lastIndex = 0;
    let match;
    while ((match = URL_PATTERN.exec(source)) !== null) {
      const parsed = parseNeteaseUrl(match[0]);
      if (parsed) return parsed;
    }
  }

  return null;
}

function createDedupCache({
  windowMs = 60 * 1000,
  maxEntries = 256,
  now = () => Date.now()
} = {}) {
  const seen = new Map();
  const inFlight = new Set();

  function prune(current) {
    for (const [key, ts] of seen.entries()) {
      if (current - ts >= windowMs) {
        seen.delete(key);
      }
    }
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  function isDuplicate(key) {
    if (!key) return false;
    const normalized = String(key);
    if (inFlight.has(normalized)) return true;
    const current = now();
    prune(current);
    const ts = seen.get(normalized);
    return typeof ts === 'number' && current - ts >= 0 && current - ts < windowMs;
  }

  function acquire(key) {
    if (!key) return false;
    const normalized = String(key);
    if (isDuplicate(normalized)) return false;
    inFlight.add(normalized);
    return true;
  }

  function commit(key) {
    if (!key) return;
    const normalized = String(key);
    inFlight.delete(normalized);
    const current = now();
    prune(current);
    seen.set(normalized, current);
  }

  function release(key) {
    if (!key) return;
    inFlight.delete(String(key));
  }

  function clear() {
    seen.clear();
    inFlight.clear();
  }

  return {
    isDuplicate,
    acquire,
    commit,
    release,
    clear,
    size: () => seen.size
  };
}

module.exports = {
  NETEASE_PAGE_HOSTS,
  NETEASE_SHORT_HOSTS,
  NETEASE_ALL_PAGE_HOSTS,
  VALID_ID_RE,
  cleanUrlCandidate,
  parseSafeHttpUrl,
  isAllowedPageHost,
  isAllowedPageUrl,
  isAllowedImageHost,
  isAllowedImageUrl,
  buildCanonicalUrl,
  parseNeteaseUrl,
  extractNeteaseUrl,
  createDedupCache
};
