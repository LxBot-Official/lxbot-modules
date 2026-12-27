'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');
const plugin = require('./main.cjs');
const { render } = require('./render.cjs');

const base = 'https://arxiv.org/abs/2402.00001';
const fixture = `<!DOCTYPE html><html><head>
  <meta name='citation_title' content='A &lt; B &amp; Example'>
  <meta property="og:url" content="${base}v2" />
  <meta content='2402.00001' name='citation_arxiv_id'>
  <meta name='citation_date' content='2024/02/01'>
  <meta name='citation_online_date' content='2024/02/04'>
  <meta name='citation_author' content='Example, Jo'>
  <meta name='citation_abstract' content='Examples in two languages: 中文示例. &lt;span&gt; &amp; 5 &gt; 3.'>
  </head><body><div class="authors"><span>Authors:</span><a href="/">Jo Example</a></div>
  <span class="primary-subject">Example field (cs.AI)</span></body></html>`;
const response = (data = fixture, status = 200) => new Response(data, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

async function setup(t, request = () => response()) {
  const ctx = await createTestContext();
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-'));
  t.after(async () => { await ctx.dispose(); await fs.rm(outDir, { recursive: true, force: true }); });
  let now = 0;
  const calls = [];
  await ctx.load(plugin, { now: () => now, outDir, request: (...args) => { calls.push(args); return request(...args); } });
  assert.equal(ctx.hasMiddleware(), true);
  assert.deepEqual(ctx.getCommands(), []);
  return { ctx, calls, tick(ms = 3100) { now += ms; } };
}

test('recognizes only paper links; strips transport details, not revision', () => {
  for (const [url, expected] of [
    ['<https://arxiv.org/pdf/2402.00001v2.pdf?src=chat#page=3>', '2402.00001v2'],
    ['看看：https://arxiv.org/abs/2402.00001，怎么样？', '2402.00001'],
    ['[read](http://www.arxiv.org/abs/0704.0001v3)', '0704.0001v3'],
    ['arxiv.org/pdf/hep-th/9901001v3.pdf.', 'hep-th/9901001v3'],
    ['https://arxiv.org/abs/2402.00001/ https://arxiv.org/pdf/2402.00002', '2402.00001']
  ]) assert.equal(plugin.target(url), expected, url);
});

test('commands, quotes, non-paper paths, malformed and lookalike domains never fetch', async t => {
  const { ctx, calls } = await setup(t);
  for (const input of ['/help ' + base, 'https://example.org/?redirect=' + base, 'https://arxiv.org:9000/abs/2402.00001',
    'https://arxiv.org.evil.org/abs/2402.00001', 'https://fake.arxiv.org/pdf/2402.00001',
    'https://arxiv.org@evil.org/abs/2402.00001', 'https://example.org@arxiv.org/abs/2402.00001',
    'https://arxiv.org/search?query=2402.00001', 'https://arxiv.org/abs/2413.00001', 'ftp://arxiv.org/pdf/2402.00001',
    'arXiv:2402.00001', base + 'v0', base + '/other', base + '%2f', base + '.exe', '`' + base + '`']) {
    const r = await ctx.message(input);
    assert.equal(r.passthrough, true, input);
    assert.equal(r.backgroundCount, 0);
    assert.equal(r.messages.length, 0);
  }
  const reply = await ctx.message(base, { replyTo: { messageId: 'm1', text: 'original' } });
  assert.equal(reply.passthrough, true);
  assert.equal(calls.length, 0);
});

test('middleware → official /abs/ request → real PNG + canonical revision button; dedup and cooldown', async t => {
  const { ctx, calls, tick } = await setup(t);
  const r = await ctx.message('http://www.arxiv.org/pdf/2402.00001.pdf?redirect=https://example.org/#page=3');
  assert.equal(r.consumed, true);
  assert.equal(r.messages.length, 1);
  const [image, link] = r.messages[0].elements;
  assert.equal(image.type, 'image');
  assert.equal(link.type, 'link');
  assert.equal(link.attrs.url, base + 'v2');
  const meta = await sharp(await fs.readFile(image.attrs.path)).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 1120);
  assert.ok(meta.height > 500 && meta.height < 2100);
  assert.equal(calls[0][0], base);
  assert.equal(calls[0][1].redirect, 'error');
  assert.ok(calls[0][1].signal);
  assert.equal((await ctx.message('https://arxiv.org/abs/2402.00002')).passthrough, true);
  tick();
  assert.equal((await ctx.message(base + 'v2')).messages.length, 0);
  assert.equal((await ctx.message(base)).messages.length, 0);
  assert.equal(calls.length, 1);
  tick(61000);
  const second = await ctx.message('[分享]\njump_url: ' + base + 'v2', { nativeShare: true });
  assert.equal(second.consumed, true);
  assert.equal(calls[1][0], base + 'v2');
});

test('discussion, attachments and group mentions keep their normal routing', async t => {
  const { ctx, tick } = await setup(t);
  for (const [content, options] of [
    ['看看：' + base + '，有道理吗', {}], [base, { scene: 'group', mentionsSelf: true }],
    [base, { images: [{ path: '/workspace/inbox/a.png' }] }], [base, { mentions: [{ userId: 'u2', self: false }] }]
  ]) {
    tick(61000);
    const r = await ctx.message(content, options);
    assert.equal(r.passthrough, true);
    assert.equal(r.backgroundCount, 1);
    assert.equal(r.messages.length, 1);
  }
});

test('unavailable, oversized, wrong MIME, wrong version and incomplete pages silently pass through', async t => {
  const failures = [() => { throw new Error('offline'); }, () => response('', 302), () => response('', 404),
    () => response('', 429), () => new Response('not HTML'), () => response('x'.repeat(1048577)),
    () => response('<title>Hold on</title>'), () => response(fixture.replace('v2', 'v3'))];
  const { ctx, calls, tick } = await setup(t, () => failures.shift()());
  const count = failures.length;
  for (let i = 0; i < count; i++) {
    tick();
    const r = await ctx.message(base + 'v2');
    assert.equal(r.passthrough, true);
    assert.equal(r.messages.length, 0);
  }
  assert.equal(calls.length, count);
  await assert.rejects(plugin.requestPage('../invalid', () => assert.fail('invalid ID must not fetch')), /Invalid arXiv ID/);
});

test('HTML extraction preserves author order, dates and entities; long multilingual PNG stays bounded', async () => {
  const p = await plugin.parse(fixture, '2402.00001v2');
  assert.equal(p.id, '2402.00001v2');
  assert.deepEqual(p.authors, ['Jo Example']);
  assert.equal(p.category, 'Example field (cs.AI)');
  assert.equal(p.title, 'A < B & Example');
  assert.equal(p.revised, '2024/02/04');
  assert.equal(p.submitted, '2024/02/01');
  assert.match(p.abstract, /<span> & 5 > 3/);
  const png = await render({ ...p, title: '模型'.repeat(200), abstract: 'Token'.repeat(500), authors: ['作者'.repeat(80)], total: 120 });
  const meta = await sharp(png).metadata();
  assert.ok(meta.height <= 2100);
});
