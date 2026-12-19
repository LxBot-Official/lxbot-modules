'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTestContext } = require('@lxbot/plugin-sdk');
const pixiv = require('./main.cjs');

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZI0AAAAASUVORK5CYII=',
  'base64'
);

function temporaryDirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pixiv-card-'));
  const cacheDir = path.join(root, 'cache');
  const outDir = path.join(root, 'out');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { cacheDir, outDir };
}

function publicFixture(overrides = {}) {
  return {
    error: false,
    body: {
      id: '12345678',
      title: '春日的蓝色练习',
      userName: '示例画师',
      userId: '9988',
      pageCount: 1,
      xRestrict: 0,
      urls: {
        original: 'https://i.pximg.net/img-original/img/2026/01/01/00/00/00/12345678_p0.png',
        regular: 'https://i.pximg.net/img-master/img/2026/01/01/00/00/00/12345678_p0_master1200.jpg'
      },
      tags: { tags: [{ tag: '原创' }, { tag: '春日' }] },
      total_view: 12345,
      total_bookmarks: 678,
      total_comments: 91,
      ...overrides
    }
  };
}

test('Pixiv URL extraction accepts artwork, language-prefixed, short and QQ share links', () => {
  const cases = [
    ['https://pixiv.net/artworks/12345678', '12345678'],
    ['https://www.pixiv.net/artworks/12345678?utm_source=share', '12345678'],
    ['https://www.pixiv.net/en/artworks/12345678', '12345678'],
    ['https://www.pixiv.net/zh-hans/artworks/12345678/', '12345678'],
    ['https://pixiv.net/i/12345678', '12345678'],
    ['[卡片消息] 图文H5\njump_url: https://www.pixiv.net/en/artworks/12345678?share=1', '12345678']
  ];
  for (const [input, id] of cases) {
    assert.equal(pixiv.extractPixivUrl(input).id, id, input);
  }
  assert.equal(pixiv.extractPixivUrl('https://pixiv.net/member_illust.php?mode=medium&illust_id=12345678').id, '12345678');
  assert.equal(pixiv.extractPixivUrl('https://pixiv.net.evil/artworks/12345678'), null);
  assert.equal(pixiv.extractPixivUrl('https://pixiv.net:8443/artworks/12345678'), null);
  assert.equal(pixiv.extractPixivUrl('https://pixiv.net/artworks/not-a-number'), null);
  assert.equal(
    pixiv.extractPixivUrl('[分享卡片]', { jump_url: 'https://www.pixiv.net/i/12345678' }).id,
    '12345678'
  );
});

test('全年龄单图下载带 Pixiv Referer，并生成含作品元数据的本地卡片', async t => {
  const { cacheDir, outDir } = temporaryDirs(t);
  const requests = [];
  const result = await pixiv.generateCard(
    { text: '看看 https://www.pixiv.net/en/artworks/12345678' },
    {
      cacheDir,
      outDir,
      requestJson: async (url, options) => {
        requests.push({ type: 'json', url, options });
        return publicFixture();
      },
      requestBuffer: async (url, options) => {
        requests.push({ type: 'image', url, options });
        return PNG_1X1;
      }
    }
  );

  assert.equal(result.type, 'image');
  assert.equal(result.card.id, '12345678');
  assert.equal(result.card.title, '春日的蓝色练习');
  assert.equal(result.card.authorName, '示例画师');
  assert.deepEqual(result.card.tags, ['原创', '春日']);
  assert.deepEqual(result.card.stats, { views: 12345, bookmarks: 678, comments: 91 });
  assert.equal(result.card.pageCount, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].type, 'json');
  assert.match(requests[0].url, /ajax\/illust\/12345678/);
  assert.equal(requests[0].options.headers.Referer, 'https://www.pixiv.net/');
  assert.equal(requests[1].type, 'image');
  assert.match(requests[1].url, /^https:\/\/i\.pximg\.net\//);
  assert.equal(requests[1].options.headers.Referer, 'https://www.pixiv.net/');
  assert.ok(result.previewPath && fs.existsSync(result.previewPath));
  assert.ok(fs.existsSync(result.path));
  assert.equal(fs.readFileSync(result.path).subarray(1, 4).toString('ascii'), 'PNG');
});

