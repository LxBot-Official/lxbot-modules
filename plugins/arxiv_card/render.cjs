'use strict';
const sharp = require('sharp');

const W = 1120, GUTTER = 64, COLUMN = W - 2 * GUTTER;
const RED = '#a31c2b', INK = '#192736', GRAY = '#536272';

function clean(value) {
  return (value || '').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
}
function escapeMarkup(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function dateLabel(paper) {
  const date = d => /^\d{4}\/\d{2}\/\d{2}$/.test(d) ? d.replaceAll('/', '-') : '';
  const first = date(paper.submitted), last = date(paper.revised);
  return [first && '首发  ' + first, last && last !== first && '修订  ' + last].filter(Boolean).join('   ·   ');
}

// Pango handles real font metrics, multilingual fallback, long tokens and word wrapping.
// Trim whole sentences where possible, then words, instead of shrinking the font.
async function block(value, font, color, width, height, spacing = 0, excerpt = false) {
  const text = clean(value);
  const chars = Array.from(text);
  let limit = Math.min(chars.length, excerpt ? 550 : 280);
  for (let n = 0; limit && n < 8; n++) {
    let s = chars.slice(0, limit).join('');
    if (limit < chars.length) {
      const sentence = excerpt && s.match(/^(.+[.!?。！？])(?:\s|$)/u)?.[1];
      if (sentence && sentence.length >= s.length * 0.55) s = sentence + ' …';
      else {
        const cut = s.lastIndexOf(' ');
        if (cut > s.length * 0.8) s = s.slice(0, cut);
        s = s.trimEnd() + '…';
      }
    }
    const input = sharp({ text: { text: `<span foreground="${color}">${escapeMarkup(s)}</span>`,
      font, rgba: true, width, spacing, wrap: 'word-char' } });
    const size = await input.metadata();
    if (size.height <= height && size.width <= width) {
      return { input: await input.png().toBuffer(), w: size.width, h: size.height };
    }
    limit = Math.floor(limit * Math.min(0.9, (height + spacing) / (size.height + spacing)));
  }
  throw new Error('Text does not fit');
}

async function render(paper) {
  const names = paper.authors.slice(0, 6);
  const credits = names.join('  ·  ') + (paper.total > names.length ? `  等 ${paper.total} 位作者` : '');
  const date = dateLabel(paper);
  const category = clean(paper.category);
  const [logo, id, title, authors, dates, subject, label, abstract] = await Promise.all([
    block('arXiv', 'DejaVu Serif Bold 54', RED, 260, 68),
    block(paper.id, 'DejaVu Sans Mono 34', GRAY, COLUMN - 260, 80),
    block(paper.title, 'DejaVu Serif Bold 55', INK, COLUMN, 375, 5),
    block(credits, 'DejaVu Sans 36', GRAY, COLUMN, 151, 6),
    date && block(date, 'DejaVu Sans 31', GRAY, COLUMN, 60),
    category && block(category, 'DejaVu Sans Bold 32', RED, COLUMN - 44, 98, 4),
    block('摘要   /   ABSTRACT', 'DejaVu Sans Bold 30', RED, COLUMN, 58),
    block(paper.abstract, 'DejaVu Sans 38', '#2f3e4b', COLUMN, 620, 10, true)
  ]);
  const layers = [];
  const place = (b, top, left = GUTTER) => layers.push({ input: b.input, left, top });
  const middle = 82;
  place(logo, middle - Math.round(logo.h / 2));
  place(id, middle - Math.round(id.h / 2), W - GUTTER - id.w);
  let y = 183;
  place(title, y);
  y += title.h + 37;
  place(authors, y);
  y += authors.h + 25;
  if (dates) { place(dates, y); y += dates.h + 25; }
  let pill = '';
  if (subject) {
    y += 6;
    pill = `<rect x="${GUTTER}" y="${y}" width="${subject.w + 44}" height="${subject.h + 29}" rx="13" fill="#fbebeb"/>`;
    place(subject, y + 14, GUTTER + 22);
    y += subject.h + 47;
  }
  const divider = y + 24;
  y = divider + 46;
  place(label, y);
  y += label.h + 30;
  place(abstract, y);
  const height = y + abstract.h + 63;
  // Geometry only; no external strings are used as SVG.
  const bg = `<svg width="${W}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <rect width="100%" height="12" fill="${RED}"/>
    <rect x="${GUTTER}" y="137" width="${COLUMN}" height="2" fill="#e2e5e8"/>
    ${pill}
    <rect y="${divider}" width="100%" height="${height - divider}" fill="#f5f7fa"/>
    <rect x="${GUTTER}" y="${divider}" width="88" height="6" fill="${RED}"/>
  </svg>`;
  return sharp(Buffer.from(bg)).composite(layers).png().toBuffer();
}

module.exports = { render };
