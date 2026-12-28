'use strict';
const { h } = require('@lxbot/plugin-sdk');
const sharp = require('sharp');
const https = require('node:https');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const USAGE = '用法：/拼推 推文链接或数字ID（默认横拼）\n竖拼：/拼推 竖 推文链接或数字ID';
const MB = 1024 * 1024;
const LIMITS = { limitInputPixels: 4096 ** 2, failOn: 'warning' };
class Notice extends Error {}

function parse(input = '') {
  if (input.length > 2048) return null;
  const match = /^(?:(横|竖)\s+)?(\S+)$/.exec(input.trim());
  if (!match) return null;
  const [, direction, token] = match;
  const link = /^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]{1,20}|i\/web)\/status(?:es)?\/([1-9]\d{0,24})(?:\/photo\/[1-4])?\/?(?:[?#].*)?$/i.exec(token);
  const id = link?.[1] || (/^[1-9]\d{0,24}$/.test(token) && token);
  return id ? { id, vertical: direction === '竖' } : null;
}

// Respect the same local ignore file as twitter_card without requiring a second plugin's bundle.
async function ignored(session, file = '/workspace/twitter_card/ignore.json') {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 65536) return true;
    const rules = JSON.parse(await fs.readFile(file, 'utf8'));
    const fields = (objects, keys) => objects.flatMap(o => keys.map(k => o?.[k]));
    const clean = list => list.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
    const matches = (list, values) => clean(list || []).some(x => clean(values).includes(x));
    const { sender, author } = session;
    return matches(rules.userIds, [session.userId, sender?.userId, sender?.unionId, author?.id, author?.userId]) ||
      matches(rules.names, fields([session, sender, author], ['displayName','username','nickname','memberNickname','name']));
  } catch (err) { return err.code !== 'ENOENT'; }
}

// Reconstruct only canonical HTTPS photo URLs; never forward untrusted query parameters.
function photoUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || !raw.startsWith('https://pbs.twimg.com/media/')) throw Error('source');
  const u = new URL(raw);
  const m = /^\/media\/([A-Za-z0-9_-]{1,128})(?:\.(jpg|jpeg|png|webp))?$/.exec(u.pathname);
  const ext = m?.[2] || u.searchParams.get('format');
  if (!m || !/^(jpg|jpeg|png|webp)$/.test(ext)) throw Error('format');
  return `https://pbs.twimg.com/media/${m[1]}.${ext}?name=orig`;
}

function photos(data, id) {
  const t = data?.tweet;
  if (data?.code !== 200 || t?.id !== id || t.type === 'tombstone') throw new Notice('未找到这条公开推文。');
  if (data.possibly_sensitive || t.possibly_sensitive !== false || t.raw_tweet?.possibly_sensitive || t.author?.protected) {
    throw new Notice('这条推文受限或无法确认内容标记，不生成拼图。');
  }
  const all = t.media?.all ?? t.media?.photos;
  if (!Array.isArray(all) || all.length < 2 || all.length > 4 || t.media?.videos?.length ||
      all.some(item => item?.type !== 'photo' || item.possibly_sensitive)) {
    throw new Notice('请用含 2～4 张静态图片的推文，不支持视频或动图混排。');
  }
  return all.map(item => photoUrl(item.url));
}

// No redirects; check the actual streamed size even if Content-Length is absent.
function download(url, max, signal) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      headers: { 'User-Agent': 'curl/8.5.0', Accept: '*/*' }
    }, res => {
      res.on('error', reject);
      if (res.statusCode !== 200 || Number(res.headers['content-length']) > max) {
        res.destroy();
        return reject(Error('response'));
      }
      const parts = [];
      let n = 0;
      res.on('data', chunk => {
        n += chunk.length;
        if (n > max) return res.destroy(Error('size'));
        parts.push(chunk);
      });
      res.on('end', () => res.complete && n <= max ? resolve(Buffer.concat(parts)) : reject(Error('truncated')));
    });
    req.on('error', reject);
  });
}

