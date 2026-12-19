'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { icon } = require('./icons.cjs');
const { CARD_WIDTH, CARD_CSS } = require('./styles.cjs');
const { formatCount } = require('./api.cjs');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/opt/lxbot/artifacts/browser/chrome-linux64/chrome',
  '/usr/lib/chromium/chromium',
  '/usr/bin/chromium'
].filter(Boolean);

function resolveChromeExecutable() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  throw new Error('No Chromium executable found for pixiv_card rendering');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function authorInitial(name) {
  const cleaned = String(name || '').trim();
  if (!cleaned) return 'P';
  return Array.from(cleaned)[0].toUpperCase();
}

function chooseMediaLayout(preview) {
  const w = Number(preview?.width) || 0;
  const h = Number(preview?.height) || 0;
  if (!w || !h) return 'natural';
  const ratio = w / h;
  if (ratio < 0.62) return 'framed-tall';
  if (ratio > 2.35) return 'framed-wide';
  return 'natural';
}

function renderCornerBadges(card) {
  const leftPills = [];
  if (card.illustType === 2) {
    leftPills.push(`<span class="px-glass-pill">${icon('play', { size: 11 })}<span>动图</span></span>`);
  } else if (card.illustType === 1) {
    leftPills.push('<span class="px-glass-pill"><span>漫画</span></span>');
  }
  if (card.aiType === 2) {
    leftPills.push(`<span class="px-glass-pill px-glass-pill--ai">${icon('sparkles', { size: 12 })}<span>AI</span></span>`);
  }

  const rightPills = [];
  const pageCount = Math.max(1, Number(card.pageCount) || 1);
  if (pageCount > 1) {
    const label = card.restricted ? `共 ${pageCount} 页` : `1 / ${pageCount} 页`;
    rightPills.push(`<span class="px-glass-pill">${icon('layers', { size: 13 })}<span>${escapeHtml(label)}</span></span>`);
  }

  return [
    leftPills.length ? `<div class="px-badge-tl">${leftPills.join('')}</div>` : '',
    rightPills.length ? `<div class="px-badge-tr">${rightPills.join('')}</div>` : ''
  ].join('');
}

function renderMediaStage(card, preview) {
  const badges = renderCornerBadges(card);

  if (card.restricted) {
    const kind = card.restrictKind || (
      card.restriction === 'R-18G' ? 'r18g' : (card.restriction === 'R-18' ? 'r18' : 'limited')
    );
    const label = card.restriction || '受限内容';
    const headline = kind === 'limited' ? '暂不支持匿名预览' : '预览图已隐藏';
    const desc = card.restrictReason || (
      kind === 'r18g'
        ? '该作品标记为 R-18G 限制级内容，请前往 Pixiv 登录后查看'
        : kind === 'r18'
          ? '该作品标记为 R-18 成人向内容，请前往 Pixiv 登录后查看'
          : '该作品需要登录或作者权限才能查看预览图'
    );
    const badgeIcon = kind === 'limited'
      ? icon('lock', { size: 19 })
      : icon('shieldAlert', { size: 20 });

    return `
    <div class="px-restricted-stage px-restricted-stage--${escapeHtml(kind)}">
      <div class="px-restricted-orb px-restricted-orb--1"></div>
      <div class="px-restricted-orb px-restricted-orb--2"></div>
      ${badges}
      <div class="px-restricted-panel">
        <div class="px-restricted-head">
          <span class="px-restricted-icon">${badgeIcon}</span>
          <span class="px-restricted-badge px-restricted-badge--${escapeHtml(kind)}">${escapeHtml(label)}</span>
        </div>
        <div class="px-restricted-title">${escapeHtml(headline)}</div>
        <div class="px-restricted-desc">${escapeHtml(desc)}</div>
      </div>
    </div>`;
  }

  if (!preview || !preview.dataUri) {
    throw new Error('Cannot render artwork card without verified preview image');
  }

  const layout = chooseMediaLayout(preview);
  if (layout === 'natural') {
    return `
    <div class="px-media px-media--natural">
      <img class="px-artwork" src="${preview.dataUri}" alt="" />
      ${badges}
    </div>`;
  }

  return `
  <div class="px-media px-media--framed px-media--${layout}">
    <img class="px-media-backdrop" src="${preview.dataUri}" alt="" />
    <div class="px-media-veil"></div>
    <img class="px-artwork" src="${preview.dataUri}" alt="" />
    ${badges}
  </div>`;
}

