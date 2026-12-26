"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { NON_STEAM_GAME_LABEL, UNKNOWN_GAME_LABEL } = require("./steam_profile.cjs");
const { fontCss } = require("./card_fonts.cjs");

const {
  DEFAULT_AVATAR_DATA_URI,
  DEFAULT_GAME_CAPSULE_DATA_URI,
  NON_STEAM_CAPSULE_DATA_URI,
} = require("./image_cache.cjs");

const MAX_RENDER_FILES = 20;
const STATUS_CARD_WIDTH = 504;
const TOAST_WIDTH = 283;
const NOTIFY_CARD_WIDTH = TOAST_WIDTH * 2;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/opt/lxbot/artifacts/browser/chrome-linux64/chrome",
  "/usr/lib/chromium/chromium",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

let renderQueueTail = Promise.resolve();

function enqueueRender(task) {
  const next = renderQueueTail.then(task, task);
  renderQueueTail = next.catch(() => {});
  return next;
}

function resolveChromeExecutable() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  throw new Error("No Chromium executable found for steam_friends card rendering");
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBeijingTime(timestampMs, { includeDate = true } = {}) {
  const date = new Date(Number.isFinite(timestampMs) ? timestampMs : Date.now());
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const hm = `${map.hour || "00"}:${map.minute || "00"}`;
    if (!includeDate) return hm;
    return `${map.month || "01"}/${map.day || "01"} ${hm}`;
  } catch {
    const iso = date.toISOString();
    return includeDate ? `${iso.slice(5, 7)}/${iso.slice(8, 10)} ${iso.slice(11, 16)}` : iso.slice(11, 16);
  }
}

function splitNameParts(groupName, steamName) {
  const primary = String(groupName || "群友").trim() || "群友";
  const secondary = String(steamName || "").trim();
  if (!secondary || secondary.toLowerCase() === primary.toLowerCase()) {
    return { primary, secondary: "" };
  }
  return { primary, secondary };
}

// Shared by the list and activity views. All vector shapes are local and static.
const LOGO = `<svg class="logo" viewBox="0 0 48 48" aria-hidden="true">
  <circle cx="24" cy="24" r="23" fill="currentColor"/>
  <g fill="#163755">
    <path d="M0 21l13 5a6 6 0 0 1 4-1l5-7a9 9 0 1 1 9 9l-8 5a6.2 6.2 0 0 1-12 1L1 29z"/>
    <circle cx="31" cy="18" r="6.8" fill="currentColor"/><circle cx="31" cy="18" r="5.4"/>
    <path d="M14 27a4.6 4.6 0 1 1-1.7 6.4l3.1 1.3a3.45 3.45 0 0 0 2.7-6.35z" fill="currentColor"/>
  </g></svg>`;
