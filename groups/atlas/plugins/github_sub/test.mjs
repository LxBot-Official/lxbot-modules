import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPluginContext, createTestContext } from '@lxbot/plugin-sdk';
import plugin from './main.mjs';

const sha = number => number.toString(16).padStart(40, 'a');
const commit = n => ({ sha: sha(n), commit: { message: `change ${n}\nbody` } });
const release = n => ({ id: n, tag_name: `v${n}`, published_at: new Date(n * 100000).toISOString() });
const ticket = number => ({ number, title: `request ${number}` });
const name = 'Example/Widget';
const key = name.toLowerCase();
const command = async (t, text) => (await t.command(text)).messages.map(m => m.text).join('\n');

function mock() {
  const api = {
    items: { releases: [release(1)], commits: [commit(1)], issues: [ticket(2)], pulls: [ticket(1)] },
    calls: [], error: {}, private: false, bad304: 0,
  };
  function response(route, { query, headers, responseType }, signed) {
    const [method, path] = route.split(' ');
    const type = path.split('/')[4] || 'meta';
    api.calls.push({ type, method, path, query, headers, signed, responseType });
    const fail = api.error[type];
    if (fail) return Response.json({ message: fail === 409 ? 'Git Repository is empty.' : 'do not echo me' }, { status: fail });
    if (type === 'meta') return Response.json({ full_name: path.toLowerCase().endsWith('/other') ? 'Example/Other' : name, private: api.private });
    const rows = api.items[type];
    const offset = (query.page - 1) * query.per_page;
    const page = rows.slice(offset, offset + query.per_page);
    const etag = `W/"${signed ? 'head' : 'public'}-${type}-${page.map(o => o.sha || o.id || o.number).join('-')}"`;
    if (headers['If-None-Match'] === etag) {
      return { status: 304, headers: new Headers(), json() { api.bad304++; throw Error('unexpected body read'); } };
    }
    const link = rows.length > offset + query.per_page ? '<https://invalid.example/>; rel="next"' : '';
    if (signed) return new Response(null, { headers: { etag } });
    return Response.json(page, { headers: { etag, link } });
  }
  api.public = { call: (route, args) => response(route, args, false) };
  api.enableHead = () => { api.call = (route, args) => response(route, args, true); };
  return api;
}

async function setup(t, signed = false) {
  const dir = mkdtempSync(join(tmpdir(), 'github-sub-'));
  const statePath = join(dir, 'state.json');
  const api = mock();
  if (signed) api.enableHead();
  const h = await createTestContext();
  t.after(async () => { await h.dispose(); rmSync(dir, { force: true, recursive: true }); });
  await h.load({ name: 'public_fixture', apply(ctx) { ctx.set('github', api); } });
  await h.load(plugin, { statePath });
  return { dir, statePath, api, h, state: () => JSON.parse(readFileSync(statePath, 'utf8')),
    cmd: text => command(h, text), wake: (payload = {}) => h.wake('poll', payload, { plugin: 'github_sub' }) };
}

test('commands and public URL baseline, atomic state, no historical deliveries, public 304', async t => {
  const { dir, h, state, api, cmd, wake } = await setup(t);
  assert.deepEqual(h.getCommands(), [{ name: '订阅', aliases: ['ghsub', 'gh'], description: '订阅 GitHub 公开仓库更新', permission: 'all' }]);
  assert.match(await cmd('/gh'), /暂无订阅/);
  const reply = await cmd('/订阅 添加 https://github.com/Example/Widget.git/');
  assert.match(reply, /已订阅 Example\/Widget.*release, commit/);
  assert.match(reply, /v1/);
  assert.match(reply, /change 1/);
  assert.doesNotMatch(reply, /body/);
  assert.deepEqual(state().repos[key].events, ['release', 'commit']);
  assert.equal(state().repos[key].cursors.commit.ids[0], sha(1));
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.equal(h.wakes[0].key, 'poll');
  assert.ok(Math.abs(Date.parse(h.wakes[0].at) - Date.now() - 600000) < 5000);
  assert.deepEqual((await wake(h.wakes[0].payload)).messages, []);
  assert.equal(await cmd('/ghsub check example/widget'), '暂无新动态');
  assert.equal(api.bad304, 0);
  assert.ok(api.calls.slice(-2).every(c => c.headers['If-None-Match'] && c.method === 'GET' && c.responseType === 'response'));
  assert.match(await cmd('/订阅 列表'), /10 分钟[\s\S]*Example\/Widget.*release, commit\n\d{4}-\d\d-/);
  assert.match(await cmd('/gh help'), /owner\/repo/);
});

