import http from 'node:http';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

// The sandbox uses Node 24. Honor the proxy even if the launcher omitted NODE_USE_ENV_PROXY.
if (process.env.NODE_USE_ENV_PROXY !== '1') http.setGlobalProxyFromEnv?.();
const base = 'https://maimai.lxns.net/api/v0/maimai/';
const dir = '/workspace/.mcp/maimai';
const file = `${dir}/cache.json`;
const ttl = 6 * 60 * 60 * 1000;
const normalize = s => String(s).normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const charts = song => Object.values(song.difficulties).flat();
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);

async function download(path) {
  try {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(12000), redirect: 'error' });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } catch (err) {
    throw new Error(`请求落雪 ${path} 失败（${err.name === 'TimeoutError' ? '超时' : err.message}）`);
  }
}

function validSong(s) {
  return Number.isSafeInteger(s?.id) && typeof s.title === 'string' && typeof s.artist === 'string'
    && object(s.difficulties) && charts(s).every(c => Number.isFinite(c?.level_value));
}

function index(data) {
  if (!Number.isFinite(data?.savedAt) || !Array.isArray(data.songs) || !data.songs.length
    || !data.songs.every(validSong) || !Array.isArray(data.aliases) || !data.aliases.length
    || !data.aliases.every(a => Number.isSafeInteger(a?.song_id) && Array.isArray(a.aliases))
    || !Array.isArray(data.versions) || !Array.isArray(data.genres)) throw new Error('曲库或别名数据格式异常');
  const aliases = new Map(data.aliases.map(a => [a.song_id, a.aliases]));
  const versions = [...data.versions].sort((a,b) => b.version - a.version);
  const versionName = v => versions.find(x => x.version <= v)?.title;
  const genres = new Map(data.genres.map(g => [g.genre, g.title]));
  return { savedAt: data.savedAt, songs: data.songs, aliases, versionName, genres, details: new Map() };
}

async function refreshCatalog() {
  const [list, names] = await Promise.all([download('song/list'), download('alias/list')]);
  const data = { savedAt: Date.now(), songs: list.songs, genres: list.genres, versions: list.versions, aliases: names.aliases };
  const next = index(data);
  await mkdir(dir, { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => {});
  }
  return next;
}

let current, inFlight;
const loaded = readFile(file, 'utf8').then(s => { current = index(JSON.parse(s)); }).catch(() => {});
async function catalog(refresh) {
  await loaded;
  const age = Date.now() - current?.savedAt;
  if (!refresh && age >= 0 && age < ttl) return current;
  inFlight ??= refreshCatalog().then(next => current = next).finally(() => { inFlight = null; });
  try { return await inFlight; }
  catch (err) {
    if (!current || refresh) throw err;
    return { ...current, warning: `${err.message}。使用 ${new Date(current.savedAt).toISOString()} 的过期缓存。` };
  }
}

async function getSong(db, id) {
  if (!db.details.has(id)) {
    const detail = download(`song/${id}`).then(song => {
      if (!validSong(song) || song.id !== id) throw new Error(`歌曲 ${id} 的详情格式异常`);
      const difficulties = Object.fromEntries(Object.entries(song.difficulties).map(([type, group]) =>
        [type, group.map(c => ({ ...c, version_name: db.versionName(c.version) }))]));
      return { ...song, version_name: db.versionName(song.version), aliases: db.aliases.get(id) ?? [], difficulties };
    }).catch(err => { db.details.delete(id); throw err; });
    db.details.set(id, detail);
  }
  return db.details.get(id);
}

function summary({ id, title, artist, genre, bpm, disabled, locked }) {
  return { id, title, artist, genre, bpm, disabled, locked };
}