function renderTags(card) {
  const tagItems = Array.isArray(card.tagItems) && card.tagItems.length
    ? card.tagItems
    : (Array.isArray(card.tags)
      ? card.tags.map(name => ({ name, translation: '', isRestrictedTag: /^r-?18g?$/i.test(name) }))
      : []);

  if (!tagItems.length) return '';

  const maxDisplay = 8;
  const shown = tagItems.slice(0, maxDisplay);
  const restCount = tagItems.length - shown.length;

  const pills = shown.map(item => {
    const restrictedCls = item.isRestrictedTag ? ' px-tag--restricted' : '';
    const zhSpan = item.translation && !item.isRestrictedTag
      ? `<span class="px-tag-zh">${escapeHtml(item.translation)}</span>`
      : '';
    return `<span class="px-tag${restrictedCls}"><span class="px-tag-hash">#</span><span class="px-tag-name">${escapeHtml(item.name)}</span>${zhSpan}</span>`;
  });

  if (restCount > 0) {
    pills.push(`<span class="px-tag px-tag--more">+${restCount}</span>`);
  }

  return `<div class="px-tags">${pills.join('')}</div>`;
}

function renderAuthorRow(card, avatarDataUri) {
  const avatarHtml = avatarDataUri
    ? `<img class="px-avatar" src="${avatarDataUri}" alt="" />`
    : `<div class="px-avatar-fallback">${escapeHtml(authorInitial(card.authorName))}</div>`;

  const uidHtml = card.authorId
    ? `<div class="px-author-uid">UID ${escapeHtml(card.authorId)}</div>`
    : '';

  const metaItems = [];
  if (card.createDateText) {
    metaItems.push(`<span class="px-meta-item">${icon('clock', { size: 12.5 })}<span>${escapeHtml(card.createDateText)}</span></span>`);
  }
  if (card.width > 0 && card.height > 0) {
    metaItems.push(`<span class="px-meta-item">${icon('maximize', { size: 12 })}<span>${card.width} × ${card.height}</span></span>`);
  }

  return `
  <div class="px-author-row">
    <div class="px-author-left">
      ${avatarHtml}
      <div class="px-author-info">
        <div class="px-author-name">${escapeHtml(card.authorName || '未知画师')}</div>
        ${uidHtml}
      </div>
    </div>
    ${metaItems.length ? `<div class="px-meta-right">${metaItems.join('')}</div>` : ''}
  </div>`;
}

function renderStats(card) {
  const stats = card.stats || {};
  const hasAnyStat =
    Number(stats.bookmarks) > 0 ||
    Number(stats.likes) > 0 ||
    Number(stats.views) > 0 ||
    Number(stats.comments) > 0;

  if (!hasAnyStat && card.restricted && !card.authorId) {
    return '<div class="px-stats"><span class="px-stat"><span>登录后查看完整作品信息</span></span></div>';
  }

  const items = [
    `<span class="px-stat px-stat--bookmark">${icon('heart', { size: 15 })}<strong>${escapeHtml(formatCount(stats.bookmarks ?? 0))}</strong></span>`,
    `<span class="px-stat px-stat--like">${icon('like', { size: 15 })}<strong>${escapeHtml(formatCount(stats.likes ?? 0))}</strong></span>`,
    `<span class="px-stat px-stat--view">${icon('eye', { size: 15 })}<strong>${escapeHtml(formatCount(stats.views ?? 0))}</strong></span>`
  ];

  if (Number(stats.comments) > 0) {
    items.push(`<span class="px-stat px-stat--comment">${icon('comment', { size: 14.5 })}<strong>${escapeHtml(formatCount(stats.comments))}</strong></span>`);
  }

  return `<div class="px-stats">${items.join('')}</div>`;
}

