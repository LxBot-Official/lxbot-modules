import { test } from 'node:test';
import assert from 'node:assert/strict';
import plugin, { createClient } from './index.mjs';

test('public reads work with no account configured', async () => {
  const client = createClient(async url => url, null);
  assert.deepEqual(await client.status(), { authenticated: false });
  const base = 'https://api.github.com/repos/example-org/demo';
  assert.equal(await client.repo('example-org', 'demo'), base);
  assert.equal(await client.issues('example-org', 'demo', 3), `${base}/issues?page=3`);
  assert.equal(await client.release('example-org', 'demo', 'docs/v1'), `${base}/releases/tags/docs%2Fv1`);
  await assert.rejects(client.api('/user'), /not connected/);
  assert.throws(() => client.pull('example-org', 'demo', 0), TypeError);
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
  const result = await client.api('/user/repos', { method: 'POST', body });
  assert.deepEqual(result, { url: `${endpoint}/g/github/user/repos`, method: 'POST', body });
  await assert.rejects(client.api('/user', { method: 'GET', body }), TypeError);
});

test('registers a shared client', () => {
  const registry = new Map();
  plugin.apply(registry);
  assert.equal(typeof registry.get('github').repo, 'function');
  assert.equal(typeof registry.get('github').api, 'function');
});
