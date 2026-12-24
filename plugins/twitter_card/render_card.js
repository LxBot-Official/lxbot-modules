const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

// The desktop X column is capped at 600 CSS px by xeet. DPR controls raster density only.
const DESKTOP = Object.freeze({ surface: 'web-detail', width: 600, dpr: 2, theme: 'light', expanded: true });
const languageNames = new Intl.DisplayNames(['zh-CN'], { type: 'language', fallback: 'none' });

const SYSTEM_SC_FONTS = Object.freeze({
  regular: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  bold: '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc'
});

const SC_FONT_MATCH = Object.freeze({
  familyName: 'Noto Sans CJK SC',
  postScriptPrefix: 'NotoSansCJKsc-'
});

const SC_CJK_SLOTS = Object.freeze({
  regular: Object.freeze(['HiraginoSans-Regular.otf', 'NotoSansSC-Regular.otf']),
  bold: Object.freeze(['HiraginoSans-Bold.otf', 'NotoSansSC-Bold.otf'])
});

const CHINESE_LANG_RE = /^zh(?:[-_]|$)/i;
const JAPANESE_LANG_RE = /^(?:ja|jp|jpn)(?:[-_]|$)/i;
const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/u;
const HAN_RE = /\p{Script=Han}/u;
const CJK_PUNCT_RE = /[\u3000-\u303F\uFF01-\uFF60\uFFE0-\uFFE6]/u;

let coreNodeModulePromise = null;
let defaultRendererPromise = null;
let scRendererPromise = null;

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

function hasEffectiveTranslation(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const translated = translationText(entry.translation) || translationText(entry.translatedText);
  if (!translated) return false;
  const original = String(entry.text || '').trim();
  if (translated === original && KANA_RE.test(original)) return false;
  return true;
}

function hasAnyCjk(text) {
  return Boolean(text) && (HAN_RE.test(text) || KANA_RE.test(text) || CJK_PUNCT_RE.test(text));
}

function resolveCjkLocale(data, post) {
  const renderedParts = [
    post?.text,
    post?.author?.name,
    post?.author?.affiliate?.name,
    post?.quote?.text,
    post?.quote?.author?.name,
    post?.quote?.author?.affiliate?.name
  ].filter(Boolean);
  const allRendered = renderedParts.join('\n');
  if (!hasAnyCjk(allRendered)) return 'default';

  const mainTranslated = hasEffectiveTranslation(data);
  if (mainTranslated) return 'sc';

  const mainLang = typeof data?.lang === 'string' ? data.lang.trim() : '';
  if (CHINESE_LANG_RE.test(mainLang)) return 'sc';

  const quoteTranslated = hasEffectiveTranslation(data?.quote);
  const quoteLang = typeof data?.quote?.lang === 'string' ? data.quote.lang.trim() : '';
  const mainOriginal = String(data?.text || '').trim();
  const mainAuthor = String(post?.author?.name || '').trim();

  if (JAPANESE_LANG_RE.test(mainLang)) {
    if (!mainOriginal && !KANA_RE.test(mainAuthor) && (quoteTranslated || CHINESE_LANG_RE.test(quoteLang))) {
      return 'sc';
    }
    return 'jp';
  }

  if (quoteTranslated || CHINESE_LANG_RE.test(quoteLang)) return 'sc';

  const mainBody = translationText(data?.translation) || translationText(data?.translatedText) || mainOriginal;
  const quoteBody = String(post?.quote?.text || '').trim();
  const bodyText = [mainBody, quoteBody].filter(Boolean).join('\n');

  if (hasAnyCjk(bodyText)) {
    if (KANA_RE.test(bodyText)) return 'jp';
    return 'sc';
  }

  if (JAPANESE_LANG_RE.test(quoteLang)) return 'jp';

  const authorText = [post?.author?.name, post?.quote?.author?.name].filter(Boolean).join('\n');
  if (KANA_RE.test(authorText)) return 'jp';
  if (HAN_RE.test(authorText) || CJK_PUNCT_RE.test(authorText)) return 'sc';

  const contextText = [post?.text, post?.author?.affiliate?.name, post?.quote?.author?.affiliate?.name]
    .filter(Boolean)
    .join('\n');
  if (KANA_RE.test(contextText)) return 'jp';
  return hasAnyCjk(contextText) ? 'sc' : 'default';
}

