'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const sharp = require('sharp');

const execFileAsync = promisify(execFile);

const PIXIV_API_HOSTS = new Set(['www.pixiv.net', 'pixiv.net']);
const PIXIV_ASSET_HOSTS = new Set(['i.pximg.net', 's.pximg.net']);

const MAX_API_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 100_000_000; // 10000 x 10000
const API_TIMEOUT_MS = 10_000;
const IMAGE_TIMEOUT_MS = 18_000;
const AVATAR_TIMEOUT_MS = 6_000;

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const BASE_HEADERS = Object.freeze({
  'User-Agent': USER_AGENT,
  Referer: 'https://www.pixiv.net/',
  'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7'
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function numberOrZero(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 0;
}

function proxyFromEnvironment() {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    ''
  );
}

function validateRequestUrl(raw, allowedHosts) {
  const target = new URL(raw);
  if (target.protocol !== 'https:' || target.username || target.password || target.port) {
    throw new Error(`Disallowed URL: ${raw}`);
  }
  if (allowedHosts && !allowedHosts.has(target.hostname.toLowerCase())) {
    throw new Error(`Disallowed host: ${target.hostname}`);
  }
  return target;
}

function trustedImageUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096) return null;
  try {
    return validateRequestUrl(raw.trim(), PIXIV_ASSET_HOSTS);
  } catch {
    return null;
  }
}

