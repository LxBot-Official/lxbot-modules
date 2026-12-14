'use strict';

require('./symmetry.test.cjs');
require('./speed.test.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');
const plugin = require('./main.cjs');

async function setup(t) {
  const ctx = await createTestContext();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'image-tools-'));
  t.after(async () => {
    await ctx.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const outDir = path.join(dir, 'output');
  await ctx.load(plugin, { outDir });
  const gif = { path: path.join(dir, 'source.gif'), mimeType: 'image/gif' };
  const frames = [0xff0000ff, 0x00ff00ff, 0x0000ffff].map(colour => {
    const rgba = Buffer.alloc(4);
    rgba.writeUInt32BE(colour);
    return Buffer.alloc(4 * 4 * 4, rgba);
  });
  await sharp(Buffer.concat(frames), { raw: { width: 4, height: 12, channels: 4, pageHeight: 4 } })
    .gif({ delay: [80, 120, 160], loop: 0 }).toFile(gif.path);
  return { ctx, gif, dir, outDir };
}

function oneImage(res) {
  assert.equal(res.consumed, true);
  assert.equal(res.messages.length, 1);
  const { elements } = res.messages[0];
  assert.deepEqual(elements.map(el => el.type), ['image']);
  return elements[0].attrs;
}

test('both slash aliases and bare help return just the same packaged PNG with or without attachments', async t => {
  const { ctx, gif, outDir } = await setup(t);
  assert.deepEqual(ctx.getCommands().slice(0,3).map(c => [c.name, c.aliases ?? [], c.permission]), [
    ['图片处理', ['图片help'], 'all'], ['对称', ['sym', 'symmetry', '镜像'], 'all'], ['倍速', [], 'all'],
  ]);
  const source = await fs.readFile(path.join(__dirname, 'help.png'));
  const {format,width,height} = await sharp(source).metadata();
  assert.equal(format, 'png');
  assert.ok(width >= 1000 && height > 3*width && height < 5*width);
  await sharp(source).raw().toBuffer();
  const output = path.join(outDir, '图片处理帮助.png');
  for (const session of [{}, { images: [gif], replyTo: { text: '左对称' } }]) {
    for (const text of ['图片help', '/图片help', '/图片处理', '/图片处理 help', '/图片处理 帮助', '/图片处理 ?', '  图片HELP  ']) {
      const res = await ctx[text.startsWith('/') ? 'command' : 'message'](text, session);
      const image = oneImage(res);
      assert.equal(image.path, output);
      assert.equal(image.alt, '图片处理帮助');
      assert.ok(source.equals(await fs.readFile(image.path)), text);
    }
    await fs.unlink(output);
  }
  assert.deepEqual(await fs.readdir(outDir), []);
});

test('help covers the command catalogue and distinguishes standalone forms, ranges and units', () => {
  const { sections, intro, tips } = require('./help.cjs');
  const { catalog, parse } = require('./catalog.cjs');
  const rows = sections.flatMap(([,items])=>items);
  const byName = new Map(rows.map(([name,range,desc])=>[name,{range,desc}]));
  assert.equal(rows.length, byName.size);
  assert.deepEqual(new Set(byName.keys()), new Set([...catalog.keys(), '/镜像', '加速', '减速']));
  for (const [name,{range}] of catalog) {
    if (!range && name !== '对称') assert.equal(byName.get(name).range, '—', name);
  }
  for (const [name,value] of Object.entries({
    对称:'左 右 上 下 四向', '/镜像':'左 右 上 下 四向', 镜像:'—',
    倍速:'0.1～10 倍', 宽:'0.01～100 倍', 高:'0.01～100 倍', 缩放:'0.01～100 倍',
    螺旋:'−10～10', 旋转:'−360°～360°', 液化:'−100～−0.1\n0.1～100', 反液化:'−100～−0.1\n0.1～100',
    万花筒:'1～24 折 整数', 嵌套:'1～100 层 整数', 波浪:'1～100 像素', 马赛克:'1～100 像素', 半调:'1～16 像素',
    加速:'—', 减速:'—', 弹跳:'1～10', 抽搐:'1～10', 乱飞:'1～100',
  })) assert.equal(byName.get(name).range, value, name);
  assert.match(byName.get('镜像').desc, /镜像拼接/);
  assert.match(byName.get('/镜像').desc, /\/对称/);
  assert.match(byName.get('倍速').desc, /\/倍速 4.*\n.*弹跳 2倍速/);
  assert.deepEqual(parse(intro[2]).map(s=>s.name), ['左对称','液化','弹跳','倍速']);
  for (const s of ['引用','随图','36','/sym','/symmetry','倍速4','加速','减速','GIF']) {
    assert.ok([...intro,...tips].join(' ').includes(s), s);
  }
});

test('all symmetry aliases work for GIF files and each produces exactly one requested transformation', async t => {
  const { ctx, gif, outDir } = await setup(t);
  for (const [command, label, quoted] of [
    ['/对称 左', '左对称', false], ['/sym right', '右对称', true],
    ['/symmetry 上', '上对称', false], ['/镜像 下', '下对称', true],
  ]) {
    const res = await ctx.command(command, { files: [{ ...gif, kind: 'file', name: 'source.GIF', quoted }] });
    const attrs = oneImage(res);
    assert.equal(attrs.alt, label);
    assert.deepEqual((await sharp(attrs.path).metadata()).delay, [80, 120, 160]);
  }
  assert.equal((await fs.readdir(outDir)).length, 4);
});

test('same GIF routes to one shortcut at a time, with direct and quoted images and reusable output', async t => {
  const { ctx, gif, outDir } = await setup(t);
  const direct = { images: [gif], replyTo: { text: '减速' } };
  const quoted = { images: [{ ...gif, quoted: true }], replyTo: { text: '对称' } };
  for (const session of [direct, quoted]) {
    const mirrored = oneImage(await ctx.message('左对称', session));
    assert.equal(mirrored.alt, '左对称');
    assert.deepEqual((await sharp(mirrored.path).metadata()).delay, [80, 120, 160]);
    const sped = oneImage(await ctx.message('倍速4', session));
    assert.deepEqual((await sharp(sped.path).metadata()).delay, [20, 30, 40]);
    const chained = oneImage(await ctx.message('减速', { images: [{ path: mirrored.path, quoted: true }] }));
    assert.deepEqual((await sharp(chained.path).metadata()).delay, [160, 240, 320]);
  }
  assert.equal((await fs.readdir(outDir)).length, 6);
  for (const text of ['对称 倍速4吗', '倍速4 左对称吗', '图片处理', '/图片处理', '/镜像 左', '/倍速 4']) {
    const res = await ctx.message(text, quoted);
    assert.equal(res.passthrough, true, text);
    assert.equal(res.messages.length, 0);
  }
  assert.equal((await fs.readdir(outDir)).length, 6);
});

test('mixed attachments preserve direct static image priority for symmetry and GIF priority for speed', async t => {
  const { ctx, gif, dir } = await setup(t);
  const png = { path: path.join(dir, 'input.png'), mimeType: 'image/png' };
  await sharp(gif.path).png().toFile(png.path);
  const session = { images: [{ ...gif, quoted: true }, png] };
  const mirrored = oneImage(await ctx.message('对称 右', session));
  assert.equal((await sharp(mirrored.path).metadata()).format, 'png');
  const sped = oneImage(await ctx.message('加速', session));
  assert.deepEqual((await sharp(sped.path).metadata()).delay, [40, 60, 80]);
});

test('real mentions alongside attachments work without treating a mention as an avatar or matching chat', async t => {
  const { ctx, gif } = await setup(t);
  const self = { mentionsSelf: true, mentions: [{ userId: 'bot', nickname: '软糖酱', self: true }] };
  const other = { mentions: [{ userId: '100', memberNickname: '小 李', nickname: '小李' }] };
  for (const [text, mention] of [['对称@软糖酱', self], ['@小 李\u2005对称', other], ['对称', self], ['对称<@100>', other]]) {
    const res = await ctx.message(text, { ...mention, images: [{ ...gif, quoted: true }] });
    assert.equal(res.consumed, true);
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].elements.length, 4);
    const bare = await ctx.message(text, mention);
    assert.equal(bare.passthrough, true);
    assert.equal(bare.messages.length, 0);
  }
  const cmd = await ctx.command('/对称 @小 李 左', { ...other, images: [gif] });
  assert.equal(oneImage(cmd).alt, '左对称');
  assert.match((await ctx.command('/镜像 @软糖酱', self)).messages[0].text, /头像图片/);
  for (const text of ['对称@没人', '对称@软糖酱吗', '@软糖酱 你喜欢对称吗', '这张图对称@软糖酱']) {
    const chat = await ctx.message(text, { ...self, images: [gif] });
    assert.equal(chat.passthrough, true);
    assert.equal(chat.messages.length, 0);
  }
});

require('./motion.test.cjs');
require('./effects.test.cjs');
