const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createTestContext } = require('@lxbot/plugin-sdk');
const twitterPlugin = require('./main.cjs');
const {
  generateCard,
  loadIgnoreConfig,
  shouldIgnoreSender,
  DEFAULT_IGNORE_CONFIG_PATH,
  DEFAULT_IGNORED_NAMES,
  resolveUrl,
  extractTweetUrl,
  formatCount,
  formatDate,
  formatDuration,
  normalizeMediaItem,
  normalizeTweetPayload,
  isChineseLang,
  parseTranslationPayload,
  translateTweetText
} = twitterPlugin;
const {
  renderCard,
  toPost,
  renderPanels,
  getTranslationLabel,
  resolveCjkLocale,
  extractTtcFace,
  getRenderer,
  SYSTEM_SC_FONTS
} = require('./render_card');
const desktop = { surface: 'web-detail', width: 600, dpr: 2, theme: 'light', expanded: true };

async function nativeRenderer(post, locale) {
  const effectiveLocale = locale ?? resolveCjkLocale({}, post);
  const xeet = await getRenderer(effectiveLocale);
  await xeet.ensureFonts({ post, options: desktop });
  return xeet;
}

async function assertNativePng(actual, post, locale) {
  const xeet = await nativeRenderer(post, locale);
  const expected = xeet.render(post, desktop);
  assert.equal(Buffer.compare(actual, expected.png), 0, 'expected the exact PNG produced by the matching @xeet/core renderer');
}

function requestLabel(url) {
  const target = new URL(url);
  return target.origin === 'https://cdn.syndication.twimg.com' ? `embed/${target.searchParams.get('id')}` : url;
}

function temporaryCache(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-card-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function solidImage(background) {
  return sharp({ create: { width: 24, height: 24, channels: 3, background } }).jpeg().toBuffer();
}

const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(16)]);

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZI0AAAAASUVORK5CYII=',
  'base64'
);

test('x.com and twitter.com status URLs, malformed input and upstream errors', async () => {
  assert.deepEqual(await resolveUrl('https://x.com/septem47/status/2118475193765306826'), {
    user: 'septem47',
    id: '2118475193765306826',
    url: 'https://x.com/septem47/status/2118475193765306826'
  });
  assert.deepEqual(await resolveUrl('https://twitter.com/septem47/status/2118475193765306826?s=20'), {
    user: 'septem47',
    id: '2118475193765306826',
    url: 'https://x.com/septem47/status/2118475193765306826'
  });
  await assert.rejects(generateCard({}), /requires url/);
  await assert.rejects(
    generateCard(
      { url: 'https://x.com/septem47/status/12345' },
      { requestJson: async () => ({ code: 404, message: 'NOT_FOUND' }) }
    ),
    /NOT_FOUND/
  );
});

test('offline API and multi-image fixture renders Twitter card with the Chinese translation as its body', async () => {
  const requestedUrls = [];
  const result = await generateCard(
    { url: 'https://x.com/septem47/status/9876543210' },
    {
      requestJson: async url => {
        requestedUrls.push(url);
        if (url.includes('api.fxtwitter.com')) {
          return {
            code: 200,
            message: 'OK',
            tweet: {
              id: '9876543210',
              text: 'みも先生 (@mimofeb) にエクを描いていただきました...🌟 #Eku3D',
              lang: 'ja',
              created_timestamp: 1793918820,
              replies: 2,
              retweets: 476,
              likes: 4381,
              bookmarks: 548,
              views: 47777,
              author: {
                name: 'septem47',
                screen_name: 'septem47',
                avatar_url: 'https://pbs.twimg.com/profile_images/avatar.png'
              },
              media: {
                photos: [
                  {
                    type: 'photo',
                    url: 'https://pbs.twimg.com/media/photo1.png',
                    width: 1200,
                    height: 1600
                  },
                  {
                    type: 'photo',
                    url: 'https://pbs.twimg.com/media/photo2.png',
                    width: 1200,
                    height: 1600
                  }
                ]
              }
            }
          };
        }
        if (url.includes('translate.googleapis.com')) {
          return [[['给みも先生 (@mimofeb) 画了一张Eku...🌟 #Eku3D', 'みも先生...', null, null, 3]], null, 'ja'];
        }
        throw new Error('Unexpected URL: ' + url);
      },
      requestBuffer: async () => png
    }
  );
  assert.equal(result.type, 'image');
  assert.equal(result.tweet.lang, 'ja');
  assert.equal(result.tweet.mediaItems.length, 2);
  assert.equal(result.tweet.translatedText, '给みも先生 (@mimofeb) 画了一张Eku...🌟 #Eku3D');
  assert.ok(requestedUrls.some(u => u.includes('translate.googleapis.com')));
  assert.match(result.path, /^\/workspace\/out\/twitter_9876543210\.png$/);

  const bytes = fs.readFileSync(result.path);
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
  const [report] = result.reports;
  assert.equal(bytes.readUInt32BE(16), 1200);
  assert.equal(bytes.readUInt32BE(20), 2 * report.size.height);
  assert.match(report.ruleset, /^x-web@/);
  assert.equal(report.size.width, 600);
  assert.equal(report.attachment.shown, 'media');
  assert.equal(report.text.truncated, false);
  assert.equal(report.text.visible, result.tweet.translatedText);
});

test('video and GIF media extraction, duration formatting, and cover play/duration badge rendering', async () => {
  assert.equal(formatDuration(23.139), '00:23');
  assert.equal(formatDuration(45), '00:45');
  assert.equal(formatDuration(138.4), '02:18');
  assert.equal(formatDuration(3661), '01:01:01');
  assert.equal(formatDuration(0, true), 'GIF');
  assert.equal(formatDuration(null, false), '');

  const fxVideoNorm = normalizeTweetPayload({
    code: 200,
    tweet: {
      id: '2118664163555946760',
      text: 'スマイルベースCAFEコラボ:池袋！！',
      lang: 'ja',
      created_timestamp: 1793963874,
      author: { name: 'フウ', screen_name: 'fuuchan44' },
      media: {
        all: [
          {
            type: 'video',
            url: 'https://video.twimg.com/amplify_video/1/vid.mp4',
            thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/1/thumb.jpg',
            duration: 23.139,
            width: 1080,
            height: 1920
          },
          {
            type: 'photo',
            url: 'https://pbs.twimg.com/media/photo1.jpg',
            width: 3000,
            height: 4000
          }
        ],
        videos: [
          {
            type: 'video',
            url: 'https://video.twimg.com/amplify_video/1/vid.mp4',
            thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/1/thumb.jpg',
            duration: 23.139,
            width: 1080,
            height: 1920
          }
        ],
        photos: [
          {
            type: 'photo',
            url: 'https://pbs.twimg.com/media/photo1.jpg',
            width: 3000,
            height: 4000
          }
        ]
      }
    }
  }, 'fuuchan44', '2118664163555946760');

  assert.equal(fxVideoNorm.isVideo, true);
  assert.equal(fxVideoNorm.isGif, false);
  assert.equal(fxVideoNorm.duration, '00:23');
  assert.equal(fxVideoNorm.mediaItems.length, 2);
  assert.equal(fxVideoNorm.mediaItems[0].isVideo, true);
  assert.equal(fxVideoNorm.mediaItems[0].duration, '00:23');
  assert.equal(fxVideoNorm.mediaItems[0].url, 'https://pbs.twimg.com/amplify_video_thumb/1/thumb.jpg');
  assert.equal(fxVideoNorm.mediaItems[1].isVideo, false);

  const vxVideoNorm = normalizeTweetPayload({
    tweetID: '555666',
    text: 'VX video & gif test',
    lang: 'en',
    user_name: 'VX',
    user_screen_name: 'vx',
    media_extended: [
      {
        type: 'video',
        url: 'https://video.twimg.com/ext.mp4',
        thumbnail_url: 'https://pbs.twimg.com/thumb.jpg',
        duration_millis: 138000,
        size: { width: 1920, height: 1080 }
      },
      {
        type: 'gif',
        url: 'https://video.twimg.com/tweet_video/abc.mp4',
        thumbnail_url: 'https://pbs.twimg.com/tweet_video_thumb/abc.jpg',
        size: { width: 800, height: 600 }
      }
    ]
  }, 'vx', '555666');

  assert.equal(vxVideoNorm.isVideo, true);
  assert.equal(vxVideoNorm.duration, '02:18');
  assert.equal(vxVideoNorm.mediaItems[0].duration, '02:18');
  assert.equal(vxVideoNorm.mediaItems[1].isGif, true);
  assert.equal(vxVideoNorm.mediaItems[1].duration, 'GIF');

  const videoRun = await generateCard(
    { url: 'https://x.com/fuuchan44/status/66666666' },
    {
      requestJson: async url => {
        if (url.includes('api.fxtwitter.com')) {
          return {
            code: 200,
            message: 'OK',
            tweet: {
              id: '66666666',
              text: 'Video test tweet',
              lang: 'zh',
              created_timestamp: 1793963874,
              replies: 5,
              retweets: 10,
              likes: 100,
              bookmarks: 12,
              views: 2500,
              author: {
                name: 'Video Author',
                screen_name: 'vid_author',
                avatar_url: 'https://pbs.twimg.com/profile_images/avatar.png'
              },
              media: {
                videos: [
                  {
                    type: 'video',
                    url: 'https://video.twimg.com/ext_video/video.mp4',
                    thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/video_thumb.png',
                    duration: 45.2,
                    width: 1920,
                    height: 1080
                  }
                ]
              }
            }
          };
        }
        throw new Error('Unexpected URL: ' + url);
      },
      requestBuffer: async url => url.endsWith('.mp4') ? mp4 : png
    }
  );

  assert.equal(videoRun.type, 'image');
  assert.equal(videoRun.attachments.length, 1);
  assert.equal(videoRun.attachments[0].type, 'video');
  assert.equal(videoRun.tweet.isVideo, true);
  assert.equal(videoRun.tweet.duration, '00:45');
  const img = png.toString('base64');
  assert.equal(videoRun.reports[0].attachment.shown, 'media');
  await assertNativePng(fs.readFileSync(videoRun.path), {
    text: 'Video test tweet', author: { name: 'Video Author', handle: 'vid_author', avatar: img },
    counts: { replies: 5, reposts: 10, likes: 100, bookmarks: 12, views: 2500 }, createdAt: new Date(Math.floor(1793963874 / 60) * 60000).toISOString(),
    media: [{ kind: 'video', duration: 45, width: 1920, height: 1080, data: img }]
  });
});

