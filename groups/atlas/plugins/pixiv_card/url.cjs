'use strict';

const PIXIV_HOSTS = new Set([
  'pixiv.net',
  'www.pixiv.net',
  'touch.pixiv.net',
  'm.pixiv.net'
]);

const URL_PATTERN = /https?:\/\/[^\s<>"'`[\]{}，。；！？、）】》」』]+/giu;
const JUMP_URL_PATTERN = /\b(?:jump_url|jumpUrl|share_url|shareUrl|target_url|url)\s*[:=]\s*["']?(https?:\/\/[^\s<>"'`[\]{}，。；！？、）】》」』]+)/giu;

function cleanUrlCandidate(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^<+|>+$/g, '')
    .replace(/[),.;!?\]}'"，。；！？、）】》」』]+$/u, '');
}

function parsePixivUrl(raw) {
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
  if (!PIXIV_HOSTS.has(url.hostname.toLowerCase())) return null;

  const parts = url.pathname.split('/').filter(Boolean);
  let id = null;

  // /artworks/<id>, /en/artworks/<id>, /zh-hans/artworks/<id>, /i/<id>, /en/i/<id>
  const artworkIdx = parts.findIndex(part => /^(?:artworks|i)$/i.test(part));
  if (artworkIdx >= 0 && artworkIdx <= 1) {
    if (artworkIdx === 0 || /^[a-z]{2}(?:-[a-z]{2,8})?$/i.test(parts[0])) {
      const maybeId = parts[artworkIdx + 1] || '';
      if (/^\d{1,12}$/.test(maybeId)) {
        id = maybeId;
      }
    }
  }

  // Legacy /member_illust.php?mode=medium&illust_id=<id> or ?illust_id=<id>
  if (!id && url.searchParams.has('illust_id')) {
    const queryId = url.searchParams.get('illust_id') || '';
    if (/^\d{1,12}$/.test(queryId)) {
      id = queryId;
    }
  }

  if (!id) return null;
  return {
    id,
    url: `https://www.pixiv.net/artworks/${id}`
  };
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
    // Prioritize known share-card link fields first
    const priorityKeys = ['jump_url', 'jumpUrl', 'share_url', 'shareUrl', 'target_url', 'url', 'href'];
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

function extractPixivUrl(...values) {
  const sources = [];
  for (const value of values) {
    collectCandidateStrings(value, sources);
  }

  for (const source of sources) {
    // Check direct URL string first
    const direct = parsePixivUrl(source);
    if (direct) return direct;

    // Check explicit jump_url / url fields inside QQ share text
    JUMP_URL_PATTERN.lastIndex = 0;
    let jumpMatch;
    while ((jumpMatch = JUMP_URL_PATTERN.exec(source)) !== null) {
      const parsed = parsePixivUrl(jumpMatch[1]);
      if (parsed) return parsed;
    }

    // Fall back to general URL scan
    URL_PATTERN.lastIndex = 0;
    let match;
    while ((match = URL_PATTERN.exec(source)) !== null) {
      const parsed = parsePixivUrl(match[0]);
      if (parsed) return parsed;
    }
  }

  return null;
}

function createDedupCache({
  windowMs = 90 * 1000,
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

  function isDuplicate(id) {
    if (!id) return false;
    const key = String(id);
    if (inFlight.has(key)) return true;
    const current = now();
    prune(current);
    const ts = seen.get(key);
    return typeof ts === 'number' && current - ts >= 0 && current - ts < windowMs;
  }

  function acquire(id) {
    if (!id) return false;
    const key = String(id);
    if (isDuplicate(key)) return false;
    inFlight.add(key);
    return true;
  }

  function commit(id) {
    if (!id) return;
    const key = String(id);
    inFlight.delete(key);
    const current = now();
    prune(current);
    seen.set(key, current);
  }

  function release(id) {
    if (!id) return;
    inFlight.delete(String(id));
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
  PIXIV_HOSTS,
  cleanUrlCandidate,
  parsePixivUrl,
  extractPixivUrl,
  createDedupCache
};
