import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from '../../plugins/github_client/index.mjs';
import {
  checkPublicFile,
  hash,
  inventory,
  markers,
  moduleOf,
  repository,
  serialize,
  validGroup,
} from './inventory.mjs';

const isCommit = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const revisionPattern = /^[0-9a-f]{64}$/;
const releaseSourcePattern = /^release:([0-9a-f]{64})$/;

async function discover(root, prefix = '') {
  const names = [];
  for (const [kind, marker] of Object.entries(markers)) {
    const dirs = await readdir(join(root, kind), { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const dir of dirs) {
      const path = `${kind}/${dir.name}/${marker}`;
      const name = moduleOf(prefix + path);
      if (dir.isDirectory() && name && (await localFile(root, path))) names.push(name);
    }
  }
  if (!prefix && (await localFile(root, 'sandbox/packages.yaml'))) names.push('sandbox');
  return names.sort();
}

function branchName(value) {
  if (
    typeof value !== 'string' ||
    value
      .split('/')
      .some(
        (part) =>
          !/^[\w-][\w.-]*$/.test(part) ||
          part.includes('..') ||
          part.endsWith('.') ||
          part.endsWith('.lock'),
      )
  )
    throw Error('Expected a branch name');
  return value;
}

async function localFile(root, path) {
  let current = root;
  try {
    for (const part of path.split('/')) {
      current = join(current, part);
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw Error(`Refusing symlink: ${path}`);
      if (current === join(root, path) && (!info.isFile() || info.size > 1024 * 1024)) {
        throw Error(`Expected a regular Home file up to 1 MiB: ${path}`);
      }
    }
    return await readFile(current);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function selected(paths) {
  if (
    !paths.length ||
    new Set(paths).size !== paths.length ||
    paths.some((path) => !moduleOf(path))
  ) {
    throw Error('Specify unique files inside module directories');
  }
  return paths;
}

function parseRecordFlags(tokens) {
  const records = [];
  const rest = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '--record') {
      const spec = tokens[++i];
      if (!spec) throw Error('Expected --record <module>:<home|standalone>:<revision>[:sep1,sep2]');
      const parts = spec.split(':');
      if (parts.length < 3 || parts.length > 4)
        throw Error('Invalid --record format; expected <module>:<home|standalone>:<revision>[:sep1,sep2]');
      const [name, kind, revision, sepSpec] = parts;
      if (!['home', 'standalone'].includes(kind) || !revisionPattern.test(revision))
        throw Error('Invalid --record source or revision');
      const separate =
        sepSpec === undefined ? undefined : sepSpec === '' || sepSpec === '-' ? [] : sepSpec.split(',');
      records.push({ name, kind, revision, separate });
    } else {
      rest.push(tokens[i]);
    }
  }
  return { records, rest };
}

async function readGithub(request) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      const transient = [502, 503, 504].includes(error.statusCode) || error.name === 'TimeoutError';
      if (!transient || attempt >= 2) throw error;
      await delay(500 * 2 ** attempt);
    }
  }
}

