'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const sharp = require('sharp');
const { h } = require('@lxbot/plugin-sdk');

const PIXIV_HOSTS = new Set(['pixiv.net', 'www.pixiv.net', 'touch.pixiv.net']);
const PIXIV_API_HOSTS = new Set(['www.pixiv.net', 'pixiv.net', 'api.pixiv.moe']);
const PIXIV_ASSET_HOSTS = new Set(['i.pximg.net', 's.pximg.net', 'imgaz.pixiv.net']);
const DEFAULT_API_ENDPOINTS = [
  id => `https://www.pixiv.net/ajax/illust/${id}?lang=zh`,
  id => `https://api.pixiv.moe/illust/${id}`
];
const STANDALONE_URL_RE = /^<?https?:\/\/\S+>?$/i;
const MAX_API_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 4096 * 4096;
const IMAGE_TIMEOUT_MS = 12000;
const API_TIMEOUT_MS = 9000;

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function fetchBuffer(url, {
  timeoutMs = 8000,
  maxBytes = 8 * 1024 * 1024,
  headers = {},
  redirects = 4,
  allowedHosts
} = {}) {
  return new Promise((resolve, reject) => {
    if (redirects < 0) return reject(new Error(`Too many redirects for ${url}`));

    let target;
    try {
      target = new URL(url);
    } catch (error) {
      return reject(error);
    }
    if (target.protocol !== 'https:' || target.username || target.password || target.port) {
      return reject(new Error(`Disallowed URL: ${url}`));
    }
    if (allowedHosts && !allowedHosts.has(target.hostname.toLowerCase())) {
      return reject(new Error(`Disallowed Pixiv host: ${target.hostname}`));
    }

    const request = https.get(url, {
      headers: {
        'User-Agent': 'lxbot-pixiv-card/1.0',
        'Accept': '*/*',
        'Accept-Encoding': 'identity',
        ...headers
      }
    }, response => {
      response.on('error', reject);
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        const nextUrl = new URL(response.headers.location, url).toString();
        resolve(fetchBuffer(nextUrl, {
          timeoutMs,
          maxBytes,
          headers,
          redirects: redirects - 1,
          allowedHosts
        }));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        const error = new Error(`Pixiv request failed with HTTP ${response.statusCode}`);
        error.statusCode = response.statusCode;
        reject(error);
        return;
      }

      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy(new Error(`Pixiv response exceeds ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`Pixiv request timeout after ${timeoutMs}ms`));
    });
    request.on('error', reject);
  });
}

async function fetchJson(url, options = {}) {
  const bytes = await fetchBuffer(url, {
    ...options,
    maxBytes: options.maxBytes || MAX_API_BYTES,
    allowedHosts: options.allowedHosts || PIXIV_API_HOSTS,
    headers: {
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

function cleanUrlCandidate(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^<+|>+$/g, '').replace(/[),.;!?\]}'"，。；！？、）】]+$/u, '');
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
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !PIXIV_HOSTS.has(url.hostname.toLowerCase())) {
    return null;
  }

  const parts = url.pathname.split('/').filter(Boolean);
  let id = null;
  const artworkIndex = parts.findIndex(part => /^(?:artworks|i)$/i.test(part));
  if (artworkIndex >= 0 && /^\d{1,12}$/.test(parts[artworkIndex + 1] || '')) {
    id = parts[artworkIndex + 1];
  }
  if (!id && /^(?:member_illust\.php|member\.php)$/i.test(parts.at(-1) || '')) {
    id = url.searchParams.get('illust_id');
  }
  if (!id && url.searchParams.has('illust_id')) {
    id = url.searchParams.get('illust_id');
  }
  if (!/^\d{1,12}$/.test(String(id || ''))) return null;
  return {
    id: String(id),
    url: `https://www.pixiv.net/artworks/${id}`
  };
}

function extractPixivUrl(...values) {
  const sources = values.flatMap(value => {
    if (typeof value === 'string') return [value];
    if (!value || typeof value !== 'object') return [];
    try {
      return [JSON.stringify(value)];
    } catch {
      return [];
    }
  });
  const urlPattern = /https?:\/\/[^\s<>"'`\[\]{}，。；！？、）】]+/giu;
  for (const source of sources) {
    const jump = source.match(/\b(?:jump_url|url|share_url)\s*[:=]\s*["']?(https?:\/\/[^\s<>"'`\[\]{}，。；！？、）】]+)/iu);
    const candidates = jump ? [jump[1], ...(source.match(urlPattern) || [])] : (source.match(urlPattern) || []);
    for (const candidate of candidates) {
      const parsed = parsePixivUrl(candidate);
      if (parsed) return parsed;
    }
  }
  return null;
}

function numberOrZero(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return 0;
}

function firstString(...values) {
  return values.find(value => typeof value === 'string' && value.trim())?.trim() || '';
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function formatCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  if (number >= 100000000) return `${(number / 100000000).toFixed(1)}亿`;
  if (number >= 10000) return `${(number / 10000).toFixed(1)}万`;
  return String(Math.max(0, Math.round(number)));
}

function normalizeTags(raw) {
  const source = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.tags) ? raw.tags : []);
  return source.map(item => {
    if (typeof item === 'string') return item.trim();
    return firstString(item?.tag, item?.name);
  }).filter(Boolean).slice(0, 12);
}

function normalizeRestriction(xRestrict, raw) {
  const level = Number(xRestrict);
  const rawText = JSON.stringify(raw || {}).toLowerCase();
  if (Number.isFinite(level) && level >= 2) return 'R-18G';
  if (Number.isFinite(level) && level > 0) return 'R-18';
  if (Number(raw?.restrict) > 0 || raw?.isMasked === true || raw?.isPrivate === true) return 'R-18';
  if (/r-?18g|r18g/.test(rawText)) return 'R-18G';
  if (/r-?18|r18/.test(rawText)) return 'R-18';
  return '';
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

function makeRestrictedError(message = 'Pixiv 作品需要登录或权限不足') {
  const error = new Error(message);
  error.isRestricted = true;
  return error;
}

function normalizePixivPayload(raw, id, canonicalUrl = `https://www.pixiv.net/artworks/${id}`) {
  if (!isPlainObject(raw)) throw new Error('Pixiv API returned an empty response');
  if (raw.error === true) {
    const message = firstString(raw.message, raw.errorMessage, raw.body?.message) || 'Pixiv API returned an error';
    if (/not found|不存在|見つかりません|deleted|删除/i.test(message)) {
      const error = new Error(message);
      error.statusCode = 404;
      throw error;
    }
    if (isRestrictedError(new Error(message))) throw makeRestrictedError(message);
    throw new Error(message);
  }

  const body = unwrapPixivBody(raw);
  if (!isPlainObject(body) || (!body.id && !body.illustId && !body.title && !body.userName)) {
    if (raw.status === 401 || raw.status === 403 || raw.code === 401 || raw.code === 403) {
      throw makeRestrictedError();
    }
    throw new Error('Pixiv API returned no artwork data');
  }

  let restriction = normalizeRestriction(body.xRestrict ?? body.xrestrict, body);
  // Anonymous Pixiv responses may expose the metadata while nulling every URL.
  // Treat an explicit null urls field as a restricted preview so the renderer
  // never turns that response into an ordinary empty-image card.
  if (!restriction && body.urls === null) restriction = '受限';
  const urls = isPlainObject(body.urls) ? body.urls : {};
  const imageUrl = restriction ? '' : firstString(
    urls.original,
    urls.regular,
    urls.small,
    urls.thumb,
    urls.mini,
    body.imageUrl,
    body.originalUrl
  );
  const pageCount = Math.max(1, numberOrZero(body.pageCount, body.page_count, body.pages, 1));
  const user = isPlainObject(body.user) ? body.user : {};
  const idValue = String(body.id || body.illustId || id);
  const tags = normalizeTags(body.tags);
  const stats = {
    views: numberOrZero(body.total_view, body.viewCount, body.views),
    bookmarks: numberOrZero(body.total_bookmarks, body.bookmarkCount, body.bookmarks),
    comments: numberOrZero(body.total_comments, body.commentCount, body.comments)
  };

  return {
    id: idValue,
    url: canonicalUrl,
    title: firstString(body.title) || `Pixiv 作品 ${idValue}`,
    authorName: firstString(body.userName, body.user_name, user.name) || '未知作者',
    authorId: firstString(body.userId, body.user_id, user.id),
    description: stripHtml(body.description),
    createDate: firstString(body.createDate, body.create_date),
    pageCount,
    tags,
    stats,
    restriction,
    restricted: Boolean(restriction),
    imageUrl,
    width: numberOrZero(body.width),
    height: numberOrZero(body.height),
    raw: body
  };
}

function makeRestrictedCard(id, canonicalUrl, message = '该作品需要登录或权限才能查看') {
  return {
    id,
    url: canonicalUrl,
    title: '受限 Pixiv 作品',
    authorName: '未知作者',
    authorId: '',
    description: message,
    createDate: '',
    pageCount: 1,
    tags: [],
    stats: { views: 0, bookmarks: 0, comments: 0 },
    restriction: '受限',
    restricted: true,
    imageUrl: '',
    width: 0,
    height: 0,
    raw: null
  };
}

async function fetchPixivData(id, canonicalUrl, {
  requestJson = fetchJson,
  apiEndpoints = DEFAULT_API_ENDPOINTS,
  apiTimeoutMs = API_TIMEOUT_MS
} = {}) {
  const endpoints = apiEndpoints.map(endpoint => typeof endpoint === 'function' ? endpoint(id) : String(endpoint).replace('{id}', id));
  let lastError;
  for (const endpoint of endpoints) {
    try {
      const raw = await requestJson(endpoint, {
        timeoutMs: apiTimeoutMs,
        headers: {
          Referer: 'https://www.pixiv.net/',
          'User-Agent': 'lxbot-pixiv-card/1.0',
          Accept: 'application/json'
        },
        allowedHosts: PIXIV_API_HOSTS
      });
      return normalizePixivPayload(raw, id, canonicalUrl);
    } catch (error) {
      if (error?.isRestricted || error?.statusCode === 401 || error?.statusCode === 403) {
        return makeRestrictedCard(id, canonicalUrl, error.message);
      }
      lastError = error;
      if (error?.statusCode === 404) continue;
    }
  }
  if (lastError?.statusCode === 401 || lastError?.statusCode === 403 || isRestrictedError(lastError)) {
    return makeRestrictedCard(id, canonicalUrl, lastError.message);
  }
  throw lastError || new Error('Pixiv API request failed');
}

function trustedImageUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !PIXIV_ASSET_HOSTS.has(url.hostname.toLowerCase())) return null;
    return url;
  } catch {
    return null;
  }
}

async function loadPreview(bytes) {
  try {
    const image = sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).rotate();
    const metadata = await image.metadata();
    const png = await image.resize({
      width: 820,
      height: 500,
      fit: 'inside',
      withoutEnlargement: true
    }).png().toBuffer();
    return {
      bytes: png,
      width: Number(metadata.width) || 0,
      height: Number(metadata.height) || 0
    };
  } catch {
    return null;
  }
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function shorten(value, maxLength) {
  const chars = Array.from(String(value || ''));
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join('')}…` : chars.join('');
}

function textLine(value, x, y, size, color = '#1f1b2d', weight = 400, anchor = 'start') {
  return `<text x="${x}" y="${y}" font-family="Arial, 'Noto Sans CJK SC', sans-serif" font-size="${size}px" font-weight="${weight}" fill="${color}" text-anchor="${anchor}">${escapeXml(value)}</text>`;
}

function tagLines(tags, maxTags = 6) {
  const shown = tags.slice(0, maxTags).map(tag => `#${shorten(tag, 22)}`);
  return shown.length ? shown.join('  ') : '暂无标签';
}

function renderSvg(card, previewDataUri = '') {
  const restricted = Boolean(card.restricted);
  const width = 900;
  const height = restricted ? 720 : (previewDataUri ? 840 : 650);
  const title = shorten(card.title, 42);
  const author = card.authorId ? `${card.authorName}  ·  ID ${card.authorId}` : card.authorName;
  const stats = `浏览 ${formatCount(card.stats.views)}   收藏 ${formatCount(card.stats.bookmarks)}   评论 ${formatCount(card.stats.comments)}`;
  const pageText = `共 ${card.pageCount} 页`;
  const tags = tagLines(card.tags);
  const header = [
    `<rect width="${width}" height="${height}" rx="26" fill="#f7f4ff"/>`,
    `<rect width="${width}" height="108" rx="26" fill="#6d43d9"/>`,
    `<rect y="82" width="${width}" height="26" fill="#6d43d9"/>`,
    `<circle cx="68" cy="54" r="30" fill="#ffffff"/>`,
    textLine('P', 68, 67, 36, '#6d43d9', 800, 'middle'),
    textLine('Pixiv 作品预览', 116, 63, 30, '#ffffff', 700),
    textLine(`#${card.id}`, 842, 61, 18, '#e9e0ff', 500, 'end')
  ].join('');

  const common = [
    textLine(title, 48, restricted ? 476 : (previewDataUri ? 634 : 260), 30, '#1f1b2d', 700),
    textLine(author, 48, restricted ? 518 : (previewDataUri ? 674 : 304), 20, '#5c526f', 500),
    textLine(`${pageText}   ·   ${stats}`, 48, restricted ? 560 : (previewDataUri ? 718 : 348), 18, '#6e637f', 500),
    textLine(tags, 48, restricted ? 604 : (previewDataUri ? 762 : 392), 17, '#7650b7', 500),
    `<line x1="48" y1="${restricted ? 630 : (previewDataUri ? 790 : 420)}" x2="852" y2="${restricted ? 630 : (previewDataUri ? 790 : 420)}" stroke="#e2dced" stroke-width="2"/>`,
    textLine('来源  pixiv.net', 48, restricted ? 674 : (previewDataUri ? 824 : 466), 15, '#8f849b', 500),
    textLine(`作品链接  pixiv.net/artworks/${card.id}`, 852, restricted ? 674 : (previewDataUri ? 824 : 466), 15, '#8f849b', 500, 'end')
  ].join('');

  if (restricted) {
    const level = card.restriction || '受限';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <defs>
        <pattern id="mask" width="34" height="34" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="34" height="34" fill="#efeaf5"/>
          <rect width="17" height="34" fill="#d9d0e6"/>
        </pattern>
        <filter id="shadow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#4a2d73" flood-opacity=".18"/></filter>
      </defs>
      ${header}
      <rect x="48" y="140" width="804" height="280" rx="20" fill="url(#mask)" filter="url(#shadow)"/>
      <rect x="48" y="140" width="804" height="280" rx="20" fill="#3f3552" fill-opacity=".28"/>
      <rect x="296" y="204" width="308" height="72" rx="36" fill="#241c34" fill-opacity=".88"/>
      ${textLine(level, 450, 251, 34, '#ffffff', 800, 'middle')}
      ${textLine('已隐藏预览图', 450, 315, 22, '#ffffff', 600, 'middle')}
      ${textLine(`该作品为${level}，已隐藏预览图`, 450, 350, 17, '#f4edf9', 500, 'middle')}
      ${common}
    </svg>`;
  }

  const media = previewDataUri
    ? `<rect x="48" y="136" width="804" height="470" rx="20" fill="#ebe7f2"/>
       <image x="58" y="146" width="784" height="450" preserveAspectRatio="xMidYMid meet" href="${previewDataUri}"/>`
    : `<rect x="48" y="136" width="804" height="100" rx="18" fill="#ebe7f2"/>
       ${textLine('预览图暂时无法加载', 450, 196, 24, '#7f748c', 600, 'middle')}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <defs><filter id="shadow"><feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#4a2d73" flood-opacity=".16"/></filter></defs>
    ${header}
    <rect x="48" y="136" width="804" height="470" rx="20" fill="#ebe7f2" filter="url(#shadow)"/>
    ${media}
    ${common}
  </svg>`;
}

async function renderCard(card, previewBytes = null) {
  let preview = null;
  if (!card.restricted && previewBytes) preview = await loadPreview(previewBytes);
  const previewDataUri = preview ? `data:image/png;base64,${preview.bytes.toString('base64')}` : '';
  const png = await sharp(Buffer.from(renderSvg(card, previewDataUri))).png().toBuffer();
  return { png, preview };
}

async function writeAtomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* rename completed */ }
  }
}

async function generateCard(input, {
  requestJson = fetchJson,
  requestBuffer = fetchBuffer,
  apiEndpoints = DEFAULT_API_ENDPOINTS,
  cacheDir = '/workspace/cache/pixiv',
  outDir = '/workspace/out',
  apiTimeoutMs = API_TIMEOUT_MS,
  imageTimeoutMs = IMAGE_TIMEOUT_MS
} = {}) {
  if (!input || (typeof input.url !== 'string' && typeof input.text !== 'string')) {
    throw new Error('Plugin input requires url or text');
  }
  const target = extractPixivUrl(input.text, input.url);
  if (!target) throw new Error('Plugin input requires url or text containing a valid Pixiv artwork link');

  const card = await fetchPixivData(target.id, target.url, { requestJson, apiEndpoints, apiTimeoutMs });
  let previewBytes = null;
  let previewPath = null;
  if (!card.restricted && card.imageUrl) {
    const asset = trustedImageUrl(card.imageUrl);
    if (asset) {
      try {
        previewBytes = await requestBuffer(asset.href, {
          timeoutMs: imageTimeoutMs,
          maxBytes: MAX_IMAGE_BYTES,
          headers: {
            Referer: 'https://www.pixiv.net/',
            'User-Agent': 'lxbot-pixiv-card/1.0',
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
          },
          allowedHosts: PIXIV_ASSET_HOSTS
        });
        if (Buffer.isBuffer(previewBytes) && previewBytes.length) {
          previewPath = path.join(cacheDir, `pixiv_${card.id}_preview.bin`);
          await writeAtomic(previewPath, previewBytes).catch(() => {});
        } else {
          previewBytes = null;
        }
      } catch {
        previewBytes = null;
      }
    }
  }

  const rendered = await renderCard(card, previewBytes);
  const outPath = path.join(outDir, `pixiv_card_${card.id}.png`);
  await writeAtomic(outPath, rendered.png);
  return {
    type: 'image',
    path: outPath,
    previewPath,
    card,
    preview: rendered.preview
  };
}

function shouldPassthrough(session, text) {
  const isStandalone = STANDALONE_URL_RE.test(text) || Boolean(session.nativeShare);
  const hasExtraParts =
    (session.images && session.images.length > 0) ||
    (session.files && session.files.length > 0) ||
    (Array.isArray(session.mentions) && session.mentions.some(member => !member.self));
  return (session.scene === 'group' && Boolean(session.mentionsSelf)) || !isStandalone || hasExtraParts;
}

function apply(ctx, config = {}) {
  const logger = ctx.logger('pixiv_card');
  ctx.middleware(async (session, next) => {
    if (session.replyTo) return next();
    const text = (session.content || '').trim();
    if (!text || text.startsWith('/')) return next();
    const target = extractPixivUrl(text, session.nativeShare);
    if (!target) return next();

    const run = async () => {
      try {
        const result = await generateCard({ url: target.url }, config);
        return result?.path ? h.image(result.path) : undefined;
      } catch (error) {
        logger.warn(`Pixiv card failed for ${target.url}`, error);
        throw error;
      }
    };

    if (shouldPassthrough(session, text)) {
      session.background(() => run());
      return next();
    }
    session.consume();
    return run();
  });
}

module.exports = {
  name: 'pixiv_card',
  apply,
  generateCard,
  fetchPixivData,
  normalizePixivPayload,
  extractPixivUrl,
  parsePixivUrl,
  formatCount,
  normalizeTags,
  renderCard,
  shouldPassthrough,
  trustedImageUrl
};
