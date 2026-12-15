import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isBuiltin } from './store.mjs';

const sharp = createRequire(import.meta.url)('sharp');
const subjects = new Map([
  ['拼好饭随机盲盒', '外卖 盒饭'], ['沙县拌面蒸饺', '沙县 拌面 蒸饺'],
  ['泡面加蛋加火腿肠', '泡面 蛋 肠'], ['便利店关东煮+饭团', '关东煮 饭团'],
  ['胡辣汤配水煎包', '胡辣汤 水煎包'], ['豆腐脑配烧饼', '豆腐脑 烧饼'],
  ['木桶饭配辣椒炒肉', '木桶饭 辣椒炒肉'],
]);
const maxBytes = 2 * 1024 * 1024;
const maxCacheBytes = 512 * 1024;
const headers = {
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept-language': 'zh-CN,zh;q=0.9',
};

async function getBytes(request, url, signal, limit, image = false) {
  const response = await request(url, {
    redirect: 'error', signal,
    headers: image ? { ...headers, referer: 'https://image.baidu.com/', accept: 'image/jpeg,image/png,image/webp' } : headers,
  });
  if (!response.ok || Number(response.headers.get('content-length')) > limit ||
      (image && !/^image\/(?:jpeg|png|webp)\b/i.test(response.headers.get('content-type')))) {
    await response.body?.cancel();
    throw Error('Unexpected response');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw Error('Response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function candidates(name, request, signal) {
  const subject = subjects.get(name) ?? name;
  const custom = !isBuiltin(name);
  const query = custom ? `${subject} 美食实拍` : subject;
  const url = `https://image.baidu.com/search/acjson?tn=resultjson_com&ipn=rj&word=${encodeURIComponent(query)}&pn=0&rn=10`;
  const bytes = await getBytes(request, url, signal, 512 * 1024);
  // Some Baidu page titles escape apostrophes as in a JS string literal.
  const { data } = JSON.parse(bytes.toString('utf8').replaceAll("\\'", "'"));
  const terms = subject.toLowerCase().split(/\s+/u);
  const urls = new Set();
  for (const item of data) {
    const title = item?.fromPageTitleEnc?.toLowerCase() ?? '';
    if (!terms.every(term => title.includes(term)) ||
        (custom && !/美食|实拍|做法|食谱|菜谱|家常|下饭|美味|小吃|饮品|甜品/.test(title)) ||
        /海报|插画|表情包|卡通|头像|壁纸|加盟|培训|素材|截图|防盗链|图片失效|暂无法显示|ai生成/i.test(title)) continue;
    if (Number(item.adType) || Number(item.isCommodity) || Number(item.is_gif) || Number(item.isVideoSource)) continue;
    // Never fetch the original site or follow a redirect supplied by search results.
    const src = item.thumbURL;
    if (typeof src === 'string' && /^https:\/\/img\d\.baidu\.com\/it\/u=\d+,\d+[?&][\w?&=.,%-]+$/.test(src)) urls.add(src);
    if (urls.size >= 3) break;
  }
  return urls;
}

async function asPhoto(bytes) {
  if (bytes.length < 8192) return;
  const image = sharp(bytes, { limitInputPixels: 3_000_000, failOn: 'warning' });
  const { format, width, height, pages = 1 } = await image.metadata();
  if (!['jpeg', 'png', 'webp'].includes(format) || pages !== 1 || Math.min(width, height) < 320 ||
      Math.max(width, height) > 1.8 * Math.min(width, height)) return;
  // Fully decode before saving. Low-detail error cards often have valid image headers.
  const { entropy, sharpness } = await image.stats();
  if (entropy < 5.5 || sharpness < 0.6) return;
  const jpeg = await image.rotate().flatten({ background: 'white' })
    .resize(960, 960, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  if (jpeg.length >= 8192 && jpeg.length <= maxCacheBytes) return jpeg;
}

async function download(name, request, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  const urls = await candidates(name, request, signal);
  for (const url of urls) {
    signal.throwIfAborted();
    try {
      const bytes = await getBytes(request, url, signal, maxBytes, true);
      const photo = await asPhoto(bytes);
      if (photo && !signal.aborted) return photo;
    } catch {
      // Broken thumbnail. Any remaining attempts share the original deadline.
    }
  }
}

async function cached(file) {
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size < 8192 || stat.size > maxCacheBytes) return false;
  try {
    const bytes = await readFile(file);
    if (bytes.readUInt16BE() !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
    await sharp(bytes, { limitInputPixels: 960 * 960, failOn: 'warning' }).resize(8, 8).raw().toBuffer();
    return true;
  } catch {
    return false;
  }
}

async function prune(dir, keep, limit) {
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter(e => e.isFile() && /^[a-f0-9]{64}\.jpg$/.test(e.name) && e.name !== keep);
  if (entries.length < limit) return;
  const files = await Promise.all(entries.map(async e => {
    const path = join(dir, e.name);
    return { path, mtime: (await lstat(path)).mtimeMs };
  }));
  files.sort((a, b) => b.mtime - a.mtime);
  await Promise.all(files.slice(limit - 1).map(({ path }) => rm(path, { force: true })));
}

export function createPhotos({ dir = '/workspace/what-to-eat/images', request = fetch, timeoutMs = 4500, limit = 200 } = {}) {
  const pending = new Map();
  let writes = Promise.resolve();
  async function load(name) {
    const filename = createHash('sha256').update(name).digest('hex') + '.jpg';
    const path = join(dir, filename);
    if (await cached(path)) return path;
    const photo = await download(name, request, timeoutMs);
    if (!photo) return;
    // Serialize only the local commit and eviction, never the network requests.
    const saved = writes.then(async () => {
      await mkdir(dir, { recursive: true });
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, photo, { flag: 'wx', mode: 0o600 });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
      await prune(dir, filename, limit);
      return path;
    });
    writes = saved.catch(() => {});
    return saved;
  }
  return name => {
    if (!pending.has(name)) {
      pending.set(name, load(name).catch(() => undefined).finally(() => pending.delete(name)));
    }
    return pending.get(name);
  };
}
