'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');
const twitterPlugin = require('./main.cjs');
const {
  formatCount,
  formatDuration,
  normalizeMediaItem,
  normalizeTweetPayload,
  translateTweetText,
  parseTranslationPayload,
  resolveCardUrl,
  buildCardMessage,
  DETAIL_BUTTON_LABEL,
  DEFAULT_IGNORE_CONFIG_PATH,
  DEFAULT_IGNORED_NAMES,
  GIF_TRANSCODE_TIERS,
  MAX_GIF_BYTES,
  loadIgnoreConfig,
  shouldIgnoreSender,
  buildGifFilterGraph,
  transcodeMp4ToGif,
  isGifBuffer,
  validateGifBuffer
} = twitterPlugin;
const {
  getTranslationLabel,
  toPost,
  renderPanels,
  resolveCjkLocale,
  extractTtcFace
} = require('./render_card.js');

test('formats counts and media duration', () => {
  assert.equal(formatCount(12500), '1.3万');
  assert.equal(formatDuration(65), '01:05');
  assert.equal(formatDuration('GIF'), 'GIF');
  assert.equal(normalizeMediaItem({ type: 'video', duration: 65 }), null);
  const media = normalizeMediaItem({ type: 'video', duration: 65,
    thumbnail_url: 'https://example.org/poster.png' });
  assert.equal(media.duration, '01:05');
  assert.equal(media.isVideo, true);
});

test('keeps the full text and embedded translation', () => {
  const tweet = { lang: 'en', text: 'Short', full_text: 'A long example.',
    translation: { text: '一个长示例。' } };
  const card = normalizeTweetPayload({ tweet });
  assert.equal(card.text, tweet.full_text);
  assert.equal(card.translatedText, tweet.translation.text);
  assert.equal(getTranslationLabel('en'), '翻译自英语');
  assert.throws(() => normalizeTweetPayload({ tweet: { possibly_sensitive: true } }),
    error => error.isSensitive === true);
});

test('skips translation for Chinese text and joins translated segments', async () => {
  let calls = 0;
  const options = { requestJson: async () => { calls++; return []; } };
  assert.equal(await translateTweetText('示例', 'zh-CN', options), '');
  assert.equal(calls, 0);
  assert.equal(parseTranslationPayload([[['示'], ['例']]]), '示例');
});

test('passes valid ISO 8601 now to outer, quoted, and split posts', async () => {
  const fixedNow = '2026-04-01T12:00:00Z';
  const explicit = await toPost({
    authorName: 'Outer',
    authorHandle: '@outer',
    text: 'Outer body',
    pubDate: '2026-04-01 11:30',
    now: fixedNow,
    quote: {
      authorName: 'Inner',
      authorHandle: '@inner',
      text: 'Quoted body',
      pubDate: '2026-04-01 10:00'
    }
  });
  assert.equal(explicit.now, fixedNow);
  assert.equal(explicit.quote.now, fixedNow);

  const fromDate = await toPost({
    text: 'Outer',
    now: new Date('2026-05-02T08:15:00Z'),
    quote: { text: 'Inner', now: '2026-05-02T09:00:00Z' }
  });
  assert.equal(fromDate.now, '2026-05-02T08:15:00.000Z');
  assert.equal(fromDate.quote.now, '2026-05-02T09:00:00Z');

  const before = Date.now();
  const defaulted = await toPost({
    text: 'Outer',
    now: '   ',
    quote: { text: 'Inner', pubDate: '2024-01-15 10:30' }
  });
  const after = Date.now();
  assert.equal(defaulted.now, defaulted.quote.now);
  assert.match(defaulted.now, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const parsed = Date.parse(defaulted.now);
  assert.ok(parsed >= before - 5 && parsed <= after + 5);

  const seenPosts = [];
  const fakeXeet = {
    render(post) {
      if (post.text.length > 20) {
        const err = new Error('budget');
        err.code = 'work_budget_exceeded';
        throw err;
      }
      seenPosts.push(post);
      return { png: Buffer.from('ok'), report: {} };
    }
  };
  const panels = renderPanels(fakeXeet, {
    text: 'First paragraph here.\nSecond paragraph here.',
    author: { name: 'Observer', handle: 'observer' },
    createdAt: '2026-04-01T11:30:00Z',
    now: fixedNow,
    quote: { text: 'Quoted', author: { name: 'Inner', handle: 'inner' }, createdAt: '2026-04-01T10:00:00Z', now: fixedNow }
  });
  assert.ok(panels.length >= 2);
  assert.ok(seenPosts.every(p => p.now === fixedNow));
  assert.equal(seenPosts.at(-1).quote.now, fixedNow);
});

test('routes CJK font locale cleanly and rejects invalid TTC inputs', () => {
  assert.equal(resolveCjkLocale({ lang: 'zh', text: '这是一条简体中文测试' }, { text: '这是一条简体中文测试' }), 'sc');
  assert.equal(resolveCjkLocale({ lang: 'en', text: 'Hello', translatedText: '你好' }, { text: '你好' }), 'sc');
  assert.equal(resolveCjkLocale({ lang: 'ja', text: 'これは日本語のテストです' }, { text: 'これは日本語のテストです' }), 'jp');
  assert.equal(resolveCjkLocale({ lang: 'en', text: 'Plain English text' }, { text: 'Plain English text' }), 'default');
  assert.throws(() => extractTtcFace(Buffer.from('bad!'), 'NotoSansCJKsc-Regular'));
});

test('defaults to empty global ignore list and matches session ignore.json exactly', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-card-ignore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ignorePath = path.join(dir, 'ignore.json');

  assert.equal(DEFAULT_IGNORE_CONFIG_PATH, '/workspace/twitter_card/ignore.json');
  assert.deepEqual(DEFAULT_IGNORED_NAMES, []);
  assert.deepEqual(loadIgnoreConfig(ignorePath), { userIds: [], names: [] });

  fs.writeFileSync(ignorePath, '{broken-json', 'utf8');
  assert.deepEqual(loadIgnoreConfig(ignorePath), { userIds: [], names: [] });

  fs.writeFileSync(ignorePath, JSON.stringify({ userIds: ['SYNTH_USER_1'], names: ['IgnoredBot'] }), 'utf8');
  assert.equal(shouldIgnoreSender({ userId: 'SYNTH_USER_1', username: 'Anyone' }, { ignoreConfigPath: ignorePath }), true);
  assert.equal(shouldIgnoreSender({ userId: 'u2', sender: { memberNickname: 'IgnoredBot' } }, { ignoreConfigPath: ignorePath }), true);
  assert.equal(shouldIgnoreSender({ userId: 'u3', username: 'IgnoredBot2' }, { ignoreConfigPath: ignorePath }), false);
});

