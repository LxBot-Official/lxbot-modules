'use strict';

const sharp = require('sharp');
const ink = '#142741', muted = '#54677e', teal = '#017560', gold = '#ffcf79';
const mono = 'DejaVu Sans Mono';

// Only fixed place names and internally formatted dates/numbers enter the SVG.
function text(x, y, str, size, fill, weight = 400, anchor = 'start', font = 'Noto Sans CJK SC') {
  return `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" font-weight="${weight}" text-anchor="${anchor}" font-family="${font}">${str}</text>`;
}

function burst(x, y, size, color) {
  let rays = '';
  for (let i = 0; i < 18; i++) {
    const end = i % 2 ? 34 : 48;
    rays += `<path transform="rotate(${20*i})" d="M0 14V${end-7}M0 ${end}v1"/>`;
  }
  return `<g transform="translate(${x} ${y}) scale(${size})" fill="none" stroke="${color}" stroke-linecap="round" stroke-width="2.7">${rays}</g>`;
}

function mark(x, y, reached) {
  if (!reached) return `<circle cx="${x}" cy="${y}" r="10" stroke="#8999ae" stroke-width="3.5" fill="none"/>`;
  return `<g transform="translate(${x} ${y})"><circle r="14" fill="${teal}"/><path d="M-7 0l5 5 9-10" stroke="#fff" stroke-width="3.5" fill="none" stroke-linejoin="round" stroke-linecap="round"/></g>`;
}

function cardSvg({ year, rows, done, next, stamp, left }) {
  const count = Math.ceil(rows.length / 2), step = 62, bottom = 450 + count * step;
  const height = bottom + 95;
  const hero = next ?? rows.at(-1);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}">
      <defs><linearGradient id="night" x2="1" y2="0.35"><stop stop-color="#111c38"/><stop offset="1" stop-color="#1d3a5c"/></linearGradient></defs>
      <rect width="1200" height="${height}" fill="#fafbfe"/>
      <rect width="1200" height="306" fill="url(#night)"/>`,
    text(46, 88, '全球跨年接力', 62, '#fff', 700),
    burst(514, 66, 1.04, gold), burst(584, 92, 0.51, '#6de7d1'),
    text(1152, 78, `北京时间  ${stamp}`, 32, '#e2edfa', 500, 'end'),
    '<path d="M48 132H1152" stroke="#48627d" stroke-width="2"/>',
    text(48, 187, `${next ? '下一站' : '最后一站'} · 北京时间 ${hero.when}`, 32, gold, 700),
    text(46, 260, hero.names, Math.min(52, Math.floor(636 / hero.names.length)), '#fff', 700),
    text(1152, 187, next ? '距当地零点' : '全部站点已跨年', 32, '#90ecda', 700, 'end'),
    text(1152, 260, left ?? '新年快乐！', left?.includes('天') ? 50 : 64, '#fff', 700, 'end'),
    mark(61, 356, true), text(93, 369, `已到 ${year}  ·  ${done} 站`, 36, teal, 700),
    ...rows.map((_, i) => `<rect x="${404 + 392*i/rows.length}" y="344" width="${392/rows.length-3}" height="24" rx="3" fill="${i < done ? teal : '#d6dfeb'}"/>`),
    mark(840, 356, false), text(870, 369, `仍在 ${year-1}  ·  ${rows.length-done} 站`, 36, muted, 700),
    '<path d="M600 410V' + bottom + '" stroke="#d9e1ed" stroke-width="2"/>',
  ];
  for (const x of [32, 618]) {
    parts.push(text(x+58, 430, 'UTC 偏移', 28, muted), text(x+227, 430, '代表地点', 28, muted));
  }
  rows.forEach((row, i) => {
    const x = i < count ? 32 : 618;
    const y = 450 + (i % count) * step;
    const current = i === done, reached = i < done;
    const color = reached ? teal : current ? '#904b07' : ink;
    const bg = current ? '#ffebc5' : reached ? '#ddf6ef' : i % count % 2 ? '#eff3f9' : 'none';
    parts.push(`<rect x="${x}" y="${y}" width="550" height="${step-3}" rx="10" fill="${bg}"/>`,
      mark(x+28, y+30, reached),
      text(x+56, y+42, row.label, 35, reached || current ? color : muted, 700, 'start', mono),
      text(x+226, y+42, row.names, Math.min(36, Math.floor(315 / row.names.length)), color, reached || current ? 700 : 500));
  });
  parts.push(`<path d="M48 ${bottom+14}H1152" stroke="#d9e1ed" stroke-width="2"/>`,
    text(600, bottom+65, '按各地元旦零点的 UTC 偏移分组，已计入夏令时。仅列常住地区的代表地点。', 28, muted, 400, 'middle'),
    '</svg>');
  return parts.join('');
}

async function render(view, path) {
  await sharp(Buffer.from(cardSvg(view))).png().toFile(path);
}
module.exports = { render };
