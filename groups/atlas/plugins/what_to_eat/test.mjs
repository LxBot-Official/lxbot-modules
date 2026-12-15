import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestContext } from '@lxbot/plugin-sdk';
import * as plugin from './main.mjs';
import './photos.test.mjs';
import { categories, dishes, filters, matches } from './menu.mjs';

const at = clock => Date.parse(`2025-01-02T${clock}:00+08:00`);
async function load(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'what-to-eat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = { photo: null, cooldownMs: 0, file: join(dir, 'custom.json'), now: () => at('12:00'), random: () => 0, ...options };
  const ctx = await createTestContext();
  t.after(() => ctx.dispose());
  await ctx.load(plugin, config);
  return { ctx, file: config.file, dir };
}

function only(result) {
  assert.equal(result.messages.length, 1, JSON.stringify(result));
  return result.messages[0];
}
async function send(ctx, text, userId = 'one', conversationId = 'room') {
  return only(await ctx.command(text, { userId, conversationId }));
}
function button(message, label) {
  const element = message.elements.find(x => x.type === 'button' && x.attrs.label === label);
  assert.ok(element, `Missing button ${label}`);
  return { ...element.attrs, messageId: 'message' };
}
async function click(ctx, message, label, userId = 'one') {
  return only(await ctx.button(button(message, label), { userId, conversationId: 'room' }));
}
function picks(message, category, count = 1) {
  const [head, ...rest] = message.text.split('\n');
  assert.ok(rest.length <= 3);
  assert.match(rest.at(-1), /^🎲 .*抽的$/u);
  const [label, body] = head.split(' · ');
  assert.equal(label, category);
  const names = body.split('、');
  assert.equal(names.length, count);
  assert.equal(new Set(names).size, count);
  assert.equal(message.elements.filter(x => x.type === 'button').length, 2);
  return names;
}

test('only one public command, all aliases, no interception of ordinary messages', async t => {
  const { ctx } = await load(t);
  assert.deepEqual(ctx.getCommands(), [{ name: '吃什么', aliases: ['eat', '干饭', '今天吃什么'], description: '随机决定今天吃什么', permission: 'all' }]);
  assert.equal(ctx.hasMiddleware(), false);
  const chat = await ctx.message('今天吃什么？');
  assert.ok(chat.passthrough);
  assert.deepEqual(chat.messages, []);
  for (const cmd of ['吃什么', 'eat', '干饭', '今天吃什么']) picks(await send(ctx, `/${cmd}`), '午餐');
  for (const op of ['帮助', 'help']) assert.match((await send(ctx, `/吃什么 ${op}`)).text, /添加.*\n.*删除.*列表/);
});

test('all Beijing time boundaries including overnight and quantity without category', async t => {
  let clock;
  const { ctx } = await load(t, { now: () => at(clock) });
  for (const [time, category] of [
    ['00:00', '夜宵'], ['04:59', '夜宵'], ['05:00', '早餐'], ['09:59', '早餐'],
    ['10:00', '午餐'], ['14:29', '午餐'], ['14:30', '下午茶'], ['16:59', '下午茶'],
    ['17:00', '晚餐'], ['21:29', '晚餐'], ['21:30', '夜宵'], ['23:59', '夜宵'],
  ]) {
    clock = time;
    picks(await send(ctx, '/吃什么'), category);
    picks(await send(ctx, '/吃什么 3'), category, 3);
  }
});

