"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { accountKey, accountIndex } = require("./accounts.cjs");
const { loadRecords, loadState, saveState, withStoreLock } = require("./store.cjs");
const { bounded, mapWithConcurrency, UNKNOWN_GAME_LABEL } = require("./steam_profile.cjs");

const VALID = new Set(["in-game", "online", "offline", "private"]);
function isUsableProfile(profile, steamId64) {
  return Boolean(profile && profile.ok !== false && VALID.has(profile.status) &&
    (!profile.steamId64 || profile.steamId64 === steamId64) &&
    (profile.privacyState !== "private" || profile.status === "private") &&
    (profile.status !== "in-game" || (profile.gameName && profile.gameName !== UNKNOWN_GAME_LABEL)));
}

function withDeadline(signal, ms) {
  return ms > 0 ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : signal;
}

// If a host disappears while it is sending a message, its delivery is unknown.
// Match only the same transition and binding on the next poll. No names in diagnostics.
function attemptId(event, record, legacy = false) {
  // Names can differ between the public page, API and translated responses.
  // Still recognize an in-flight dispatch left by the pre-API revision.
  const identity = (app, game, name) => legacy ? name : app ? ["app", app] : game ? ["game", game] : name;
  return createHash("sha256").update(JSON.stringify([
    accountKey(record), record.steamId64, record.updatedAt, event.kind,
    identity(event.prevAppId, event.prevGameId, event.prevGame), identity(event.appId, event.gameId, event.gameName),
  ])).digest("hex");
}

function bindingId(record) {
  return createHash("sha256").update(JSON.stringify([accountKey(record), record.steamId64, record.updatedAt])).digest("hex");
}

