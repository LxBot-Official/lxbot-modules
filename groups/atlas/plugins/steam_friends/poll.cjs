"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { accountKey, accountIndex } = require("./accounts.cjs");
const { loadRecords, loadState, saveState, withStoreLock } = require("./store.cjs");
const { bounded, UNKNOWN_GAME_LABEL } = require("./steam_profile.cjs");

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
  // Names can differ between roster updates and translated responses.
  // Still recognize an in-flight dispatch left by an older revision.
  const identity = (app, game, name) => legacy ? name : app ? ["app", app] : game ? ["game", game] : name;
  return createHash("sha256").update(JSON.stringify([
    accountKey(record), record.steamId64, record.updatedAt, event.kind,
    identity(event.prevAppId, event.prevGameId, event.prevGame), identity(event.appId, event.gameId, event.gameName),
  ])).digest("hex");
}

function bindingId(record) {
  return createHash("sha256").update(JSON.stringify([accountKey(record), record.steamId64, record.updatedAt])).digest("hex");
}

const INVITATION_INTERVAL = 30_000;
const IDLE_INVITATION_INTERVAL = 60_000;
const DRAIN_INVITATION_INTERVAL = 3_000;

function retryInterval(lane, failed, interval) {
  if (!failed) {
    delete lane.failures;
    return interval;
  }
  lane.failures = Math.min((lane.failures || 0) + 1, 3);
  return Math.max(interval, Math.min(120_000, interval * 2 ** (lane.failures - 1)));
}

