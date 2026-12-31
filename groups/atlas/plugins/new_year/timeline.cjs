'use strict';

// Representative inhabited locations. Keep separate zone IDs even when their
// offsets currently agree: seasonal and political changes need not coincide.
const places = [
  ['Pacific/Kiritimati', '基里巴斯·圣诞岛'],
  ['Pacific/Chatham', '新西兰·查塔姆群岛'],
  ['Pacific/Auckland', '奥克兰'], ['Pacific/Apia', '萨摩亚'], ['Pacific/Tongatapu', '汤加'],
  ['Pacific/Fiji', '斐济'], ['Pacific/Tarawa', '塔拉瓦'], ['Asia/Kamchatka', '堪察加'],
  ['Australia/Sydney', '悉尼'], ['Australia/Melbourne', '墨尔本'], ['Pacific/Noumea', '努美阿'],
  ['Australia/Adelaide', '阿德莱德'],
  ['Australia/Brisbane', '布里斯班'], ['Pacific/Guam', '关岛'],
  ['Australia/Darwin', '达尔文'],
  ['Asia/Tokyo', '东京'], ['Asia/Seoul', '首尔'],
  ['Australia/Eucla', '澳大利亚·尤克拉'],
  ['Asia/Shanghai', '北京、上海'], ['Asia/Hong_Kong', '香港'], ['Asia/Singapore', '新加坡'],
  ['Asia/Bangkok', '曼谷'], ['Asia/Ho_Chi_Minh', '胡志明市'], ['Asia/Jakarta', '雅加达'],
  ['Asia/Yangon', '仰光'], ['Indian/Cocos', '科科斯群岛'],
  ['Asia/Dhaka', '达卡'], ['Asia/Thimphu', '廷布'],
  ['Asia/Kathmandu', '加德满都'],
  ['Asia/Kolkata', '新德里'], ['Asia/Colombo', '科伦坡'],
  ['Asia/Karachi', '卡拉奇'], ['Asia/Tashkent', '塔什干'],
  ['Asia/Kabul', '喀布尔'],
  ['Asia/Dubai', '迪拜'], ['Asia/Muscat', '马斯喀特'],
  ['Asia/Tehran', '德黑兰'],
  ['Europe/Moscow', '莫斯科'], ['Africa/Nairobi', '内罗毕'], ['Asia/Riyadh', '利雅得'],
  ['Africa/Cairo', '开罗'], ['Europe/Athens', '雅典'], ['Africa/Johannesburg', '约翰内斯堡'],
  ['Europe/Paris', '巴黎'], ['Europe/Berlin', '柏林'], ['Africa/Lagos', '拉各斯'],
  ['Europe/London', '伦敦'], ['Europe/Lisbon', '里斯本'], ['Africa/Accra', '阿克拉'],
  ['Atlantic/Azores', '亚速尔群岛'], ['Atlantic/Cape_Verde', '佛得角'],
  ['America/Nuuk', '努克'], ['America/Noronha', '诺罗尼亚岛'],
  ['America/Sao_Paulo', '圣保罗'], ['America/Argentina/Buenos_Aires', '布宜诺斯艾利斯'],
  ['America/St_Johns', '纽芬兰·圣约翰斯'],
  ['America/Halifax', '哈利法克斯'], ['America/Caracas', '加拉加斯'],
  ['America/New_York', '纽约'], ['America/Toronto', '多伦多'], ['America/Lima', '利马'],
  ['America/Chicago', '芝加哥'], ['America/Mexico_City', '墨西哥城'],
  ['America/Denver', '丹佛'], ['America/Phoenix', '菲尼克斯'],
  ['America/Los_Angeles', '洛杉矶、旧金山'],
  ['America/Anchorage', '安克雷奇'],
  ['Pacific/Marquesas', '马克萨斯群岛'],
  ['Pacific/Honolulu', '檀香山'], ['Pacific/Tahiti', '塔希提岛'],
  ['Pacific/Pago_Pago', '美属萨摩亚'], ['Pacific/Niue', '纽埃'],
];

const minute = 60000;
const pad = n => String(n).padStart(2, '0');
function beijing(ms) {
  const iso = new Date(ms + 480 * minute).toISOString();
  return { year: Number(iso.slice(0, 4)), date: iso.slice(5, 10).replace('-', '/'), time: iso.slice(11, 19) };
}

// Find the first minute of the local new year, rather than using today's
// offset or assuming a fixed daylight-saving calendar for either hemisphere.
function firstMinute(zone, year) {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric' });
  const epoch = Date.UTC(year, 0, 1);
  let lo = -15 * 60, hi = 13 * 60;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (Number(formatter.format(epoch + mid * minute)) < year) lo = mid;
    else hi = mid;
  }
  return epoch + hi * minute;
}

function buildTimeline(year) {
  const groups = new Map();
  for (const [zone, name] of places) {
    const at = firstMinute(zone, year);
    if (!groups.has(at)) groups.set(at, []);
    groups.get(at).push(name);
  }
  return [...groups].sort(([a], [b]) => a - b).map(([at, names]) => {
    const offset = (Date.UTC(year, 0, 1) - at) / minute;
    const abs = Math.abs(offset);
    const label = (offset < 0 ? '−' : '+') + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60);
    const { date, time } = beijing(at);
    return { at, offset, label, names: names.join('、'), when: `${date} ${time.slice(0, 5)}` };
  });
}

function countdown(ms) {
  const sec = Math.ceil(ms / 1000);
  const days = Math.floor(sec / 86400);
  const clock = [Math.floor(sec / 3600) % 24, Math.floor(sec / 60) % 60, sec % 60].map(pad).join(':');
  return days ? `${days}天 ${clock}` : clock;
}

let cached;
function snapshot(now) {
  const bj = beijing(now);
  // Keep the just-started year for the entire Beijing New Year's Day,
  // including the hours after the last inhabited offset (UTC−11) crosses.
  const year = bj.date === '01/01' ? bj.year : bj.year + 1;
  if (cached?.year !== year) cached = { year, rows: buildTimeline(year) };
  const { rows } = cached;
  const done = rows.filter(row => row.at <= now).length;
  const next = rows[done] ?? null;
  const stamp = `${bj.year}/${bj.date} ${bj.time}`;
  return { year, rows, done, next, stamp, left: next ? countdown(next.at - now) : null };
}

module.exports = { snapshot };
