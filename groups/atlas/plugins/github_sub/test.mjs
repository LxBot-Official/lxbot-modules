import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPluginContext, createTestContext } from '@lxbot/plugin-sdk';
import plugin from './main.mjs';
import { installationLinks, prepareApp, validateEndpoint } from './app.mjs';

const sha = number => number.toString(16).padStart(40, 'a');
const commit = n => ({ sha: sha(n), commit: { message: `change ${n}\nbody` } });
const release = n => ({ id: n, draft: false, tag_name: `v${n}`, published_at: new Date(n * 100000).toISOString() });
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
    const fail = api.error[path] ?? api.error[type];
    if (fail) return Response.json({ message: fail === 409 ? 'Git Repository is empty.' : 'do not echo me' }, { status: fail });
    if (type === 'meta') return Response.json({
      id: 71, owner: { id: 9 }, full_name: path.toLowerCase().endsWith('/other') ? 'Example/Other' : name,
      private: api.private,
    });
    const rows = api.items[type];
    const releaseId = path.split('/')[5];
    if (type === 'releases' && releaseId) {
      const row = rows.find(item => String(item.id) === releaseId);
      return row ? Response.json(row) : Response.json({}, { status: 404 });
    }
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
  await h.load(plugin, { statePath, appTargets: targets });
  return { dir, statePath, api, h, state: () => JSON.parse(readFileSync(statePath, 'utf8')),
    cmd: text => command(h, text), wake: (payload = {}) => h.wake('poll', payload, { plugin: 'github_sub' }) };
}

const targets = { [key]: { id: 71, ownerId: 9 } };
const repository = { id: 71, full_name: key, private: false, default_branch: 'main' };
const push = { installation: { id: 4 }, repository, ref: 'refs/heads/main', after: sha(2), deleted: false };
const webhook = (h, body, endpoint = 'github') => h.http({
  endpoint, id: 'delivery', body, receivedAt: new Date().toISOString(),
}, { plugin: 'github_sub' });

const bot = { id: 368910578, login: 'LxBot-Official', type: 'User' };
const app = {
  id: 6428574, slug: 'lxbot-agent', owner: bot, events: ['release', 'push'],
  permissions: { contents: 'read', metadata: 'read' },
};
const revision = 'b'.repeat(64);
const callbacks = { items: [{
  revision,
  kind: 'plugin', name: 'github_sub', endpoint: 'github', scope: 'conversation', mode: 'async',
  method: 'POST', verification: 'hmac', state: 'active', parentId: null, expiresAt: null, singleUse: false,
  url: 'https://agent.lxns.net/callbacks/' + 'a'.repeat(48),
}] };
const appClient = {
  status: async () => ({ ...bot, authenticated: true }),
  async call(method, params) {
    assert.equal(method, 'apps.get-by-slug');
    assert.equal(params.app_slug, app.slug);
    return Response.json(app);
  },
};

test('public listeners require the host-managed GitHub signature contract', () => {
  const signature = { header: 'x-hub-signature-256', prefix: 'sha256=', secretId: 'b'.repeat(32) };
  const route = { mode: 'async', method: 'POST', signature };
  validateEndpoint(undefined);
  validateEndpoint({ github: route });
  for (const value of [null, {}, { other: route }, { github: route, other: route },
    { github: { ...route, method: 'GET' } }, { github: { ...route, mode: 'sync' } },
    ...[undefined, { ...signature, prefix: '' }, { ...signature, header: 'x-hub-signature' },
      { ...signature, secretId: '' }].map(sig => ({ github: { ...route, signature: sig } }))])
    assert.throws(() => validateEndpoint(value), /验签/);
});

test('only the linked bot may prepare the pinned App installation', async () => {
  const missing = { ...appClient, call: async () => new Response(null, { status: 404 }) };
  await assert.rejects(prepareApp(missing, callbacks, revision), /404/);
  const state = { repos: { [key]: { name, events: ['release'] } } };
  assert.deepEqual(await prepareApp(appClient, callbacks, revision, state, targets), {
    owner: bot.login, appId: app.id, installations: [{ repositories: [name], url: installUrl }],
  });
  await assert.rejects(prepareApp({ ...missing, status: async () => ({ ...bot, authenticated: true, id: 31 }) }, callbacks, revision), /绑定/);
  for (const override of [{ id: 42 }, { owner: { ...bot, id: 30 } }, { permissions: { contents: 'read', issues: 'write' } },
    { events: ['release', 'issues'] }, { slug: 'different' }]) {
    await assert.rejects(prepareApp({ ...appClient, call: async () => Response.json({ ...app, ...override }) }, callbacks, revision), /归属|权限/);
  }
  await assert.rejects(prepareApp({ ...appClient, call: async () => new Response(null, { status: 403 }) }, callbacks, revision), /403/);
  for (const override of [{ revision: 'c'.repeat(64) }, { state: 'disabled' }, { singleUse: true }, { parentId: '1' }, { url: 'https://example.org' }])
    await assert.rejects(prepareApp(missing, { items: [{ ...callbacks.items[0], ...override }] }, revision), /回调/);
});

