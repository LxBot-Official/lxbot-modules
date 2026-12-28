import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { h } from '@lxbot/plugin-sdk';
import { appTargets, installationFor, installationLinks, updateInstallation, verifyInstallation } from './app.mjs';
import {
  hint, nextReleaseRetry, Notice, parseEvents, parseRepo, publicReader, render, scan,
  subscribe, supportsWebhook, trackRecheck, webhookEvent,
} from './github.mjs';

const HELP = [
  '/订阅 添加 owner/repo [事件]，也可填 GitHub 仓库网址',
  '默认 release,commit，可选 pr、issue，用逗号分隔或填 all。重复添加可调整事件。',
  '/订阅 取消 owner/repo',
  '/订阅 列表',
  '/订阅 授权 [owner/repo] · 核对 GitHub App 访问范围',
  '/订阅 检查 [owner/repo]',
  '/订阅 间隔 5–120（分钟，仅用于定时检查）',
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

function usesWebhook(binding, type) {
  return binding?.status === 'active' && !binding.suspended && supportsWebhook(type);
}

function scheduledEvents(repo, binding) {
  return repo.events.filter(type => {
    if (!usesWebhook(binding, type)) return true;
    const cursor = repo.cursors[type];
    return type === 'commit' ? Boolean(cursor.pendingPush) : nextReleaseRetry(cursor) !== undefined;
  });
}

function deliveryMode(repo, binding, minutes) {
  const timed = repo.events.filter(type => !usesWebhook(binding, type));
  if (!timed.length) return 'Webhook 实时推送';
  const interval = `每 ${minutes} 分钟检查`;
  if (timed.length === repo.events.length) return interval;
  return `Webhook 实时推送 · ${timed.join(', ')} ${interval}`;
}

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
  const lines = ['GitHub 订阅'];
  for (const [key, repo] of Object.entries(state.repos)) {
    if (requested && key !== requested) continue;
    const binding = installationFor(targets, state, key);
    const status = [];
    if (binding?.status === 'pending') status.push('GitHub App 待核验');
    if (binding?.status === 'active' && binding.suspended) status.push('GitHub App 已暂停');
    status.push(deliveryMode(repo, binding, state.intervalMinutes));
    if (repo.events.some(type => !usesWebhook(binding, type)))
      status.push('最近检查 ' + localTime(repo.lastCheckedAt) + '（北京时间）');
    if (repo.errors) status.push(...new Set(Object.values(repo.errors)));
    else if (repo.error) status.push(repo.error);
    if (repo.pending) status.push('上次通知送达情况未知');
    lines.push(`${repo.name} · ${repo.events.join(', ')}\n${status.join(' · ')}`);
  }
  if (lines.length === 1) lines.push('暂无订阅。发送 /订阅 帮助 查看用法。');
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

  function needsWake(state) {
    return Object.entries(state.repos).some(([key, repo]) =>
      scheduledEvents(repo, installationFor(targets, state, key)).length > 0);
  }

  async function schedule(state, mode = 'restore') {
    if (stopped) return;
    scheduleReady = false;
    const current = state.scheduledRevision === revision;
    if (!needsWake(state)) {
      if (state.nextPollAt) {
        if (current) await ctx.wake.cancel('poll');
        delete state.nextPollAt;
        delete state.scheduledRevision;
        delete state.scheduledAt;
        save(path, state);
      }
      scheduleReady = true;
      return;
    }
    const now = Date.now();
    if (mode === 'restore' && current && state.nextPollAt > now) {
      scheduleReady = true;
      return;
    }
    const interval = state.intervalMinutes * 60000;
    const due = mode === 'reset' || !state.nextPollAt ? now + interval :
      Math.max(now + 5000, Math.min(now + interval, state.nextPollAt));
    try {
      await ctx.wake.schedule('poll', new Date(due), { due });
    } catch {
      throw new Notice('定时检查暂未启动，请稍后发送 /订阅 检查 重试。');
    }
    if (stopped) return;
    state.nextPollAt = due;
    state.scheduledRevision = revision;
    state.scheduledAt = new Date().toISOString();
    save(path, state);
    scheduleReady = true;
  }

  // Only a chat dispatch or a wake can change durable timers. Reconcile
  // after an upgrade or an HTTP event on the next ordinary message.
  if (existsSync(path)) serial(schedule).catch(() => {});
  ctx.middleware((session, next) => {
    if (!scheduleReady && existsSync(path)) session.background(() => serial(schedule));
    return next();
  });

  async function check(state, session, key, deadline, { scheduled, webhook } = {}) {
    const failures = [];
    let sent = 0;
    // Check neglected repositories first if one poll runs out of time.
    const selected = key ? [state.repos[key]] : Object.values(state.repos)
      .sort((a, b) => (a.lastAttemptAt || 0) - (b.lastAttemptAt || 0));
    if (!selected.length || !selected[0]) return '暂无此订阅。';
    for (const repo of selected) {
      if (stopped || session.signal.aborted) return;
      const binding = installationFor(targets, state, repo.name.toLowerCase());
      const events = scheduled ? scheduledEvents(repo, binding) : webhook ? [webhook.type] : repo.events;
      if (!events.length) continue;
      if (Date.now() > deadline) {
        failures.push('检查超时，其余仓库将在下次优先检查。');
        break;
      }
      if (!webhook) {
        repo.lastAttemptAt = Date.now();
        if (binding?.status === 'pending') {
          try {
            await verifyInstallation(ctx.github, read, repo, binding);
          } catch (error) {
            failures.push(repo.name + ' · GitHub App 待核验。' + hint(error));
          }
        }
      }
      const before = { ...repo.cursors };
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
      for (const type of events) {
        trackRecheck(type, before[type], repo.cursors[type], webhook, errors[type]);
      }
      if (webhook && Boolean(state.nextPollAt) !== needsWake(state)) scheduleReady = false;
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
            const mode = deliveryMode(state.repos[key], installationFor(targets, state, key), state.intervalMinutes);
            return withInstallLink(`${reply}\n${mode}。`,
              installationLinks(targets, state, key));
          }
          case '取消': case '删除': case 'rm': case 'remove': {
            if (rest.length) return HELP;
            const key = parseRepo(value).toLowerCase();
            const repo = state.repos[key];
            if (!repo) return '暂无此订阅。';
            delete state.repos[key];
            save(path, state);
            await schedule(state);
            return `已取消订阅 ${repo.name}`;
          }
          case '间隔': case 'interval': {
            if (rest.length || !/^\d+$/.test(value) || Number(value) < 5 || Number(value) > 120) return '请输入 5–120 之间的整数分钟数。';
            state.intervalMinutes = Number(value);
            save(path, state);
            await schedule(state, 'reset');
            return `定时检查间隔已设为 ${state.intervalMinutes} 分钟。`;
          }
          case '授权': case 'install': {
            if (rest.length) return HELP;
            await schedule(state);
            const key = value && parseRepo(value).toLowerCase();
            if (key && !state.repos[key]) return '暂无此订阅。';
            const plans = installationLinks(targets, state, key);
            if (!plans.length) return listing(state, targets, key);
            return withInstallLink('GitHub App · LxBot Agent', plans);
          }
          case '检查': case 'check': {
            if (rest.length) return HELP;
            // Re-enabling a revision can leave a future timestamp but no host wake.
            const result = await check(state, session, value && parseRepo(value).toLowerCase(), deadline);
            await schedule(state, 'refresh');
            return result;
          }
          case '': case '列表': case 'list': case 'ls':
            await schedule(state);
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
        // Persist pending verification before the network call, even if GitHub is down.
        scheduleReady = false;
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
        await check(state, session, key, Date.now() + 50000, { webhook: event });
      }
    });
  });

  ctx.on('wake', (event, session) => {
    if (event.key !== 'poll') return;
    const deadline = Date.now() + 50000;
    return serial(async state => {
      if (event.payload?.due && event.payload.due !== state.nextPollAt) return;
      // Old wakes can outlive the switch to webhooks. Never read a covered
      // feed or rearm the timer unless there is work for it.
      if (!needsWake(state)) return schedule(state);
      // A failed reservation must not discard the work already due.
      try {
        await schedule(state, 'reset');
      } catch (error) {
        if (!(error instanceof Notice)) throw error;
      }
      try {
        await check(state, session, null, deadline, { scheduled: true });
      } finally {
        if (!session.signal.aborted) await schedule(state, scheduleReady ? 'restore' : 'reset');
      }
    });
  });
}

export default { name: 'github_sub', inject: { github: { required: false } }, apply };
