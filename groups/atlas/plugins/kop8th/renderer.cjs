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
const CHUNI_QUALIFYING_END_MS = Date.parse("2026-12-21T00:00:00+09:00");
const CHUNI_REGISTRATION_END_MS = Date.parse("2026-12-22T00:00:00+09:00");
const GOLD = "#c7b369";
const CYAN = "#44cbfa";
const INK = "#14110d";
const CREAM = "#fffefa";
const COL = { nameMaxWidth: 450 };

const GAME_THEMES = {
  maimai: {
    title: "maimai DX",
    accent: CYAN,
    border: "#30a4d2",
    tileKey: "mosaic",
    tileW: 280,
    tileH: 251,
    footerTip: "/kop [-j|-i 人数] · /kop 竞猜",
    retryTip: "请稍后重新发送 /kop 刷新",
    logo: {
      jp: { key: "japan", x: 69, dy: 9, w: 151, h: 88 },
      intl: { key: "intl", x: 58, dy: 19, w: 172, h: 78 },
    },
  },
  ongeki: {
    title: "ONGEKI",
    accent: "#ff468a",
    border: "#d93b75",
    tileKey: "ongeki-bg",
    tileW: 241,
    tileH: 260,
    footerTip: "/kop ogk [人数] · /kop 竞猜 音击",
    retryTip: "请稍后重新发送 /kop ogk 刷新",
    logo: {
      jp: { key: "ongeki", x: 58, dy: 13, w: 162, h: 85 },
    },
  },
  chunithm: {
    title: "CHUNITHM",
    accent: "#fcea23",
    border: "#ccb91b",
    tileKey: "chuni-bg",
    tileW: 171,
    tileH: 230,
    footerTip: "/kop chuni [日服|国际服] · /kop 竞猜 中二",
    retryTip: "请稍后重新发送 /kop chuni 刷新",
    logo: {
      jp: { key: "chuni-jp", x: 56, dy: 18, w: 176, h: 76 },
      intl: { key: "chuni-intl", x: 56, dy: 18, w: 176, h: 76 },
    },
  },
};

// Artwork from SEGA's public KOP 8th pages, resized locally so generating a card
// never depends on remote fetches. Optional extra assets fall back gracefully if absent.
const ART_FILES = [
  "event.png",
  "japan.png",
  "intl.png",
  "sky.jpg",
  "mosaic.jpg",
  "ongeki.png",
  "ongeki-bg.jpg",
  "chuni-jp.png",
  "chuni-intl.png",
  "chuni-bg.jpg",
];
const art = {};
for (const file of ART_FILES) {
  const fullPath = path.join(__dirname, file);
  if (!fs.existsSync(fullPath)) continue;
  const dot = file.lastIndexOf(".");
  const name = file.slice(0, dot);
  const extension = file.slice(dot + 1);
  const type = extension === "jpg" ? "jpeg" : "png";
  const encoded = fs.readFileSync(fullPath).toString("base64");
  art[name] = `data:image/${type};base64,${encoded}`;
}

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
 * Format "2026/12/12 07:00:00" or "2026-12-21 04:00:00" -> "更新 12/12 07:00 JST".
 */
function formatSectionUpdateTime(updatedAt) {
  const raw = String(updatedAt ?? "").trim();
  if (!raw) return "";
  const m = raw.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m) {
    const mm = m[2].padStart(2, "0");
    const dd = m[3].padStart(2, "0");
    const hh = m[4].padStart(2, "0");
    const min = m[5].padStart(2, "0");
    return `更新 ${mm}/${dd} ${hh}:${min} JST`;
  }
  const d = raw.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (d) {
    return `更新 ${d[2].padStart(2, "0")}/${d[3].padStart(2, "0")} JST`;
  }
  return `更新 ${raw.slice(0, 15)} JST`;
}

/**
 * Extract latest YYYY/MM/DD date across sections for the minimal page header.
 */