test('nine disjoint categories, all tags support five unique suggestions', async t => {
  const { ctx } = await load(t);
  assert.equal(categories.length, 9);
  assert.ok(dishes.length >= 100);
  assert.equal(new Set(dishes.map(d => d.name)).size, dishes.length);
  for (const category of categories) {
    const n = dishes.filter(item => matches(category, item.category)).length;
    assert.ok(n >= 12 && n <= 28);
  }
  for (const item of dishes) assert.equal(categories.filter(key => matches(key, item.category)).length, 1);
  for (const key of [...filters, '随便']) {
    const picked = picks(await send(ctx, `/吃什么 ${key} 5`), key, 5);
    for (const name of picked) assert.ok(matches(key, dishes.find(d => d.name === name).category));
  }
  for (const [key, pattern] of [['面', /面/], ['火锅', /火锅|涮羊肉/]]) {
    for (const name of picks(await send(ctx, `/吃什么 ${key} 5`), key, 5)) assert.match(name, pattern);
  }
  const drinks = picks(await send(ctx, '/吃什么 喝什么 5'), '饮品', 5);
  assert.ok(drinks.every(name => ['奶茶', '饮品', '咖啡'].includes(dishes.find(d => d.name === name).category)));
  for (const [alias, key] of [['中餐', '正餐'], ['正餐/通用', '正餐'], ['夜宵小吃', '夜宵'], ['下午茶/奶茶咖啡', '下午茶']]) {
    picks(await send(ctx, `/吃什么 ${alias}`), key);
  }
});

test('buttons reuse category and size, switch to full menu and recalculate the time', async t => {
  const { ctx } = await load(t);
  const first = await send(ctx, '/吃什么 晚餐 3');
  const names = picks(first, '晚餐', 3);
  const again = await click(ctx, first, '再来一组');
  assert.ok(picks(again, '晚餐', 3).every(name => !names.includes(name)));
  const all = await click(ctx, again, '全池随便');
  picks(all, '随便', 3);
  picks(await click(ctx, all, '按餐段抽'), '午餐', 3);
  const malformed = await ctx.button({ id: 'eat-again', label: '再来一个', messageId: 'message', payload: { filter: '早餐', count: 100 } });
  assert.match(only(malformed).text, /1–5/);
  assert.equal((await ctx.button({ id: 'other', messageId: 'message' })).messages.length, 0);
});

test('recent suggestions are isolated by user and conversation, including the actual clicker', async t => {
  const { ctx } = await load(t);
  const first = await send(ctx, '/吃什么 早餐');
  const initial = picks(first, '早餐');
  assert.deepEqual(picks(await click(ctx, first, '再来一个', 'two'), '早餐'), initial);
  assert.notDeepEqual(picks(await click(ctx, first, '再来一个'), '早餐'), initial);
  assert.deepEqual(picks(await send(ctx, '/吃什么 早餐', 'one', 'elsewhere'), '早餐'), initial);
  let last;
  for (let i = 0; i < 20; i++) {
    const [name] = picks(await send(ctx, '/吃什么 粥'), '粥');
    assert.notEqual(name, last);
    last = name;
  }
  picks(await send(ctx, '/吃什么 粥 5'), '粥', 5);
});

test('shared menu persists across reloads, participates in draws and supports all edit aliases', async t => {
  const { ctx, file } = await load(t);
  assert.match((await send(ctx, '/吃什么 列表')).text, /空的.*\n.*早餐.*下午茶/);
  assert.match((await send(ctx, '/吃什么 添加 芋头焖鸭')).text, /正餐\/通用/);
  assert.match((await send(ctx, '/吃什么 加 桂花燕麦奶 喝什么')).text, /饮品/);
  assert.match((await send(ctx, '/吃什么 add "青梅 冰粉" 下午茶')).text, /青梅 冰粉/);
  assert.match((await send(ctx, '/吃什么 添加 小碗鳝丝面 面')).text, /已添加/);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 4);
  const { ctx: other } = await load(t, { file, random: () => 0.999999 });
  for (const cmd of ['菜单', 'list', '列表']) {
    const text = (await send(other, `/吃什么 ${cmd}`, 'two')).text;
    assert.match(text, /芋头焖鸭 · 正餐/);
    assert.match(text, /桂花燕麦奶 · 饮品/);
    assert.match(text, /青梅 冰粉 · 下午茶/);
    assert.match(text, /小碗鳝丝面 · 面/);
  }
  for (const [category, name] of [['正餐', '芋头焖鸭'], ['饮品', '桂花燕麦奶'], ['下午茶', '青梅 冰粉'], ['晚餐', '小碗鳝丝面'], ['面粉粥', '小碗鳝丝面'], ['随便', '小碗鳝丝面']]) {
    assert.deepEqual(picks(await send(other, `/吃什么 ${category}`, category), category), [name]);
  }
  for (const edit of ['删除 芋头焖鸭', '删 桂花燕麦奶', 'del "青梅 冰粉"', 'remove 小碗鳝丝面']) {
    assert.match((await send(other, `/吃什么 ${edit}`, 'two')).text, /已删除/);
  }
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), []);
  assert.match((await send(ctx, '/吃什么 删除 芋头焖鸭')).text, /没有/);
});

