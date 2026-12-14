import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from './index.mjs';

test('discovers GitHub methods offline and executes through the existing account adapter', async () => {
  const requests = [];
  const client = createClient(async (url, options) => {
    if (url.endsWith('/_grants'))
      return {
        grants: [
          {
            name: 'github',
            host: 'api.github.com',
            port: 443,
            pathPrefix: '/',
            scope: 'global',
            injectKind: 'header',
          },
        ],
      };
    requests.push([url, options]);
    return { ok: true };
  }, 'https://example.invalid');
  assert.ok(client.list('repos.').includes('repos.get'));
  const method = client.describe('repos.get');
  method.path = '/modified';
  assert.equal(client.describe('repos.get').path, '/repos/{owner}/{repo}');
  assert.equal(requests.length, 0);
  const target = { owner: 'example', repo: 'sample' };
  await client.call('issues.list-for-repo', { ...target, query: { labels: 'a&b', page: 2 } });
  await client.call('repos.create-or-update-file-contents', {
    ...target,
    path: 'src/foo bar',
    body: { message: 'fix', content: 'YQ==' },
  });
  await client.call('graphql', { query: '{viewer{login}}' });
  assert.equal(
    requests[0][0],
    'https://example.invalid/g/github/repos/example/sample/issues?labels=a%26b&page=2',
  );
  assert.equal(
    requests[1][0],
    'https://example.invalid/g/github/repos/example/sample/contents/src/foo%20bar',
  );
  assert.equal(requests[1][1].method, 'PUT');
  assert.equal(requests[2][1].body.query, '{viewer{login}}');
  await assert.rejects(client.call('repos.get', { ...target, repo: '..' }), /Invalid/);
  await assert.rejects(client.call('repos.get', { owner: 'example' }), /Missing/);
  await assert.rejects(client.call('issues.create', target), /Missing/);
  await assert.rejects(client.call('constructor'), /Unknown/);
  assert.equal(requests.length, 3);
});
