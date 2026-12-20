const fs = require('node:fs/promises');
const sharp = require('sharp');

// The desktop X column is capped at 600 CSS px by xeet. DPR controls raster density only.
const DESKTOP = Object.freeze({ surface: 'web-detail', width: 600, dpr: 2, theme: 'light', expanded: true });
const languageNames = new Intl.DisplayNames(['zh-CN'], { type: 'language', fallback: 'none' });

function translationText(value) {
  const text = typeof value === 'string' ? value : value?.text;
  return typeof text === 'string' ? text.trim() : '';
}

function getTranslationLabel(lang) {
  const primary = typeof lang === 'string' ? lang.trim().toLowerCase().split(/[-_]/)[0] : '';
  const aliases = { jp: 'ja', kr: 'ko' };
  const code = aliases[primary] || primary;
  const name = /^[a-z]{2,3}$/.test(code) && code !== 'und' ? languageNames.of(code) : '';
  return `翻译自${name || '外语'}`;
}

function resolveNow(value, fallback) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && !Number.isNaN(Date.parse(trimmed))) return trimmed;
  }
  return fallback ?? new Date().toISOString();
}

async function postDetails(data, defaultNow) {
  const original = String(data.text || '').trim();
  const body = translationText(data.translation) || translationText(data.translatedText) || original;
  const context = data.repostedBy ? `${data.repostedBy} 已转推` : '';
  const handle = String(data.authorHandle || '').replace(/^@/, '');
  const verified = { organization: 'business', business: 'business', government: 'government', individual: 'blue', blue: 'blue' }[data.verifiedType];
  const author = { name: data.authorName || handle || 'Unknown', handle, verified,
    squareAvatar: data.squareAvatar ?? (verified === 'business') };
  if (data.affiliate && data.badgePath) {
    try { author.affiliate = { name: data.affiliate.name, badge: await fs.readFile(data.badgePath, 'base64') }; }
    catch { /* The rest of the author header still renders if a badge is unavailable. */ }
  }
  if (data.facePath) {
    try { author.avatar = await fs.readFile(data.facePath, 'base64'); }
    catch { /* xeet uses its default avatar if the cached file is unavailable. */ }
  }
  const counts = {};
  for (const [key, raw] of Object.entries({ replies: data.replies, reposts: data.retweets, likes: data.likes, bookmarks: data.bookmarks, views: data.views })) {
    if (raw !== null && raw !== undefined && raw !== '' && Number.isSafeInteger(Number(raw)) && Number(raw) >= 0) counts[key] = Number(raw);
  }
  return {
    text: [context, body].filter(Boolean).join('\n\n'),
    author,
    counts,
    createdAt: data.pubDate ? `${data.pubDate.replace(' ', 'T')}:00Z` : undefined,
    now: resolveNow(data.now, defaultNow)
  };
}

// A PNG cannot scroll the xeet carousel. Present all photos as one raster attachment;
// xeet still draws the entire post and the attachment's frame. Keep native video controls.
async function photoSheet(media) {
  const width = 1136; // 2 × (600 CSS px minus two 16 px insets)
  const gap = 8;
  const col = (width - gap) / 2;
  const ratios = media.map(item => item.width / item.height).sort((a, b) => a - b);
  const typical = ratios[Math.floor(ratios.length / 2)];
  const idealHeight = media.length === 2 ? col / typical : 2 * col / typical + gap;
  const height = 2 * Math.round(Math.max(320, Math.min(1008, idealHeight)) / 2);
  const row = (height - gap) / 2;
  const cells = media.length === 3
    ? [[0, 0, col, height], [col + gap, 0, col, row], [col + gap, row + gap, col, row]]
    : media.map((_, i) => [(i % 2) * (col + gap), Math.floor(i / 2) * (row + gap), col, media.length === 2 ? height : row]);
  const images = await Promise.all(media.map(async (item, i) => {
    const [left, top, w, h] = cells[i];
    const input = await sharp(item.bytes).rotate().resize(w, h, { fit: 'contain', background: '#f4f5f6' }).png().toBuffer();
    return { input, left, top };
  }));
  const bytes = await sharp({ create: { width, height, channels: 3, background: 'white' } }).composite(images).png().toBuffer();
  return { kind: 'image', width, height, data: bytes.toString('base64') };
}

