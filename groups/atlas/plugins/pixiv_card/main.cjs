'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { h } = require('@lxbot/plugin-sdk');

const urlUtils = require('./url.cjs');
const api = require('./api.cjs');
const renderer = require('./render_card.cjs');

const DEFAULT_OUT_DIR = '/workspace/out';
const DEFAULT_DEDUP_WINDOW_MS = 90 * 1000;
const STANDALONE_URL_RE = /^<?https?:\/\/\S+>?$/i;
const DETAIL_BUTTON_LABEL = '查看详情';
const PIXIV_ID_RE = /^\d{1,12}$/;

function resolveCardUrl(card, fallbackTarget = null) {
  const candidates = [card?.url, fallbackTarget?.url];
  for (const candidate of candidates) {
    const parsed = urlUtils.parsePixivUrl(candidate);
    if (parsed) return parsed.url;
  }
  const rawId = String(card?.id || fallbackTarget?.id || '').trim();
  if (PIXIV_ID_RE.test(rawId)) {
    return `https://www.pixiv.net/artworks/${rawId}`;
  }
  return '';
}

function buildCardMessage(result, fallbackTarget = null) {
  if (!result || result.type !== 'image' || !result.path) return undefined;
  const detailUrl = resolveCardUrl({ id: result.card?.id, url: result.url || result.card?.url }, fallbackTarget);
  return detailUrl
    ? [h.image(result.path), h.link(DETAIL_BUTTON_LABEL, detailUrl)]
    : h.image(result.path);
}

function writeAtomic(filePath, bytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, bytes, { flag: 'wx' });
    fs.renameSync(tempPath, filePath);
  } finally {
    try { fs.unlinkSync(tempPath); } catch { /* rename completed */ }
  }
}

async function generateCard(input, {
  requestJson = api.fetchJson,
  requestBuffer = api.fetchBuffer,
  renderCard = renderer.renderCard,
  outDir = DEFAULT_OUT_DIR,
  outPath = null,
  apiTimeoutMs,
  imageTimeoutMs,
  avatarTimeoutMs,
  executablePath
} = {}) {
  if (!input || (typeof input.url !== 'string' && typeof input.text !== 'string' && !input.nativeShare)) {
    throw new Error('Plugin input requires url, text, or nativeShare');
  }

  const target = urlUtils.extractPixivUrl(input.url, input.text, input.nativeShare);
  if (!target) {
    throw new Error('No valid Pixiv artwork URL found in input');
  }

  const card = await api.fetchArtwork(target.id, target.url, {
    requestJson,
    apiTimeoutMs
  });

  const media = await api.fetchArtworkMedia(card, {
    requestBuffer,
    imageTimeoutMs,
    avatarTimeoutMs
  });

  // Never send a broken/blank preview card when an SFW image fails to download:
  // gracefully fall back to a clean text summary instead.
  if (!card.restricted && media.imageFailed) {
    return {
      type: 'text',
      text: renderer.formatFallbackText(card),
      card,
      fallbackReason: 'image_download_failed'
    };
  }

  const rendered = await renderCard(card, {
    preview: media.preview,
    avatarDataUri: media.avatarDataUri,
    executablePath
  });

  const finalPath = outPath || path.join(outDir, `pixiv_card_${card.id}.png`);
  writeAtomic(finalPath, rendered.png);

  return {
    type: 'image',
    path: finalPath,
    url: resolveCardUrl(card, target),
    width: rendered.width,
    height: rendered.height,
    card,
    preview: media.preview
  };
}

function shouldPassthrough(session, text) {
  const isStandalone = STANDALONE_URL_RE.test(text) || Boolean(session.nativeShare);
  const hasExtraParts =
    (Array.isArray(session.images) && session.images.length > 0) ||
    (Array.isArray(session.files) && session.files.length > 0) ||
    (Array.isArray(session.mentions) && session.mentions.some(member => !member.self));
  return (session.scene === 'group' && Boolean(session.mentionsSelf)) || !isStandalone || hasExtraParts;
}

function formatErrorReply(target, error) {
  if (error?.statusCode === 404) {
    return `该 Pixiv 作品不存在或已被作者删除（ID: ${target.id}）。`;
  }
  return `暂时无法获取 Pixiv 作品信息（ID: ${target.id}），请稍后重试。`;
}

function apply(ctx, config = {}) {
  const logger = ctx.logger('pixiv_card');
  const dedup = urlUtils.createDedupCache({
    windowMs: config.dedupWindowMs ?? DEFAULT_DEDUP_WINDOW_MS,
    now: config.now
  });

  ctx.on('dispose', () => {
    dedup.clear();
  });

  ctx.middleware(async (session, next) => {
    if (session.replyTo) return next();

    const text = (session.content || '').trim();
    if (text.startsWith('/')) return next();
    if (!text && !session.nativeShare) return next();

    const target = urlUtils.extractPixivUrl(text, session.nativeShare);
    if (!target) return next();

    const passthrough = shouldPassthrough(session, text);

    // Debounce repeated shares of the same artwork ID within the short window
    if (!dedup.acquire(target.id)) {
      if (passthrough) return next();
      session.consume();
      return;
    }

    const execute = async ({ reportError }) => {
      try {
        const result = await generateCard({ url: target.url }, config);
        dedup.commit(target.id);
        if (result.type === 'image' && result.path) {
          return buildCardMessage(result, target);
        }
        if (result.type === 'text' && result.text) {
          return result.text;
        }
        return undefined;
      } catch (error) {
        dedup.release(target.id);
        logger.warn(`Pixiv card failed for ${target.url}`, error);
        if (reportError) {
          return formatErrorReply(target, error);
        }
        return undefined;
      }
    };

    if (passthrough) {
      session.background(() => execute({ reportError: false }));
      return next();
    }

    session.consume();
    return execute({ reportError: true });
  });
}

module.exports = {
  name: 'pixiv_card',
  apply,
  generateCard,
  resolveCardUrl,
  buildCardMessage,
  DETAIL_BUTTON_LABEL,
  shouldPassthrough,
  formatErrorReply,
  // Re-export module helpers for clarity and unit testing
  ...urlUtils,
  ...api,
  ...renderer
};
