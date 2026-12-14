"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

let sharp;
try {
  sharp = require("sharp");
} catch {
  sharp = require("/opt/lxbot/npm/lib/node_modules/sharp");
}

const DEFAULT_OUT_DIR = "/workspace/kop8th";
const MAX_KEPT_FILES = 10;
const GENERATED_FILE_RE = /^kop8th-\d+-[a-f0-9]+\.png$/;

const FONT_UI = "Noto Sans CJK SC, Noto Sans CJK JP, DejaVu Sans, sans-serif";
const FONT_JP = "Noto Sans CJK JP, Noto Sans CJK SC, DejaVu Sans, sans-serif";

const CANVAS_WIDTH = 960;
const HEIGHT = { header: 202, section: 108, row: 88, line: 62, gap: 30, inset: 18, footer: 86 };
const GOLD = "#c7b369";
const CYAN = "#44cbfa";
const INK = "#14110d";
const CREAM = "#fffefa";
const COL = { nameMaxWidth: 450 };

// Artwork from SEGA's public KOP 8th ranking pages, resized locally so that
// generating a card never depends on another request or remote SVG resources.
const art = Object.fromEntries(["event.png", "japan.png", "intl.png", "sky.jpg", "mosaic.jpg"].map(file => {
  const [name, extension] = file.split(".");
  const type = extension === "jpg" ? "jpeg" : "png";
  const encoded = fs.readFileSync(path.join(__dirname, file)).toString("base64");
  return [name, `data:image/${type};base64,${encoded}`];
}));

function sanitizeXmlText(str) {
  return String(str ?? "")
    // Remove XML 1.0 illegal control characters
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function escapeXml(str) {
  return sanitizeXmlText(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function estimateVisualUnits(str) {
  let units = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x007f) {
      units += 0.58;
    } else if (cp >= 0xff61 && cp <= 0xff9f) {
      units += 0.62;
    } else {
      units += 1.02;
    }
  }
  return units;
}

/**
 * Clean outer fullwidth/ASCII padding spaces if player name has non-space chars,
 * and scale/truncate extremely long strings so they never overflow.
 */
function preparePlayerName(rawName, maxPx = COL.nameMaxWidth, baseFontSize = 33) {
  const sanitized = sanitizeXmlText(rawName);
  const trimmed = sanitized.replace(/^[\s\u3000]+|[\s\u3000]+$/g, "");
  let text = trimmed.length > 0 ? trimmed : sanitized || "-";

  const units = estimateVisualUnits(text);
  let fontSize = baseFontSize;
  const estPx = units * baseFontSize;

  if (estPx > maxPx) {
    const scaled = Math.floor((maxPx / units) * 0.95);
    if (scaled >= 22) {
      fontSize = scaled;
    } else {
      fontSize = 22;
      const maxUnits = (maxPx / fontSize) * 0.94 - 1.1;
      let acc = 0;
      let out = "";
      for (const ch of text) {
        const w = estimateVisualUnits(ch);
        if (acc + w > maxUnits) break;
        out += ch;
        acc += w;
      }
      text = `${out}…`;
    }
  }

  return { text, fontSize };
}

/**
 * Format "2026/12/12 07:00:00" -> "更新 12/12 07:00 JST".
 */
function formatSectionUpdateTime(updatedAt) {
  const raw = String(updatedAt ?? "").trim();
  if (!raw) return "";
  const m = raw.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m) {
    const mm = m[2].padStart(2, "0");
    const dd = m[3].padStart(2, "0");
    const hh = m[4].padStart(2, "0");
    const min = m[5].padStart(2, "0");
    return `更新 ${mm}/${dd} ${hh}:${min} JST`;
  }
  return `更新 ${raw.slice(0, 15)} JST`;
}

/**
 * Extract latest YYYY/MM/DD date across sections for the minimal page header.
 */
function formatHeaderDate(jp, intl) {
  const dates = [];
  for (const sec of [jp, intl]) {
    if (!sec || !sec.updatedAt) continue;
    const m = String(sec.updatedAt).match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
    if (m) {
      const y = m[1];
      const mm = m[2].padStart(2, "0");
      const dd = m[3].padStart(2, "0");
      dates.push(`${y}/${mm}/${dd}`);
    }
  }
  if (dates.length === 0) return "";
  dates.sort();
  return dates.at(-1);
}

