'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');

const plugin = require('./main.cjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createSyntheticJpeg(width = 640, height = 480, bg = { r: 28, g: 136, b: 229 }) {
  return sharp({
    create: { width, height, channels: 3, background: bg }
  }).jpeg({ quality: 88 }).toBuffer();
}

test('extractPixivUrl parses standard, locale, legacy, and QQ share links while rejecting invalid URLs', () => {
  assert.deepEqual(
    plugin.extractPixivUrl('看看这张图 https://www.pixiv.net/artworks/12345678！'),
    { id: '12345678', url: 'https://www.pixiv.net/artworks/12345678' }
  );
  assert.deepEqual(
    plugin.extractPixivUrl('https://www.pixiv.net/en/artworks/23456789?ref=share'),
    { id: '23456789', url: 'https://www.pixiv.net/artworks/23456789' }
  );
  assert.deepEqual(
    plugin.extractPixivUrl('https://pixiv.net/i/98765432'),
    { id: '98765432', url: 'https://www.pixiv.net/artworks/98765432' }
  );
  assert.deepEqual(
    plugin.extractPixivUrl('https://touch.pixiv.net/member_illust.php?mode=medium&illust_id=55667788'),
    { id: '55667788', url: 'https://www.pixiv.net/artworks/55667788' }
  );
  assert.deepEqual(
    plugin.extractPixivUrl('[QQ分享]', {
      app: 'com.tencent.structmsg',
      meta: { news: { jump_url: 'https://www.pixiv.net/artworks/11223344' } }
    }),
    { id: '11223344', url: 'https://www.pixiv.net/artworks/11223344' }
  );
  assert.deepEqual(
    plugin.extractPixivUrl('share_url=https://www.pixiv.net/en/artworks/22334455'),
    { id: '22334455', url: 'https://www.pixiv.net/artworks/22334455' }
  );

  // Reject spoofed hosts, non-artwork paths, credentials, ports, and non-Pixiv URLs
  assert.equal(plugin.extractPixivUrl('https://evil-pixiv.net/artworks/12345'), null);
  assert.equal(plugin.extractPixivUrl('https://pixiv.net.evil.com/artworks/12345'), null);
  assert.equal(plugin.extractPixivUrl('https://user:pass@www.pixiv.net/artworks/12345'), null);
  assert.equal(plugin.extractPixivUrl('https://www.pixiv.net:8443/artworks/12345'), null);
  assert.equal(plugin.extractPixivUrl('https://www.pixiv.net/users/99887766'), null);
  assert.equal(plugin.extractPixivUrl('https://www.pixiv.net/artworks/notanumber'), null);
  assert.equal(plugin.extractPixivUrl('https://example.com/artworks/12345'), null);
});

test('createDedupCache debounces duplicate IDs within window and releases on failure', () => {
  let clock = 1000;
  const dedup = plugin.createDedupCache({ windowMs: 60_000, now: () => clock });

  assert.equal(dedup.acquire('1001'), true);
  // In-flight request blocks duplicates immediately
  assert.equal(dedup.acquire('1001'), false);
  // Release on error allows immediate retry
  dedup.release('1001');
  assert.equal(dedup.acquire('1001'), true);
  dedup.commit('1001');

  // Within dedup window -> blocked
  clock += 30_000;
  assert.equal(dedup.acquire('1001'), false);
  // Different ID -> allowed
  assert.equal(dedup.acquire('1002'), true);
  dedup.commit('1002');

  // After window expires -> allowed again
  clock += 31_000;
  assert.equal(dedup.acquire('1001'), true);
});