test('authentication is confined to HEAD on verified paths, signed 304 needs no GET', async t => {
  const { api, cmd, state } = await setup(t, true);
  await cmd('/gh add Example/Widget');
  const tags = state().repos[key].etags.commit;
  assert.notEqual(tags.public, tags.validator);
  assert.equal(api.calls[0].signed, false);
  assert.equal(api.calls[0].type, 'meta');
  api.calls.length = 0;
  assert.equal(await cmd('/gh check'), '暂无新动态');
  assert.equal(api.calls.length, 2);
  assert.ok(api.calls.every(c => c.signed && c.method === 'HEAD' && c.headers['If-None-Match'].includes('head-')));
  assert.equal(api.bad304, 0);
  api.items.commits.unshift(commit(2));
  assert.match(await cmd('/gh check'), /change 2/);
  assert.deepEqual(api.calls.filter(c => !c.signed).map(c => c.type), ['commits']);
  assert.ok(api.calls.every(c => c.signed === (c.method === 'HEAD')));
  api.error.commits = 404;
  assert.match(await cmd('/gh check'), /未找到公开仓库/);
  assert.equal(state().repos[key].cursors.commit.ids[0], sha(2));
});

test('four event types in a single wake, no duplicate PR from issues, bounded list, no repeats', async t => {
  const { h, api, cmd, wake } = await setup(t);
  await cmd('/ghsub add Example/Widget all');
  api.items.releases.unshift(release(3), release(2));
  api.items.pulls.unshift(ticket(4));
  api.items.issues.unshift({ ...ticket(4), pull_request: {} }, ticket(3));
  api.items.commits.unshift(...[7, 6, 5, 4, 3, 2].map(commit));
  const batch = (await wake()).messages;
  assert.equal(batch.length, 1);
  const text = batch[0].text;
  for (const part of ['Release', 'Commit', 'PR', 'Issue', '/releases/tag/v3', '/commit/', '/pull/4', '/issues/3', '等共 6 条']) assert.ok(text.includes(part), text);
  assert.doesNotMatch(text, /change [12]|issues\/4|tag\/v1/);
  assert.equal(text.match(/\/commit\//g).length, 5);
  assert.equal(text.match(/request 4/g).length, 1);
  assert.ok(api.calls.filter(c => ['issues', 'pulls'].includes(c.type)).every(c => c.query.state === 'all' && c.query.sort === 'created'));
  assert.equal(h.wakes.at(-1).type, 'schedule');
  assert.deepEqual((await wake()).messages, []);
  assert.equal(await cmd('/订阅 检查 Example/Widget'), '暂无新动态');
});

test('repeat add changes events while retaining pending commits and baselining new issues', async t => {
  const { api, cmd, state } = await setup(t);
  await cmd('/gh add Example/Widget');
  api.items.commits.unshift(commit(2));
  await cmd('/订阅 添加 example/widget commit, issue,issue');
  assert.deepEqual(Object.keys(state().repos), [key]);
  assert.deepEqual(state().repos[key].events, ['commit', 'issue']);
  assert.deepEqual(Object.keys(state().repos[key].cursors).sort(), ['commit', 'issue']);
  const text = await cmd('/订阅 检查');
  assert.match(text, /change 2/);
  assert.doesNotMatch(text, /Issue/);
  assert.equal(await cmd('/gh check'), '暂无新动态');
});

test('validate interval, rearm, ignore obsolete wake, cancel last subscription', async t => {
  const { api, h, cmd, state, wake } = await setup(t);
  for (const input of ['4', '121', '5.5', 'five', '', '-10', '6 7']) assert.match(await cmd(`/gh interval ${input}`), /5–120/);
  await cmd('/订阅 间隔 120');
  assert.equal(h.wakes.length, 0);
  await cmd('/gh add Example/Widget');
  const old = h.wakes.at(-1).payload;
  assert.equal(state().intervalMinutes, 120);
  await cmd('/gh interval 5');
  assert.ok(Math.abs(state().nextPollAt - Date.now() - 300000) < 5000);
  const before = api.calls.length;
  await wake(old);
  assert.equal(api.calls.length, before);
  assert.match(await cmd('/订阅 删除 EXAMPLE/widget'), /已取消/);
  assert.deepEqual(h.wakes.at(-1), { type: 'cancel', key: 'poll' });
  assert.deepEqual(state().repos, {});
  assert.deepEqual((await wake()).messages, []);
  assert.equal(h.wakes.at(-1).type, 'cancel');
  assert.match(await cmd('/gh ls'), /暂无订阅/);
});

test('invalid names, hosts, event types and private repository are rejected before signed calls', async t => {
  const { h, api, cmd } = await setup(t, true);
  for (const value of ['x', 'https://github.com.evil.test/a/b', 'https://a@github.com/a/b', 'a/..', 'a/%2e%2e', 'a/b/c', 'a/b invalid']) {
    assert.match(await cmd(`/gh add ${value}`), /owner|事件/);
  }
  assert.equal(api.calls.length, 0);
  api.private = true;
  assert.match(await cmd('/gh add Example/Widget'), /仅支持/);
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].signed, false);
  assert.equal(h.wakes.length, 0);
});