test('Chinese tweets skip translation requests, display available translations, and preserve timeout fallback', async () => {
  assert.equal(isChineseLang('zh'), true);
  assert.equal(isChineseLang('zh-CN'), true);
  assert.equal(isChineseLang('zh-TW'), true);
  assert.equal(isChineseLang('ja'), false);
  assert.equal(isChineseLang('pl'), false);

  assert.equal(getTranslationLabel('pl'), '翻译自波兰语');
  assert.equal(getTranslationLabel('en-US'), '翻译自英语');
  assert.equal(getTranslationLabel('ja'), '翻译自日语');
  assert.equal(getTranslationLabel('de'), '翻译自德语');
  assert.equal(getTranslationLabel('fr'), '翻译自法语');
  assert.equal(getTranslationLabel('es'), '翻译自西班牙语');
  assert.equal(getTranslationLabel('ru'), '翻译自俄语');
  assert.equal(getTranslationLabel('xyz'), '翻译自外语');

  let translateCalled = false;
  const zhResult = await generateCard(
    { url: 'https://x.com/septem47/status/88888888' },
    {
      requestJson: async url => {
        if (requestLabel(url) === 'embed/88888888') return {};
        if (!url.includes('api.fxtwitter.com')) {
          translateCalled = true;
        }
        return {
          code: 200,
          message: 'OK',
          tweet: {
            id: '88888888',
            text: '这是一条中文推文测试 #测试',
            lang: 'zh-CN',
            translation: {
              text: '接口返回的简体译文'
            },
            created_timestamp: 1793918820,
            replies: 10,
            retweets: 20,
            likes: 300,
            bookmarks: 15,
            views: 5000,
            author: {
              name: '中文作者',
              screen_name: 'zh_user'
            }
          }
        };
      },
      requestBuffer: async () => png
    }
  );
  assert.equal(translateCalled, false);
  assert.equal(zhResult.tweet.translatedText, '');
  assert.equal(zhResult.reports[0].text.visible, '接口返回的简体译文');
  const noTranslation = await renderCard({ text: '这是一条中文推文测试', lang: 'zh-CN' });
  assert.equal(noTranslation.reports[0].text.visible, '这是一条中文推文测试');

  // Timeout / error fallback test: card renders the original text
  const timeoutResult = await generateCard(
    { url: 'https://x.com/septem47/status/77777777' },
    {
      translateTimeoutMs: 40,
      requestJson: async url => {
        if (url.includes('api.fxtwitter.com')) {
          return {
            code: 200,
            message: 'OK',
            tweet: {
              id: '77777777',
              text: 'Hello world from timeout test',
              lang: 'en',
              created_timestamp: 1793918820,
              replies: 1,
              retweets: 2,
              likes: 3,
              author: {
                name: 'Timeout User',
                screen_name: 'timeout_user'
              }
            }
          };
        }
        return new Promise(resolve => setTimeout(() => resolve([[['你好世界']]]), 200));
      },
      requestBuffer: async () => png
    }
  );
  assert.equal(timeoutResult.type, 'image');
  assert.equal(timeoutResult.tweet.translatedText, '');
  assert.equal(timeoutResult.reports[0].text.visible, 'Hello world from timeout test');

  assert.equal(parseTranslationPayload([['客户端译文', 'ja']]), '客户端译文');
  assert.equal(
    await translateTweetText('中文内容', 'zh', {
      requestJson: async () => {
        throw new Error('Should not be called');
      }
    }),
    ''
  );

  const cardWithTrans = await renderCard({
    authorName: 'Author <1>',
    authorHandle: '@handle_1',
    text: 'Check <unsafe>& text @user #tag',
    lang: 'pl',
    translatedText: '检查 <安全>& 译文 @user #tag',
    pubDate: '2026-11-05 22:47',
    replies: '2',
    retweets: '476',
    likes: '4381',
    bookmarks: '548',
    views: '4.8万'
  });
  assert.equal(cardWithTrans.reports[0].text.visible, '检查 <安全>& 译文 @user #tag');
  assert.equal(formatCount(47777), '4.8万');
  assert.equal(formatDate(1793918820), '2026-11-05 22:47');

  const vxNorm = normalizeTweetPayload({
    tweetID: '111',
    text: 'Hello VX',
    lang: 'en',
    user_name: 'VX User',
    user_screen_name: 'vxuser',
    date_epoch: 1793918820,
    mediaURLs: ['https://pbs.twimg.com/media/1.jpg', 'https://pbs.twimg.com/media/2.jpg', 'https://pbs.twimg.com/media/3.jpg'],
    replies: 1,
    retweets: 2,
    likes: 3
  }, 'vxuser', '111');
  assert.equal(vxNorm.id, '111');
  assert.equal(vxNorm.mediaItems.length, 3);
});

test('expanded desktop preserves every paragraph and glyph of a long multilingual note through generateCard()', async () => {
  const body = '月落以后，远处的山脊才慢慢显出轮廓。'.repeat(24) + '\n\n' +
    'An astronomer wrote: „Widziałem księżyc nad łagodną doliną”. '.repeat(29) + '\n' + 'm'.repeat(170) + '\n全文终点 🛰️';
  const result = await generateCard({ text: 'https://x.com/observer/status/987654388848' }, { requestJson: async () => ({
    tweet: { id: '987654388848', text: 'limited preview…', raw_tweet: { note_tweet: { note_tweet_results: { result: { text: body } } } },
      lang: 'zh', author: { name: 'Observer', screen_name: 'observer' } }
  }) });
  const [report] = result.reports;
  assert.equal(report.text.visible, body);
  assert.equal(report.text.truncated, false);
  assert.equal(report.text.hasShowMore, false);
  assert.ok(report.text.lines > 28);
  const post = { text: body, author: { name: 'Observer', handle: 'observer' } };
  const xeet = await nativeRenderer(post);
  const narrow = xeet.explain(post, { ...desktop, width: 390 });
  assert.ok(report.text.lines < narrow.text.lines);
  assert.ok(report.size.height < narrow.size.height);
  await assertNativePng(fs.readFileSync(result.path), post);
});

test('extract links from QQ cards and composite messages while rejecting lookalike hosts', async () => {
  const tweetUrl = 'https://x.com/septem47/status/2118475193765306826';
  assert.equal(extractTweetUrl(tweetUrl + '?s=20&t=abc'), tweetUrl);
  assert.equal(
    extractTweetUrl('https://twitter.com/septem47/status/2118475193765306826/photo/1'),
    tweetUrl
  );
  assert.equal(
    extractTweetUrl('[卡片消息] 图文H5\njump_url: ' + tweetUrl + '?share=qq'),
    tweetUrl
  );
  assert.equal(
    extractTweetUrl('分享推文 ' + tweetUrl + ' 太好看了'),
    tweetUrl
  );
  assert.equal(extractTweetUrl('https://x.com.evil/septem47/status/2118475193765306826'), null);
  assert.equal(extractTweetUrl('https://x.com/home'), null);
  assert.equal(extractTweetUrl('https://x.com:8443/septem47/status/2118475193765306826'), null);
});

test('sensitive tweet (possibly_sensitive: true) is blocked before media fetch or card generation', async () => {
  // 1. Direct normalizeTweetPayload checks across t.possibly_sensitive, t.raw_tweet.possibly_sensitive, res.possibly_sensitive
  assert.throws(
    () => normalizeTweetPayload({
      code: 200,
      tweet: {
        id: '9990001',
        text: 'Sensitive fxtweet',
        possibly_sensitive: true
      }
    }, 'user1', '9990001'),
    /推文被标记为敏感内容（possibly_sensitive: true），已拦截不生成预览卡片/
  );

  assert.throws(
    () => normalizeTweetPayload({
      code: 200,
      tweet: {
        id: '9990002',
        text: 'Sensitive raw_tweet',
        raw_tweet: { possibly_sensitive: true }
      }
    }, 'user2', '9990002'),
    /推文被标记为敏感内容（possibly_sensitive: true），已拦截不生成预览卡片/
  );

  assert.throws(
    () => normalizeTweetPayload({
      tweetID: '9990003',
      text: 'Sensitive vxtweet',
      possibly_sensitive: true
    }, 'user3', '9990003'),
    /推文被标记为敏感内容（possibly_sensitive: true），已拦截不生成预览卡片/
  );

  // 2. End-to-end generateCard() check: throws error, does not fetch media or translation, does not generate a PNG
  const sensitiveId = '999000444';
  const outPngPath = `/workspace/out/twitter_${sensitiveId}.png`;
  if (fs.existsSync(outPngPath)) fs.unlinkSync(outPngPath);

  let bufferFetched = false;
  let translateFetched = false;

  await assert.rejects(
    generateCard(
      { url: `https://x.com/sensitive_user/status/${sensitiveId}` },
      {
        requestJson: async url => {
          if (url.includes('translate')) {
            translateFetched = true;
          }
          return {
            code: 200,
            message: 'OK',
            tweet: {
              id: sensitiveId,
              text: 'NSFW content',
              lang: 'en',
              possibly_sensitive: true,
              author: {
                name: 'Sensitive User',
                screen_name: 'sensitive_user',
                avatar_url: 'https://pbs.twimg.com/profile_images/avatar.png'
              },
              media: {
                photos: [
                  {
                    type: 'photo',
                    url: 'https://pbs.twimg.com/media/nsfw.png',
                    width: 1200,
                    height: 1600
                  }
                ]
              }
            }
          };
        },
        requestBuffer: async () => {
          bufferFetched = true;
          return png;
        }
      }
    ),
    /推文被标记为敏感内容（possibly_sensitive: true），已拦截不生成预览卡片/
  );

  assert.equal(bufferFetched, false, 'Should not download avatar or media for sensitive tweets');
  assert.equal(translateFetched, false, 'Should not call translation API for sensitive tweets');
  assert.equal(fs.existsSync(outPngPath), false, 'Should not generate output PNG file');
});