test('全年龄多图只发送首图并保留总页数', async t => {
  const { cacheDir, outDir } = temporaryDirs(t);
  let imageRequests = 0;
  const result = await pixiv.generateCard(
    { url: 'https://pixiv.net/artworks/22334455' },
    {
      cacheDir,
      outDir,
      requestJson: async () => publicFixture({
        id: '22334455',
        title: '多图作品',
        pageCount: 5,
        urls: { original: 'https://i.pximg.net/img-original/22334455_p0.png' }
      }),
      requestBuffer: async () => {
        imageRequests += 1;
        return PNG_1X1;
      }
    }
  );
  assert.equal(result.card.pageCount, 5);
  assert.equal(imageRequests, 1);
  assert.equal(result.card.restricted, false);
});

test('R-18 and R-18G render explicit masked cards without downloading preview images', async t => {
  for (const [xRestrict, expected] of [[1, 'R-18'], [2, 'R-18G']]) {
    const { cacheDir, outDir } = temporaryDirs(t);
    let imageRequests = 0;
    const result = await pixiv.generateCard(
      { url: `https://pixiv.net/artworks/${xRestrict}22334455` },
      {
        cacheDir,
        outDir,
        requestJson: async () => publicFixture({
          id: `${xRestrict}22334455`,
          title: `${expected} 作品`,
          xRestrict,
          urls: { original: null, regular: null },
          pageCount: 3,
          tags: { tags: [{ tag: '成人向け' }] }
        }),
        requestBuffer: async () => {
          imageRequests += 1;
          return PNG_1X1;
        }
      }
    );
    assert.equal(result.card.restricted, true);
    assert.equal(result.card.restriction, expected);
    assert.equal(result.previewPath, null);
    assert.equal(imageRequests, 0);
    assert.ok(fs.existsSync(result.path));
    assert.equal(fs.readFileSync(result.path).subarray(1, 4).toString('ascii'), 'PNG');
  }
});

test('login-only works and null anonymous URLs are rendered as restricted cards', async t => {
  const { cacheDir, outDir } = temporaryDirs(t);
  let imageRequests = 0;
  const result = await pixiv.generateCard(
    { url: 'https://pixiv.net/artworks/66778899' },
    {
      cacheDir,
      outDir,
      requestJson: async () => publicFixture({
        id: '66778899',
        title: '需要登录的作品',
        xRestrict: 0,
        urls: null,
        userName: '受限作者'
      }),
      requestBuffer: async () => {
        imageRequests += 1;
        return PNG_1X1;
      }
    }
  );
  assert.equal(result.card.restricted, true);
  assert.equal(result.card.restriction, '受限');
  assert.equal(imageRequests, 0);

  const forbidden = async () => {
    const error = new Error('login required');
    error.statusCode = 403;
    throw error;
  };
  const forbiddenResult = await pixiv.generateCard(
    { url: 'https://pixiv.net/artworks/77889900' },
    { cacheDir, outDir, requestJson: forbidden }
  );
  assert.equal(forbiddenResult.card.restricted, true);
  assert.equal(forbiddenResult.card.restriction, '受限');
});

test('Pixiv 404 and network failures remain observable to callers', async t => {
  const { cacheDir, outDir } = temporaryDirs(t);
  const notFound = async () => {
    const error = new Error('not found');
    error.statusCode = 404;
    throw error;
  };
  await assert.rejects(
    pixiv.generateCard({ url: 'https://pixiv.net/artworks/404404' }, { cacheDir, outDir, requestJson: notFound }),
    error => error.statusCode === 404
  );

  const network = async () => { throw new Error('fixture network down'); };
  await assert.rejects(
    pixiv.generateCard({ url: 'https://pixiv.net/artworks/505505' }, { cacheDir, outDir, requestJson: network }),
    /fixture network down/
  );
});

test('Cordis middleware consumes standalone links and handles Pixiv QQ share cards', async t => {
  const { cacheDir, outDir } = temporaryDirs(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(pixiv, {
    cacheDir,
    outDir,
    requestJson: async () => publicFixture(),
    requestBuffer: async () => PNG_1X1
  });

  assert.deepEqual(harness.getCommands(), []);
  assert.equal(harness.hasMiddleware(), true);
  const standalone = await harness.message('https://www.pixiv.net/artworks/12345678');
  assert.equal(standalone.consumed, true);
  assert.equal(standalone.messages.length, 1);
  assert.equal(standalone.messages[0].elements[0].type, 'image');

  const share = await harness.message('[卡片消息] 图文H5\njump_url: https://pixiv.net/i/12345678', { nativeShare: true });
  assert.equal(share.consumed, true);
  assert.equal(share.messages.length, 1);

  const mixed = await harness.message('这个作品不错 https://pixiv.net/artworks/12345678');
  assert.equal(mixed.passthrough, true);
  assert.equal(mixed.backgroundCount, 1);
  assert.equal(mixed.messages.length, 1);
});
