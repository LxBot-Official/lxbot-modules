'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatCount, formatDuration, normalizeMediaItem, normalizeTweetPayload,
  translateTweetText, parseTranslationPayload } = require('./main.cjs');
const { getTranslationLabel, toPost, renderPanels } = require('./render_card.js');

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
