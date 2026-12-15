import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPhotos } from './photos.mjs';

const sharp = createRequire(import.meta.url)('sharp');
const thumbnail = i => `https://img1.baidu.com/it/u=${i},123&fm=253&fmt=auto&f=JPEG?w=640&h=480`;
const hit = (name, i = 0) => ({ thumbURL: thumbnail(i), fromPageTitleEnc: `家常美食 ${name}` });
const response = (data, type = 'image/webp') => new Response(data, { headers: { 'content-type': type } });

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'food-photos-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Deterministic synthetic texture. No network or redistributable photo fixtures needed.
function texture(width = 480, height = 360) {
  const pixels = Buffer.alloc(width * height * 3);
  let value = 2025;
  for (let i = 0; i < pixels.length; i++) {
    value = (Math.imul(1664525, value) + 1013904223) >>> 0;
    pixels[i] = value >>> 24;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } });
}

function mock(bytes, type) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, ...options });
    const word = new URL(url).searchParams.get('word');
    if (word) return Response.json({ data: [hit(word), {}] });
    return response(bytes, type);
  };
  return { calls, request };
}

test('one request per dish, JPEG cache survives reloading, damaged cache is replaced', async t => {
  const dir = await temp(t);
  const { calls, request } = mock(await texture().webp().toBuffer());
  const photo = createPhotos({ dir, request });
  const [file, same] = await Promise.all([photo('红烧肉'), photo('红烧肉')]);
  assert.match(basename(file), /^[a-f0-9]{64}\.jpg$/);
  assert.equal(same, file);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0].url).searchParams.get('word'), '红烧肉');
  assert.equal(calls[1].url, thumbnail(0));
  assert.equal(calls[0].signal, calls[1].signal);
  assert.ok(calls.every(call => call.redirect === 'error'));
  const meta = await sharp(await readFile(file)).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 480, 360]);
  assert.equal(await createPhotos({ dir, request })('红烧肉'), file);
  assert.equal(calls.length, 2);
  await writeFile(file, Buffer.alloc(16_000));
  assert.equal(await photo('红烧肉'), file);
  assert.equal(calls.length, 4);
  assert.deepEqual(await readdir(dir), [basename(file)]);
});

test('cache evicts the oldest managed file only, including concurrent saves', async t => {
  const dir = await temp(t);
  const { request } = mock(await texture().png().toBuffer(), 'image/png');
  const photo = createPhotos({ dir, request, limit: 2 });
  await writeFile(join(dir, 'unrelated.jpg'), 'keep');
  const first = await photo('黄焖鸡米饭');
  await utimes(first, 1, 1);
  const recent = await Promise.all([photo('麻辣烫'), photo('隆江猪脚饭')]);
  assert.deepEqual((await readdir(dir)).sort(), ['unrelated.jpg', ...recent.map(path => basename(path))].sort());
});

test('rejects unrelated, ad, non-CDN and broken candidates, handles escaped apostrophes', async t => {
  const dir = await temp(t);
  const bytes = await texture().jpeg().toBuffer();
  const calls = [];
  const data = [hit('别的菜', 1), hit('红烧肉海报', 2), { ...hit('红烧肉', 3), adType: '1' },
    { ...hit('红烧肉'), thumbURL: 'https://img1.baidu.com.example.org/it/u=1,2&fm=3' },
    hit('红烧肉', 4), hit('红烧肉', 4), hit("'红烧肉'", 5)];
  const request = async url => {
    calls.push(url);
    if (url.includes('/search/')) return new Response(JSON.stringify({ data }).replaceAll("'", "\\'"));
    if (url === thumbnail(4)) return response(Buffer.alloc(20_000));
    return response(bytes, 'image/jpeg');
  };
  assert.ok(await createPhotos({ dir, request })('红烧肉'));
  assert.deepEqual(calls.slice(1), [thumbnail(4), thumbnail(5)]);
});

test('nothing is cached for errors, empty results, bad image data, tiny or blank images', async t => {
  const dir = await temp(t);
  const flat = await sharp({ create: { width: 480, height: 360, channels: 3, background: 'white' } })
    .png({ compressionLevel: 0 }).toBuffer();
  assert.ok(flat.length > 8192);
  for (const request of [
    async () => { throw Error('offline'); },
    async () => new Response('denied', { status: 403 }),
    async () => new Response('not json'),
    async () => Response.json({ data: [] }),
    mock(Buffer.alloc(16_000), 'text/html').request,
    mock(Buffer.alloc(2 * 1024 * 1024 + 1)).request,
    mock((await texture().jpeg().toBuffer()).subarray(0, 12_000), 'image/jpeg').request,
    mock(await texture(180, 160).webp().toBuffer()).request,
    mock(flat, 'image/png').request,
  ]) assert.equal(await createPhotos({ dir, request })('红烧肉'), undefined);
  assert.deepEqual(await readdir(dir), []);
});

test('timeout interrupts a slow search and leaves no pending or temporary file', async t => {
  const dir = await temp(t);
  let calls = 0;
  let aborted = 0;
  const photo = createPhotos({ dir, timeoutMs: 15, request: async (url, { signal }) => {
    calls++;
    try { await delay(1000, null, { signal }); }
    finally { if (signal.aborted) aborted++; }
  } });
  assert.equal(await photo('红烧肉'), undefined);
  assert.equal(await photo('红烧肉'), undefined);
  assert.deepEqual([calls, aborted], [2, 2]);
  assert.deepEqual(await readdir(dir), []);
});
