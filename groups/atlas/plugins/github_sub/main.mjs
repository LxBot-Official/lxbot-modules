import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hint, Notice, parseEvents, parseRepo, publicReader, render, scan, subscribe } from './github.mjs';

const HELP = [
  '/订阅 添加 owner/repo [事件]，也可填 GitHub 仓库网址',
  '默认 release,commit，可选 pr、issue，用逗号分隔或填 all。重复添加可调整事件。',
  '/订阅 取消 owner/repo',
  '/订阅 列表',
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

function listing(state) {
  const lines = [`GitHub 订阅 · 每 ${state.intervalMinutes} 分钟检查`];
  if (!hasRepos(state)) lines.push('暂无订阅。发送 /订阅 帮助 查看用法。');
  else {
    lines.push('最近检查时间（北京时间）');
    for (const repo of Object.values(state.repos)) {
      lines.push(`${repo.name} · ${repo.events.join(', ')}\n${localTime(repo.lastCheckedAt)}${repo.error ? ` · ${repo.error}` : ''}`);
    }
  }
  return lines.join('\n');
}

function apply(ctx, config = {}) {
  const path = config.statePath || '/workspace/github-sub/state.json';
  const revision = ctx.pluginMeta?.revision;
  const read = publicReader(ctx);
  let queue = Promise.resolve();
  let scheduleReady = false;
  let stopped = false;
  ctx.on('dispose', () => { stopped = true; });

  // Commands, the upgrade check and wakes all mutate the same JSON file.
  function serial(work) {
    const result = queue.then(() => { if (!stopped) return work(load(path)); });
    queue = result.catch(() => {});
    return result;
  }

  async function schedule(state, reset = false) {
    if (stopped || !hasRepos(state)) return;
    const interval = state.intervalMinutes * 60000;
    const delay = reset || !state.nextPollAt ? interval : Math.max(5000, Math.min(interval, state.nextPollAt - Date.now()));
    const due = Date.now() + delay;
    try {
      await ctx.wake.in('poll', delay, { due });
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

  async function check(state, session, key, deadline) {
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
      repo.lastAttemptAt = Date.now();
      const changes = [];
      const issues = new Set();
      const results = await Promise.allSettled(repo.events.map(type =>
        scan(read, repo.name, type, repo.cursors[type], repo.etags[type], deadline)));
      if (stopped || session.signal.aborted) return;
      results.forEach((result, index) => {
        if (result.status === 'rejected') issues.add(hint(result.reason));
        else if (result.value) changes.push([repo.events[index], result.value]);
      });
      const message = render(repo.name, changes);
      let delivered = !message;
      if (message) {
        const receipt = await session.send(message);
        delivered = receipt.status === 'delivered' || receipt.status === 'unknown';
        if (delivered) sent++;
        else issues.add('动态发送失败，将在下次检查时重试。');
      }
      for (const [type, result] of changes) {
        if (result.updates.length && !delivered) continue;
        repo.cursors[type] = result.cursor;
        repo.etags[type] = result.etag;
      }
      if (issues.size) {
        repo.error = [...issues].join(' ');
        failures.push(`${repo.name} · ${repo.error}`);
      } else {
        delete repo.error;
        state.lastCheckedAt = repo.lastCheckedAt = new Date().toISOString();
      }
      save(path, state);
    }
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
            const reply = await subscribe(read, state, parseRepo(value), parseEvents(rest.join(' ') || undefined), deadline);
            session.signal.throwIfAborted();
            if (stopped) return;
            save(path, state);
            await schedule(state);
            return `${reply}\n每 ${state.intervalMinutes} 分钟检查一次。`;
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
          case '检查': case 'check':
            if (rest.length) return HELP;
            await restore(state);
            return check(state, session, value && parseRepo(value).toLowerCase(), deadline);
          case '': case '列表': case 'list': case 'ls':
            await restore(state);
            return listing(state);
          default: return HELP;
        }
      }).catch(hint);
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