test('recognizes animated GIF media and transcodes synthetic MP4 into looping multi-frame GIF with fallback', async t => {
  const anim = normalizeMediaItem({
    type: 'animated_gif',
    url: 'https://video.twimg.com/tweet_video/demo.mp4',
    thumbnail_url: 'https://pbs.twimg.com/tweet_video_thumb/demo.jpg'
  });
  assert.equal(anim.type, 'gif');
  assert.equal(anim.isGif, true);
  assert.equal(anim.downloadUrl, 'https://video.twimg.com/tweet_video/demo.mp4');

  const still = normalizeMediaItem({
    type: 'photo',
    url: 'https://pbs.twimg.com/tweet_video_thumb/still.jpg'
  });
  assert.equal(still.type, 'photo');
  assert.equal(still.isGif, false);

  const graph = buildGifFilterGraph({ ...GIF_TRANSCODE_TIERS[0], preserveSourceFps: false });
  assert.match(graph, /palettegen=max_colors=256:stats_mode=diff/);
  assert.match(graph, /paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-card-gif-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mp4Path = path.join(dir, 'sample.mp4');
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=12:duration=0.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    mp4Path
  ]);

  const gifPath = path.join(dir, 'out.gif');
  const converted = await transcodeMp4ToGif(mp4Path, gifPath);
  assert.ok(converted && isGifBuffer(converted.bytes));
  assert.equal(await validateGifBuffer(converted.bytes, MAX_GIF_BYTES), true);
  const meta = await sharp(converted.bytes, { animated: true }).metadata();
  assert.equal(meta.format, 'gif');
  assert.ok(meta.pages >= 2);
  assert.equal(meta.loop, 0);

  const overflowPath = path.join(dir, 'overflow.gif');
  assert.equal(await transcodeMp4ToGif(mp4Path, overflowPath, { maxGifBytes: 64 }), null);
  assert.equal(fs.existsSync(overflowPath), false);
});

test('resolveCardUrl and buildCardMessage canonicalize tweet detail URLs and attach button once', () => {
  assert.equal(DETAIL_BUTTON_LABEL, '查看详情');
  assert.equal(
    resolveCardUrl({ id: '1234567890', authorHandle: '@ExampleAuthor' }, 'https://x.com/i/status/1234567890'),
    'https://x.com/ExampleAuthor/status/1234567890'
  );
  assert.equal(
    resolveCardUrl({ id: '1234567890', authorHandle: '' }, 'https://twitter.com/i/web/status/1234567890?s=20'),
    'https://x.com/i/status/1234567890'
  );
  assert.equal(
    resolveCardUrl({ id: '1234567890', authorHandle: '@bad/handle' }, 'https://x.com/fallback_user/status/1234567890'),
    'https://x.com/fallback_user/status/1234567890'
  );
  assert.equal(
    resolveCardUrl({ id: '../evil', url: 'https://evil.example/x/status/123' }, 'javascript:alert(1)'),
    ''
  );

  assert.equal(buildCardMessage({ type: 'none' }), undefined);
  assert.deepEqual(
    buildCardMessage({
      type: 'image',
      path: '/workspace/out/twitter_123.png',
      url: 'https://x.com/alice/status/123',
      tweet: { id: '123', authorHandle: '@alice' },
      attachments: [
        { type: 'image', path: '/workspace/cache/a.jpg' },
        { type: 'video', path: '/workspace/cache/b.mp4' }
      ]
    }),
    [
      { type: 'image', attrs: { path: '/workspace/out/twitter_123.png' } },
      { type: 'link', attrs: { label: '查看详情', url: 'https://x.com/alice/status/123' } },
      { type: 'image', attrs: { path: '/workspace/cache/a.jpg' } },
      { type: 'video', attrs: { path: '/workspace/cache/b.mp4' } }
    ]
  );
  assert.deepEqual(
    buildCardMessage({
      type: 'image',
      path: '/workspace/out/twitter_bad.png',
      url: 'https://evil.example/a',
      attachments: []
    }),
    [{ type: 'image', attrs: { path: '/workspace/out/twitter_bad.png' } }]
  );
});