test('usable translations replace the entire body for string, object and legacy inputs', async () => {
  const text = 'original-only';
  for (const lang of ['en', '', 'zh-Hant']) {
    for (const fields of [
      { translation: '译文独有' }, { translation: { text: '译文独有' } },
      { translatedText: '译文独有' }, { translation: '   ', translatedText: '译文独有' }
    ]) {
      const { reports } = await renderCard({ text, lang, ...fields });
      assert.equal(reports[0].text.visible, '译文独有');
    }
  }
  for (const translation of [null, ' \n', {}, { text: '' }, { text: 5 }, { text }]) {
    const { reports } = await renderCard({ text, translation });
    assert.equal(reports[0].text.visible, text);
  }
});

test('repost context and translated short quote match the upstream inline-quote PNG', async t => {
  const cacheDir = temporaryCache(t);
  const avatar = await solidImage('#bb3261');
  const url = 'https://x.com/observer/status/9987744045';
  const requests = [];
  const quote = {
    id: '9987744044', text: 'quote-original-only', translation: { text: '内嵌引用译文' }, lang: 'fr',
    author: { name: 'Archive', screen_name: 'archive', avatar_url: 'https://pbs.twimg.com/profile_images/quote.jpg' },
    created_timestamp: 1793918820
  };
  const source = {
    id: '9987744045', author: { name: 'Observer', screen_name: 'observer', verification: { verified: true, type: 'individual' } },
    text: 'outer-original-only', lang: 'en', translation: '外层译文', reposted_by: { name: 'Reposter' },
    replying_to_status: '12003004', quote
  };
  const now = '2026-12-20T00:00:00Z';
  const result = await generateCard({ text: url }, {
    cacheDir,
    now,
    requestJson: async endpoint => { requests.push(endpoint); return { code: 200, tweet: source }; },
    requestBuffer: async endpoint => { requests.push(endpoint); return avatar; }
  });
  assert.deepEqual(requests.map(requestLabel), ['https://api.fxtwitter.com/observer/status/9987744045/zh', 'embed/9987744045', quote.author.avatar_url]);
  assert.equal(result.tweet.quote.id, quote.id);
  assert.equal(result.tweet.quote.avatarUrl, quote.author.avatar_url);
  assert.equal(result.tweet.quote.facePath, path.join(cacheDir, `tw_${quote.id}_avatar.jpg`));
  assert.deepEqual(fs.readFileSync(result.tweet.quote.facePath), avatar);
  assert.equal(result.reports.length, 1);
  assert.equal(result.reports[0].attachment.shown, 'quote');
  await assertNativePng(fs.readFileSync(result.path), {
    text: 'Reposter 已转推\n\n外层译文', author: { name: 'Observer', handle: 'observer', verified: 'blue' }, now,
    quote: { text: '内嵌引用译文', author: { name: 'Archive', handle: 'archive', avatar: avatar.toString('base64') }, createdAt: '2026-11-05T22:47:00Z', now }
  });
  for (const unavailable of [{ possibly_sensitive: true }, { raw_tweet: { possibly_sensitive: true } }, { type: 'tombstone' }]) {
    const payload = normalizeTweetPayload({ tweet: { ...source, quote: { ...quote, ...unavailable } } }, 'observer', source.id);
    assert.equal(payload.quote, null);
    assert.equal(payload.replyToId, null, 'an unavailable native quote still takes precedence over the reply parent');
    assert.equal((await renderCard(payload)).reports[0].attachment, null);
  }
  const vx = normalizeTweetPayload({ tweetID: '100', text: 'vx-original-only', translation: { text: '备用接口译文' } }, 'observer', '100');
  assert.equal((await renderCard(vx)).reports[0].text.visible, '备用接口译文');
});

test('a pure reply embeds only its direct parent and renders the clean reply and translated parent as a native quote', async t => {
  const cacheDir = temporaryCache(t);
  const parentAvatar = await solidImage('#227cac');
  const parentAvatarUrl = 'https://pbs.twimg.com/profile_images/archive.jpg';
  const id = '2011440000000000101';
  const parentId = '2011440000000000100';
  const replyText = 'I agree with the archive.';
  const translatedReply = '我赞同档案组的说法。';
  const parentText = 'Full text from the archive.';
  const translatedParent = '档案中的完整记录。';
  const requests = [];
  const now = '2026-12-20T00:00:00Z';
  const result = await generateCard({ url: `https://x.com/reader/status/${id}` }, {
    cacheDir,
    now,
    requestBuffer: async url => { requests.push(url); return parentAvatar; },
    requestJson: async url => {
      requests.push(url);
      if (url === `https://api.fxtwitter.com/reader/status/${id}/zh`) return { tweet: {
        id, text: replyText, translation: { text: translatedReply }, lang: 'en',
        author: { name: 'Reader', screen_name: 'reader' }, replying_to: 'archive', replying_to_status: parentId
      } };
      if (url === `https://api.fxtwitter.com/i/status/${parentId}/zh`) return { tweet: {
        id: parentId, text: 'truncated…', note_tweet: { note_tweet_results: { result: { text: parentText } } },
        lang: 'en', author: { name: 'Archive', screen_name: 'archive', avatar_url: parentAvatarUrl },
        replying_to_status: '2011440000000000099', created_timestamp: 1793918820, likes: 23
      } };
      if (new URL(url).hostname === 'translate.googleapis.com') return [[[translatedParent, parentText]]];
      throw new Error(`Unexpected request ${url}`);
    }
  });
  assert.deepEqual(requests.map(requestLabel), [
    `https://api.fxtwitter.com/reader/status/${id}/zh`, `embed/${id}`, `https://api.fxtwitter.com/i/status/${parentId}/zh`,
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(parentText)}`,
    parentAvatarUrl
  ]);
  assert.equal(result.type, 'image');
  assert.equal(result.tweet.text, replyText);
  assert.equal(result.tweet.quote.id, parentId);
  assert.equal(result.tweet.quote.text, parentText);
  assert.equal(result.tweet.quote.translatedText, translatedParent);
  assert.equal(result.tweet.quote.facePath, path.join(cacheDir, `tw_${parentId}_avatar.jpg`));
  assert.equal(result.tweet.quote.avatarUrl, parentAvatarUrl);
  assert.equal(result.reports[0].text.visible, translatedReply);
  assert.equal(result.reports[0].attachment.shown, 'quote');
  await assertNativePng(fs.readFileSync(result.path), {
    text: translatedReply, author: { name: 'Reader', handle: 'reader' }, now,
    quote: { text: translatedParent, author: { name: 'Archive', handle: 'archive', avatar: parentAvatar.toString('base64') }, counts: { likes: 23 }, createdAt: '2026-11-05T22:47:00Z', now }
  });
});

test('an unavailable reply parent leaves the same PNG as the ordinary standalone reply', async () => {
  const id = '2011440000000000201';
  const parentId = '2011440000000000200';
  const text = '@archive 我收到记录了。';
  const childUrl = `https://api.fxtwitter.com/reader/status/${id}/zh`;
  const parentEndpoints = [`https://api.fxtwitter.com/i/status/${parentId}/zh`,
    `https://api.fxtwitter.com/i/status/${parentId}`, `https://api.vxtwitter.com/i/status/${parentId}`];
  const unavailable = [
    ['deleted', { code: 404 }, parentEndpoints],
    ['protected', { code: 403 }, parentEndpoints],
    ['timed out', new Error('Request timeout'), parentEndpoints],
    ['sensitive', { tweet: { id: parentId, text: 'private', possibly_sensitive: true } }, parentEndpoints.slice(0, 1)],
    ['tombstone', { tweet: { id: parentId, type: 'tombstone', text: 'unavailable' } }, parentEndpoints.slice(0, 1)],
    ['wrong ID', { tweet: { id, text: 'wrong tweet' } }, parentEndpoints.slice(0, 1)],
    ['invalid quote data', { tweet: { id: parentId, text: '父帖正文', lang: 'zh', author: { name: {} } } }, parentEndpoints.slice(0, 1)],
    ['empty', { tweet: {} }, parentEndpoints.slice(0, 1)]
  ];
  for (const [reason, response, attempts] of unavailable) {
    const requests = [];
    const result = await generateCard({ url: `https://x.com/reader/status/${id}` }, {
      requestJson: async url => {
        requests.push(url);
        if (requestLabel(url) === `embed/${id}`) return {};
        if (url === childUrl) return { tweet: { id, text, lang: 'zh', replyTo: parentId, author: { name: 'Reader', screen_name: 'reader' } } };
        if (response instanceof Error) throw response;
        return response;
      }
    });
    assert.deepEqual(requests.map(requestLabel), [childUrl, `embed/${id}`, ...attempts], reason);
    assert.equal(result.type, 'image', reason);
    assert.equal(result.tweet.quote, null, reason);
    assert.equal(result.reports[0].attachment, null, reason);
    assert.equal(result.reports[0].text.visible, text, reason);
    await assertNativePng(fs.readFileSync(result.path), { text, author: { name: 'Reader', handle: 'reader' } });
  }
});

test('a stalled lookup is aborted while a translation timeout keeps the available parent in its original language', async () => {
  const id = '2011440000000000401';
  const parentId = '2011440000000000400';
  const url = `https://x.com/reader/status/${id}`;
  const childApi = `https://api.fxtwitter.com/reader/status/${id}/zh`;
  const parentApi = `https://api.fxtwitter.com/i/status/${parentId}/zh`;
  const child = { tweet: { id, text: '已收到。', lang: 'zh', replyTo: parentId, author: { name: '读者', screen_name: 'reader' } } };
  const attempts = [];
  let aborted = false;
  const stalled = await generateCard({ url }, {
    parentFetchTimeoutMs: 15,
    requestJson: async (endpoint, _, signal) => {
      attempts.push(endpoint);
      if (requestLabel(endpoint) === `embed/${id}`) return {};
      if (endpoint === childApi) return child;
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
        aborted = true;
        reject(signal.reason);
      }, { once: true }));
    }
  });
  assert.equal(aborted, true);
  assert.deepEqual(attempts.map(requestLabel), [childApi, `embed/${id}`, parentApi]);
  assert.equal(stalled.reports[0].text.visible, child.tweet.text);
  assert.equal(stalled.reports[0].attachment, null);

  const parent = { tweet: { id: parentId, text: 'Archive transcript.', lang: 'en', author: { name: 'Archive', screen_name: 'archive' } } };
  const untranslated = await generateCard({ url }, {
    translateTimeoutMs: 15,
    requestJson: async endpoint => {
      if (endpoint === childApi) return child;
      if (requestLabel(endpoint) === `embed/${id}`) return {};
      if (endpoint === parentApi) return parent;
      return new Promise(() => {});
    }
  });
  assert.equal(untranslated.tweet.quote.translatedText, '');
  await assertNativePng(fs.readFileSync(untranslated.path), { text: child.tweet.text, author: { name: '读者', handle: 'reader' },
    quote: { text: parent.tweet.text, author: { name: 'Archive', handle: 'archive' } } });
});

