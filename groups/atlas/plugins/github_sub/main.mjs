import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { h } from '@lxbot/plugin-sdk';
import { appTargets, installationFor, installationLinks, updateInstallation, verifyInstallation } from './app.mjs';
import { hint, Notice, parseEvents, parseRepo, publicReader, render, scan, subscribe, webhookEvent } from './github.mjs';

const HELP = [
  '/订阅 添加 owner/repo [事件]，也可填 GitHub 仓库网址',
  '默认 release,commit，可选 pr、issue，用逗号分隔或填 all。重复添加可调整事件。',
  '/订阅 取消 owner/repo',
  '/订阅 列表',
  '/订阅 授权 [owner/repo] · 核对 GitHub App 访问范围',
  '/订阅 检查 [owner/repo]',
  '/订阅 间隔 5–120（分钟）',
  '/订阅 帮助 · 也可用 /gh 或 /ghsub',
].join('\n');

function load(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (state.repos && Number.isInteger(state.intervalMinutes) && state.intervalMinutes >= 5 && state.intervalMinutes <= 120) return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { intervalMinutes: 10, repos: {}, lastCheckedAt: null };
  }
  throw new Notice('订阅记录读取失败，已保留原文件。');
}

function save(path, state) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } catch {
    rmSync(temp, { force: true });
    throw new Notice('订阅记录保存失败，请稍后再试。');
  }
}