function decodeNameString(buf, platformId, encodingId) {
  if (platformId === 3 || platformId === 0) {
    let out = '';
    for (let i = 0; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode(buf.readUInt16BE(i));
    }
    return out;
  }
  if (platformId === 1 && encodingId === 0) {
    return buf.toString('latin1');
  }
  return '';
}

function calcTableChecksum(buf, offset, length) {
  const padded = (length + 3) & ~3;
  let sum = 0;
  for (let i = 0; i < padded; i += 4) {
    sum = (sum + buf.readUInt32BE(offset + i)) >>> 0;
  }
  return sum;
}

function extractTtcFace(buf, {
  familyName = SC_FONT_MATCH.familyName,
  postScriptPrefix = SC_FONT_MATCH.postScriptPrefix
} = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    throw new Error('Invalid font buffer');
  }
  const magic = buf.toString('ascii', 0, 4);
  if (magic === 'OTTO' || magic === 'true' || buf.readUInt32BE(0) === 0x00010000) {
    return buf;
  }
  if (magic !== 'ttcf') {
    throw new Error(`Unsupported font signature: ${magic}`);
  }
  const numFonts = buf.readUInt32BE(8);
  if (numFonts === 0 || 12 + numFonts * 4 > buf.length) {
    throw new Error('Invalid TTC header');
  }

  let chosenOffset = -1;
  for (let i = 0; i < numFonts; i++) {
    const dirOffset = buf.readUInt32BE(12 + i * 4);
    if (dirOffset + 12 > buf.length) continue;
    const numTables = buf.readUInt16BE(dirOffset + 4);
    if (dirOffset + 12 + numTables * 16 > buf.length) continue;

    let nameOff = -1;
    let nameLen = 0;
    for (let t = 0; t < numTables; t++) {
      const rec = dirOffset + 12 + t * 16;
      if (buf.toString('ascii', rec, rec + 4) === 'name') {
        nameOff = buf.readUInt32BE(rec + 8);
        nameLen = buf.readUInt32BE(rec + 12);
        break;
      }
    }
    if (nameOff < 0 || nameLen < 6 || nameOff + nameLen > buf.length) continue;

    const count = buf.readUInt16BE(nameOff + 2);
    const storageOff = nameOff + buf.readUInt16BE(nameOff + 4);
    let matched = false;
    for (let r = 0; r < count; r++) {
      const rec = nameOff + 6 + r * 12;
      if (rec + 12 > nameOff + nameLen) break;
      const pid = buf.readUInt16BE(rec);
      const eid = buf.readUInt16BE(rec + 2);
      const nid = buf.readUInt16BE(rec + 6);
      if (nid !== 1 && nid !== 6 && nid !== 16) continue;
      const len = buf.readUInt16BE(rec + 8);
      const strOff = storageOff + buf.readUInt16BE(rec + 10);
      if (strOff + len > buf.length) continue;
      const value = decodeNameString(buf.subarray(strOff, strOff + len), pid, eid);
      if ((nid === 1 || nid === 16) && value === familyName) {
        matched = true;
        break;
      }
      if (nid === 6 && postScriptPrefix && value.startsWith(postScriptPrefix)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      chosenOffset = dirOffset;
      break;
    }
  }

  if (chosenOffset < 0) {
    throw new Error(`Face "${familyName}" not found in TTC`);
  }

  const numTables = buf.readUInt16BE(chosenOffset + 4);
  if (numTables === 0 || chosenOffset + 12 + numTables * 16 > buf.length) {
    throw new Error('Invalid SFNT table directory');
  }

  const tables = [];
  for (let t = 0; t < numTables; t++) {
    const rec = chosenOffset + 12 + t * 16;
    const tag = buf.toString('ascii', rec, rec + 4);
    const checksum = buf.readUInt32BE(rec + 4);
    const offset = buf.readUInt32BE(rec + 8);
    const length = buf.readUInt32BE(rec + 12);
    if (offset + length > buf.length) {
      throw new Error(`Font table "${tag}" out of bounds`);
    }
    tables.push({ tag, checksum, offset, length });
  }
  tables.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  const headerSize = 12 + numTables * 16;
  let totalSize = headerSize;
  for (const tbl of tables) {
    totalSize += (tbl.length + 3) & ~3;
  }

  const out = Buffer.alloc(totalSize);
  buf.copy(out, 0, chosenOffset, chosenOffset + 4);
  out.writeUInt16BE(numTables, 4);
  let entrySelector = 0;
  let maxPow2 = 1;
  while (maxPow2 * 2 <= numTables) {
    maxPow2 *= 2;
    entrySelector += 1;
  }
  const searchRange = maxPow2 * 16;
  out.writeUInt16BE(searchRange, 6);
  out.writeUInt16BE(entrySelector, 8);
  out.writeUInt16BE(numTables * 16 - searchRange, 10);

  let dataOffset = headerSize;
  let headOffset = -1;
  let headRecordOffset = -1;
  for (let i = 0; i < tables.length; i++) {
    const tbl = tables[i];
    const rec = 12 + i * 16;
    out.write(tbl.tag, rec, 4, 'ascii');
    out.writeUInt32BE(tbl.checksum, rec + 4);
    out.writeUInt32BE(dataOffset, rec + 8);
    out.writeUInt32BE(tbl.length, rec + 12);
    buf.copy(out, dataOffset, tbl.offset, tbl.offset + tbl.length);
    if (tbl.tag === 'head' && tbl.length >= 12) {
      headOffset = dataOffset;
      headRecordOffset = rec;
      out.writeUInt32BE(0, headOffset + 8);
      out.writeUInt32BE(calcTableChecksum(out, headOffset, tbl.length), headRecordOffset + 4);
    }
    dataOffset += (tbl.length + 3) & ~3;
  }

  if (headOffset !== -1) {
    let wholeSum = 0;
    for (let i = 0; i < out.length; i += 4) {
      wholeSum = (wholeSum + out.readUInt32BE(i)) >>> 0;
    }
    out.writeUInt32BE((0xB1B0AFBA - wholeSum) >>> 0, headOffset + 8);
  }
  return out;
}