async function readMedia(item) {
  const bytes = await fs.readFile(item.path);
  const meta = await sharp(bytes).metadata();
  const width = Number(item.width) || meta.width;
  const height = Number(item.height) || meta.height;
  const kind = item.isGif ? 'gif' : item.isVideo ? 'video' : 'image';
  const duration = kind === 'video' && item.duration ? String(item.duration).split(':').reduce((n, part) => n * 60 + Number(part), 0) : undefined;
  return { bytes, width, height, kind, duration };
}

async function toPost(data) {
  const now = resolveNow(data.now);
  const post = await postDetails(data, now);
  const media = [];
  for (const item of data.mediaItems || []) {
    try { media.push(await readMedia(item)); } catch { /* Treat an unreadable download like a missing attachment. */ }
  }
  if (media.length > 1 && media.every(item => item.kind === 'image')) {
    post.media = [await photoSheet(media)];
  } else if (media.length) {
    post.media = media.map(({ bytes, ...item }) => ({ ...item, data: bytes.toString('base64') }));
  }
  if (data.quote) post.quote = await postDetails(data.quote, now);
  if (!post.text && !post.media && !post.quote) post.text = '（无正文）';
  return post;
}

// Only break a post across panels if xeet itself declines its layout or raster size.
// Split at a paragraph, word or grapheme boundary without dropping the separator.
function pageBreak(text) {
  const middle = Math.floor(text.length / 2);
  const quarter = text.length / 4;
  const paragraphs = [text.lastIndexOf('\n', middle), text.indexOf('\n', middle)]
    .filter(i => i >= quarter && i < text.length - quarter);
  if (paragraphs.length) return paragraphs.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0] + 1;
  for (const granularity of ['word', 'grapheme']) {
    const segment = new Intl.Segmenter('und', { granularity }).segment(text).containing(middle);
    if (segment && segment.index >= quarter && segment.index < text.length - quarter) return segment.index;
  }
  return 0;
}

function renderPanels(xeet, initialPost) {
  const pending = [initialPost];
  const rendered = [];
  while (pending.length) {
    const post = pending.shift();
    try {
      rendered.push(xeet.render(post, DESKTOP));
    } catch (error) {
      if (!['output_too_large', 'output_pixels_exceeded', 'work_budget_exceeded'].includes(error.code)) throw error;
      const at = pageBreak(post.text);
      if (!at) throw error;
      // Only the last part carries the post's attachments and engagement counts.
      pending.unshift({ text: post.text.slice(0, at), author: post.author, createdAt: post.createdAt, now: post.now },
        { ...post, text: post.text.slice(at) });
    }
  }
  return rendered;
}

async function joinPanels(rendered) {
  if (rendered.length === 1) return rendered[0].png;
  const pages = rendered.map(item => Buffer.from(item.png));
  const width = pages[0].readUInt32BE(16);
  const heights = pages.map(page => page.readUInt32BE(20));
  // Keep unusually long notes legible as rows of desktop-width panels.
  const columns = Math.min(pages.length, Math.ceil(heights.reduce((sum, h) => sum + h, 0) / 16000));
  const layers = [];
  let top = 0;
  for (let start = 0; start < pages.length; start += columns) {
    const row = pages.slice(start, start + columns);
    row.forEach((input, i) => layers.push({ input, left: width * i, top }));
    top += Math.max(...heights.slice(start, start + columns));
  }
  return sharp({ create: { width: width * columns, height: top, channels: 3, background: 'white' } })
    .composite(layers).png().toBuffer();
}

async function renderCard(data) {
  const { loadXeet } = await import(require.resolve('@xeet/core/node'));
  const xeet = await loadXeet({ lazy: true });
  const post = await toPost(data);
  await xeet.ensureFonts({ post, options: DESKTOP });
  const rendered = renderPanels(xeet, post);
  return { png: await joinPanels(rendered), reports: rendered.map(item => item.report) };
}

module.exports = { renderCard, toPost, renderPanels, getTranslationLabel, translationText };