const localTime = stamp => stamp ? new Date(Date.parse(stamp) + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ') : '尚未检查';
const hasRepos = state => Object.keys(state.repos).length > 0;

function withInstallLink(text, plans) {
  if (!plans.length) return text;
  if (plans.length > 5) return text + '\n按仓库授权请使用 /gh install owner/repo';
  if (plans.length > 1) {
    const names = plans.map((plan, i) => `${i + 1}. ${plan.repositories.join('、')}`);
    return [
      [text, ...names, '按组核对，仅申请读取代码和元数据。'].join('\n'),
      ...plans.map((plan, i) => h.link(`核对第 ${i + 1} 组`, plan.url, { newRow: true })),
    ];
  }
  const [plan] = plans;
  return [
    text + '\n已预选 ' + plan.repositories.join('、') + '，仅申请读取代码和元数据。',
    h.link('核对仓库授权', plan.url),
  ];
}

function listing(state, targets, requested) {
  const lines = [`GitHub 订阅 · 每 ${state.intervalMinutes} 分钟检查`];
  if (!hasRepos(state)) lines.push('暂无订阅。发送 /订阅 帮助 查看用法。');
  else {
    lines.push('最近检查时间（北京时间）');
    for (const [key, repo] of Object.entries(state.repos)) {
      if (requested && key !== requested) continue;
      const status = [localTime(repo.lastCheckedAt)];
      if (Object.hasOwn(targets, key)) {
        const binding = installationFor(targets, state, key);
        if (binding?.status === 'pending') status.push('GitHub App 待核验');
        else if (binding?.status === 'active') status.push(binding.suspended ? 'GitHub App 已暂停' : 'GitHub App 已安装');
        else status.push('仅定时检查');
      }
      if (repo.errors) status.push(...new Set(Object.values(repo.errors)));
      else if (repo.error) status.push(repo.error);
      if (repo.pending) status.push('上次通知送达情况未知');
      lines.push(`${repo.name} · ${repo.events.join(', ')}\n${status.join(' · ')}`);
    }
  }
  return withInstallLink(lines.join('\n'), installationLinks(targets, state, requested));
}

function apply(ctx, config = {}) {
  const path = config.statePath || '/workspace/github-sub/state.json';
  const targets = config.appTargets ?? appTargets;
  const revision = ctx.pluginMeta?.revision;
  const read = publicReader(ctx);
  let queue = Promise.resolve();
  let scheduleReady = false;
  let stopped = false;
  ctx.on('dispose', () => { stopped = true; });

  // Commands, upgrade checks, wakes and webhooks share the same cursors.
  function serial(work) {
    const result = queue.then(() => { if (!stopped) return work(load(path)); });
    queue = result.catch(() => {});
    return result;
  }

  async function schedule(state, reset = false) {
    if (stopped || !hasRepos(state)) return;
    const interval = state.intervalMinutes * 60000;
    const now = Date.now();
    const due = reset || !state.nextPollAt ? now + interval :
      Math.max(now + 5000, Math.min(now + interval, state.nextPollAt));
    try {
      await ctx.wake.schedule('poll', new Date(due), { due });
    } catch {
      scheduleReady = false;
      throw new Notice('定时检查暂未启动，请稍后发送 /订阅 检查 重试。');
    }
    if (stopped) return;
    state.nextPollAt = due;
    state.scheduledRevision = revision;
    state.scheduledAt = new Date().toISOString();
    save(path, state);
    scheduleReady = true;
  }

  // A persistent wake survives a host restart. On upgrades the previous
  // revision's wake is cancelled. Some hosts require a live dispatch to
  // restore it, so retry passively on the first message if loading failed.
  async function restore(state) {
    if (scheduleReady) return;
    if (!hasRepos(state)) { scheduleReady = true; return; }
    if (state.scheduledRevision === revision && state.nextPollAt > Date.now()) scheduleReady = true;
    else await schedule(state);
  }
  if (existsSync(path)) serial(restore).catch(() => {});
  ctx.middleware((session, next) => {
    if (!scheduleReady && existsSync(path)) session.background(() => serial(restore));
    return next();
  });

  async function check(state, session, key, deadline, webhook) {
    const failures = [];
    let sent = 0;
    // Check neglected repositories first if one poll runs out of time.
    const selected = key ? [state.repos[key]] : Object.values(state.repos)
      .sort((a, b) => (a.lastAttemptAt || 0) - (b.lastAttemptAt || 0));
    if (!selected.length || !selected[0]) return '暂无此订阅。';
    for (const repo of selected) {
      if (stopped || session.signal.aborted) return;
      if (Date.now() > deadline) {
        failures.push('检查超时，其余仓库将在下次优先检查。');
        break;
      }
      if (!webhook) {
        repo.lastAttemptAt = Date.now();
        const binding = installationFor(targets, state, repo.name.toLowerCase());
        if (binding?.status === 'pending') {
          try {
            await verifyInstallation(ctx.github, read, repo, binding);
          } catch (error) {
            failures.push(repo.name + ' · GitHub App 待核验。' + hint(error));
          }
        }
      }
      const events = webhook ? [webhook.type] : repo.events;
      const changes = [];
      const errors = repo.errors ?? {};
      const results = await Promise.allSettled(events.map(type =>
        scan(read, repo.name, type, repo.cursors[type], repo.etags[type], deadline, webhook?.releaseId)));
      if (stopped || session.signal.aborted) return;
      results.forEach((result, index) => {
        const type = events[index];
        delete errors[type];
        if (result.status === 'rejected') errors[type] = hint(result.reason);
        else if (result.value) {
          if (result.value.error) errors[type] = result.value.error;
          changes.push([type, result.value]);
        }
      });
      const message = render(repo.name, changes);
      const previous = [];
      delete repo.error;
      repo.errors = errors;
      for (const [type, result] of changes) {
        if (result.updates.length) previous.push([type, repo.cursors[type], repo.etags[type]]);
        repo.cursors[type] = result.cursor;
        repo.etags[type] = result.etag;
      }
      if (message) {
        // The delivery may outlive this process. Reserve the cursor before
        // sending, then roll back only an explicitly unsuccessful delivery.
        const wasPending = repo.pending;
        repo.pending = true;
        save(path, state);
        const receipt = await session.send(message);
        if (receipt.status === 'delivered') {
          delete repo.pending;
          sent++;
        } else if (receipt.status === 'unknown') {
          failures.push(repo.name + ' · 本次通知送达情况未知。');
        } else {
          if (!wasPending) delete repo.pending;
          for (const [type, cursor, etag] of previous) {
            repo.cursors[type] = cursor;
            repo.etags[type] = etag;
            errors[type] = '动态发送失败，将在下次检查时重试。';
          }
        }
      }
      if (webhook?.releaseId && errors.release) {
        const retry = repo.cursors.release.retry ??= [];
        if (!retry.includes(webhook.releaseId)) retry.push(webhook.releaseId);
      }
      const issues = events.filter(type => errors[type]).map(type => errors[type]);
      if (issues.length) failures.push(`${repo.name} · ${[...new Set(issues)].join(' ')}`);
      if (!Object.keys(errors).length) {
        delete repo.errors;
        if (!webhook || repo.events.length === 1)
          state.lastCheckedAt = repo.lastCheckedAt = new Date().toISOString();
      }
      save(path, state);
    }
    if (webhook && failures.length) throw new Notice(failures.join('\n'));
    return failures.length ? failures.join('\n') : sent ? undefined : '暂无新动态';
  }

  ctx.command('订阅 [input:text]', '订阅 GitHub 公开仓库更新', { permission: 'all', aliases: ['ghsub', 'gh'] })
    .usage(HELP).action(({ session }, input = '') => {
      const [action, value, ...rest] = input.trim().split(/\s+/);
      const deadline = Date.now() + 50000;
      return serial(async state => {
        switch (action.toLowerCase()) {
          case '帮助': case 'help': return HELP;
          case '添加': case 'add': {
            const { key, reply } = await subscribe(read, state, parseRepo(value), parseEvents(rest.join(' ') || undefined), deadline);
            session.signal.throwIfAborted();
            if (stopped) return;
            save(path, state);
            await schedule(state);
            return withInstallLink(`${reply}\n每 ${state.intervalMinutes} 分钟检查一次。`,
              installationLinks(targets, state, key));
          }
          case '取消': case '删除': case 'rm': case 'remove': {
            if (rest.length) return HELP;
            const key = parseRepo(value).toLowerCase();
            const repo = state.repos[key];
            if (!repo) return '暂无此订阅。';
            delete state.repos[key];
            if (!hasRepos(state)) {
              delete state.nextPollAt;
              delete state.scheduledRevision;
              delete state.scheduledAt;
              scheduleReady = true;
              save(path, state);
              await ctx.wake.cancel('poll');
            } else {
              save(path, state);
              await restore(state);
            }
            return `已取消订阅 ${repo.name}`;
          }
          case '间隔': case 'interval': {
            if (rest.length || !/^\d+$/.test(value) || Number(value) < 5 || Number(value) > 120) return '请输入 5–120 之间的整数分钟数。';
            state.intervalMinutes = Number(value);
            save(path, state);
            await schedule(state, true);
            return `检查间隔已设为 ${state.intervalMinutes} 分钟。`;
          }
          case '授权': case 'install': {
            if (rest.length) return HELP;
            await restore(state);
            const key = value && parseRepo(value).toLowerCase();
            if (key && !state.repos[key]) return '暂无此订阅。';
            const plans = installationLinks(targets, state, key);
            if (!plans.length) return listing(state, targets, key);
            return withInstallLink('GitHub App · LxBot Agent', plans);
          }
          case '检查': case 'check':
            if (rest.length) return HELP;
            // Re-enabling a revision can leave a future timestamp but no host wake.
            await schedule(state);
            return check(state, session, value && parseRepo(value).toLowerCase(), deadline);
          case '': case '列表': case 'list': case 'ls':
            await restore(state);
            return listing(state, targets);
          default: return HELP;
        }
      }).catch(hint);
    });

  ctx.on('http', ({ endpoint, body }, session) => {
    if (endpoint !== 'github') return;
    const event = webhookEvent(body);
    return serial(async state => {
      if (!event) {
        if (!updateInstallation(targets, state, body)) return;
        // A duplicate signed body is acknowledged by the host without dispatch.
        // Save pending installations before calling GitHub so a poll can finish verification.
        save(path, state);
        for (const key of Object.keys(targets)) {
          const repo = state.repos[key];
          const binding = installationFor(targets, state, key);
          if (!repo || binding?.status !== 'pending' || binding.id !== body.installation.id) continue;
          await verifyInstallation(ctx.github, read, repo, binding);
          save(path, state);
        }
        return;
      }
      const key = body.repository.full_name.toLowerCase();
      const repo = state.repos[key];
      const binding = installationFor(targets, state, key);
      if (!repo || !binding || binding.suspended || binding.id !== body.installation?.id ||
          (body.installation.app_id !== undefined && body.installation.app_id !== binding.appId) ||
          (body.repository.owner?.id !== undefined && body.repository.owner.id !== binding.ownerId) ||
          binding.repoId !== body.repository.id || !repo.events.includes(event.type)) return;
      if (binding.status === 'pending' && event.releaseId) {
        const releases = binding.releases ??= [];
        if (!releases.includes(event.releaseId)) releases.push(event.releaseId);
        save(path, state);
      } else if (binding.status === 'active') {
        await check(state, session, key, Date.now() + 50000, event);
      }
    });
  });

  ctx.on('wake', (event, session) => {
    if (event.key !== 'poll') return;
    const deadline = Date.now() + 50000;
    return serial(async state => {
      if (!hasRepos(state) || (event.payload?.due && event.payload.due !== state.nextPollAt)) return;
      scheduleReady = false;
      // Reserve the next tick before network I/O, then reset it on completion.
      await schedule(state, true).catch(() => {});
      try {
        await check(state, session, null, deadline);
      } finally {
        if (!session.signal.aborted) await schedule(state, true);
      }
    });
  });
}

export default { name: 'github_sub', inject: { github: { required: false } }, apply };
