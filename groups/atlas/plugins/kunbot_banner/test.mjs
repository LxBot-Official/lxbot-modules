import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPluginContext, createTestContext } from '@lxbot/plugin-sdk';
import plugin from './main.mjs';
import {
  POLL_INTERVAL_MS,
  diffBanners,
  formatCurrentBanners,
  formatDiffNotification,
  normalizeItems,
  sanitizeText,
} from './banner.mjs';

const SAMPLE_BANNER = {
  id: '51ed6681860a',
  text: 'At the current pace, the total amount of 25,000 USD could have been depleted in minutes. \nWe have paused proprietary access to the top 1 and top 2 users to potentially extend our support period.',
  style: 'INFO',
  emoji: 'ℹ️',
};

const cmdText = async (h, text) => (await h.command(text)).messages.map(m => m.text).join('\n');

function createMockFetcher(initial = { items: [SAMPLE_BANNER] }) {
  const controller = {
    response: initial,
    status: 200,
    throwError: null,
    rawBody: null,
    calls: [],
    async fetch(url, init) {
      controller.calls.push({ url, init });
      if (controller.throwError) {
        throw controller.throwError;
      }
      if (controller.rawBody !== null) {
        return new Response(controller.rawBody, {
          status: controller.status,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      if (controller.status >= 400) {
        return new Response('upstream error', { status: controller.status });
      }
      return Response.json(controller.response, { status: controller.status });
    },
  };
  return controller;
}

async function setup(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kunbot-banner-'));
  const statePath = join(dir, 'state.json');
  const mock = createMockFetcher(opts.initial ?? { items: [SAMPLE_BANNER] });
  let clock = opts.startTime ?? Date.parse('2026-12-25T10:00:00.000Z');
  const h = await createTestContext();
  t.after(async () => {
    await h.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  await h.load(plugin, {
    statePath,
    fetch: mock.fetch,
    now: () => clock,
    initialDelayMs: opts.initialDelayMs ?? 10_000,
    pollIntervalMs: opts.pollIntervalMs ?? POLL_INTERVAL_MS,
    autoStart: opts.autoStart ?? true,
  });
  // Flush microtasks for boot restore
  await new Promise(r => setImmediate(r));
  return {
    dir,
    statePath,
    mock,
    h,
    advance(ms) { clock += ms; },
    readState: () => JSON.parse(readFileSync(statePath, 'utf8')),
    cmd: text => cmdText(h, text),
    wake: (payload = {}) => h.wake('poll', payload, { plugin: 'kunbot_banner' }),
  };
}

test('command metadata, manual query (/kunbot, /kunbot banner, aliases) and empty banner', async t => {
  const { h, mock, cmd } = await setup(t);
  assert.deepEqual(h.getCommands(), [
    {
      name: 'kunbot',
      aliases: ['ant公告', 'kunbot公告'],
      description: 'ant.kunbot.org 通知横幅',
      permission: 'all',
    },
  ]);

  const reply1 = await cmd('/kunbot');
  assert.match(reply1, /【ant\.kunbot\.org 当前通知】（1 条）/);
  assert.match(reply1, /ℹ️ \[INFO\]/);
  assert.match(reply1, /25,000 USD/);
  assert.match(reply1, /https:\/\/ant\.kunbot\.org/);
  assert.ok(!reply1.includes('$'));
  assert.equal(mock.calls.at(-1).url, 'https://ant.kunbot.org/api/banner');
  assert.match(mock.calls.at(-1).init.headers['User-Agent'], /lxbot-kunbot-banner/);

  const reply2 = await cmd('/kunbot banner');
  assert.equal(reply2, reply1);

  const replyAlias1 = await cmd('/ant公告');
  assert.equal(replyAlias1, reply1);

  const replyAlias2 = await cmd('/kunbot公告 banner');
  assert.equal(replyAlias2, reply1);

  mock.response = { items: [] };
  const emptyReply = await cmd('/kunbot');
  assert.match(emptyReply, /当前无通知横幅/);
  assert.match(emptyReply, /https:\/\/ant\.kunbot\.org/);

  mock.status = 503;
  const errReply = await cmd('/kunbot');
  assert.match(errReply, /暂时无法获取/);
  assert.doesNotMatch(errReply, /upstream error/);
});

test('dollar sign sanitization prevents bare $ LaTeX rendering in QQ', () => {
  assert.equal(sanitizeText('Budget US$25,000 and $100 / $200, HK$ 50, NT$10'), 'Budget USD 25,000 and ＄100 / ＄200, HKD 50, TWD 10');
  const item = { id: 'p1', text: 'Limit is $25,000 (US$25,000)', style: 'WARNING', emoji: '⚠️' };
  const current = formatCurrentBanners([item]);
  assert.ok(!current.includes('$'), current);
  assert.match(current, /＄25,000/);
  assert.match(current, /USD 25,000/);

  const diff = diffBanners([], [item]);
  const pushed = formatDiffNotification(diff, [item]);
  assert.ok(!pushed.includes('$'), pushed);
  assert.match(pushed, /＄25,000/);
});

test('first wake silently records baseline; identical snapshot does not push; add/update/remove push cleanly', async t => {
  const { dir, h, mock, advance, readState, wake } = await setup(t);

  // Boot armed initial baseline wake
  assert.equal(h.wakes.length, 1);
  assert.equal(h.wakes[0].key, 'poll');
  assert.equal(readState().initialized, false);

  // 1) Initial wake silently captures baseline -> NO message sent
  advance(10_000);
  const firstRes = await wake(h.wakes[0].payload);
  assert.deepEqual(firstRes.messages, []);
  const st1 = readState();
  assert.equal(st1.initialized, true);
  assert.equal(st1.items.length, 1);
  assert.equal(st1.items[0].id, SAMPLE_BANNER.id);
  assert.equal(st1.lastCheckedAt, '2026-12-25T10:00:10.000Z');
  assert.deepEqual(readdirSync(dir), ['state.json']);

  // Next scheduled poll is 3 minutes later
  assert.equal(st1.nextPollAt - Date.parse('2026-12-25T10:00:10.000Z'), POLL_INTERVAL_MS);

  // 2) Duplicate snapshot on next poll -> NO message sent
  advance(POLL_INTERVAL_MS);
  const dupRes = await wake(h.wakes.at(-1).payload);
  assert.deepEqual(dupRes.messages, []);

  // 3) New banner added (with $) -> pushes [新增] notification without bare $
  mock.response = {
    items: [
      SAMPLE_BANNER,
      { id: 'new-2', text: 'Maintenance starts at 20:00, cap $500.', style: 'WARNING', emoji: '⚠️' },
    ],
  };
  advance(POLL_INTERVAL_MS);
  const addRes = await wake(h.wakes.at(-1).payload);
  assert.equal(addRes.messages.length, 1);
  assert.match(addRes.messages[0].text, /【ant\.kunbot\.org 通知更新】/);
  assert.match(addRes.messages[0].text, /\[新增\] ⚠️ \[WARNING\]/);
  assert.match(addRes.messages[0].text, /cap ＄500/);
  assert.ok(!addRes.messages[0].text.includes('$'));
  assert.doesNotMatch(addRes.messages[0].text, /25,000 USD/);

  // Same snapshot again -> NO duplicate push
  advance(POLL_INTERVAL_MS);
  assert.deepEqual((await wake(h.wakes.at(-1).payload)).messages, []);

  // 4) Existing banner content & style modified -> pushes [变更]
  mock.response = {
    items: [
      SAMPLE_BANNER,
      { id: 'new-2', text: 'Maintenance extended to 22:00.', style: 'URGENT', emoji: '🚨' },
    ],
  };
  advance(POLL_INTERVAL_MS);
  const editRes = await wake(h.wakes.at(-1).payload);
  assert.equal(editRes.messages.length, 1);
  assert.match(editRes.messages[0].text, /【ant\.kunbot\.org 通知更新】/);
  assert.match(editRes.messages[0].text, /\[变更\] 🚨 \[URGENT\]/);
  assert.match(editRes.messages[0].text, /Maintenance extended to 22:00/);

  // 5) One banner removed (partial removal) -> pushes [通知已撤下] with remaining count
  mock.response = { items: [SAMPLE_BANNER] };
  advance(POLL_INTERVAL_MS);
  const partialRm = await wake(h.wakes.at(-1).payload);
  assert.equal(partialRm.messages.length, 1);
  assert.match(partialRm.messages[0].text, /【ant\.kunbot\.org 通知已撤下】/);
  assert.match(partialRm.messages[0].text, /Maintenance extended to 22:00/);
  assert.match(partialRm.messages[0].text, /当前仍有 1 条横幅生效/);

  // 6) Last banner removed -> pushes [通知已撤下] with empty site notice
  mock.response = { items: [] };
  advance(POLL_INTERVAL_MS);
  const clearRm = await wake(h.wakes.at(-1).payload);
  assert.equal(clearRm.messages.length, 1);
  assert.match(clearRm.messages[0].text, /【ant\.kunbot\.org 通知已撤下】/);
  assert.match(clearRm.messages[0].text, /当前站点已无公告横幅/);

  // Empty again -> NO duplicate push
  advance(POLL_INTERVAL_MS);
  assert.deepEqual((await wake(h.wakes.at(-1).payload)).messages, []);
});

test('on / off / status / help commands manage polling switch and wake lifecycle', async t => {
  const { h, mock, advance, readState, cmd, wake } = await setup(t);

  // Initial status before first poll
  const stBefore = await cmd('/kunbot status');
  assert.match(stBefore, /自动推送：已开启/);
  assert.match(stBefore, /轮询间隔：3 分钟/);
  assert.match(stBefore, /上次检查：尚未检查/);

  // Run initial baseline poll
  advance(10_000);
  await wake(h.wakes.at(-1).payload);
  const stAfter = await cmd('/kunbot status');
  assert.match(stAfter, /上次检查：2026-12-25 18:00:10（北京时间）/);
  assert.match(stAfter, /已记录 1 条横幅/);

  // Turn off
  const offReply = await cmd('/kunbot off');
  assert.match(offReply, /已暂停/);
  assert.equal(readState().enabled, false);
  assert.deepEqual(h.wakes.at(-1), { type: 'cancel', key: 'poll' });

  // Turning off again is idempotent
  assert.match(await cmd('/kunbot off'), /已处于暂停状态/);

  // Status reflects paused state
  const stOff = await cmd('/kunbot status');
  assert.match(stOff, /自动推送：已暂停/);

  // Banner changes while paused + stale wake arrives -> does NOT fetch or push
  mock.response = { items: [{ id: 'x', text: 'Should not push while off', style: 'INFO', emoji: 'ℹ️' }] };
  const callsBefore = mock.calls.length;
  const offWakeRes = await wake();
  assert.deepEqual(offWakeRes.messages, []);
  assert.equal(mock.calls.length, callsBefore);

  // Turn back on -> re-arms wake, subsequent poll pushes the missed change
  const onReply = await cmd('/kunbot on');
  assert.match(onReply, /已开启/);
  assert.equal(readState().enabled, true);
  assert.equal(h.wakes.at(-1).type, 'schedule');
  assert.match(await cmd('/kunbot on'), /已处于开启状态/);

  advance(POLL_INTERVAL_MS);
  const resumeRes = await wake(h.wakes.at(-1).payload);
  assert.equal(resumeRes.messages.length, 1);
  assert.match(resumeRes.messages[0].text, /Should not push while off/);

  // Help / invalid subcommand
  assert.match(await cmd('/kunbot help'), /\/kunbot status/);
  assert.match(await cmd('/kunbot unknown'), /\/kunbot on/);
  assert.match(await cmd('/kunbot on extra'), /\/kunbot off/);
});

test('network failure, non-2xx and malformed JSON during background poll fail silently and keep polling', async t => {
  const { h, mock, advance, readState, cmd, wake } = await setup(t);

  // Baseline first
  advance(10_000);
  await wake(h.wakes.at(-1).payload);
  assert.equal(readState().items.length, 1);

  // 1) Network error
  mock.throwError = new Error('ECONNRESET');
  advance(POLL_INTERVAL_MS);
  const netRes = await wake(h.wakes.at(-1).payload);
  assert.deepEqual(netRes.messages, []);
  assert.equal(readState().consecutiveErrors, 1);
  assert.equal(readState().items.length, 1);
  assert.equal(h.wakes.at(-1).type, 'schedule');

  // 2) HTTP 502
  mock.throwError = null;
  mock.status = 502;
  advance(POLL_INTERVAL_MS);
  const httpRes = await wake(h.wakes.at(-1).payload);
  assert.deepEqual(httpRes.messages, []);
  assert.equal(readState().consecutiveErrors, 2);
  assert.equal(readState().items.length, 1);

  // 3) Malformed JSON
  mock.status = 200;
  mock.rawBody = '<html>Cloudflare challenge</html>';
  advance(POLL_INTERVAL_MS);
  const badJsonRes = await wake(h.wakes.at(-1).payload);
  assert.deepEqual(badJsonRes.messages, []);
  assert.equal(readState().consecutiveErrors, 3);
  assert.equal(readState().items.length, 1);

  // 4) Wrong schema (missing items array) must NOT falsely clear banners
  mock.rawBody = '{"error":"bad"}';
  advance(POLL_INTERVAL_MS);
  const badSchemaRes = await wake(h.wakes.at(-1).payload);
  assert.deepEqual(badSchemaRes.messages, []);
  assert.equal(readState().consecutiveErrors, 4);
  assert.equal(readState().items.length, 1);

  assert.match(await cmd('/kunbot status'), /连续 4 次后台拉取失败/);

  // 5) Recovery resets error counter and resumes change detection
  mock.rawBody = null;
  mock.response = {
    items: [
      SAMPLE_BANNER,
      { id: 'recovered-1', text: 'Service back to normal.', style: 'SUCCESS', emoji: '✅' },
    ],
  };
  advance(POLL_INTERVAL_MS);
  const recRes = await wake(h.wakes.at(-1).payload);
  assert.equal(recRes.messages.length, 1);
  assert.match(recRes.messages[0].text, /Service back to normal/);
  assert.equal(readState().consecutiveErrors, 0);
  assert.equal(readState().lastErrorAt, null);
});

test('host requiring active dispatch restores wake passively via middleware and failed delivery retries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kunbot-banner-host-'));
  const statePath = join(dir, 'state.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(statePath, JSON.stringify({
    version: 1,
    enabled: true,
    initialized: true,
    items: [SAMPLE_BANNER],
    lastCheckedAt: '2026-12-25T10:00:00.000Z',
    scheduledRevision: 'old-rev',
    nextPollAt: Date.parse('2026-12-25T10:03:00.000Z'),
  }));

  const mock = createMockFetcher({
    items: [
      SAMPLE_BANNER,
      { id: 'retry-1', text: 'Delivery retry test', style: 'INFO', emoji: 'ℹ️' },
    ],
  });

  const scheduled = [];
  const sent = [];
  const runtime = await createPluginContext({
    bridge: {
      async scheduleWake(request) {
        if (!request.dispatchId) throw new Error('live dispatch required');
        scheduled.push(request);
        return { ok: true };
      },
      async send(message) {
        sent.push(message);
        return { status: sent.length === 1 ? 'failed' : 'delivered' };
      },
    },
  });
  t.after(() => runtime.dispose());

  await runtime.loadPlugin(
    { name: 'kunbot_banner', revision: 'new-rev', scope: 'test' },
    plugin,
    { statePath, fetch: mock.fetch, now: () => Date.parse('2026-12-25T10:01:00.000Z') },
  );
  await new Promise(r => setImmediate(r));
  assert.equal(scheduled.length, 0);

  // Ordinary chat message passes through unconsumed and restores wake in background
  const mwRes = await runtime.dispatchMiddleware({
    dispatchId: 'msg-1',
    sessionData: { text: 'hello' },
    onDecision() {},
  });
  assert.equal(mwRes.consumed, false);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].key, 'poll');

  // First wake send fails -> snapshot must NOT advance
  await runtime.dispatchWake({
    runId: 'wake-1',
    plugin: 'kunbot_banner',
    event: { key: 'poll', payload: {} },
    sessionData: {},
  });
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).items.length, 1);

  // Second wake send succeeds -> snapshot advances
  await runtime.dispatchWake({
    runId: 'wake-2',
    plugin: 'kunbot_banner',
    event: { key: 'poll', payload: {} },
    sessionData: {},
  });
  assert.equal(sent.length, 2);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).items.length, 2);

  // Third wake sees no diff -> does NOT send again
  await runtime.dispatchWake({
    runId: 'wake-3',
    plugin: 'kunbot_banner',
    event: { key: 'poll', payload: {} },
    sessionData: {},
  });
  assert.equal(sent.length, 2);
});