function installPolling(ctx, opts) {
  const { logger, getPaths, wakeKey, pollIntervalMs, pollTimeoutMs, notifyRenderTimeoutMs,
    concurrency, now, fetcher, summaries, computePollTransitions, render } = opts;
  const lifetime = new AbortController();
  let active = null;
  const revision = ctx.pluginMeta?.revision || "local";
  let checkedRevision = false;
  const live = (signal) => AbortSignal.any([lifetime.signal, signal]);
  const sameSchedule = (state, plan) => state.watchEnabled &&
    state.poll.epoch === plan.epoch && state.poll.nextAt === plan.nextAt;

  // Use one absolute deadline, also on re-load. Repeating the command or loading
  // a second instance cannot move an upcoming poll another interval away.
  async function schedule(plan, signal, restore = false) {
    const errors = [];
    const { statePath } = getPaths();
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      if (!sameSchedule(loadState(statePath), plan)) return false;
      try {
        // The host enforces a full second of lead time *after* transport.
        // Allow margin when restoring an overdue poll. Normal deadlines stay fixed.
        const at = Math.max(plan.nextAt, now() + 5_000);
        await ctx.wake.schedule(wakeKey, at, { poll: true, due: plan.nextAt, epoch: plan.epoch });
        signal.throwIfAborted();
        if (!loadState(statePath).watchEnabled) {
          await ctx.wake.cancel(wakeKey);
          return false;
        }
        if (errors.length || restore) {
          await withStoreLock(statePath, signal, () => {
            const state = loadState(statePath);
            if (!sameSchedule(state, plan)) return;
            if (restore) state.poll.restoreConfirmedAt = now();
            if (errors.length) state.poll.lastScheduleError = { source: restore ? "upgrade" : "run", at: now(), errors, recovered: true };
            saveState(statePath, state);
          });
        }
        return true;
      } catch (err) {
        signal.throwIfAborted();
        // Only retain the first line of bridge errors, without opaque IDs, URLs,
        // paths or quoted payloads. The bridge receives no member information.
        const summary = String(err?.message || "error").split("\n")[0]
          .replace(/https?:\/\/\S+|\/[^ ]+|[\da-fA-F]{6,}|[A-Za-z0-9_-]{24,}/g, "*")
          .slice(0, 160);
        errors.push(summary);
        if (/cancelled|canceled|aborted|stopped|取消|中止|已停止/i.test(summary)) break;
        if (attempt) logger.warn("steam-poll scheduling failed");
      }
    }
    await withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      if (!sameSchedule(state, plan)) return;
      state.poll.scheduleFailed = true;
      state.poll.lastScheduleError = { source: restore ? "upgrade" : "run", at: now(), errors, recovered: false };
      saveState(statePath, state);
    });
    return false;
  }

  async function setEnabled(enabled, parentSignal, restore = false) {
    const signal = live(parentSignal);
    const { statePath } = getPaths();
    const { changed, plan, cancel } = await withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      if (restore && (!state.watchEnabled || state.poll.initializedRevision === revision)) return {};
      const changed = enabled !== state.watchEnabled;
      const time = now();
      if (changed) {
        state.watchEnabled = enabled;
        state.updatedAt = new Date(time).toISOString();
        state.poll = { epoch: randomUUID() };
        if (enabled) state.snapshots = {};
      }
      if (!enabled) {
        if (changed) saveState(statePath, state);
        active?.abort(new Error("Steam watch turned off"));
        return { changed, cancel: true };
      }
      const poll = state.poll;
      if (!restore && !changed && poll.initializedRevision === revision && !poll.scheduleFailed &&
          Number.isFinite(poll.nextAt) && time < poll.nextAt + pollIntervalMs) {
        return { changed: false };
      }
      poll.epoch ||= randomUUID();
      if (!Number.isFinite(poll.nextAt)) {
        const last = Date.parse(state.updatedAt);
        poll.nextAt = Number.isFinite(last) ? Math.min(time, last) + pollIntervalMs : time;
      }
      // Retain an earlier deadline, but migrate long pre-API intervals even
      // when watch was already on. The epoch, snapshots and history survive.
      if (poll.intervalMs !== pollIntervalMs) {
        poll.nextAt = Math.min(poll.nextAt, time + pollIntervalMs);
        poll.intervalMs = pollIntervalMs;
      }
      // Claim the upgrade before the bridge call. A second host or later reload
      // must not re-arm the same revision after /stop, /reset or cancellation.
      poll.initializedRevision = revision;
      if (restore) {
        poll.restoreAttemptAt = time;
        delete poll.restoreConfirmedAt;
      }
      delete poll.scheduleFailed;
      saveState(statePath, state);
      return { changed, plan: poll };
    });
    signal.throwIfAborted();
    if (cancel && !loadState(statePath).watchEnabled) await ctx.wake.cancel(wakeKey);
    return { changed, scheduled: plan ? await schedule(plan, signal, restore) : true };
  }

  async function claim(event, signal) {
    const { statePath } = getPaths();
    return withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      if (!state.watchEnabled) return null;
      const poll = state.poll;
      const at = now();
      if (event.payload?.epoch && event.payload.epoch !== poll.epoch) return null;
      if (at < poll.nextAt) {
        poll.skipped = (poll.skipped || 0) + 1;
        poll.lastSkippedAt = at;
        saveState(statePath, state);
        // Only an early dispatch of the *current* deadline might consume it.
        return event.payload?.due === poll.nextAt ? { early: true, plan: poll } : null;
      }
      const entry = {
        at, due: poll.nextAt ?? at, scheduledAt: Date.parse(event.scheduledAt) || null,
        result: "running", total: 0, ok: 0, failed: 0, timeout: 0, rateLimited: 0,
        events: 0, delivery: "none",
      };
      const history = Array.isArray(poll.history) ? poll.history.slice(-23) : [];
      if (history.at(-1)?.result === "running") history.at(-1).result = "interrupted";
      poll.history = [...history, entry];
      poll.epoch ||= randomUUID();
      poll.nextAt = at + pollIntervalMs;
      delete poll.scheduleFailed;
      saveState(statePath, state);
      return { plan: poll, entry, snapshots: state.snapshots };
    });
  }

  async function fetchProfiles(records, snapshots, entry, signal) {
    const deadline = withDeadline(signal, pollTimeoutMs);
    const age = (record) => Date.parse(snapshots[accountKey(record)]?.updatedAt) || 0;
    // A partial timeout must not permanently starve the same tail of the list.
    records.sort((a, b) => age(a) - age(b));
    const ids = [...new Set(records.map(record => record.steamId64))];
    const profiles = summaries ? await summaries(ids, deadline) : new Map();
    signal.throwIfAborted();
    if (summaries) {
      entry.webapi = 0;
      entry.steamkit2 = 0;
    }
    if (!summaries) await mapWithConcurrency(ids, concurrency, async (id) => {
      signal.throwIfAborted();
      try {
        const profile = await bounded(() => fetcher.fetchProfile(id, { signal: deadline }), deadline);
        profiles.set(id, profile);
      } catch {
        signal.throwIfAborted();
        profiles.set(id, { status: "error", error: deadline.aborted ? "timeout" : "fetch" });
      }
    });
    entry.total = records.length;
    for (const rec of records) {
      const profile = profiles.get(rec.steamId64);
      if (isUsableProfile(profile, rec.steamId64)) {
        entry.ok++;
        if (profile.source === "webapi") entry.webapi++;
        if (profile.source === "steamkit2") entry.steamkit2++;
      } else {
        entry.failed++;
        if (/timeout|timed out/i.test(profile?.error)) entry.timeout++;
        if (/HTTP 429/.test(profile?.error)) entry.rateLimited++;
      }
    }
    return profiles;
  }

  async function poll(claimed, session, signal) {
    const { statePath, dataPath } = getPaths();
    const { plan, entry, snapshots } = claimed;
    const records = Object.values(accountIndex(loadRecords(dataPath)));
    const profiles = await fetchProfiles(records, snapshots, entry, signal);
    signal.throwIfAborted();
    const observed = now();
    const byAccount = new Map(records.map(r => [accountKey(r), r]));
    const unchanged = (rec) => rec && byAccount.get(accountKey(rec))?.steamId64 === rec.steamId64 &&
      byAccount.get(accountKey(rec))?.updatedAt === rec.updatedAt;
    // Filled outside the lock while building the image. The final, revalidated
    // batch can still use its own localized text if the image is discarded.
    const titles = new Map();
    const resolveChanges = (state) => {
      const current = accountIndex(loadRecords(dataPath));
      const valid = Object.values(current).filter(unchanged);
      const results = new Map(valid.map(rec => [accountKey(rec), profiles.get(rec.steamId64)]));
      const changes = computePollTransitions(valid, results, state.snapshots, observed, titles);
      const events = [], messages = [], attempts = {};
      changes.events.forEach((event, i) => {
        const id = attemptId(event, current[event.accountKey]);
        if (state.poll.pending?.includes(id) ||
            state.poll.pending?.includes(attemptId(event, current[event.accountKey], true))) return;
        events.push(event);
        messages.push(changes.messages[i]);
        attempts[bindingId(current[event.accountKey])] = id;
      });
      const unresolved = {};
      for (const rec of valid) {
        const key = bindingId(rec);
        if (state.poll.pendingByBinding?.[key] && (!isUsableProfile(results.get(accountKey(rec)), rec.steamId64) ||
            changes.nextSnapshots[accountKey(rec)]?.unconfirmedStopAt || changes.nextSnapshots[accountKey(rec)]?.unconfirmedGame)) {
          unresolved[key] = state.poll.pendingByBinding[key];
        }
      }
      return { next: changes.nextSnapshots, events, messages, attempts, unresolved };
    };
    const before = loadState(statePath);
    if (!sameSchedule(before, plan)) return;
    const proposed = resolveChanges(before);
    let image = null;
    if (proposed.events.length) {
      const deadline = withDeadline(signal, notifyRenderTimeoutMs);
      try {
        image = await bounded(() => render(proposed.events, observed, deadline, titles), deadline);
      } catch {
        signal.throwIfAborted();
        logger.warn("steam-poll image render failed, using text");
      }
    }

    // Check the switch, claim, bindings and private state *after* rendering.
    // If the batch changed, discard the old image and send only still-valid text.
    const batch = await withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      if (!sameSchedule(state, plan)) return null;
      const changes = resolveChanges(state);
      entry.events = changes.events.length;
      if (!entry.events) return changes;
      const useImage = image && JSON.stringify(changes.events) === JSON.stringify(proposed.events);
      entry.format = useImage ? "image" : "text";
      entry.delivery = "unknown";
      state.poll.pendingByBinding = { ...changes.unresolved, ...changes.attempts };
      state.poll.pending = Object.values(state.poll.pendingByBinding);
      Object.assign(state.poll.history.at(-1), entry);
      saveState(statePath, state);
      // Only rendering failures fall back to text. The send may already have
      // reached QQ even if the bridge throws, so never attempt a second send.
      changes.receipt = session.send(useImage ? image : changes.messages.join("\n"));
      return changes;
    });
    if (!batch) return;
    if (batch.receipt) {
      try {
        const receipt = await batch.receipt;
        if (["delivered", "failed", "skipped"].includes(receipt?.status)) entry.delivery = receipt.status;
      } catch {
        entry.delivery = "unknown";
      }
    }
    signal.throwIfAborted();
    await withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      if (!sameSchedule(state, plan)) return;
      const current = accountIndex(loadRecords(dataPath));
      const retry = new Set();
      if (["failed", "skipped"].includes(entry.delivery)) {
        for (const event of batch.events) retry.add(event.accountKey);
      }
      // A definite failure retains just the affected baselines. Re-check the live
      // profile on the next regular tick instead of replaying a stale notification.
      for (const [uid, snapshot] of Object.entries(batch.next)) {
        if (!retry.has(uid) && unchanged(current[uid])) state.snapshots[uid] = snapshot;
      }
      // An unavailable account provides no evidence the uncertain receipt was
      // resolved. Retain only those attempts that still need revalidation.
      if (Object.keys(batch.unresolved).length) {
        state.poll.pendingByBinding = batch.unresolved;
        state.poll.pending = Object.values(batch.unresolved);
      } else {
        delete state.poll.pending;
        delete state.poll.pendingByBinding;
      }
      entry.result = entry.failed === 0 ? "ok" : entry.ok === 0 ? "fetch-failed" : "partial";
      entry.endedAt = now();
      Object.assign(state.poll.history.at(-1), entry);
      state.updatedAt = new Date(entry.endedAt).toISOString();
      saveState(statePath, state);
    });
  }

  ctx.on("wake", async (event, session) => {
    if (event?.key !== wakeKey || lifetime.signal.aborted) return;
    if (active) {
      // Duplicate dispatches while running must not consume a newer wake.
      // A stalled render or receipt must not break the next 30-second chain.
      const { poll, watchEnabled } = loadState(getPaths().statePath);
      if (!watchEnabled || !Number.isFinite(poll.nextAt) || now() < poll.nextAt ||
          (event.payload?.due && event.payload.due !== poll.nextAt) ||
          (event.payload?.epoch && event.payload.epoch !== poll.epoch)) return;
      active.abort(new Error("Steam poll superseded"));
    }
    const controller = new AbortController();
    active = controller;
    const signal = AbortSignal.any([controller.signal, lifetime.signal, session.signal]);
    try {
      const claimed = await claim(event, signal);
      if (!claimed) return;
      const scheduled = await schedule(claimed.plan, signal);
      if (claimed.early) return;
      claimed.entry.scheduled = scheduled;
      signal.throwIfAborted();
      await poll(claimed, session, signal);
    } catch (err) {
      if (session.signal.aborted) throw session.signal.reason;
      if (!signal.aborted) throw err;
    } finally {
      if (active === controller) active = null;
    }
  });

  // Wakes are persistent across ordinary host restarts. A revision upgrade
  // cancels the previous version's wake. Reinstall once, with a live dispatch
  // and its cancellation signal, never from a detached ready/timer callback.
  ctx.middleware((session, next) => {
    if (!checkedRevision && !lifetime.signal.aborted && !session.signal.aborted) {
      checkedRevision = true;
      try {
        const state = loadState(getPaths().statePath);
        if (state.watchEnabled && state.poll.initializedRevision !== revision) {
          session.background(async (bg) => {
            await setEnabled(true, bg.signal, true);
          });
        }
      } catch {
        logger.warn("steam-poll could not read saved deadline");
      }
    }
    return next();
  });
  ctx.on("dispose", () => lifetime.abort(new Error("Plugin disposed")));
  return { setEnabled };
}

module.exports = { installPolling, isUsableProfile };