test('bad arguments, normalized duplicates, immutable built-ins and name length', async t => {
  const { ctx, file } = await load(t);
  for (const text of ['0', '-1', '6', '1.5', '早餐 0', '早餐 6', '晚餐 2.5', '晚餐 很多']) {
    assert.match((await send(ctx, `/吃什么 ${text}`)).text, /1–5/);
  }
  for (const text of ['未知', 'constructor', '添加 菜名 未知', '添加 菜名 随便']) {
    assert.match((await send(ctx, `/吃什么 ${text}`)).text, /分类/);
  }
  for (const text of ['添加', '删除', '加 ""', `添加 ${'香'.repeat(31)}`, '添加 "菜\n名"', '添加 @全体成员']) {
    assert.match((await send(ctx, `/吃什么 ${text}`)).text, /1–30/);
  }
  assert.match((await send(ctx, '/吃什么 早餐 2 3')).text, /用法/);
  assert.match((await send(ctx, '/吃什么 删除 A B')).text, /双引号/);
  assert.match((await send(ctx, '/吃什么 添加 鱼香肉丝')).text, /已经有/);
  assert.match((await send(ctx, '/吃什么 删 鱼香肉丝')).text, /内置/);
  assert.match((await send(ctx, `/吃什么 加 ${'香'.repeat(30)}`)).text, /已添加/);
  assert.match((await send(ctx, '/吃什么 添加 黑糖Latte')).text, /已添加/);
  assert.match((await send(ctx, '/吃什么 加 "黑糖 ＬＡＴＴＥ" 早餐')).text, /已经有/);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 2);
});

test('concurrent edits at the 200 item limit preserve data and list pagination works', async t => {
  const { ctx, file, dir } = await load(t);
  const data = Array.from({ length: 196 }, (_, i) => ({ name: `样例${i}`, category: '早餐' }));
  await writeFile(file, JSON.stringify(data));
  await Promise.all(Array.from({ length: 8 }, (_, i) => ctx.command(`/吃什么 加 新菜${i}`)));
  assert.equal(ctx.sent.filter(m => m.text.includes('已添加')).length, 4);
  assert.equal(ctx.sent.filter(m => m.text.includes('已满 200')).length, 4);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 200);
  assert.deepEqual(await readdir(dir), ['custom.json']);
  const first = await send(ctx, '/吃什么 列表');
  assert.match(first.text, /1\/40/);
  const next = await click(ctx, first, '下一页');
  assert.match(next.text, /样例5 · 早餐/);
  assert.equal((await click(ctx, next, '上一页')).text, first.text);
  assert.match((await send(ctx, '/吃什么 列表 40')).text, /新菜/);
  assert.match((await send(ctx, '/吃什么 列表 41')).text, /页码/);
});

test('malformed menu is preserved, recommendations still work and later edits recover', async t => {
  const { ctx, file } = await load(t);
  for (const raw of ['[', '[{}]', 'null', '[{"name":"粥","category":"未知"}]']) {
    await writeFile(file, raw);
    assert.match((await send(ctx, '/吃什么 加 黑芝麻汤圆')).text, /失败/);
    assert.match((await send(ctx, '/吃什么 列表')).text, /失败/);
    const draw = await send(ctx, '/吃什么 早餐');
    picks(draw, '早餐');
    assert.match(draw.text, /只抽内置/);
    assert.equal(await readFile(file, 'utf8'), raw);
  }
  await writeFile(file, '[]');
  assert.match((await send(ctx, '/吃什么 加 黑芝麻汤圆')).text, /已添加/);
});

