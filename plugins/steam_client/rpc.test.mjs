import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from '@lxbot/plugin-sdk';
import plugin from './index.mjs';

test('discovers account and friend calls and rejects a target for automatic acceptance', async context => {
  const harness = await createTestContext();
  context.after(() => harness.dispose());
  await harness.load(plugin);
  const steam = harness.ctx.get('steam');
  assert.ok((await steam.list('friends.')).includes('Friends.List'));
  assert.deepEqual(await steam.describe('Friends.Accept'), {
    method: 'Friends.Accept', parameters: { steamId: 'uint64-string' }, access: 'owner-dm',
  });
  assert.equal((await steam.describe('Friends.AcceptNext')).access, 'authorized-conversation');
  await assert.rejects(steam.call('Friends.AcceptNext', { steamId: '76561197960265851' }), /invalid_parameters/);
  await assert.rejects(steam.call('Friends.List', []), /invalid_parameters/);
});