const installUrl = 'https://github.com/apps/lxbot-agent/installations/new/permissions?suggested_target_id=9&repository_ids%5B%5D=71';

test('installation links group eligible subscriptions by owner and never select all repositories', () => {
  const repos = {};
  const allowed = {};
  for (let id = 1; id <= 101; id++) {
    const name = 'one/repo' + id;
    repos[name] = { name, events: ['commit'] };
    allowed[name] = { id, ownerId: 11 };
  }
  allowed['two/project'] = { id: 110, ownerId: 12 };
  repos['two/project'] = { name: 'Two/Project', events: ['release'] };
  repos['extra/repo'] = { name: 'Extra/Repo', events: ['commit'] };
  allowed['two/deleted'] = { id: 111, ownerId: 12 };
  const plans = installationLinks(allowed, { repos });
  assert.deepEqual(plans.map(p => p.repositories.length), [100, 1, 1]);
  const urls = plans.map(p => new URL(p.url));
  assert.deepEqual(urls.map(u => u.searchParams.get('suggested_target_id')), ['11', '11', '12']);
  assert.deepEqual(urls.flatMap(u => u.searchParams.getAll('repository_ids[]')),
    [...Array.from({ length: 101 }, (_, i) => String(i + 1)), '110']);
  assert.deepEqual(installationLinks(allowed, { repos }, 'two/project'), [plans[2]]);
  assert.deepEqual(installationLinks(allowed, { repos: {} }), []);
  assert.deepEqual(installationLinks(allowed, { repos }, 'extra/repo'), []);
  repos['two/project'].id = 110;
  repos['two/project'].ownerId = 31;
  assert.deepEqual(installationLinks(allowed, { repos }, 'two/project'), []);
});

test('subscription commands offer scoped links only until an installation is received', async t => {
  const { h, api, cmd } = await setup(t);
  async function urls(text) {
    const { messages } = await h.command(text);
    return messages.flatMap(m => m.elements.filter(e => e.type === 'link').map(e => e.attrs.url));
  }
  assert.deepEqual(await urls('/gh list'), []);
  assert.deepEqual(await urls('/gh add Example/Widget issue'), []);
  assert.deepEqual(await urls('/gh add Example/Widget'), [installUrl]);
  assert.deepEqual(await urls('/订阅 列表'), [installUrl]);
  assert.deepEqual(await urls('/订阅 授权 https://github.com/Example/Widget.git'), [installUrl]);
  await cmd('/gh add Example/Other');
  assert.deepEqual(await urls('/gh install Example/Other'), []);
  assert.deepEqual(await urls('/gh install'), [installUrl]);
  await install(h, api);
  assert.deepEqual(await urls('/gh install'), []);
  assert.deepEqual(await urls('/gh list'), []);
  await webhook(h, change('removed', 4, { repositories_removed: [row] }));
  assert.deepEqual(await urls('/gh install'), [installUrl]);
  await cmd('/gh rm Example/Widget');
  assert.deepEqual(await urls('/gh install'), []);
});

const installation = {
  id: 4, account: { id: 9 }, app_id: app.id, app_slug: app.slug, repository_selection: 'selected',
  created_at: 1720000000, updated_at: 1720000000,
};
const row = { full_name: name, private: false, id: 71 };
const created = { action: 'created', installation, repositories: [row] };
function change(action, offset, fields = {}) {
  const updated_at = new Date((installation.updated_at + offset) * 1000).toISOString();
  return { action, installation: { ...installation, updated_at }, ...fields };
}

function connect(api) {
  const original = api.call;
  api.status = appClient.status;
  api.call = (method, params) => {
    if (method === 'apps.get-by-slug') return appClient.call(method, params);
    return original ? original(method, params) : new Response(null, { status: 404 });
  };
}

async function install(h, api) {
  connect(api);
  assert.deepEqual((await webhook(h, created)).messages, []);
}