test('affordable staples have a single place in the menu and participate in meal draws', () => {
  const examples = [
    '黄焖鸡米饭', '隆江猪脚饭', '沙县拌面蒸饺', '拼好饭随机盲盒', '便利店关东煮+饭团',
    '肉夹馍', '土豆丝盖浇饭', '泡面加蛋加火腿肠', '酸辣粉', '广州炒河粉', '醋溜白菜',
  ];
  for (const name of examples) {
    const found = dishes.filter(item => item.name === name);
    assert.equal(found.length, 1, name);
    for (const key of ['午餐', '晚餐']) assert.ok(matches(key, found[0].category));
  }
  assert.equal(dishes.filter(d => d.name === '煎饼果子').length, 1);
});

test('single picks via commands and each button return one photo in the same message', async t => {
  const calls = [];
  const { ctx } = await load(t, { photo: async item => {
    calls.push(item.name);
    return `/workspace/mock/${calls.length}.jpg`;
  } });
  function check(message, filter) {
    const [name] = picks(message, filter);
    assert.equal(calls.at(-1), name);
    const images = message.elements.filter(e => e.type === 'image');
    assert.deepEqual(images.map(e => e.attrs.path), [`/workspace/mock/${calls.length}.jpg`]);
    return message;
  }
  check(await send(ctx, '/吃什么'), '午餐');
  const meal = check(await send(ctx, '/吃什么 晚餐'), '晚餐');
  const again = check(await click(ctx, meal, '再来一个'), '晚餐');
  const all = check(await click(ctx, again, '全池随便'), '随便');
  check(await click(ctx, all, '按餐段抽'), '午餐');
  assert.equal(calls.length, 5);
});

test('multiple picks, including buttons, never even request a photo', async t => {
  let calls = 0;
  const { ctx } = await load(t, { photo: async () => { calls++; return '/workspace/mock.jpg'; } });
  for (let n = 2; n <= 5; n++) {
    const initial = await send(ctx, `/吃什么 早餐 ${n}`);
    const again = await click(ctx, initial, '再来一组');
    const all = await click(ctx, again, '全池随便');
    const timed = await click(ctx, all, '按餐段抽');
    for (const msg of [initial, again, all, timed]) assert.ok(!msg.elements.some(e => e.type === 'image'));
  }
  assert.equal(calls, 0);
});

test('missing or failed photo leaves the text and both buttons usable', async t => {
  let calls = 0;
  const { ctx } = await load(t, { photo: async () => { if (++calls === 1) throw Error('offline'); } });
  const first = await send(ctx, '/吃什么 1');
  const second = await click(ctx, first, '再来一个');
  for (const msg of [first, second]) {
    picks(msg, '午餐');
    assert.deepEqual(msg.elements.map(e => e.type), ['text', 'button', 'button']);
  }
  assert.equal(calls, 2);
});

test('default cooldown is shared across users, buttons and pages, but isolated by conversation', async t => {
  let clock = 0;
  let calls = 0;
  const { ctx } = await load(t, { now: () => clock, cooldownMs: undefined, photo: () => { calls++; } });
  const msg = await send(ctx, '/吃什么 早餐');
  const all = button(msg, '全池随便');
  const room = { userId: 'two', conversationId: 'room' };
  await ctx.button({ id: 'another-plugin', messageId: 'message' }, room);
  await click(ctx, msg, '再来一个');
  clock = 2499;
  const sent = ctx.sent.length;
  assert.deepEqual((await ctx.button(all, room)).messages, []);
  assert.deepEqual((await ctx.button({ id: 'eat-page', payload: { page: 1 }, messageId: 'page' }, room)).messages, []);
  assert.equal(ctx.sent.length, sent);
  assert.equal(calls, 2);
  picks(only(await ctx.button(all, { ...room, conversationId: 'other' })), '随便');
  clock = 2500;
  picks(only(await ctx.button(all, room)), '随便');
  picks(await send(ctx, '/吃什么 晚餐'), '晚餐');
});

