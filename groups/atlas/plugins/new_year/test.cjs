'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { unlink } = require('node:fs/promises');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');
const plugin = require('./main.cjs');
const { snapshot } = require('./timeline.cjs');

const bj = date => Date.parse(date + '+08:00');
const view = date => snapshot(bj(date));

test('2027 covers every observed IANA civil offset; correct fractional offsets and summer time', () => {
  const { rows } = view('2026-12-31T20:00:00');
  const expected = new Set();
  for (const timeZone of Intl.supportedValuesOf('timeZone')) {
    const parts = new Intl.DateTimeFormat('en-US', {timeZone, timeZoneName: 'longOffset'})
      .formatToParts(Date.UTC(2027, 0, 1));
    const name = parts.find(p => p.type === 'timeZoneName').value;
    const match = /^GMT([+-])(\d\d):(\d\d)$/.exec(name);
    if (name === 'GMT') expected.add(0);
    else expected.add((match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])));
  }
  assert.deepEqual(rows.map(row => row.offset), [...expected].sort((a,b) => b-a));
  assert.equal(rows.length, 37);
  for (const [place, minutes] of Object.entries({
    查塔姆: 825, 奥克兰: 780, 悉尼: 660, 阿德莱德: 630, 布里斯班: 600, 达尔文: 570,
    尤克拉: 525, 仰光: 390, 加德满都: 345, 新德里: 330, 喀布尔: 270, 德黑兰: 210,
    纽芬兰: -210, 马克萨斯: -570, 纽埃: -660,
  })) assert.equal(rows.find(row => row.names.includes(place))?.offset, minutes, place);
});

test('exact transition on each local midnight, never a premature zero countdown', () => {
  const { rows } = view('2026-12-31T18:00:00');
  rows.forEach((row, i) => {
    assert.equal(snapshot(row.at-1).next, row);
    assert.equal(snapshot(row.at-1).left, '00:00:01');
    assert.equal(snapshot(row.at).done, i+1);
    assert.equal(snapshot(row.at).next, rows[i+1] ?? null);
  });
  const first = view('2026-12-31T18:00:00');
  assert.equal(first.done, 1);
  assert.equal(first.left, '00:15:00');
  assert.match(first.next.names, /查塔姆/);
});

test('Beijing evening, midnight, Newfoundland and final inhabited station', () => {
  for (const [date, done, place, when, left] of [
    ['2026-12-31T20:00:00', 4, '悉尼', '12/31 21:00', '01:00:00'],
    ['2026-12-31T23:59:59', 10, '北京', '01/01 00:00', '00:00:01'],
    ['2027-01-01T00:00:00', 11, '曼谷', '01/01 01:00', '01:00:00'],
    ['2027-01-01T11:00:00', 27, '纽芬兰', '01/01 11:30', '00:30:00'],
    ['2027-01-01T18:00:00', 36, '美属萨摩亚', '01/01 19:00', '01:00:00'],
  ]) {
    const v = view(date);
    assert.equal(v.year, 2027);
    assert.equal(v.done, done);
    assert.ok(v.next.names.includes(place));
    assert.equal(v.next.when, when);
    assert.equal(v.left, left);
  }
  for (const time of ['19:00:00', '23:59:59']) {
    const v = view(`2027-01-01T${time}`);
    assert.equal(v.year, 2027);
    assert.equal(v.done, 37);
    assert.equal(v.next, null);
    assert.equal(v.left, null);
  }
});

test('Jan 2 starts the next countdown and reads Jan offsets even when queried in July', () => {
  const v = view('2027-01-02T00:00:00');
  assert.equal(v.year, 2028);
  assert.equal(v.done, 0);
  assert.equal(v.next.when, '12/31 18:00');
  assert.equal(v.left, '363天 18:00:00');
  assert.equal(view('2027-07-01T00:00:00').rows[1].offset, 825);
  assert.equal(view('2028-01-01T10:00:00').year, 2028);
});

test('ordinary member /跨年 returns one actual PNG per query, no background actions', async t => {
  const host = await createTestContext({ now: bj('2026-12-31T20:00:00') });
  t.after(() => host.dispose());
  await host.load(plugin);
  assert.equal(host.getCommands().find(c => c.name === '跨年').permission, 'all');
  assert.equal(host.hasMiddleware(), false);
  for (const [hours, alt] of [[0, /4\/37 .*悉尼.*12\/31 21:00.*01:00:00/],
      [4, /11\/37 .*曼谷.*01\/01 01:00/], [19, /37\/37 .*新年快乐/]]) {
    await host.advance(hours*3600000);
    const res = await host.command('/跨年', { scene: 'group', isOwner: false, isAdmin: false });
    assert.equal(res.execution, 'succeeded', res.error);
    assert.equal(res.messages.length, 1);
    const [image] = res.messages[0].elements;
    assert.equal(res.messages[0].elements.length, 1);
    assert.equal(image.type, 'image');
    t.after(() => unlink(image.attrs.path));
    assert.match(image.attrs.alt, alt);
    const meta = await sharp(image.attrs.path).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, 1200);
    assert.ok(meta.height > 1600);
  }
  assert.deepEqual(host.wakes, []);
});
