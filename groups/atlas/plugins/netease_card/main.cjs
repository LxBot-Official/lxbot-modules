'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { h } = require('@lxbot/plugin-sdk');

const urlUtils = require('./url.cjs');
const api = require('./api.cjs');
const renderer = require('./render_card.cjs');

const DEFAULT_OUT_DIR = '/workspace/out';
const DEFAULT_DEDUP_WINDOW_MS = 60 * 1000;
const STANDALONE_URL_RE = /^<?https?:\/\/\S+>?$/i;
const DETAIL_BUTTON_LABEL = '查看详情';

function resolveCardUrl(card, fallbackTarget = null) {
  const candidates = [card?.url, fallbackTarget?.url];
  for (const candidate of candidates) {
    const parsed = urlUtils.parseNeteaseUrl(candidate);
    if (parsed && parsed.kind !== 'short') return parsed.url;
  }
  if (card?.kind && card?.id) {
    return urlUtils.buildCanonicalUrl(card.kind, card.id);
  }
  if (fallbackTarget?.kind && fallbackTarget?.id) {
    return urlUtils.buildCanonicalUrl(fallbackTarget.kind, fallbackTarget.id);
  }
  return '';
}

function buildCardMessage(result, fallbackTarget = null) {
  if (!result || result.type !== 'image' || !result.path) return undefined;
  const detailUrl = resolveCardUrl(
    { kind: result.card?.kind, id: result.card?.id, url: result.url || result.card?.url },
    fallbackTarget
  );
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

async function resolveTarget(initialTarget, options = {}) {
  if (!initialTarget) return null;
  if (initialTarget.kind !== 'short') return initialTarget;
  return api.resolveShortUrl(initialTarget.url, {
    timeoutMs: options.timeoutMs ?? api.DEFAULT_TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? api.MAX_REDIRECTS,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    signal: options.signal
  });
}

async function generateCard(input, {
  requestJson = api.fetchJson,
  requestHtml = api.fetchHtml,
  requestBuffer,
  resolveShort = api.resolveShortUrl,
  renderCard = renderer.renderCard,
  fetchImpl = globalThis.fetch,
  outDir = DEFAULT_OUT_DIR,
  outPath = null,
  timeoutMs = api.DEFAULT_TIMEOUT_MS,
  imageTimeoutMs = api.DEFAULT_IMAGE_TIMEOUT_MS,
  maxRedirects = api.MAX_REDIRECTS,
  signal
} = {}) {
  if (!input || (typeof input.url !== 'string' && typeof input.text !== 'string' && !input.nativeShare && !input.target)) {
    throw new Error('Plugin input requires url, text, nativeShare, or target');
  }

  let target = input.target || urlUtils.extractNeteaseUrl(input.url, input.text, input.nativeShare);
  if (!target) {
    throw new Error('No valid NetEase Cloud Music URL found in input');
  }

  if (target.kind === 'short') {
    target = await resolveShort(target.url, {
      timeoutMs,
      maxRedirects,
      fetchImpl,
      signal
    });
    if (!target || target.kind === 'short') {
      return { type: 'none', reason: 'unsupported_short_target' };
    }
  }

  const card = await api.fetchNeteaseResource(target, {
    requestJson,
    requestHtml,
    timeoutMs,
    fetchImpl,
    signal
  });

  const coverDataUri = card.coverUrl
    ? await api.fetchCoverDataUri(card.coverUrl, {
      requestBuffer,
      timeoutMs: imageTimeoutMs,
      fetchImpl,
      signal
    })
    : '';

  const rendered = await renderCard(card, { coverDataUri });
  const finalPath = outPath || path.join(outDir, `netease_card_${card.kind}_${card.id}.png`);
  writeAtomic(finalPath, rendered.png);

  return {
    type: 'image',
    path: finalPath,
    url: resolveCardUrl(card, target),
    width: rendered.width,
    height: rendered.height,
    card,
    hasCover: Boolean(coverDataUri)
  };
}

function shouldPassthrough(session, text) {
  const isStandalone = STANDALONE_URL_RE.test(text) || Boolean(session.nativeShare);
  const hasExtraParts =
    (Array.isArray(session.images) && session.images.length > 0) ||
    (Array.isArray(session.files) && session.files.length > 0) ||
    (Array.isArray(session.mentions) && session.mentions.some((member) => !member.self));
  return (session.scene === 'group' && Boolean(session.mentionsSelf)) || !isStandalone || hasExtraParts;
}

function apply(ctx, config = {}) {
  const logger = ctx.logger('netease_card');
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

    const initialTarget = urlUtils.extractNeteaseUrl(text, session.nativeShare);
    if (!initialTarget) return next();

    const passthrough = shouldPassthrough(session, text);

    // Debounce repeated shares of the same song/album/playlist/short-link within the window
    if (!dedup.acquire(initialTarget.key)) {
      if (passthrough) return next();
      session.consume();
      return;
    }

    const execute = async () => {
      let resolvedTarget = initialTarget;
      let acquiredResolvedKey = false;
      try {
        if (initialTarget.kind === 'short') {
          const resolver = config.resolveShort || api.resolveShortUrl;
          resolvedTarget = await resolver(initialTarget.url, {
            timeoutMs: config.timeoutMs ?? api.DEFAULT_TIMEOUT_MS,
            maxRedirects: config.maxRedirects ?? api.MAX_REDIRECTS,
            fetchImpl: config.fetchImpl ?? globalThis.fetch,
            signal: session.signal
          });
          if (!resolvedTarget || resolvedTarget.kind === 'short') {
            dedup.release(initialTarget.key);
            return undefined;
          }
          if (resolvedTarget.key !== initialTarget.key) {
            if (!dedup.acquire(resolvedTarget.key)) {
              // The resolved canonical song/album/playlist was already sent recently
              dedup.commit(initialTarget.key);
              return undefined;
            }
            acquiredResolvedKey = true;
          }
        }

        const result = await generateCard({ target: resolvedTarget }, {
          ...config,
          signal: session.signal
        });

        if (result.type === 'image' && result.path) {
          dedup.commit(initialTarget.key);
          if (acquiredResolvedKey) dedup.commit(resolvedTarget.key);
          return buildCardMessage(result, resolvedTarget);
        }

        dedup.release(initialTarget.key);
        if (acquiredResolvedKey) dedup.release(resolvedTarget.key);
        return undefined;
      } catch (error) {
        // Silent failure: log internally and never spam error text in group chat
        dedup.release(initialTarget.key);
        if (acquiredResolvedKey && resolvedTarget?.key) dedup.release(resolvedTarget.key);
        logger.warn(`NetEase card failed for ${initialTarget.url}:`, error?.message || error);
        return undefined;
      }
    };

    if (passthrough) {
      session.background(() => execute());
      return next();
    }

    session.consume();
    return execute();
  });
}

module.exports = {
  name: 'netease_card',
  apply,
  resolveTarget,
  generateCard,
  resolveCardUrl,
  buildCardMessage,
  DETAIL_BUTTON_LABEL,
  DEFAULT_DEDUP_WINDOW_MS,
  shouldPassthrough,
  ...urlUtils,
  ...api,
  ...renderer
};
