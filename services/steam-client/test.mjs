import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { once } from 'node:events';

test('renders an in-memory PNG with a quiet zone for a synthetic pairing URL', () => {
  const output = execFileSync('node', ['qr.cjs'], { input: 'https://s.team/q/1/123456789', encoding: 'utf8' });
  const image = Buffer.from(output, 'base64');
  assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(image.readUInt32BE(16), image.readUInt32BE(20));
  assert.ok(image.readUInt32BE(16) > 300);
});

test('SteamKit2 friend callbacks, privacy filtering and scoped credential lifecycle', async t => {
  const path = `/tmp/test-store-${process.pid}.sock`;
  let version = 0;
  let value;
  const server = createServer(async (request, response) => {
    if (request.method === 'GET')
      return response.writeHead(version ? 200 : 204, { ETag: `"${version}"` }).end(value);
    if (request.method !== 'PUT' || request.headers['if-match'] !== `"${version}"`)
      return response.writeHead(503).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    value = Buffer.concat(chunks);
    response.writeHead(204, { ETag: `"${++version}"` }).end();
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(() => server.close());
  await promisify(execFile)('bash', ['start.sh', '--test'], {
    timeout: 15000, env: { ...process.env, LXBOT_CREDENTIAL_SOCKET: path },
  });
  assert.equal(version, 3);
});

async function request(path, body) {
  const response = await fetch(`http://127.0.0.1:${process.env.PORT}/${path}`, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
  });
  return [response.status, await response.json()];
}

test('candidate is offline and has no access to a real account', async () => {
  assert.deepEqual(await request('status'), [200, {
    steamId: null, status: 'signed_out',
  }]);
  assert.equal((await request('login', {}))[0], 403);
  const offline = [409, { error: 'not_online', status: 'signed_out' }];
  assert.deepEqual(await request('friend-requests/accept-next', {}), offline);
  assert.deepEqual(await request('friend-requests/accept-next', { steamId: '76561197960265851' }),
    [400, { error: 'unexpected_target' }]);
  for (const path of ['friends', 'friend-requests']) assert.deepEqual(await request(path), offline);
  for (const path of ['player', 'friend-requests/accept', 'friend-requests/decline']) {
    assert.deepEqual(await request(path, { steamId: '76561197960265851' }), offline);
    for (const steamId of [null, 76561197960265850, '123', '076561197960265851', '103582791429521412'])
      assert.equal((await request(path, { steamId }))[0], 400);
  }
  assert.equal((await request('inbox'))[0], 404);
  for (const path of ['ack', 'send']) assert.equal((await request(path, {}))[0], 404);
});