test('fully covered subscriptions retire old wakes and never poll on restart or manual checks', async t => {
  const { cmd, h, api, state, statePath, wake } = await setup(t);
  await cmd('/gh add Example/Widget');
  const stale = h.wakes.at(-1).payload;
  await install(h, api);
  const migrated = state();
  migrated.scheduledRevision = 'older';
  writeFileSync(statePath, JSON.stringify(migrated));
  const fresh = await createTestContext();
  t.after(() => fresh.dispose());
  await fresh.load({ name: 'public_fixture', apply(ctx) { ctx.set('github', api); } });
  await fresh.load(plugin, { statePath, appTargets: targets });
  api.calls.length = 0;
  const list = await command(fresh, '/gh list');
  assert.match(list, /Webhook 实时推送/);
  assert.doesNotMatch(list, /分钟|最近检查/);
  await command(fresh, '/gh interval 5');
  await fresh.message('hello');
  await wake(stale);
  assert.equal(state().nextPollAt, undefined);
  assert.equal(state().scheduledRevision, undefined);
  assert.deepEqual(api.calls, []);
  api.items.commits.unshift(commit(2));
  assert.match(await command(fresh, '/gh check'), /change 2/);
  assert.deepEqual((await webhook(fresh, push)).messages, []);
  assert.deepEqual(fresh.wakes, []);
});