for (const [code, pattern] of [[404, /未找到公开/], [403, /拒绝/], [429, /限流/]]) {
  test(`HTTP ${code} preserves state without leaking bodies`, async t => {
    const { api, h, cmd } = await setup(t);
    api.error.releases = code;
    const reply = await cmd('/gh add Example/Widget');
    assert.match(reply, pattern);
    assert.doesNotMatch(reply, /do not echo/);
    assert.equal(h.wakes.length, 0);
    assert.match(await cmd('/gh list'), /暂无订阅/);
  });
}

test('empty repository, partial failure and recovery retain affected cursor', async t => {
  const { api, cmd, state, wake } = await setup(t);
  api.items.releases = [];
  api.error.commits = 409;
  assert.match(await cmd('/订阅 添加 Example/Widget'), /Commit +暂无/);
  assert.deepEqual(state().repos[key].cursors.commit.ids, []);
  api.error.commits = 503;
  api.items.releases.push(release(1));
  const batch = (await wake()).messages;
  assert.equal(batch.length, 1);
  assert.match(batch[0].text, /v1/);
  assert.match(await cmd('/gh ls'), /503/);
  delete api.error.commits;
  assert.match(await cmd('/gh check'), /change 1/);
  assert.equal(await cmd('/gh check'), '暂无新动态');
});

test('pagination counts more than one page without forwarding the first-page ETag', async t => {
  const { api, cmd } = await setup(t);
  await cmd('/gh add Example/Widget commit');
  api.items.commits.unshift(...Array.from({ length: 35 }, (_, i) => commit(36 - i)));
  assert.match(await cmd('/gh check'), /等共 35 条/);
  assert.equal(api.calls.at(-1).query.page, 2);
  assert.equal(api.calls.at(-1).headers['If-None-Match'], undefined);
});

test('restart restores a stored subscription with no scheduled revision', async t => {
  const { cmd, statePath, state } = await setup(t);
  await cmd('/gh add Example/Widget');
  const old = state();
  delete old.scheduledRevision;
  writeFileSync(statePath, JSON.stringify(old));
  const h = await createTestContext();
  t.after(() => h.dispose());
  await h.load(plugin, { statePath });
  assert.equal(h.wakes.length, 1);
  assert.equal(h.wakes[0].key, 'poll');
  assert.equal(state().scheduledRevision, 'test');
  assert.equal(h.sent.length, 0);
});