function search(db, { query, limit = 10 }, resolve) {
  const q = normalize(query);
  const result = [];
  for (const song of db.songs) {
    const aliases = db.aliases.get(song.id) ?? [];
    const title = normalize(song.title);
    const names = aliases.map(normalize);
    const artist = resolve ? '' : normalize(song.artist);
    const rank = String(song.id) === q ? 0 : title === q ? 1 : names.includes(q) ? 2 : artist === q ? 3
      : title.startsWith(q) ? 4 : title.includes(q) ? 5 : names.some(a => a.includes(q)) ? 6 : artist.includes(q) ? 7 : -1;
    if (rank >= 0) result.push({ rank, song, aliases });
  }
  result.sort((a,b) => a.rank - b.rank || a.song.id - b.song.id);
  const songs = result.slice(0, limit).map(({ song, aliases }) => {
    const entries = charts(song);
    if (resolve) return { id: song.id, title: song.title, aliases, max_level_value: Math.max(0, ...entries.map(c => c.level_value)) };
    const match = aliases.find(a => normalize(a).includes(q));
    return { ...summary(song), version: song.version, version_name: db.versionName(song.version),
      aliases: (match ? [match, ...aliases.filter(s => s !== match)] : aliases).slice(0, 5),
      charts: entries.map(({ type, difficulty, level, level_value }) => ({ type, difficulty, level, level_value })) };
  });
  return { total: result.length, songs };
}

const difficulties = ['basic', 'advanced', 'expert', 'master', 'remaster'];
const sorts = {
  level_desc: (a,b) => b.level_value - a.level_value,
  level_asc: (a,b) => a.level_value - b.level_value,
  bpm_desc: (a,b) => b.bpm - a.bpm,
  id_desc: (a,b) => b.id - a.id,
};
function filter(db, args) {
  const { min_level = 0, max_level = Infinity, type, difficulty, genre, version,
    min_version = 0, max_version = Infinity, sort = 'level_desc', limit = 25 } = args;
  const index = difficulties.includes(difficulty) ? difficulties.indexOf(difficulty) : Number(difficulty);
  const g = genre && normalize(genre);
  const rows = [];
  for (const s of db.songs) {
    if (g && ![s.genre, db.genres.get(s.genre) ?? ''].some(name => normalize(name).includes(g))) continue;
    for (const c of charts(s)) {
      if (c.level_value < min_level || c.level_value > max_level || (type && c.type !== type)
        || (difficulty !== undefined && c.difficulty !== index) || c.version < min_version || c.version > max_version
        || (version !== undefined && version !== c.version)) continue;
      rows.push({ ...summary(s), type: c.type, difficulty: c.difficulty, level: c.level, level_value: c.level_value,
        note_designer: c.note_designer, version: c.version, version_name: db.versionName(c.version), locked: c.locked || s.locked });
    }
  }
  rows.sort((a,b) => sorts[sort](a,b) || a.id - b.id || a.difficulty - b.difficulty);
  return { total: rows.length, charts: rows.slice(0, limit) };
}

// LXNS DX Rating calculator. The five thresholds ending in .9999/.4999 change the multiplier only.
const multipliers = [
  [100.5, 22.4], [100.4999, 22.2], [100, 21.6], [99.9999, 21.4], [99.5, 21.1], [99, 20.8],
  [98.9999, 20.6], [98, 20.3], [97, 20], [96.9999, 17.6], [94, 16.8], [90, 15.2], [80, 13.6],
  [79.9999, 12.8], [75, 12], [70, 11.2], [60, 9.6], [50, 8], [40, 6.4], [30, 4.8], [20, 3.2], [10, 1.6], [0, 0],
];
const grades = [[100.5,'SSS+'], [100,'SSS'], [99.5,'SS+'], [99,'SS'], [98,'S+'], [97,'S'], [94,'AAA'],
  [90,'AA'], [80,'A'], [75,'BBB'], [70,'BB'], [60,'B'], [50,'C'], [0,'D']];
function calcRating({ level_value, achievement }) {
  const coefficient = multipliers.find(([min]) => achievement >= min)[1];
  const grade = grades.find(([min]) => achievement >= min)[1];
  const counted_achievement = Math.min(achievement, 100.5);
  // Avoid dropping a point to floating-point roundoff on integer boundaries.
  const value = level_value * counted_achievement * coefficient / 100;
  const dx_rating = Math.floor(value + value * Number.EPSILON * 2);
  return { level_value, achievement, counted_achievement, coefficient, grade, dx_rating };
}

