import { h } from '@lxbot/plugin-sdk';
import { categories, choose, dishes, filters, matches, mealAt, resolveFilter } from './menu.mjs';
import { attachmentOf, createPhotos } from './photos.mjs';
import { createStore, isBuiltin, validName } from './store.mjs';

const menuHint = `分类有${categories.join('、')}。\n也能选午餐、晚餐、面、粉、粥、火锅、烧烤、日料、韩餐、西餐、轻食、饮品、奶茶、咖啡、甜点。`;
const help = [
  '/吃什么 按北京时间选餐，想多抽就试试 /吃什么 晚餐 3（1–5 个）',
  '/吃什么 随便 抽全池，/吃什么 喝什么 只抽饮品。',
  menuHint,
  '单抽首次配图可能要等约半分钟，之后直接用缓存。连点按钮需间隔 2.5 秒。',
  '/吃什么 添加 菜名 [分类]，默认正餐，菜名含空格请加双引号。可附图或引用图片，无图自动尝试 AI 配图。',
  '/吃什么 删除 菜名　/吃什么 列表 [页码]',
].join('\n');
const invalidCategory = '没找到这个分类，发 /吃什么 帮助 看看有哪些吧。';
const invalidCount = '一次能抽 1–5 个，请填整数，比如 /吃什么 晚餐 3。';
const unavailable = '群菜单暂时读写失败，请稍后再试。';
const pageSize = 5;

function listMenu(items, page) {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  if (!Number.isInteger(page) || page < 1 || page > pages) return `页码请填 1 到 ${pages}。`;
  if (!items.length) return `群菜单还是空的，试试 /吃什么 添加 芋头扣肉\n${menuHint}`;
  const start = (page - 1) * pageSize;
  const lines = items.slice(start, start + pageSize).map(item => `${item.name} · ${item.category}`);
  const body = [`群菜单共 ${items.length} 道（${page}/${pages}）`, ...lines, menuHint].join('\n');
  const result = [body];
  if (page > 1) result.push(h.button('上一页', 'eat-page', { payload: { page: page - 1 } }));
  if (page < pages) result.push(h.button('下一页', 'eat-page', { payload: { page: page + 1 } }));
  return result;
}

