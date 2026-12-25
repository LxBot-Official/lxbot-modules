import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  API_URL,
  FETCH_TIMEOUT_MS,
  INITIAL_DELAY_MS,
  POLL_INTERVAL_MINUTES,
  POLL_INTERVAL_MS,
  diffBanners,
  fetchBanners,
  formatBeijingTime,
  formatCurrentBanners,
  formatDiffNotification,
} from './banner.mjs';

const DEFAULT_STATE_PATH = '/workspace/kunbot-banner/state.json';
const WAKE_KEY = 'poll';
const MIN_DELAY_MS = 5_000;

const HELP_TEXT = [
  '/kunbot 或 /kunbot banner — 立即查看当前通知横幅',
  '/kunbot on — 开启本群自动推送',
  '/kunbot off — 暂停本群自动推送',
  '/kunbot status — 查看推送开关、轮询间隔与上次检查时间',
  '别名：/ant公告、/kunbot公告',
].join('\n');

function defaultState() {
  return {
    version: 1,
    enabled: true,
    initialized: false,
    items: [],
    lastCheckedAt: null,
    lastErrorAt: null,
    consecutiveErrors: 0,
    nextPollAt: null,
    pollEpoch: null,
    scheduledRevision: null,
  };
}

function normalizeStoredItems(items) {
  if (!Array.isArray(items)) return [];
  const valid = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
    valid.push({
      id: item.id,
      text: typeof item.text === 'string' ? item.text : '',
      style: typeof item.style === 'string' && item.style ? item.style : 'INFO',
      emoji: typeof item.emoji === 'string' ? item.emoji : '',
    });
  }
  return valid;
}

function loadState(statePath, logger) {
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return defaultState();
    }
    return {
      version: 1,
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
      initialized: Boolean(raw.initialized),
      items: normalizeStoredItems(raw.items),
      lastCheckedAt: typeof raw.lastCheckedAt === 'string' ? raw.lastCheckedAt : null,
      lastErrorAt: typeof raw.lastErrorAt === 'string' ? raw.lastErrorAt : null,
      consecutiveErrors: Number.isInteger(raw.consecutiveErrors) && raw.consecutiveErrors >= 0
        ? raw.consecutiveErrors
        : 0,
      nextPollAt: Number.isFinite(raw.nextPollAt) ? raw.nextPollAt : null,
      pollEpoch: typeof raw.pollEpoch === 'string' ? raw.pollEpoch : null,
      scheduledRevision: typeof raw.scheduledRevision === 'string' ? raw.scheduledRevision : null,
    };
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      logger?.warn?.('failed to read kunbot_banner state, using defaults');
    }
    return defaultState();
  }
}