const GLYPHS = {
  'in-game': '<path d="M7 5h10c3 0 4 4 5 11 .4 3-2 4-4 2l-3-3H9l-3 3c-2 2-4.4 1-4-2C3 9 4 5 7 5Z"/><path d="M6 10h4m-2-2v4m7-1h.1M18 9h.1"/>',
  online: '<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>',
  offline: '<circle cx="12" cy="12" r="5.5"/>',
  private: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v1"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3.5v.1"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
};
function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${GLYPHS[name]}</svg>`;
}

// Keep long lists in a single message. Tighten spacing before reducing text sizes.
const COMPACT_AFTER = 14;
const STATES = new Map([
  ['in-game', '游戏中'], ['online', '在线'], ['offline', '离线'],
  ['private', '资料未公开'], ['error', '查询失败'],
]);

function names(item) {
  const { primary, secondary } = splitNameParts(item.groupName, item.steamName);
  const alias = secondary ? `<bdi class="secondary clip">${escapeHtml(secondary)}</bdi>` : "";
  return `<div class="names"><bdi class="primary clip">${escapeHtml(primary)}</bdi>${alias}</div>`;
}

// Only the existing cache can supply images. Never look up a player or app in the browser.
function image(src) {
  return typeof src === 'string' && /^data:image\/(?:jpeg|png|gif|webp|svg\+xml|avif);base64,[a-z0-9+/]+={0,2}$/i.test(src)
    ? `<img src="${escapeHtml(src)}" alt="">` : '';
}
function avatar(item) {
  const photo = item.avatarDataUri === DEFAULT_AVATAR_DATA_URI ? '' : image(item.avatarDataUri);
  return `<div class="avatar">${icon('person')}${photo}</div>`;
}
function cover(item) {
  const src = item.gameImageDataUri;
  if (!src || src === DEFAULT_GAME_CAPSULE_DATA_URI || src === NON_STEAM_CAPSULE_DATA_URI) return '';
  const art = image(src);
  return art ? `<div class="cover">${art}</div>` : '';
}
function game(item) {
  const title = item.gameName || (item.isNonSteam ? NON_STEAM_GAME_LABEL : UNKNOWN_GAME_LABEL);
  const tag = item.isNonSteam && title !== NON_STEAM_GAME_LABEL ? '<span class="external">非 Steam</span>' : '';
  const detail = item.richText ? `<div class="presence-detail"><bdi>${escapeHtml(item.richText)}</bdi></div>` : '';
  return `<div class="game">${tag}<bdi>${escapeHtml(title)}</bdi></div>${detail}`;
}

const CSS = `
  * { box-sizing:border-box; margin:0; padding:0 }
  body {
    background:#101a27; color:#f0f6fc;
    font-size:16px; line-height:1.35;
    -webkit-font-smoothing:antialiased; font-variant-numeric:tabular-nums;
  }
  #steam-card {
    --lime:#b4eb75; --blue:#73ceff; --muted:#adbed1; --accent:var(--muted);
    --edge:18px; --gap:13px; --avatar-size:59px;
    background:linear-gradient(140deg,#1a334c,#142538 60%,#101b2a);
    overflow:hidden;
  }
  .in-game { --accent:var(--lime) }
  .online { --accent:var(--blue) }
  .private { --accent:#c4c9e1 }
  .error { --accent:#f5c17d }
  .icon { width:20px; height:20px; flex:none; display:block }
  .clip { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0 }
  header {
    position:relative; overflow:hidden;
    background:linear-gradient(115deg,#163755 0%,#1b537d 58%,#11628c 100%);
    padding:16px 18px; border-bottom:1px solid #7edbff40;
  }
  header::before {
    content:''; position:absolute; inset:0;
    background:linear-gradient(130deg,transparent 45%,#76d6ff13 45%,transparent 58%,#76d6ff21 58%,transparent 66%,#003a652b 66%,transparent 83%),
      radial-gradient(ellipse at 85% -60%,#54c6fa99,transparent 58%);
  }
  .mast,.brand,.stats,.metric,.row,.state,.empty,.names,footer {display:flex; align-items:center}
  .mast { position:relative; gap:10px }
  .logo { width:37px; height:37px; color:#f7fbff; flex:none }
  .brand { font-size:24.27px; font-weight:700; line-height:1.2; letter-spacing:1.3px; gap:8px }
  h1 { font-size:21px; line-height:1.1; letter-spacing:1px; padding-left:13px; border-left:1px solid #c5e9ff68; margin-right:auto }
  time { color:#e0f3ff; font-size:16px; white-space:nowrap; font-weight:500 }
  .filter { position:relative; margin-top:10px; color:#d6f1ff; font-size:17px }
  .stats { flex-wrap:wrap; gap:6px; justify-content:space-between; padding:12px 18px; background:#0c1a29a1; border-bottom:1px solid #a4d9ff1a }
  .metric,.state { gap:4px; color:var(--accent); white-space:nowrap; font-weight:500 }
  .metric b { font-size:19px; line-height:25px }
  .metric .icon { width:18px; height:18px }
  .metric.in-game .icon { width:22px; height:22px }
  .row { position:relative; min-width:0; gap:var(--gap); padding:11px var(--edge) }
  .row + .row { border-top:1px solid #97caff21 }
  .row.in-game { background:linear-gradient(108deg,#33555077,#233f5266 52%,#183149); padding-block:14px }
  .row.online { background:linear-gradient(100deg,#21466599,#18334c77) }
  .row > .avatar { width:46px; aspect-ratio:1; flex:none; position:relative; border-radius:4px; color:var(--accent);
    display:grid; place-items:center; background:linear-gradient(145deg,#38536e,#182d41); box-shadow:0 2px 5px #040e1845 }
  .row.in-game > .avatar { width:var(--avatar-size) }
  .avatar .icon { width:60%; height:60%; opacity:.85 }
  .avatar::after { content:''; position:absolute; inset:0; border-radius:inherit; box-shadow:inset 0 0 0 2px currentColor }
  .avatar img,.cover img { position:absolute; inset:0; border-radius:inherit; width:100%; height:100%; display:block; object-fit:cover }
  .avatar:has(img) .icon { display:none }
  .offline .avatar img { filter:saturate(.6) brightness(.88) }
  .info { flex:1; min-width:0 }
  .names { gap:8px; min-width:0; align-items:baseline }
  .primary { flex:0 0 auto; max-width:100%; font-size:19px; line-height:1.4; font-weight:700 }
  .secondary { font-size:15px; color:#b0c6db; flex:0 1 auto }
  .primary:has(+ .secondary) { max-width:68% }
  .offline .primary,.private .primary,.error .primary { color:#c9d8e8 }
  .state { flex:none; font-size:17px; gap:6px }
  .game {
    display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical;
    overflow:hidden; overflow-wrap:anywhere; color:var(--lime); margin-top:3px; font-size:20px; line-height:1.32; font-weight:700;
  }
  .presence-detail { color:#c2d6e4; font-size:16px; margin-top:2px; overflow-wrap:anywhere;
    display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden }
  .external { font-size:14px; border:1px solid #a8de7166; color:#cced9f; padding:1px 5px; margin-right:6px; vertical-align:2px; border-radius:3px; white-space:nowrap }
  .cover { flex:none; width:168px; aspect-ratio:8/3; border-radius:3px; position:relative; background:#132332; box-shadow:0 3px 9px #03091370 }
  .cover::after { content:''; position:absolute; inset:0; border-radius:inherit; border:1px solid #f4faff24 }
  footer { justify-content:space-between; font-size:15px; color:#99b6cf; padding:10px 18px; background:#0c1928a8; border-top:1px solid #98cbf02b }
  .empty { min-height:156px; flex-direction:column; justify-content:center; gap:12px; color:#c6d6e3; font-size:19px }
  .empty .icon { width:40px; height:40px; color:#77bce6 }
  .compact .row { padding-block:7px }
  .friends.compact .row:not(.in-game) > .avatar { width:40px }
  #steam-card.compact { --avatar-size:50px }
  .compact .cover { width:144px }
  .compact .game { font-size:18px; margin-top:1px }
  .compact .primary { font-size:18px }
`;

function statusFrame({ count, unit, nowMs, filterLabel, body }) {
  const time = formatBeijingTime(nowMs);
  const empty = filterLabel ? '没有匹配的好友' : '暂无好友状态';
  // Only visible content needs fallbacks. Elide tags (including image data)
  // before checking the Unicode ranges. Every interpolated field is escaped.
  const fonts = fontCss((filterLabel || "") + body.replace(/<[^>]*>/g, ""));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <style>${CSS}
${fonts}
#steam-card { width:${STATUS_CARD_WIDTH}px }</style></head><body>
    <div id="steam-card" class="friends${count > COMPACT_AFTER ? ' compact' : ''}">
    <header><div class="mast"><div class="brand">${LOGO}STEAM</div><h1>好友列表</h1>
      <time class="time">${escapeHtml(time)}</time></div>
      ${filterLabel ? `<div class="filter clip">筛选 · <bdi>${escapeHtml(filterLabel)}</bdi></div>` : ''}
    </header>
    <main>${count ? body : `<div class="empty">${icon('person')}${empty}</div>`}</main>
    <footer><span>共 ${count} ${unit}</span><span>/steam 帮助</span></footer>
    </div></body></html>`;
}

function friend(item, state) {
  const playing = state === 'in-game';
  return `<div class="row ${state}">${avatar(item)}
    <div class="info">${names(item)}${playing ? game(item) : ''}</div>
    ${playing ? cover(item) : `<div class="state">${icon(state)}${STATES.get(state)}</div>`}</div>`;
}

function buildStatusCardHtml({ items = [], nowMs = Date.now(), filterLabel = '' } = {}) {
  const byState = new Map([...STATES.keys()].map(state => [state, []]));
  for (const item of items) {
    const group = byState.get(item?.status) || byState.get("error");
    group.push(item || {});
  }
  let stats = '', rows = '';
  for (const [state, group] of byState) {
    if (!group.length && (state === 'private' || state === 'error')) continue;
    const label = state === 'private' ? '未公开' : state === 'error' ? '失败' : STATES.get(state);
    stats += `<div class="metric ${state}">${icon(state)}${label}<b>${group.length}</b></div>`;
    rows += group.map(item => friend(item, state)).join('');
  }
  return statusFrame({
    count: items.length, unit: items.some(item => item?.accountLabel) ? "个账号" : "人", nowMs, filterLabel,
    body: `<div class="stats">${stats}</div>${rows}`,
  });
}

const VALUE_CARD_WIDTH = 600;
const VALUE_CSS = `
  #steam-card { width:${VALUE_CARD_WIDTH}px; --edge:22px }
  header { padding:15px var(--edge) }
  .player { padding:15px var(--edge); background:#16324b88; --accent:var(--blue) }
  .player.row > .avatar { width:54px }
  .player .info { overflow-wrap:anywhere; font-size:21px; font-weight:700 }
  .subname { color:var(--muted); font-size:15px; font-weight:400; margin-top:2px }
  .binding { flex:none; font-size:15px; color:#b9e6ff; border-radius:4px; background:#62b9ff16; border:1px solid #8cd6ff40; padding:4px 9px }
  .totals { display:grid; grid-template-columns:repeat(3,1fr); padding:16px 0; background:linear-gradient(110deg,#1c4564,#15344d 45%,#1e3c42) }
  .total { min-width:0; text-align:center; padding-inline:8px; color:#cce6f7; font-size:17px; font-weight:500 }
  .total + .total { border-left:1px solid #92cce84a; color:#d0eac0 }
  .amount { font-weight:700; color:#fff; margin-top:5px; line-height:1.45; letter-spacing:-.7px; overflow-wrap:anywhere }
  .total + .total .amount,.sale { color:var(--lime) }
  .total:last-child { color:#ffebc6 }
  .total:last-child .amount { color:#ffdc89 }
  .amount small { font-size:.72em }
  .figures { display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; align-items:baseline; font-size:17px; padding:12px var(--edge) 11px; background:#0e1d2e8c }
  .figures b { font-size:21px; color:var(--blue) }
  .parts { display:flex; width:100%; align-items:center; gap:20px; flex-wrap:wrap; color:#c6d6e6; font-size:16px }
  .parts span::before { content:''; display:inline-block; margin-right:7px; width:8px; height:8px; vertical-align:2px; background:var(--blue); border-radius:50% }
  .parts span:nth-child(2)::before { background:var(--lime) }
  .parts span:nth-child(3)::before { background:#8398af }
  .parts span:last-child { margin-left:auto }
  .parts span:last-child::before { background:#ffdc89 }
  .note { padding:8px var(--edge); background:#613f1d40; color:#f7ca8b; font-size:15px }
  section { background:#13263945 }
  h2 { display:flex; align-items:center; gap:9px; border-block:1px solid #a4d9ff26; padding:10px var(--edge); color:#eff8ff; font-size:20px; background:linear-gradient(105deg,#234969,#17334f) }
  h2::before { content:''; background:var(--blue); width:4px; height:20px; border-radius:2px }
  h2 small { margin-left:auto; font-size:15px; font-weight:400; color:#c2d9ec }
  .ranked { display:grid; align-items:center; grid-template-columns:21px 120px 1fr auto; gap:12px; padding:10px var(--edge) }
  .ranked + .ranked { border-top:1px solid #97caff21 }
  .ranked:first-of-type { background:#3b678324 }
  .rank { color:var(--muted); font-size:19px; text-align:center; font-weight:700 }
  .ranked:first-of-type .rank { color:#ffdc89 }
  .thumb { position:relative; display:grid; place-items:center; color:#7db5db; width:120px; height:45px; border-radius:4px; background:linear-gradient(125deg,#244760,#1e344a); box-shadow:0 2px 5px #05121f80 }
  .thumb .icon { width:26px; height:26px }
  .thumb img { position:absolute; width:100%; height:100%; inset:0; border-radius:inherit; object-fit:cover }
  .title { text-wrap:balance; font-size:18px; color:#f1f7ff; font-weight:700; overflow-wrap:anywhere; line-height:1.35 }
  .detail { margin-top:3px; display:flex; flex-wrap:wrap; align-items:center; gap:7px; font-size:15px; color:#b2c8df }
  .discount { font-size:14px; background:#446224; border-radius:3px; color:#ceff98; padding:0 5px; font-weight:700 }
  .reading { text-align:right; font-size:18px; font-weight:700; max-width:180px; overflow-wrap:anywhere }
  .sale,.price { font-size:16px; font-weight:500; margin-top:2px }
  .price { color:var(--muted) }
  .track { height:5px; border-radius:3px; background:#87bbdf2e; margin-top:9px }
  .track div { height:100%; border-radius:inherit; min-width:2px; background:linear-gradient(90deg,#349cd8,#77dcff) }
  .playing .ranked { grid-template-columns:21px 120px minmax(0,1fr) 159px }
  .playing .reading { color:var(--blue) }
  .none { text-align:center; padding:15px; color:var(--muted) }
  footer { display:block; line-height:1.65; padding:12px var(--edge); color:#abc1d6 }
`;

function money(cents) {
  if (cents == null) return '暂无数据';
  return '¥' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function discountPercent(price) {
  if (!price || price.final >= price.initial) return 0;
  return Math.min(price.final ? 99 : 100, Math.round((price.initial - price.final) / price.initial * 100));
}

function formatPrice({ name, id, price }) {
  const app = id ? `AppID ${id}` : '';
  const title = [name, app].filter(Boolean).join(' · ');
  const cut = discountPercent(price);
  const sale = !price.initial ? '免费' : cut ? `−${cut}%` : '无折扣';
  return [title, `Steam 国区原价 ${money(price.initial)} · 现价 ${money(price.final)}（${sale}）`,
    `Steam 史低 ${money(price.steamLow)} · 全平台史低 ${money(price.allLow)}`,
    '国区数据来自 IsThereAnyDeal 和 Steam，缓存 24 小时。'].join('\n');
}

function total(label, cents, size) {
  const amount = money(cents);
  return `<div class="total">${label}<div class="amount" style="font-size:${size}px">${amount.replace(/(\.\d\d)$/, '<small>$1</small>')}</div></div>`;
}

function valueRanking(rows, playing, text) {
  const title = playing ? '玩最久 TOP 5' : '原价最贵 TOP 5';
  const legend = playing ? '游玩时长 / 原价' : '原价 / 折后价';
  const empty = playing ? '暂无可见的游玩时长' : '暂无可用的付费游戏标价';
  const body = rows.map((g, i) => {
    const price = g.price;
    const original = g.free || price?.initial === 0 ? '免费' : price ? money(price.initial) : '未定价';
    const sale = price && price.final < price.initial;
    const discount = discountPercent(price);
    const tag = discount ? `<span class="discount">−${discount}%</span>` : '';
    const detail = playing ? `<div class="track"><div style="width:${(g.minutes / rows[0].minutes * 100).toFixed(2)}%"></div></div>`
      : `<div class="detail">${escapeHtml(g.duration)}${tag}</div>`;
    const reading = playing ? `${escapeHtml(g.duration)}<div class="price">${original}</div>`
      : original + (sale ? `<div class="sale">${money(price.final)}</div>` : '');
    return `<div class="ranked"><span class="rank">${i + 1}</span>
      <div class="thumb">${icon('in-game')}${image(g.gameImageDataUri)}</div>
      <div class="info"><div class="title"><bdi>${text(g.name)}</bdi></div>${detail}</div>
      <div class="reading">${reading}</div></div>`;
  }).join('');
  return `<section class="${playing ? 'playing' : 'expensive'}"><h2>${title}<small>${legend}</small></h2>
    ${body || `<div class="none">${empty}</div>`}</section>`;
}

function buildValueCardHtml(report) {
  let shortened = false;
  function text(raw) {
    const chars = Array.from(String(raw || ''));
    if (chars.length <= 96) return escapeHtml(raw);
    shortened = true;
    return escapeHtml(chars.slice(0, 95).join('') + '…');
  }
  const { accountLabel, groupName, steamName, friendCode, notices, nowMs } = report;
  const name = steamName || groupName || `好友码 ${friendCode}`;
  const secondary = accountLabel ? (steamName && groupName && steamName !== groupName ? `群昵称 · ${groupName}` : '')
    : steamName ? `好友码 ${friendCode}` : '';
  const digits = Math.max(...[report.initial, report.final, report.steamLow].map(cents => money(cents).length));
  const size = Math.min(32, Math.floor(308 / digits));
  const binding = accountLabel ? `已绑定 · ${accountLabel}` : '按号码查询';
  const body = `<header><div class="mast"><div class="brand">${LOGO}STEAM</div><h1>游戏库估价</h1>
      <time>${escapeHtml(formatBeijingTime(nowMs))}</time></div></header>
    <div class="row player">${avatar(report)}<div class="info"><bdi>${text(name)}</bdi>
      ${secondary ? `<div class="subname"><bdi>${text(secondary)}</bdi></div>` : ''}</div>
      <span class="binding">${escapeHtml(binding)}</span></div>
    <div class="totals">${total('国区原价合计', report.initial, size)}${total('折后现价合计', report.final, size)}${total('Steam 史低合计', report.steamLow, size)}</div>
    <div class="figures"><span>共 <b>${report.total}</b> 款游戏</span><span>累计游玩 <b>${escapeHtml(report.duration)}</b></span>
      <div class="parts"><span>已计价 ${report.paid} 款</span><span>免费 ${report.free}</span><span>未定价 ${report.unpriced}</span><span>查到史低 ${report.lowCount} 款</span></div></div>
    ${notices.map(note => `<div class="note">${escapeHtml(note)}</div>`).join('')}
    ${valueRanking(report.expensive, false, text)}${valueRanking(report.longest, true, text)}
    <footer>按 Steam 国区商店本体标价估算，史低为各款已知历史最低价之和。<br>
      隐藏游戏、未公开 DLC 和停售等无标价项目不计价。<br>
      数据来自 IsThereAnyDeal 和 Steam，价格缓存 24 小时。${shortened ? '<br>过长名称已用省略号标示。' : ''}</footer>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <style>${CSS}\n${VALUE_CSS}\n${fontCss(body.replace(/<[^>]*>/g, ''))}</style></head><body>
    <main id="steam-card">${body}</main></body></html>`;
}

async function renderValueCard(data, options = {}) {
  const html = buildValueCardHtml(data);
  const result = await renderHtmlToPng(html, { ...options, width: VALUE_CARD_WIDTH });
  return { ...result, html };
}

// Steam desktop FriendInGame toast (SteamTracking 3b34c53fe4a9, steamui/ui.js
// and css/ui.css). Keep the client's proportions, including the 3px status
// bar. The extra local zoom and the renderer's 2x DPR give QQ a 4x PNG.
const TOAST_CSS = `
  * { box-sizing:border-box; margin:0; padding:0 }
  body { background:#0e141b; color:#abb4be; font-size:11px; font-weight:400; line-height:15px }
  #steam-card { width:${TOAST_WIDTH}px; zoom:2 }
  .event {
    --bar:#59bf40; --name:#e3ffc2; --title:#a6d96a;
    display:flex; align-items:center; min-height:70px; padding:9px 10px;
    position:relative; overflow:hidden;
    background:radial-gradient(155.42% 100% at 0 0,#23262e,#0e141b);
  }
  .event.online { --bar:#4cb4ff; --name:#6dcff6; --title:#e2e8ee }
  .event.offline { --bar:#67707b; --name:#b3bac3; --title:#d7dde4 }
  .logo { width:80%; position:absolute; right:-75px; top:-77px; opacity:.05 }
  .logo g { fill:#121820 }
  .event:first-child:not(:only-child) .logo { top:-10px }
  .event:last-child:nth-child(n+3) .logo { top:-148px }
  .avatar { width:44px; height:44px; position:relative; flex:none; background:#222 }
  .avatar img,.avatar svg { position:absolute; inset:0; width:100%; height:100%; object-fit:cover }
  .avatar:has(img) svg { display:none }
  .bar { width:3px; height:44px; flex:none; background:var(--bar); box-shadow:-1px 0 1px #000a; position:relative }
  .info { flex:1; min-width:0; margin-left:12px; position:relative }
  .event + .event { box-shadow:inset 0 1px #a4bdcd24 }
  .clip { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
  .names,.action,.meta { display:flex; align-items:baseline; gap:5px; min-width:0 }
  .names { font-size:12px; line-height:16px; color:var(--name) }
  .primary { flex:none; max-width:100% }
  .primary:not(:only-child) { max-width:64% }
  .alias { display:flex; min-width:0; font-size:11px; color:#9ea6ae }
  .alias::before { content:'(' }
  .alias::after { content:')' }
  .external { flex:none; margin-left:auto; font-size:10px; color:#b7c0ca }
  .action { margin-top:1px; line-height:17px; color:#bec6ce }
  .verb { flex:none; white-space:nowrap }
  .game,.presence-detail { min-width:0; overflow-wrap:anywhere; overflow:hidden;
    display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2 }
  .game { color:var(--title); font-size:12px; font-weight:500 }
  .presence-detail,.meta { font-size:10.5px; line-height:15px; margin-top:1px }
  .presence-detail { color:#bdcbb4 }
  .meta { align-items:center; gap:8px }
  .elapsed { flex:none; max-width:100% }
  .previous { flex:0 1 auto }
  .previous + .elapsed { display:flex; align-items:center; gap:3px; max-width:66% }
  .clock { width:11px; height:11px; flex:none }
  .after { flex:none; color:var(--name) }
  .elapsed + .after { border-left:1px solid #a3adb74d; padding-left:8px; line-height:11px }
  .stop .elapsed:has(+ .after) { max-width:70% }
  .empty { justify-content:center }
`;

// Render the desktop question-mark placeholder when the cache misses or an
// image fails to decode. The same DOM removal path also handles broken covers.
const AVATAR_PLACEHOLDER = `<svg aria-hidden="true" viewBox="0 0 44 44">
  <rect x=".15" y=".15" width="43.7" height="43.7" fill="#222" stroke="#444" stroke-width=".3"/>
  <path fill="#ddd" d="M15.7 17.2c0-4.2 2.6-7.2 6.5-7.2s6.5 2.9 6.5 6.6c0 2.2-1 3.5-2.4 5.3l-2.1 2.8c-.3.4-.4.9-.4 1.4v2.3h-3.4v-2.8c0-1.2.3-2 1.1-3.1l2.5-3.4c.7-.9 1.2-1.6 1.2-2.7 0-1.6-1.3-3-3-3-2.1 0-3.1 1.5-3.1 3.8zM20.4 30.8h3.4v3.4h-3.4z"/>
</svg>`;

// The PNG and plain-text fallback describe the same transition. Duration
// always belongs to the previous game; Rich Presence only to the current one.
function notifyCopy(item) {
  const kind = item.kind === 'stop' || item.kind === 'switch' ? item.kind : 'start';
  const stopped = kind === 'stop';
  const action = stopped ? '已退出' : kind === 'switch' ? '切换到' : '正在玩';
  const text = raw => String(raw ?? '').replace(/\s+/g, ' ').trim();
  const nonSteam = stopped ? item.prevIsNonSteam ?? item.isNonSteam : item.isNonSteam;
  const title = text(stopped ? item.prevGame : item.gameName) ||
    (nonSteam ? NON_STEAM_GAME_LABEL : stopped ? '游戏' : UNKNOWN_GAME_LABEL);
  const external = nonSteam && title !== NON_STEAM_GAME_LABEL;
  const previous = kind === 'switch' ? text(item.prevGame) : '';
  const duration = kind === 'start' ? '' : text(item.duration);
  const state = stopped && ['online', 'offline'].includes(item.onlineState) ? item.onlineState : '';
  const after = state ? `当前${STATES.get(state)}` : '';
  // Treat spaced bullets in a game's status as field gaps, not breakable
  // punctuation. Preserve literal middle dots in names (e.g. A·B).
  const detail = stopped ? '' : text(item.richText).replace(/^[· ]+|[· ]+$/g, '').replace(/ (?:· )+/g, '　');
  return { kind, action, title, external, previous, duration, state, after, detail };
}

function eventMeta({ previous, duration, after, kind }) {
  const prev = previous ? `<span class="previous clip">上一款 <bdi>${escapeHtml(previous)}</bdi></span>` : '';
  let elapsed = '';
  if (duration) {
    const label = previous
      ? '<svg class="clock" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.5"/><path d="M8 4v4l3 1.5"/></svg>'
      : kind === 'stop' ? '本次游玩 ' : '上一款玩了 ';
    elapsed = `<span class="elapsed clip">${label}<span class="clip">${escapeHtml(duration)}</span></span>`;
  }
  const state = after ? `<span class="after">${after}</span>` : '';
  return prev || elapsed || state ? `<div class="meta">${prev}${elapsed}${state}</div>` : '';
}

function eventCard(item) {
  const copy = notifyCopy(item);
  const { kind, action, title, external, state, detail } = copy;
  const presence = kind === 'stop' ? state || 'offline' : 'in-game';
  const { primary, secondary } = splitNameParts(item.groupName, item.steamName);
  const alias = secondary ? `<span class="alias"><bdi class="clip">${escapeHtml(secondary)}</bdi></span>` : '';
  const tag = external ? '<span class="external">非 Steam</span>' : '';
  const photo = item.avatarDataUri === DEFAULT_AVATAR_DATA_URI ? '' : image(item.avatarDataUri);
  const rich = detail ? `<div class="presence-detail"><bdi>${escapeHtml(detail)}</bdi></div>` : '';
  return `<div class="event ${kind} ${presence}">${LOGO}
    <div class="avatar">${AVATAR_PLACEHOLDER}${photo}</div><div class="bar"></div>
    <div class="info">
      <div class="names"><bdi class="primary clip">${escapeHtml(primary)}</bdi>${alias}${tag}</div>
      <div class="action"><span class="verb">${action}</span><div class="game"><bdi>${escapeHtml(title)}</bdi></div></div>${rich}${eventMeta(copy)}
    </div></div>`;
}

function buildNotifyCardHtml({ events = [] } = {}) {
  const body = events.length ? events.map(eventCard).join("") : '<div class="event empty">暂无好友动态</div>';
  const fonts = fontCss(body.replace(/<[^>]*>/g, ""));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <style>${TOAST_CSS}\n${fonts}</style></head><body><main id="steam-card">${body}</main></body></html>`;
}

async function renderHtmlToPng(html, { width = STATUS_CARD_WIDTH, executablePath, signal } = {}) {
  return enqueueRender(async () => {
    signal?.throwIfAborted?.();
    const { chromium } = require("patchright-core");
    const chromePath = executablePath || resolveChromeExecutable();
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "steam-card-"));
    let browser = null;
    const onAbort = () => {
      if (browser) {
        browser.close().catch(() => {});
      }
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      browser = await chromium.launch({
        executablePath: chromePath,
        headless: true,
        env: {
          ...process.env,
          HOME: tmpHome,
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
        },
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-software-rasterizer",
          "--disable-extensions",
          "--disable-component-extensions-with-background-pages",
          "--disable-background-networking",
          "--no-first-run",
          "--no-zygote",
          "--in-process-gpu",
          "--renderer-process-limit=1",
          "--disable-site-isolation-trials",
          "--num-raster-threads=1",
          "--enable-features=NetworkServiceInProcess2",
          "--js-flags=--single-threaded",
          "--font-render-hinting=none",
        ],
      });
      signal?.throwIfAborted?.();

      const context = await browser.newContext({
        viewport: { width, height: 600 },
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();

      // Block all external network fetches inside the renderer for speed & offline safety
      await page.route("**/*", (route) => {
        const u = route.request().url();
        if (u.startsWith("about:") || u.startsWith("data:")) {
          return route.continue();
        }
        return route.abort();
      });

      await page.setContent(html, { waitUntil: "load", timeout: 10_000 });
      signal?.throwIfAborted?.();
      // Cached files may pass a signature check but still fail to decode.
      // Expose the avatar silhouette or reclaim the artwork column for text.
      await page.evaluate(async () => {
        await document.fonts.ready;
        for (const img of Array.from(document.images)) {
          if (!img.naturalWidth) (img.closest(".cover") || img).remove();
        }
      });
      signal?.throwIfAborted?.();
      const png = await page.locator("#steam-card").screenshot({ type: "png" });
      const pngWidth = png.readUInt32BE(16);
      const pngHeight = png.readUInt32BE(20);
      return { png, width: pngWidth, height: pngHeight };
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (browser) {
        try {
          await browser.close();
        } catch {
          // ignore
        }
      }
      try {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });
}

function pruneRendersDir(rendersDir, maxFiles = MAX_RENDER_FILES) {
  try {
    const names = fs.readdirSync(rendersDir).filter((n) => n.endsWith(".png"));
    if (names.length <= maxFiles) return;
    const entries = names
      .map((name) => {
        const full = path.join(rendersDir, name);
        try {
          const stat = fs.statSync(full);
          return { full, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const old of entries.slice(maxFiles)) {
      try {
        fs.rmSync(old.full, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function saveRenderedPng(rendersDir, prefix, pngBuffer, maxFiles = MAX_RENDER_FILES) {
  fs.mkdirSync(rendersDir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  const safePrefix = String(prefix || "card").replace(/[^a-z0-9_-]/gi, "");
  const filePath = path.join(rendersDir, `${safePrefix}-${Date.now()}-${rand}.png`);
  const tmpPath = path.join(rendersDir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmpPath, pngBuffer, { mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
  pruneRendersDir(rendersDir, maxFiles);
  return filePath;
}

async function renderStatusCard(data, options = {}) {
  const html = buildStatusCardHtml(data);
  const { png, width, height } = await renderHtmlToPng(html, {
    width: STATUS_CARD_WIDTH,
    executablePath: options.executablePath,
    signal: options.signal,
  });
  return { png, html, width, height };
}

async function renderNotifyCard(data, options = {}) {
  const html = buildNotifyCardHtml(data);
  const { png, width, height } = await renderHtmlToPng(html, {
    width: NOTIFY_CARD_WIDTH,
    executablePath: options.executablePath,
    signal: options.signal,
  });
  return { png, html, width, height };
}

module.exports = {
  MAX_RENDER_FILES,
  VALUE_CARD_WIDTH,
  formatPrice,
  buildValueCardHtml,
  renderValueCard,
  STATUS_CARD_WIDTH,
  NOTIFY_CARD_WIDTH,
  escapeHtml,
  formatBeijingTime,
  splitNameParts,
  resolveChromeExecutable,
  buildStatusCardHtml,
  notifyCopy,
  buildNotifyCardHtml,
  renderHtmlToPng,
  renderStatusCard,
  renderNotifyCard,
  saveRenderedPng,
  pruneRendersDir,
};
