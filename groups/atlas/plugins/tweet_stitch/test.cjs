'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');
const plugin = require('./main.cjs');

const id = '1234567890123456789';
const link = `https://x.com/example/status/${id}?s=20`;
const api = `https://api.fxtwitter.com/status/${id}`;
const urls = [1,2,3,4].map(n => `https://pbs.twimg.com/media/fake_${n}.jpg?name=orig`);
const all = urls.map(url => ({ type: 'photo', url }));
const data = (overrides = {}) => ({ code: 200, tweet: { id, possibly_sensitive: false, media: { all }, ...overrides } });
const solid = (width, height, background) => sharp({create:{width,height,channels:3,background}}).png().toBuffer();
async function setup(t, get) {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stitch-'));
  const ignoreFile = path.join(outDir, 'ignore.json');
  const ctx = await createTestContext();
  t.after(async () => { await ctx.dispose(); await fs.rm(outDir, { force: true, recursive: true }); });
  await ctx.load(plugin, { outDir, ignoreFile, get });
  return { ctx, ignoreFile };
}

test('accept only one official status link or positive decimal ID; no URL pass-through', () => {
  for (const arg of [id, `横 ${link}`, `https://mobile.twitter.com/i/web/status/${id}/photo/4`]) {
    assert.deepEqual(plugin.parse(arg), {id, vertical:false});
  }
  for (const arg of ['', '0', '-1', '1e5', `${link} ${link}`, `https://x.com.evil.test/a/status/${id}`,
    `https://example.test/?u=${link}`, `https://a@x.com/i/status/${id}`, `https://x.com:4000/i/status/${id}`]) {
    assert.equal(plugin.parse(arg), null);
  }
});

test('fail closed on sensitive, missing flags, private posts, mismatched IDs and unsupported media', () => {
  for (const input of [{...data(),possibly_sensitive:true},data({possibly_sensitive:true}),data({possibly_sensitive:undefined}),
    data({raw_tweet:{possibly_sensitive:true}}),data({author:{protected:true}}),data({id:'1'}),data({media:null}),
    data({media:{all:all.slice(0,1)}}),data({media:{all:[...all,all[0]]}}),data({media:{all:[all[0],{...all[1],type:'video'}]}})]) {
    assert.throws(() => plugin.photos(input,id));
  }
});

test('allow only canonical HTTPS media on pbs; strip query and refuse other paths', () => {
  const parse = url => plugin.photos(data({media:{all:[all[0],{type:'photo',url}]}}),id)[1];
  assert.equal(parse('https://pbs.twimg.com/media/fake_2?format=jpg&name=small&extra=1'),urls[1]);
  for (const url of ['http://pbs.twimg.com/media/a.jpg','https://pbs.twimg.com@example.test/media/a.jpg',
    'https://pbs.twimg.com/media/../x.jpg','https://pbs.twimg.com/media/%2f.jpg','https://pbs.twimg.com/media/a.svg',
    'https://pbs.twimg.com/profile_images/a.jpg','https://pbs.twimg.com:4000/media/a.jpg']) {
    assert.throws(() => parse(url));
  }
});

test('slash command returns a single ordered, gapless picture; bare links pass through', async t => {
  const colors = ['#ff0000','#00ff00','#0000ff','#ffff00'];
  const calls = [];
  const { ctx } = await setup(t, async (url,max,signal) => {
    assert(!signal.aborted);
    calls.push([url,max]);
    if (url === api) return Buffer.from(JSON.stringify(data()));
    const i = urls.indexOf(url);
    return solid(i === 0 ? 33 : 32,64,colors[i]);
  });
  assert(!ctx.hasMiddleware());
  assert((await ctx.message(link)).passthrough);
  assert(!(await ctx.command(link)).matched);
  assert.equal(calls.length,0);
  const res = await ctx.command(`/拼推 ${link}`);
  assert.deepEqual(calls,[[api,1024**2],...urls.map(url => [url,12*1024**2])]);
  assert(res.matched && res.consumed && res.sentCount === 1);
  assert.equal(ctx.sent.length,1);
  const elements = ctx.sent[0].elements;
  assert.equal(elements.length,1);
  assert.equal(elements[0].type,'image');
  const image = sharp(elements[0].attrs.path);
  const {data: pixels, info} = await image.removeAlpha().raw().toBuffer({resolveWithObject:true});
  assert.deepEqual([info.width,info.height],[129,64]);
  for (const [i,color] of colors.entries()) {
    const x = i * 32 + 16;
    const p = (info.width * 32 + x) * 3;
    const target = Buffer.from(color.slice(1),'hex');
    assert(target.every((c,j)=>Math.abs(pixels[p+j]-c)<5));
  }
});