test('SFW single-page & multi-page artworks resolve /pages fallback and render crisp 2x PNG via offline Chromium', async t => {
  const outDir = makeTempDir(t, 'pixiv-sfw-');
  const artworkJpeg = await createSyntheticJpeg(900, 900, { r: 30, g: 144, b: 255 });
  const avatarJpeg = await createSyntheticJpeg(96, 96, { r: 245, g: 158, b: 11 });

  const apiCalls = [];
  const res = await plugin.generateCard(
    { url: 'https://www.pixiv.net/artworks/70000001' },
    {
      outDir,
      requestJson: async url => {
        apiCalls.push(url);
        if (url.includes('/pages')) {
          return {
            error: false,
            body: [
              {
                urls: { regular: 'https://i.pximg.net/img-master/img/2026/01/01/70000001_p0_master1200.jpg' },
                width: 1200,
                height: 1200
              },
              {
                urls: { regular: 'https://i.pximg.net/img-master/img/2026/01/01/70000001_p1_master1200.jpg' },
                width: 1200,
                height: 1200
              },
              {
                urls: { regular: 'https://i.pximg.net/img-master/img/2026/01/01/70000001_p2_master1200.jpg' },
                width: 1200,
                height: 1200
              }
            ]
          };
        }
        return {
          error: false,
          body: {
            illustId: '70000001',
            title: '海蓝测试插画 / Azure Lagoon',
            description: '合成测试简介<br />第二行内容',
            userId: '880011',
            userName: '测试画师A',
            xRestrict: 0,
            restrict: 0,
            sl: 4,
            pageCount: 3,
            width: 3000,
            height: 3000,
            likeCount: 1234,
            bookmarkCount: 4567,
            viewCount: 28900,
            commentCount: 42,
            createDate: '2026-08-15T06:30:00+00:00',
            // Anonymous sl=4 response with all-null urls object
            urls: { mini: null, thumb: null, small: null, regular: null, original: null },
            tags: {
              tags: [
                { tag: 'オリジナル', translation: { en: '原创' } },
                { tag: '青空', translation: { en: '蓝天' } },
                { tag: '風景' }
              ]
            },
            // Another unrelated work in userIllusts containing "R-18" must NOT taint this SFW work
            userIllusts: {
              '70000001': {
                id: '70000001',
                userId: '880011',
                profileImageUrl: 'https://i.pximg.net/user-profile/img/2026/01/01/880011_abc_50.jpg'
              },
              '70000099': {
                id: '70000099',
                userId: '880011',
                tags: ['R-18']
              }
            }
          }
        };
      },
      requestBuffer: async url => {
        if (url.includes('user-profile')) {
          // Verify _50 avatar is upgraded to _170 first
          assert.match(url, /_170\.jpg$/);
          return avatarJpeg;
        }
        return artworkJpeg;
      }
    }
  );

  assert.equal(res.type, 'image');
  assert.equal(res.url, 'https://www.pixiv.net/artworks/70000001');
  assert.equal(apiCalls.length, 2, 'Should fall back to /pages when anonymous urls fields are all null');
  assert.equal(res.card.restricted, false);
  assert.equal(res.card.pageCount, 3);
  assert.equal(res.width, 1440, 'Expected 720 CSS px * 2 DPR = 1440px');
  assert.ok(res.height >= 1300 && res.height <= 2300, `Unexpected card height: ${res.height}`);
  assert.ok(fs.existsSync(res.path));

  const html = plugin.buildCardHtml(res.card, { preview: res.preview, avatarDataUri: null });
  assert.ok(html.includes('1 / 3 页'), 'Multi-page badge should show 1 / 3 页');
  assert.ok(html.includes('px-avatar-fallback'), 'Missing avatar should render initial monogram');
  assert.ok(html.includes('原创'), 'Chinese tag translation should be displayed');
  assert.ok(html.includes('2026-08-15 14:30'), 'Publish date should be formatted in UTC+8');
  assert.ok(html.includes('3000 × 3000'), 'Artwork dimensions should appear in author meta row');

  // Single-page SFW artwork with direct urls.regular -> no /pages lookup and no multi-page badge
  const singleApiCalls = [];
  const singleRes = await plugin.generateCard(
    { url: 'https://www.pixiv.net/artworks/70000002' },
    {
      outDir,
      requestJson: async url => {
        singleApiCalls.push(url);
        return {
          error: false,
          body: {
            illustId: '70000002',
            title: '单图作品测试',
            userName: '单图画师',
            xRestrict: 0,
            pageCount: 1,
            width: 1200,
            height: 1600,
            likeCount: 55,
            bookmarkCount: 120,
            viewCount: 880,
            urls: { regular: 'https://i.pximg.net/img-master/img/2026/01/01/70000002_p0_master1200.jpg' },
            tags: { tags: [{ tag: 'オリジナル', translation: { en: '原创' } }] }
          }
        };
      },
      requestBuffer: async () => artworkJpeg,
      renderCard: async (card, opts) => ({
        png: Buffer.from('PNG_SINGLE'),
        html: plugin.buildCardHtml(card, opts),
        width: 1440,
        height: 1800
      })
    }
  );
  assert.equal(singleRes.type, 'image');
  assert.equal(singleApiCalls.length, 1, 'Single-page work with direct URL should not fetch /pages');
  const singleHtml = plugin.buildCardHtml(singleRes.card, { preview: singleRes.preview });
  assert.ok(!singleHtml.includes('1 / 1 页'), 'Single-page work must not show 1 / 1 页 badge');
});

