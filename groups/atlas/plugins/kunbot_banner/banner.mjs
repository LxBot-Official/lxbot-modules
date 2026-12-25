import { createHash } from 'node:crypto';

export const API_URL = 'https://ant.kunbot.org/api/banner';
export const PAGE_URL = 'https://ant.kunbot.org';
export const POLL_INTERVAL_MINUTES = 3;
export const POLL_INTERVAL_MS = POLL_INTERVAL_MINUTES * 60 * 1000;
export const INITIAL_DELAY_MS = 10_000;
export const FETCH_TIMEOUT_MS = 10_000;
export const USER_AGENT = 'lxbot-kunbot-banner/1.0 (+https://ant.kunbot.org)';
const MAX_RESPONSE_BYTES = 512 * 1024;

const STYLE_EMOJI = {
  INFO: 'ℹ️',
  WARNING: '⚠️',
  ERROR: '❌',
  URGENT: '🚨',
  SUCCESS: '✅',
};

export function sanitizeText(value = '') {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
    .replace(/\bUS\$\s*/gi, 'USD ')
    .replace(/\bHK\$\s*/gi, 'HKD ')
    .replace(/\bNT\$\s*/gi, 'TWD ')
    .replace(/\bCA\$\s*/gi, 'CAD ')
    .replace(/\bAU\$\s*/gi, 'AUD ')
    .replace(/\bSG\$\s*/gi, 'SGD ')
    .replace(/\$/g, '＄');
}

function normalizeRawText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}

function fallbackId(style, emoji, text) {
  return createHash('sha256')
    .update(JSON.stringify([style, emoji, text]))
    .digest('hex')
    .slice(0, 12);
}

export function normalizeItems(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.items)) {
    throw new Error('Invalid banner payload: missing items array');
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of payload.items) {
    if (!raw || typeof raw !== 'object') continue;
    const text = normalizeRawText(raw.text);
    const hasExplicitId = raw.id != null && String(raw.id).trim() !== '';
    if (!text && !hasExplicitId) continue;
    const style = typeof raw.style === 'string' && raw.style.trim()
      ? raw.style.trim().toUpperCase()
      : 'INFO';
    const emoji = typeof raw.emoji === 'string' ? raw.emoji.trim() : '';
    const id = hasExplicitId ? String(raw.id).trim() : fallbackId(style, emoji, text);
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push({ id, text, style, emoji });
  }
  return normalized;
}

export async function fetchBanners({
  url = API_URL,
  timeoutMs = FETCH_TIMEOUT_MS,
  signal,
  fetchImpl = globalThis.fetch,
} = {}) {
  const signals = [];
  if (signal) signals.push(signal);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  const combinedSignal = signals.length > 1
    ? AbortSignal.any(signals)
    : signals[0];

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'Cache-Control': 'no-cache',
      'User-Agent': USER_AGENT,
    },
    signal: combinedSignal,
  });

  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }

  const rawBody = await response.text();
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new Error('Banner response too large');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error('Invalid banner JSON');
  }
  return normalizeItems(parsed);
}

export function diffBanners(prevItems = [], nextItems = []) {
  const prevById = new Map(prevItems.map(item => [item.id, item]));
  const nextById = new Map(nextItems.map(item => [item.id, item]));

  const added = [];
  const updated = [];
  const removed = [];

  for (const item of nextItems) {
    const prev = prevById.get(item.id);
    if (!prev) {
      added.push(item);
    } else if (prev.text !== item.text || prev.style !== item.style || prev.emoji !== item.emoji) {
      updated.push({ prev, next: item });
    }
  }

  for (const item of prevItems) {
    if (!nextById.has(item.id)) {
      removed.push(item);
    }
  }

  return {
    added,
    updated,
    removed,
    hasChanges: added.length > 0 || updated.length > 0 || removed.length > 0,
  };
}

function itemIcon(item) {
  const cleanEmoji = sanitizeText(item.emoji);
  if (cleanEmoji) return cleanEmoji;
  return STYLE_EMOJI[item.style] || '📢';
}

function itemBadge(item) {
  const style = sanitizeText(item.style || 'INFO');
  return `${itemIcon(item)} [${style}]`;
}

function textSnippet(text, maxLen = 90) {
  const flat = sanitizeText(text).replace(/\s+/g, ' ').trim();
  if (!flat) return '(无正文)';
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatCurrentBanners(items) {
  if (!items.length) {
    return `ant.kunbot.org 当前无通知横幅。\n页面：${PAGE_URL}`;
  }
  const blocks = [`【ant.kunbot.org 当前通知】（${items.length} 条）`];
  items.forEach((item, index) => {
    const prefix = items.length > 1 ? `${index + 1}. ` : '';
    const body = sanitizeText(item.text) || '(无正文)';
    blocks.push(`${prefix}${itemBadge(item)}\n${body}`);
  });
  blocks.push(`页面：${PAGE_URL}`);
  return blocks.join('\n\n');
}

export function formatDiffNotification(diff, nextItems = []) {
  if (!diff.hasChanges) return null;

  if (diff.added.length === 0 && diff.updated.length === 0 && diff.removed.length > 0) {
    const lines = [
      '【ant.kunbot.org 通知已撤下】',
      '',
      `已撤下（${diff.removed.length} 条）：`,
      ...diff.removed.map(item => `• ${itemIcon(item)} ${textSnippet(item.text)}`),
      '',
      nextItems.length === 0
        ? '当前站点已无公告横幅。'
        : `当前仍有 ${nextItems.length} 条横幅生效，可发 /kunbot 查看。`,
      `页面：${PAGE_URL}`,
    ];
    return lines.join('\n');
  }

  const blocks = ['【ant.kunbot.org 通知更新】'];
  for (const item of diff.added) {
    const body = sanitizeText(item.text) || '(无正文)';
    blocks.push(`[新增] ${itemBadge(item)}\n${body}`);
  }
  for (const { next } of diff.updated) {
    const body = sanitizeText(next.text) || '(无正文)';
    blocks.push(`[变更] ${itemBadge(next)}\n${body}`);
  }
  for (const item of diff.removed) {
    blocks.push(`[已撤下] ${itemBadge(item)}\n${textSnippet(item.text)}`);
  }
  blocks.push(`页面：${PAGE_URL}`);
  return blocks.join('\n\n');
}

export function formatBeijingTime(value) {
  if (!value) return '尚未检查';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return '尚未检查';
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
}