test('normalizeItems handles edge cases and rejects invalid payloads', () => {
  assert.throws(() => normalizeItems(null));
  assert.throws(() => normalizeItems([]));
  assert.throws(() => normalizeItems({}));

  const normalized = normalizeItems({
    items: [
      null,
      { id: 'a', text: 'line1 \r\nline2  ', style: 'warning', emoji: ' ⚠️ ' },
      { id: 'a', text: 'duplicate id ignored', style: 'INFO', emoji: '' },
      { text: 'no explicit id' },
    ],
  });
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0], {
    id: 'a',
    text: 'line1\nline2',
    style: 'WARNING',
    emoji: '⚠️',
  });
  assert.equal(normalized[1].style, 'INFO');
  assert.equal(normalized[1].text, 'no explicit id');
  assert.equal(normalized[1].id.length, 12);
});

test('mixed add/update/remove in one poll, stale wake rejection, corrupt state fallback, and off aborting in-flight poll', async t => {
  const { h, mock, statePath, advance, readState, cmd, wake } = await setup(t, {
    initial: {
      items: [
        { id: 'keep', text: 'Keep unchanged', style: 'INFO', emoji: 'ℹ️' },
        { id: 'edit', text: 'Old text', style: 'INFO', emoji: 'ℹ️' },
        { id: 'drop', text: 'Will be removed', style: 'WARNING', emoji: '⚠️' },
      ],
    },
  });

  // Initial baseline
  advance(10_000);
  const firstPayload = h.wakes.at(-1).payload;
  await wake(firstPayload);

  // Stale wake with old due timestamp is ignored
  const callsBeforeStale = mock.calls.length;
  await wake(firstPayload);
  assert.equal(mock.calls.length, callsBeforeStale);

  // Simultaneous add + update + remove
  mock.response = {
    items: [
      { id: 'keep', text: 'Keep unchanged', style: 'INFO', emoji: 'ℹ️' },
      { id: 'edit', text: 'Updated text', style: 'URGENT', emoji: '🚨' },
      { id: 'add', text: 'Brand new banner', style: 'SUCCESS', emoji: '✅' },
    ],
  };
  advance(POLL_INTERVAL_MS);
  const mixedRes = await wake(h.wakes.at(-1).payload);
  assert.equal(mixedRes.messages.length, 1);
  assert.match(mixedRes.messages[0].text, /\[新增\] ✅ \[SUCCESS\]\nBrand new banner/);
  assert.match(mixedRes.messages[0].text, /\[变更\] 🚨 \[URGENT\]\nUpdated text/);
  assert.match(mixedRes.messages[0].text, /\[已撤下\] ⚠️ \[WARNING\]\nWill be removed/);
  assert.doesNotMatch(mixedRes.messages[0].text, /Keep unchanged/);

  // Corrupt state file falls back cleanly without crashing
  writeFileSync(statePath, '{corrupted json');
  const stReply = await cmd('/kunbot status');
  assert.match(stReply, /自动推送：已开启/);
  assert.match(stReply, /上次检查：尚未检查\n/);

  // /kunbot off cancels an in-flight wake cleanly without pushing
  let abortObserved = false;
  const slowFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      abortObserved = true;
      reject(new Error('aborted'));
    }, { once: true });
  });
  const dir2 = mkdtempSync(join(tmpdir(), 'kunbot-banner-abort-'));
  const statePath2 = join(dir2, 'state.json');
  writeFileSync(statePath2, JSON.stringify({
    version: 1,
    enabled: true,
    initialized: true,
    items: [],
    lastCheckedAt: '2026-12-25T10:00:00.000Z',
  }));
  const h2 = await createTestContext();
  t.after(async () => {
    await h2.dispose();
    rmSync(dir2, { recursive: true, force: true });
  });
  await h2.load(plugin, { statePath: statePath2, fetch: slowFetch });
  await new Promise(r => setImmediate(r));
  const wakePromise = h2.wake('poll', {}, { plugin: 'kunbot_banner' });
  await new Promise(r => setTimeout(r, 20));
  const offCmdRes = await h2.command('/kunbot off');
  const wakeRes = await wakePromise;
  assert.equal(abortObserved, true);
  assert.equal(offCmdRes.sentCount, 1);
  assert.equal(wakeRes.sentCount, 0);
  assert.equal(h2.sent.length, 1);
  assert.match(h2.sent[0].text, /已暂停/);
  assert.equal(JSON.parse(readFileSync(statePath2, 'utf8')).enabled, false);
  assert.equal(h2.wakes.at(-1).type, 'cancel');
});