test('Fx and Vx reply metadata preserve status IDs and both tweets use the usual provider fallbacks', async t => {
  const cacheDir = temporaryCache(t);
  const avatar = await solidImage('#318345');
  const avatarUrl = 'https://pbs.twimg.com/profile_images/vx-parent.jpg';
  const id = '2011440000000000301';
  const parentId = '2011440000000000300';
  const normalize = fields => normalizeTweetPayload({ tweet: { id, ...fields } }, 'reader', id);
  assert.equal(normalize({ replying_to: { screen_name: 'archive', status: parentId } }).replyToId, parentId);
  assert.equal(normalize({ replyTo: { id: parentId } }).replyToId, parentId);
  assert.equal(normalize({ replyTo: 123 }).replyToId, '123');
  for (const value of ['archive', '0', '../1', Number(parentId)]) assert.equal(normalize({ replyTo: value }).replyToId, null);
  assert.equal(normalize({ replyingToID: parentId, qrtURL: 'https://x.com/i/status/15' }).replyToId, null);

  const childFx = `https://api.fxtwitter.com/reader/status/${id}`;
  const parentFx = `https://api.fxtwitter.com/i/status/${parentId}`;
  const childVx = `https://api.vxtwitter.com/reader/status/${id}`;
  const parentVx = `https://api.vxtwitter.com/i/status/${parentId}`;
  const requests = [];
  const result = await generateCard({ url: `https://x.com/reader/status/${id}` }, {
    cacheDir,
    requestBuffer: async url => { requests.push(url); return avatar; },
    requestJson: async url => {
      requests.push(url);
      if (url === childVx) return { tweetID: id, text: '已收到。', lang: 'zh', user_name: '读者', user_screen_name: 'reader', replyingToID: parentId };
      if (url === parentVx) return { tweetID: parentId, text: '原始记录。', lang: 'zh',
        user_name: '档案组', user_screen_name: 'archive', user_profile_image_url: avatarUrl };
      throw new Error('Fx unavailable');
    }
  });
  assert.deepEqual(requests.map(requestLabel), [`${childFx}/zh`, childFx, childVx, `embed/${id}`, `${parentFx}/zh`, parentFx, parentVx, avatarUrl]);
  assert.equal(result.tweet.quote.id, parentId);
  assert.equal(result.tweet.quote.facePath, path.join(cacheDir, `tw_${parentId}_avatar.jpg`));
  await assertNativePng(fs.readFileSync(result.path), { text: '已收到。', author: { name: '读者', handle: 'reader' },
    quote: { text: '原始记录。', author: { name: '档案组', handle: 'archive', avatar: avatar.toString('base64') } } });
});

test('Vx avatars and media download concurrently and use their own cached files on the next render', async t => {
  const cacheDir = temporaryCache(t);
  const outerUrl = 'https://pbs.twimg.com/profile_images/observer.jpg';
  const quoteUrl = 'https://pbs.twimg.com/profile_images/station.jpg';
  const photoUrl = 'https://pbs.twimg.com/media/cloud.jpg';
  const source = {
    tweetID: '2011440000000000501', text: '云量记录。', lang: 'zh', user_name: 'Observer', user_screen_name: 'observer',
    user_profile_image_url: outerUrl, mediaURLs: [photoUrl],
    quote: { tweetID: '2011440000000000500', text: '来自观测站。', user_name: 'Station', user_screen_name: 'station', user_profile_image_url: quoteUrl }
  };
  const files = new Map([
    [outerUrl, await solidImage('#a71e35')], [quoteUrl, await solidImage('#167d46')], [photoUrl, await solidImage('#336cb1')]
  ]);
  const downloads = [];
  let firstCompletion;
  const run = () => generateCard({ url: `https://x.com/observer/status/${source.tweetID}` }, {
    cacheDir,
    requestJson: async url => {
      if (new URL(url).hostname === 'api.vxtwitter.com') return source;
      throw new Error('Fx unavailable');
    },
    requestBuffer: async url => {
      downloads.push(url);
      await new Promise(resolve => setImmediate(resolve));
      firstCompletion ??= downloads.length;
      return files.get(url);
    }
  });
  const cold = await run();
  assert.deepEqual(downloads.slice().sort(), [outerUrl, quoteUrl, photoUrl].sort());
  assert.equal(firstCompletion, 3, 'the first response arrived after all three downloads started');
  const cachedQuote = path.join(cacheDir, `tw_${source.quote.tweetID}_avatar.jpg`);
  assert.equal(cold.tweet.quote.facePath, cachedQuote);
  assert.deepEqual(fs.readFileSync(cachedQuote), files.get(quoteUrl));
  assert.deepEqual(fs.readFileSync(path.join(cacheDir, `tw_${source.tweetID}_avatar.jpg`)), files.get(outerUrl));
  const image = fs.readFileSync(cold.path);
  await assertNativePng(image, {
    text: source.text, author: { name: 'Observer', handle: 'observer', avatar: files.get(outerUrl).toString('base64') },
    media: [{ kind: 'image', width: 24, height: 24, data: files.get(photoUrl).toString('base64') }],
    quote: { text: source.quote.text, author: { name: 'Station', handle: 'station', avatar: files.get(quoteUrl).toString('base64') } }
  });
  const warm = await run();
  assert.equal(downloads.length, 3, 'a warm cache incurs no more image requests');
  assert.equal(warm.tweet.quote.facePath, cachedQuote);
  assert.deepEqual(fs.readFileSync(warm.path), image);
});

test('partial quotes can identify their status by permalink or cache an avatar by its URL', async t => {
  const cacheDir = temporaryCache(t);
  const source = { id: '2011440000000000701', text: '观测摘要。', lang: 'zh', author: { name: 'Reader', screen_name: 'reader' } };
  const quote = { text: '摘录。', author: { name: 'Archive', screen_name: 'archive' } };
  const quotedId = '2011440000000000700';
  const byPermalink = normalizeTweetPayload({ tweet: { ...source, quote: { ...quote, url: `https://x.com/archive/status/${quotedId}` } } });
  assert.equal(byPermalink.quote.id, quotedId);

  const paths = new Set();
  const downloads = [];
  for (const color of ['#179067', '#8c1e3d']) {
    const url = `https://pbs.twimg.com/profile_images/${color.slice(1)}.jpg`;
    const bytes = await solidImage(color);
    const partial = { ...quote, author: { ...quote.author, avatar_url: url } };
    const result = await generateCard({ url: `https://x.com/reader/status/${source.id}` }, {
      cacheDir, requestJson: async () => ({ tweet: { ...source, quote: partial } }),
      requestBuffer: async endpoint => { downloads.push(endpoint); return bytes; }
    });
    assert.equal(result.tweet.quote.id, null);
    assert.equal(result.tweet.quote.avatarUrl, url);
    assert.deepEqual(fs.readFileSync(result.tweet.quote.facePath), bytes);
    paths.add(result.tweet.quote.facePath);
    await assertNativePng(fs.readFileSync(result.path), {
      text: source.text, author: { name: 'Reader', handle: 'reader' },
      quote: { text: quote.text, author: { name: 'Archive', handle: 'archive', avatar: bytes.toString('base64') } }
    });
  }
  assert.equal(paths.size, 2);
  assert.deepEqual(downloads, ['https://pbs.twimg.com/profile_images/179067.jpg', 'https://pbs.twimg.com/profile_images/8c1e3d.jpg']);
});