// Match the shortest common side, never upscale, preserve the exact pixel boundaries of equal-height slices.
function layout(items, vertical) {
  const main = vertical ? 'height' : 'width';
  const cross = vertical ? 'width' : 'height';
  const ratio = items.reduce((sum, item) => sum + item[main] / item[cross], 0);
  const side = Math.floor(Math.min(...items.map(item => item[cross]), 8192,
    (8192 - items.length) / ratio, Math.sqrt((12000000 - 8192 * items.length) / ratio)));
  if (!side) throw Error('aspect ratio');
  let offset = 0;
  const tiles = items.map(item => {
    const length = Math.max(1, Math.round(side * item[main] / item[cross]));
    const pos = { [main]: length, [cross]: side, left: vertical ? 0 : offset, top: vertical ? offset : 0 };
    offset += length;
    return pos;
  });
  return { width: vertical ? side : offset, height: vertical ? offset : side, tiles };
}

async function stitch(urls, vertical, get, signal) {
  const items = [];
  for (const url of urls) {
    signal.throwIfAborted();
    const bytes = await get(url, 12 * MB, signal);
    // Reject non-raster data before handing any bytes to a decoder.
    const magic = bytes.subarray(0, 12).toString('hex');
    if (!/^(?:ffd8ff|89504e470d0a1a0a|52494646.{8}57454250)/.test(magic)) throw Error('signature');
    const { format, pages, orientation, width, height } = await sharp(bytes, LIMITS).metadata();
    if (!['jpeg', 'png', 'webp'].includes(format) || pages > 1 || !width || !height || Math.max(width, height) > 16384) throw Error('image');
    items.push({ bytes, ...(orientation >= 5 ? { width: height, height: width } : { width, height }) });
  }
  const { width, height, tiles } = layout(items, vertical);
  const layers = [];
  for (const [i, tile] of tiles.entries()) {
    signal.throwIfAborted();
    const input = await sharp(items[i].bytes, LIMITS).rotate().resize(tile.width, tile.height, { fit: 'fill' })
      .flatten({ background: 'white' }).toColourspace('srgb').raw().toBuffer();
    layers.push({ input, raw: { width: tile.width, height: tile.height, channels: 3 }, left: tile.left, top: tile.top });
    items[i].bytes = null;
  }
  const composite = sharp({ create: { width, height, channels: 3, background: 'white' } }).composite(layers);
  for (const quality of [94, 82, 68]) {
    signal.throwIfAborted();
    const result = await composite.clone().jpeg({ quality, chromaSubsampling: quality === 94 ? '4:4:4' : '4:2:0' }).toBuffer();
    if (result.length <= 8 * MB) return result;
  }
  throw new Notice('拼图太大，无法作为单张图片发送。');
}

async function save(bytes, dir = '/workspace/out/tweet_stitch') {
  await fs.mkdir(dir, { recursive: true });
  for (const name of await fs.readdir(dir)) {
    const time = /^(\d{13})-[a-f0-9-]{36}\.jpg$/.exec(name)?.[1];
    if (time && Date.now() - Number(time) > 3600000) await fs.unlink(path.join(dir, name)).catch(() => {});
  }
  const file = path.join(dir, `${Date.now()}-${randomUUID()}.jpg`);
  await fs.writeFile(file, bytes, { flag: 'wx' });
  return file;
}

function apply(ctx, { get = download, outDir, ignoreFile } = {}) {
  let busy = false;
  ctx.command('拼推 [input:text]', '按顺序拼接推文图片', { permission: 'all' }).usage(USAGE)
    .action(async ({ session }, input) => {
      if (await ignored(session, ignoreFile)) return;
      const target = parse(input);
      if (!target) return USAGE;
      if (busy) return '正在处理另一张拼图，请稍后再试。';
      busy = true;
      try {
        const signal = AbortSignal.any([AbortSignal.timeout(60000), session.signal].filter(Boolean));
        const raw = await get(`https://api.fxtwitter.com/status/${target.id}`, MB, signal);
        const urls = photos(JSON.parse(raw.toString('utf8')), target.id);
        const image = await stitch(urls, target.vertical, get, signal);
        signal.throwIfAborted();
        return h.image(await save(image, outDir));
      } catch (err) {
        if (session.signal?.aborted) return;
        return err instanceof Notice ? err.message : '未能完整获取或拼接图片，请确认推文公开且图片大小合适，稍后再试。';
      } finally { busy = false; }
    });
}

module.exports = { name: 'tweet_stitch', apply, parse, photos, layout, download };
