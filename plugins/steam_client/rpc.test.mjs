import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from '@lxbot/plugin-sdk';
import plugin from './index.mjs';

test('discovers account and friend calls and rejects a target for automatic acceptance', async context => {
  const harness = await createTestContext();
  context.after(() => harness.dispose());
  harness.mockService('steam-client', () => ({ status: 200, body: '[]' }));
  await harness.load(plugin);
  const steam = harness.ctx.get('steam');
  assert.deepEqual(Object.keys(steam).sort(), ['call', 'describe', 'list']);
  assert.ok((await steam.list('friends.')).includes('Friends.List'));
  assert.deepEqual(await steam.describe('Friends.Accept'), {
    method: 'Friends.Accept', parameters: { steamId: 'uint64-string' }, access: 'owner-dm',
  });
  assert.equal((await steam.describe('Friends.AcceptNext')).access, 'authorized-conversation');
  await assert.rejects(steam.call('Friends.AcceptNext', { steamId: '76561197960265851' }), /invalid_parameters/);
  await assert.rejects(steam.call('Friends.List', []), /invalid_parameters/);
});

test('list, describe and call use the same RPC route on the shared service', async context => {
  const harness = await createTestContext();
  context.after(() => harness.dispose());
  const requests = [];
  harness.mockService('steam-client', request => {
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/rpc');
    requests.push(JSON.parse(request.body));
    return { status: 200, body: requests.at(-1).action === 'list' ? '["Player.GetOwnedGames"]' : '{"ok":true}' };
  });
  await harness.load(plugin);
  const steam = harness.ctx.get('steam');
  const method = 'Player.GetOwnedGames';
  const parameters = { steamid: '76561197960265851', appids_filter: [730] };
  assert.deepEqual(await steam.list('Player.'), [method]);
  await steam.describe(method);
  assert.deepEqual(await steam.call(method, parameters), { ok: true });
  assert.deepEqual(requests, [
    { action: 'list', filter: 'Player.' },
    { action: 'describe', method },
    { action: 'call', method, parameters },
  ]);
  harness.mockService('steam-client', () => ({ status: 404, body: '{"error":"unknown_method"}' }));
  await assert.rejects(steam.call('Player.Unknown'), /unknown_method/);
});