export async function run(
  github,
  args,
  roots = {
    live: '/agent/current/global',
    draft: '/agent/staging/global',
    workspace: '/workspace',
  },
) {
  const [command, ...params] = args;
  const [first, second, third, fourth] = params;
  const alias = (await localFile(roots.workspace, '.lxbot-module-group'))?.toString().trim();
  if (alias && !validGroup(alias)) throw Error('Invalid group alias');
  const prefix = alias ? `groups/${alias}/` : null;
  const conversation = (root) => join(dirname(root), 'conversation');
  function location(root, path) {
    if (path.startsWith('packages/')) throw Error('Use checkout for repository packages');
    if (!path.startsWith('groups/')) return { root, relative: path, scope: 'global' };
    if (!prefix || !path.startsWith(prefix))
      throw Error('This group is not bound to the current workspace');
    return { root: conversation(root), relative: path.slice(prefix.length), scope: 'conversation' };
  }
  const scanLive = async (root) => [
    ...(await discover(root)),
    ...(prefix ? await discover(conversation(root), prefix) : []),
  ];
  if (command === 'discover' && !params.length) {
    return { group: alias ?? null, live: await scanLive(roots.live), draft: await scanLive(roots.draft) };
  }
  const account = await readGithub(() => github.status());
  if (!account.authenticated) throw Error('GitHub account is not connected');
  const fullName = `${account.login}/${repository.name}`;
  const target = { owner: account.login, repo: repository.name };
  const read = (method, params) => readGithub(() => github.call(method, { ...target, ...params }));
  const repo = await read('repos.get');
  if (repo.id !== repository.id || repo.owner.id !== account.id || repo.full_name !== fullName) {
    throw Error('Unexpected repository or owner');
  }
  const main = repo.default_branch;
  async function snapshot(ref) {
    const sha = isCommit(ref) ? ref : (await read('git.get-ref', { ref: `heads/${branchName(ref)}` })).object.sha;
    if (!isCommit(sha)) throw Error('Invalid ref response');
    const tree = await read('git.get-tree', { tree_sha: sha, query: { recursive: 1 } });
    if (tree.truncated) throw Error('Incomplete repository tree');
    const entries = new Map();
    for (const file of tree.tree) {
      if (file.type === 'tree' || (file.path !== 'manifest.json' && !moduleOf(file.path))) continue;
      if (
        file.type !== 'blob' ||
        !['100644', '100755'].includes(file.mode) ||
        !isCommit(file.sha) ||
        file.size > 1024 * 1024
      )
        throw Error(`Invalid file: ${file.path}`);
      if (entries.has(file.path)) throw Error(`Duplicate path: ${file.path}`);
      entries.set(file.path, file.sha);
    }
    const meta = entries.has('manifest.json')
      ? JSON.parse(await download(entries, 'manifest.json'))
      : {};
    if (meta.schema !== 2 && !['status', 'checkout'].includes(command))
      throw Error('Use checkout to review a historical manifest before applying changes');
    return { sha, entries, index: inventory(entries, meta.schema === 2 ? meta : {}) };
  }
  async function download(entries, path) {
    const oid = entries.get(path);
    if (!oid) throw Error(`Missing at this revision: ${path}`);
    const blob = await read('git.get-blob', { file_sha: oid });
    if (blob.encoding !== 'base64') throw Error(`Invalid encoding: ${path}`);
    const bytes = Buffer.from(blob.content, 'base64');
    if (hash(bytes) !== oid) throw Error(`Invalid blob: ${path}`);
    return bytes;
  }
  if (command === 'status' && params.length <= 1) {
    const { sha, index } = await snapshot(first ?? main);
    const modules = {};
    for (const [name, item] of Object.entries(index.modules)) {
      const { release, version } = item;
      const recorded = release?.source === 'standalone';
      const summary = {
        version,
        revision: release?.revision,
        changedSinceRelease: release ? version !== release.version : null,
      };
      if (
        (name.startsWith('groups/') && (!prefix || !name.startsWith(prefix))) ||
        name.startsWith('packages/')
      ) {
        modules[name] = { ...summary, comparison: 'repository-only' };
        continue;
      }
      const differences = [];
      const separate = [];
      let matched = 0;
      if (recorded && !revisionPattern.test(release.revision))
        throw Error('Invalid release revision');
      for (const [file, remote] of Object.entries(item.files)) {
        const path = `${name}/${file}`;
        if (release?.separate?.includes(file)) {
          separate.push(path);
          continue;
        }
        const { root, relative } = location(roots.live, path);
        const bytes = recorded
          ? await localFile(
              conversation(roots.live),
              `.plugin-releases/${release.revision}/${file}`,
            )
          : await localFile(root, relative);
        const live = bytes && hash(bytes);
        if (live && live === remote) matched++;
        else differences.push({ path, live, remote });
      }
      modules[name] = {
        ...summary,
        comparison: recorded ? 'recorded-bundle' : 'live',
        matched,
        separate,
        differences,
      };
    }
    const untracked = (await scanLive(roots.live)).filter((name) => !Object.hasOwn(index.modules, name));
    return { repository: fullName, sha, group: alias ?? null, modules, untracked };
  }
  if (
    command === 'history' &&
    params.length === 1 &&
    moduleOf(`${first}/packages.yaml`) === first
  ) {
    const commits = await read('repos.list-commits', { query: { path: first, per_page: 20 } });
    return commits.map(({ sha, commit }) => ({ sha, subject: commit.message.split('\n')[0] }));
  }
  if (
    command === 'checkout' &&
    params.length === 2 &&
    moduleOf(`${first}/packages.yaml`) === first &&
    isCommit(second)
  ) {
    const { entries } = await snapshot(second);
    const paths = [...entries.keys()].filter((path) => path.startsWith(first + '/'));
    if (!paths.length) throw Error('No registered files at this revision');
    const contents = [];
    for (let start = 0; start < paths.length; start += 4)
      contents.push(
        ...(await Promise.all(
          paths.slice(start, start + 4).map((path) => download(entries, path)),
        )),
      );
    const directory = await mkdtemp(join(roots.workspace, 'lxbot-modules-'));
    for (const [index, path] of paths.entries()) {
      const file = join(directory, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, contents[index], { flag: 'wx' });
    }
    return { directory, sha: second, paths };
  }
  if (command === 'stage' && isCommit(first)) {
    const paths = selected(params.slice(1));
    const { entries, index } = await snapshot(first);
    const changes = [];
    for (const path of paths) {
      const name = moduleOf(path);
      const dest = location(roots.draft, path);
      const current = location(roots.live, path);
      const file = path.slice(name.length + 1);
      const release = index.modules[name]?.release;
      const standalone = release?.source === 'standalone';
      if (standalone && !revisionPattern.test(release.revision))
        throw Error('Invalid bundle revision');
      if (release?.separate?.includes(file))
        throw Error(`Review separate deployment file in checkout: ${path}`);
      const bytes = await download(entries, path);
      const draft = await localFile(dest.root, dest.relative);
      const live = standalone
        ? await localFile(conversation(roots.live), `.plugin-releases/${release.revision}/${file}`)
        : await localFile(current.root, current.relative);
      const publishedPath = `${dest.scope}/${dest.relative}`;
      if (draft?.equals(bytes)) {
        if (!live?.equals(bytes)) changes.push({ publishedPath, alreadyStaged: true });
        continue;
      }
      if (draft ? !live?.equals(draft) : live && !standalone)
        throw Error(`Unpublished draft: ${path}`);
      if (!live?.equals(bytes) || !draft) changes.push({ publishedPath, dest, bytes, draft });
    }
    for (const { dest, bytes, draft, alreadyStaged } of changes) {
      if (alreadyStaged) continue;
      const { root, relative: path } = dest;
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      if (!draft) {
        await writeFile(target, bytes, { flag: 'wx' });
        continue;
      }
      const temp = `${target}.${randomUUID()}`;
      await writeFile(temp, bytes, { flag: 'wx' });
      try {
        if (!(await localFile(root, path))?.equals(draft)) throw Error(`Draft changed: ${path}`);
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
    }
    return {
      sha: first,
      paths: changes.map(({ publishedPath }) => publishedPath),
      published: false,
    };
  }
  if (command === 'branch' && params.length === 2 && isCommit(second)) {
    const ref = `refs/heads/${branchName(first)}`;
    const result = await github.call('git.create-ref', { ...target, body: { ref, sha: second } });
    return { ref: result.ref, sha: result.object.sha };
  }
  if (command === 'pr' && params.length === 2 && second.trim()) {
    const result = await github.call('pulls.create', {
      ...target,
      body: { head: branchName(first), base: main, title: second, draft: true },
    });
    return { number: result.number, url: result.html_url };
  }
  if (command === 'merge' && params.length === 2 && second.trim()) {
    const head = branchName(first);
    if (head === main || isCommit(head)) throw Error('Use a feature branch for merge');
    const title = second.trim();
    const pr = await github.call('pulls.create', {
      ...target,
      body: { head, base: main, title, draft: false },
    });
    const merged = await github.call('pulls.merge', {
      ...target,
      pull_number: pr.number,
      body: { merge_method: 'squash', commit_title: title },
    });
    let branchDeleted = false;
    if (merged.merged) {
      await github.call('git.delete-ref', { ...target, ref: `heads/${head}` }).then(
        () => {
          branchDeleted = true;
        },
        () => {},
      );
    }
    return {
      number: pr.number,
      url: pr.html_url,
      sha: merged.sha,
      merged: Boolean(merged.merged),
      branchDeleted,
    };
  }
  if (command !== 'plan' && command !== 'push')
    throw Error('Invalid command or arguments. See SKILL.md');
  const branch = branchName(first);
  if (branch === main || isCommit(branch)) throw Error('Use a feature branch for changes');
  const checkout =
    typeof second === 'string' &&
    dirname(second) === roots.workspace &&
    /^lxbot-modules-[A-Za-z0-9]{6}$/.test(second.slice(roots.workspace.length + 1));
  const releaseMatch = typeof second === 'string' ? releaseSourcePattern.exec(second) : null;
  if (!checkout && !releaseMatch && !['live', 'draft', 'record', 'remove'].includes(second))
    throw Error('Expected live, draft, release:<revision>, checkout directory, record or remove');
  const source = checkout ? second : releaseMatch ? second : (roots[second] ?? second);
  const rawSelection = params.slice(command === 'plan' ? 2 : 4);
  const { records, rest: selection } = second === 'record' ? { records: [], rest: rawSelection } : parseRecordFlags(rawSelection);
  const { sha, entries, index } = await snapshot(branch);
  const changes = [],
    additions = [],
    deletions = [];
  if (second === 'record') {
    const [name, kind, revision, version, ...separate] = selection;
    const item = index.modules[name];
    if (
      !item ||
      !['home', 'standalone'].includes(kind) ||
      !revisionPattern.test(revision) ||
      version !== item.version ||
      separate.some((file) => !Object.hasOwn(item.files, file))
    )
      throw Error('Expected module, source, registry revision and exact source version');
    if (name.startsWith('groups/')) location(roots.live, `${name}/plugin.json`);
    item.release = { source: kind, revision, version, ...(separate.length ? { separate } : {}) };
  } else {
    const paths = selected(selection);
    if (releaseMatch) {
      const modules = new Set(paths.map((path) => moduleOf(path)));
      if (modules.size !== 1) throw Error('release:<revision> source accepts files from one plugin module');
      const [only] = modules;
      if (!/(?:^|\/)plugins\/[^/]+$/.test(only))
        throw Error('release:<revision> source is only for standalone plugin modules');
    } else if (second !== 'remove' && !(await lstat(source)).isDirectory())
      throw Error('Invalid source directory');
    for (const path of paths) {
      const before = entries.get(path) ?? null;
      if (path.startsWith('groups/')) location(roots.live, path);
      if (second === 'remove') {
        if (!before) throw Error(`Missing file: ${path}`);
        entries.delete(path);
        changes.push({ path, before, after: null });
        deletions.push({ path });
        continue;
      }
      const name = moduleOf(path);
      const relInModule = path.slice(name.length + 1);
      const release = index.modules[name]?.release;
      if (
        !checkout &&
        (release?.separate?.includes(relInModule) ||
          (second === 'live' && release?.source === 'standalone'))
      )
        throw Error(`Use a reviewed checkout for ${path}`);
      const { root, relative } = checkout
        ? { root: source, relative: path }
        : releaseMatch
          ? { root: conversation(roots.live), relative: `.plugin-releases/${releaseMatch[1]}/${relInModule}` }
          : location(source, path);
      const bytes = await localFile(root, relative);
      if (!bytes) throw Error(`Missing source: ${path}`);
      checkPublicFile(path, bytes);
      const after = hash(bytes);
      if (before === after) continue;
      entries.set(path, after);
      changes.push({ path, before, after });
      additions.push({ path, contents: bytes.toString('base64') });
    }
  }
  const nextIndex = inventory(entries, index);
  for (const rec of records) {
    const item = nextIndex.modules[rec.name];
    if (!item) throw Error(`Unknown module in --record: ${rec.name}`);
    if (rec.name.startsWith('groups/')) location(roots.live, `${rec.name}/plugin.json`);
    const separate = rec.separate ?? index.modules[rec.name]?.release?.separate ?? [];
    if (separate.some((file) => !Object.hasOwn(item.files, file)))
      throw Error(`Invalid separate file in --record: ${rec.name}`);
    item.release = {
      source: rec.kind,
      revision: rec.revision,
      version: item.version,
      ...(separate.length ? { separate } : {}),
    };
  }
  if (changes.length || second === 'record' || records.length) {
    const bytes = serialize(nextIndex);
    const before = entries.get('manifest.json') ?? null;
    if (before !== hash(bytes)) {
      changes.push({ path: 'manifest.json', before, after: hash(bytes) });
      additions.push({ path: 'manifest.json', contents: bytes.toString('base64') });
    }
  }
  const plan = {
    repository: fullName,
    branch,
    sha,
    source,
    ...(records.length ? { records } : {}),
    changes,
  };
  const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  if (command === 'plan') return { ...plan, digest };
  if (digest !== third) throw Error('Branch or files changed. Review a new plan');
  if (!changes.length || !fourth?.trim() || /[\r\n]/.test(fourth))
    throw Error('Expected changes and a commit subject');
  const result = await github.call('graphql', {
    query: `mutation($input:CreateCommitOnBranchInput!){
      createCommitOnBranch(input:$input){commit{oid url}}
    }`,
    variables: {
      input: {
        branch: { repositoryNameWithOwner: fullName, branchName: branch },
        expectedHeadOid: sha,
        message: { headline: fourth },
        fileChanges: { additions, deletions },
      },
    },
  });
  const commit = result.data?.createCommitOnBranch?.commit;
  if (result.errors?.length || !isCommit(commit?.oid)) {
    throw Error(
      `Commit unconfirmed: ${result.errors?.[0]?.type ?? 'unknown'}. Check branch before retrying`,
    );
  }
  return { branch, sha: commit.oid, url: commit.url };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await run(createClient(), process.argv.slice(2)), null, 2));
}
