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

test('discovers SDK reads, writes and notifications and validates protobuf fields offline', async () => {
  const rpc = body => request('rpc', body);
  const [status, methods] = await rpc({ action: 'list' });
  assert.equal(status, 200);
  assert.ok(methods.includes('Player.GetOwnedGames'));
  assert.ok(methods.includes('Player.GetUserAchievements'));
  assert.ok(methods.length > 400);
  for (const method of ['Player.AddFriend', 'Player.RemoveFriend', 'Player.SetProfileTheme',
    'UserAccount.CreateFriendInviteToken', 'FriendMessages.SendMessage', 'FriendsList.SetFavorites',
    'Community.PostCommentToThread', 'PublishedFile.Subscribe', 'SteamNotification.MarkNotificationsRead'])
    assert.ok(methods.includes(method), method);
  for (const method of methods) {
    const [code, info] = await rpc({ action: 'describe', method });
    assert.equal(code, 200, method);
    assert.equal(info.method, method);
    assert.equal(typeof info.parameters, 'object');
    assert.equal(info.path, info.access === 'owner-dm' ? '/rpc/owner' : '/rpc');
    assert.equal(typeof info.notification, 'boolean');
  }
  const method = 'Player.GetOwnedGames';
  const [, info] = await rpc({ action: 'describe', method });
  assert.equal(info.parameters.steamid, 'uint64-string');
  assert.deepEqual(info.parameters.appids_filter, ['UInt32']);
  const valid = { steamid: '76561197960265851', appids_filter: [730], include_appinfo: true };
  assert.deepEqual(await rpc({ action: 'call', method, parameters: valid }), [409, { error: 'not_online', status: 'signed_out' }]);
  for (const parameters of [{ steamid: 76561197960265850 }, { steamid: '18446744073709551616' }, { extra: 1 }, { appids_filter: [-1] }, { include_appinfo: 'yes' }])
    assert.equal((await rpc({ action: 'call', method, parameters }))[0], 400);
  for (const method of ['Player.AddFriend', 'Player.RemoveFriend']) {
    assert.equal((await rpc({ action: 'call', method, parameters: { steamid: valid.steamid } }))[0], 409);
    for (const steamid of [undefined, 123, '123', '103582791429521412'])
      assert.equal((await rpc({ action: 'call', method, parameters: { steamid } }))[0], 400);
  }
  for (const method of ['FriendsList.GetFriendsList', 'FriendsList.SetFavorites', 'FriendMessages.SendMessage',
    'ChatRoom.SendChatMessage', 'Player.IgnoreFriend', 'SteamNotification.MarkNotificationsRead', 'PublishedFile.Update']) {
    assert.equal((await rpc({ action: 'call', method }))[0], 409, method);
  }
  for (const method of ['FriendMessages.GetRecentMessages', 'ChatRoom.GetMessageHistory', 'UserAccount.GetClientWalletDetails',
    'Inventory.PurchaseFinalize', 'LoyaltyRewards.RedeemPoints', 'Cloud.ShareFile', 'FamilyGroups.RequestPurchase']) {
    const call = { action: 'call', method, owner: true };
    assert.equal((await rpc(call))[0], 403);
    assert.equal((await request('rpc/owner', call))[0], 409);
  }
  for (const method of ['Authentication.GenerateAccessTokenForApp', 'Cloud.GetClientEncryptionKey',
    'Econ.GetTradeOfferAccessToken', 'PlayerClient.NotifyPrivacyPrivacySettingsChanged', 'GetType', 'login'])
    for (const path of ['rpc', 'rpc/owner'])
      assert.deepEqual(await request(path, { action: 'call', method }), [404, { error: 'unknown_method' }]);
});
