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
    method: 'Friends.Accept', parameters: { steamId: 'uint64-string' }, access: 'shared',
  });
  for (const method of ['Friends.ListRequests', 'Friends.Decline', 'Friends.List'])
    assert.equal((await steam.describe(method)).access, 'shared');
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

test('passes SDK writes through unchanged and only routes a pre-dispatch scope response to the owner endpoint', async context => {
  const harness = await createTestContext();
  context.after(() => harness.dispose());
  await harness.load(plugin);
  const steam = harness.ctx.get('steam');
  const paths = [];
  const parameters = { steamid: '76561197960265851' };
  harness.mockService('steam-client', request => {
    paths.push(request.path);
    assert.deepEqual(JSON.parse(request.body), { action: 'call', method: 'Player.AddFriend', parameters });
    return { status: 200, body: '{"invite_sent":true,"friend_relationship":4}' };
  });
  assert.equal((await steam.call('Player.AddFriend', parameters)).invite_sent, true);
  const favorites = { favorites: [{ accountid: 123 }] };
  harness.mockService('steam-client', request => {
    paths.push(request.path);
    assert.deepEqual(JSON.parse(request.body), { action: 'call', method: 'FriendsList.SetFavorites', parameters: favorites });
    return { status: 200, body: '{}' };
  });
  await steam.call('FriendsList.SetFavorites', favorites);
  harness.mockService('steam-client', request => {
    paths.push(request.path);
    assert.deepEqual(JSON.parse(request.body), { action: 'call', method: 'UserAccount.GetClientWalletDetails', parameters: {} });
    return request.path === '/rpc'
      ? { status: 403, body: '{"error":"owner_scope_required"}' }
      : { status: 200, body: '{}' };
  });
  await steam.call('UserAccount.GetClientWalletDetails');
  harness.mockService('steam-client', request => {
    paths.push(request.path);
    return { status: 503, body: '{"error":"operation_incomplete"}' };
  });
  await assert.rejects(steam.call('Player.AddFriend', parameters), /operation_incomplete/);
  assert.deepEqual(paths, ['/rpc', '/rpc', '/rpc', '/rpc/owner', '/rpc']);
});
