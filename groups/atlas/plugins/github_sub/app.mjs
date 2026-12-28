import { basename } from 'node:path';
import { Notice, parseRepo } from './github.mjs';
import manifest from './plugin.json' with { type: 'json' };

const owner = { login: 'LxBot-Official', id: 368910578 };
const appName = 'LxBot Agent';
const slug = appName.toLowerCase().replaceAll(' ', '-');
const events = ['push', 'release'];
const appId = 6428574;

async function lookupApp(github) {
  const account = await github?.status();
  if (!account?.authenticated || account.id !== owner.id || account.login !== owner.login)
    throw new Notice('请核对机器人绑定的 GitHub 账号，应为 ' + owner.login + '。');

  const response = await github.call('apps.get-by-slug', { app_slug: slug, responseType: 'response' });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Notice(`GitHub App 查询失败（HTTP ${response.status}）。`);
  }
  const app = await response.json();
  if (app.slug !== slug || app.owner?.id !== account.id || app.owner.login !== account.login ||
      app.owner.type !== 'User' || app.id !== appId)
    throw new Notice('GitHub App 归属与机器人账号不符，请检查注册账号和名称。');
  if (app.permissions?.contents !== 'read' || Object.entries(app.permissions).some(
    ([name, access]) => !['contents', 'metadata'].includes(name) || access !== 'read'
  ) || !Array.isArray(app.events) || app.events.length !== events.length ||
      !events.every(event => app.events.includes(event)))
    throw new Notice('请核对 GitHub App 权限和事件。仅需只读 Contents、Metadata 及 push、release。');
  return app;
}

// GitHub defaults to all repositories if repository_ids[] is absent.
export function installationLinks(targets, state, requested) {
  const groups = new Map();
  for (const [key, target] of Object.entries(targets)) {
    if (requested && key !== requested) continue;
    const repo = state.repos[key];
    if (!repo?.events.some(event => event === 'commit' || event === 'release')) continue;
    if (repo.id !== undefined && (repo.id !== target.id || repo.ownerId !== target.ownerId)) continue;
    const binding = installationFor(targets, state, key);
    if (binding?.status === 'active' || binding?.status === 'pending') continue;
    const group = groups.get(target.ownerId) ?? new Map();
    group.set(target.id, repo.name);
    groups.set(target.ownerId, group);
  }
  const plans = [];
  for (const [ownerId, repos] of groups) {
    const entries = [...repos];
    for (let i = 0; i < entries.length; i += 100) {
      const batch = entries.slice(i, i + 100);
      const url = new URL(`https://github.com/apps/${slug}/installations/new/permissions`);
      url.searchParams.set('suggested_target_id', String(ownerId));
      for (const [id] of batch) url.searchParams.append('repository_ids[]', String(id));
      plans.push({ repositories: batch.map(([, name]) => name), url: url.href });
    }
  }
  return plans;
}

// Called by the Agent with the current conversation's plugins(action: "callbacks") result.
// The endpoint itself must never appear in the result or in a group reply.
export async function prepareApp(github, callbacks, revision, state, targets = appTargets) {
  const matches = callbacks.items.filter(row =>
    row.name === 'github_sub' && row.scope === 'conversation' && row.kind === 'plugin' &&
    row.endpoint === 'github' && row.state === 'active' && row.parentId === null &&
    row.method === 'POST' && row.mode === 'async' && row.verification === 'hmac' &&
    row.singleUse === false && row.expiresAt === null);
  if (matches.length !== 1 || callbacks.hasMore || !/^[a-f0-9]{64}$/.test(revision) ||
      matches[0].revision !== revision || !/^https:\/\/agent\.lxns\.net\/callbacks\/[a-f0-9]{48}$/.test(matches[0].url))
    throw new Notice('请先确认本会话 github_sub 的长期签名回调。');
  const app = await lookupApp(github);
  return { owner: owner.login, appId: app.id, installations: installationLinks(targets, state) };
}

// Enforcement (raw body HMAC and replay filtering) is in the host, BEFORE dispatch.
// The repository's generic manifest has no public listener, only the deployment does.
export function validateEndpoint(http) {
  if (http === undefined) return;
  const route = http?.github;
  const signature = route?.signature;
  if (!route || Object.keys(http).length !== 1 || route.mode !== 'async' || route.method !== 'POST' ||
      signature?.header !== 'x-hub-signature-256' || signature.prefix !== 'sha256=' ||
      typeof signature.secretId !== 'string' || !/^[a-f0-9]{32}$/.test(signature.secretId))
    throw new Notice('GitHub 回调必须使用专用密钥和 X-Hub-Signature-256 验签。');
}
validateEndpoint(manifest.http);
export const appTargets = manifest.appTargets ?? {};
if (manifest.http && !Object.keys(appTargets).length)
  throw new Notice('启用 GitHub App 回调前，请确认本会话要接入的仓库。');