test('chooseMediaLayout selects natural, framed-tall, and framed-wide modes cleanly', () => {
  assert.equal(plugin.chooseMediaLayout({ width: 1000, height: 1000 }), 'natural');
  assert.equal(plugin.chooseMediaLayout({ width: 1000, height: 1450 }), 'natural');
  assert.equal(plugin.chooseMediaLayout({ width: 600, height: 1600 }), 'framed-tall');
  assert.equal(plugin.chooseMediaLayout({ width: 2400, height: 800 }), 'framed-wide');
});

test('R-18, R-18G, and restricted artworks NEVER download images and render compact safety notice cards', async t => {
  const outDir = makeTempDir(t, 'pixiv-r18-');
  let bufferCalls = 0;
  let pagesCalls = 0;

  // 1) R-18 (xRestrict: 1) — real offline Chromium render
  const r18 = await plugin.generateCard(
    { url: 'https://www.pixiv.net/artworks/80000001' },
    {
      outDir,
      requestJson: async url => {
        if (url.includes('/pages')) {
          pagesCalls += 1;
          throw new Error('R-18 must never fetch /pages');
        }
        return {
          error: false,
          body: {
            illustId: '80000001',
            title: '限制级测试作品',
            userId: '991122',
            userName: '画师B',
            xRestrict: 1,
            aiType: 2,
            pageCount: 2,
            width: 2048,
            height: 2048,
            likeCount: 88,
            bookmarkCount: 160,
            viewCount: 1250,
            createDate: '2026-12-01T12:00:00+00:00',
            urls: { regular: 'https://i.pximg.net/img-master/img/should-never-be-fetched.jpg' },
            tags: { tags: [{ tag: 'R-18' }, { tag: 'オリジナル', translation: { en: '原创' } }] }
          }
        };
      },
      requestBuffer: async () => {
        bufferCalls += 1;
        throw new Error('Restricted work must never download media');
      }
    }
  );

  assert.equal(r18.type, 'image');
  assert.equal(r18.url, 'https://www.pixiv.net/artworks/80000001');
  assert.equal(r18.card.restricted, true);
  assert.equal(r18.card.restriction, 'R-18');
  assert.equal(r18.width, 1440);
  assert.ok(r18.height >= 600 && r18.height <= 1100, `Expected compact R-18 card height, got ${r18.height}`);
  assert.equal(bufferCalls, 0, 'Must never fetch any image for R-18 artwork');
  assert.equal(pagesCalls, 0, 'Must never fetch /pages for R-18 artwork');
  const r18Html = plugin.buildCardHtml(r18.card);
  assert.ok(r18Html.includes('px-restricted-stage--r18'));
  assert.ok(r18Html.includes('共 2 页'));
  assert.ok(r18Html.includes('px-restricted-chip'));
  assert.ok(r18Html.includes('>AI<'));
  assert.ok(!r18Html.includes('should-never-be-fetched'));

  // 2) R-18G (xRestrict: 2)
  const r18g = await plugin.generateCard(
    { url: 'https://www.pixiv.net/artworks/80000002' },
    {
      outDir,
      requestJson: async () => ({
        error: false,
        body: {
          illustId: '80000002',
          title: 'R-18G 合成样本',
          userName: '画师C',
          xRestrict: 2,
          urls: { regular: 'https://i.pximg.net/img-master/img/never.jpg' },
          tags: { tags: [{ tag: 'R-18G' }] }
        }
      }),
      requestBuffer: async () => {
        bufferCalls += 1;
        throw new Error('Must never fetch');
      },
      renderCard: async card => ({
        png: Buffer.from('PNG_R18G'),
        html: plugin.buildCardHtml(card),
        width: 1440,
        height: 820
      })
    }
  );
  assert.equal(r18g.card.restriction, 'R-18G');
  assert.equal(r18g.card.restrictKind, 'r18g');
  assert.equal(bufferCalls, 0);

  // 3) Explicit `urls: null` -> restricted preview
  const nullUrls = await plugin.generateCard(
    { url: 'https://www.pixiv.net/artworks/80000003' },
    {
      outDir,
      requestJson: async () => ({
        error: false,
        body: {
          illustId: '80000003',
          title: '仅登录可见作品',
          userName: '画师D',
          xRestrict: 0,
          urls: null
        }
      }),
      requestBuffer: async () => {
        bufferCalls += 1;
        throw new Error('Must never fetch');
      },
      renderCard: async card => ({
        png: Buffer.from('PNG_LIMITED'),
        html: plugin.buildCardHtml(card),
        width: 1440,
        height: 760
      })
    }
  );
  assert.equal(nullUrls.card.restricted, true);
  assert.equal(nullUrls.card.restriction, '受限内容');
  assert.equal(bufferCalls, 0);

  // 4) HTTP 403 -> restricted card
  const forbidden = await plugin.generateCard(
    { url: 'https://www.pixiv.net/artworks/80000004' },
    {
      outDir,
      requestJson: async () => {
        const err = new Error('Pixiv request failed with HTTP 403');
        err.statusCode = 403;
        throw err;
      },
      requestBuffer: async () => {
        bufferCalls += 1;
        throw new Error('Must never fetch');
      },
      renderCard: async card => ({
        png: Buffer.from('PNG_403'),
        html: plugin.buildCardHtml(card),
        width: 1440,
        height: 620
      })
    }
  );
  assert.equal(forbidden.card.restricted, true);
  assert.equal(forbidden.card.restriction, '受限内容');
  assert.equal(bufferCalls, 0);
});