function saveState(statePath, state) {
  const temp = `${statePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, statePath);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

function formatStatus(state, intervalMinutes) {
  const lastCheck = state.lastCheckedAt
    ? `${formatBeijingTime(state.lastCheckedAt)}（北京时间）`
    : '尚未检查';
  const lines = [
    '【ant.kunbot.org 通知监听状态】',
    `自动推送：${state.enabled ? '已开启' : '已暂停'}`,
    `轮询间隔：${intervalMinutes} 分钟`,
    `上次检查：${lastCheck}`,
    `当前快照：${state.initialized ? `已记录 ${state.items.length} 条横幅` : '尚未初始化（首次轮询静默建基线）'}`,
  ];
  if (state.enabled && Number.isFinite(state.nextPollAt)) {
    lines.push(`下次检查：${formatBeijingTime(state.nextPollAt)}（北京时间）`);
  }
  if (state.consecutiveErrors > 0) {
    lines.push(`最近状态：连续 ${state.consecutiveErrors} 次后台拉取失败（已静默跳过）`);
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const statePath = config.statePath || DEFAULT_STATE_PATH;
  const apiUrl = config.apiUrl || API_URL;
  const pollIntervalMs = Number.isFinite(config.pollIntervalMs) && config.pollIntervalMs > 0
    ? config.pollIntervalMs
    : POLL_INTERVAL_MS;
  const initialDelayMs = Number.isFinite(config.initialDelayMs) && config.initialDelayMs >= 0
    ? config.initialDelayMs
    : INITIAL_DELAY_MS;
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : FETCH_TIMEOUT_MS;
  const now = typeof config.now === 'function' ? config.now : () => Date.now();
  const fetchImpl = typeof config.fetch === 'function' ? config.fetch : (...args) => globalThis.fetch(...args);
  const intervalMinutes = Math.max(1, Math.round(pollIntervalMs / 60_000));
  const revision = ctx.pluginMeta?.revision || 'local';
  const logger = typeof ctx.logger === 'function' ? ctx.logger('kunbot_banner') : console;

  let queue = Promise.resolve();
  let scheduleReady = false;
  let stopped = false;
  let activePollAbort = null;

  ctx.on('dispose', () => {
    stopped = true;
    activePollAbort?.abort();
  });

  function serial(work) {
    const result = queue.then(() => {
      if (stopped) return undefined;
      return work(loadState(statePath, logger));
    });
    queue = result.catch(() => {});
    return result;
  }

  function persistSafe(state) {
    try {
      saveState(statePath, state);
      return true;
    } catch {
      logger?.warn?.('failed to persist kunbot_banner state');
      return false;
    }
  }

  async function schedule(state, { reset = false, forceInterval = false } = {}) {
    if (stopped || !state.enabled) return false;
    const currentNow = now();
    let delay;
    if (forceInterval) {
      delay = pollIntervalMs;
    } else if (reset) {
      delay = state.initialized ? pollIntervalMs : initialDelayMs;
    } else if (Number.isFinite(state.nextPollAt) && state.nextPollAt > currentNow) {
      delay = Math.max(MIN_DELAY_MS, Math.min(pollIntervalMs, state.nextPollAt - currentNow));
    } else if (!state.initialized) {
      delay = initialDelayMs;
    } else if (Number.isFinite(state.nextPollAt) && state.nextPollAt <= currentNow) {
      delay = MIN_DELAY_MS;
    } else {
      delay = pollIntervalMs;
    }

    const due = currentNow + delay;
    const epoch = state.pollEpoch || randomUUID();
    try {
      await ctx.wake.in(WAKE_KEY, delay, { due, epoch });
    } catch {
      scheduleReady = false;
      return false;
    }
    if (stopped) return false;
    state.nextPollAt = due;
    state.pollEpoch = epoch;
    state.scheduledRevision = revision;
    persistSafe(state);
    scheduleReady = true;
    return true;
  }

  async function restore(state) {
    if (stopped || scheduleReady) return;
    if (!state.enabled) {
      scheduleReady = true;
      return;
    }
    if (
      state.scheduledRevision === revision &&
      Number.isFinite(state.nextPollAt) &&
      state.nextPollAt > now()
    ) {
      scheduleReady = true;
      return;
    }
    await schedule(state, { reset: false });
  }

  // Auto-arm on load when the workspace parent exists (avoids side effects in
  // read-only probe containers). If the host requires a live dispatch to
  // register a wake, the passive middleware retries once on normal traffic.
  const canBootstrap = config.autoStart !== false && (
    existsSync(dirname(statePath)) || existsSync(dirname(dirname(statePath)))
  );
  if (canBootstrap) {
    serial(restore).catch(() => {});
  }

  ctx.middleware((session, next) => {
    if (!scheduleReady && !stopped && config.autoStart !== false) {
      session.background(() => serial(restore).catch(() => {}));
    }
    return next();
  });

  ctx.command('kunbot [input:text]', 'ant.kunbot.org 通知横幅', {
    permission: 'all',
    aliases: ['ant公告', 'kunbot公告'],
  })
    .usage(HELP_TEXT)
    .action(async ({ session }, input = '') => {
      const tokens = input.trim() ? input.trim().split(/\s+/) : [];
      const action = (tokens[0] || '').toLowerCase();

      if (tokens.length > 1) {
        return HELP_TEXT;
      }

      if (action === '' || action === 'banner' || action === '查询') {
        try {
          const items = await fetchBanners({
            url: apiUrl,
            timeoutMs,
            signal: session?.signal,
            fetchImpl,
          });
          // Ensure auto-poll wake is armed passively if enabled.
          if (!scheduleReady && !stopped) {
            await serial(restore).catch(() => {});
          }
          return formatCurrentBanners(items);
        } catch {
          return '暂时无法获取 ant.kunbot.org 通知横幅，请稍后再试。';
        }
      }

      if (action === 'on' || action === '开启') {
        return serial(async state => {
          const alreadyOn = state.enabled;
          state.enabled = true;
          state.pollEpoch = randomUUID();
          const armed = await schedule(state, { reset: !alreadyOn || !scheduleReady });
          if (!armed) {
            persistSafe(state);
            return `已开启 ant.kunbot.org 通知自动推送（每 ${intervalMinutes} 分钟检查一次），定时任务将在后续消息触发时自动恢复。`;
          }
          return alreadyOn
            ? `ant.kunbot.org 通知自动推送已处于开启状态（每 ${intervalMinutes} 分钟检查一次）。`
            : `已开启 ant.kunbot.org 通知自动推送（每 ${intervalMinutes} 分钟检查一次）。`;
        });
      }

      if (action === 'off' || action === '关闭' || action === '暂停') {
        activePollAbort?.abort();
        return serial(async state => {
          const alreadyOff = !state.enabled;
          state.enabled = false;
          state.nextPollAt = null;
          state.pollEpoch = null;
          state.scheduledRevision = null;
          scheduleReady = true;
          persistSafe(state);
          await ctx.wake.cancel(WAKE_KEY).catch(() => {});
          return alreadyOff
            ? 'ant.kunbot.org 通知自动推送已处于暂停状态。'
            : '已暂停 ant.kunbot.org 通知自动推送。';
        });
      }

      if (action === 'status' || action === '状态') {
        return serial(async state => {
          if (state.enabled && !scheduleReady) {
            await restore(state);
          }
          return formatStatus(state, intervalMinutes);
        });
      }

      return HELP_TEXT;
    });

  ctx.on('wake', (event, session) => {
    if (event.key !== WAKE_KEY) return;
    return serial(async state => {
      if (stopped || !state.enabled) {
        scheduleReady = true;
        return;
      }
      if (event.payload?.epoch && state.pollEpoch && event.payload.epoch !== state.pollEpoch) {
        return;
      }
      if (event.payload?.due && state.nextPollAt && event.payload.due !== state.nextPollAt) {
        return;
      }

      scheduleReady = false;
      // Reserve the next 3-minute tick before network I/O so timeouts/aborts never drop the loop.
      await schedule(state, { forceInterval: true }).catch(() => {});

      const pollAbort = new AbortController();
      activePollAbort = pollAbort;
      const signals = [pollAbort.signal];
      if (session?.signal) signals.push(session.signal);
      const pollSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

      try {
        const nextItems = await fetchBanners({
          url: apiUrl,
          timeoutMs,
          signal: pollSignal,
          fetchImpl,
        });
        if (stopped || pollSignal.aborted) return;

        const checkedAt = new Date(now()).toISOString();
        state.lastCheckedAt = checkedAt;
        state.lastErrorAt = null;
        state.consecutiveErrors = 0;

        if (!state.initialized) {
          // Initial baseline: silently record snapshot without pushing pre-existing banners.
          state.initialized = true;
          state.items = nextItems;
          persistSafe(state);
          return;
        }

        const diff = diffBanners(state.items, nextItems);
        if (!diff.hasChanges) {
          state.items = nextItems;
          persistSafe(state);
          return;
        }

        const message = formatDiffNotification(diff, nextItems);
        if (!message) {
          state.items = nextItems;
          persistSafe(state);
          return;
        }

        const receipt = await session.send(message);
        const delivered = !receipt || receipt.status === 'delivered' || receipt.status === 'unknown';
        if (delivered) {
          state.items = nextItems;
        }
        persistSafe(state);
      } catch (err) {
        if (stopped || pollSignal.aborted) return;
        // Silent skip on network hiccups, timeouts, non-2xx, or malformed JSON.
        state.lastErrorAt = new Date(now()).toISOString();
        state.consecutiveErrors = (state.consecutiveErrors || 0) + 1;
        persistSafe(state);
        logger?.warn?.(`banner poll failed (${err?.message || 'unknown error'}), skipped silently`);
      } finally {
        if (activePollAbort === pollAbort) {
          activePollAbort = null;
        }
        if (!stopped && !pollSignal.aborted && state.enabled) {
          await schedule(state, { forceInterval: true }).catch(() => {});
        }
      }
    });
  });
}

export default { name: 'kunbot_banner', apply };
