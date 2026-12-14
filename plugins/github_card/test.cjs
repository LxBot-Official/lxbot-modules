'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseGitHubTarget, fetchCardData, shouldPassthrough } = require('./main.cjs');
const { buildCardHtml, computeLanguageBar } = require('./render_card.js');

test('recognizes repository links and ignores ordinary navigation', () => {
  const base = 'https://github.com/example-org/demo';
  assert.equal(parseGitHubTarget(`${base}.git#readme`).canonicalUrl, base);
  assert.equal(parseGitHubTarget(`${base}/pull/1`).type, 'pr');
  assert.equal(parseGitHubTarget(`${base}/releases/tag/docs/v1`).tag, 'docs/v1');
  assert.equal(parseGitHubTarget('https://github.com/settings/profile'), null);
  assert.equal(parseGitHubTarget('https://example.org/repo/demo'), null);
  assert.equal(shouldPassthrough({}, base), false);
  assert.equal(shouldPassthrough({}, `See ${base}`), true);
});

test('combines repository metadata and languages in a preview', async () => {
  const target = parseGitHubTarget('https://github.com/example-org/demo');
  const card = await fetchCardData(target, {
    preview: { call: async method => method === 'repos.list-languages'
      ? { TypeScript: 30, CSS: 10 }
      : { full_name: 'example-org/demo', description: 'Code & docs', stargazers_count: 8 } },
  });
  assert.equal(card.stars, 8);
  assert.equal(card.owner, 'example-org');
  assert.equal(computeLanguageBar(card.languages)[0].pct, 75);
  const html = buildCardHtml(card);
  assert.match(html, /Code &amp; docs/);
  assert.match(html, /75\.0%/);
});

test('formats an issue title and task list', async () => {
  const target = parseGitHubTarget('https://github.com/example-org/demo/issues/1');
  const issue = await fetchCardData(target, {
    requestJson: async () => ({ number: 1, title: 'Update `docs`', body: '- [x] Draft' }),
  });
  const html = buildCardHtml(issue);
  assert.match(html, /<code class="gh-title-code">docs<\/code>/);
  assert.match(html, /class="gh-task-box gh-task-checked"/);
});