function text(x, y, value, size, fill = CREAM, anchor = "start", family = FONT_UI, weight = 700, attrs = "") {
  // Keep Chinese labels in SC, including when they share a line with time,
  // scores or command examples. Player names stay in a single JP text run.
  let content = escapeXml(value);
  if (family === FONT_UI) {
    // librsvg otherwise drops leading/trailing spaces at span boundaries.
    content = content.replace(/[\x20-\x7e]+/g, run =>
      `<tspan xml:space="preserve" font-family="${FONT_JP}">${run}</tspan>`);
  }
  return `<text x="${x}" y="${y}" font-family="${family}" font-weight="${weight}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" ${attrs}>${content}</text>`;
}

function star(x, y, r, color = GOLD) {
  return `<path transform="translate(${x} ${y}) scale(${r / 16})" fill="${color}" d="M0 -16 Q3 -4 16 0 Q3 4 0 16 Q-3 4 -16 0 Q-3 -4 0 -16Z"/>`;
}

function image(name, x, y, w, h, stretch = false) {
  return `<image ${stretch ? 'preserveAspectRatio="none"' : ""} x="${x}" y="${y}" width="${w}" height="${h}" xlink:href="${art[name]}"/>`;
}

function header(date) {
  return `<path d="M0 0H960V137Q960 164 933 164H27Q0 164 0 137Z" fill="url(#tiles)" stroke="${GOLD}" stroke-width="5"/>
    <rect x="32" y="30" width="896" height="111" rx="56" fill="#100f18" opacity=".32"/>
    <rect x="32" y="22" width="896" height="111" rx="56" fill="#222122" stroke="${GOLD}" stroke-width="4"/>
    <rect x="34" y="24" width="892" height="107" rx="54" fill="url(#dots)"/>
    <rect x="32" y="22" width="330" height="111" rx="56" fill="#050505" stroke="${GOLD}" stroke-width="4"/>
    ${image("event", 58, 39, 278, 77)}
    ${star(397, 78, 12)}
    ${text(433, 67, "maimai DX", 26, GOLD, "start", FONT_JP)}
    ${text(430, 111, "预选排行榜", 39)}
    ${star(652, 78, 12)}
    ${text(783, 89, date, 29, CREAM, "middle", FONT_JP)}
    ${star(480, 164, 22)} `;
}

function line(y, section) {
  const title = `予選通過ライン · TOP ${section.passingRank}（${section.cutoffEntry.scoreText}）`;
  return `<path d="M54 ${y + 31}h153M753 ${y + 31}h153" stroke="${CYAN}" stroke-width="2"/>
    ${text(480, y + 40, title, 25, CYAN, "middle", FONT_JP)}`;
}

function renderSection(section, top) {
  const isIntl = section.region === "intl";
  const rows = section.rows;
  const parts = [];
  const logo = isIntl ? image("intl", 58, top + 19, 172, 78) : image("japan", 69, top + 9, 151, 88);
  parts.push(logo, text(251, top + 70, isIntl ? "国际服" : "日服", 35));
  const tag = isIntl ? 376 : 339;
  parts.push(`<path d="M${tag} ${top + 35}h134l-9 44h-134Z" fill="${GOLD}"/>`,
    text(tag + 62, top + 66, `TOP ${section.limit}`, 24, INK, "middle", FONT_JP),
    text(903, top + 67, section.error ? "拉取失败" : formatSectionUpdateTime(section.updatedAt), 24,
      section.error ? "#ffa790" : "#e0dbcd", "end", FONT_UI, 500));
  let y = top + HEIGHT.section;
  if (section.error) {
    const error = preparePlayerName(String(section.error), 797, 25);
    parts.push(`<rect x="54" y="${y}" width="852" height="104" fill="#2d211e" stroke="#ff9974" stroke-width="2"/>`,
      text(80, y + 42, error.text, error.fontSize, "#ffb79d"),
      text(80, y + 80, "请稍后重新发送 /kop 刷新", 23, "#ede7d7", "start", FONT_UI, 400));
    y += 104;
  } else {
    const index = rows.findIndex(r => r.rank === section.passingRank);
    const cutAfter = index < 0 ? rows.length : index + 1;
    const hasCutoff = Boolean(section.cutoffEntry && rows.length);
    const renderGroup = group => {
      if (!group.length) return;
      const start = y;
      for (const [i, row] of group.entries()) {
        const diff = !row.qualified && row.diffLabel;
        const clip = `name-${section.region}-${y}`;
        const fitted = preparePlayerName(row.userName);
        parts.push(`<rect x="54" y="${y}" width="852" height="${HEIGHT.row}" fill="${i % 2 ? "#2b2822" : INK}"/>`,
          text(106, y + 56, row.rank, 33, "#c2bfb7", "middle", FONT_JP),
          `<clipPath id="${clip}"><rect x="165" y="${y}" width="454" height="${HEIGHT.row}"/></clipPath>`,
          text(165, y + (diff ? 33 : 45) + Math.round(fitted.fontSize * 0.32), fitted.text, fitted.fontSize,
            CREAM, "start", FONT_JP, 700, `clip-path="url(#${clip})"`),
          text(877, y + 43, row.scoreText, 36, CREAM, "end", FONT_JP),
          text(877, y + 73, `DX  ${row.dxScore ?? "–"}`, 23, "#e5e3df", "end", FONT_JP, 500));
        if (diff) parts.push(text(166, y + 74, diff, 22, "#ffb193", "start", FONT_JP));
        y += HEIGHT.row;
      }
      parts.push(`<rect x="54" y="${start}" width="852" height="${y - start}" stroke="#30a4d2" stroke-width="1.8" fill="none"/>`);
    };
    renderGroup(rows.slice(0, cutAfter));
    if (hasCutoff) {
      // A shortened list (e.g. -j 1) only gets a note. Do not draw a
      // qualification line under the first player when eight qualify.
      parts.push(index < 0 ? text(880, y + 40,
        `第 ${section.passingRank} 名入选线　${section.cutoffEntry.scoreText}`, 25, CYAN, "end") : line(y, section));
      y += HEIGHT.line;
    }
    renderGroup(rows.slice(cutAfter));
  }
  const height = y - top + HEIGHT.inset;
  return {
    height,
    svg: `<rect x="31" y="${top + 8}" width="898" height="${height}" rx="24" fill="#000" opacity=".38"/>
      <rect x="31" y="${top}" width="898" height="${height}" rx="24" fill="${INK}" stroke="${GOLD}" stroke-width="5"/>
      ${parts.join("\n")}`,
  };
}