test('a failed avatar download or a missing cache file keeps the quote visible with the default avatar', async t => {
  const cacheDir = temporaryCache(t);
  const quote = { id: '2011440000000000600', text: '早晨晴朗。', author: { name: 'Archive', screen_name: 'archive', avatar_url: 'https://pbs.twimg.com/profile_images/offline.jpg' } };
  const source = { id: '2011440000000000601', text: '观测摘要。', lang: 'zh', author: { name: 'Reader', screen_name: 'reader' }, quote };
  const downloads = [];
  const result = await generateCard({ url: `https://x.com/reader/status/${source.id}` }, {
    cacheDir, requestJson: async () => ({ tweet: source }),
    requestBuffer: async url => { downloads.push(url); throw new Error('Avatar unavailable'); }
  });
  assert.deepEqual(downloads, [quote.author.avatar_url]);
  assert.equal(result.tweet.quote.facePath, null);
  assert.deepEqual(fs.readdirSync(cacheDir), []);
  const expected = { text: source.text, author: { name: 'Reader', handle: 'reader' },
    quote: { text: quote.text, author: { name: 'Archive', handle: 'archive' } } };
  await assertNativePng(fs.readFileSync(result.path), expected);
  const missing = await renderCard({ ...result.tweet, quote: { ...result.tweet.quote, facePath: path.join(cacheDir, `tw_${quote.id}_avatar.jpg`) } });
  await assertNativePng(missing.png, expected);
});

test('wrapped and multiline translated quotes match the upstream inline-quote PNG', async () => {
  const quoteBodies = [
    '日落前，山脊旁的积云移到了观测站上空。'.repeat(7),
    Array.from({ length: 18 }, (_, i) => `第${i + 1}段，记录不同时间的光照和气温。`).join('\n')
  ];
  for (const body of quoteBodies) {
    const { png: image, reports } = await renderCard({
      authorName: 'Field Station', authorHandle: 'station', repostedBy: '观察者',
      text: 'outer-original', lang: 'en', translation: '今天上午的观测记录。',
      quote: { authorName: '档案组', authorHandle: 'archive', text: 'quoted-original', lang: 'en', translation: { text: body } }
    });
    const post = {
      text: '观察者 已转推\n\n今天上午的观测记录。', author: { name: 'Field Station', handle: 'station' },
      quote: { text: body, author: { name: '档案组', handle: 'archive' } }
    };
    assert.equal(reports.length, 1);
    assert.equal(reports[0].attachment.shown, 'quote');
    assert.equal(reports[0].text.visible, post.text);
    await assertNativePng(image, post);
  }
});

test('all two, three and four photo tiles are visible with gutters in the final xeet PNG', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-card-grid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const colors = ['#e13343', '#128744', '#315fc4', '#eeac28'];
  const items = await Promise.all(colors.map(async (color, i) => {
    const file = path.join(dir, `${i}.png`);
    await sharp({ create: { width: 80, height: 40, channels: 3, background: color } }).png().toFile(file);
    return { path: file, width: 80, height: 40 };
  }));
  const body = '展厅的新照片放在文末。'.repeat(18) + '照片之前的最后一句。';
  for (const n of [2, 3, 4]) {
    const { png: image, reports: [report] } = await renderCard({ text: body, mediaItems: items.slice(0, n) });
    assert.equal(report.text.visible, body);
    assert.equal(report.attachment.shown, 'media');
    const { info, data } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const pixel = (x, y) => data.subarray(3 * (y * info.width + x), 3 * (y * info.width + x) + 3).toString('hex');
    const xLeft = 316, xRight = 884;
    function colorRuns(x) {
      const runs = [];
      for (let y = 0; y < info.height; y++) {
        const color = '#' + pixel(x, y);
        if (colors.includes(color) && runs.at(-1) !== color) runs.push(color);
      }
      return runs;
    }
    assert.deepEqual(colorRuns(xLeft), n === 4 ? [colors[0], colors[2]] : [colors[0]]);
    assert.deepEqual(colorRuns(xRight), n === 2 ? [colors[1]] : [colors[1], colors[n - 1]]);
    const firstColoredRow = Array.from({ length: info.height }, (_, y) => y).find(y => pixel(xRight, y) === colors[1].slice(1));
    assert.equal(pixel(600, firstColoredRow + 40), 'ffffff');
  }
  const file = fs.readFileSync(items[0].path).toString('base64');
  for (const extra of [{ width: 1000, height: 2000 }, { width: 4000, height: 500 }, { width: 80, height: 40, isGif: true }]) {
    const card = await renderCard({ authorName: 'Recorder', authorHandle: 'rec', text: '', mediaItems: [{ ...items[0], ...extra }] });
    await assertNativePng(Buffer.from(card.png), { text: '', author: { name: 'Recorder', handle: 'rec' },
      media: [{ kind: extra.isGif ? 'gif' : 'image', width: extra.width, height: extra.height, data: file }] });
  }
});


test('notes above xeet’s per-render work budget retain the entire source in reading order', async () => {
  const text = '观测笔记写明风向与云量。'.repeat(750) + '结束🛰️';
  const post = { text, author: { name: 'Observer', handle: 'observer' } };
  const xeet = await nativeRenderer(post);
  assert.throws(() => xeet.explain(post, desktop), e => e.code === 'work_budget_exceeded');
  const card = await renderCard({ text, authorName: 'Observer', authorHandle: 'observer' });
  assert.ok(card.reports.length > 1);
  assert.equal(card.reports.map(report => report.text.visible).join(''), text);
  assert.ok(card.reports.every(report => !report.text.truncated && !report.text.hasShowMore));
  assert.equal(Buffer.from(card.png).readUInt32BE(20), 2 * card.reports.reduce((sum, r) => sum + r.size.height, 0));
});

function businessLabel(name, filename) {
  return { user_label_type: 'BusinessLabel', user_label_display_type: 'Badge', description: name,
    badge: { url: `https://pbs.twimg.com/profile_images/${filename}` } };
}

test('the public embed supplies the Google DeepMind badge and keeps a quoted author’s distinct affiliation and check', async t => {
  const cacheDir = temporaryCache(t);
  const id = '2011440000000000801', quoteId = '2011440000000000800';
  const deepMind = businessLabel('Google DeepMind', '1695024885070737408/-M-HSH5P_bigger.jpg');
  const lab = businessLabel('Science Lab', '870000/lab.png');
  const post = { id, text: '实验记录。', lang: 'zh', author: { name: 'Logan Kilpatrick', screen_name: 'OfficialLoganK',
    verification: { verified: true, type: 'individual' } }, quote: { id: quoteId, text: '周报。',
    author: { name: 'Station', screen_name: 'station', verification: { verified: true, type: 'organization' } } } };
  const embedded = { id_str: id, user: { screen_name: 'officiallogank', highlighted_label: deepMind, is_blue_verified: true },
    quoted_tweet: { id_str: quoteId, user: { screen_name: 'station', highlighted_label: lab, profile_image_shape: 'Square' } },
    parent: { id_str: quoteId, user: { screen_name: 'station', highlighted_label: deepMind } } };
  const images = new Map([[deepMind.badge.url, await solidImage('#245dee')], [lab.badge.url, await solidImage('#ec3066')]]);
  const downloads = [], embedRequests = [];
  const run = () => generateCard({ text: `https://x.com/OfficialLoganK/status/${id}` }, {
    cacheDir,
    requestJson: async url => {
      if (requestLabel(url) !== `embed/${id}`) return { tweet: post };
      const endpoint = new URL(url);
      embedRequests.push(endpoint.pathname);
      assert.ok(endpoint.searchParams.get('token'));
      return embedded;
    },
    requestBuffer: async url => { downloads.push(url); return images.get(url); }
  });
  const result = await run();
  assert.deepEqual(embedRequests, ['/tweet-result']);
  assert.deepEqual(downloads.sort(), [...images.keys()].sort());
  assert.equal(result.tweet.affiliate.name, 'Google DeepMind');
  assert.equal(result.tweet.quote.affiliate.name, 'Science Lab');
  assert.notEqual(result.tweet.badgePath, result.tweet.quote.badgePath);
  const expected = { text: post.text, author: { name: 'Logan Kilpatrick', handle: 'OfficialLoganK', verified: 'blue',
    affiliate: { name: 'Google DeepMind', badge: images.get(deepMind.badge.url).toString('base64') } },
    quote: { text: post.quote.text, author: { name: 'Station', handle: 'station', verified: 'business', squareAvatar: true,
      affiliate: { name: 'Science Lab', badge: images.get(lab.badge.url).toString('base64') } } } };
  const image = fs.readFileSync(result.path);
  await assertNativePng(image, expected);
  // Each artwork is visible, including the nested author's badge, independently of the author's check.
  const absent = structuredClone(expected);
  delete absent.quote.author.affiliate;
  const xeet = await nativeRenderer(expected);
  assert.notDeepEqual(image, Buffer.from(xeet.render(absent, desktop).png));
  await run();
  assert.equal(downloads.length, 2, 'same URLs on a later render reuse both cached badges');
});

