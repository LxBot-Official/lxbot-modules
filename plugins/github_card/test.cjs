'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTestContext } = require('@lxbot/plugin-sdk');

const githubPlugin = require('./main.cjs');
const {
  parseGitHubTarget,
  fetchCardData,
  shouldPassthrough,
  resolveCardUrl,
  buildCardMessage,
  DETAIL_BUTTON_LABEL,
} = githubPlugin;
const { buildCardHtml, computeLanguageBar } = require('./render_card.js');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertCardWithDetailButton(message, expectedUrl) {
  assert.equal(message.text, '');
  assert.equal(message.elements.length, 2);
  assert.equal(message.elements[0].type, 'image');
  assert.ok(fs.existsSync(message.elements[0].attrs.path));
  assert.deepEqual(message.elements[1], {
    type: 'link',
    attrs: {
      label: DETAIL_BUTTON_LABEL,
      url: expectedUrl,
    },
  });
}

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

test('resolves canonical card detail URLs safely and builds image + link messages', () => {
  assert.equal(DETAIL_BUTTON_LABEL, '查看详情');

  assert.equal(
    resolveCardUrl(
      { type: 'repo', owner: 'renamed-org', repo: 'renamed-repo' },
      parseGitHubTarget('https://github.com/example-org/demo')
    ),
    'https://github.com/renamed-org/renamed-repo'
  );

  assert.equal(
    resolveCardUrl(
      { type: 'release', owner: 'example-org', repo: 'demo', tagName: 'pkg@1.2.3' },
      parseGitHubTarget('https://github.com/example-org/demo/releases/latest')
    ),
    'https://github.com/example-org/demo/releases/tag/pkg%401.2.3'
  );

  assert.equal(
    resolveCardUrl(
      { type: 'release', owner: 'example-org', repo: 'demo', tagName: 'docs/v1.0.0' },
      parseGitHubTarget('https://github.com/example-org/demo/releases/tag/docs/v1.0.0')
    ),
    'https://github.com/example-org/demo/releases/tag/docs/v1.0.0'
  );

  assert.equal(
    resolveCardUrl(
      { type: 'release', owner: 'example-org', repo: 'demo', tagName: '../escape' },
      parseGitHubTarget('https://github.com/example-org/demo/releases')
    ),
    'https://github.com/example-org/demo/releases'
  );

  assert.equal(
    resolveCardUrl(
      { type: 'repo', owner: 'example-org', repo: 'demo' },
      parseGitHubTarget('https://github.com/example-org/demo/releases/tag/v1.0.0')
    ),
    'https://github.com/example-org/demo/releases/tag/v1.0.0'
  );

  assert.equal(buildCardMessage({ type: 'none' }), undefined);
  assert.deepEqual(
    buildCardMessage({ type: 'image', path: '/workspace/out/demo.png', url: 'https://github.com/example-org/demo' }),
    [
      { type: 'image', attrs: { path: '/workspace/out/demo.png' } },
      { type: 'link', attrs: { label: '查看详情', url: 'https://github.com/example-org/demo' } },
    ]
  );
});

