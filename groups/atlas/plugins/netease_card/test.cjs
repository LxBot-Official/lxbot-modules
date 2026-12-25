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

async function createSyntheticJpeg(width = 500, height = 500, bg = { r: 230, g: 0, b: 38 }) {
  return sharp({
    create: { width, height, channels: 3, background: bg }
  }).jpeg({ quality: 88 }).toBuffer();
}

function makeMockResponse({ status = 200, headers = {}, body = '' } = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  return {
    status,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null
    },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  };
}

test('extractNeteaseUrl parses hash, desktop, mobile, album, playlist, short links, share copy and QQ nativeShare', () => {
  // Desktop hash song
  assert.deepEqual(
    plugin.extractNeteaseUrl('https://music.163.com/#/song?id=186016'),
    { kind: 'song', id: '186016', key: 'song:186016', url: 'https://music.163.com/#/song?id=186016' }
  );

  // Desktop non-hash song
  assert.deepEqual(
    plugin.extractNeteaseUrl('https://music.163.com/song?id=1330348068&userid=12345'),
    { kind: 'song', id: '1330348068', key: 'song:1330348068', url: 'https://music.163.com/#/song?id=1330348068' }
  );

  // Mobile y.music.163.com with query parameters inside classic NetEase share copy
  assert.deepEqual(
    plugin.extractNeteaseUrl(
      '分享周杰伦的单曲《晴天》: https://y.music.163.com/m/song?id=186016&uct2=abc123&dlt=0846 (@网易云音乐)'
    ),
    { kind: 'song', id: '186016', key: 'song:186016', url: 'https://music.163.com/#/song?id=186016' }
  );

  // Share copy without space before parenthesis
  assert.deepEqual(
    plugin.extractNeteaseUrl(
      '分享YOASOBI的单曲《夜に駆ける》https://y.music.163.com/m/song?id=1409311773(@网易云音乐)'
    ),
    { kind: 'song', id: '1409311773', key: 'song:1409311773', url: 'https://music.163.com/#/song?id=1409311773' }
  );

  // Album & playlist routes
  assert.deepEqual(
    plugin.extractNeteaseUrl('听这张专辑 https://music.163.com/#/album?id=18905！'),
    { kind: 'album', id: '18905', key: 'album:18905', url: 'https://music.163.com/#/album?id=18905' }
  );
  assert.deepEqual(
    plugin.extractNeteaseUrl('https://y.music.163.com/m/playlist?id=3778678&creatorId=1'),
    { kind: 'playlist', id: '3778678', key: 'playlist:3778678', url: 'https://music.163.com/#/playlist?id=3778678' }
  );
  assert.deepEqual(
    plugin.extractNeteaseUrl('https://music.163.com/#/discover/toplist?id=3778678'),
    { kind: 'playlist', id: '3778678', key: 'playlist:3778678', url: 'https://music.163.com/#/playlist?id=3778678' }
  );

  // Short link
  assert.deepEqual(
    plugin.extractNeteaseUrl('分享单曲 https://163cn.tv/AbCd1234 （来自网易云音乐）'),
    { kind: 'short', shortCode: 'AbCd1234', key: 'short:AbCd1234', url: 'https://163cn.tv/AbCd1234' }
  );

  // QQ nativeShare structured object
  assert.deepEqual(
    plugin.extractNeteaseUrl('[QQ音乐分享]', {
      app: 'com.tencent.structmsg',
      meta: {
        music: {
          jumpUrl: 'https://y.music.163.com/m/song?id=536622304&amp;uct2=xyz'
        }
      }
    }),
    { kind: 'song', id: '536622304', key: 'song:536622304', url: 'https://music.163.com/#/song?id=536622304' }
  );

  // Reject spoofed hosts, credentials, ports, unsupported paths, and non-numeric IDs
  assert.equal(plugin.extractNeteaseUrl('https://evil-music.163.com/song?id=186016'), null);
  assert.equal(plugin.extractNeteaseUrl('https://music.163.com.evil.com/song?id=186016'), null);
  assert.equal(plugin.extractNeteaseUrl('https://163cn.tv.evil.com/abc123'), null);
  assert.equal(plugin.extractNeteaseUrl('https://user:pass@music.163.com/song?id=186016'), null);
  assert.equal(plugin.extractNeteaseUrl('https://music.163.com:8443/song?id=186016'), null);
  assert.equal(plugin.extractNeteaseUrl('https://music.163.com/#/user/home?id=12345'), null);
  assert.equal(plugin.extractNeteaseUrl('https://music.163.com/song?id=abc'), null);
  assert.equal(plugin.extractNeteaseUrl('https://127.0.0.1/song?id=186016'), null);
});

