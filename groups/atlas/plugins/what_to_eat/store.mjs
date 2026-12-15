import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dishes, filters } from './menu.mjs';

const limit = 200;
const key = name => name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const builtin = new Set(dishes.map(item => key(item.name)));
export const isBuiltin = name => builtin.has(key(name));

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

async function saveMenu(file, items) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(items, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// Each conversation has one plugin instance. Serialize the whole read/modify/
// rename operation so simultaneous group messages cannot lose each other's edits.
export function createStore(file = '/workspace/what-to-eat/custom.json') {
  let pending = Promise.resolve();
  function edit(operation) {
    const work = pending.then(async () => {
      const items = await readMenu(file);
      const result = operation(items);
      if (result.changed) await saveMenu(file, items);
      return result.message;
    });
    pending = work.catch(() => {});
    return work;
  }
  return {
    read: () => pending.then(() => readMenu(file)),
    add: (name, category) => edit(items => {
      if (isBuiltin(name) || items.some(item => key(item.name) === key(name))) {
        return { message: '菜单里已经有这道了。' };
      }
      if (items.length >= limit) return { message: '群菜单已满 200 道，先删一道吧。' };
      items.push({ name, category });
      return { changed: true, message: `已添加「${name}」到${category === '正餐' ? '正餐/通用' : category}。` };
    }),
    remove: name => edit(items => {
      const index = items.findIndex(item => key(item.name) === key(name));
      if (index < 0) return { message: isBuiltin(name) ? '内置菜品不能删除。' : '群菜单里没有这道菜。' };
      const [removed] = items.splice(index, 1);
      return { changed: true, message: `已删除「${removed.name}」。` };
    }),
  };
}
