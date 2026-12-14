'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatCount, formatDuration, normalizeMediaItem, normalizeTweetPayload,
  translateTweetText, parseTranslationPayload } = require('./main.cjs');
const { getTranslationLabel } = require('./render_card.js');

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
