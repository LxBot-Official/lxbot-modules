const fs = require('fs');
const path = require('path');

const FONT = 'Noto Sans CJK SC, DejaVu Sans, sans-serif';
const ICON_DIR = path.join(__dirname, 'node_modules/lucide-static/icons');
const iconCache = new Map();

function icon(name, x, y, size = 16, color = '#8694a6', strokeWidth = 2) {
  if (name === 'bili-tv') {
    const scale = size / 24;
    return `<g transform="translate(${x} ${y}) scale(${scale})" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2-5 5-5-5"/><rect width="20" height="14" x="2" y="7" rx="3"/><path d="M9 12v3"/><path d="M15 12v3"/></g>`;
  }
  if (!iconCache.has(name)) {
    const raw = fs.readFileSync(path.join(ICON_DIR, `${name}.svg`), 'utf8');
    iconCache.set(name, (raw.match(/<svg[^>]*>([\s\S]*?)<\/svg>/i) || ['', ''])[1]);
  }
  return `<g transform="translate(${x} ${y}) scale(${size / 24})" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${iconCache.get(name)}</g>`;
}

function esc(v) {
  return String(v ?? '').replace(/[<>&'"]/g, c => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;'
  }[c]));
}

function glyphWidth(c, size) {
  return /[\u0000-\u007f]/.test(c) ? size * 0.62 : size;
}

function measureMetricText(str, size) {
  return Array.from(String(str || '')).reduce((sum, c) => {
    if (/[0-9.]/.test(c)) return sum + size * 0.56;
    if (/[\u0000-\u007f]/.test(c)) return sum + size * 0.6;
    return sum + size;
  }, 0);
}