test('resolveShortUrl follows whitelisted redirects and blocks SSRF / non-NetEase hosts / redirect loops', async () => {
  // Multi-hop allowed redirect: 163cn.tv -> y.music.163.com -> music.163.com/#/song?id=186016
  const visited = [];
  const resolved = await plugin.resolveShortUrl('https://163cn.tv/good123', {
    fetchImpl: async (url) => {
      visited.push(url);
      if (url === 'https://163cn.tv/good123') {
        return makeMockResponse({
          status: 302,
          headers: { location: 'https://y.music.163.com/m/song?id=186016&uct2=test' }
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }
  });
  assert.deepEqual(visited, ['https://163cn.tv/good123']);
  assert.deepEqual(resolved, {
    kind: 'song',
    id: '186016',
    key: 'song:186016',
    url: 'https://music.163.com/#/song?id=186016'
  });

  // SSRF attempt: redirect to localhost / private IP / external domain must be rejected
  await assert.rejects(
    () => plugin.resolveShortUrl('https://163cn.tv/ssrf1', {
      fetchImpl: async () => makeMockResponse({
        status: 302,
        headers: { location: 'http://127.0.0.1:8080/internal' }
      })
    }),
    /Blocked redirect to non-NetEase host/
  );

  await assert.rejects(
    () => plugin.resolveShortUrl('https://163cn.tv/ssrf2', {
      fetchImpl: async () => makeMockResponse({
        status: 302,
        headers: { location: 'https://evil.example.com/song?id=186016' }
      })
    }),
    /Blocked redirect to non-NetEase host/
  );

  // Redirect loop exceeding maxRedirects must fail cleanly
  await assert.rejects(
    () => plugin.resolveShortUrl('https://163cn.tv/loop1', {
      maxRedirects: 2,
      fetchImpl: async (url) => makeMockResponse({
        status: 302,
        headers: { location: `${url}x` }
      })
    }),
    /Too many redirects/
  );

  // Redirect to 404 page on NetEase returns null (unsupported target)
  const notFoundTarget = await plugin.resolveShortUrl('https://163cn.tv/missing', {
    fetchImpl: async (url) => {
      if (url.includes('163cn.tv')) {
        return makeMockResponse({
          status: 302,
          headers: { location: 'https://music.163.com/#404' }
        });
      }
      return makeMockResponse({ status: 200, body: '<html>404</html>' });
    }
  });
  assert.equal(notFoundTarget, null);
});

test('image URL allowlist accepts NetEase CDN hosts and rejects arbitrary hosts', () => {
  assert.equal(plugin.isAllowedImageUrl('https://p1.music.126.net/abc/123.jpg'), true);
  assert.equal(plugin.isAllowedImageUrl('https://p4.music.126.net/abc/123.jpg?param=500y500'), true);
  assert.equal(plugin.isAllowedImageUrl('https://music.126.net/abc/123.jpg'), true);
  assert.equal(plugin.isAllowedImageUrl('https://127.0.0.1/a.jpg'), false);
  assert.equal(plugin.isAllowedImageUrl('https://p1.music.126.net.evil.com/a.jpg'), false);
  assert.equal(plugin.isAllowedImageUrl('https://p1.music.126.net:8443/a.jpg'), false);
});

test('fetchSong falls back from v3 -> v1 -> HTML OG/JSON-LD cleanly', async () => {
  // 1) v3 primary path
  const fromV3 = await plugin.fetchSong('1409311773', {
    requestJson: async (url) => {
      assert.ok(url.includes('/api/v3/song/detail'));
      return {
        code: 200,
        songs: [{
          id: 1409311773,
          name: '夜に駆ける',
          tns: ['向夜晚奔去'],
          alia: [],
          ar: [{ name: 'YOASOBI' }],
          al: { name: 'THE BOOK', picUrl: 'http://p2.music.126.net/cover/yoasobi.jpg' },
          dt: 261000,
          fee: 1,
          publishTime: 1576339200000
        }],
        privileges: [{ id: 1409311773, fee: 1, st: 0 }]
      };
    }
  });
  assert.equal(fromV3.source, 'api_v3');
  assert.equal(fromV3.title, '夜に駆ける');
  assert.equal(fromV3.subtitle, '向夜晚奔去');
  assert.equal(fromV3.artistText, 'YOASOBI');
  assert.equal(fromV3.album, 'THE BOOK');
  assert.equal(fromV3.durationText, '04:21');
  assert.equal(fromV3.publishYear, '2019');
  assert.deepEqual(fromV3.statusBadge, { label: 'VIP', tone: 'vip' });
  assert.equal(fromV3.coverUrl, 'https://p2.music.126.net/cover/yoasobi.jpg');

  // 2) v3 fails -> v1 succeeds
  const fromV1 = await plugin.fetchSong('186016', {
    requestJson: async (url) => {
      if (url.includes('/api/v3/')) throw new Error('v3 down');
      return {
        code: 200,
        songs: [{
          id: 186016,
          name: '晴天',
          alias: ['Sunny Day'],
          artists: [{ name: '周杰伦' }],
          album: {
            name: '叶惠美',
            picUrl: 'https://p4.music.126.net/cover/qingtian.jpg',
            publishTime: 1059580800000
          },
          duration: 269000,
          fee: 0,
          status: 0
        }]
      };
    }
  });
  assert.equal(fromV1.source, 'api_v1');
  assert.equal(fromV1.title, '晴天');
  assert.equal(fromV1.subtitle, 'Sunny Day');
  assert.equal(fromV1.album, '叶惠美');
  assert.equal(fromV1.durationText, '04:29');
  assert.equal(fromV1.publishYear, '2003');

  // 3) Both APIs fail -> HTML OG / JSON-LD fallback succeeds
  const fromHtml = await plugin.fetchSong('186016', {
    requestJson: async () => { throw new Error('api blocked'); },
    requestHtml: async () => `
      <html><head>
        <meta property="og:title" content="晴天" />
        <meta property="og:description" content="歌曲名《晴天》，别名《Sunny Day》，由 周杰伦 演唱，收录于《叶惠美》专辑中" />
        <meta property="og:image" content="http://p3.music.126.net/cover/html.jpg" />
      </head></html>
    `
  });
  assert.equal(fromHtml.source, 'html');
  assert.equal(fromHtml.title, '晴天');
  assert.equal(fromHtml.subtitle, 'Sunny Day');
  assert.equal(fromHtml.artistText, '周杰伦');
  assert.equal(fromHtml.album, '叶惠美');
  assert.equal(fromHtml.coverUrl, 'https://p3.music.126.net/cover/html.jpg');
});

test('generateCard renders crisp 2x PNG cards for song, album, playlist and cover-fallback placeholder', async (t) => {
  const outDir = makeTempDir(t, 'netease-card-test-');
  const coverBuf = await createSyntheticJpeg(500, 500, { r: 220, g: 38, b: 38 });

  // Song card with cover
  const songRes = await plugin.generateCard(
    { url: 'https://music.163.com/#/song?id=186016' },
    {
      outDir,
      requestJson: async () => ({
        code: 200,
        songs: [{
          id: 186016,
          name: '晴天',
          alia: ['Sunny Day'],
          ar: [{ name: '周杰伦' }],
          al: { name: '叶惠美', picUrl: 'https://p3.music.126.net/fake/cover.jpg' },
          dt: 269000,
          fee: 0,
          publishTime: 1059580800000
        }],
        privileges: [{ id: 186016, fee: 0, st: 0 }]
      }),
      requestBuffer: async () => coverBuf
    }
  );
  assert.equal(songRes.type, 'image');
  assert.equal(songRes.hasCover, true);
  assert.equal(songRes.url, 'https://music.163.com/#/song?id=186016');
  assert.equal(songRes.width, 1600);
  assert.ok(songRes.height >= 600);
  assert.equal(fs.existsSync(songRes.path), true);
  const pngMeta = await sharp(songRes.path).metadata();
  assert.equal(pngMeta.format, 'png');
  assert.equal(pngMeta.width, 1600);

  // Album card with cover download failure -> falls back gracefully to vector placeholder
  const albumRes = await plugin.generateCard(
    { url: 'https://music.163.com/#/album?id=18905' },
    {
      outDir,
      requestJson: async () => ({
        code: 200,
        album: {
          id: 18905,
          name: '叶惠美',
          alias: ['Yeh Hui-mei'],
          artist: { name: '周杰伦' },
          size: 11,
          publishTime: 1059580800000,
          company: '杰威尔',
          subType: '录音室版',
          picUrl: 'https://p4.music.126.net/fake/album.jpg',
          songs: [
            { name: '以父之名', duration: 342000 },
            { name: '懦夫', duration: 218000 },
            { name: '晴天', duration: 269000 }
          ]
        }
      }),
      requestBuffer: async () => { throw new Error('cover timeout'); }
    }
  );
  assert.equal(albumRes.type, 'image');
  assert.equal(albumRes.hasCover, false);
  assert.equal(albumRes.url, 'https://music.163.com/#/album?id=18905');
  assert.equal(fs.existsSync(albumRes.path), true);

  // Playlist card
  const playlistRes = await plugin.generateCard(
    { url: 'https://music.163.com/#/playlist?id=3778678' },
    {
      outDir,
      requestJson: async () => ({
        code: 200,
        playlist: {
          id: 3778678,
          name: '热歌榜',
          creator: { nickname: '网易云音乐' },
          trackCount: 200,
          playCount: 14311066624,
          subscribedCount: 13291606,
          tags: ['华语', '流行'],
          coverImgUrl: 'https://p1.music.126.net/fake/pl.jpg',
          tracks: [
            { name: '晴天', ar: [{ name: '周杰伦' }], dt: 269000 },
            { name: '起风了', ar: [{ name: '买辣椒也用券' }], dt: 325868 }
          ]
        }
      }),
      requestBuffer: async () => coverBuf
    }
  );
  assert.equal(playlistRes.type, 'image');
  assert.equal(playlistRes.hasCover, true);
  assert.equal(playlistRes.url, 'https://music.163.com/#/playlist?id=3778678');
  assert.equal(fs.existsSync(playlistRes.path), true);
});

test('formatFallbackText escapes raw dollar signs to fullwidth to prevent QQ LaTeX rendering', () => {
  const txt = plugin.formatFallbackText({
    kind: 'song',
    title: 'A$AP Forever $100',
    subtitle: 'feat. Kid Cudi',
    artistText: 'A$AP Rocky',
    album: 'TESTING',
    durationText: '03:54',
    url: 'https://music.163.com/#/song?id=123456'
  });
  assert.equal(txt.includes('$'), false);
  assert.ok(txt.includes('A＄AP Forever ＄100'));
  assert.ok(txt.includes('A＄AP Rocky'));
});

test('createDedupCache debounces duplicate keys within window and releases on failure', () => {
  let clock = 10_000;
  const dedup = plugin.createDedupCache({ windowMs: 60_000, now: () => clock });

  assert.equal(dedup.acquire('song:186016'), true);
  assert.equal(dedup.acquire('song:186016'), false);
  dedup.release('song:186016');
  assert.equal(dedup.acquire('song:186016'), true);
  dedup.commit('song:186016');

  clock += 30_000;
  assert.equal(dedup.acquire('song:186016'), false);
  assert.equal(dedup.acquire('song:1330348068'), true);
  dedup.commit('song:1330348068');

  clock += 31_000;
  assert.equal(dedup.acquire('song:186016'), true);
});

test('middleware handles standalone links, share copy passthrough, short links, dedup, commands, replies, and silent errors', async (t) => {
  const outDir = makeTempDir(t, 'netease-mw-');
  const coverBuf = await createSyntheticJpeg(400, 400, { r: 30, g: 144, b: 255 });
  let clock = 100_000;
  let apiCalls = 0;

  const mockJson = async (url) => {
    apiCalls += 1;
    if (url.includes('/api/v3/song/detail')) {
      return {
        code: 200,
        songs: [{
          id: 186016,
          name: '晴天',
          alia: ['Sunny Day'],
          ar: [{ name: '周杰伦' }],
          al: { name: '叶惠美', picUrl: 'https://p4.music.126.net/fake/cover.jpg' },
          dt: 269000,
          fee: 0,
          publishTime: 1059580800000
        }],
        privileges: [{ id: 186016, fee: 0, st: 0 }]
      };
    }
    throw new Error(`Unexpected url: ${url}`);
  };

  const ctx = await createTestContext();
  t.after(() => ctx.dispose());

  await ctx.load({
    name: 'netease_card',
    apply: (innerCtx) => plugin.apply(innerCtx, {
      outDir,
      dedupWindowMs: 60_000,
      now: () => clock,
      requestJson: mockJson,
      requestBuffer: async () => coverBuf,
      resolveShort: async (shortUrl) => {
        if (shortUrl === 'https://163cn.tv/qingtian') {
          return {
            kind: 'song',
            id: '186016',
            key: 'song:186016',
            url: 'https://music.163.com/#/song?id=186016'
          };
        }
        throw new Error('short link resolution failed');
      }
    })
  });

  // 1) Slash command must pass through (never conflict with /点歌 or other commands)
  const cmdRes = await ctx.message('/点歌 https://music.163.com/#/song?id=186016');
  assert.equal(cmdRes.passthrough, true);
  assert.equal(cmdRes.messages.length, 0);

  // 2) Reply message must pass through (never conflict with music plugin's list-reply selection)
  const replyRes = await ctx.message('https://music.163.com/#/song?id=186016', {
    replyTo: { id: 'm-1', text: 'prev' }
  });
  assert.equal(replyRes.passthrough, true);
  assert.equal(replyRes.messages.length, 0);

  // 3) Standalone URL is consumed and outputs image + detail link button
  const standaloneRes = await ctx.message('https://music.163.com/#/song?id=186016');
  assert.equal(standaloneRes.consumed, true);
  assert.equal(standaloneRes.messages.length, 1);
  assert.equal(apiCalls, 1);

  // 4) Duplicate share within 60s window (even via short link resolving to same song!) is debounced
  clock += 10_000;
  const dupShortRes = await ctx.message('https://163cn.tv/qingtian');
  assert.equal(dupShortRes.consumed, true);
  assert.equal(dupShortRes.messages.length, 0);
  assert.equal(apiCalls, 1);

  // 5) After 60s window expires, share copy with extra chat text runs in background + passes through
  clock += 60_000;
  const shareRes = await ctx.message(
    '分享周杰伦的单曲《晴天》: https://y.music.163.com/m/song?id=186016&uct2=xyz (@网易云音乐)'
  );
  assert.equal(shareRes.passthrough, true);
  assert.equal(apiCalls, 2);
  assert.ok(ctx.sent.length >= 2, 'background share copy should send card');

  // 6) Network / API failure must be completely silent (no error spam in group chat)
  const failCtx = await createTestContext();
  t.after(() => failCtx.dispose());
  await failCtx.load({
    name: 'netease_card',
    apply: (innerCtx) => plugin.apply(innerCtx, {
      outDir,
      requestJson: async () => { throw new Error('network timeout'); },
      requestHtml: async () => { throw new Error('html timeout'); }
    })
  });
  const failRes = await failCtx.message('https://music.163.com/#/song?id=404404404');
  assert.equal(failRes.consumed, true);
  assert.equal(failRes.messages.length, 0);

  // 7) Standalone link with mentionsSelf in group passes through while sending card in background
  clock += 70_000;
  const mentionRes = await ctx.message('https://music.163.com/#/song?id=186016', {
    scene: 'group',
    mentionsSelf: true
  });
  assert.equal(mentionRes.passthrough, true);
  assert.equal(apiCalls, 3);
});