function withDrawer(text, session) {
  // Use the current session, never the author of the card or its button payload.
  const name = (session.sender?.displayName || session.username || '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (!name || name === session.userId) {
    return session.userId ? [`${text}\n🎲 `, h.at(session.userId), ' 抽的'] : `${text}\n🎲 匿名饭搭子抽的`;
  }
  // Keep nicknames on one line and prevent mentions or links in Markdown cards.
  const label = [...name].slice(0, 32).join('').replace(/[@<>[\]`*_~\\|]/g,
    char => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
  return `${text}\n🎲 ${label} 抽的`;
}

function comment(category) {
  if (category === '奶茶') return '小料想加哪样就加哪样。';
  if (matches('饮品', category)) return '喝两口，歇五分钟。';
  if (matches('下午茶', category)) return '歇一会儿，慢慢享用。';
  if (matches('火锅烧烤', category)) return '喊个饭搭子一起吧。';
  if (matches('面粉粥', category)) return '趁热开吃，别放凉了。';
  if (category === '早餐') return '吃饱了再出发。';
  if (category === '夜宵') return '来一小份解解馋。';
  if (category === '正餐') return '配碗米饭，刚刚好。';
  return '今天就吃这个吧。';
}

export function apply(ctx, {
  file, now = Date.now, random = Math.random, photo: override, imageOptions, cooldownMs = 2500,
} = {}) {
  const store = createStore(file);
  const photo = override === undefined ? createPhotos({ ...imageOptions, store, now }) : override;
  const history = new Map();
  const clicks = new Map();

  async function draw(session, filter, count) {
    if (filter !== '随便' && !filters.has(filter)) return invalidCategory;
    if (!Number.isInteger(count) || count < 1 || count > 5) return invalidCount;
    const custom = await store.read().catch(() => null);
    const extras = (custom ?? []).filter(item => !isBuiltin(item.name));
    const pool = dishes.concat(extras).filter(item => matches(filter, item.category));
    const user = JSON.stringify([session.conversationId, session.userId]);
    const recent = history.get(user) ?? [];
    const picked = choose(pool, count, recent, random);
    const names = picked.map(item => item.name);
    history.delete(user);
    history.set(user, recent.filter(name => !names.includes(name)).concat(names).slice(-10));
    if (history.size > 1024) history.delete(history.keys().next().value);

    const tip = count === 1 ? comment(picked[0].category) : '拿不定主意就选第一份。';
    const text = `${filter} · ${names.join('、')}\n${tip}` + (custom ? '' : '\n群菜单暂时读不了，这次只抽内置菜。');
    const all = filter === '随便';
    let image;
    if (names.length === 1 && photo) {
      try {
        const path = await photo(picked[0], session);
        if (path) image = h.image(path);
      } catch {
        // An unavailable photo must never suppress the recommendation or its buttons.
      }
    }
    return [withDrawer(text, session), image,
      h.button(count === 1 ? '再来一个' : '再来一组', 'eat-again', { payload: { filter, count }, primary: true }),
      h.button(all ? '按餐段抽' : '全池随便', all ? 'eat-now' : 'eat-all', { payload: { count } }),
    ];
  }

  async function add(session, name, category) {
    const { item, message } = await store.add(name, category);
    if (!item || !photo) return message;
    const attachment = attachmentOf(session);
    try {
      const path = await photo(item, session, attachment);
      if (path) return [message, h.image(path)];
    } catch {
      // Storage already committed the dish. A photo failure does not undo it.
    }
    if (!store.current(item)) return `配图期间「${name}」已被删除。`;
    return message + (attachment ? '附图未能保存。' : '这次未生成配图。');
  }

  function showPage(page) {
    return store.read().then(items => listMenu(items, page), () => unavailable);
  }

  ctx.command('吃什么 [...parts:string]', '随机决定今天吃什么', { permission: 'all' })
    .alias('eat', '干饭', '今天吃什么')
    .usage('/吃什么 [分类] [1–5]，发 /吃什么 帮助 查看菜单用法。')
    .action(({ session }, parts = []) => {
      const [first, second, third] = parts;
      const op = first?.toLowerCase();
      if (['帮助', 'help', '--help'].includes(op)) return help;
      if (['列表', 'list', '菜单'].includes(op)) {
        if (third !== undefined || (second !== undefined && !/^\d+$/.test(second))) return '用法是 /吃什么 列表 [页码]。';
        return showPage(Number(second ?? 1));
      }
      const adding = ['添加', '加', 'add'].includes(op);
      if (adding || ['删除', '删', 'del', 'remove'].includes(op)) {
        const name = second?.trim();
        if (!validName(name)) return '请填 1–30 字的菜名，别带换行、@ 或尖括号。';
        if (parts.length > (adding ? 3 : 2)) return '菜名含空格时请加双引号，比如 /吃什么 添加 "鸡肉 卷饼" 早餐。';
        if (!adding) return store.remove(name).catch(() => unavailable);
        const category = resolveFilter(third ?? '正餐');
        if (!filters.has(category)) return invalidCategory;
        return add(session, name, category).catch(() => unavailable);
      }
      if (parts.length > 2) return '用法是 /吃什么 [分类] [数量]，比如 /吃什么 面 3。';
      const numberOnly = parts.length === 1 && /^[+\-.\d]/.test(first);
      const quantity = numberOnly ? first : second;
      if (quantity !== undefined && !/^[1-5]$/.test(quantity)) return invalidCount;
      const filter = !parts.length || numberOnly ? mealAt(now()) : resolveFilter(first);
      return draw(session, filter, Number(quantity ?? 1));
    });

  ctx.on('button', (event, session) => {
    if (!['eat-again', 'eat-all', 'eat-now', 'eat-page'].includes(event.id)) return;
    const time = now();
    if (cooldownMs > 0) {
      const room = session.conversationId;
      const times = (clicks.get(room) ?? []).filter(t => time - t < 60_000);
      // Reserve a slot for the initial command. Claim the click before any async work.
      if (times.length >= 9 || (times.length && time - times.at(-1) < cooldownMs)) return;
      times.push(time);
      clicks.delete(room);
      clicks.set(room, times);
      if (clicks.size > 1024) clicks.delete(clicks.keys().next().value);
    }
    const { filter, count, page } = event.payload ?? {};
    if (event.id === 'eat-again') return draw(session, filter, count);
    if (event.id === 'eat-all') return draw(session, '随便', count);
    if (event.id === 'eat-now') return draw(session, mealAt(time), count);
    if (event.id === 'eat-page') return showPage(page);
  });
}