test('SFW image download failure degrades cleanly to text summary without sending a broken card', async t => {
  const outDir = makeTempDir(t, 'pixiv-fallback-');
  let renderCalled = false;

  const res = await plugin.generateCard(
    { url: 'https://www.pixiv.net/artworks/90000001' },
    {
      outDir,
      requestJson: async () => ({
        error: false,
        body: {
          illustId: '90000001',
          title: '图床超时测试作品',
          userName: '画师E',
          xRestrict: 0,
          pageCount: 2,
          likeCount: 50,
          bookmarkCount: 120,
          viewCount: 980,
          urls: { regular: 'https://i.pximg.net/img-master/img/timeout.jpg' },
          tags: { tags: [{ tag: '風景' }, { tag: '夕焼け' }] }
        }
      }),
      requestBuffer: async () => {
        throw new Error('ETIMEDOUT');
      },
      renderCard: async () => {
        renderCalled = true;
        throw new Error('renderCard should not run when preview image download failed');
      }
    }
  );

  assert.equal(renderCalled, false);
  assert.equal(res.type, 'text');
  assert.equal(res.fallbackReason, 'image_download_failed');
  assert.match(res.text, /图床超时测试作品/);
  assert.match(res.text, /画师E/);
  assert.match(res.text, /共 2 页/);
  assert.match(res.text, /收藏 120/);
  assert.match(res.text, /https:\/\/www\.pixiv\.net\/artworks\/90000001/);
});

function assertCardWithDetailButton(message, expectedUrl) {
  assert.equal(message.text, '');
  assert.equal(message.elements.length, 2);
  assert.equal(message.elements[0].type, 'image');
  assert.ok(fs.existsSync(message.elements[0].attrs.path), `Expected image file to exist: ${message.elements[0].attrs.path}`);
  assert.deepEqual(message.elements[1], {
    type: 'link',
    attrs: {
      label: plugin.DETAIL_BUTTON_LABEL,
      url: expectedUrl
    }
  });
}

test('resolveCardUrl and buildCardMessage normalize Pixiv artwork URLs and reject unsafe values', () => {
  assert.equal(plugin.DETAIL_BUTTON_LABEL, '查看详情');
  assert.equal(
    plugin.resolveCardUrl({ id: '12345678', url: 'https://www.pixiv.net/en/artworks/12345678?ref=share' }),
    'https://www.pixiv.net/artworks/12345678'
  );
  assert.equal(
    plugin.resolveCardUrl({ id: '98765432', url: 'javascript:alert(1)' }),
    'https://www.pixiv.net/artworks/98765432'
  );
  assert.equal(
    plugin.resolveCardUrl({ id: 'bad', url: 'https://evil.example/artworks/12345' }, { id: '556677', url: 'https://www.pixiv.net/artworks/556677' }),
    'https://www.pixiv.net/artworks/556677'
  );
  assert.equal(plugin.resolveCardUrl({ id: '../evil', url: 'https://evil.example/1' }), '');

  assert.equal(plugin.buildCardMessage({ type: 'text', text: 'fallback' }), undefined);
  assert.deepEqual(
    plugin.buildCardMessage({ type: 'image', path: '/workspace/out/pixiv_card_12345.png', url: 'https://www.pixiv.net/artworks/12345' }),
    [
      { type: 'image', attrs: { path: '/workspace/out/pixiv_card_12345.png' } },
      { type: 'link', attrs: { label: '查看详情', url: 'https://www.pixiv.net/artworks/12345' } }
    ]
  );
  // Safe fallback to plain image when no valid Pixiv URL can be constructed
  assert.deepEqual(
    plugin.buildCardMessage({ type: 'image', path: '/workspace/out/pixiv_card_bad.png', url: 'https://evil.example/x' }),
    { type: 'image', attrs: { path: '/workspace/out/pixiv_card_bad.png' } }
  );
});