function loadCoreNode() {
  if (!coreNodeModulePromise) {
    coreNodeModulePromise = import(require.resolve('@xeet/core/node')).catch(err => {
      coreNodeModulePromise = null;
      throw err;
    });
  }
  return coreNodeModulePromise;
}

function instantiateIsolatedWasm(gluePath) {
  const prev = require.cache[gluePath];
  const prevChildrenLen = module.children.length;
  delete require.cache[gluePath];
  try {
    return require(gluePath);
  } finally {
    // Detach transient isolated glue modules from module.children so disposed
    // WASM instances (~100 MiB each with CJK fonts) can be garbage-collected.
    if (module.children.length > prevChildrenLen) {
      module.children.splice(prevChildrenLen);
    }
    if (prev) require.cache[gluePath] = prev;
    else delete require.cache[gluePath];
  }
}

async function createLazyPackEnsurer(wasm, fontsDir, packsPath, preloadedPacks) {
  let manifest = null;
  try {
    manifest = JSON.parse(await fs.readFile(packsPath, 'utf8'));
  } catch {
    return async () => [];
  }
  const packs = manifest?.packs || {};
  const loaded = new Set(preloadedPacks);
  const pending = new Map();

  async function loadPack(name) {
    if (name === 'core' || loaded.has(name)) return;
    if (pending.has(name)) return pending.get(name);
    const pack = packs[name];
    if (!pack || !Array.isArray(pack.files)) {
      throw new Error(`xeet: unknown font pack "${name}"`);
    }
    const work = (async () => {
      const bytes = await fs.readFile(path.join(fontsDir, `${name}.bin`));
      if (pack.bytes != null && bytes.length !== pack.bytes) {
        throw new Error(`xeet: font pack "${name}" size mismatch (${bytes.length} != ${pack.bytes})`);
      }
      if (pack.sha256) {
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== pack.sha256) {
          throw new Error(`xeet: font pack "${name}" checksum mismatch`);
        }
      }
      for (const file of pack.files) {
        wasm.register_font(file.file, bytes.subarray(file.offset, file.offset + file.length));
      }
      loaded.add(name);
    })().catch(err => {
      pending.delete(name);
      throw err;
    });
    pending.set(name, work);
    return work;
  }

  return async function ensureFonts(request) {
    const missing = JSON.parse(wasm.missing_packs(JSON.stringify(request)));
    for (const name of missing) {
      if (loaded.has(name)) continue;
      await loadPack(name);
    }
    return missing;
  };
}