const refresh = { type: 'boolean', default: false, description: '忽略 6 小时缓存，重新下载曲库和别名，并清空单曲详情缓存。' };
const query = { type: ['string','integer'], minLength: 1, minimum: 1, description: '关键词或落雪歌曲 ID。忽略空格、大小写和全半角差异。' };
const searchFields = { query, limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 }, refresh };
const version = { type: 'integer', minimum: 0, description: '落雪谱面版本编号，含小版本，如 22003。' };
const level = { type: 'number', minimum: 0 };
const tools = [];
function tool(name, description, properties, required = []) {
  tools.push({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
}
tool('search_songs', '按歌名、曲师、社区别名或歌曲 ID 搜索。优先精确匹配，列出主要别名及所有谱面定数。', searchFields, ['query']);
tool('get_song', '用落雪歌曲 ID 取完整信息，含全部别名、版本、谱师和接口提供的各谱面 notes 物量。',
  { song_id: { type: 'integer', minimum: 1 }, refresh }, ['song_id']);
tool('filter_charts', '按谱面定数、类型、难度、曲风和谱面版本筛选。区间包含两端。宴会场的定数按接口记为 0。', {
  min_level: level, max_level: level, type: { type: 'string', enum: ['standard', 'dx', 'utage'] },
  difficulty: { type: ['integer','string'], enum: [0,1,2,3,4,'0','1','2','3','4',...difficulties], description: '0 至 4 依次对应 basic、advanced、expert、master、remaster。' },
  genre: { type: 'string', minLength: 1, description: '曲风原名或中文名，支持部分匹配。' },
  version, min_version: version, max_version: version,
  limit: { type: 'integer', minimum: 1, maximum: 60, default: 25 }, sort: { type: 'string', enum: Object.keys(sorts), default: 'level_desc' }, refresh,
});
tool('resolve_alias', '按别名、歌名或 ID 反查曲目，含全部别名和最高定数。', searchFields, ['query']);
tool('calc_rating', '离线计算国服单曲 DX Rating 和评价等级。达成率以百分数输入，计算上限为 100.5%。',
  { level_value: { ...level, maximum: 15 }, achievement: { type: 'number', minimum: 0, maximum: 101 } }, ['level_value','achievement']);

function validate({ properties, required }, args) {
  if (!object(args)) throw new Error('arguments 必须是对象');
  for (const k of required) if (!Object.hasOwn(args,k)) throw new Error(`缺少 ${k}`);
  for (const [k,v] of Object.entries(args)) {
    if (!Object.hasOwn(properties,k)) throw new Error(`未知参数 ${k}`);
    const p = properties[k];
    const ok = [p.type].flat().some(t => t === 'integer' ? Number.isSafeInteger(v) : typeof v === t);
    if (!ok || (p.enum && !p.enum.includes(v)) || (typeof v === 'string' && !normalize(v))
      || (typeof v === 'number' && (!Number.isFinite(v) || v < p.minimum || v > p.maximum)))
      throw new Error(`${k} 参数无效，请按工具定义传入`);
  }
  if (args.min_level > args.max_level || args.min_version > args.max_version) throw new Error('筛选下限不能超过上限');
}
async function call(def, args) {
  validate(def.inputSchema, args);
  if (def.name === 'calc_rating') return calcRating(args);
  const db = await catalog(args.refresh);
  const data = def.name === 'get_song' ? await getSong(db, args.song_id)
    : def.name === 'filter_charts' ? filter(db, args) : search(db, args, def.name === 'resolve_alias');
  return db.warning ? { ...data, warning: db.warning } : data;
}

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...result }) + '\n'); }
function error(id, code, message) { reply(id, { error: { code, message } }); }
async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return error(null, -32700, 'Parse error'); }
  if (!object(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(null, -32600, 'Invalid Request');
  const { id, method, params = {} } = msg;
  if (id === undefined) return; // notifications/initialized, cancellation, etc. have no response
  if (!object(params)) return error(id, -32602, 'Invalid params');
  if (method === 'initialize') {
    const protocolVersion = protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0];
    return reply(id, { result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'maimai', version: '1.0.0' } } });
  }
  if (method === 'ping') return reply(id, { result: {} });
  if (method === 'tools/list') return reply(id, { result: { tools } });
  if (method !== 'tools/call') return error(id, -32601, 'Method not found');
  const def = tools.find(t => t.name === params.name);
  if (!def) return error(id, -32602, 'Unknown tool');
  try {
    const data = await call(def, params.arguments === undefined ? {} : params.arguments);
    reply(id, { result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
  } catch (err) {
    reply(id, { result: { isError: true, content: [{ type: 'text', text: err.message }] } });
  }
}
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  if (line.trim()) handle(line).catch(() => error(null, -32603, 'Internal error'));
});
