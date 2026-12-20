'use strict';
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('node:crypto');
const https = require('https');
const http = require('http');
const sharp = require('sharp');

const { h } = require('@lxbot/plugin-sdk');
const { renderCard, translationText } = require('./render_card');

const ALLOWED_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com'
]);

const STATUS_PATH_RE = /^\/([A-Za-z0-9_]{1,20}|i(?:\/web)?)\/status(?:es)?\/([0-9]{1,25})(?:\/.*)?$/i;

const EMBED_ORIGIN = 'https://cdn.syndication.twimg.com';
const BADGE_ORIGIN = 'https://pbs.twimg.com';
const STANDALONE_URL_RE = /^<?https?:\/\/\S+>?$/i;

function fetchBuffer(url, timeoutMs = 8000, signal, limits) {
  return new Promise((resolve, reject) => {
    if (limits) {
      const target = new URL(url);
      if (target.origin !== limits.origin || target.username || target.password) {
        return reject(new Error('Unexpected asset origin'));
      }
    }
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, {
      signal,
      headers: {
        'User-Agent': 'curl/8.5.0',
        'Accept': '*/*'
      }
    }, res => {
      res.on('error', reject);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        try {
          const nextUrl = new URL(res.headers.location, url).toString();
          resolve(fetchBuffer(nextUrl, timeoutMs, signal, limits));
        } catch (err) {
          reject(err);
        }
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Failed to fetch ${url}, status: ${res.statusCode}`));
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (limits && size > limits.maxBytes) {
          res.destroy(new Error('Asset exceeds the download limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms: ${url}`));
    });
    req.on('error', reject);
  });
}

async function fetchJson(url, timeoutMs = 8000, signal, limits) {
  const buf = await fetchBuffer(url, timeoutMs, signal, limits);
  return JSON.parse(buf.toString('utf8'));
}

function withTimeout(promise, ms = 4000) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function isChineseLang(lang) {
  if (!lang || typeof lang !== 'string') return false;
  return /^zh(?:[-_]|$)/i.test(lang.trim());
}