for (const [key, target] of Object.entries(appTargets)) {
  if (parseRepo(key).toLowerCase() !== key || !Number.isSafeInteger(target.id) || target.id <= 0 ||
      !Number.isSafeInteger(target.ownerId) || target.ownerId <= 0)
    throw new Notice('请核对 GitHub App 接入仓库名、仓库编号和所有者编号。');
}

// Only the Agent runs this in the published bundle. Never print callback URLs in a group command.
if (import.meta.main) {
  const { json } = await import('node:stream/consumers');
  const { createClient } = await import('/agent/current/global/plugins/github_client/index.mjs');
  const { readFile } = await import('node:fs/promises');
  const state = JSON.parse(await readFile('/workspace/github-sub/state.json', 'utf8'));
  const plan = await prepareApp(createClient(), await json(process.stdin), basename(import.meta.dirname), state);
  console.log(JSON.stringify(plan));
}

function timestamp(value) {
  return typeof value === 'number' ? value * 1000 : Date.parse(value);
}

export function installationFor(targets, state, key) {
  const binding = state.installations?.[key];
  const target = targets[key];
  if (target && binding?.appId === appId && binding.repoId === target.id && binding?.ownerId === target.ownerId) return binding;
}

// Repository access and installation suspension change independently and can arrive out of order.
function applyChange(binding, body, key, updatedAt) {
  const { installation, action } = body;
  const selection = body.repository_selection ?? installation.repository_selection;
  if (action === 'deleted') {
    binding.status = 'deleted';
    delete binding.releases;
    return true;
  }
  if (action === 'suspend' || action === 'unsuspend') {
    if (updatedAt < binding.suspensionAt ||
        (updatedAt === binding.suspensionAt && binding.suspended)) return false;
    binding.suspensionAt = updatedAt;
    binding.suspended = action === 'suspend';
    return true;
  }
  if (updatedAt < binding.selectionAt) return false;
  const removed = Array.isArray(body.repositories_removed) &&
    body.repositories_removed.some(row => row?.id === binding.repoId);
  if (selection === 'all' || removed) {
    binding.status = 'removed';
    delete binding.releases;
  } else {
    const added = action === 'created' ? body.repositories : body.repositories_added;
    if (selection !== 'selected' || !Array.isArray(added) || updatedAt === binding.selectionAt ||
        !added.some(row => row?.id === binding.repoId && row.private === false && (!row.visibility || row.visibility === 'public') &&
          typeof row.full_name === 'string' && row.full_name.toLowerCase() === key)) return false;
    binding.status = 'pending';
    if (updatedAt > binding.suspensionAt) {
      binding.suspensionAt = updatedAt;
      binding.suspended = !!installation.suspended_at;
    }
  }
  binding.selectionAt = updatedAt;
  return true;
}

// The public app can be installed anywhere. Only track the deployment's selected public subscriptions.
export function updateInstallation(targets, state, body) {
  const installation = body?.installation;
  if (!Number.isSafeInteger(installation?.id) || installation.id <= 0 ||
      installation.app_id !== appId ||
      (installation.app_slug !== undefined && installation.app_slug !== slug)) return false;
  const { action } = body;
  if (!['created', 'added', 'removed', 'deleted', 'suspend', 'unsuspend'].includes(action)) return false;
  const updatedAt = timestamp(installation.updated_at);
  const createdAt = timestamp(installation.created_at);
  if (!Number.isFinite(updatedAt) || !Number.isFinite(createdAt)) return false;
  let changed = false;
  for (const [key, target] of Object.entries(targets)) {
    const previous = installationFor(targets, state, key);
    if ((!state.repos[key] && !previous) || target.ownerId !== installation.account?.id) continue;
    const same = previous?.id === installation.id;
    if (same && (previous.appId !== installation.app_id || previous.status === 'deleted')) continue;
    if (!same && previous && (createdAt < previous.createdAt ||
        (createdAt === previous.createdAt && installation.id < previous.id))) continue;
    if (!same && action !== 'deleted' && (body.repository_selection ?? installation.repository_selection) === 'all') continue;

    const binding = same ? previous : {
      id: installation.id, appId: installation.app_id, repoId: target.id, ownerId: target.ownerId,
      createdAt, suspensionAt: 0, selectionAt: 0, status: 'unknown',
    };
    if (!applyChange(binding, body, key, updatedAt)) continue;
    state.installations ??= {};
    state.installations[key] = binding;
    changed = true;
  }
  return changed;
}

export async function verifyInstallation(github, read, repo, binding) {
  const app = await lookupApp(github);
  if (app?.id !== binding.appId) throw new Notice('GitHub App 编号不符。');
  const { data } = await read('/repos/' + parseRepo(repo.name));
  if (data?.private !== false || (data.visibility && data.visibility !== 'public') || data.id !== binding.repoId || data.owner?.id !== binding.ownerId ||
      data.full_name !== repo.name) throw new Notice('GitHub App 仓库或所有者不符。');
  binding.status = 'active';
  if (binding.releases && repo.cursors.release) {
    const cursor = repo.cursors.release;
    cursor.retry = [...new Set([...(cursor.retry ?? []), ...binding.releases])];
  }
  delete binding.releases;
}