async function getDefaultRenderer() {
  if (!defaultRendererPromise) {
    defaultRendererPromise = (async () => {
      const { loadXeet } = await loadCoreNode();
      const xeet = await loadXeet({ lazy: true });
      return {
        cjkFont: 'default',
        ensureFonts: request => xeet.ensureFonts(request),
        render: (post, options) => xeet.render(post, options),
        explain: (post, options) => xeet.explain(post, options)
      };
    })().catch(err => {
      defaultRendererPromise = null;
      throw err;
    });
  }
  return defaultRendererPromise;
}

async function buildScRenderer(fontPaths) {
  const regularPath = fontPaths?.regular;
  const boldPath = fontPaths?.bold;
  if (!regularPath || !boldPath) return null;

  try {
    await Promise.all([fs.access(regularPath), fs.access(boldPath)]);
    const coreNode = await loadCoreNode();
    const wasm = instantiateIsolatedWasm(coreNode.GLUE_PATH);

    // Load Regular and Bold sequentially so transient TTC buffers are released sooner.
    const regularOtf = extractTtcFace(await fs.readFile(regularPath));
    for (const slot of SC_CJK_SLOTS.regular) {
      wasm.register_font(slot, regularOtf);
    }

    const boldOtf = extractTtcFace(await fs.readFile(boldPath));
    for (const slot of SC_CJK_SLOTS.bold) {
      wasm.register_font(slot, boldOtf);
    }

    const renderer = coreNode.bind(wasm);
    const ensureFonts = await createLazyPackEnsurer(wasm, coreNode.FONTS_DIR, coreNode.PACKS_PATH, ['cjk']);
    return {
      cjkFont: 'noto-cjk-sc',
      ensureFonts,
      render: (post, options) => renderer.render(post, options),
      explain: (post, options) => renderer.explain(post, options)
    };
  } catch (err) {
    console.error('[twitter_card] Failed to initialize Noto Sans CJK SC renderer, falling back to default:', err?.message || err);
    return null;
  }
}

async function getRenderer(locale = 'default', options = {}) {
  if (locale !== 'sc') {
    return getDefaultRenderer();
  }
  if (options.fontPaths) {
    const custom = await buildScRenderer(options.fontPaths);
    return custom || getDefaultRenderer();
  }
  if (!scRendererPromise) {
    scRendererPromise = buildScRenderer(SYSTEM_SC_FONTS)
      .then(renderer => renderer || getDefaultRenderer())
      .catch(err => {
        scRendererPromise = null;
        throw err;
      });
  }
  return scRendererPromise;
}

function disposeRenderers() {
  scRendererPromise = null;
  defaultRendererPromise = null;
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

async function renderCard(data, options = {}) {
  const post = await toPost(data);
  const locale = resolveCjkLocale(data, post);
  const xeet = await getRenderer(locale, options);
  await xeet.ensureFonts({ post, options: DESKTOP });
  const rendered = renderPanels(xeet, post);
  return {
    png: await joinPanels(rendered),
    reports: rendered.map(item => item.report),
    locale,
    cjkFont: xeet.cjkFont
  };
}

module.exports = {
  renderCard,
  toPost,
  renderPanels,
  getTranslationLabel,
  translationText,
  resolveCjkLocale,
  extractTtcFace,
  getRenderer,
  disposeRenderers,
  SYSTEM_SC_FONTS
};
