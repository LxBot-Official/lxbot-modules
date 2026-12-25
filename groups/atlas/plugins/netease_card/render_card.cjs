'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Resvg } = require('@resvg/resvg-js');

const FONT_FAMILY = 'Noto Sans CJK SC, Noto Sans CJK JP, Noto Sans CJK TC, Noto Sans CJK KR, DejaVu Sans, sans-serif';
const ICON_DIR = path.join(path.dirname(require.resolve('lucide-static/package.json')), 'icons');
const iconCache = new Map();

function esc(value) {
  return String(value ?? '').replace(/[<>&'"]/g, (ch) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;'
  }[ch]));
}

function sanitizePlainText(value) {
  return String(value ?? '').replace(/\$/g, '＄');
}

function lucideIcon(name, x, y, size = 16, color = '#64748b', strokeWidth = 2) {
  if (!iconCache.has(name)) {
    const raw = fs.readFileSync(path.join(ICON_DIR, `${name}.svg`), 'utf8');
    iconCache.set(name, (raw.match(/<svg[^>]*>([\s\S]*?)<\/svg>/i) || ['', ''])[1]);
  }
  const scale = size / 24;
  return `<g transform="translate(${x} ${y}) scale(${scale})" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${iconCache.get(name)}</g>`;
}

function neteaseLogoMark(cx, cy, r = 9) {
  const iconSize = r * 1.25;
  return [
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#e60026"/>`,
    lucideIcon('music-2', cx - iconSize / 2, cy - iconSize / 2, iconSize, '#ffffff', 2.4)
  ].join('');
}

