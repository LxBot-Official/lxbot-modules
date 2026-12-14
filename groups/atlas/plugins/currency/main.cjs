'use strict';

const { parseConversionQuery } = require('./parser.cjs');
const {
  createRateService,
  formatConversionReply
} = require('./rates.cjs');

function hasDisqualifyingAttachments(session) {
  if (!session) return false;
  if (session.nativeShare) return true;
  if (Array.isArray(session.images) && session.images.length > 0) return true;
  if (Array.isArray(session.files) && session.files.length > 0) return true;
  if (Array.isArray(session.mentions) && session.mentions.some(m => !m.self)) return true;
  return false;
}

function apply(ctx, config = {}) {
  const logger = ctx.logger('currency');
  const rateService = config.rateService || createRateService({
    fetchImpl: config.fetchImpl,
    now: config.now,
    fiatTtlMs: config.fiatTtlMs,
    cryptoTtlMs: config.cryptoTtlMs,
    timeoutMs: config.timeoutMs,
    logger
  });

  ctx.on('dispose', () => {
    rateService.clearCache?.();
  });

  ctx.middleware(async (session, next) => {
    if (hasDisqualifyingAttachments(session)) return next();

    const text = typeof session.content === 'string' ? session.content.trim() : '';
    if (!text || text.startsWith('/')) return next();

    const query = parseConversionQuery(text);
    if (!query) return next();

    // Consume immediately before performing any network I/O
    session.consume();

    try {
      const conv = await rateService.convert(query, session.signal);
      return formatConversionReply(conv);
    } catch (err) {
      logger.warn('Currency conversion failed:', query, err?.message || String(err));
      return `暂时无法获取 ${query.from} → ${query.to} 的实时汇率，请稍后再试。`;
    }
  });
}

module.exports = {
  name: 'currency',
  apply,
  hasDisqualifyingAttachments,
  parseConversionQuery,
  createRateService,
  formatConversionReply
};