test('Cordis middleware handles standalone link, passthrough, QQ native share, 404 errors, and dedup', async t => {
  const outDir = makeTempDir(t, 'pixiv-mw-');
  const artworkJpeg = await createSyntheticJpeg(600, 450);
  let clock = 5000;
  let fetchCount = 0;

  const ctx = await createTestContext();
  t.after(() => ctx.dispose());

  await ctx.load({
    apply(c) {
      plugin.apply(c, {
        outDir,
        dedupWindowMs: 60_000,
        now: () => clock,
        requestJson: async url => {
          fetchCount += 1;
          if (url.includes('/404404')) {
            const err = new Error('HTTP 404');
            err.statusCode = 404;
            throw err;
          }
          const id = url.match(/\/illust\/(\d+)/)[1];
          return {
            error: false,
            body: {
              illustId: id,
              title: `作品 ${id}`,
              userName: '测试画师',
              xRestrict: 0,
              urls: { regular: `https://i.pximg.net/img-master/img/${id}_p0_master1200.jpg` },
              likeCount: 10,
              bookmarkCount: 20,
              viewCount: 300
            }
          };
        },
        requestBuffer: async () => artworkJpeg,
        renderCard: async () => ({
          png: Buffer.from('PNG_MOCK'),
          html: '<html/>',
          width: 1280,
          height: 900
        })
      });
    }
  });

  // 1) Standalone URL -> consumed & returns image + detail link button
  const r1 = await ctx.message('https://www.pixiv.net/artworks/101010');
  assert.equal(r1.consumed, true);
  assert.equal(r1.messages.length, 1);
  assertCardWithDetailButton(r1.messages[0], 'https://www.pixiv.net/artworks/101010');
  assert.equal(fetchCount, 1);

  // 2) Duplicate within dedup window -> consumed silently, no extra fetch or message
  clock += 15_000;
  const rDup = await ctx.message('https://pixiv.net/i/101010');
  assert.equal(rDup.consumed, true);
  assert.equal(rDup.messages.length, 0);
  assert.equal(fetchCount, 1);

  // 3) Mixed message -> passthrough + background send (locale URL normalized to canonical artwork URL)
  const rMixed = await ctx.message('这张画真好看 https://www.pixiv.net/en/artworks/202020 大家看');
  assert.equal(rMixed.passthrough, true);
  assert.equal(rMixed.backgroundCount, 1);
  assert.equal(fetchCount, 2);
  assertCardWithDetailButton(rMixed.messages[0], 'https://www.pixiv.net/artworks/202020');
  assert.ok(ctx.sent.some(msg => msg.elements?.[0]?.type === 'image'));

  // 4) QQ native share -> consumed and returns image + detail link button
  const rShare = await ctx.message('jump_url=https://www.pixiv.net/artworks/303030', { nativeShare: true });
  assert.equal(rShare.consumed, true);
  assert.equal(rShare.messages.length, 1);
  assertCardWithDetailButton(rShare.messages[0], 'https://www.pixiv.net/artworks/303030');

  // 4b) Legacy URL format -> canonical artwork detail button
  const rLegacy = await ctx.message('https://touch.pixiv.net/member_illust.php?mode=medium&illust_id=313131');
  assert.equal(rLegacy.consumed, true);
  assert.equal(rLegacy.messages.length, 1);
  assertCardWithDetailButton(rLegacy.messages[0], 'https://www.pixiv.net/artworks/313131');

  // 5) 404 standalone -> clean Chinese error reply, does not poison dedup cache
  const r404 = await ctx.message('https://www.pixiv.net/artworks/404404');
  assert.equal(r404.consumed, true);
  assert.match(String(r404.messages[0].text), /不存在或已被作者删除/);

  // 6) Reply & slash command & normal text -> untouched passthrough
  const rReply = await ctx.message('https://www.pixiv.net/artworks/505050', { replyTo: { text: 'prev' } });
  assert.equal(rReply.passthrough, true);
  const rCmd = await ctx.message('/pixiv https://www.pixiv.net/artworks/505050');
  assert.equal(rCmd.passthrough, true);
  const rPlain = await ctx.message('今天天气真好');
  assert.equal(rPlain.passthrough, true);
});
