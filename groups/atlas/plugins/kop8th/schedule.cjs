"use strict";

const KEY = "kop8th-official-finalists";
const PERIOD = 3 * 3600000;

function installSchedule(ctx, { now, system, pending, verify, logger, earliest, until }) {
  let scheduled = false;
  let scheduling;
  let running = false;
  let disposed = false;
  ctx.on("dispose", () => { disposed = true; });

  // Slots are anchored to the registration cutoff, never postponed by a reload.
  // A shared key replaces any earlier wake. No schedules are sent during metadata probes.
  async function schedule() {
    const time = now();
    if (disposed || time >= until) return;
    const due = time < earliest ? earliest : system(store => {
      if (!pending(store).length) return until;
      const slot = Math.floor((time - earliest) / PERIOD);
      return store.lastCheck() < slot ? time + 8000 : earliest + (slot + 1) * PERIOD;
    });
    const at = Math.max(due, time + 8000);
    if (at >= until) return;
    try {
      await ctx.wake.schedule(KEY, at, { due });
    } catch (error) {
      // Some hosts limit how far into the future a wake can be registered.
      if (at - time <= PERIOD) throw error;
      await ctx.wake.schedule(KEY, time + PERIOD, { due });
    }
  }

  async function start() {
    if (scheduled || disposed) return;
    if (!scheduling) scheduling = schedule().then(() => { scheduled = true; })
      .catch(() => logger.warn("KOP roster wake unavailable; retrying on the next dispatch"))
      .finally(() => { scheduling = null; });
    await scheduling;
  }

  // On upgrade the platform drops the old revision's wake. The bridge requires
  // a live dispatch, so restore from the first normal message or /kop command.
  ctx.middleware((session, next) => {
    if (!scheduled && !scheduling && !disposed) session.background(() => start());
    return next();
  });

  ctx.on("wake", async event => {
    if (event?.key !== KEY || running || disposed) return;
    running = true;
    try {
      const time = now();
      if (time >= until) return;
      let claimed = false;
      if (time >= earliest) {
        claimed = system(store => {
          const slot = Math.floor((time - earliest) / PERIOD);
          if (store.lastCheck() >= slot || !pending(store).length) return false;
          store.markCheck(slot);
          return true;
        });
      }
      // Schedule the next tick before any external I/O; never send verification
      // output into the group from this background path.
      scheduled = false;
      await start();
      if (!claimed || disposed) return;
      await verify();
      if (!disposed && !system(pending).length) await ctx.wake.cancel(KEY);
    } catch {
      scheduled = false;
      logger.warn("KOP scheduled roster check could not complete");
    } finally {
      running = false;
    }
  });
  return start;
}

module.exports = { installSchedule, KEY, PERIOD };