test('middleware pairs card image with one detail link button and keeps media attachments without duplicate buttons', async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-card-btn-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const cacheDir = path.join(workDir, 'cache');
  const outDir = path.join(workDir, 'out');
  const fixtureDir = path.join(workDir, 'fixtures');
  fs.mkdirSync(fixtureDir, { recursive: true });

  const samplePng = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 64, g: 128, b: 255, alpha: 1 } }
  }).png().toBuffer();

  const mp4Path = path.join(fixtureDir, 'clip.mp4');
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=12:duration=0.4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    mp4Path
  ]);
  const sampleMp4 = fs.readFileSync(mp4Path);

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(twitterPlugin, {
    cacheDir,
    outDir,
    requestJson: async url => {
      const host = new URL(url).hostname;
      if (host === 'cdn.syndication.twimg.com') return {};
      if (host !== 'api.fxtwitter.com') return [];
      if (url.includes('6000000000000000002')) {
        return {
          code: 200,
          message: 'OK',
          tweet: {
            id: '6000000000000000002',
            text: '合成测试：带图片和视频附件的推文',
            lang: 'zh',
            author: { name: 'Media Author', screen_name: 'media_author' },
            media: {
              all: [
                { type: 'photo', url: 'https://pbs.twimg.com/media/demo.jpg', width: 32, height: 32 },
                {
                  type: 'video',
                  url: 'https://video.twimg.com/ext_tw_video/demo.mp4',
                  thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/demo.jpg',
                  width: 160,
                  height: 120,
                  duration: 0.4
                }
              ]
            }
          }
        };
      }
      return {
        code: 200,
        message: 'OK',
        tweet: {
          id: '6000000000000000001',
          text: '合成测试：普通推文',
          lang: 'zh',
          author: { name: 'Plain Author', screen_name: 'plain_author' }
        }
      };
    },
    requestBuffer: async url => url.includes('video.twimg.com') ? sampleMp4 : samplePng
  });

  const plainRes = await harness.message('https://x.com/i/status/6000000000000000001');
  assert.equal(plainRes.consumed, true);
  assert.equal(plainRes.messages.length, 1);
  assert.deepEqual(plainRes.messages[0].elements.map(e => e.type), ['image', 'link']);
  assert.ok(fs.existsSync(plainRes.messages[0].elements[0].attrs.path));
  assert.deepEqual(plainRes.messages[0].elements[1], {
    type: 'link',
    attrs: { label: DETAIL_BUTTON_LABEL, url: 'https://x.com/plain_author/status/6000000000000000001' }
  });

  const mediaRes = await harness.message('https://x.com/media_author/status/6000000000000000002');
  assert.equal(mediaRes.consumed, true);
  assert.equal(mediaRes.messages.length, 1);
  assert.deepEqual(mediaRes.messages[0].elements.map(e => e.type), ['image', 'link', 'image', 'video']);
  assert.equal(mediaRes.messages[0].elements.filter(e => e.type === 'link').length, 1);
  assert.deepEqual(mediaRes.messages[0].elements[1], {
    type: 'link',
    attrs: { label: DETAIL_BUTTON_LABEL, url: 'https://x.com/media_author/status/6000000000000000002' }
  });

  const mixedRes = await harness.message('Check https://x.com/i/status/6000000000000000001 please');
  assert.equal(mixedRes.passthrough, true);
  assert.equal(mixedRes.backgroundCount, 1);
  assert.equal(mixedRes.messages.length, 1);
  assert.deepEqual(mixedRes.messages[0].elements.map(e => e.type), ['image', 'link']);
  assert.deepEqual(mixedRes.messages[0].elements[1], {
    type: 'link',
    attrs: { label: DETAIL_BUTTON_LABEL, url: 'https://x.com/plain_author/status/6000000000000000001' }
  });
});

test('passes two to four photos to xeet unchanged and in order', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-card-carousel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const items = await Promise.all(['red', 'green', 'blue', 'yellow'].map(async (background, i) => {
    const file = path.join(dir, `${i}.png`);
    await sharp({ create: { width: 80, height: 40, channels: 3, background } }).png().toFile(file);
    return { path: file };
  }));
  const expected = items.map(item => ({
    kind: 'image', width: 80, height: 40, duration: undefined, data: fs.readFileSync(item.path, 'base64')
  }));
  for (const n of [2, 3, 4]) {
    const post = await toPost({ text: 'Photos', mediaItems: items.slice(0, n) });
    assert.deepEqual(post.media, expected.slice(0, n));
  }
});