function parseTranslationPayload(res) {
  if (!res) return '';
  if (typeof res === 'object' && !Array.isArray(res)) {
    if (res.tweet && res.tweet.translation && typeof res.tweet.translation.text === 'string') {
      return res.tweet.translation.text.trim();
    }
    if (res.translation && typeof res.translation.text === 'string') {
      return res.translation.text.trim();
    }
    return '';
  }
  if (Array.isArray(res)) {
    // Google Translate single format: [[["译文","原文",...], ...], ...]
    if (Array.isArray(res[0]) && Array.isArray(res[0][0])) {
      return res[0]
        .map(seg => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
        .join('')
        .trim();
    }
    // clients5 format: [["译文", "ja"]] or ["译文"]
    if (Array.isArray(res[0]) && typeof res[0][0] === 'string') {
      return res[0][0].trim();
    }
    if (typeof res[0] === 'string') {
      return res[0].trim();
    }
  }
  return '';
}

async function translateTweetText(text, lang, { requestJson = fetchJson, timeoutMs = 4000 } = {}) {
  if (isChineseLang(lang)) return '';
  const cleaned = String(text ?? '').trim();
  if (!cleaned) return '';

  const sl = lang && !['und', 'qme', 'qam', 'qct', 'zxx'].includes(String(lang).toLowerCase())
    ? encodeURIComponent(String(lang).trim())
    : 'auto';
  const q = encodeURIComponent(cleaned);

  const endpoints = [
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=zh-CN&dt=t&q=${q}`,
    `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${sl}&tl=zh-CN&q=${q}`
  ];

  for (const endpoint of endpoints) {
    try {
      const data = await withTimeout(requestJson(endpoint, timeoutMs), timeoutMs);
      const translated = parseTranslationPayload(data);
      if (translated) return translated;
    } catch (_) {
      // Smooth fallback on timeout or network/API error
    }
  }
  return '';
}

function formatCount(num) {
  if (num === null || num === undefined || num === '') return '-';
  const n = Number(num);
  if (!Number.isFinite(n)) return String(num);
  if (n >= 100000000) return (n / 100000000).toFixed(1) + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1) + '万';
  return String(n);
}

function formatDate(timestampSec, dateStr) {
  let d = null;
  if (typeof timestampSec === 'number' && Number.isFinite(timestampSec)) {
    d = new Date(timestampSec * 1000);
  } else if (dateStr) {
    const parsed = new Date(dateStr);
    if (!Number.isNaN(parsed.getTime())) d = parsed;
  }
  if (!d) return '';
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function formatDuration(rawDuration, isGif = false) {
  if (isGif || rawDuration === 'GIF' || rawDuration === 'gif') return 'GIF';
  if (typeof rawDuration === 'string' && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(rawDuration.trim())) {
    return rawDuration.trim();
  }
  if (rawDuration === null || rawDuration === undefined || rawDuration === '') return '';
  const num = Number(rawDuration);
  if (!Number.isFinite(num) || num < 0) return '';
  if (num === 0) return '00:00';
  const totalSec = Math.max(1, Math.round(num));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function extractTweetUrl(text) {
  if (typeof text !== 'string') return null;
  const find = value => {
    const re = /https?:\/\/[^\s<>"'\]\[{}，。；！？、]+/gi;
    for (const match of value.matchAll(re)) {
      try {
        const cleaned = match[0].replace(/[),.;!?]+$/, '');
        const url = new URL(cleaned);
        const host = url.hostname.toLowerCase();
        if (url.username || url.password || url.port) continue;
        if (!ALLOWED_HOSTS.has(host)) continue;
        const m = url.pathname.match(STATUS_PATH_RE);
        if (!m) continue;
        const rawUser = m[1].toLowerCase().startsWith('i') ? 'i' : m[1];
        const statusId = m[2];
        return `https://x.com/${rawUser}/status/${statusId}`;
      } catch (_) {}
    }
    return null;
  };
  const jump = text.match(/\bjump_url\s*[:=]\s*["']?(https?:\/\/[^\s<>"'\]\[{}，。]+)/i);
  return (jump && find(jump[1])) || find(text);
}

async function resolveUrl(input) {
  if (typeof input !== 'string') {
    throw new Error('未识别出有效的推文链接');
  }
  const normalized = extractTweetUrl(input);
  if (!normalized) {
    throw new Error('未识别出有效的推文链接');
  }
  const u = new URL(normalized);
  const m = u.pathname.match(STATUS_PATH_RE);
  return {
    user: m[1],
    id: m[2],
    url: normalized
  };
}

function isGifMedia(m) {
  if (!m || typeof m !== 'object') return false;
  const type = String(m.type || '').toLowerCase();
  if (type === 'gif' || type === 'animated_gif') return true;
  if (typeof m.url === 'string' && /tweet_video/i.test(m.url)) return true;
  return false;
}

function isVideoMedia(m) {
  if (!m || typeof m !== 'object') return false;
  if (isGifMedia(m)) return true;
  const type = String(m.type || '').toLowerCase();
  if (type === 'video') return true;
  if (typeof m.format === 'string' && /^video\//i.test(m.format)) return true;
  if (typeof m.url === 'string' && /\.mp4(?:\?|$)/i.test(m.url)) return true;
  return false;
}

function extractMediaItemUrl(m) {
  if (!m || typeof m !== 'object') return null;
  const isVideo = isVideoMedia(m);
  return isVideo
    ? (m.thumbnail_url || m.url || null)
    : (m.url || m.thumbnail_url || null);
}

function normalizeMediaItem(m) {
  if (!m || typeof m !== 'object') return null;
  const url = extractMediaItemUrl(m);
  if (!url) return null;
  const isGif = isGifMedia(m);
  const isVideo = isVideoMedia(m);
  const type = isGif ? 'gif' : (isVideo ? 'video' : 'photo');
  const width = m.width ? Number(m.width) : (m.size && m.size.width ? Number(m.size.width) : 0);
  const height = m.height ? Number(m.height) : (m.size && m.size.height ? Number(m.size.height) : 0);

  let duration = '';
  if (isGif) {
    duration = 'GIF';
  } else if (isVideo) {
    if (m.duration_millis !== undefined && m.duration_millis !== null && Number.isFinite(Number(m.duration_millis))) {
      duration = formatDuration(Number(m.duration_millis) / 1000, false);
    } else if (m.duration !== undefined && m.duration !== null) {
      if (typeof m.duration === 'string' && m.duration.includes(':')) {
        duration = formatDuration(m.duration, false);
      } else if (Number.isFinite(Number(m.duration))) {
        duration = formatDuration(Number(m.duration), false);
      }
    }
  }

  return {
    url,
    width: Number.isFinite(width) ? width : 0,
    height: Number.isFinite(height) ? height : 0,
    type,
    isVideo,
    isGif,
    duration
  };
}

function fullText(post) {
  return String(post.note_tweet?.note_tweet_results?.result?.text ||
    post.raw_tweet?.note_tweet?.note_tweet_results?.result?.text ||
    post.full_text || post.text || post.raw_text?.text || '');
}

function canQuote(post) {
  return post && post.type !== 'tombstone' && !post.possibly_sensitive && !post.raw_tweet?.possibly_sensitive &&
    (fullText(post) || post.author?.name || post.author?.screen_name || post.user_name || post.user_screen_name);
}

function statusId(raw) {
  const id = Number.isSafeInteger(raw) ? String(raw) : raw;
  return typeof id === 'string' && /^[1-9]\d{0,24}$/.test(id) ? id : null;
}

function replyParentId(post) {
  // An existing quote keeps its slot, even when it is unavailable for display.
  if (post.quote || post.qrtURL) return null;
  const raw = post.replying_to_status ?? post.replying_to?.status ?? post.replyingToID ??
    post.replyTo?.status ?? post.replyTo?.id ?? post.replyTo;
  return statusId(raw);
}

function organizationBadge(user) {
  const label = user?.highlighted_label ?? user?.identity_profile_labels_highlighted_label?.label;
  if (label?.user_label_type !== 'BusinessLabel' ||
      (label.user_label_display_type && label.user_label_display_type !== 'Badge')) return null;
  const name = typeof label.description === 'string' ? label.description.trim() : '';
  if (!name || [...name].length > 280 || typeof label.badge?.url !== 'string') return null;
  try {
    const url = new URL(label.badge.url);
    if (url.origin === BADGE_ORIGIN && !url.username && !url.password) return { name, url: url.href };
  } catch { /* An incomplete label has no usable artwork. */ }
  return null;
}

function authorFields(post) {
  const user = post.author;
  return {
    avatarUrl: user?.avatar_url || post.user_profile_image_url || null,
    verifiedType: user?.verification?.verified === true ? user.verification.type || 'individual' : '',
    affiliate: organizationBadge(user)
  };
}

function cardContext(post) {
  const quote = post.quote;
  const by = post.reposted_by || post.retweeted_by;
  return {
    ...authorFields(post),
    translation: post.translation,
    repostedBy: typeof by === 'string' ? by : (by?.name || by?.screen_name || ''),
    replyToId: replyParentId(post),
    quote: canQuote(quote) ? {
      id: statusId(quote.id ?? quote.tweetID) ||
        extractTweetUrl(quote.url || quote.tweetURL || post.qrtURL)?.split('/').pop() || null,
      ...authorFields(quote),
      authorName: quote.author?.name || quote.author?.screen_name || quote.user_name || quote.user_screen_name,
      authorHandle: quote.author?.screen_name || quote.user_screen_name,
      text: fullText(quote),
      lang: quote.lang,
      translation: quote.translation,
      replies: quote.replies,
      retweets: quote.reposts ?? quote.retweets,
      likes: quote.likes,
      bookmarks: quote.bookmarks,
      views: quote.views,
      pubDate: formatDate(quote.created_timestamp, quote.created_at)
    } : null
  };
}

function normalizeTweetPayload(res, fallbackUser, fallbackId) {
  if (!res || typeof res !== 'object') {
    throw new Error('推文解析接口返回数据为空');
  }
  if (typeof res.code === 'number' && res.code !== 200) {
    throw new Error(`Twitter接口报错: ${res.message || 'unknown error'} (code: ${res.code})`);
  }

  const tweetObj = res.tweet && typeof res.tweet === 'object' ? res.tweet : null;
  const isSensitive = Boolean(
    tweetObj?.possibly_sensitive ||
    tweetObj?.raw_tweet?.possibly_sensitive ||
    res.possibly_sensitive
  );
  if (isSensitive === true) {
    const err = new Error('推文被标记为敏感内容（possibly_sensitive: true），已拦截不生成预览卡片');
    err.isSensitive = true;
    throw err;
  }

  // fxtwitter format
  if (res.tweet && typeof res.tweet === 'object') {
    const t = res.tweet;
    const author = t.author || {};
    let rawMediaList = [];
    if (t.media && typeof t.media === 'object') {
      if (Array.isArray(t.media.all) && t.media.all.length) {
        rawMediaList = t.media.all;
      } else {
        rawMediaList = [
          ...(Array.isArray(t.media.videos) ? t.media.videos : []),
          ...(Array.isArray(t.media.photos) ? t.media.photos : [])
        ];
      }
    }
    const mediaItems = rawMediaList
      .map(normalizeMediaItem)
      .filter(Boolean)
      .slice(0, 4);

    const firstMedia = mediaItems[0] || null;
    const videoMedia = mediaItems.find(m => m.isVideo) || null;
    const lang = t.lang ? String(t.lang) : '';
    const inlineTrans = isChineseLang(lang) ? '' : translationText(t.translation);
    return {
      ...cardContext(t),
      id: String(t.id || fallbackId),
      text: fullText(t),
      lang,
      translatedText: inlineTrans,
      authorName: author.name || author.screen_name || fallbackUser || 'Unknown',
      authorHandle: author.screen_name ? `@${author.screen_name}` : (fallbackUser && fallbackUser !== 'i' ? `@${fallbackUser}` : ''),
      mediaUrl: firstMedia ? firstMedia.url : null,
      mediaWidth: firstMedia ? firstMedia.width : 0,
      mediaHeight: firstMedia ? firstMedia.height : 0,
      isVideo: Boolean(videoMedia),
      isGif: Boolean(videoMedia && videoMedia.isGif),
      duration: videoMedia ? videoMedia.duration : '',
      mediaItems,
      mediaUrls: mediaItems.map(m => m.url),
      pubDate: formatDate(t.created_timestamp, t.created_at),
      replies: t.replies,
      retweets: t.reposts ?? t.retweets,
      likes: t.likes,
      bookmarks: t.bookmarks,
      views: t.views
    };
  }

  // vxtwitter format fallback
  if (res.tweetID || res.text !== undefined) {
    const mediaItems = [];
    if (Array.isArray(res.media_extended) && res.media_extended.length) {
      for (const ext of res.media_extended) {
        const item = normalizeMediaItem(ext);
        if (item) mediaItems.push(item);
        if (mediaItems.length >= 4) break;
      }
    } else if (Array.isArray(res.mediaURLs) && res.mediaURLs.length) {
      for (const u of res.mediaURLs.slice(0, 4)) {
        if (typeof u === 'string' && u) {
          const item = normalizeMediaItem({ url: u });
          if (item) mediaItems.push(item);
        }
      }
    }
    const firstMedia = mediaItems[0] || null;
    const videoMedia = mediaItems.find(m => m.isVideo) || null;
    const lang = res.lang ? String(res.lang) : '';
    return {
      ...cardContext(res),
      id: String(res.tweetID || fallbackId),
      text: fullText(res),
      lang,
      translatedText: '',
      authorName: res.user_name || res.user_screen_name || fallbackUser || 'Unknown',
      authorHandle: res.user_screen_name ? `@${res.user_screen_name}` : '',
      mediaUrl: firstMedia ? firstMedia.url : null,
      mediaWidth: firstMedia ? firstMedia.width : 0,
      mediaHeight: firstMedia ? firstMedia.height : 0,
      isVideo: Boolean(videoMedia),
      isGif: Boolean(videoMedia && videoMedia.isGif),
      duration: videoMedia ? videoMedia.duration : '',
      mediaItems,
      mediaUrls: mediaItems.map(m => m.url),
      pubDate: formatDate(res.date_epoch, res.date),
      replies: res.replies,
      retweets: res.retweets,
      likes: res.likes,
      bookmarks: res.bookmarks,
      views: res.views
    };
  }

  throw new Error('推文解析接口返回格式无法识别');
}

function optimizeTwimgUrl(url) {
  if (!url) return url;
  if (url.includes('pbs.twimg.com/media/') && url.includes('name=orig')) {
    return url.replace('name=orig', 'name=large');
  }
  return url;
}

async function fetchTweet(user, id, { requestJson, asQuote = false, signal }) {
  const fxUrl = `https://api.fxtwitter.com/${user}/status/${id}`;
  const vxUrl = `https://api.vxtwitter.com/${user}/status/${id}`;
  for (const endpoint of [`${fxUrl}/zh`, fxUrl, vxUrl]) {
    signal?.throwIfAborted();
    try {
      const raw = await requestJson(endpoint, undefined, signal);
      const payload = normalizeTweetPayload(raw, user, id);
      if (asQuote && (payload.id !== id || !canQuote(raw.tweet || raw))) return null;
      return payload;
    } catch (err) {
      if (endpoint === vxUrl || err?.isSensitive || /possibly_sensitive/.test(err?.message)) throw err;
    }
  }
}

async function translatePayload(payload, { requestJson, translateTimeoutMs }) {
  // Fetch translation via fallback endpoint if non-Chinese and not already translated
  if (isChineseLang(payload.lang)) {
    payload.translatedText = '';
  } else if (!payload.translatedText && !translationText(payload.translation)) {
    payload.translatedText = await translateTweetText(payload.text, payload.lang, {
      requestJson,
      timeoutMs: translateTimeoutMs
    });
  }
}

async function attachReplyParent(post, options) {
  if (!post.replyToId || post.replyToId === post.id) return;
  const controller = new AbortController();
  try {
    const request = fetchTweet('i', post.replyToId, { requestJson: options.requestJson, asQuote: true, signal: controller.signal });
    const parent = await withTimeout(request, options.parentFetchTimeoutMs);
    if (parent) {
      await translatePayload(parent, options);
      post.quote = parent;
    }
  } catch {
    // Preserve the standalone reply when the direct parent is unavailable.
  } finally {
    controller.abort();
  }
}

async function requestWithin(request, url, timeoutMs, limits) {
  const controller = new AbortController();
  try {
    return await withTimeout(request(url, timeoutMs, controller.signal, limits), timeoutMs);
  } catch (err) {
    controller.abort();
    throw err;
  }
}

async function fetchEmbeddedTweet(id, { requestJson, authorTimeoutMs }) {
  if (!statusId(id)) return null;
  // The public X embed derives this query parameter from the status ID (as in react-tweet).
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/[0.]/g, '');
  const query = new URLSearchParams({ id, lang: 'en', features: 'tfw_show_business_affiliate_badge:on', token });
  try {
    const embedded = await requestWithin(requestJson, `${EMBED_ORIGIN}/tweet-result?${query}`, authorTimeoutMs,
      { origin: EMBED_ORIGIN, maxBytes: 1024 * 1024 });
    if (embedded?.id_str === id && embedded.__typename !== 'TweetTombstone') return embedded;
  } catch { /* A missing embed must not block a post already retrieved from Fx or Vx. */ }
  return null;
}

function applyEmbeddedAuthor(post, embedded) {
  const user = embedded?.user;
  if (!user || embedded.__typename === 'TweetTombstone' || !statusId(embedded.id_str)) return false;
  if (post.id && embedded.id_str !== post.id) return false;
  const handle = String(post.authorHandle || '').replace(/^@/, '').toLowerCase();
  if (!handle && !post.id) return false;
  if (handle && handle !== String(user.screen_name || '').toLowerCase()) return false;
  post.affiliate ||= organizationBadge(user);
  if (user.verified_type === 'Business') post.verifiedType = 'business';
  else if (user.verified_type === 'Government') post.verifiedType = 'government';
  else if (user.is_blue_verified === true || user.verified === true) post.verifiedType ||= 'individual';
  if (['Square', 'Circle'].includes(user.profile_image_shape)) post.squareAvatar = user.profile_image_shape === 'Square';
  return true;
}

async function cachedAvatar(post, cacheDir, requestBuffer) {
  if (!post) return null;
  let key = statusId(post.id);
  if (!key && typeof post.avatarUrl === 'string' && post.avatarUrl) {
    // Partial quotes may have an avatar but no status ID or permalink.
    key = `url_${createHash('sha256').update(post.avatarUrl).digest('hex')}`;
  }
  if (!key) return null;
  return cachedImage(path.join(cacheDir, `tw_${key}_avatar.jpg`), post.avatarUrl, requestBuffer);
}

async function cachedImage(file, url, download) {
  if (fs.existsSync(file)) return file;
  if (!url) return null;
  const tempPath = `${file}.${randomUUID()}.tmp`;
  try {
    const bytes = await download(url);
    fs.writeFileSync(tempPath, bytes);
    fs.renameSync(tempPath, file);
    return file;
  } catch {
    try { fs.unlinkSync(tempPath); } catch { /* A failed request creates no file. */ }
    return null;
  }
}

async function cacheAuthorImages(posts, cacheDir, requestBuffer, authorTimeoutMs) {
  const badges = new Map();
  const downloadBadge = async url => {
    const bytes = await requestWithin(requestBuffer, url, authorTimeoutMs, { origin: BADGE_ORIGIN, maxBytes: 1024 * 1024 });
    // Verify that the artwork decodes before it enters the shared, URL-keyed cache.
    return sharp(bytes, { limitInputPixels: 4096 * 4096 })
      .resize({ width: 96, height: 96, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  };
  await Promise.all(posts.filter(Boolean).map(async post => {
    const url = post.affiliate?.url;
    if (url && !badges.has(url)) {
      const hash = createHash('sha256').update(url).digest('hex');
      badges.set(url, cachedImage(path.join(cacheDir, `tw_badge_${hash}.png`), url, downloadBadge));
    }
    [post.facePath, post.badgePath] = await Promise.all([cachedAvatar(post, cacheDir, requestBuffer), badges.get(url)]);
  }));
}

async function generateCard(input, {
  requestJson = fetchJson,
  requestBuffer = fetchBuffer,
  cacheDir = '/workspace/cache',
  outDir = '/workspace/out',
  translateTimeoutMs = 4000,
  parentFetchTimeoutMs = 8000,
  authorTimeoutMs = 6000,
  now
} = {}) {
  if (!input || (typeof input.url !== 'string' && typeof input.text !== 'string')) {
    throw new Error('Plugin input requires url or text');
  }
  const targetUrl = extractTweetUrl(input.text) || extractTweetUrl(input.url);
  if (!targetUrl) {
    throw new Error('Plugin input requires url or text containing a valid X/Twitter status link');
  }

  const { user, id } = await resolveUrl(targetUrl);
  const options = { requestJson, translateTimeoutMs, parentFetchTimeoutMs, authorTimeoutMs };
  const payload = await fetchTweet(user, id, options);
  const [embedded] = await Promise.all([
    fetchEmbeddedTweet(payload.id, options), translatePayload(payload, options), attachReplyParent(payload, options)
  ]);
  if (embedded) {
    applyEmbeddedAuthor(payload, embedded);
    if (payload.quote) {
      const nested = payload.replyToId ? embedded.parent : embedded.quoted_tweet;
      if (!applyEmbeddedAuthor(payload.quote, nested) && payload.quote.id && !payload.quote.affiliate) {
        applyEmbeddedAuthor(payload.quote, await fetchEmbeddedTweet(payload.quote.id, options));
      }
    }
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const authorImages = cacheAuthorImages([payload, payload.quote], cacheDir, requestBuffer, authorTimeoutMs);

  // Download up to 4 media items (photos or video thumbnails) by index
  const sourceMediaList = Array.isArray(payload.mediaItems) && payload.mediaItems.length
    ? payload.mediaItems.slice(0, 4)
    : (payload.mediaUrl ? [{
        url: payload.mediaUrl,
        width: payload.mediaWidth || 0,
        height: payload.mediaHeight || 0,
        type: payload.isGif ? 'gif' : (payload.isVideo ? 'video' : 'photo'),
        isVideo: Boolean(payload.isVideo),
        isGif: Boolean(payload.isGif),
        duration: payload.duration || ''
      }] : []);

  const downloadedMedia = [];
  for (let i = 0; i < sourceMediaList.length; i++) {
    const item = sourceMediaList[i];
    if (!item || !item.url) continue;
    const prefix = item.isVideo ? 'video' : 'media';
    const itemPath = path.join(cacheDir, `tw_${payload.id}_${prefix}_${i}.jpg`);
    if (!fs.existsSync(itemPath)) {
      try {
        const mediaBuf = await requestBuffer(optimizeTwimgUrl(item.url));
        fs.writeFileSync(itemPath, mediaBuf);
      } catch (_) {}
    }
    if (fs.existsSync(itemPath)) {
      downloadedMedia.push({
        path: itemPath,
        width: item.width || 0,
        height: item.height || 0,
        type: item.type || (item.isGif ? 'gif' : (item.isVideo ? 'video' : 'photo')),
        isVideo: Boolean(item.isVideo),
        isGif: Boolean(item.isGif),
        duration: item.duration || ''
      });
    }
  }

  await authorImages;
  const render = () => renderCard({ ...payload, mediaItems: downloadedMedia, ...(now !== undefined ? { now } : {}) });
  const { png, reports } = await render().catch(err => {
    if (!payload.replyToId || !payload.quote) throw err;
    // A malformed fetched parent must not prevent xeet from rendering the reply.
    payload.quote = null;
    return render();
  });
  fs.mkdirSync(outDir, { recursive: true });
  const outPngPath = path.join(outDir, `twitter_${payload.id}.png`);
  fs.writeFileSync(outPngPath, png);
  return { type: 'image', path: outPngPath, tweet: payload, reports };
}

function shouldPassthrough(session, text) {
  const isStandalone = STANDALONE_URL_RE.test(text) || Boolean(session.nativeShare);
  const hasExtraParts =
    (session.images && session.images.length > 0) ||
    (session.files && session.files.length > 0) ||
    (Array.isArray(session.mentions) && session.mentions.some(m => !m.self));
  return (session.scene === 'group' && Boolean(session.mentionsSelf)) || !isStandalone || hasExtraParts;
}

function apply(ctx, config = {}) {
  const logger = ctx.logger('twitter_card');
  ctx.middleware(async (session, next) => {
    if (session.replyTo) return next();
    const text = (session.content || '').trim();
    if (!text || text.startsWith('/')) return next();

    const targetUrl = extractTweetUrl(text);
    if (!targetUrl) return next();

    const run = async () => {
      try {
        const result = await generateCard({ url: targetUrl }, config);
        if (result.type !== 'image' || !result.path) return;
        return h.image(result.path);
      } catch (err) {
        if (err?.isSensitive) {
          logger.info('Skipped sensitive tweet:', targetUrl);
          return;
        }
        throw err;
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
  name: 'twitter_card',
  apply,
  generateCard,
  shouldPassthrough,
  resolveUrl,
  extractTweetUrl,
  formatCount,
  formatDate,
  formatDuration,
  normalizeMediaItem,
  normalizeTweetPayload,
  isChineseLang,
  parseTranslationPayload,
  translateTweetText
};