async function fetchBufferViaFetch(url, {
  timeoutMs = 10_000,
  maxBytes = 8 * 1024 * 1024,
  headers = {},
  redirects = 4,
  allowedHosts
} = {}) {
  let currentUrl = url;
  for (let hop = 0; hop <= Math.max(0, redirects); hop += 1) {
    validateRequestUrl(currentUrl, allowedHosts);
    const res = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { ...BASE_HEADERS, ...headers },
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (res.body) await res.body.cancel().catch(() => {});
      if (!location || hop === Math.max(0, redirects)) {
        const err = new Error(`Too many redirects for ${url}`);
        err.statusCode = res.status;
        throw err;
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (res.status !== 200) {
      if (res.body) await res.body.cancel().catch(() => {});
      const err = new Error(`Pixiv request failed with HTTP ${res.status}`);
      err.statusCode = res.status;
      throw err;
    }

    const contentLength = Number(res.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      if (res.body) await res.body.cancel().catch(() => {});
      throw new Error(`Response exceeds ${maxBytes} bytes`);
    }

    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response exceeds ${maxBytes} bytes`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  throw new Error(`Too many redirects for ${url}`);
}

async function fetchBufferViaCurl(url, {
  timeoutMs = 10_000,
  maxBytes = 8 * 1024 * 1024,
  headers = {},
  redirects = 4,
  allowedHosts
} = {}) {
  validateRequestUrl(url, allowedHosts);
  const tempPath = path.join(os.tmpdir(), `pixiv-card-${process.pid}-${randomUUID()}.bin`);
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = [
    '--silent', '--show-error', '--location',
    '--max-redirs', String(Math.max(0, redirects)),
    '--max-time', String(seconds),
    '--max-filesize', String(maxBytes),
    '--proto', '=https', '--proto-redir', '=https',
    '--output', tempPath,
    '--write-out', '%{http_code}\n%{url_effective}'
  ];

  const merged = { ...BASE_HEADERS, ...headers };
  for (const [name, value] of Object.entries(merged)) {
    if (value !== undefined && value !== null) {
      args.push('--header', `${name}: ${value}`);
    }
  }

  const proxy = proxyFromEnvironment();
  if (proxy) args.push('--proxy', proxy);
  args.push('--', url);

  try {
    const result = await execFileAsync('curl', args, {
      encoding: 'utf8',
      timeout: timeoutMs + 3000,
      maxBuffer: 64 * 1024,
      windowsHide: true
    });
    const lines = String(result.stdout || '').trimEnd().split('\n');
    const statusCode = Number(lines.at(-2));
    const effectiveUrl = lines.at(-1) || url;
    validateRequestUrl(effectiveUrl, allowedHosts);
    if (statusCode !== 200) {
      const err = new Error(`Pixiv request failed with HTTP ${statusCode}`);
      err.statusCode = statusCode;
      throw err;
    }
    const bytes = fs.readFileSync(tempPath);
    if (bytes.length > maxBytes) {
      throw new Error(`Response exceeds ${maxBytes} bytes`);
    }
    return bytes;
  } finally {
    try { fs.unlinkSync(tempPath); } catch { /* ignore */ }
  }
}

async function fetchBuffer(url, options = {}) {
  const hasProxy = Boolean(proxyFromEnvironment());
  const useNativeFetch = !hasProxy || process.env.NODE_USE_ENV_PROXY === '1';
  if (useNativeFetch && typeof fetch === 'function') {
    return fetchBufferViaFetch(url, options);
  }
  return fetchBufferViaCurl(url, options);
}

async function fetchJson(url, options = {}) {
  const bytes = await fetchBuffer(url, {
    ...options,
    maxBytes: options.maxBytes || MAX_API_BYTES,
    allowedHosts: options.allowedHosts || PIXIV_API_HOSTS,
    headers: {
      Accept: 'application/json',
      Referer: 'https://www.pixiv.net/',
      ...options.headers
    }
  });
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    error.message = `Pixiv API returned invalid JSON: ${error.message}`;
    throw error;
  }
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatCount(value) {
  if (value === null || value === undefined || value === '') return '-';
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '-';
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, '')}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}万`;
  return Math.round(n).toLocaleString('en-US');
}

function formatPublishDate(rawDate) {
  if (!rawDate || typeof rawDate !== 'string') return '';
  const d = new Date(rawDate);
  if (Number.isNaN(d.getTime())) return '';
  // Display in UTC+8 (Asia/Shanghai) for consistent Chinese group UX
  const shifted = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const min = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function normalizeTagItems(raw) {
  const source = Array.isArray(raw) ? raw : (Array.isArray(raw?.tags) ? raw.tags : []);
  const seen = new Set();
  const items = [];

  for (const item of source) {
    const name = typeof item === 'string'
      ? item.trim()
      : firstString(item?.tag, item?.name);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    // On ?lang=zh, Pixiv populates Chinese translation under item.translation.en or item.translation.zh
    const rawTrans = isPlainObject(item?.translation)
      ? firstString(item.translation.zh, item.translation['zh-cn'], item.translation.en)
      : '';
    const hasChinese = /[\u4e00-\u9fff]/.test(rawTrans);
    const showTranslation = Boolean(
      rawTrans &&
      hasChinese &&
      rawTrans.toLowerCase() !== key &&
      Array.from(rawTrans).length <= 10
    );

    items.push({
      name,
      translation: showTranslation ? rawTrans : '',
      isRestrictedTag: /^r-?18g?$/i.test(name)
    });
    if (items.length >= 12) break;
  }

  return items;
}

function detectRestriction(body, tagItems) {
  const xRestrict = Number(body.xRestrict ?? body.xrestrict ?? body.x_restrict);
  if (Number.isFinite(xRestrict) && xRestrict >= 2) {
    return {
      restricted: true,
      restriction: 'R-18G',
      restrictKind: 'r18g',
      restrictReason: '该作品标记为 R-18G 限制级内容，请前往 Pixiv 登录后查看'
    };
  }
  if (Number.isFinite(xRestrict) && xRestrict >= 1) {
    return {
      restricted: true,
      restriction: 'R-18',
      restrictKind: 'r18',
      restrictReason: '该作品标记为 R-18 成人向内容，请前往 Pixiv 登录后查看'
    };
  }

  // Only inspect THIS artwork's own tags (never scan body.userIllusts!)
  for (const tag of tagItems) {
    if (/^r-?18g$/i.test(tag.name)) {
      return {
        restricted: true,
        restriction: 'R-18G',
        restrictKind: 'r18g',
        restrictReason: '该作品包含 R-18G 标签，请前往 Pixiv 登录后查看'
      };
    }
    if (/^r-?18$/i.test(tag.name)) {
      return {
        restricted: true,
        restriction: 'R-18',
        restrictKind: 'r18',
        restrictReason: '该作品包含 R-18 标签，请前往 Pixiv 登录后查看'
      };
    }
  }

  if (Number(body.restrict) > 0 || body.isPrivate === true || body.isMasked === true) {
    return {
      restricted: true,
      restriction: '受限内容',
      restrictKind: 'limited',
      restrictReason: '该作品设置了访问限制，请前往 Pixiv 登录后查看'
    };
  }

  // Explicit literal `urls: null` indicates anonymous access is restricted
  if (body.urls === null) {
    return {
      restricted: true,
      restriction: '受限内容',
      restrictKind: 'limited',
      restrictReason: '匿名接口未开放该作品预览图，请前往 Pixiv 登录后查看'
    };
  }

  return {
    restricted: false,
    restriction: '',
    restrictKind: '',
    restrictReason: ''
  };
}

function extractAvatarCandidates(body, authorId) {
  const rawList = [];
  const push = url => {
    if (typeof url !== 'string' || !url.trim()) return;
    if (/no_profile/i.test(url)) return;
    const trusted = trustedImageUrl(url);
    if (!trusted) return;
    const href = trusted.href;
    // Upgrade 50px avatar thumbnail to crisp 170px version first, keeping original as fallback
    const hiRes = href.replace(/_50(\.[a-z0-9]+)$/i, '_170$1');
    if (hiRes !== href && !rawList.includes(hiRes)) rawList.push(hiRes);
    if (!rawList.includes(href)) rawList.push(href);
  };

  push(body.profileImageUrl);
  push(body.user?.profileImageUrl);
  push(body.author_details?.profile_img?.main);

  if (isPlainObject(body.userIllusts)) {
    for (const entry of Object.values(body.userIllusts)) {
      if (!isPlainObject(entry) || !entry.profileImageUrl) continue;
      if (authorId && entry.userId && String(entry.userId) !== String(authorId)) continue;
      push(entry.profileImageUrl);
      if (rawList.length >= 2) break;
    }
  }
  return rawList;
}

function unwrapPixivBody(raw) {
  if (!isPlainObject(raw)) return null;
  if (isPlainObject(raw.body)) return raw.body;
  if (isPlainObject(raw.illust)) return raw.illust;
  if (isPlainObject(raw.data)) return raw.data;
  return raw;
}

function isRestrictedError(error) {
  if (!error) return false;
  if (error.statusCode === 401 || error.statusCode === 403) return true;
  const message = String(error.message || error).toLowerCase();
  return /login|log in|not authorized|private|restricted|受限|登录|ログイン/.test(message);
}

function makeRestrictedError(message = '该作品需要登录或作者权限才能查看') {
  const err = new Error(message);
  err.isRestricted = true;
  return err;
}

function makeRestrictedCard(id, canonicalUrl, message = '该作品需要登录或作者权限才能查看') {
  return {
    id: String(id),
    url: canonicalUrl,
    title: '受限 Pixiv 作品',
    authorName: 'Pixiv 画师',
    authorId: '',
    avatarCandidates: [],
    description: '',
    createDate: '',
    createDateText: '',
    illustType: 0,
    aiType: 1,
    pageCount: 1,
    width: 0,
    height: 0,
    tags: [],
    tagItems: [],
    stats: { likes: 0, bookmarks: 0, views: 0, comments: 0 },
    restricted: true,
    restriction: '受限内容',
    restrictKind: 'limited',
    restrictReason: message || '该作品需要登录或作者权限才能查看',
    imageUrl: '',
    needsPagesLookup: false
  };
}

function normalizeArtworkPayload(raw, id, canonicalUrl = `https://www.pixiv.net/artworks/${id}`) {
  if (!isPlainObject(raw)) throw new Error('Pixiv API returned an empty response');
  if (raw.error === true) {
    const message = firstString(raw.message, raw.errorMessage, raw.body?.message) || 'Pixiv API returned an error';
    if (/not found|不存在|見つかりません|deleted|删除/i.test(message)) {
      const err = new Error(message);
      err.statusCode = 404;
      throw err;
    }
    if (isRestrictedError(new Error(message))) {
      throw makeRestrictedError(message);
    }
    throw new Error(message);
  }

  const body = unwrapPixivBody(raw);
  if (!isPlainObject(body) || (!body.id && !body.illustId && !body.title && !body.illustTitle && !body.userName)) {
    if (raw.status === 401 || raw.status === 403 || raw.code === 401 || raw.code === 403) {
      throw makeRestrictedError();
    }
    throw new Error('Pixiv API returned no artwork data');
  }

  const tagItems = normalizeTagItems(body.tags);
  const restrictionInfo = detectRestriction(body, tagItems);
  const urls = isPlainObject(body.urls) ? body.urls : {};

  // Prefer master1200 (`regular`) over huge multi-megabyte `original` for fast, reliable preview rendering
  const rawImageUrl = restrictionInfo.restricted
    ? ''
    : firstString(urls.regular, urls.small, urls.original, urls.thumb, urls.mini, body.imageUrl, body.originalUrl);
  const trusted = rawImageUrl ? trustedImageUrl(rawImageUrl) : null;

  const user = isPlainObject(body.user) ? body.user : {};
  const idValue = String(body.id || body.illustId || id);
  const authorId = firstString(
    body.userId !== undefined ? String(body.userId) : '',
    body.user_id !== undefined ? String(body.user_id) : '',
    user.id !== undefined ? String(user.id) : ''
  );
  const createDate = firstString(body.createDate, body.create_date, body.uploadDate);

  return {
    id: idValue,
    url: canonicalUrl,
    title: firstString(body.title, body.illustTitle) || `Pixiv 作品 #${idValue}`,
    authorName: firstString(body.userName, body.user_name, user.name) || '未知画师',
    authorId,
    avatarCandidates: restrictionInfo.restricted ? [] : extractAvatarCandidates(body, authorId),
    description: stripHtml(body.description || body.illustComment),
    createDate,
    createDateText: formatPublishDate(createDate),
    illustType: numberOrZero(body.illustType, body.illust_type),
    aiType: numberOrZero(body.aiType, body.ai_type),
    pageCount: Math.max(1, numberOrZero(body.pageCount, body.page_count, body.pages, 1)),
    width: numberOrZero(body.width),
    height: numberOrZero(body.height),
    tags: tagItems.map(t => t.name),
    tagItems,
    stats: {
      likes: numberOrZero(body.likeCount, body.total_likes, body.likes),
      bookmarks: numberOrZero(body.bookmarkCount, body.total_bookmarks, body.bookmarks),
      views: numberOrZero(body.viewCount, body.total_view, body.views),
      comments: numberOrZero(body.commentCount, body.total_comments, body.comments)
    },
    ...restrictionInfo,
    imageUrl: trusted ? trusted.href : '',
    needsPagesLookup: !restrictionInfo.restricted && !trusted
  };
}

function normalizePageList(raw) {
  const list = Array.isArray(raw?.body)
    ? raw.body
    : (Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : []));

  return list
    .map((page, index) => {
      const urls = isPlainObject(page?.urls) ? page.urls : {};
      const candidate = firstString(urls.regular, urls.small, urls.original, urls.thumb_mini, page?.imageUrl);
      const trusted = trustedImageUrl(candidate);
      if (!trusted) return null;
      return {
        index,
        imageUrl: trusted.href,
        width: numberOrZero(page?.width),
        height: numberOrZero(page?.height)
      };
    })
    .filter(Boolean);
}

async function fetchArtwork(id, canonicalUrl, {
  requestJson = fetchJson,
  apiTimeoutMs = API_TIMEOUT_MS
} = {}) {
  const illustEndpoint = `https://www.pixiv.net/ajax/illust/${id}?lang=zh`;
  let raw;
  try {
    raw = await requestJson(illustEndpoint, {
      timeoutMs: apiTimeoutMs,
      allowedHosts: PIXIV_API_HOSTS
    });
  } catch (error) {
    if (error?.isRestricted || error?.statusCode === 401 || error?.statusCode === 403 || isRestrictedError(error)) {
      return makeRestrictedCard(id, canonicalUrl, error.message);
    }
    throw error;
  }

  let card;
  try {
    card = normalizeArtworkPayload(raw, id, canonicalUrl);
  } catch (error) {
    if (error?.isRestricted || isRestrictedError(error)) {
      return makeRestrictedCard(id, canonicalUrl, error.message);
    }
    throw error;
  }

  // For SFW works whose anonymous `/ajax/illust/{id}` returns all-null `urls` fields (e.g. sl=4),
  // resolve page preview URLs via `/ajax/illust/{id}/pages?lang=zh`.
  // Restricted works (R-18 / R-18G / private / explicit `urls: null`) NEVER touch `/pages`.
  if (!card.restricted && card.needsPagesLookup) {
    try {
      const pagesRaw = await requestJson(`https://www.pixiv.net/ajax/illust/${id}/pages?lang=zh`, {
        timeoutMs: apiTimeoutMs,
        allowedHosts: PIXIV_API_HOSTS
      });
      const pages = normalizePageList(pagesRaw);
      if (pages.length > 0) {
        card.imageUrl = pages[0].imageUrl;
        card.width = card.width || pages[0].width;
        card.height = card.height || pages[0].height;
        card.pageCount = Math.max(card.pageCount, pages.length);
      }
    } catch (error) {
      // 401/403/404 on pages endpoint means anonymous preview is unavailable; handled cleanly below.
      if (error && ![401, 403, 404].includes(error.statusCode) && !isRestrictedError(error)) {
        // Non-auth transient failure on pages: still fall through to restricted-preview check below
      }
    }

    if (!card.imageUrl) {
      card.restricted = true;
      card.restriction = '受限内容';
      card.restrictKind = 'limited';
      card.restrictReason = '匿名接口未开放该作品预览图，请前往 Pixiv 登录后查看';
      card.avatarCandidates = [];
    }
  }

  return card;
}

async function preparePreviewImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  try {
    const base = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).rotate();
    const meta = await base.metadata();
    if (!meta.width || !meta.height) return null;

    const resized = base.resize({
      width: 1440,
      height: 1800,
      fit: 'inside',
      withoutEnlargement: true
    });

    const mime = meta.hasAlpha ? 'image/png' : 'image/jpeg';
    const result = meta.hasAlpha
      ? await resized.png({ compressionLevel: 7 }).toBuffer({ resolveWithObject: true })
      : await resized.jpeg({ quality: 90, mozjpeg: true }).toBuffer({ resolveWithObject: true });

    return {
      dataUri: `data:${mime};base64,${result.data.toString('base64')}`,
      width: result.info.width || meta.width,
      height: result.info.height || meta.height,
      naturalWidth: meta.width,
      naturalHeight: meta.height
    };
  } catch {
    return null;
  }
}