function glyphWidth(ch, size) {
  if (ch === ' ') return size * 0.30;
  if (/^[ilI1|.,:;'!()[\]/\\-]$/.test(ch)) return size * 0.38;
  if (/^[WM@%&]$/.test(ch)) return size * 0.84;
  if (/^[A-Z]$/.test(ch)) return size * 0.68;
  if (/^[\u0000-\u007f]$/.test(ch)) return size * 0.58;
  return size * 1.02;
}

function measureText(str, size) {
  return Array.from(String(str ?? '')).reduce((sum, ch) => sum + glyphWidth(ch, size), 0);
}

function wrapText(value, maxWidth, size, maxLines) {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];

  const chars = Array.from(cleaned);
  const lines = [];
  let line = '';
  let width = 0;
  let i = 0;

  for (; i < chars.length; i += 1) {
    const ch = chars[i];
    const w = glyphWidth(ch, size);
    if (line && width + w > maxWidth) {
      lines.push(line.trimEnd());
      line = ch === ' ' ? '' : ch;
      width = ch === ' ' ? 0 : w;
      if (lines.length === maxLines) break;
      continue;
    }
    line += ch;
    width += w;
  }

  if (line && lines.length < maxLines) {
    lines.push(line.trimEnd());
  }

  if (i < chars.length && lines.length) {
    let last = lines[lines.length - 1];
    while (last && measureText(`${last}…`, size) > maxWidth) {
      last = Array.from(last).slice(0, -1).join('');
    }
    lines[lines.length - 1] = `${last.trimEnd()}…`;
  }

  return lines;
}

function renderPill({ x, y, height = 26, text, iconName, bg, border, fg, fontSize = 12.5 }) {
  const textW = measureText(text, fontSize);
  const iconW = iconName ? 13 : 0;
  const iconGap = iconName ? 5 : 0;
  const padX = 11;
  const width = Math.ceil(padX * 2 + iconW + iconGap + textW);
  const cy = y + height / 2;
  const iconSvg = iconName
    ? lucideIcon(iconName, x + padX, cy - iconW / 2, iconW, fg, 2.2)
    : '';
  const textX = x + padX + iconW + iconGap;

  return {
    width,
    svg: [
      `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${height / 2}" fill="${bg}" stroke="${border}" stroke-width="1"/>`,
      iconSvg,
      `<text x="${textX}" y="${cy + fontSize * 0.36}" font-size="${fontSize}" font-weight="700" fill="${fg}">${esc(text)}</text>`
    ].join('')
  };
}

function getKindMeta(kind) {
  if (kind === 'album') {
    return { label: '专辑', iconName: 'disc-3' };
  }
  if (kind === 'playlist') {
    return { label: '歌单', iconName: 'list-music' };
  }
  return { label: '单曲', iconName: 'music' };
}

function getStatusBadgeStyle(badge) {
  if (!badge || !badge.label) return null;
  if (badge.tone === 'vip') {
    return { bg: '#fffbeb', border: '#fde68a', fg: '#b45309' };
  }
  if (badge.tone === 'paid') {
    return { bg: '#fff7ed', border: '#fed7aa', fg: '#c2410c' };
  }
  return { bg: '#f1f5f9', border: '#cbd5e1', fg: '#475569' };
}

function buildCoverOverlayLabel(card) {
  if (card.kind === 'song') {
    return card.durationText || '';
  }
  if (card.trackCount > 0) {
    return `${card.trackCount} 首`;
  }
  return '';
}

function buildCoverPlaceholder(x, y, size) {
  const cx = x + size / 2;
  const cy = y + size / 2;
  return [
    `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="16" fill="url(#coverPlaceholderGrad)"/>`,
    `<circle cx="${cx}" cy="${cy}" r="${Math.round(size * 0.34)}" fill="#ffffff" fill-opacity="0.72" stroke="#fecdd3" stroke-width="1.5"/>`,
    `<circle cx="${cx}" cy="${cy}" r="${Math.round(size * 0.24)}" fill="none" stroke="#fda4af" stroke-opacity="0.65" stroke-width="1"/>`,
    lucideIcon('music-2', cx - 22, cy - 22, 44, '#e60026', 2)
  ].join('');
}

function buildTracksPanel(card, x, y, width) {
  const tracks = Array.isArray(card.tracksPreview) ? card.tracksPreview.slice(0, 3) : [];
  if (!tracks.length) return { height: 0, svg: '' };

  const padY = 10;
  const padX = 16;
  const rowH = 30;
  const panelH = padY * 2 + tracks.length * rowH;

  const rowsSvg = tracks.map((track, idx) => {
    const rowTop = y + padY + idx * rowH;
    const baseline = rowTop + 20;
    const numStr = String(track.index || idx + 1).padStart(2, '0');
    const durStr = track.durationText || '';
    const durW = durStr ? Math.ceil(measureText(durStr, 13)) + 14 : 0;
    const titleX = x + padX + 30;
    const availW = width - padX * 2 - 30 - durW;
    const fullLabel = track.artist ? `${track.name}  —  ${track.artist}` : track.name;
    const displayTitle = wrapText(fullLabel, Math.max(120, availW), 14, 1)[0] || track.name;

    const divider = idx > 0
      ? `<line x1="${x + padX}" y1="${rowTop}" x2="${x + width - padX}" y2="${rowTop}" stroke="#eef2f6" stroke-width="1"/>`
      : '';

    return [
      divider,
      `<text x="${x + padX}" y="${baseline}" font-size="13" font-weight="700" fill="#94a3b8">${esc(numStr)}</text>`,
      `<text x="${titleX}" y="${baseline}" font-size="14" font-weight="500" fill="#334155">${esc(displayTitle)}</text>`,
      durStr
        ? `<text x="${x + width - padX}" y="${baseline}" text-anchor="end" font-size="13" fill="#94a3b8">${esc(durStr)}</text>`
        : ''
    ].join('');
  }).join('');

  return {
    height: panelH,
    svg: [
      `<rect x="${x}" y="${y}" width="${width}" height="${panelH}" rx="12" fill="#f8fafc" stroke="#eef2f6" stroke-width="1"/>`,
      rowsSvg
    ].join('')
  };
}

function buildSvgCard(card, { coverDataUri = '' } = {}) {
  const W = 800;
  const pad = 30;
  const cw = W - pad * 2; // 740
  const coverX = pad;
  const coverY = pad;
  const coverSize = 204;
  const coverBottom = coverY + coverSize;

  const infoX = coverX + coverSize + 26; // 260
  const infoW = W - pad - infoX; // 510

  // Top badge row inside right column
  const kindMeta = getKindMeta(card.kind);
  const kindPill = renderPill({
    x: infoX,
    y: coverY + 2,
    height: 26,
    text: kindMeta.label,
    iconName: kindMeta.iconName,
    bg: '#fff1f2',
    border: '#fecdd3',
    fg: '#be123c',
    fontSize: 12.5
  });

  let badgeRowSvg = kindPill.svg;
  let badgeCursorX = infoX + kindPill.width + 8;

  const statusStyle = getStatusBadgeStyle(card.statusBadge);
  if (statusStyle) {
    const statusPill = renderPill({
      x: badgeCursorX,
      y: coverY + 2,
      height: 26,
      text: card.statusBadge.label,
      bg: statusStyle.bg,
      border: statusStyle.border,
      fg: statusStyle.fg,
      fontSize: 12
    });
    badgeRowSvg += statusPill.svg;
    badgeCursorX += statusPill.width + 8;
  }

  // Right-aligned top date / tag hint
  const topRightMeta = card.kind === 'album'
    ? (card.publishDate || card.publishYear || '')
    : card.kind === 'song'
      ? (card.publishYear || '')
      : '';
  if (topRightMeta) {
    badgeRowSvg += `<text x="${W - pad}" y="${coverY + 19.5}" text-anchor="end" font-size="13" font-weight="600" fill="#94a3b8">${esc(topRightMeta)}</text>`;
  }

  // Main Title (up to 2 lines)
  const titleFontSize = 25;
  const titleLineH = 34;
  const titleLines = wrapText(card.title || '未知曲目', infoW, titleFontSize, 2);
  if (!titleLines.length) titleLines.push('未知曲目');
  const titleStartY = coverY + 66;
  const titleSvg = titleLines
    .map((line, idx) => `<text x="${infoX}" y="${titleStartY + idx * titleLineH}" font-size="${titleFontSize}" font-weight="700" fill="#1e293b">${esc(line)}</text>`)
    .join('');

  let cursorY = titleStartY + (titleLines.length - 1) * titleLineH;

  // Subtitle / Translation / Alias (optional 1 line)
  let subtitleSvg = '';
  const subtitleLines = card.subtitle ? wrapText(card.subtitle, infoW, 14.5, 1) : [];
  if (subtitleLines.length) {
    cursorY += 25;
    subtitleSvg = `<text x="${infoX}" y="${cursorY}" font-size="14.5" fill="#64748b">${esc(subtitleLines[0])}</text>`;
  }

  // Metadata rows in right column
  const metaParts = [];
  const metaIconSize = 15.5;
  const metaTextX = infoX + metaIconSize + 9;
  const metaAvailW = infoW - metaIconSize - 9;

  if (card.kind === 'song') {
    cursorY += 32;
    const artistLine = wrapText(card.artistText || '未知歌手', metaAvailW, 16, 1)[0] || '未知歌手';
    metaParts.push(
      lucideIcon('user', infoX, cursorY - 13.5, metaIconSize, '#e60026', 2.1),
      `<text x="${metaTextX}" y="${cursorY}" font-size="16" font-weight="600" fill="#334155">${esc(artistLine)}</text>`
    );

    if (card.album) {
      cursorY += 28;
      const albumLine = wrapText(card.album, metaAvailW, 14.5, 1)[0];
      if (albumLine) {
        metaParts.push(
          lucideIcon('disc-3', infoX, cursorY - 12.5, metaIconSize, '#94a3b8', 2),
          `<text x="${metaTextX}" y="${cursorY}" font-size="14.5" fill="#64748b">${esc(albumLine)}</text>`
        );
      }
    }
  } else if (card.kind === 'album') {
    cursorY += 32;
    const artistLine = wrapText(card.artistText || '未知歌手', metaAvailW, 16, 1)[0] || '未知歌手';
    metaParts.push(
      lucideIcon('user', infoX, cursorY - 13.5, metaIconSize, '#e60026', 2.1),
      `<text x="${metaTextX}" y="${cursorY}" font-size="16" font-weight="600" fill="#334155">${esc(artistLine)}</text>`
    );

    const albumDetails = [card.company, card.subType].filter(Boolean).join('  ·  ');
    if (albumDetails) {
      cursorY += 28;
      const detailLine = wrapText(albumDetails, metaAvailW, 14.5, 1)[0];
      if (detailLine) {
        metaParts.push(
          lucideIcon('building-2', infoX, cursorY - 12.5, metaIconSize, '#94a3b8', 2),
          `<text x="${metaTextX}" y="${cursorY}" font-size="14.5" fill="#64748b">${esc(detailLine)}</text>`
        );
      }
    }
  } else if (card.kind === 'playlist') {
    if (card.creator) {
      cursorY += 32;
      const creatorLine = wrapText(card.creator, metaAvailW, 15.5, 1)[0];
      if (creatorLine) {
        metaParts.push(
          lucideIcon('user', infoX, cursorY - 13, metaIconSize, '#e60026', 2.1),
          `<text x="${metaTextX}" y="${cursorY}" font-size="15.5" font-weight="600" fill="#334155">${esc(creatorLine)}</text>`
        );
      }
    }

    const statItems = [];
    if (card.playCountText) statItems.push({ iconName: 'headphones', text: `${card.playCountText} 播放` });
    if (card.subscribedCountText) statItems.push({ iconName: 'heart', text: `${card.subscribedCountText} 收藏` });
    if (statItems.length) {
      cursorY += 28;
      let statX = infoX;
      for (const item of statItems) {
        metaParts.push(
          lucideIcon(item.iconName, statX, cursorY - 12.5, 14.5, '#94a3b8', 2),
          `<text x="${statX + 20}" y="${cursorY}" font-size="14" font-weight="600" fill="#64748b">${esc(item.text)}</text>`
        );
        statX += 20 + Math.ceil(measureText(item.text, 14)) + 20;
      }
    }

    if (Array.isArray(card.tags) && card.tags.length) {
      cursorY += 12;
      let tagX = infoX;
      for (const tag of card.tags.slice(0, 3)) {
        const pill = renderPill({
          x: tagX,
          y: cursorY,
          height: 22,
          text: `# ${tag}`,
          bg: '#f8fafc',
          border: '#e2e8f0',
          fg: '#64748b',
          fontSize: 11.5
        });
        if (tagX + pill.width <= W - pad) {
          metaParts.push(pill.svg);
          tagX += pill.width + 6;
        }
      }
      cursorY += 22;
    } else if (card.description) {
      cursorY += 26;
      const descLine = wrapText(card.description, infoW, 13.5, 1)[0];
      if (descLine) {
        metaParts.push(`<text x="${infoX}" y="${cursorY}" font-size="13.5" fill="#94a3b8">${esc(descLine)}</text>`);
      }
    }
  }

  const rightBottom = cursorY + 12;
  let contentBottom = Math.max(coverBottom, rightBottom);

  // Optional tracks preview panel for album/playlist
  let tracksPanelSvg = '';
  if (card.kind === 'album' || card.kind === 'playlist') {
    const panelY = contentBottom + 18;
    const panel = buildTracksPanel(card, pad, panelY, cw);
    if (panel.height > 0) {
      tracksPanelSvg = panel.svg;
      contentBottom = panelY + panel.height;
    }
  }

  // Cover corner overlay badge (duration for song, track count for album/playlist)
  const overlayLabel = buildCoverOverlayLabel(card);
  let coverOverlaySvg = '';
  if (overlayLabel) {
    const pillH = 26;
    const pillW = Math.max(58, Math.ceil(measureText(overlayLabel, 12.5) + 22));
    const pillX = coverX + coverSize - pillW - 10;
    const pillY = coverY + coverSize - pillH - 10;
    coverOverlaySvg = [
      `<rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="${pillH / 2}" fill="#0f172a" fill-opacity="0.76" stroke="#ffffff" stroke-opacity="0.18" stroke-width="1"/>`,
      `<text x="${pillX + pillW / 2}" y="${pillY + 17.2}" text-anchor="middle" font-size="12.5" font-weight="700" fill="#ffffff" letter-spacing="0.3">${esc(overlayLabel)}</text>`
    ].join('');
  }

  // Bottom Footer Bar
  const dividerY = contentBottom + 20;
  const brandW = 128;
  const brandH = 28;
  const brandX = W - pad - brandW;
  const brandY = dividerY + 16;
  const footerCenterY = brandY + brandH / 2;
  const totalH = brandY + brandH + 24;

  // Footer left items
  let footerCursorX = pad;
  const footerLeftParts = [];

  if (card.kind === 'song' && card.durationText) {
    footerLeftParts.push(
      lucideIcon('clock', footerCursorX, footerCenterY - 7.5, 15, '#94a3b8', 2),
      `<text x="${footerCursorX + 21}" y="${footerCenterY + 5}" font-size="13.5" font-weight="700" fill="#64748b">${esc(card.durationText)}</text>`
    );
    footerCursorX += 21 + Math.ceil(measureText(card.durationText, 13.5)) + 16;
    footerLeftParts.push(`<circle cx="${footerCursorX - 8}" cy="${footerCenterY}" r="2" fill="#cbd5e1"/>`);
  } else if ((card.kind === 'album' || card.kind === 'playlist') && card.trackCount > 0) {
    const countLabel = `共 ${card.trackCount} 首`;
    footerLeftParts.push(
      lucideIcon('list-music', footerCursorX, footerCenterY - 7.5, 15, '#94a3b8', 2),
      `<text x="${footerCursorX + 21}" y="${footerCenterY + 5}" font-size="13.5" font-weight="700" fill="#64748b">${esc(countLabel)}</text>`
    );
    footerCursorX += 21 + Math.ceil(measureText(countLabel, 13.5)) + 16;
    footerLeftParts.push(`<circle cx="${footerCursorX - 8}" cy="${footerCenterY}" r="2" fill="#cbd5e1"/>`);
  }

  const displayUrl = String(card.url || '').replace(/^https?:\/\//i, '');
  const maxUrlW = Math.max(120, brandX - footerCursorX - 18);
  const urlLine = wrapText(displayUrl, maxUrlW, 13, 1)[0];
  if (urlLine) {
    footerLeftParts.push(`<text x="${footerCursorX}" y="${footerCenterY + 4.5}" font-size="13" fill="#94a3b8">${esc(urlLine)}</text>`);
  }

  // Brand badge (NetEase Cloud Music)
  const brandSvg = [
    `<rect x="${brandX}" y="${brandY}" width="${brandW}" height="${brandH}" rx="${brandH / 2}" fill="#fff1f2" stroke="#fecdd3" stroke-width="1"/>`,
    neteaseLogoMark(brandX + 16, footerCenterY, 9),
    `<text x="${brandX + 32}" y="${footerCenterY + 4.5}" font-size="13" font-weight="700" fill="#be123c" letter-spacing="0.3">网易云音乐</text>`
  ].join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${totalH}" viewBox="0 0 ${W} ${totalH}" font-family="${FONT_FAMILY}">
  <defs>
    <clipPath id="coverClip"><rect x="${coverX}" y="${coverY}" width="${coverSize}" height="${coverSize}" rx="16"/></clipPath>
    <linearGradient id="coverPlaceholderGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#fff1f2"/>
      <stop offset="100%" stop-color="#ffe4e6"/>
    </linearGradient>
  </defs>

  <rect width="100%" height="100%" fill="#ffffff"/>
  <rect x="0" y="0" width="${W}" height="4" fill="#e60026"/>

  <!-- Cover Art -->
  <rect x="${coverX + 2}" y="${coverY + 5}" width="${coverSize - 4}" height="${coverSize}" rx="16" fill="#0f172a" fill-opacity="0.06"/>
  ${coverDataUri
    ? `<rect x="${coverX}" y="${coverY}" width="${coverSize}" height="${coverSize}" rx="16" fill="#f1f5f9"/>
       <image href="${coverDataUri}" x="${coverX}" y="${coverY}" width="${coverSize}" height="${coverSize}" preserveAspectRatio="xMidYMid slice" clip-path="url(#coverClip)"/>`
    : buildCoverPlaceholder(coverX, coverY, coverSize)}
  <rect x="${coverX}" y="${coverY}" width="${coverSize}" height="${coverSize}" rx="16" fill="none" stroke="#e2e8f0" stroke-width="1"/>
  ${coverOverlaySvg}

  <!-- Info Column -->
  ${badgeRowSvg}
  ${titleSvg}
  ${subtitleSvg}
  ${metaParts.join('')}

  <!-- Optional Tracks Preview -->
  ${tracksPanelSvg}

  <!-- Footer -->
  <line x1="${pad}" y1="${dividerY}" x2="${W - pad}" y2="${dividerY}" stroke="#eef2f6" stroke-width="1.5"/>
  ${footerLeftParts.join('')}
  ${brandSvg}
</svg>`;
}

function renderCard(card, { coverDataUri = '' } = {}) {
  const svg = buildSvgCard(card, { coverDataUri });
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'zoom', value: 2 }
  });
  const rendered = resvg.render();
  return {
    svg,
    png: rendered.asPng(),
    width: rendered.width,
    height: rendered.height
  };
}

function formatFallbackText(card) {
  const kindLabel = getKindMeta(card.kind).label;
  const lines = [];
  const badgeText = card.statusBadge?.label ? ` [${card.statusBadge.label}]` : '';
  lines.push(`网易云音乐 · ${kindLabel}${badgeText}`);
  lines.push(card.subtitle ? `${card.title}（${card.subtitle}）` : card.title);
  if (card.artistText) lines.push(`歌手：${card.artistText}`);
  if (card.album) lines.push(`专辑：${card.album}`);
  if (card.creator) lines.push(`创建者：${card.creator}`);
  if (card.durationText) lines.push(`时长：${card.durationText}`);
  if (card.trackCount > 0) lines.push(`曲目：共 ${card.trackCount} 首`);
  if (card.url) lines.push(card.url);
  return sanitizePlainText(lines.join('\n'));
}

module.exports = {
  FONT_FAMILY,
  esc,
  sanitizePlainText,
  wrapText,
  measureText,
  buildSvgCard,
  renderCard,
  formatFallbackText
};