test('only uncovered feeds and repositories are queried until the last timed subscription is gone', async t => {
  const { cmd, h, api, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget all');
  await cmd('/gh add Example/Other commit');
  await install(h, api);
  assert.match(await cmd('/gh list'), /pr, issue 每 10 分钟检查/);
  api.calls.length = 0;
  await wake({ due: state().nextPollAt });
  assert.deepEqual([...new Set(api.calls.map(call => call.path))].sort(), [
    '/repos/Example/Other/commits', '/repos/Example/Widget/issues', '/repos/Example/Widget/pulls',
  ]);
  await cmd('/gh rm Example/Other');
  const reply = await cmd('/gh add Example/Widget');
  assert.match(reply, /Webhook 实时推送/);
  assert.equal(state().nextPollAt, undefined);
  assert.equal(h.wakes.at(-1).type, 'cancel');
});

test('suspending or removing the App restores a wake through chat and resuming stops it', async t => {
  const { cmd, h, api, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget');
  await install(h, api);
  await h.message('hello');
  assert.equal(state().nextPollAt, undefined);
  for (const body of [change('suspend', 1), change('removed', 3, { repositories_removed: [row] })]) {
    await webhook(h, body);
    await h.message('hello');
    const scheduled = h.wakes.at(-1);
    assert.equal(scheduled.type, 'schedule');
    if (body.action === 'suspend') {
      await webhook(h, change('unsuspend', 2));
      api.calls.length = 0;
      await wake(scheduled.payload);
      assert.equal(state().nextPollAt, undefined);
      assert.deepEqual(api.calls, []);
    }
  }
});

test('a webhook error rechecks only the affected feed and persistent failures stop', async t => {
  const { cmd, h, api, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget');
  await install(h, api);
  await h.message('hello');
  api.error.commits = 503;
  await assert.rejects(webhook(h, push), /503/);
  assert.equal(state().nextPollAt, undefined);
  await h.message('hello');
  api.calls.length = 0;
  for (let i = 0; i < 2; i++) {
    const due = state().nextPollAt;
    assert.ok(due);
    await wake({ due });
  }
  assert.deepEqual([...new Set(api.calls.map(call => call.type))], ['commits']);
  assert.equal(state().nextPollAt, undefined);
  assert.match(await cmd('/gh list'), /503/);
  delete api.error.commits;
  api.items.commits.unshift(commit(2));
  assert.match((await webhook(h, push)).messages[0].text, /change 2/);
  assert.equal(state().nextPollAt, undefined);
});

test('a push still missing after a second 304 is checked once more', async t => {
  const { cmd, h, api, state, wake } = await setup(t, true);
  await cmd('/gh add Example/Widget commit');
  await install(h, api);
  await h.message('idle');
  assert.deepEqual((await webhook(h, push)).messages, []);
  await h.message('retry');
  assert.ok(state().nextPollAt);
  assert.deepEqual((await wake()).messages, []);
  assert.ok(state().nextPollAt);
  api.items.commits.unshift(commit(2));
  assert.match((await wake()).messages[0].text, /change 2/);
  assert.equal(state().nextPollAt, undefined);
});

test('old queued releases survive upgrade, feed changes and failures of other releases', async t => {
  const { cmd, h, api, state, statePath, wake } = await setup(t);
  await cmd('/gh add Example/Widget release');
  await install(h, api);
  const old = state();
  old.scheduledRevision = 'older';
  old.repos[key].errors = { release: 'HTTP 503' };
  old.repos[key].cursors.release.retry = [2, 3];
  writeFileSync(statePath, JSON.stringify(old));
  await cmd('/gh list');
  assert.ok(state().nextPollAt);
  const fail = '/repos/Example/Widget/releases/2';
  api.error[fail] = 503;
  api.items.releases.unshift(release(4));
  assert.match((await wake()).messages[0].text, /tag\/v4/);
  assert.ok(state().nextPollAt);
  api.items.releases.push(release(3));
  assert.match((await wake()).messages[0].text, /tag\/v3/);
  assert.ok(state().nextPollAt);
  api.items.releases.unshift(release(5));
  assert.match((await wake()).messages[0].text, /tag\/v5/);
  assert.equal(state().nextPollAt, undefined);
  assert.equal(api.calls.filter(c => c.path === fail).length, 2);
  delete api.error[fail];
  api.items.releases.push(release(2));
  assert.match(await cmd('/gh check'), /tag\/v2/);
  assert.equal(state().nextPollAt, undefined);
});

test('a failed wake reservation still runs the current check and rearms on completion', async t => {
  const { cmd, api, statePath, state } = await setup(t);
  await cmd('/gh add Example/Widget issue');
  const sent = [];
  let attempts = 0;
  const runtime = await createPluginContext({ bridge: {
    async scheduleWake() {
      if (++attempts === 1) throw Error('temporary failure');
      return { ok: true };
    },
    async send(message) { sent.push(message); return { status: 'delivered' }; },
  } });
  t.after(() => runtime.dispose());
  await runtime.loadPlugin({ name: 'fixture', revision: 'test', scope: 'test' }, { apply(ctx) { ctx.set('github', api); } });
  await runtime.loadPlugin({ name: 'github_sub', revision: 'test', scope: 'test' }, plugin, { statePath });
  api.items.issues.unshift(ticket(3));
  await runtime.dispatchEvent('wake', { runId: 'test', plugin: 'github_sub', event: { key: 'poll' }, sessionData: {} });
  assert.equal(sent.length, 1);
  assert.equal(state().repos[key].cursors.issue.number, 3);
  assert.equal(attempts, 2);
});

test('App deliveries require a current, selected and verified public subscription', async t => {
  const { cmd, h, api, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget');
  await cmd('/gh add Example/Other');
  const original = state();
  api.calls.length = 0;
  for (const body of [push, { ...push, installation: undefined },
    { ...created, repositories: [{ ...row, full_name: 'Example/Other' }] },
    { ...created, repositories: [{ ...row, id: 99 }] },
    { ...created, repositories: [{ ...row, private: true }] },
    { ...created, installation: { ...installation, account: { id: 100 } } },
    { ...created, installation: { ...installation, app_slug: 'another-app' } },
    { ...created, installation: { ...installation, app_id: 99 } },
    { ...created, installation: { ...installation, repository_selection: 'all' } }]) {
    assert.deepEqual((await webhook(h, body)).messages, []);
  }
  assert.equal(api.calls.length, 0);
  assert.deepEqual(state(), original);
  await cmd('/gh rm Example/Other');
  await install(h, api);
  assert.match(await cmd('/gh list'), /Webhook 实时推送/);
  await cmd('/gh add Example/Widget');
  assert.equal(state().installations[key].id, 4);
  await cmd('/gh rm Example/Widget');
  api.calls.length = 0;
  assert.deepEqual((await webhook(h, push)).messages, []);
  assert.equal(api.calls.length, 0);
  await cmd('/gh add Example/Widget');
  assert.match(await cmd('/gh list'), /Webhook 实时推送/);
  api.items.commits.unshift(commit(2));
  for (const body of [{ ...push, installation: undefined }, { ...push, installation: { id: 33 } },
    { ...push, repository: { ...repository, id: 12 } }])
    assert.deepEqual((await webhook(h, body)).messages, []);
  await webhook(h, change('suspend', 2));
  await webhook(h, change('unsuspend', 1));
  assert.deepEqual((await webhook(h, push)).messages, []);
  await webhook(h, change('unsuspend', 3));
  assert.match((await webhook(h, push)).messages[0].text, /change 2/);
  assert.deepEqual((await wake()).messages, []);
  await webhook(h, change('removed', 4, { repositories_removed: [row] }));
  await webhook(h, created);
  assert.equal(state().installations[key].status, 'removed');
  await webhook(h, change('added', 5, { repositories_added: [row], repository_selection: 'selected' }));
  assert.equal(state().installations[key].status, 'active');
  await webhook(h, change('deleted', 6));
  await webhook(h, created);
  assert.equal(state().installations[key].status, 'deleted');
  api.items.commits.unshift(commit(3));
  assert.deepEqual((await webhook(h, push)).messages, []);
  assert.match((await wake()).messages[0].text, /change 3/);
  await webhook(h, { ...created, installation: { ...installation, id: 6, created_at: 1720000100, updated_at: 1720000100 } });
  await webhook(h, created);
  await webhook(h, change('deleted', 6));
  assert.equal(state().installations[key].id, 6);
  assert.equal(state().installations[key].status, 'active');
});

test('a pending installation survives a failed lookup and retries without replaying the event', async t => {
  const { cmd, h, api, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget');
  connect(api);
  api.error.meta = 503;
  await assert.rejects(webhook(h, created), /503/);
  assert.match(await cmd('/gh list'), /待核验/);
  api.items.commits.unshift(commit(2));
  assert.deepEqual((await webhook(h, push)).messages, []);
  assert.match((await wake()).messages[0].text, /change 2/);
  delete api.error.meta;
  await cmd('/gh check');
  assert.equal(state().installations[key].status, 'active');
  api.items.commits.unshift(commit(3));
  assert.match((await webhook(h, push)).messages[0].text, /change 3/);
});

test('suspension ordering and owner changes are independent of repository selection', async t => {
  const { cmd, h, api, statePath } = await setup(t);
  await cmd('/gh add Example/Widget');
  connect(api);
  await webhook(h, change('unsuspend', 3));
  await webhook(h, created);
  await webhook(h, change('suspend', 2));
  api.items.commits.unshift(commit(2));
  assert.match((await webhook(h, push)).messages[0].text, /change 2/);
  const other = await createTestContext();
  t.after(() => other.dispose());
  await other.load({ name: 'public_fixture', apply(ctx) { ctx.set('github', api); } });
  await other.load(plugin, { statePath, appTargets: { [key]: { id: 71, ownerId: 11 } } });
  assert.match(await command(other, '/gh list'), /每 10 分钟检查/);
  api.items.commits.unshift(commit(3));
  assert.deepEqual((await webhook(other, push)).messages, []);
});

test('a pending release behind page one is checked only after installation verification', async t => {
  const { cmd, api, h, state, wake } = await setup(t, true);
  api.items.releases = Array.from({ length: 30 }, (_, i) => release(31 - i));
  await cmd('/gh add Example/Widget release');
  connect(api);
  api.error.meta = 503;
  await assert.rejects(webhook(h, created), /503/);
  const event = { installation: { id: 4 }, repository, action: 'published', release: { id: 1, draft: false } };
  api.items.releases.push({ ...release(1), published_at: release(32).published_at });
  assert.deepEqual((await webhook(h, event)).messages, []);
  assert.deepEqual((await wake()).messages, []);
  assert.deepEqual(state().installations[key].releases, [1]);
  delete api.error.meta;
  assert.match((await wake()).messages[0].text, /tag\/v1\b/);
  assert.equal(state().installations[key].releases, undefined);
  assert.deepEqual((await wake()).messages, []);
});

test('an unverified installation can be recovered on a wake or revoked while pending', async t => {
  const { cmd, h, api, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget');
  connect(api);
  api.status = async () => ({ authenticated: false });
  await assert.rejects(webhook(h, created), /绑定/);
  api.status = appClient.status;
  await wake();
  assert.equal(state().installations[key].status, 'active');
  await webhook(h, change('removed', 1, { repositories_removed: [row] }));
  api.status = async () => ({ authenticated: false });
  await assert.rejects(webhook(h, change('added', 2, { repositories_added: [row] })), /绑定/);
  await webhook(h, { installation: { id: 4 }, repository, action: 'published', release: { id: 2, draft: false } });
  await webhook(h, change('deleted', 3));
  assert.equal(state().installations[key].releases, undefined);
  api.status = appClient.status;
  await wake();
  assert.equal(state().installations[key].status, 'deleted');
});

test('webhooks refresh only the subscribed feed and leave the PR and Issue timer alone', async t => {
  const { h, api, cmd, state, wake } = await setup(t, true);
  await cmd('/gh add Example/Widget all');
  await install(h, api);
  const next = state().nextPollAt;
  const scheduled = h.wakes.length;
  for (const [type, data, row, label] of [
    ['commits', push, commit(2), 'change 2'],
    ['releases', { action: 'published', release: { draft: false, id: 2 } }, release(2), 'v2'],
  ]) {
    api.items[type].unshift(row);
    api.calls.length = 0;
    const body = { installation: { id: 4 }, repository, ...data, sender: { login: 'untrusted' } };
    const { messages } = await webhook(h, body);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].text.includes(label), messages[0].text);
    assert.doesNotMatch(messages[0].text, /untrusted/);
    assert.ok(api.calls.every(c => c.type === type));
    assert.deepEqual(api.calls.filter(c => !c.signed).map(c => c.method), ['GET']);
    assert.deepEqual((await webhook(h, body)).messages, []);
  }
  assert.equal(state().nextPollAt, next);
  assert.equal(h.wakes.length, scheduled);
  assert.deepEqual((await wake()).messages, []);
});

test('an early authenticated change cannot hide a delayed public update from a targeted recheck', async t => {
  const { cmd, api, h, wake } = await setup(t, true);
  await cmd('/gh add Example/Widget commit');
  await install(h, api);
  const read = api.public.call;
  api.items.commits.unshift(commit(2));
  api.public.call = () => new Response(null, { status: 304 });
  assert.deepEqual((await webhook(h, push)).messages, []);
  api.public.call = read;
  assert.match((await wake()).messages[0].text, /change 2/);
  assert.deepEqual((await wake()).messages, []);
});

test('a published old draft beyond page one is read publicly once without masking other releases', async t => {
  const { cmd, api, h, wake } = await setup(t, true);
  api.items.releases = Array.from({ length: 30 }, (_, i) => release(31 - i));
  await cmd('/gh add Example/Widget release');
  await install(h, api);
  const oldDraft = { ...release(1), published_at: release(33).published_at };
  api.items.releases.push(oldDraft);
  const body = { installation: { id: 4 }, repository, action: 'published', release: { id: 1, draft: false, tag_name: 'spoof' } };
  const result = await webhook(h, body);
  assert.match(result.messages[0].text, /releases\/tag\/v1\b/);
  assert.doesNotMatch(result.messages[0].text, /spoof/);
  assert.equal(api.calls.at(-1).signed, false);
  assert.deepEqual((await webhook(h, body)).messages, []);
  api.items.releases.unshift(release(32));
  assert.deepEqual((await wake()).messages, []);
  assert.match(await cmd('/gh check'), /releases\/tag\/v32\b/);
  assert.deepEqual((await webhook(h, body)).messages, []);
  api.items.releases.pop();
  api.items.releases.unshift(oldDraft);
  assert.deepEqual((await wake()).messages, []);
});

test('publication hints require a numeric ID and a matching public, published release', async t => {
  const { cmd, api, h, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget release');
  await install(h, api);
  const before = state().repos[key].cursors.release;
  const event = { installation: { id: 4 }, repository, action: 'published', release: { id: 2, draft: false } };
  api.calls.length = 0;
  await webhook(h, { ...event, release: { id: '../other', draft: false } });
  assert.deepEqual(api.calls, []);
  api.items.releases.unshift({ ...release(2), draft: true });
  await assert.rejects(webhook(h, event), /核实公开发布/);
  assert.deepEqual(state().repos[key].cursors.release.ids, before.ids);
  api.items.releases[0].draft = false;
  assert.match((await wake()).messages[0].text, /tag\/v2/);
  assert.deepEqual((await webhook(h, event)).messages, []);
});

test('a release initially missing from the public API can be recovered behind page one', async t => {
  const { cmd, api, h, wake, state } = await setup(t, true);
  api.items.releases = Array.from({ length: 30 }, (_, i) => release(31 - i));
  await cmd('/gh add Example/Widget release');
  await install(h, api);
  const body = { installation: { id: 4 }, repository, action: 'published', release: { id: 1, draft: false } };
  await assert.rejects(webhook(h, body), /未找到公开/);
  api.error['/repos/Example/Widget/releases/1'] = 503;
  assert.deepEqual((await wake()).messages, []);
  assert.deepEqual(state().repos[key].cursors.release.retry, [1]);
  assert.match(await cmd('/gh list'), /补发.*503/);
  delete api.error['/repos/Example/Widget/releases/1'];
  api.items.releases.push({ ...release(1), published_at: release(32).published_at });
  assert.match((await wake()).messages[0].text, /tag\/v1\b/);
  assert.deepEqual((await webhook(h, body)).messages, []);
});

test('seeing a delayed release below a newer watermark does not drop its pending notification', async t => {
  const { cmd, api, h, wake } = await setup(t);
  await cmd('/gh add Example/Widget release');
  await install(h, api);
  api.items.releases.unshift(release(3));
  assert.match(await cmd('/gh check'), /tag\/v3/);
  const body = { installation: { id: 4 }, repository, action: 'published', release: { id: 2, draft: false } };
  await assert.rejects(webhook(h, body), /未找到公开/);
  api.items.releases.splice(1, 0, release(2));
  assert.match((await wake()).messages[0].text, /tag\/v2/);
  assert.deepEqual((await wake()).messages, []);
});

test('a delayed release survives a newer manual check and explicit delivery failure on a feed 304', async t => {
  const { cmd, api, h, state, statePath, wake } = await setup(t, true);
  api.items.releases = Array.from({ length: 30 }, (_, i) => release(31 - i));
  await cmd('/gh add Example/Widget release');
  await install(h, api);
  const old = state();
  delete old.repos[key].cursors.release.since;
  writeFileSync(statePath, JSON.stringify(old));
  api.items.releases.push({ ...release(1), published_at: release(32).published_at });
  api.items.releases.unshift(release(33));
  assert.match(await cmd('/gh check'), /tag\/v33/);
  const body = { installation: { id: 4 }, repository, action: 'published', release: { id: 1, draft: false } };
  const runtime = await createPluginContext({ bridge: {
    async send() { return { status: 'failed' }; },
  } });
  t.after(() => runtime.dispose());
  await runtime.loadPlugin({ name: 'fixture', revision: 'test', scope: 'test' }, { apply(ctx) { ctx.set('github', api); } });
  await runtime.loadPlugin({ name: 'github_sub', revision: 'test', scope: 'test' }, plugin, { statePath, appTargets: targets });
  await assert.rejects(runtime.dispatchEvent('http', {
    runId: 'late', plugin: 'github_sub', event: { endpoint: 'github', body }, sessionData: {},
    signal: new AbortController().signal,
  }), /动态发送失败/);
  assert.match((await wake()).messages[0].text, /tag\/v1\b/);
  assert.deepEqual((await wake()).messages, []);
  assert.deepEqual((await webhook(h, body)).messages, []);
});

test('a withdrawn release waiting for redelivery does not block the next public feed', async t => {
  const { cmd, api, state, statePath } = await setup(t);
  await cmd('/gh add Example/Widget release');
  const previous = state();
  previous.repos[key].cursors.release.retry = [2];
  writeFileSync(statePath, JSON.stringify(previous));
  api.items.releases.unshift(release(3));
  const result = await cmd('/gh check');
  assert.match(result, /tag\/v3/);
  assert.match(result, /补发时未能核实/);
  assert.equal(await cmd('/gh check'), '暂无新动态');
});

test('unrelated, malformed and private deliveries never cause reads or chat replies', async t => {
  const { cmd, api, h, state } = await setup(t);
  await cmd('/gh add Example/Widget commit');
  await install(h, api);
  const before = state();
  api.calls.length = 0;
  for (const body of [
    null, {}, { repository, zen: 'ping' }, { ...push, deleted: true },
    { ...push, after: '' }, { ...push, installation: { id: 4, app_id: 33 } },
    { ...push, repository: { ...repository, owner: { id: 10 } } },
    { ...push, repository: { ...repository, visibility: 'internal' } },
    { ...push, ref: 'refs/heads/other' }, { ...push, repository: { ...repository, private: true } },
    { ...push, repository: { ...repository, full_name: 'Example/Other' } },
    { ...push, repository: { ...repository, full_name: '__proto__' } },
    { repository, action: 'opened', issue: { number: 4 } },
  ]) assert.deepEqual((await webhook(h, body)).messages, []);
  assert.deepEqual((await webhook(h, push, 'other')).messages, []);
  assert.deepEqual(api.calls, []);
  assert.deepEqual(state(), before);
});

test('failed webhook checks surface in run status and recover on a targeted recheck', async t => {
  const { cmd, api, h, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget commit');
  await install(h, api);
  api.items.commits.unshift(commit(2));
  api.error.commits = 503;
  await assert.rejects(webhook(h, push), /503/);
  assert.equal(state().repos[key].cursors.commit.ids[0], sha(1));
  delete api.error.commits;
  assert.match((await wake()).messages[0].text, /change 2/);
  assert.deepEqual((await webhook(h, push)).messages, []);
});

test('a successful webhook clears only errors for the recovered feed', async t => {
  const { cmd, api, h } = await setup(t);
  await cmd('/gh add Example/Widget');
  await install(h, api);
  api.error.commits = 503;
  api.error.releases = 502;
  await cmd('/gh check');
  assert.match(await cmd('/gh list'), /503/);
  delete api.error.commits;
  await webhook(h, push);
  const listed = await cmd('/gh list');
  assert.match(listed, /502/);
  assert.doesNotMatch(listed, /503/);
});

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
  assert.match(await cmd('/订阅 列表'), /Example\/Widget.*release, commit\n每 10 分钟检查 · 最近检查 \d{4}-\d\d-/);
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

test('explicit check restores a cancelled host wake even on the same revision', async t => {
  const { cmd, statePath, state, api } = await setup(t);
  await cmd('/gh add Example/Widget');
  const due = state().nextPollAt;
  const h = await createTestContext();
  t.after(() => h.dispose());
  await h.load({ name: 'public_fixture', apply(ctx) { ctx.set('github', api); } });
  await h.load(plugin, { statePath });
  assert.equal(h.wakes.length, 0);
  assert.equal(await command(h, '/gh check'), '暂无新动态');
  assert.equal(h.wakes.length, 1);
  assert.equal(Date.parse(h.wakes[0].at), due);
  assert.equal(h.wakes[0].payload.due, due);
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
  const run = () => runtime.dispatchEvent('wake', { runId: 'fake', plugin: 'github_sub', event: { key: 'poll' }, sessionData: {} });
  api.items.commits.unshift(commit(2));
  await run();
  assert.deepEqual(state().repos[key].cursors, before.cursors);
  assert.deepEqual(state().repos[key].etags, before.etags);
  await run();
  await run();
  assert.equal(sent.length, 2);
  assert.equal(state().repos[key].cursors.commit.ids[0], sha(2));
});

test('unknown delivery stays visible and never replays the batch', async t => {
  const { h, cmd, api, statePath, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget commit');
  await install(h, api);
  api.items.commits.unshift(commit(2));
  const runtime = await createPluginContext({ bridge: {
    async send() { return { status: 'unknown' }; },
  } });
  t.after(() => runtime.dispose());
  await runtime.loadPlugin({ name: 'fixture', revision: 'test', scope: 'test' }, { apply(ctx) { ctx.set('github', api); } });
  await runtime.loadPlugin({ name: 'github_sub', revision: 'test', scope: 'test' }, plugin, { statePath, appTargets: targets });
  await assert.rejects(runtime.dispatchEvent('http', {
    runId: 'delivery', plugin: 'github_sub', event: { endpoint: 'github', body: push }, sessionData: {},
    signal: new AbortController().signal,
  }), /送达情况未知/);
  assert.deepEqual((await wake()).messages, []);
  assert.match(await cmd('/gh list'), /送达情况未知/);
  api.items.commits.unshift(commit(3));
  assert.match((await webhook(h, { ...push, after: sha(3) })).messages[0].text, /change 3/);
  assert.equal(state().repos[key].pending, undefined);
});

test('a restart after sending but before final save cannot duplicate a webhook during manual recovery', async t => {
  const { h, cmd, api, statePath, state, wake } = await setup(t);
  await cmd('/gh add Example/Widget commit');
  await install(h, api);
  api.items.commits.unshift(commit(2));
  let checkpoint;
  const runtime = await createPluginContext({ bridge: {
    async send() {
      checkpoint = readFileSync(statePath);
      return { status: 'delivered' };
    },
  } });
  t.after(() => runtime.dispose());
  await runtime.loadPlugin({ name: 'fixture', revision: 'test', scope: 'test' }, { apply(ctx) { ctx.set('github', api); } });
  await runtime.loadPlugin({ name: 'github_sub', revision: 'test', scope: 'test' }, plugin, { statePath, appTargets: targets });
  await runtime.dispatchEvent('http', {
    runId: 'delivery', plugin: 'github_sub', event: { endpoint: 'github', body: push }, sessionData: {},
    signal: new AbortController().signal,
  });
  assert.equal(state().repos[key].pending, undefined);
  writeFileSync(statePath, checkpoint);
  assert.match(await cmd('/gh list'), /送达情况未知/);
  assert.deepEqual((await wake()).messages, []);
  api.items.commits.unshift(commit(3));
  const next = await cmd('/gh check');
  assert.match(next, /change 3/);
  assert.doesNotMatch(next, /change 2/);
  assert.equal(state().repos[key].pending, undefined);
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