function buildRankingSvg(data) {
  const jp = renderSection(data.jp, HEIGHT.header);
  const intlY = HEIGHT.header + jp.height + HEIGHT.gap;
  const intl = renderSection(data.intl, intlY);
  const footer = intlY + intl.height;
  const height = footer + HEIGHT.footer;
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CANVAS_WIDTH}" height="${height}" viewBox="0 0 ${CANVAS_WIDTH} ${height}">
    <defs>
      <pattern id="tiles" width="280" height="251" patternUnits="userSpaceOnUse">${image("mosaic", 0, 0, 280, 251)}</pattern>
      <pattern id="dots" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.4" fill="#575350" opacity=".52"/></pattern>
    </defs>
    <rect width="960" height="${height}" fill="#091126"/>
    ${image("sky", 0, 110, 960, height - 110, true)}
    ${header(formatHeaderDate(data.jp, data.intl))}
    ${jp.svg}
    ${intl.svg}
    <rect x="31" y="${footer + 21}" width="898" height="51" rx="26" fill="#222" stroke="${GOLD}" stroke-width="2"/>
    ${star(64, footer + 47, 13)}
    ${text(91, footer + 55, "数据源　SEGA 官方预选榜", 22, "#e1d7b8")}
    ${text(862, footer + 55, "/kop -j 日服人数 -i 国际服人数　 · 　/kop 竞猜", 22, CREAM, "end")}
    ${star(897, footer + 47, 12)}
  </svg>`;
}

function cleanupOldImages(outDir, keepCount = MAX_KEPT_FILES) {
  try {
    const entries = fs.readdirSync(outDir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !GENERATED_FILE_RE.test(entry.name)) continue;
      const fullPath = path.join(outDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        files.push({ fullPath, name: entry.name, mtimeMs: stat.mtimeMs });
      } catch {
        // ignore race
      }
    }
    if (files.length <= keepCount) return 0;
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    let removed = 0;
    for (const item of files.slice(keepCount)) {
      try {
        fs.unlinkSync(item.fullPath);
        removed++;
      } catch {
        // ignore
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

async function renderRankingPng(data, options = {}) {
  const outDir = options.outDir || DEFAULT_OUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });

  const svg = buildRankingSvg(data);
  const outputPath =
    options.outputPath ||
    path.join(
      outDir,
      `kop8th-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`,
    );

  const info = await sharp(Buffer.from(svg, "utf8"))
    .png({ compressionLevel: 9 })
    .toFile(outputPath);

  if (!options.skipCleanup) {
    cleanupOldImages(outDir, options.keepCount ?? MAX_KEPT_FILES);
  }

  return {
    outputPath,
    width: info.width,
    height: info.height,
    size: info.size,
    svg,
  };
}

module.exports = {
  DEFAULT_OUT_DIR,
  MAX_KEPT_FILES,
  CANVAS_WIDTH,
  escapeXml,
  preparePlayerName,
  formatSectionUpdateTime,
  buildRankingSvg,
  cleanupOldImages,
  renderRankingPng,
};
