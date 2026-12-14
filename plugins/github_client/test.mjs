import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin, { createClient } from './index.mjs';

test('public reads work with no account configured', async () => {
  const client = createClient(async url => url, null);
  assert.deepEqual(await client.status(), { authenticated: false });
  const base = 'https://api.github.com/repos/example-org/demo';
  const target = { owner: 'example-org', repo: 'demo' };
  assert.equal(await client.public.call('repos.get', target), base);
  assert.equal(await client.public.call('issues.list-for-repo', { ...target, query: { page: 3 } }), `${base}/issues?page=3`);
  assert.equal(await client.public.call('repos.get-release-by-tag', { ...target, tag: 'docs/v1' }), `${base}/releases/tags/docs/v1`);
  await assert.rejects(client.call('users.get-authenticated'), /not connected/);
  await assert.rejects(client.public.call('repos.delete', target), /Unknown/);
  await assert.rejects(client.public.call('graphql', { query: '{viewer{login}}' }), /Unknown/);
});

test('account calls pass JSON to the configured adapter', async () => {
  const endpoint = 'https://example.invalid';
  const client = createClient(async (url, options) => {
    if (url === `${endpoint}/_grants`) {
      return { grants: [{ name: 'github', host: 'api.github.com', pathPrefix: '/',
        port: 443, scope: 'global', injectKind: 'header' }] };
    }
    return { url, ...options };
  }, endpoint);
  const body = { name: 'demo' };
  const result = await client.call('repos.create-for-authenticated-user', { body });
  assert.deepEqual(result, { url: `${endpoint}/g/github/user/repos`, method: 'POST', body });
  await assert.rejects(client.call('users.get-authenticated', { body }), /Unexpected/);
});

test('registers a shared client', () => {
  const registry = new Map();
  plugin.apply(registry);
  assert.deepEqual(Object.keys(registry.get('github')).sort(), ['call', 'describe', 'list', 'public', 'status']);
});
