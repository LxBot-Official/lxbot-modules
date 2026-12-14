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
  await assert.rejects(client.call('constructor'), /Unknown/);
  assert.equal(requests.length, 3);
});

test('REST routes, query extensions and writes work independently of the OpenAPI snapshot', async () => {
  const grant = { name: 'github', host: 'api.github.com', port: 443,
    pathPrefix: '/', scope: 'global', injectKind: 'header' };
  const client = createClient(async (url, options) =>
    url.endsWith('/_grants') ? { grants: [grant] } : { url, ...options }, 'https://example.invalid');
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'DELETE']) {
    const body = ['GET', 'HEAD'].includes(method) ? undefined : { new_field: true };
    const headers = { Accept: 'text/plain' };
    const result = await client.call(`${method} /future/{name}?limit=5`, {
      name: 'test space', query: { label: ['A&B', 'b'] }, body, headers,
    });
    assert.deepEqual(result, {
      url: 'https://example.invalid/g/github/future/test%20space?limit=5&label=A%26B&label=b',
      method, headers, body,
    });
  }
  const repo = await client.call('repos.get', { owner: 'org', repo: 'repo', query: { future: 1 } });
  assert.match(repo.url, /\/org\/repo\?future=1$/);
  const graph = await client.call('graphql', { query: '{viewer{login}}', extensions: { test: 1 } });
  assert.deepEqual(graph.body.extensions, { test: 1 });
  assert.equal((await client.public.call('GET /repos/org/repo')).url, 'https://api.github.com/repos/org/repo');
  for (const route of ['DELETE /repos/org/repo', 'GET /user', 'GET /repos/../user'])
    await assert.rejects(client.public.call(route));
  for (const route of ['GET //other.example', 'POST https://other.example/path', 'GET /%2e%2e/test', 'GET /x#y'])
    await assert.rejects(client.call(route));
});

test('raw mode preserves bytes, media headers, status and errors through the fixed adapter', async context => {
  const client = createClient(undefined, 'https://example.invalid');
  const bytes = new Uint8Array([0, 255, 2]);
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/_grants')) return Response.json({ grants: [{ name: 'github', host: 'api.github.com',
      port: 443, pathPrefix: '/', scope: 'global', injectKind: 'header' }] });
    if (url.endsWith('/raw')) {
      if (url.endsWith('/markdown/raw')) {
        assert.equal(init.body, '# hello');
        assert.equal(init.headers.get('content-type'), 'text/plain');
        return new Response('<h1>hello</h1>');
      }
      assert.deepEqual(init.body, bytes);
      assert.equal(init.headers.get('content-type'), 'application/octet-stream');
      assert.equal(init.headers.get('accept'), 'application/octet-stream');
      return new Response(bytes, { status: 422, headers: { 'X-Test': 'present' } });
    }
    if (init.method === 'HEAD') return new Response(null);
    return new Response('diff text');
  });
  const response = await client.call('POST /raw', {
    body: bytes, headers: { Accept: 'application/octet-stream' }, responseType: 'response',
  });
  assert.equal(response.status, 422);
  assert.equal(response.headers.get('X-Test'), 'present');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  assert.equal(await client.call('HEAD /user'), null);
  assert.equal(await client.call('GET /diff'), 'diff text');
  assert.equal(await client.call('markdown.render-raw', { body: '# hello' }), '<h1>hello</h1>');
});