function buildCardHtml(card, { preview = null, avatarDataUri = null } = {}) {
  const mediaHtml = renderMediaStage(card, preview);
  const inlineBadge = card.restricted
    ? `<span class="px-inline-badge px-inline-badge--${escapeHtml(card.restrictKind || 'limited')}">${escapeHtml(card.restriction || '受限内容')}</span>`
    : '';
  const descHtml = card.description
    ? `<div class="px-desc">${escapeHtml(card.description.replace(/\s*\n\s*/g, ' '))}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>${CARD_CSS}</style>
</head>
<body>
<div id="pixiv-card">
  ${mediaHtml}
  <div class="px-body">
    <div class="px-title-row">
      <div class="px-title">${escapeHtml(card.title || `Pixiv 作品 #${card.id}`)}</div>
      ${inlineBadge}
    </div>
    ${renderAuthorRow(card, avatarDataUri)}
    ${descHtml}
    ${renderTags(card)}
  </div>
  <div class="px-footer">
    ${renderStats(card)}
    <div class="px-brand">
      ${icon('pixivMark')}
      <span class="px-brand-name">pixiv</span>
      <span class="px-brand-sep">·</span>
      <span class="px-brand-id">#${escapeHtml(card.id)}</span>
    </div>
  </div>
</div>
</body>
</html>`;
}

function formatFallbackText(card) {
  const pages = card.pageCount > 1 ? ` · 共 ${card.pageCount} 页` : '';
  const header = `[Pixiv] ${card.title || `作品 #${card.id}`} — ${card.authorName || '未知画师'}${pages}`;
  const stats = card.stats || {};
  const metrics = [
    `收藏 ${formatCount(stats.bookmarks ?? 0)}`,
    `点赞 ${formatCount(stats.likes ?? 0)}`,
    `浏览 ${formatCount(stats.views ?? 0)}`
  ].join(' · ');
  const tags = (card.tags || []).slice(0, 6).map(t => `#${t}`).join(' ');
  const lines = [
    header,
    metrics
  ];
  if (tags) lines.push(tags);
  lines.push(`预览图暂时无法加载，请直接查看：${card.url}`);
  return lines.join('\n');
}

async function renderCard(card, { preview = null, avatarDataUri = null, executablePath } = {}) {
  const { chromium } = require('patchright-core');
  const html = buildCardHtml(card, { preview, avatarDataUri });
  const chromePath = executablePath || resolveChromeExecutable();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixiv-card-home-'));
  let browser = null;

  try {
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      env: {
        ...process.env,
        HOME: tmpHome,
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null'
      },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions',
        '--disable-component-extensions-with-background-pages',
        '--disable-background-networking',
        '--no-first-run',
        '--no-zygote',
        '--in-process-gpu',
        '--renderer-process-limit=1',
        '--disable-site-isolation-trials',
        '--num-raster-threads=1',
        '--enable-features=NetworkServiceInProcess2',
        '--js-flags=--single-threaded',
        '--font-render-hinting=none'
      ]
    });

    const context = await browser.newContext({
      viewport: { width: CARD_WIDTH, height: 800 },
      deviceScaleFactor: 2
    });
    const page = await context.newPage();

    // Strict offline isolation inside renderer: only inline data URIs are permitted
    await page.route('**/*', route => {
      const reqUrl = route.request().url();
      if (reqUrl.startsWith('about:') || reqUrl.startsWith('data:')) {
        return route.continue();
      }
      return route.abort();
    });

    await page.setContent(html, { waitUntil: 'load', timeout: 15_000 });

    // Ensure every embedded <img> has fully decoded before taking the screenshot
    await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('img'));
      await Promise.all(imgs.map(img => img.decode().catch(() => {})));
    });

    const png = await page.locator('#pixiv-card').screenshot({ type: 'png' });
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    return { png, html, width, height };
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

module.exports = {
  CARD_WIDTH,
  resolveChromeExecutable,
  escapeHtml,
  authorInitial,
  chooseMediaLayout,
  buildCardHtml,
  formatFallbackText,
  renderCard
};