function formatHeaderDate(sections) {
  const list = Array.isArray(sections) ? sections : [sections];
  const dates = [];
  for (const sec of list) {
    if (!sec || !sec.updatedAt) continue;
    const m = String(sec.updatedAt).match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
    if (m) {
      const y = m[1];
      const mm = m[2].padStart(2, "0");
      const dd = m[3].padStart(2, "0");
      dates.push(`${y}/${mm}/${dd}`);
    }
  }
  if (dates.length === 0) {
    return list.some((sec) => sec && !sec.error && Array.isArray(sec.rows) && sec.rows.length > 0)
      ? "最终结果"
      : "";
  }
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
  if (!art[name]) return "";
  return `<image ${stretch ? 'preserveAspectRatio="none"' : ""} x="${x}" y="${y}" width="${w}" height="${h}" xlink:href="${art[name]}"/>`;
}

function header(date, theme) {
  const gameTitle = theme.title;
  const dateFamily = /[^\x20-\x7e]/.test(date) ? FONT_UI : FONT_JP;
  return `<path d="M0 0H960V137Q960 164 933 164H27Q0 164 0 137Z" fill="url(#tiles)" stroke="${GOLD}" stroke-width="5"/>
    <rect x="32" y="30" width="896" height="111" rx="56" fill="#100f18" opacity=".32"/>
    <rect x="32" y="22" width="896" height="111" rx="56" fill="#222122" stroke="${GOLD}" stroke-width="4"/>
    <rect x="34" y="24" width="892" height="107" rx="54" fill="url(#dots)"/>
    <rect x="32" y="22" width="330" height="111" rx="56" fill="#050505" stroke="${GOLD}" stroke-width="4"/>
    ${image("event", 58, 39, 278, 77)}
    ${star(397, 78, 12)}
    ${text(433, 67, gameTitle, 26, GOLD, "start", FONT_JP)}
    ${text(430, 111, "预选排行榜", 39)}
    ${star(652, 78, 12)}
    ${text(783, 89, date, 29, CREAM, "middle", dateFamily)}
    ${star(480, 164, 22)} `;
}

function line(y, section, accent) {
  const title = `予選通過ライン · TOP ${section.passingRank}（${section.cutoffEntry.scoreText}）`;
  return `<path d="M54 ${y + 31}h153M753 ${y + 31}h153" stroke="${accent}" stroke-width="2"/>
    ${text(480, y + 40, title, 25, accent, "middle", FONT_JP)}`;
}

function formatSubLine(section, row) {
  const subLabel = section.subLabel !== undefined
    ? section.subLabel
    : (section.game === "ongeki" ? "P-SCORE" : section.game === "chunithm" ? null : "DX");
  const subVal = row.subScore ?? row.dxScore;
  if (subLabel === "P-SCORE") {
    return `P  ${subVal ?? "–"}`;
  }
  if (subLabel) {
    return `${subLabel}  ${subVal ?? "–"}`;
  }
  if (row.recordDate) {
    return row.recordDate;
  }
  return "";
}