test('host requiring an active dispatch can silently restore on ordinary traffic', async t => {
  const { cmd, statePath, state } = await setup(t);
  await cmd('/gh add Example/Widget');
  const scheduled = [];
  const runtime = await createPluginContext({ bridge: {
    async scheduleWake(request) {
      if (!request.dispatchId) throw Error('live dispatch required');
      scheduled.push(request);
      return { ok: true };
    },
  } });
  t.after(() => runtime.dispose());
  await runtime.loadPlugin({ name: 'github_sub', revision: 'upgraded', scope: 'test' }, plugin, { statePath });
  const result = await runtime.dispatchMiddleware({ dispatchId: 'example', sessionData: {}, onDecision() {} });
  assert.equal(result.consumed, false);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].key, 'poll');
  assert.equal(state().scheduledRevision, 'upgraded');
});

test('individual check and removal do not consume another subscription or cancel its wake', async t => {
  const { cmd, api, h, wake, state } = await setup(t);
  await cmd('/gh add Example/Widget commit');
  await cmd('/gh add Example/Other commit');
  api.items.commits.unshift(commit(2));
  const reply = await cmd('/gh check Example/Other');
  assert.match(reply, /Example\/Other/);
  assert.doesNotMatch(reply, /Widget/);
  assert.equal(state().repos[key].cursors.commit.ids[0], sha(1));
  assert.match(await cmd('/gh rm Example/Other'), /已取消/);
  assert.equal(h.wakes.at(-1).type, 'schedule');
  assert.match((await wake()).messages[0].text, /Example\/Widget/);
  await cmd('/gh remove Example/Widget');
  assert.equal(h.wakes.at(-1).type, 'cancel');
});

test('a failed delivery never advances the unsent cursor or validator', async t => {
  const { cmd, api, statePath, state } = await setup(t);
  await cmd('/gh add Example/Widget commit');
  const before = state().repos[key];
  const sent = [];
  const runtime = await createPluginContext({ bridge: {
    async scheduleWake() { return { ok: true }; },
    async send(message) { sent.push(message); return { status: sent.length === 1 ? 'failed' : 'delivered' }; },
  } });
  t.after(() => runtime.dispose());
  await runtime.loadPlugin({ name: 'fixture', revision: 'test', scope: 'test' }, { apply(ctx) { ctx.set('github', api); } });
  await runtime.loadPlugin({ name: 'github_sub', revision: 'test', scope: 'test' }, plugin, { statePath });
  const run = () => runtime.dispatchWake({ runId: 'fake', plugin: 'github_sub', event: { key: 'poll' }, sessionData: {} });
  api.items.commits.unshift(commit(2));
  await run();
  assert.deepEqual(state().repos[key].cursors, before.cursors);
  assert.deepEqual(state().repos[key].etags, before.etags);
  await run();
  await run();
  assert.equal(sent.length, 2);
  assert.equal(state().repos[key].cursors.commit.ids[0], sha(2));
});

test('public fetch remains available without github injection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-sub-'));
  const h = await createTestContext();
  t.after(async () => { await h.dispose(); rmSync(dir, { force: true, recursive: true }); });
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push(new URL(url));
    if (options.headers['If-None-Match']) return new Response(null, { status: 304 });
    const body = urls.at(-1).search ? [] : { full_name: name, private: false };
    return Response.json(body, { headers: { etag: '"public"' } });
  });
  await h.load(plugin, { statePath: join(dir, 'state.json') });
  assert.match(await command(h, '/gh add Example/Widget'), /已订阅/);
  assert.equal(await command(h, '/gh check'), '暂无新动态');
  assert.equal(urls.length, 5);
  assert.ok(urls.every(url => url.origin === 'https://api.github.com'));
});
