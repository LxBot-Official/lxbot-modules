import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { dishes, filters } from './menu.mjs';

const limit = 200;
const key = name => name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const builtin = new Set(dishes.map(item => key(item.name)));
export const isBuiltin = name => builtin.has(key(name));
const imageName = name => createHash('sha256').update(name).digest('hex') + '.jpg';

export function validName(name) {
  return typeof name === 'string' && name.trim().length > 0 && [...name].length <= 30 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@]/u.test(name) && /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(name);
}

async function readMenu(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const items = JSON.parse(raw);
  // A newly added built-in can overlap a pre-upgrade custom entry. Keep it editable.
  const seen = new Set();
  if (!Array.isArray(items) || items.length > limit) throw Error('Invalid menu');
  for (const item of items) {
    if (!validName(item?.name) || !filters.has(item.category) || seen.has(key(item.name))) {
      throw Error('Invalid menu entry');
    }
    seen.add(key(item.name));
  }
  return items;
}

async function save(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export function createStore(file = '/workspace/what-to-eat/custom.json') {
  const saveMenu = items => save(file, JSON.stringify(items, null, 2) + '\n');
  // Never interpret menu text or imageFile as a filesystem path.
  const imagePath = item => join(dirname(file), item.token ? 'custom-images' : 'ai-images', imageName(item.name));
  // A new entry with a recycled name must not inherit a previous in-flight job.
  const tokens = new Map();
  function snapshot(item) {
    if (!tokens.has(item.name)) tokens.set(item.name, Symbol());
    return { ...item, token: tokens.get(item.name) };
  }

  const current = item => tokens.get(item.name) === item.token;

  // Only the local read/modify/rename steps are serialized. Network and decoding
  // work never hold the menu lock, even when several members add dishes at once.
  let pending = Promise.resolve();
  function edit(operation) {
    const work = pending.then(async () => operation(await readMenu(file)));
    pending = work.catch(() => {});
    return work;
  }
  return {
    current,
    read: () => edit(items => items.map(snapshot)),
    add: (name, category) => edit(async items => {
      if (isBuiltin(name) || items.some(item => key(item.name) === key(name))) {
        return { message: '菜单里已经有这道了。' };
      }
      if (items.length >= limit) return { message: '群菜单已满 200 道，先删一道吧。' };
      const item = { name, category };
      items.push(item);
      await saveMenu(items);
      return { item: snapshot(item), message: `已添加「${name}」到${category === '正餐' ? '正餐/通用' : category}。` };
    }),
    remove: name => edit(async items => {
      const index = items.findIndex(item => key(item.name) === key(name));
      if (index < 0) return isBuiltin(name) ? '内置菜品不能删除。' : '群菜单里没有这道菜。';
      const [removed] = items.splice(index, 1);
      await saveMenu(items);
      const path = imagePath(snapshot(removed));
      tokens.delete(removed.name);
      const message = `已删除「${removed.name}」。`;
      try { await rm(path, { force: true }); }
      catch { return message + '本地配图清理失败。'; }
      return message;
    }),
    cachedPath(item) {
      if (item.token && (!current(item) || item.imageFile !== imageName(item.name))) return;
      return imagePath(item);
    },
    savePhoto(item, bytes) {
      const path = imagePath(item);
      if (!item.token) return save(path, bytes).then(() => path);
      return edit(async items => {
        const row = items.find(entry => entry.name === item.name);
        if (!row || !current(item)) return;
        await save(path, bytes);
        const filename = imageName(item.name);
        if (row.imageFile !== filename) {
          row.imageFile = filename;
          try { await saveMenu(items); }
          catch (error) {
            await rm(path, { force: true }).catch(() => {});
            throw error;
          }
        }
        item.imageFile = filename;
        return path;
      });
    },
  };
}