test('a Vx reply and its direct parent reuse the same artwork and ignore a different embedded quote', async t => {
  const cacheDir = temporaryCache(t);
  const id = '2011440000000000901', parentId = '2011440000000000900';
  const label = businessLabel('Observatory', '99111/logo.jpg');
  const unrelated = businessLabel('Another Organization', '99222/logo.jpg');
  const image = await solidImage('#2233cc');
  const child = { tweetID: id, user_name: 'Reader', user_screen_name: 'reader', text: '已收到。', lang: 'zh', replyingToID: parentId };
  const parent = { tweetID: parentId, user_name: 'Archive', user_screen_name: 'archive', text: '报告。', lang: 'zh' };
  const author = (screen_name, label) => ({ screen_name, is_blue_verified: true, highlighted_label: label });
  const nested = { id_str: parentId, user: author('archive', label) };
  // When X omits the parent from the outer embed, lookup its own status as a fallback.
  for (const embeddedParent of [nested, undefined]) {
    const embeds = [], downloads = [];
    const result = await generateCard({ url: `https://x.com/reader/status/${id}` }, { cacheDir,
      requestJson: async url => {
        const endpoint = new URL(url);
        if (endpoint.hostname === 'api.vxtwitter.com') return endpoint.pathname.endsWith(parentId) ? parent : child;
        if (endpoint.hostname !== 'cdn.syndication.twimg.com') throw new Error('Fx unavailable');
        const postId = endpoint.searchParams.get('id');
        embeds.push(postId);
        if (postId === parentId) return nested;
        return { id_str: id, user: author('reader', label), parent: embeddedParent,
          quoted_tweet: { id_str: parentId, user: author('archive', unrelated) } };
      },
      requestBuffer: async url => { downloads.push(url); return image; }
    });
    assert.deepEqual(embeds, embeddedParent ? [id] : [id, parentId]);
    assert.deepEqual(downloads, embeddedParent ? [label.badge.url] : []);
    assert.equal(result.tweet.quote.badgePath, result.tweet.badgePath);
    const aff = { name: label.description, badge: image.toString('base64') };
    await assertNativePng(fs.readFileSync(result.path), { text: child.text, author: { name: 'Reader', handle: 'reader', verified: 'blue', affiliate: aff },
      quote: { text: parent.text, author: { name: 'Archive', handle: 'archive', verified: 'blue', affiliate: aff } } });
  }
});

test('missing, unrelated or unavailable labels leave the same card and a failed badge download can be retried', async t => {
  const cacheDir = temporaryCache(t);
  const id = '2011440000000001001';
  const label = businessLabel('Sky Lab', '93000/mark.jpg');
  const post = { id, lang: 'zh', text: '云量记录。', author: { name: 'Observer', screen_name: 'observer',
    description: 'Working at Google DeepMind', verification: { verified: true, type: 'individual' } } };
  const user = { screen_name: 'observer', highlighted_label: label };
  const expected = { text: post.text, author: { name: 'Observer', handle: 'observer', verified: 'blue' } };
  const run = (embedResponse, requestBuffer, source = post) => generateCard({ url: `https://x.com/observer/status/${id}` }, {
    cacheDir, authorTimeoutMs: 30, requestBuffer,
    requestJson: async (url, ms, signal) => requestLabel(url) === `embed/${id}` ? embedResponse(signal) : { tweet: source }
  });
  const image = await solidImage('#ddee22');
  for (const response of [{}, { id_str: '9', user }, { id_str: id, user: { ...user, screen_name: 'another' } },
    { id_str: id, __typename: 'TweetTombstone', user },
    ...[null, { ...label, user_label_type: 'Parody' }, { ...label, user_label_display_type: 'Text' },
      { ...label, description: '' }, { ...label, badge: {} }, { ...label, badge: { url: 'https://example.com/logo.jpg' } }]
      .map(highlighted_label => ({ id_str: id, user: { ...user, highlighted_label } }))]) {
    const downloads = [];
    const result = await run(() => response, async url => { downloads.push(url); return image; });
    assert.deepEqual(downloads, []);
    await assertNativePng(fs.readFileSync(result.path), expected);
  }
  let aborted = false;
  const stalled = await run(signal => new Promise((_, reject) => signal.addEventListener('abort', () => {
    aborted = true; reject(signal.reason);
  }, { once: true })), async () => image);
  assert.equal(aborted, true);
  await assertNativePng(fs.readFileSync(stalled.path), expected);
  for (const download of [async () => { throw new Error('CDN unavailable'); }, async () => Buffer.from('not an image')]) {
    const result = await run(() => ({ id_str: id, user }), download);
    assert.equal(result.tweet.badgePath, null);
    assert.deepEqual(fs.readdirSync(cacheDir), []);
    await assertNativePng(fs.readFileSync(result.path), expected);
  }
  const withInlineLabel = { ...post, author: { ...post.author, identity_profile_labels_highlighted_label: { label } } };
  const restored = await run(() => ({}), async () => image, withInlineLabel);
  expected.author.affiliate = { name: label.description, badge: image.toString('base64') };
  await assertNativePng(fs.readFileSync(restored.path), expected);
});

test('Cordis middleware handles standalone consume, nativeShare, mixed/mention background, sensitive skip, and non-status passthrough', async t => {
  const cacheDir = temporaryCache(t);
  let apiCalls = 0;

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(twitterPlugin, {
    cacheDir,
    requestJson: async url => {
      if (url.includes('cdn.syndication.twimg.com')) return null;
      apiCalls += 1;
      if (url.includes('/status/9999999')) {
        return {
          code: 200,
          message: 'OK',
          tweet: {
            id: '9999999',
            text: 'sensitive content',
            lang: 'zh',
            possibly_sensitive: true,
            author: { name: 'nsfw', screen_name: 'nsfw' }
          }
        };
      }
      return {
        code: 200,
        message: 'OK',
        tweet: {
          id: '2118475193765306826',
          text: '一条中文推文测试',
          lang: 'zh',
          created_timestamp: 1793918820,
          replies: 1,
          reposts: 2,
          likes: 3,
          author: { name: 'septem47', screen_name: 'septem47' }
        }
      };
    },
    requestBuffer: async () => png
  });

  assert.deepEqual(harness.getCommands(), []);
  assert.equal(harness.hasMiddleware(), true);

  for (const ignored of [
    'https://x.com/home',
    'https://x.com/settings',
    'https://x.com.evil/septem47/status/2118475193765306826',
    'https://x.com:8443/septem47/status/2118475193765306826',
    '/compact https://x.com/septem47/status/2118475193765306826',
    'https://example.com/septem47/status/2118475193765306826'
  ]) {
    const res = await harness.message(ignored);
    assert.equal(res.passthrough, true, ignored);
    assert.equal(res.backgroundCount, 0, ignored);
    assert.equal(res.messages.length, 0, ignored);
  }
  const replyIgnored = await harness.message('https://x.com/septem47/status/2118475193765306826', {
    replyTo: { messageId: 'm-1', text: 'prev' }
  });
  assert.equal(replyIgnored.passthrough, true);
  assert.equal(replyIgnored.backgroundCount, 0);
  assert.equal(apiCalls, 0);

  // Standalone URL consumes and sends image
  const standalone = await harness.message('https://x.com/septem47/status/2118475193765306826');
  assert.equal(standalone.consumed, true);
  assert.equal(standalone.messages.length, 1);
  assert.equal(standalone.messages[0].elements[0].type, 'image');

  // Native share card consumes and sends image
  const share = await harness.message(
    '[卡片消息] 图文H5\njump_url: https://x.com/septem47/status/2118475193765306826?s=20',
    { nativeShare: true }
  );
  assert.equal(share.consumed, true);
  assert.equal(share.messages.length, 1);

  // Mixed discussion runs in background and passes through
  const mixed = await harness.message('分享推文 https://twitter.com/septem47/status/2118475193765306826 很好看');
  assert.equal(mixed.passthrough, true);
  assert.equal(mixed.backgroundCount, 1);
  assert.equal(mixed.messages.length, 1);

  // Group @bot runs in background and passes through
  const mentioned = await harness.message('https://x.com/septem47/status/2118475193765306826', {
    scene: 'group',
    mentionsSelf: true
  });
  assert.equal(mentioned.passthrough, true);
  assert.equal(mentioned.backgroundCount, 1);
  assert.equal(mentioned.messages.length, 1);

  // Sensitive tweet is intercepted silently without throwing
  const sensitive = await harness.message('https://x.com/nsfw/status/9999999');
  assert.equal(sensitive.consumed, true);
  assert.equal(sensitive.messages.length, 0);
  assert.equal(sensitive.outcomes[0].error, null);
});

test('end-to-end link delivery sends one card followed by verified photo and playable video', async t => {
  const cacheDir = temporaryCache(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(16)]);
  await harness.load(twitterPlugin, {
    cacheDir,
    outDir: cacheDir,
    requestJson: async url => {
      if (new URL(url).hostname === 'cdn.syndication.twimg.com') return {};
      return {
        code: 200,
        message: 'OK',
        tweet: {
          id: '3000000000000000001',
          text: '图片和视频一起测试',
          lang: 'zh',
          author: { name: 'Media Author', screen_name: 'media_author' },
          media: {
            all: [
              { type: 'photo', url: 'https://pbs.twimg.com/media/photo.jpg', width: 640, height: 480 },
              { type: 'video', url: 'https://video.twimg.com/ext_video/video.mp4',
                thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/video.jpg', width: 1280, height: 720, duration: 4.2 }
            ]
          }
        }
      };
    },
    requestBuffer: async url => url.includes('video.twimg.com') ? mp4 : png
  });

  const result = await harness.message('https://x.com/media_author/status/3000000000000000001');
  assert.equal(result.consumed, true);
  assert.equal(result.messages.length, 1, 'one plugin result must produce one outgoing message');
  assert.deepEqual(result.messages[0].elements.map(element => element.type), ['image', 'image', 'video']);
  assert.equal(result.backgroundCount, 0);
  assert.notEqual(result.messages[0].elements[0].attrs.path, result.messages[0].elements[1].attrs.path);
});