function renderSection(section, top, theme) {
  const isIntl = section.region === "intl";
  const rows = section.rows;
  const parts = [];
  const logoSpec = theme.logo[isIntl ? "intl" : "jp"];
  const logoSvg = logoSpec && art[logoSpec.key]
    ? image(logoSpec.key, logoSpec.x, top + logoSpec.dy, logoSpec.w, logoSpec.h)
    : `<rect x="58" y="${top + 24}" width="172" height="60" rx="12" fill="#1e1c18" stroke="${theme.accent}" stroke-width="2"/>` +
      text(144, top + 64, theme.title, 24, theme.accent, "middle", FONT_JP);

  const regionText = section.label || (isIntl ? "国际服" : "日服");
  parts.push(logoSvg, text(251, top + 70, regionText, 35));
  const tag = isIntl ? 376 : 339;
  const updateStr = section.error
    ? (section.errorCode === "UNPUBLISHED" ? "官网未公开" : "拉取失败")
    : (formatSectionUpdateTime(section.updatedAt) || (section.rows.length ? "最终结果" : ""));

  parts.push(`<path d="M${tag} ${top + 35}h134l-9 44h-134Z" fill="${GOLD}"/>`,
    text(tag + 62, top + 66, `TOP ${section.limit}`, 24, INK, "middle", FONT_JP),
    text(903, top + 67, updateStr, 24,
      section.error ? "#ffa790" : "#e0dbcd", "end", FONT_UI, 500));
  let y = top + HEIGHT.section;
  if (section.error) {
    const error = preparePlayerName(String(section.error), 797, 25);
    const subTip = section.errorCode === "UNPUBLISHED"
      ? "待 SEGA 官网公开该分区排名页后将自动显示"
      : theme.retryTip;
    parts.push(`<rect x="54" y="${y}" width="852" height="104" fill="#2d211e" stroke="#ff9974" stroke-width="2"/>`,
      text(80, y + 42, error.text, error.fontSize, "#ffb79d"),
      text(80, y + 80, subTip, 23, "#ede7d7", "start", FONT_UI, 400));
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
        const subText = formatSubLine(section, row);
        const mainScoreY = subText ? y + 43 : y + 57;
        parts.push(`<rect x="54" y="${y}" width="852" height="${HEIGHT.row}" fill="${i % 2 ? "#2b2822" : INK}"/>`,
          text(106, y + 56, row.rank, 33, "#c2bfb7", "middle", FONT_JP),
          `<clipPath id="${clip}"><rect x="165" y="${y}" width="454" height="${HEIGHT.row}"/></clipPath>`,
          text(165, y + (diff ? 33 : 45) + Math.round(fitted.fontSize * 0.32), fitted.text, fitted.fontSize,
            CREAM, "start", FONT_JP, 700, `clip-path="url(#${clip})"`),
          text(877, mainScoreY, row.scoreText, 36, CREAM, "end", FONT_JP));
        if (subText) {
          parts.push(text(877, y + 73, subText, 23, "#e5e3df", "end", FONT_JP, 500));
        }
        if (diff) parts.push(text(166, y + 74, diff, 22, "#ffb193", "start", FONT_JP));
        y += HEIGHT.row;
      }
      parts.push(`<rect x="54" y="${start}" width="852" height="${y - start}" stroke="${theme.border}" stroke-width="1.8" fill="none"/>`);
    };
    renderGroup(rows.slice(0, cutAfter));
    if (hasCutoff) {
      // A shortened list (e.g. -j 1) only gets a note. Do not draw a
      // qualification line under the first player when eight qualify.
      parts.push(index < 0 ? text(880, y + 40,
        `第 ${section.passingRank} 名入选线　${section.cutoffEntry.scoreText}`, 25, theme.accent, "end") : line(y, section, theme.accent));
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
  const game = data.game || data.jp?.game || data.intl?.game || "maimai";
  const theme = GAME_THEMES[game] || GAME_THEMES.maimai;
  const sections = [];
  if (data.jp) sections.push(data.jp);
  if (data.intl) sections.push(data.intl);

  const renderedSections = [];
  let currentY = HEIGHT.header;
  for (let i = 0; i < sections.length; i++) {
    if (i > 0) currentY += HEIGHT.gap;
    const sec = renderSection(sections[i], currentY, theme);
    renderedSections.push(sec.svg);
    currentY += sec.height;
  }

  const footer = currentY;
  const height = footer + HEIGHT.footer;
  const tileKey = art[theme.tileKey] ? theme.tileKey : "mosaic";
  const tileW = tileKey === theme.tileKey ? theme.tileW : 280;
  const tileH = tileKey === theme.tileKey ? theme.tileH : 251;

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CANVAS_WIDTH}" height="${height}" viewBox="0 0 ${CANVAS_WIDTH} ${height}">
    <defs>
      <pattern id="tiles" width="${tileW}" height="${tileH}" patternUnits="userSpaceOnUse">${image(tileKey, 0, 0, tileW, tileH)}</pattern>
      <pattern id="dots" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.4" fill="#575350" opacity=".52"/></pattern>
    </defs>
    <rect width="960" height="${height}" fill="#091126"/>
    ${image("sky", 0, 110, 960, height - 110, true)}
    ${header(formatHeaderDate(sections), theme)}
    ${renderedSections.join("\n    ")}
    <rect x="31" y="${footer + 21}" width="898" height="51" rx="26" fill="#222" stroke="${GOLD}" stroke-width="2"/>
    ${star(64, footer + 47, 13)}
    ${text(91, footer + 55, "数据源　SEGA 官方预选榜", 22, "#e1d7b8")}
    ${text(862, footer + 55, theme.footerTip, 22, CREAM, "end")}
    ${star(897, footer + 47, 12)}
  </svg>`;
}

function renderChuniRegionNoticeCard(region, top, nowMs) {
  const theme = GAME_THEMES.chunithm;
  const isIntl = region === "intl";
  const logoSpec = theme.logo[isIntl ? "intl" : "jp"];
  const logoSvg = logoSpec && art[logoSpec.key]
    ? image(logoSpec.key, logoSpec.x, top + logoSpec.dy, logoSpec.w, logoSpec.h)
    : `<rect x="58" y="${top + 24}" width="172" height="60" rx="12" fill="#1e1c18" stroke="${theme.accent}" stroke-width="2"/>` +
      text(144, top + 64, theme.title, 24, theme.accent, "middle", FONT_JP);
  const regionText = isIntl ? "国际服" : "日服";
  const tagX = isIntl ? 376 : 339;
  const tagText = isIntl ? "TOP 2 晋级" : "TOP 8 晋级";

  const rows = isIntl
    ? [
        { text: "晋级规则　上位前 2 名晋级决赛（榜单上限 50 名）", fill: CREAM, size: 23, weight: 700 },
        { text: "查分入口　经国际服官网（chunithm.sega.com）Aime 登录后查看", fill: "#e5e0d0", size: 22, weight: 500 },
        { text: "预选赛程　2026/12/4 07:00 ~ 12/20 23:59 JST（报名 12/19 截止）", fill: "#d2cbb8", size: 22, weight: 500 },
      ]
    : [
        { text: "晋级规则　上位前 8 名晋级全国决赛（榜单上限 150 名，LCQ 已取消）", fill: CREAM, size: 23, weight: 700 },
        { text: "查分入口　登录日服 CHUNITHM-NET（new.chunithm-net.com）", fill: "#e5e0d0", size: 22, weight: 500 },
        {
          text: nowMs < CHUNI_REGISTRATION_END_MS
            ? "决赛确认　日服全国决赛确认表单截止 2026/12/21 23:59 JST"
            : "官方状态　决赛报名已截止，待 SEGA 官网公布最终榜与决赛名单",
          fill: "#d2cbb8",
          size: 22,
          weight: 500,
        },
      ];

  const boxY = top + HEIGHT.section;
  const boxH = 148;
  const height = HEIGHT.section + boxH + HEIGHT.inset;

  const rowSvg = rows.map((row, idx) =>
    text(78, boxY + 42 + idx * 41, row.text, row.size, row.fill, "start", FONT_UI, row.weight),
  ).join("\n      ");

  return {
    height,
    svg: `<rect x="31" y="${top + 8}" width="898" height="${height}" rx="24" fill="#000" opacity=".38"/>
      <rect x="31" y="${top}" width="898" height="${height}" rx="24" fill="${INK}" stroke="${GOLD}" stroke-width="5"/>
      ${logoSvg}
      ${text(251, top + 70, regionText, 35)}
      <path d="M${tagX} ${top + 35}h154l-9 44h-154Z" fill="${GOLD}"/>
      ${text(tagX + 72, top + 66, tagText, 23, INK, "middle", FONT_UI)}
      ${text(903, top + 67, "官网暂未公开", 24, theme.accent, "end", FONT_UI, 600)}
      <rect x="54" y="${boxY}" width="852" height="${boxH}" rx="12" fill="#1c1915" stroke="${theme.border}" stroke-width="1.8"/>
      ${rowSvg}`,
  };
}

function buildChunithmNoticeSvg(options = {}) {
  const theme = GAME_THEMES.chunithm;
  const regions = Array.isArray(options.regions) && options.regions.length
    ? options.regions.filter((r) => r === "jp" || r === "intl")
    : ["jp", "intl"];
  const activeRegions = regions.length ? regions : ["jp", "intl"];
  const nowMs = Number.isFinite(options.now) ? options.now : Date.now();
  const qualifyingEnded = nowMs >= CHUNI_QUALIFYING_END_MS;

  const badgeText = qualifyingEnded ? "待公布最终榜" : "预选进行中";
  const statusHeadline = qualifyingEnded
    ? "线上预选已于 12/20 23:59 JST 结束 · 待官网公布最终榜"
    : "线上预选进行中（至 12/20 23:59 JST）· 官网暂未开放实时榜";
  const statusDetail = "官网目前仅公开舞萌与音击免登录榜，中二预选榜须登录 CHUNITHM-NET 查看";

  const blocks = [];
  let currentY = HEIGHT.header;

  // Top status banner
  const bannerH = 132;
  blocks.push(`<rect x="31" y="${currentY + 8}" width="898" height="${bannerH}" rx="22" fill="#000" opacity=".38"/>
    <rect x="31" y="${currentY}" width="898" height="${bannerH}" rx="22" fill="${INK}" stroke="${GOLD}" stroke-width="4"/>
    <rect x="56" y="${currentY + 24}" width="8" height="84" rx="4" fill="${theme.accent}"/>
    ${text(82, currentY + 58, statusHeadline, 26, theme.accent, "start", FONT_UI, 700)}
    ${text(82, currentY + 98, statusDetail, 21, "#e5e0d0", "start", FONT_UI, 500)}`);
  currentY += bannerH;

  // Region status cards
  for (const region of activeRegions) {
    currentY += HEIGHT.gap;
    const card = renderChuniRegionNoticeCard(region, currentY, nowMs);
    blocks.push(card.svg);
    currentY += card.height;
  }

  // Compact rules & auto-sync bar
  currentY += 24;
  const rulesH = 108;
  blocks.push(`<rect x="31" y="${currentY + 6}" width="898" height="${rulesH}" rx="20" fill="#000" opacity=".32"/>
    <rect x="31" y="${currentY}" width="898" height="${rulesH}" rx="20" fill="#191713" stroke="${GOLD}" stroke-width="3"/>
    ${text(60, currentY + 43, "计分规则　课题 Course ①+② MASTER 共 6 曲（满分 6,060,000），同分先达者优先", 21, "#e5e0d0", "start", FONT_UI, 600)}
    ${text(60, currentY + 82, "自动同步　官网公布最终榜或决赛名单后，/kop chuni 与 /kop 竞猜 中二 将自动拉取", 21, "#cfc8b6", "start", FONT_UI, 500)}`);
  currentY += rulesH;

  const footer = currentY;
  const height = footer + HEIGHT.footer;
  const tileKey = art[theme.tileKey] ? theme.tileKey : "mosaic";
  const tileW = tileKey === theme.tileKey ? theme.tileW : 280;
  const tileH = tileKey === theme.tileKey ? theme.tileH : 251;

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CANVAS_WIDTH}" height="${height}" viewBox="0 0 ${CANVAS_WIDTH} ${height}">
    <defs>
      <pattern id="tiles" width="${tileW}" height="${tileH}" patternUnits="userSpaceOnUse">${image(tileKey, 0, 0, tileW, tileH)}</pattern>
      <pattern id="dots" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.4" fill="#575350" opacity=".52"/></pattern>
    </defs>
    <rect width="960" height="${height}" fill="#091126"/>
    ${image("sky", 0, 110, 960, height - 110, true)}
    ${header(badgeText, theme)}
    ${blocks.join("\n    ")}
    <rect x="31" y="${footer + 21}" width="898" height="51" rx="26" fill="#222" stroke="${GOLD}" stroke-width="2"/>
    ${star(64, footer + 47, 13)}
    ${text(91, footer + 55, "数据源　SEGA 官方公告", 22, "#e1d7b8")}
    ${text(862, footer + 55, theme.footerTip, 22, CREAM, "end")}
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

async function renderSvgToPng(svg, options = {}) {
  const outDir = options.outDir || DEFAULT_OUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });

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

async function renderRankingPng(data, options = {}) {
  const svg = buildRankingSvg(data);
  return renderSvgToPng(svg, options);
}

async function renderChunithmNoticePng(noticeOptions = {}, options = {}) {
  const svg = buildChunithmNoticeSvg(noticeOptions);
  return renderSvgToPng(svg, options);
}

module.exports = {
  DEFAULT_OUT_DIR,
  MAX_KEPT_FILES,
  CANVAS_WIDTH,
  GAME_THEMES,
  escapeXml,
  preparePlayerName,
  formatSectionUpdateTime,
  buildRankingSvg,
  buildChunithmNoticeSvg,
  cleanupOldImages,
  renderRankingPng,
  renderChunithmNoticePng,
};