function wrap(value, maxWidth, size, maxLines) {
  const cleaned = String(value || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '-') return [];
  const chars = Array.from(cleaned);
  const lines = [];
  let line = '';
  let width = 0;
  let i = 0;
  for (; i < chars.length; i++) {
    const w = glyphWidth(chars[i], size);
    if (line && width + w > maxWidth) {
      lines.push(line);
      line = '';
      width = 0;
      if (lines.length === maxLines) break;
    }
    line += chars[i];
    width += w;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (i < chars.length && lines.length) {
    let last = lines[lines.length - 1];
    while (last && Array.from(last + '…').reduce((n, c) => n + glyphWidth(c, size), 0) > maxWidth) {
      last = Array.from(last).slice(0, -1).join('');
    }
    lines[lines.length - 1] = last.trimEnd() + '…';
  }
  return lines;
}

function uri(file) {
  if (!file || !fs.existsSync(file)) return '';
  const buf = fs.readFileSync(file);
  const mime = buf[0] === 0x89 && buf[1] === 0x50
    ? 'image/png'
    : buf.toString('ascii', 0, 4) === 'RIFF'
      ? 'image/webp'
      : 'image/jpeg';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function buildSvgCard(data) {
  const W = 800;
  const pad = 32;
  const cw = W - pad * 2; // 736
  const coverY = 32;
  const coverH = 414; // 736 x 414 is exact 16:9

  const cover = uri(data.coverPath);
  const face = uri(data.facePath);

  // Duration pill capsule (bottom-right of cover)
  const duration = wrap(data.duration || '00:00', 100, 13, 1)[0] || '00:00';
  const pillH = 28;
  const pillW = Math.max(64, Math.round(Array.from(duration).length * 8.5 + 26));
  const pillX = pad + cw - pillW - 14;
  const pillY = coverY + coverH - pillH - 14;

  // Middle Section 1: Author Info Bar
  const authorRowY = coverY + coverH + 24; // 470
  const avatarR = 16; // 32px diameter compact circular avatar
  const avatarCx = pad + avatarR; // 48
  const avatarCy = authorRowY + avatarR; // 486
  const owner = wrap(data.ownerName || '未知UP主', 360, 16, 1)[0] || '未知UP主';
  const metadata = wrap([data.pubDate, data.bvid].filter(Boolean).join('  ·  '), 320, 13.5, 1)[0] || '';

  // Middle Section 2: Main Title (max 2 lines, bold #26364a)
  const titleLines = wrap(data.title || '无标题', cw, 25, 2);
  if (!titleLines.length) titleLines.push('无标题');
  const titleY = authorRowY + avatarR * 2 + 38; // 540
  const titleLineH = 36;
  const titleSvg = titleLines
    .map((line, i) => `<text x="${pad}" y="${titleY + i * titleLineH}" font-size="25" font-weight="700" fill="#26364a">${esc(line)}</text>`)
    .join('');
  const titleEndBaseline = titleY + (titleLines.length - 1) * titleLineH;

  // Middle Section 3: Description / Original Title (1-2 lines, #7c899b)
  const descLines = wrap(data.desc, cw, 15, 2);
  const descY = titleEndBaseline + 30;
  const descLineH = 23;
  const descSvg = descLines
    .map((line, i) => `<text x="${pad}" y="${descY + i * descLineH}" font-size="15" fill="#7c899b">${esc(line)}</text>`)
    .join('');
  const contentEndBaseline = descLines.length
    ? descY + (descLines.length - 1) * descLineH
    : titleEndBaseline;

  // Bottom Section: Minimalist Single-Line Metadata Bar
  const dividerY = contentEndBaseline + 24;
  const footerMarginTop = 18;
  const badgeW = 114;
  const badgeH = 26;
  const badgeX = W - pad - badgeW;
  const badgeY = dividerY + footerMarginTop;
  const footerCenterY = badgeY + badgeH / 2;
  const totalH = badgeY + badgeH + pad;

  const rawMetrics = [
    ['play', data.views ?? '-'],
    ['message-square', data.danmaku ?? '-'],
    ['thumbs-up', data.likes ?? '-'],
    ['coins', data.coins ?? '-'],
    ['star', data.favorites ?? '-']
  ];
  const activeMetrics = rawMetrics.filter(([, v]) => v !== '-' && v !== '' && v !== null && v !== undefined);
  const metricsToRender = activeMetrics.length ? activeMetrics : rawMetrics.slice(0, 4);

  let cursorX = pad;
  const iconSize = 15.5;
  const metricGap = 26;
  const metricsSvg = metricsToRender.map(([iconName, rawVal]) => {
    const val = wrap(String(rawVal), 96, 14, 1)[0] || '-';
    const ix = cursorX;
    const iy = footerCenterY - iconSize / 2;
    const tx = ix + iconSize + 6.5;
    const ty = footerCenterY + 5;
    cursorX = tx + Math.ceil(measureMetricText(val, 14)) + metricGap;
    return `${icon(iconName, ix, iy, iconSize, '#8694a6', 2)}<text x="${tx}" y="${ty}" font-size="14" font-weight="700" fill="#7c899b">${esc(val)}</text>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${totalH}" viewBox="0 0 ${W} ${totalH}" font-family="${FONT}">
  <defs>
    <clipPath id="cover"><rect x="${pad}" y="${coverY}" width="${cw}" height="${coverH}" rx="16"/></clipPath>
    <clipPath id="avatar"><circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR}"/></clipPath>
  </defs>
  <rect width="100%" height="100%" fill="#ffffff"/>

  <!-- Top 16:9 Cover -->
  <rect x="${pad}" y="${coverY}" width="${cw}" height="${coverH}" rx="16" fill="#eaf0f5"/>
  ${cover ? `<image href="${cover}" x="${pad}" y="${coverY}" width="${cw}" height="${coverH}" preserveAspectRatio="xMidYMid slice" clip-path="url(#cover)"/>` : ''}
  <rect x="${pad}" y="${coverY}" width="${cw}" height="${coverH}" rx="16" fill="none" stroke="#e2e8f0" stroke-width="1"/>

  <!-- Duration Pill Capsule -->
  <rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="${pillH / 2}" fill="#0f172a" fill-opacity="0.78" stroke="#ffffff" stroke-opacity="0.16" stroke-width="1"/>
  <text x="${pillX + pillW / 2}" y="${pillY + 18.5}" text-anchor="middle" font-size="13" font-weight="700" fill="#ffffff" letter-spacing="0.4">${esc(duration)}</text>

  <!-- Author Info Bar -->
  <circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR}" fill="#f4f7fb"/>
  ${face ? `<image href="${face}" x="${pad}" y="${authorRowY}" width="${avatarR * 2}" height="${avatarR * 2}" preserveAspectRatio="xMidYMid slice" clip-path="url(#avatar)"/>` : icon('user', pad + 7, authorRowY + 7, 18, '#8694a6')}
  <circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarR - 0.5}" fill="none" stroke="#e2e8f0" stroke-width="1"/>
  <text x="${pad + avatarR * 2 + 10}" y="${avatarCy + 5.5}" font-size="15.5" font-weight="700" fill="#26364a">${esc(owner)}</text>
  <text x="${W - pad}" y="${avatarCy + 5}" text-anchor="end" font-size="13.5" fill="#8694a6">${esc(metadata)}</text>

  <!-- Main Title & Description -->
  ${titleSvg}
  ${descSvg}

  <!-- Bottom Single-Line Metadata Bar -->
  <line x1="${pad}" y1="${dividerY}" x2="${W - pad}" y2="${dividerY}" stroke="#eaf0f5" stroke-width="1.5"/>
  ${metricsSvg}
  <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="13" fill="#f4f7fb" stroke="#eaf0f5" stroke-width="1"/>
  ${icon('bili-tv', badgeX + 12, footerCenterY - 7.5, 14.5, '#8694a6', 2)}
  <text x="${badgeX + 32}" y="${footerCenterY + 4.5}" font-size="12.5" font-weight="700" fill="#8694a6" letter-spacing="0.2">bilibili.com</text>
</svg>`;
}

module.exports = { buildSvgCard, wrap };
