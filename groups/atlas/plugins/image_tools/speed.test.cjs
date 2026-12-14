'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');
const plugin = require('./main.cjs');
const { inspect, timeline, transform, MAX_BYTES } = require('./gif.cjs');

// Tiny transparent GIF fixture. Each update paints just one pixel. Frame 2
// restores the previous canvas, frame 3 clears its rectangle after display.
function fixture({ ticks = Array(8).fill(4), loop = 0, controls = true } = {}) {
  const parts = [Buffer.from('GIF89a'), Buffer.from([
    3, 0, 1, 0, 0x81, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255,
  ])];
  if (loop !== null) parts.push(Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'),
    Buffer.from([3, 1, loop & 255, loop >> 8, 0]));
  parts.push(Buffer.from([0x21, 0xfe, 8, 0x21, 0xf9, 4, 1, 99, 4, 0, 0, 0]));
  const changes = [[0,1,1],[1,2,1],[2,3,3],[1,2,2],[2,1,1],[0,3,1],[1,1,1],[2,2,1]];
  ticks.forEach((delay, i) => {
    const [x, colour, disposal] = changes[i % changes.length];
    if (controls) parts.push(Buffer.from([0x21, 0xf9, 4, disposal * 4 + 1, delay & 255, delay >> 8, 0, 0]));
    const codes = 4 | (colour << 3) | (5 << 6); // 3-bit clear, pixel, end
    parts.push(Buffer.from([0x2c, x, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, codes & 255, codes >> 8, 0]));
  });
  return Buffer.concat([...parts, Buffer.from([0x3b])]);
}
const delays = data => inspect(data).frames.map(f => f.ticks);
const rgba = data => sharp(data, { animated: true }).ensureAlpha().raw().toBuffer();