async function prepareAvatarImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  try {
    const encoded = await sharp(bytes, { limitInputPixels: 16_000_000 })
      .rotate()
      .resize(96, 96, { fit: 'cover' })
      .jpeg({ quality: 88 })
      .toBuffer();
    return `data:image/jpeg;base64,${encoded.toString('base64')}`;
  } catch {
    return null;
  }
}

async function fetchArtworkMedia(card, {
  requestBuffer = fetchBuffer,
  imageTimeoutMs = IMAGE_TIMEOUT_MS,
  avatarTimeoutMs = AVATAR_TIMEOUT_MS
} = {}) {
  if (card.restricted) {
    return { preview: null, avatarDataUri: null, imageFailed: false };
  }

  const imageHeaders = {
    Referer: 'https://www.pixiv.net/',
    'User-Agent': USER_AGENT,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
  };

  const previewPromise = (async () => {
    const trusted = trustedImageUrl(card.imageUrl);
    if (!trusted) return null;
    try {
      const bytes = await requestBuffer(trusted.href, {
        timeoutMs: imageTimeoutMs,
        maxBytes: MAX_IMAGE_BYTES,
        headers: imageHeaders,
        allowedHosts: PIXIV_ASSET_HOSTS
      });
      return await preparePreviewImage(bytes);
    } catch {
      return null;
    }
  })();

  const avatarPromise = (async () => {
    for (const candidate of card.avatarCandidates || []) {
      const trusted = trustedImageUrl(candidate);
      if (!trusted) continue;
      try {
        const bytes = await requestBuffer(trusted.href, {
          timeoutMs: avatarTimeoutMs,
          maxBytes: MAX_AVATAR_BYTES,
          headers: imageHeaders,
          allowedHosts: PIXIV_ASSET_HOSTS
        });
        const uri = await prepareAvatarImage(bytes);
        if (uri) return uri;
      } catch {
        // Try next candidate or gracefully fall back to monogram avatar
      }
    }
    return null;
  })();

  const [preview, avatarDataUri] = await Promise.all([previewPromise, avatarPromise]);
  return {
    preview,
    avatarDataUri,
    imageFailed: !preview
  };
}

module.exports = {
  PIXIV_API_HOSTS,
  PIXIV_ASSET_HOSTS,
  MAX_API_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  USER_AGENT,
  validateRequestUrl,
  trustedImageUrl,
  fetchBuffer,
  fetchJson,
  stripHtml,
  formatCount,
  formatPublishDate,
  normalizeTagItems,
  detectRestriction,
  normalizeArtworkPayload,
  normalizePageList,
  makeRestrictedCard,
  fetchArtwork,
  preparePreviewImage,
  prepareAvatarImage,
  fetchArtworkMedia
};