test('middleware pairs rendered card image with detail link button across routes and delivery modes', async t => {
  const cacheDir = tempDir(t, 'gh-cache-');
  const outDir = tempDir(t, 'gh-out-');

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(githubPlugin, {
    cacheDir,
    outDir,
    requestJson: async url => {
      if (url.endsWith('/repos/example-org/demo')) {
        return {
          name: 'demo',
          full_name: 'example-org/demo',
          owner: { login: 'example-org', type: 'Organization' },
          description: 'Synthetic demo repository',
          stargazers_count: 10,
        };
      }
      if (url.endsWith('/repos/example-org/demo/languages')) return { TypeScript: 100 };
      if (url.endsWith('/repos/example-org/empty-rel')) {
        return {
          name: 'empty-rel',
          full_name: 'example-org/empty-rel',
          owner: { login: 'example-org', type: 'Organization' },
          description: 'No releases',
        };
      }
      if (url.endsWith('/repos/example-org/empty-rel/languages')) return { JavaScript: 50 };
      if (url.endsWith('/repos/example-org/empty-rel/releases/latest')) {
        const err = new Error('Not Found');
        err.statusCode = 404;
        throw err;
      }
      if (url.endsWith('/issues/12')) {
        return { number: 12, title: 'Sample issue', state: 'open', user: { login: 'alice' }, body: 'Details' };
      }
      if (url.endsWith('/issues/42')) {
        return { number: 42, pull_request: { url: 'https://api.github.com/repos/example-org/demo/pulls/42' } };
      }
      if (url.endsWith('/pulls/42')) {
        return {
          number: 42,
          title: 'Promoted pull request',
          state: 'closed',
          merged: true,
          user: { login: 'alice' },
          base: { ref: 'main', repo: { owner: { login: 'example-org' } } },
          head: { ref: 'feat', repo: { owner: { login: 'example-org' } } },
          body: 'PR body',
        };
      }
      if (url.endsWith('/releases/latest') || url.endsWith('/releases/tags/v2.0.0')) {
        return { id: 7, tag_name: 'v2.0.0', name: 'Release v2.0.0', author: { login: 'alice' }, body: 'Notes' };
      }
      if (url.endsWith('/commits/abcdef1')) {
        return {
          sha: 'abcdef1234567890abcdef1234567890abcdef12',
          commit: { message: 'fix: sample commit', author: { name: 'dev', date: '2026-01-01T00:00:00Z' } },
          stats: { additions: 3, deletions: 1 },
          files: [],
        };
      }
      if (url.endsWith('/discussions/9')) {
        return { number: 9, title: 'Sample discussion', category: { name: 'Q&A' }, user: { login: 'bob' }, body: 'Hi' };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    requestBuffer: async () => { throw new Error('offline'); },
    renderCard: async () => ({ png: Buffer.from('PNGMOCK'), width: 1440, height: 400 }),
  });

  const routeCases = [
    ['https://github.com/example-org/demo/tree/main', 'https://github.com/example-org/demo'],
    ['https://github.com/example-org/demo/issues/12?utm=1', 'https://github.com/example-org/demo/issues/12'],
    ['https://github.com/example-org/demo/issues/42', 'https://github.com/example-org/demo/pull/42'],
    ['https://github.com/example-org/demo/releases/latest', 'https://github.com/example-org/demo/releases/tag/v2.0.0'],
    ['https://github.com/example-org/empty-rel/releases', 'https://github.com/example-org/empty-rel'],
    ['https://github.com/example-org/demo/commit/abcdef1', 'https://github.com/example-org/demo/commit/abcdef1234567890abcdef1234567890abcdef12'],
    ['https://github.com/example-org/demo/discussions/9', 'https://github.com/example-org/demo/discussions/9'],
  ];

  for (const [inputUrl, expectedUrl] of routeCases) {
    const res = await harness.message(inputUrl);
    assert.equal(res.consumed, true, inputUrl);
    assert.equal(res.messages.length, 1, inputUrl);
    assertCardWithDetailButton(res.messages[0], expectedUrl);
  }

  const share = await harness.message(
    '[卡片消息]\njump_url: https://github.com/example-org/demo',
    { nativeShare: true }
  );
  assert.equal(share.consumed, true);
  assert.equal(share.messages.length, 1);
  assertCardWithDetailButton(share.messages[0], 'https://github.com/example-org/demo');

  const mixed = await harness.message('Check https://github.com/example-org/demo please');
  assert.equal(mixed.passthrough, true);
  assert.equal(mixed.backgroundCount, 1);
  assert.equal(mixed.messages.length, 1);
  assertCardWithDetailButton(mixed.messages[0], 'https://github.com/example-org/demo');

  const mentioned = await harness.message('https://github.com/example-org/demo', {
    scene: 'group',
    mentionsSelf: true,
  });
  assert.equal(mentioned.passthrough, true);
  assert.equal(mentioned.backgroundCount, 1);
  assert.equal(mentioned.messages.length, 1);
  assertCardWithDetailButton(mentioned.messages[0], 'https://github.com/example-org/demo');
});
