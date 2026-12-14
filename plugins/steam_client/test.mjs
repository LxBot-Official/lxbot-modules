import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from '@lxbot/plugin-sdk';
import plugin from './index.mjs';

const owner = { scene: 'dm', isOwner: true };
async function fixture(t) {
  const ctx = await createTestContext();
  t.after(() => ctx.dispose());
  const calls = [];
  ctx.mockService('steam-client', req => {
    calls.push(req);
    const data = { steamId: '76561197960265851', status: 'online', internal: 'not public' };
    return { status: 200, body: JSON.stringify(data) };
  });
  await ctx.load(plugin);
  return { ctx, calls };
}

test('login requests private delivery and schedules presence only after confirmed delivery', async t => {
  const { ctx, calls } = await fixture(t);
  await ctx.command('/steam-account login', owner);
  assert.deepEqual(calls, [{ method: 'POST', path: '/login', delivery: 'owner-image' }]);
  assert.equal(ctx.wakes[0].key, 'steam-presence');
  assert.deepEqual(ctx.wakes[0].payload, { awaitingLogin: true });
  ctx.mockService('steam-client', () => ({status: 502, body: ''}));
  const failed = await ctx.command('/steam-account login', owner);
  assert.match(failed.messages[0].text, /未确认/);
  assert.equal(ctx.wakes.length, 1);
});

test('reports the actual login once and keeps polling silently after that', async t => {
  const { ctx } = await fixture(t);
  let status = 'awaiting_scan';
  ctx.mockService('steam-client', () => ({
    status: 200, body: JSON.stringify({ status, steamId: status === 'online' ? '76561197960266184' : null }),
  }));
  await ctx.command('/steam-account login', owner);
  const check = () => ctx.wake('steam-presence', ctx.wakes.at(-1).payload, owner);
  assert.equal((await check()).messages.length, 0);
  status = 'signing_in';
  assert.equal((await check()).messages.length, 0);
  status = 'online';
  const result = await check();
  assert.equal(result.messages.length, 1);
  assert.match(result.messages[0].text, /登录成功.*76561197960266184/);
  assert.equal((await check()).messages.length, 0);
  await ctx.command('/steam-account logout', owner);
  assert.deepEqual(ctx.wakes.at(-1), { key: 'steam-presence', type: 'cancel' });
});

test('login expiry and identity mismatch give actionable replies and stop polling', async t => {
  const { ctx } = await fixture(t);
  for (const [status, text] of [['login_timeout', /超时/], ['wrong_account', /绑定不符/]]) {
    ctx.mockService('steam-client', () => ({ status: 200, body: JSON.stringify({ status }) }));
    const result = await ctx.wake('steam-presence', { awaitingLogin: true }, owner);
    assert.match(result.messages[0].text, text);
    assert.equal(ctx.wakes.length, 0);
  }
});

test('other plugins use the shared service without account controls', async t => {
  const { ctx, calls } = await fixture(t);
  await ctx.load({
    name: 'reader',
    inject: { steam: { required: false } },
    apply(context) {
      context.command('read-account').action(async () => JSON.stringify(await context.steam.call('Account.Status')));
    },
  });
  const result = await ctx.command('/read-account');
  assert.deepEqual(JSON.parse(result.messages[0].text), { steamId: '76561197960265851', status: 'online' });
  assert.equal((await ctx.command('/steam-status')).matched, false);
  await ctx.command('/steam-account login', { scene: 'group', isOwner: true });
  await ctx.command('/steam-account friends', owner);
  await ctx.command('/steam-account watch', owner);
  await ctx.wake('steam-inbox', {}, owner);
  assert.deepEqual(calls.map(call => call.path), ['/status']);
  assert.equal(ctx.wakes.length, 0);
});

test('consumers receive player presence, game details and incoming requests via Cordis', async t => {
  const { ctx } = await fixture(t);
  const steamId = '76561197960265851';
  const profile = { steamId, name: 'Example', avatarHash: null, presence: 'Online',
    game: { gameId: '42', appId: 42, name: 'Test' } };
  const incoming = { steamId: '76561197960265852', name: 'New', presence: null, game: null };
  const replies = {
    'GET /friends': [profile],
    'POST /player': profile,
    'GET /friend-requests': [incoming],
    'POST /friend-requests/accept': { steamId: incoming.steamId, status: 'accepted' },
    'POST /friend-requests/decline': { steamId: incoming.steamId, status: 'declined' },
  };
  ctx.mockService('steam-client', ({ method, path, body }) => {
    if (method === 'POST')
      assert.deepEqual(JSON.parse(body), { steamId: path === '/player' ? steamId : incoming.steamId });
    return { status: 200, body: JSON.stringify(replies[`${method} ${path}`]) };
  });
  await ctx.load({
    name: 'consumer',
    inject: { steam: { required: false } },
    apply(context) {
      context.command('read-players').action(async () => {
        const steam = context.steam;
        const friends = await steam.call('Friends.List');
        const requests = await steam.call('Friends.ListRequests');
        const target = { steamId: requests[0].steamId };
        return JSON.stringify([friends, await steam.call('Friends.GetPlayer', { steamId: friends[0].steamId }), requests,
          await steam.call('Friends.Accept', target),
          await steam.call('Friends.Decline', target)]);
      });
    },
  });
  const result = await ctx.command('/read-players', { scene: 'group', isOwner: false });
  assert.deepEqual(JSON.parse(result.messages[0].text), Object.values(replies));
});

test('numeric IDs and unavailable data cannot turn into a different player or empty lists', async t => {
  const { ctx, calls } = await fixture(t);
  const steam = ctx.ctx.get('steam');
  await assert.rejects(steam.call('Friends.GetPlayer', { steamId: Number('76561197960265851') }), /SteamID64/);
  await assert.rejects(steam.call('Friends.Accept'), /SteamID64/);
  assert.equal(calls.length, 0);
  ctx.mockService('steam-client', () => ({ status: 409, body: '{"error":"friends_syncing"}' }));
  await assert.rejects(steam.call('Friends.List'), /friends_syncing/);
});

test('automatic acceptance neither selects nor discloses a user', async t => {
  const { ctx } = await fixture(t);
  for (const accepted of [false, true]) {
    ctx.mockService('steam-client', req => {
      assert.deepEqual(req, { method: 'POST', path: '/friend-requests/accept-next', body: '{}' });
      return { status: 200, body: JSON.stringify({ accepted }) };
    });
    assert.deepEqual(await ctx.ctx.get('steam').call('Friends.AcceptNext'), { accepted });
  }
});
