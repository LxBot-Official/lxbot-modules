import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { run } from './cli.mjs';
import { checkPublicFile, hash, inventory, moduleOf, repository, serialize } from './inventory.mjs';

const head = '1'.repeat(40);
const newer = '2'.repeat(40);
const moduleName = 'plugins/github_client';
const source = `${moduleName}/index.mjs`;
const manifest = `${moduleName}/plugin.json`;
const fixture = `${moduleName}/test.mjs`;

async function setup(context) {
  const workspace = await mkdtemp(join(tmpdir(), 'modules-test-'));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const roots = {
    workspace,
    live: join(workspace, 'current', 'global'),
    draft: join(workspace, 'staging', 'global'),
  };
  const contents = new Map();
  const tree = [source, manifest, fixture].map((path) => {
    const bytes = Buffer.from('repo ' + path);
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    contents.set(sha, bytes);
    return { type: 'blob', mode: '100644', path, sha, size: bytes.length };
  });
  for (const root of [roots.live, roots.draft]) {
    await mkdir(join(root, moduleName), { recursive: true });
    for (const { path } of tree) await writeFile(join(root, path), 'home ' + path);
  }
  function add(path, bytes) {
    const sha = hash(bytes);
    contents.set(sha, bytes);
    tree.push({ type: 'blob', mode: '100644', path, sha, size: bytes.length });
  }
  const index = inventory(new Map(tree.map((file) => [file.path, file.sha])));
  index.modules[moduleName].release = {
    source: 'home',
    revision: 'a'.repeat(64),
    version: index.modules[moduleName].version,
    separate: ['test.mjs'],
  };
  add('manifest.json', serialize(index));
  const fullName = `bot/${repository.name}`;
  const writes = [];
  const repo = {
    id: repository.id,
    owner: { id: 42 },
    full_name: fullName,
    default_branch: 'main',
  };
  const github = {
    head,
    status: async () => ({ authenticated: true, id: 42, login: 'bot' }),
    async call(method, options) {
      if (method !== 'graphql') {
        assert.equal(options.owner, 'bot');
        assert.equal(options.repo, repository.name);
      }
      if (method === 'repos.get') return repo;
      if (method === 'git.get-ref') {
        assert.match(options.ref, /^heads\//);
        return { object: { sha: this.head } };
      }
      if (method === 'git.get-tree') return { tree, truncated: false };
      if (method === 'git.get-blob') {
        return {
          encoding: 'base64',
          content: contents.get(options.file_sha).toString('base64'),
        };
      }
      writes.push(method === 'graphql' ? options : options.body);
      if (method === 'git.create-ref')
        return { ref: options.body.ref, object: { sha: options.body.sha } };
      if (method === 'pulls.create') return { number: 7 };
      assert.equal(method, 'graphql');
      return this.error
        ? { errors: [{ type: 'STALE_DATA' }] }
        : { data: { createCommitOnBranch: { commit: { oid: newer } } } };
    },
  };
  return {
    roots,
    tree,
    contents,
    repo,
    github,
    writes,
    add,
    cli: (...args) => run(github, args, roots),
  };
}

test('reports the live and repository difference, keeping public tests separate', async (context) => {
  const { cli, roots, writes } = await setup(context);
  const before = await cli('status');
  assert.equal(before.sha, head);
  assert.deepEqual(
    before.modules[moduleName].differences.map((item) => item.path),
    [source, manifest],
  );
  assert.deepEqual(before.modules[moduleName].separate, [fixture]);
  const result = await cli('checkout', moduleName, head);
  assert.equal(dirname(result.directory), roots.workspace);
  assert.equal(await readFile(join(result.directory, fixture), 'utf8'), 'repo ' + fixture);
  await assert.rejects(cli('stage', head, fixture), /separate deployment/);
  await assert.rejects(cli('plan', 'fix', 'live', fixture), /reviewed checkout/);
  assert.equal((await cli('plan', 'fix', result.directory, fixture)).changes.length, 0);
  assert.equal(writes.length, 0);
});

test('allows checkout but protects drafts and public tests on historical branches', async (context) => {
  const { cli, tree } = await setup(context);
  tree.pop();
  await cli('checkout', moduleName, head);
  await assert.rejects(cli('stage', head, fixture), /historical manifest/);
  await assert.rejects(cli('plan', 'fix', 'live', fixture), /historical manifest/);
});

test('stages only selected blobs from a pinned commit and never edits live files', async (context) => {
  const { cli, roots, writes } = await setup(context);
  const result = await cli('stage', head, source);
  assert.deepEqual(result, { sha: head, paths: ['global/' + source], published: false });
  assert.deepEqual(await cli('stage', head, source), result);
  assert.equal(await readFile(join(roots.draft, source), 'utf8'), 'repo ' + source);
  assert.equal(await readFile(join(roots.live, source), 'utf8'), 'home ' + source);
  assert.equal(await readFile(join(roots.draft, manifest), 'utf8'), 'home ' + manifest);
  assert.equal(writes.length, 0);
});

test('preflights the entire selection and preserves draft edits and deletions', async (context) => {
  const { cli, roots } = await setup(context);
  await writeFile(join(roots.draft, manifest), 'in progress');
  await assert.rejects(cli('stage', head, source, manifest), /Unpublished draft/);
  await rm(join(roots.draft, manifest));
  await assert.rejects(cli('stage', head, source, manifest), /Unpublished draft/);
  assert.equal(await readFile(join(roots.draft, source), 'utf8'), 'home ' + source);
});

test('rejects unexpected paths, links, corrupt blobs and a changed repository identity', async (context) => {
  const { cli, tree, contents, repo } = await setup(context);
  await assert.rejects(cli('stage', head, '../memory/owner.md'), /unique files/);
  await assert.rejects(cli('stage', 'main', source), /Invalid command/);
  contents.set(tree[0].sha, Buffer.from('incorrect'));
  await assert.rejects(cli('stage', head, source), /Invalid blob/);
  tree[0].mode = '120000';
  await assert.rejects(cli('checkout', moduleName, head), /Invalid file/);
  repo.id++;
  await assert.rejects(cli('status'), /Unexpected repository/);
});

test('push is pinned to the branch and previewed bytes, with one commit for all files', async (context) => {
  const { cli, github, writes, roots } = await setup(context);
  await assert.rejects(cli('plan', 'main', 'live', source), /feature branch/);
  const { digest } = await cli('plan', 'fix/test', 'live', source, manifest);
  const push = () => cli('push', 'fix/test', 'live', digest, 'Update client', source, manifest);
  github.head = newer;
  await assert.rejects(push(), /changed/);
  github.head = head;
  await writeFile(join(roots.live, source), 'new content');
  await assert.rejects(push(), /changed/);
  assert.equal(writes.length, 0);
  await writeFile(join(roots.live, source), 'home ' + source);
  assert.equal((await push()).sha, newer);
  assert.equal(writes.length, 1);
  const input = writes[0].variables.input;
  assert.equal(input.expectedHeadOid, head);
  assert.equal(input.branch.branchName, 'fix/test');
  assert.deepEqual(
    input.fileChanges.additions.map((item) => item.path),
    [source, manifest, 'manifest.json'],
  );
  github.error = true;
  await assert.rejects(push(), /STALE_DATA/);
});

test('discovers modules, includes new files in one generated manifest and tracks releases separately', async (context) => {
  const { cli, roots, writes } = await setup(context);
  const path = 'services/test-app/service.json';
  await mkdir(dirname(join(roots.draft, path)), { recursive: true });
  await writeFile(join(roots.draft, path), '{}');
  assert.ok((await cli('discover')).draft.includes('services/test-app'));
  const plan = await cli('plan', 'feature', 'draft', path);
  await cli('push', 'feature', 'draft', plan.digest, 'Add service', path);
  const additions = writes[0].variables.input.fileChanges.additions;
  const updated = JSON.parse(Buffer.from(additions.at(-1).contents, 'base64'));
  assert.equal(updated.modules['services/test-app'].files['service.json'], hash(Buffer.from('{}')));
  assert.equal(updated.modules['services/test-app'].release, undefined);
  const record = await cli(
    'plan',
    'feature',
    'record',
    moduleName,
    'home',
    'b'.repeat(64),
    updated.modules[moduleName].version,
  );
  assert.equal(record.changes[0].path, 'manifest.json');
  await assert.rejects(
    cli('plan', 'feature', 'record', moduleName, 'home', 'b'.repeat(64), 'stale'),
    /exact source version/,
  );
  const removal = await cli('plan', 'feature', 'remove', source);
  assert.equal(removal.changes[0].after, null);
  await assert.rejects(cli('plan', 'feature', 'remove', manifest), /Missing/);
});

test('binds group files to their own staging scope and leaves other groups untouched', async (context) => {
  const { cli, roots, add } = await setup(context);
  const path = 'skills/hello/SKILL.md';
  for (const name of ['atlas', 'other']) add(`groups/${name}/${path}`, Buffer.from(name));
  await writeFile(join(roots.workspace, '.lxbot-module-group'), 'atlas');
  const status = await cli('status');
  assert.equal(status.modules['groups/other/skills/hello'].comparison, 'repository-only');
  await assert.rejects(cli('stage', head, `groups/other/${path}`), /not bound/);
  const result = await cli('stage', head, `groups/atlas/${path}`);
  assert.deepEqual(result.paths, ['conversation/' + path]);
  assert.equal(
    await readFile(join(roots.workspace, 'staging/conversation', path), 'utf8'),
    'atlas',
  );
});

test('keeps runtime state, traversal and private resources out of managed paths', () => {
  assert.throws(
    () =>
      checkPublicFile('plugins/music/main.cjs', Buffer.from(`const COOKIE = "${'x'.repeat(32)}"`)),
    /sensitive/,
  );
  for (const path of [
    'plugins/x/.env',
    'services/x/node_modules/a',
    'groups/1234/plugins/p/plugin.json',
    'groups/abcdef123456/plugins/p/plugin.json',
    'groups/current-group/plugins/p/plugin.json',
    'skills/stickers/images/a.png',
    'skills/x/../a',
    'plugins/x/cookies.json',
    'groups/atlas/services/a/service.json',
    'memory/user.md',
  ])
    assert.equal(moduleOf(path), null);
  assert.equal(moduleOf('mcp/browser/mcp.json'), 'mcp/browser');
  assert.equal(moduleOf('sandbox/packages.yaml'), 'sandbox');
});

test('retries a transient read but never repeats a write or an authorization failure', async (context) => {
  const { cli, github } = await setup(context);
  const request = github.call.bind(github);
  let reads = 0;
  let writes = 0;
  const outage = Object.assign(Error('upstream'), { statusCode: 502 });
  github.call = async (method, options) => {
    if (method === 'git.create-ref') {
      writes++;
      throw outage;
    }
    if (++reads === 1) throw outage;
    return request(method, options);
  };
  await assert.rejects(cli('branch', 'fix/card', head), /upstream/);
  assert.equal(reads, 2);
  assert.equal(writes, 1);
  github.call = async () => {
    reads++;
    throw Object.assign(Error('denied'), { statusCode: 403 });
  };
  await assert.rejects(cli('status'), /denied/);
  assert.equal(reads, 3);
});

test('creates a branch at the selected revision and proposes a draft pull request', async (context) => {
  const { cli, writes } = await setup(context);
  await cli('branch', 'fix/card', head);
  await cli('pr', 'fix/card', 'Fix card');
  assert.deepEqual(writes, [
    { ref: 'refs/heads/fix/card', sha: head },
    { head: 'fix/card', base: 'main', title: 'Fix card', draft: true },
  ]);
});

test('status reports untracked live modules, release:<rev> syncs standalone bundles safely, and --record + merge complete in one flow', async (context) => {
  const { cli, roots, github, writes, add } = await setup(context);
  await writeFile(join(roots.workspace, '.lxbot-module-group'), 'atlas');
  const mcpDir = join(roots.workspace, 'current', 'conversation', 'mcp', 'maimai');
  await mkdir(mcpDir, { recursive: true });
  await writeFile(join(mcpDir, 'mcp.json'), '{"command":"node"}');
  await writeFile(join(mcpDir, 'server.mjs'), 'console.log("ok");\n');
  const rev = 'c'.repeat(64);
  const relDir = join(roots.workspace, 'current', 'conversation', '.plugin-releases', rev);
  await mkdir(relDir, { recursive: true });
  await writeFile(join(relDir, 'plugin.json'), '{"name":"steam_friends"}');
  await writeFile(join(relDir, 'main.cjs'), 'module.exports = {};\n');
  await writeFile(join(relDir, 'test.cjs'), 'const secret = "private";\n');
  add('groups/atlas/plugins/steam_friends/plugin.json', Buffer.from('{"name":"steam_friends"}'));
  add('groups/atlas/plugins/steam_friends/main.cjs', Buffer.from('old'));
  add('groups/atlas/plugins/steam_friends/test.cjs', Buffer.from('public-test'));
  const idx = inventory(new Map(
    ['plugins/github_client/index.mjs', 'plugins/github_client/plugin.json', 'plugins/github_client/test.mjs',
     'groups/atlas/plugins/steam_friends/plugin.json', 'groups/atlas/plugins/steam_friends/main.cjs', 'groups/atlas/plugins/steam_friends/test.cjs']
      .map((p) => [p, hash(Buffer.from(p.startsWith('plugins/') ? 'repo ' + p : p.endsWith('plugin.json') ? '{"name":"steam_friends"}' : p.endsWith('main.cjs') ? 'old' : 'public-test'))]),
  ));
  idx.modules['groups/atlas/plugins/steam_friends'].release = {
    source: 'standalone',
    revision: 'd'.repeat(64),
    version: idx.modules['groups/atlas/plugins/steam_friends'].version,
    separate: ['test.cjs'],
  };
  // replace manifest.json in tree
  const manifestIdx = (await cli('status')).untracked;
  assert.deepEqual(manifestIdx, ['groups/atlas/mcp/maimai']);

  // --record updates manifest release in same commit as source
  const planMcp = await cli(
    'plan',
    'sync/maimai',
    'live',
    '--record',
    `groups/atlas/mcp/maimai:home:${rev}`,
    'groups/atlas/mcp/maimai/mcp.json',
    'groups/atlas/mcp/maimai/server.mjs',
  );
  await cli(
    'push',
    'sync/maimai',
    'live',
    planMcp.digest,
    'Add maimai MCP',
    '--record',
    `groups/atlas/mcp/maimai:home:${rev}`,
    'groups/atlas/mcp/maimai/mcp.json',
    'groups/atlas/mcp/maimai/server.mjs',
  );
  const manifestAdd = writes.at(-1).variables.input.fileChanges.additions.at(-1);
  const manifestObj = JSON.parse(Buffer.from(manifestAdd.contents, 'base64'));
  assert.equal(manifestObj.modules['groups/atlas/mcp/maimai'].release.revision, rev);
  assert.equal(manifestObj.modules['groups/atlas/mcp/maimai'].release.version, manifestObj.modules['groups/atlas/mcp/maimai'].version);

  // release:<rev> reads standalone bundle and still blocks separate files
  const origCall = github.call.bind(github);
  github.call = async (method, options) => {
    if (method === 'pulls.merge') {
      writes.push(options.body);
      return { merged: true, sha: newer };
    }
    if (method === 'git.delete-ref') {
      writes.push({ deleted: options.ref });
      return {};
    }
    return origCall(method, options);
  };
  const planBundle = await cli(
    'plan',
    'sync/sf',
    `release:${rev}`,
    '--record',
    `groups/atlas/plugins/steam_friends:standalone:${rev}:test.cjs`,
    'groups/atlas/plugins/steam_friends/main.cjs',
  );
  assert.equal(planBundle.changes[0].path, 'groups/atlas/plugins/steam_friends/main.cjs');
  const merged = await cli('merge', 'sync/sf', 'Sync steam_friends');
  assert.equal(merged.merged, true);
  assert.equal(merged.branchDeleted, true);
  assert.equal(merged.sha, newer);
});