test('vertical numeric mode scales proportionally to the smaller width', async t => {
  const {ctx} = await setup(t, url => url === api ? Buffer.from(JSON.stringify(data({media:{all:all.slice(0,2)}}))) :
    url === urls[0] ? solid(80,40,'red') : solid(40,40,'blue'));
  const res = await ctx.command(`/拼推 竖 ${id}`);
  const {width,height} = await sharp(res.messages[0].elements[0].attrs.path).metadata();
  assert.deepEqual([width,height],[40,60]);
});

test('block ignored senders and sensitive posts before downloading any pictures', async t => {
  const calls = [];
  const {ctx,ignoreFile} = await setup(t, url => {
    calls.push(url);
    return Buffer.from(JSON.stringify(data({possibly_sensitive:true})));
  });
  await fs.writeFile(ignoreFile, JSON.stringify({userIds:['id-a'],names:['name-b']}));
  const cmd = `/拼推 ${link}`;
  await ctx.command(cmd,{userId:'id-a'});
  await ctx.command(cmd,{username:'name-b'});
  assert.deepEqual(calls,[]);
  assert.equal(ctx.sent.length,0);
  await ctx.command(cmd);
  assert.deepEqual(calls,[api]);
  assert.match(ctx.sent[0].text,/受限/);
});

test('no partial result on failed image, next command remains usable', async t => {
  const {ctx} = await setup(t, url => url === api ? Buffer.from(JSON.stringify(data())) :
    url === urls[0] ? solid(10,10,'red') : Buffer.from('not an image'));
  await ctx.command(`/拼推 ${id}`);
  await ctx.command('/拼推');
  assert.match(ctx.sent[0].text,/未能/);
  assert.match(ctx.sent[1].text,/用法/);
  assert(ctx.sent.every(r => r.elements.every(e => e.type === 'text')));
});

test('bound canvas dimensions and area even for very wide inputs', () => {
  for (const vertical of [false,true]) {
    for (const [width,height] of [[4096,4096],[14000,800],[1024,16000]]) {
      const sheet = plugin.layout(Array(4).fill({width,height}),vertical);
      assert(sheet.width <= 8192 && sheet.height <= 8192 && sheet.width*sheet.height <= 12000000);
    }
  }
});

test('HTTP redirects and overlong bodies are rejected without retries', async t => {
  const https = require('node:https');
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const responses = [
    [302, {location:'https://example.test/'}, []],
    [200, {'content-length':'10'}, []],
    [200, {}, [Buffer.from('1234'),Buffer.from('5678')]],
    [200, {}, [Buffer.from('ok')]]
  ];
  const calls = t.mock.method(https, 'get', (_url, _options, callback) => {
    const [statusCode, headers, chunks] = responses.shift();
    const res = Object.assign(Readable.from(chunks), {statusCode,headers,complete:true});
    queueMicrotask(() => callback(res));
    return new EventEmitter();
  });
  const read = () => plugin.download(api, 6, new AbortController().signal);
  await assert.rejects(read(),/response/);
  await assert.rejects(read(),/response/);
  await assert.rejects(read(),/size|truncated/);
  assert.equal((await read()).toString(),'ok');
  assert.equal(calls.mock.callCount(),4);
});