test('untrusted and oversized media degrade to the card without extra attachments', async t => {
  const cacheDir = temporaryCache(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  const requested = [];
  await harness.load(twitterPlugin, {
    cacheDir,
    outDir: cacheDir,
    requestJson: async url => {
      if (new URL(url).hostname === 'cdn.syndication.twimg.com') return {};
      return {
        code: 200,
        tweet: {
          id: '3000000000000000002', text: '安全降级测试', lang: 'zh',
          author: { name: 'Safe Author', screen_name: 'safe_author' },
          media: { all: [
            { type: 'photo', url: 'https://evil.example/payload.jpg', width: 1, height: 1 },
            { type: 'photo', url: 'https://pbs.twimg.com/media/oversized.jpg', width: 1, height: 1 }
          ] }
        }
      };
    },
    requestBuffer: async url => {
      requested.push(url);
      return Buffer.alloc(12 * 1024 * 1024 + 1);
    }
  });
  const result = await harness.message('https://x.com/safe_author/status/3000000000000000002');
  assert.equal(result.consumed, true);
  assert.deepEqual(result.messages[0].elements.map(element => element.type), ['image']);
  assert.deepEqual(requested, ['https://pbs.twimg.com/media/oversized.jpg']);
});

test('render_card passes valid ISO 8601 now to outer, quoted, and split posts so quoted timestamps do not fall back to Now', async t => {
  // 1. toPost sets explicit now (string or Date) on both outer post and quote, and respects quote.now override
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

  const dateNow = new Date('2026-05-02T08:15:00Z');
  const fromDate = await toPost({
    text: 'Outer',
    now: dateNow,
    quote: { text: 'Inner', now: '2026-05-02T09:00:00Z' }
  });
  assert.equal(fromDate.now, '2026-05-02T08:15:00.000Z');
  assert.equal(fromDate.quote.now, '2026-05-02T09:00:00Z');

  // 2. toPost defaults to current ISO 8601 clock when now is omitted or blank
  const before = Date.now();
  const defaulted = await toPost({
    text: 'Outer',
    now: '   ',
    quote: { text: 'Inner', pubDate: '2024-01-15 10:30' }
  });
  const after = Date.now();
  assert.equal(defaulted.now, defaulted.quote.now);
  assert.match(defaulted.now, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const parsedDefault = Date.parse(defaulted.now);
  assert.ok(parsedDefault >= before - 5 && parsedDefault <= after + 5);

  // 3. renderPanels preserves now on every split panel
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
  const splitPanels = renderPanels(fakeXeet, {
    text: 'First paragraph here.\nSecond paragraph here.',
    author: { name: 'Observer', handle: 'observer' },
    createdAt: '2026-04-01T11:30:00Z',
    now: fixedNow,
    quote: { text: 'Quoted', author: { name: 'Inner', handle: 'inner' }, createdAt: '2026-04-01T10:00:00Z', now: fixedNow }
  });
  assert.ok(splitPanels.length >= 2);
  assert.ok(seenPosts.every(p => p.now === fixedNow));
  assert.equal(seenPosts.at(-1).quote.now, fixedNow);

  // 4. Rendered quote PNG with explicit now matches xeet with now and strictly differs from the no-now ("Now") render
  const renderedFixed = await renderCard({
    authorName: 'Outer',
    authorHandle: 'outer',
    text: 'Outer body',
    pubDate: '2026-04-01 11:30',
    now: fixedNow,
    quote: {
      authorName: 'Inner',
      authorHandle: 'inner',
      text: 'Quoted body',
      pubDate: '2026-04-01 10:00'
    }
  });
  const nativeWithoutNow = {
    text: 'Outer body',
    author: { name: 'Outer', handle: 'outer' },
    createdAt: '2026-04-01T11:30:00Z',
    quote: { text: 'Quoted body', author: { name: 'Inner', handle: 'inner' }, createdAt: '2026-04-01T10:00:00Z' }
  };
  const nativeWithNow = {
    ...nativeWithoutNow,
    now: fixedNow,
    quote: { ...nativeWithoutNow.quote, now: fixedNow }
  };
  await assertNativePng(Buffer.from(renderedFixed.png), nativeWithNow);
  const xeet = await nativeRenderer(nativeWithoutNow);
  const fallbackNowPng = xeet.render(nativeWithoutNow, desktop).png;
  assert.notEqual(
    Buffer.compare(Buffer.from(renderedFixed.png), Buffer.from(fallbackNowPng)),
    0,
    'rendered quote timestamp must not fall back to Now'
  );

  // 5. Default clock path (omitting now) through generateCard renders a historical quote timestamp instead of Now
  const cacheDir = temporaryCache(t);
  const outDir = temporaryCache(t);
  const result = await generateCard(
    { url: 'https://x.com/outer/status/3000000000000000099' },
    {
      cacheDir,
      outDir,
      requestJson: async url => {
        if (requestLabel(url) === 'embed/3000000000000000099') return {};
        return {
          code: 200,
          tweet: {
            id: '3000000000000000099',
            text: '引用旧推文测试',
            lang: 'zh',
            created_timestamp: 1736937000,
            author: { name: 'Outer', screen_name: 'outer' },
            quote: {
              id: '3000000000000000098',
              text: '历史推文内容',
              lang: 'zh',
              created_timestamp: 1705314600,
              author: { name: 'Archive', screen_name: 'archive' }
            }
          }
        };
      }
    }
  );
  const actualBytes = fs.readFileSync(result.path);
  const historicalNoNow = {
    text: '引用旧推文测试',
    author: { name: 'Outer', handle: 'outer' },
    createdAt: '2025-01-15T10:30:00Z',
    quote: { text: '历史推文内容', author: { name: 'Archive', handle: 'archive' }, createdAt: '2024-01-15T10:30:00Z' }
  };
  const xeetHist = await nativeRenderer(historicalNoNow);
  assert.notEqual(
    Buffer.compare(actualBytes, Buffer.from(xeetHist.render(historicalNoNow, desktop).png)),
    0,
    'default generateCard() clock must populate now so historical quote does not render as Now'
  );
  await assertNativePng(actualBytes, {
    ...historicalNoNow,
    now: new Date().toISOString(),
    quote: { ...historicalNoNow.quote, now: new Date().toISOString() }
  });
});

test('middleware ignores default ignored sender name and local ignore.json userIds/names without affecting other users', async t => {
  const workDir = temporaryCache(t);
  const outDir = path.join(workDir, 'out');
  const ignorePath = path.join(workDir, 'ignore.json');

  assert.equal(DEFAULT_IGNORE_CONFIG_PATH, '/workspace/twitter_media_card/ignore.json');
  assert.deepEqual(DEFAULT_IGNORED_NAMES, ['真白']);

  // Missing ignore.json gracefully returns empty lists and does not throw
  assert.deepEqual(loadIgnoreConfig(ignorePath), { userIds: [], names: [] });
  assert.equal(
    shouldIgnoreSender({ userId: 'u-default', username: '真白' }, { ignoreConfigPath: ignorePath }),
    true
  );
  // Exact match only: partial match must not be ignored
  assert.equal(
    shouldIgnoreSender({ userId: 'u-partial', username: '真白的朋友' }, { ignoreConfigPath: ignorePath }),
    false
  );
  // Also checks nickname / memberNickname / author fields when provided
  assert.equal(
    shouldIgnoreSender({ userId: 'u-nick', sender: { displayName: '普通群友', memberNickname: '真白' } }, { ignoreConfigPath: ignorePath }),
    true
  );

  // Malformed ignore.json fails safe without breaking normal senders
  fs.writeFileSync(ignorePath, '{not-valid-json', 'utf8');
  assert.deepEqual(loadIgnoreConfig(ignorePath), { userIds: [], names: [] });

  // Valid ignore.json with synthetic userId and extra name
  fs.writeFileSync(
    ignorePath,
    JSON.stringify({
      userIds: ['SYNTHETIC_IGNORED_UID_001'],
      names: ['额外跳过者']
    }),
    'utf8'
  );

  let apiCalls = 0;
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(twitterPlugin, {
    cacheDir: workDir,
    outDir,
    ignoreConfigPath: ignorePath,
    requestJson: async url => {
      if (new URL(url).hostname === 'cdn.syndication.twimg.com') return {};
      apiCalls += 1;
      return {
        code: 200,
        message: 'OK',
        tweet: {
          id: '4000000000000000001',
          text: '普通群友发来的推文',
          lang: 'zh',
          author: { name: 'Tester', screen_name: 'tester' }
        }
      };
    },
    requestBuffer: async () => png
  });

  const tweetUrl = 'https://x.com/tester/status/4000000000000000001';

  // 1. Default ignored sender name ("真白") - standalone URL, native share, and mixed text all pass through untouched
  for (const [label, input, overrides] of [
    ['default name standalone', tweetUrl, { userId: 'u-normal-1', username: '真白' }],
    ['default name nativeShare', `[卡片消息]\njump_url: ${tweetUrl}`, { userId: 'u-normal-2', username: '真白', nativeShare: true }],
    ['default name mixed text', `看这个 ${tweetUrl} 哈哈`, { sender: { userId: 'u-normal-3', displayName: '真白' } }],
    ['ignore.json userId with renamed nickname', tweetUrl, { userId: 'SYNTHETIC_IGNORED_UID_001', username: '已改名的新昵称' }],
    ['ignore.json extra name', tweetUrl, { userId: 'u-normal-4', username: '额外跳过者' }]
  ]) {
    const res = await harness.message(input, overrides);
    assert.equal(res.consumed, false, label);
    assert.equal(res.passthrough, true, label);
    assert.equal(res.backgroundCount, 0, label);
    assert.equal(res.messages.length, 0, label);
  }
  assert.equal(apiCalls, 0, 'ignored senders must never trigger upstream tweet fetches');

  // 2. Normal group member (including partial name match) still triggers card parsing normally
  const normalRes = await harness.message(tweetUrl, {
    userId: 'u-other-999',
    username: '普通群友'
  });
  assert.equal(normalRes.consumed, true);
  assert.equal(normalRes.passthrough, false);
  assert.equal(normalRes.messages.length, 1);
  assert.equal(normalRes.messages[0].elements[0].type, 'image');
  assert.equal(apiCalls, 1);

  const partialNameRes = await harness.message(tweetUrl, {
    userId: 'u-other-998',
    username: '真白二号'
  });
  assert.equal(partialNameRes.consumed, true);
  assert.equal(partialNameRes.messages.length, 1);
  assert.equal(apiCalls, 2);

  // 3. Dynamically updating ignore.json takes effect immediately without plugin reload
  fs.writeFileSync(
    ignorePath,
    JSON.stringify({
      userIds: ['SYNTHETIC_IGNORED_UID_001', 'u-other-999'],
      names: []
    }),
    'utf8'
  );
  const newlyIgnored = await harness.message(tweetUrl, {
    userId: 'u-other-999',
    username: '普通群友'
  });
  assert.equal(newlyIgnored.passthrough, true);
  assert.equal(newlyIgnored.backgroundCount, 0);
  assert.equal(newlyIgnored.messages.length, 0);
  assert.equal(apiCalls, 2);
});

test('resolveCjkLocale routes Chinese, translated, Japanese, and non-CJK tweets accurately', async () => {
  const cases = [
    [
      'simplified Chinese tweet by lang',
      { text: '过期土豆：陈胜吴广', lang: 'zh' },
      'sc'
    ],
    [
      'simplified Chinese tweet without lang (Han only)',
      { text: '过期土豆：陈胜吴广' },
      'sc'
    ],
    [
      'Chinese tweet quoting a Japanese word with kana while lang=zh-CN',
      { text: '刚刚学了一个词：ありがとう', lang: 'zh-CN' },
      'sc'
    ],
    [
      'Japanese tweet translated into Chinese uses SC renderer',
      { text: '今日はいい天気ですね', lang: 'ja', translation: { text: '今天天气真不错：适合出门' } },
      'sc'
    ],
    [
      'English tweet translated into Chinese uses SC renderer',
      { text: 'Hello world', lang: 'en', translation: '你好：世界' },
      'sc'
    ],
    [
      'pure Japanese tweet with lang=ja keeps JP renderer',
      { text: '今日はいい天気ですね：東京タワー', lang: 'ja' },
      'jp'
    ],
    [
      'Japanese tweet with kana and missing lang keeps JP renderer',
      { text: '期限切れのじゃがいも：テスト' },
      'jp'
    ],
    [
      'pure Japanese tweet with kanji-only body and lang=ja keeps JP renderer',
      { text: '東京大学入学試験', lang: 'ja' },
      'jp'
    ],
    [
      'untranslated Japanese tweet whose translation equals Japanese original keeps JP renderer',
      { text: 'これは日本語テストです', lang: 'ja', translation: 'これは日本語テストです' },
      'jp'
    ],
    [
      'pure English tweet with no CJK uses default renderer without loading SC fonts',
      { text: 'Launching v2.0 today!', lang: 'en', authorName: 'Alice' },
      'default'
    ],
    [
      'English tweet quoting a Chinese tweet uses SC renderer',
      { text: 'Look at this:', lang: 'en', quote: { text: '过期土豆：陈胜吴广', lang: 'zh' } },
      'sc'
    ],
    [
      'English tweet quoting a Japanese tweet keeps JP renderer',
      { text: 'Look at this:', lang: 'en', quote: { text: 'これは日本語です', lang: 'ja' } },
      'jp'
    ],
    [
      'Chinese author name with ASCII body uses SC renderer',
      { text: 'Hello 2026', lang: 'en', authorName: '过期土豆' },
      'sc'
    ],
    [
      'Japanese author name with kana and ASCII body keeps JP renderer',
      { text: 'Hello 2026', lang: 'en', authorName: 'じゃがいも' },
      'jp'
    ],
    [
      'empty Japanese tweet quoting a Chinese tweet uses SC renderer',
      { text: '', lang: 'ja', authorName: 'Observer', quote: { text: '过期土豆：陈胜吴广', lang: 'zh' } },
      'sc'
    ],
    [
      'repost context in Chinese with ASCII body uses SC renderer',
      { text: 'Hello world', lang: 'en', repostedBy: 'Tester' },
      'sc'
    ]
  ];

  for (const [label, data, expected] of cases) {
    const post = await toPost(data);
    assert.equal(resolveCjkLocale(data, post), expected, label);
  }
});

test('extractTtcFace parses Noto Sans CJK SC from system TTC and rejects malformed inputs', () => {
  assert.throws(() => extractTtcFace(Buffer.from('not-a-font')), /Unsupported font signature|Invalid font buffer/);
  assert.throws(() => extractTtcFace(Buffer.alloc(4)), /Invalid font buffer/);
  const fakeOtf = Buffer.from('OTTO\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1');
  assert.equal(extractTtcFace(fakeOtf), fakeOtf, 'standalone OTF passes through unchanged');

  const hasSystemSc = fs.existsSync(SYSTEM_SC_FONTS.regular) && fs.existsSync(SYSTEM_SC_FONTS.bold);
  if (!hasSystemSc) return;

  for (const [weight, fontPath] of Object.entries(SYSTEM_SC_FONTS)) {
    const ttc = fs.readFileSync(fontPath);
    const otf = extractTtcFace(ttc);
    assert.equal(otf.toString('ascii', 0, 4), 'OTTO', `${weight} extracted face should be CFF/OTTO`);
    assert.ok(otf.length > 1_000_000, `${weight} extracted SC face should contain full glyph tables`);
    assert.ok(otf.length < ttc.length, `${weight} extracted single face should be smaller than TTC`);
    // Verify checksumAdjustment integrity: whole-file 32-bit big-endian sum must equal 0xB1B0AFBA.
    let sum = 0;
    for (let i = 0; i < otf.length; i += 4) {
      sum = (sum + otf.readUInt32BE(i)) >>> 0;
    }
    assert.equal(sum, 0xB1B0AFBA, `${weight} extracted OTF must have valid SFNT head checksumAdjustment`);
  }
});

test('CJK font routing renders Chinese with Noto Sans CJK SC, keeps Japanese native, and falls back safely when fonts are missing', async t => {
  const fixedNow = '2026-04-19T12:00:00Z';
  const zhData = {
    authorName: '过期土豆：测试',
    authorHandle: 'zh_tester',
    text: '过期土豆：陈胜吴广，直骨门龙试。',
    lang: 'zh',
    now: fixedNow
  };
  const jpData = {
    authorName: '日本語テスト',
    authorHandle: 'jp_tester',
    text: '期限切れのじゃがいも：直骨門竜テスト。',
    lang: 'ja',
    now: fixedNow
  };

  const zhCard = await renderCard(zhData);
  const jpCard = await renderCard(jpData);
  const zhPost = await toPost(zhData);
  const jpPost = await toPost(jpData);

  assert.equal(zhCard.locale, 'sc');
  assert.equal(jpCard.locale, 'jp');
  assert.equal(jpCard.cjkFont, 'default');

  const defaultRenderer = await getRenderer('default');
  await defaultRenderer.ensureFonts({ post: jpPost, options: desktop });
  const expectedJpPng = defaultRenderer.render(jpPost, desktop).png;
  assert.equal(
    Buffer.compare(Buffer.from(jpCard.png), Buffer.from(expectedJpPng)),
    0,
    'pure Japanese tweet must match native @xeet/core JP rendering byte-for-byte'
  );

  // When system Noto Sans CJK SC is present, Chinese card uses SC font and visibly differs from JP-default rendering.
  const hasSystemSc = fs.existsSync(SYSTEM_SC_FONTS.regular) && fs.existsSync(SYSTEM_SC_FONTS.bold);
  if (hasSystemSc) {
    assert.equal(zhCard.cjkFont, 'noto-cjk-sc');
    await defaultRenderer.ensureFonts({ post: zhPost, options: desktop });
    const jpDefaultForZh = defaultRenderer.render(zhPost, desktop).png;
    assert.notEqual(
      Buffer.compare(Buffer.from(zhCard.png), Buffer.from(jpDefaultForZh)),
      0,
      'Chinese card rendered with Noto Sans CJK SC must differ from default JP-prioritized CJK rendering'
    );

    // Emoji and non-CJK packs still load cleanly on the isolated SC renderer.
    const emojiZh = await renderCard({
      authorName: '过期土豆',
      authorHandle: 'zh_emoji',
      text: '过期土豆：陈胜吴广 🚀🛰️ 한국어',
      lang: 'zh',
      now: fixedNow
    });
    assert.equal(emojiZh.cjkFont, 'noto-cjk-sc');
    assert.equal(emojiZh.reports[0].text.visible, '过期土豆：陈胜吴广 🚀🛰️ 한국어');
  }

  // Fallback: missing or corrupted font files must gracefully degrade to the default renderer without throwing.
  const missingDir = temporaryCache(t);
  const fallbackMissing = await renderCard(zhData, {
    fontPaths: {
      regular: path.join(missingDir, 'missing-regular.ttc'),
      bold: path.join(missingDir, 'missing-bold.ttc')
    }
  });
  assert.equal(fallbackMissing.locale, 'sc');
  assert.equal(fallbackMissing.cjkFont, 'default');

  const corruptRegular = path.join(missingDir, 'corrupt-regular.ttc');
  const corruptBold = path.join(missingDir, 'corrupt-bold.ttc');
  fs.writeFileSync(corruptRegular, 'corrupted-font-bytes');
  fs.writeFileSync(corruptBold, 'corrupted-font-bytes');
  const fallbackCorrupt = await renderCard(zhData, {
    fontPaths: { regular: corruptRegular, bold: corruptBold }
  });
  assert.equal(fallbackCorrupt.locale, 'sc');
  assert.equal(fallbackCorrupt.cjkFont, 'default');

  await defaultRenderer.ensureFonts({ post: zhPost, options: desktop });
  const defaultZhPng = defaultRenderer.render(zhPost, desktop).png;
  assert.equal(Buffer.compare(Buffer.from(fallbackMissing.png), Buffer.from(defaultZhPng)), 0);
  assert.equal(Buffer.compare(Buffer.from(fallbackCorrupt.png), Buffer.from(defaultZhPng)), 0);
});