test('a rolling minute allows at most nine button replies plus the initial command', async t => {
  let clock = 0;
  const { ctx } = await load(t, { now: () => clock, cooldownMs: undefined });
  const msg = await send(ctx, '/吃什么 早餐');
  for (let i = 0; i < 9; i++) {
    clock = 2500 * i;
    await click(ctx, msg, '再来一个');
  }
  clock = 59_999;
  assert.deepEqual((await ctx.button(button(msg, '再来一个'), { conversationId: 'room' })).messages, []);
  assert.equal(ctx.sent.length, 10);
  clock = 60_000;
  await click(ctx, msg, '再来一个');
});

test('a new built-in overlapping an older custom dish leaves the rest of the menu usable', async t => {
  const { ctx, file } = await load(t, { random: () => 0.999999 });
  const before = [{ name: '土豆丝盖浇饭', category: '面' }, { name: '芋头焖鸭', category: '正餐' }];
  await writeFile(file, JSON.stringify(before));
  assert.match((await send(ctx, '/吃什么 列表')).text, /土豆丝盖浇饭.*\n.*芋头焖鸭/);
  assert.deepEqual(picks(await send(ctx, '/吃什么 正餐'), '正餐'), ['芋头焖鸭']);
  assert.ok(!picks(await send(ctx, '/吃什么 面 5'), '面', 5).includes('土豆丝盖浇饭'));
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), before);
  assert.match((await send(ctx, '/吃什么 删除 土豆丝盖浇饭')).text, /已删除/);
  assert.match((await send(ctx, '/吃什么 删除 土豆丝盖浇饭')).text, /内置/);
});

test('single and multiple picks display the current sender, including a different clicker', async t => {
  const { ctx } = await load(t, { photo: async () => '/workspace/mock.jpg' });
  for (const count of [1, 3]) {
    let msg = only(await ctx.command(`/吃什么 晚餐 ${count}`, { userId: 'a', username: '小饭团' }));
    assert.match(msg.text, /🎲 小饭团 抽的$/u);
    assert.ok(!msg.elements.some(e => e.type === 'at'));
    for (const [label, userId, name] of [
      [count === 1 ? '再来一个' : '再来一组', 'b', '豆花'], ['全池随便', 'c', '小面'], ['按餐段抽', 'd', '烧麦'],
    ]) {
      msg = only(await ctx.button(button(msg, label), { sender: { userId, displayName: name } }));
      assert.equal(msg.text.split('\n').at(-1), `🎲 ${name} 抽的`);
      assert.doesNotMatch(msg.text, /小饭团/);
      assert.equal(msg.elements.filter(e => e.type === 'image').length, count === 1 ? 1 : 0);
    }
  }
});

test('empty names fall back to a native mention of the actual sender, and nicknames stay on one line', async t => {
  const { ctx } = await load(t);
  const first = only(await ctx.command('/吃什么', { userId: 'sender-1', username: '  \n' }));
  const second = only(await ctx.button(button(first, '再来一个'), { userId: 'sender-2', username: 'sender-2' }));
  for (const [msg, id] of [[first, 'sender-1'], [second, 'sender-2']]) {
    assert.deepEqual(msg.elements.filter(e => e.type === 'at').map(e => e.attrs.id), [id]);
    assert.ok(!msg.text.includes(id));
    picks(msg, '午餐');
  }
  const safe = only(await ctx.command('/吃什么', { username: '阿米\n<@123>[点我](link)' }));
  assert.equal(safe.text.split('\n').at(-1), '🎲 阿米 ＜＠123＞［点我］(link) 抽的');
  assert.ok(!safe.elements.some(e => e.type === 'at'));
});
