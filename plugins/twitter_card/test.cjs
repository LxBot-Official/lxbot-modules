'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const {
  formatCount,
  formatDuration,
  normalizeMediaItem,
  normalizeTweetPayload,
  translateTweetText,
  parseTranslationPayload,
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
} = require('./main.cjs');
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