async function harness(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gif-speed-test-'));
  const file = path.join(dir, 'a.gif');
  await fs.writeFile(file, fixture());
  const ctx = await createTestContext();
  t.after(async () => {
    await ctx.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await ctx.load(plugin, { outDir: path.join(dir, 'out') });
  return { ctx, dir, image: { path: file, mimeType: 'image/gif' } };
}
async function imageResult(res) {
  assert.equal(res.consumed, true);
  assert.equal(res.messages.length, 1);
  const elements = res.messages[0].elements;
  assert.equal(elements.length, 1);
  assert.equal(elements[0].type, 'image', res.messages[0].text);
  assert.match(elements[0].attrs.path, /\.gif$/);
  return fs.readFile(elements[0].attrs.path);
}

test('SDK middleware accepts direct and quoted GIFs, presets and decimals', async t => {
  const { ctx, image } = await harness(t);
  assert.ok(ctx.hasMiddleware());
  const quoted = { images: [{ ...image, quoted: true }], replyTo: { text: '随便一句话' } };
  for (const [msg, session, expected] of [
    ['倍速', quoted, Array(8).fill(4)], ['倍速4', quoted, [2, 2, 2, 2]], ['倍速 4', { images: [image] }, [2, 2, 2, 2]],
    ['加速', quoted, Array(8).fill(2)], ['减速', { images: [image] }, Array(8).fill(8)],
    ['倍速0.5', quoted, Array(8).fill(8)], [' 倍速 ２× ', quoted, Array(8).fill(2)],
  ]) {
    const output = await imageResult(await ctx.message(msg, session));
    assert.deepEqual(delays(output), expected);
  }
  assert.deepEqual(await fs.readFile(image.path), fixture());
});

test('slash command, file attachments, direct GIF preferred, one native image', async t => {
  const { ctx, dir, image } = await harness(t);
  assert.deepEqual(ctx.getCommands().filter(c => c.name === '倍速').map(c => [c.name, c.permission]), [['倍速', 'all']]);
  const res = await ctx.command('/倍速 4', { files: [{ path: image.path, kind: 'file', name: 'A.GIF', quoted: true }] });
  assert.equal(res.matched, true);
  assert.deepEqual(delays(await imageResult(res)), [2, 2, 2, 2]);
  const other = path.join(dir, 'other.gif');
  await fs.writeFile(other, fixture({ ticks: [20, 40] }));
  const direct = await ctx.command('/倍速 0.5', { images: [{ ...image, quoted: true }, { path: other }] });
  assert.deepEqual(delays(await imageResult(direct)), [40, 80]);
});

test('short 160 ms GIF at 8x or 10x sends two 20 ms frames with the original first and last poses', async t => {
  const { ctx, image } = await harness(t);
  const source = fixture({ ticks: [4, 4, 4, 4], loop: 3 });
  await fs.writeFile(image.path, source);
  const pixels = await rgba(source);
  const expected = Buffer.concat([pixels.subarray(0, 12), pixels.subarray(-12)]);
  for (const result of [
    await ctx.message('倍速 8', { images: [image] }),
    await ctx.command('/倍速 10', { images: [{ ...image, quoted: true }] }),
  ]) {
    const output = await imageResult(result);
    assert.deepEqual(delays(output), [2, 2]);
    assert.deepEqual(await rgba(output), expected);
    assert.equal((await sharp(output).metadata()).loop, (await sharp(source).metadata()).loop);
  }
});

test('clamp includes sub-40 ms rounding, keeps normal 40 ms sampling and retimes two-frame GIFs', async () => {
  assert.deepEqual(timeline([5, 5, 5], 4), [{ index: 0, delay: 2 }, { index: 2, delay: 2 }]);
  assert.deepEqual(timeline([4, 4, 4, 4], 4).map(f => f.index), [0, 2]);
  for (const [ticks, rate] of [[[4, 4], 4], [[1, 1], 10], [[1, 2], 1]]) {
    const source = fixture({ ticks });
    const output = await transform(source, rate);
    assert.deepEqual(delays(output), [2, 2]);
    assert.deepEqual(await rgba(output), await rgba(source));
  }
});

test('clamping a loop with identical endpoints keeps the intervening motion', async () => {
  const source = await sharp(Buffer.from([255,0,0, 0,255,0, 255,0,0]), {
    raw: { width: 1, height: 3, pageHeight: 1, channels: 3 },
  }).gif({ delay: [40, 40, 40] }).toBuffer();
  const output = await transform(source, 10);
  assert.deepEqual(delays(output), [2, 2]);
  assert.deepEqual(await rgba(output), (await rgba(source)).subarray(0, 8));
});

test('ordinary chat, bare presets without media, and quoted text pass through', async t => {
  const { ctx, image } = await harness(t);
  for (const text of ['加速', '减速', '倍速4', '倍速 0.5']) {
    assert.equal((await ctx.message(text, { replyTo: { text: '[图片]' } })).passthrough, true);
  }
  for (const text of ['加速一下', '加速器', '要不要加速', '我开倍速4', '倍速4还不错', '倍速吗', '减速带', '/倍速 4', '好']) {
    const res = await ctx.message(text, { images: [image], replyTo: { text: '倍速4' } });
    assert.equal(res.passthrough, true, text);
    assert.equal(res.messages.length, 0);
  }
  assert.equal((await ctx.message('加速', { images: [image], nativeShare: true })).passthrough, true);
});

test('usage and clear errors for invalid, static, missing, corrupt or oversized inputs', async t => {
  const { ctx, dir, image } = await harness(t);
  for (const text of ['/倍速', '/倍速 foo', '/倍速 4 5', '/倍速 4']) {
    assert.match((await ctx.command(text)).messages[0].text, /引用或附带 GIF/);
  }
  for (const msg of ['倍速-2', '倍速0', '倍速0.01', '倍速11']) {
    assert.match((await ctx.message(msg, { images: [image] })).messages[0].text, /0.1 到 10/);
  }
  assert.match((await ctx.command('/倍速 -1', { images: [image] })).messages[0].text, /0.1 到 10/);
  const bad = path.join(dir, 'bad.gif');
  const send = async () => (await ctx.message('倍速4', { images: [{ path: bad }] })).messages[0].text;
  assert.match(await send(), /过期/);
  await fs.writeFile(bad, 'not-gif');
  assert.match(await send(), /原 GIF/);
  await fs.writeFile(bad, fixture({ ticks: [4] }));
  assert.match(await send(), /只有一帧/);
  await fs.writeFile(bad, fixture().subarray(0, -2));
  assert.match(await send(), /损坏/);
  await fs.truncate(bad, MAX_BYTES + 1);
  assert.match(await send(), /12 MiB/);
});

test('timing-only path touches exactly delay bytes, even with fake GCE in a comment', async () => {
  const src = fixture({ ticks: [7, 11, 5, 9], loop: 17 });
  const result = await transform(src, 0.5);
  assert.deepEqual(delays(result), [14, 22, 10, 18]);
  const expected = Buffer.from(src);
  for (const frame of inspect(src).frames) expected.writeUInt16LE(frame.ticks * 2, frame.control + 4);
  assert.deepEqual(result, expected);
  assert.deepEqual(await transform(src, 1), src);
  assert.deepEqual(await rgba(result), await rgba(src));
});

test('missing controls are inserted, missing or zero delays default to 100 ms', async () => {
  for (const controls of [false, true]) {
    const src = fixture({ ticks: [0, 0, 0], controls });
    assert.deepEqual(delays(await transform(src, 2)), [5, 5, 5]);
  }
});

test('sampled frames retain composited colours, transparency, disposal effects and loop semantics', async () => {
  for (const loop of [null, 0, 1, 6, 65535]) {
    const src = fixture({ loop });
    const output = await transform(src, 4);
    const oldInfo = inspect(src), info = inspect(output);
    if (loop === null) assert.equal(info.loop, null);
    else assert.deepEqual(output.subarray(info.loop.start, info.loop.end), src.subarray(oldInfo.loop.start, oldInfo.loop.end));
    assert.deepEqual(delays(output), [2, 2, 2, 2]);
    const before = await rgba(src), after = await rgba(output);
    for (let i = 0; i < 4; i++) assert.deepEqual(after.subarray(i * 12, i * 12 + 12), before.subarray(i * 24, i * 24 + 12));
    assert.equal(after[4 + 3], 0);
    assert.equal(after[2 * 12 + 4 + 3], 0);
  }
});

test('variable delays use cumulative rounding, preserve holds and never emit a 10 ms frame', () => {
  assert.deepEqual(timeline([4,4,4,4,4,4,4,4], 4).map(p => p.index), [0,2,4,6]);
  assert.deepEqual(timeline([2, 20], 2).map(p => p.delay), [2, 9]);
  assert.deepEqual(timeline([20, 2], 2).map(p => p.delay), [9, 2]);
  for (const rate of [0.1, 0.5, 1.3, 1.5, 2.5, 4, 8, 10]) {
    const ticks = [3, 5, 100, 6, 3, 7, 5, 11, 90, 1, 3];
    const result = timeline(ticks, rate);
    assert.equal(result.reduce((s, f) => s + f.delay, 0), Math.round(ticks.reduce((a, b) => a + b) / rate));
    assert.ok(result.every(f => f.delay >= 2));
    assert.ok(result.find(f => f.index === 2).delay >= 100 / rate - 2);
  }
});

test('bound frame count, canvas, area, unrepresentable duration and bad GIF blocks', async () => {
  assert.throws(() => inspect(fixture({ ticks: Array(501).fill(4) })), /500 帧/);
  const tooWide = fixture(); tooWide.writeUInt16LE(4097, 6);
  assert.throws(() => inspect(tooWide), /4096/);
  const huge = fixture(); huge.writeUInt16LE(4096, 6); huge.writeUInt16LE(4096, 8);
  assert.throws(() => inspect(huge), /4800/);
  assert.throws(() => timeline([65535, 4], 0.5), /上限/);
  const bad = fixture(); bad[inspect(bad).frames[0].image + 10] = 0;
  await assert.rejects(transform(bad, 2), /损坏/);
  const valid = fixture();
  for (let i = 0; i < valid.length; i++) assert.throws(() => inspect(valid.subarray(0, i)), /损坏|动图/);
});
