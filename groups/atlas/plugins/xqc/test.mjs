import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from '@lxbot/plugin-sdk';
import * as plugin from './main.mjs';

async function setup(t) {
  const ctx = await createTestContext();
  t.after(() => ctx.dispose());
  await ctx.load(plugin);
  async function ask(command) {
    const result = await ctx.command(command);
    assert.equal(result.consumed, true);
    assert.equal(result.messages.length, 1);
    const [{ elements, text }] = result.messages;
    assert.deepEqual(elements, [{ type: 'text', attrs: { content: text } }]);
    assert.ok(text.length > 0 && text.length <= 600);
    assert.ok(text.split('\n').length <= 8);
    return text;
  }
  return { ctx, ask };
}

test('only explicit commands', async t => {
  const { ctx } = await setup(t);
  assert.equal(ctx.hasMiddleware(), false);
  for (const text of ['中午吃什么', 'CHAT CHAT', 'xqc hello', 'example /xqc hi', '/xqc2 hi']) {
    assert.equal((await ctx.command(text)).matched, false);
    assert.equal((await ctx.message(text)).passthrough, true);
  }
  assert.equal(ctx.sent.length, 0);
});

test('empty command and empty decode show both examples', async t => {
  const { ask } = await setup(t);
  const help = await ask('/xqc');
  assert.match(help, /\/xqc 中午吃什么/);
  assert.match(help, /\/xqc 解码 CHAT/);
  assert.equal(await ask('/xqc 解码  '), help);
  assert.match(await ask('/xqc 解码器'), /^CHAT CHAT, /);
});

test('medium intensity and longest daily phrase, no prefix or metadata', async t => {
  const { ask } = await setup(t);
  const expected = "CHAT CHAT, WHAT'S FOR— WHAT'S FOR LUNCH?! DUDE!";
  assert.equal(await ask('/xqc 中午吃什么'), expected);
  assert.equal(await ask('/xqc 今天中午吃啥？'), expected);
  assert.equal(await ask('/xqc 今晚开黑吗？再来一局！'),
    'CHAT CHAT, WANNA PLAY— WANNA PLAY TONIGHT?! DUDE!\nDUDE, LISTEN, ONE MORE— ONE MORE GAME! CHAT!');
  assert.match(await ask('/xqc 浣熊🍉'), /浣熊 🍉/);
});

test('decode joined shouts, stuttering and repeated game calls', async t => {
  const { ask } = await setup(t);
  assert.equal(await ask('/xqc 解码 CHAT CHAT WAITWAITWAIT'), '兄弟们，等一下。');
  assert.equal(await ask('/xqc 解码 CHAT CHAT WAITWAITWAIT— I-I-I CAN’T BELIEVE IT!'), '兄弟们，等一下，我不信！');
  assert.equal(await ask('/xqc 解码 BRO BRO he’s one HP he’s one HP PUSH PUSH PUSH! HOW IS HE NOT DEAD?!'),
    '兄弟，他只剩一滴血，快冲！\n他怎么还没死？');
});

test('subtitle cleanup', async t => {
  const { ask } = await setup(t);
  assert.equal(await ask('/xqc 解码 1\n00:00:01,200 --> 00:00:03,000\nChat, chat, um, what is going on?!'),
    '兄弟们，什么情况？');
});

test('never emit mention elements or active mention syntax in either direction', async t => {
  const { ask } = await setup(t);
  for (const prefix of ['/xqc ', '/xqc 解码 ']) {
    const result = await ask(prefix + '@everyone <@123> [CQ:at,qq=all] <qqbot-at-user id="x"/> &#64;here \u202e');
    assert.doesNotMatch(result, /[@<>\[\]&\u202e]/u);
    assert.match(result, /＠/u);
  }
});

test('short refusal for input, output expansion and line limits', async t => {
  const { ask } = await setup(t);
  for (const input of ['x'.repeat(321), '解码 ' + 'CHAT '.repeat(200), '晚安'.repeat(80), '啊！'.repeat(9), '解码 ' + 'gg!'.repeat(9)]) {
    assert.match(await ask('/xqc ' + input), /太长/);
  }
});