function installPolling(ctx, opts) {
  const { logger, getPaths, wakeKey, pollIntervalMs, pollTimeoutMs, notifyRenderTimeoutMs,
    now, pollReader, computePollTransitions, render } = opts;
  const lifetime = new AbortController();
  let active = null;
  const revision = ctx.pluginMeta?.revision || "local";
  const live = (signal) => signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  const sameSchedule = (state, plan) => state.watchEnabled &&
    state.poll.epoch === plan.epoch && state.poll.nextAt === plan.nextAt;

  // The invitation marker predates the shared timer. Neither a fresh install
  // nor enabling broadcasts grants permission to accept friend requests.
  function invitationsEnabled(state, scene) {
    return scene === "group" && Boolean(state.invitationRevision);
  }

  function nextWake(state, scene) {
    const watch = state.watchEnabled && Number.isFinite(state.poll.nextAt) ? state.poll.nextAt : Infinity;
    const invites = invitationsEnabled(state, scene) ? state.invitations?.nextAt : undefined;
    const due = Math.min(watch, invites ?? Infinity);
    return Number.isFinite(due) ? { due, epoch: state.poll.epoch } : null;
  }

  async function schedule(scene, signal, restore = false) {
    const { statePath } = getPaths();
    const errors = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const plan = nextWake(loadState(statePath), scene);
      try {
        if (plan) {
          // The bridge requires a second of lead time. Keep future absolute
          // deadlines (including the short follow-up after an acceptance).
          const time = now();
          const at = plan.due > time + 1_500 ? plan.due : time + 5_000;
          await ctx.wake.conversation.schedule(wakeKey, at, plan);
        } else if (!restore) {
          await ctx.wake.conversation.cancel(wakeKey);
        }
      } catch (err) {
        signal.throwIfAborted();
        errors.push(now());
        if (/cancelled|canceled|aborted|stopped|取消|中止|已停止/i.test(err?.message)) break;
        continue;
      }
      signal.throwIfAborted();
      const current = nextWake(loadState(statePath), scene);
      if (current?.epoch !== plan?.epoch || current?.due !== plan?.due) continue;
      if (restore || errors.length) {
        await withStoreLock(statePath, signal, () => {
          const state = loadState(statePath);
          if (restore) state.poll.restoreConfirmedAt = now();
          if (errors.length) state.poll.lastScheduleError = { at: now(), errors, recovered: true };
          delete state.poll.scheduleFailed;
          saveState(statePath, state);
        });
      }
      return true;
    }
    logger.warn("steam-poll scheduling failed");
    await withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      state.poll.scheduleFailed = true;
      state.poll.lastScheduleError = { at: now(), errors, recovered: false };
      saveState(statePath, state);
    });
    return false;
  }

  async function refresh(session, source, enabled) {
    const { scene } = session;
    const signal = live(session.signal);
    const { statePath, dataPath } = getPaths();
    const restore = source === "startup";
    const result = await withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      const invites = invitationsEnabled(state, scene);
      const changed = source === "command" && enabled !== state.watchEnabled;
      const time = now();
      if (changed) {
        state.watchEnabled = enabled;
        state.updatedAt = new Date(time).toISOString();
        state.poll = { epoch: enabled ? randomUUID() : state.poll.epoch };
        if (enabled) state.snapshots = {};
      }
      const poll = state.poll;
      const watching = state.watchEnabled && Object.keys(accountIndex(loadRecords(dataPath))).length > 0;
      if (source === "bindings" && watching === Number.isFinite(poll.nextAt)) return;
      if (restore && !state.watchEnabled && !invites) return;
      if (!watching) {
        delete poll.nextAt;
        delete poll.failures;
        active?.abort(new Error("Steam watch idle"));
      } else {
        if (!Number.isFinite(poll.nextAt)) {
          const last = Date.parse(state.updatedAt);
          poll.nextAt = restore && Number.isFinite(last)
            ? Math.min(time, last) + pollIntervalMs : time + pollIntervalMs;
          if (invites && state.invitations?.nextAt > time)
            poll.nextAt = Math.min(poll.nextAt, state.invitations.nextAt);
        }
        if (poll.intervalMs !== pollIntervalMs) {
          poll.nextAt = Math.min(poll.nextAt, time + pollIntervalMs);
          poll.intervalMs = pollIntervalMs;
        }
      }
      if (invites) {
        state.invitationRevision = revision;
        state.invitations ??= {};
        if (!Number.isFinite(state.invitations.nextAt))
          state.invitations.nextAt = Math.min(poll.nextAt ?? Infinity, time + INVITATION_INTERVAL);
      }
      poll.epoch ||= randomUUID();
      poll.initializedRevision = revision;
      if (restore) poll.restoreAttemptAt = time;
      delete poll.scheduleFailed;
      saveState(statePath, state);
      // Leave the existing invitation timer alone when the watch goes
      // idle. In particular, an off command must not undo a host /stop.
      const keepInvites = !watching && invites && !restore && !enabled;
      return { changed, skip: keepInvites || (restore && !watching && !invites) };
    });
    if (!result) return;
    // An explicit enable repairs a stopped or missing timer even if the
    // switch was already on. The key and saved deadline stay the same.
    const scheduled = result.skip || await schedule(scene, signal, restore);
    return { changed: result.changed, scheduled };
  }

  async function claim(event, scene, signal) {
    const { statePath } = getPaths();
    return withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      const due = nextWake(state, scene);
      if (!due) return;
      const at = now();
      const poll = state.poll;
      // A retained wake may predate the last unbind or an interrupted
      // reschedule. Repair the timer without replaying that occurrence.
      if (event.payload?.epoch && event.payload.epoch !== due.epoch) return { early: true };
      if (at < due.due || (event.payload?.due != null && event.payload.due !== due.due))
        return { early: true };

      // Advance both deadlines atomically before any business call. Only a
      // due broadcast can supersede an in-progress render or receipt.
      const claimed = { at };
      if (invitationsEnabled(state, scene) && state.invitations.nextAt <= at) {
        state.invitations.nextAt = at + (state.invitations.empty ? IDLE_INVITATION_INTERVAL : INVITATION_INTERVAL);
        claimed.invitation = state.invitations.nextAt;
      }
      if (state.watchEnabled && poll.nextAt <= at) {
        const entry = {
          at, due: poll.nextAt, scheduledAt: Date.parse(event.scheduledAt) || null,
          result: "running", total: 0, ok: 0, failed: 0, timeout: 0, rateLimited: 0,
          events: 0, delivery: "none",
        };
        const history = Array.isArray(poll.history) ? poll.history.slice(-23) : [];
        if (history.at(-1)?.result === "running") history.at(-1).result = "interrupted";
        poll.history = [...history, entry];
        poll.nextAt = at + pollIntervalMs;
        claimed.watch = { plan: poll, entry, snapshots: state.snapshots };
      }
      delete poll.scheduleFailed;
      saveState(statePath, state);
      return claimed;
    });
  }

  async function acceptInvitation(claimed, scene, signal) {
    let accepted = false;
    let failed = false;
    try {
      const result = await bounded(() => ctx.steam.call("Friends.AcceptNext"), withDeadline(signal, 5_000));
      failed = !result || result.ok === false;
      accepted = !failed && Boolean(result.accepted);
    } catch {
      signal.throwIfAborted();
      failed = true;
    }
    const { statePath } = getPaths();
    const moved = await withStoreLock(statePath, signal, () => {
      const state = loadState(statePath);
      const invites = state.invitations;
      if (!invitationsEnabled(state, scene) || invites?.nextAt !== claimed.invitation) return;
      const before = nextWake(state, scene).due;
      const interval = retryInterval(invites, failed, INVITATION_INTERVAL);
      const empty = !failed && !accepted;
      const idle = empty && invites.empty;
      invites.empty = empty;
      invites.nextAt = claimed.at + (idle ? IDLE_INVITATION_INTERVAL : interval);
      if (accepted) invites.nextAt = now() + DRAIN_INVITATION_INTERVAL;
      // Rejoin the next broadcast tick after draining a queue. Two
      // consecutive empty checks let the invitation lane skip a tick.
      if (empty && !idle && state.watchEnabled && state.poll.nextAt > now())
        invites.nextAt = Math.min(invites.nextAt, state.poll.nextAt);
      saveState(statePath, state);
      return before !== nextWake(state, scene).due;
    });
    if (moved) await schedule(scene, signal);
  }

  async function fetchProfiles(records, snapshots, entry, signal) {
    const deadline = withDeadline(signal, pollTimeoutMs);
    const age = (record) => Date.parse(snapshots[accountKey(record)]?.updatedAt) || 0;
    // A partial timeout must not permanently starve the same tail of the list.
    records.sort((a, b) => age(a) - age(b));
    const ids = [...new Set(records.map(record => record.steamId64))];
    // The poll reader is backed exclusively by SteamKit2 Friends.List. It
    // returns only requested IDs present in that roster. A missing map entry
    // means that this round supplied no valid observation, so transitions keep
    // their previous snapshot until a later valid roster read.
    const { profiles, unavailable } = await pollReader(ids, deadline);
    entry.unavailable = unavailable;
    signal.throwIfAborted();
    entry.webapi = 0;
    entry.steamkit2 = 0;
    entry.total = records.length;
    for (const rec of records) {
      const profile = profiles.get(rec.steamId64);
      if (isUsableProfile(profile, rec.steamId64)) {
        entry.ok++;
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
    return withStoreLock(statePath, signal, () => {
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
      const before = nextWake(state, session.scene).due;
      state.poll.nextAt = entry.at + retryInterval(state.poll, entry.unavailable, pollIntervalMs);
      saveState(statePath, state);
      return before !== nextWake(state, session.scene).due;
    });
  }

  ctx.on("startup", async (_event, session) => {
    await refresh(session, "startup");
  });

  ctx.on("wake", async (event, session) => {
    if (event.scope !== "conversation" || event.key !== wakeKey || lifetime.signal.aborted) return;
    const { scene } = session;
    const signal = live(session.signal);
    const claimed = await claim(event, scene, signal);
    if (!claimed) return;
    const scheduled = await schedule(scene, signal);
    if (claimed.early) return;
    const jobs = [];
    if (claimed.invitation) jobs.push(acceptInvitation(claimed, scene, signal));
    if (claimed.watch) {
      claimed.watch.entry.scheduled = scheduled;
      jobs.push(runWatch(claimed.watch, session, signal));
    }
    // Both calls belong to this dispatch. Let one complete if its sibling fails.
    const results = await Promise.allSettled(jobs);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });

  async function runWatch(claimed, session, parent) {
    active?.abort(new Error("Steam poll superseded"));
    const controller = new AbortController();
    active = controller;
    const signal = AbortSignal.any([controller.signal, parent]);
    try {
      if (await poll(claimed, session, signal)) await schedule(session.scene, signal);
    } catch (err) {
      parent.throwIfAborted();
      if (!controller.signal.aborted) throw err;
    } finally {
      if (active === controller) active = null;
    }
  }

  ctx.on("dispose", () => lifetime.abort(new Error("Plugin disposed")));
  return {
    setEnabled: (enabled, session) => refresh(session, "command", enabled),
    bindingsChanged: session => refresh(session, "bindings"),
  };
}

module.exports = { installPolling, isUsableProfile };
