"use strict";

const { createTitleResolver } = require("./game_titles.cjs");
const { createRichPresenceResolver } = require("./rich_presence.cjs");
const { fromSteamId64 } = require("./steam_id.cjs");
const { cleanText, gameFields } = require("./player_summaries.cjs");
const { bounded, normalizeAppId, NON_STEAM_GAME_LABEL } = require("./steam_profile.cjs");

const states = ["Offline", "Online", "Busy", "Away", "Snooze", "LookingToTrade", "LookingToPlay", "Invisible"];

function friendProfile(row) {
  const state = states.indexOf(row.presence);
  const offline = state === 0 || state === 7;
  const hash = row.avatarHash;
  const profile = {
    ok: true, source: "steamkit2", steamId64: row.steamId, steamName: cleanText(row.name, 128),
    avatarUrl: typeof hash === "string" && /^[0-9a-f]{40}$/i.test(hash) && !/^0+$/.test(hash)
      ? `https://avatars.steamstatic.com/${hash.toLowerCase()}_full.jpg` : null,
    privacyState: "unknown", personaState: offline ? 0 : state,
    status: offline ? "offline" : "online", onlineState: offline ? "offline" : "online",
    gameName: null, appId: null, isNonSteam: false, gameImageUrl: null,
  };
  // Offline/invisible overrides stale game data. With a known presence the
  // service explicitly emits game:null on exit. An empty roster entry has
  // both fields null while Steam is synchronizing and needs a Web API read.
  if (offline || (state > 0 && row.game === null)) return profile;
  const game = row.game;
  if (!game || typeof game !== "object" || Array.isArray(game)) return null;
  const id = game.gameId == null || game.gameId === "0" || game.gameId === 0
    ? normalizeAppId(game.appId) : game.gameId;
  const fields = gameFields(id);
  if (!fields?.gameId) return null;
  // A game callback may arrive before the presence callback. It can tell
  // us the title, but it doesn't tell us which persona state to display.
  if (state < 0 && row.presence != null) return null;
  if (state < 0) profile.personaState = null;
  const title = cleanText(game.name, 512);
  const gameName = title && title.toLowerCase() !== `appid ${fields.appId}` ? title : null;
  if (fields.appId && row.richPresence && typeof row.richPresence === "object" && !Array.isArray(row.richPresence))
    profile.richPresence = row.richPresence;
  return { ...profile, ...fields, status: "in-game", onlineState: "in-game", gameName };
}

function deadline(parent, ms) {
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

// One roster read per command/page/poll. Never retain or join by persona
// name or numeric SteamID, and never query the service for individual users.
async function selectedFriends(ctx, ids, parent, timeoutMs = 1000) {
  // A friend may have no usable presence yet. An unavailable roster must
  // also stay distinguishable from a successful lookup with no matches.
  const result = { profiles: new Map(), friendIds: null };
  const wanted = new Set(ids.filter(id => typeof id === "string" && fromSteamId64(id)));
  if (!wanted.size || parent?.aborted) return result;
  try {
    const steam = ctx.steam;
    if (typeof steam?.call !== "function") return result;
    const roster = await bounded(() => steam.call("Friends.List"), deadline(parent, timeoutMs));
    if (!Array.isArray(roster)) return result;
    const seen = new Set();
    for (const row of roster) {
      const id = row?.steamId;
      if (!wanted.has(id)) continue;
      if (seen.has(id)) {
        result.profiles.delete(id); // Conflicting entries are not authoritative.
        continue;
      }
      seen.add(id);
      const profile = friendProfile(row);
      if (profile) result.profiles.set(id, profile);
    }
    result.friendIds = seen;
  } catch {
    // Service absent, offline, syncing, timed out or denied. No roster,
    // service errors or account identifiers are written to diagnostics.
    result.profiles.clear();
  }
  return result;
}

function createPresenceReader(ctx, web, config = {}, resolveTitles = createTitleResolver(config), options = {}) {
  const { friendsTimeoutMs, nameTimeoutMs = 1500 } = config;
  const allowWebFallback = options.allowWebFallback !== false;
  const enrich = createRichPresenceResolver(ctx, config);
  // The command reader keeps its Community fallback. Polling uses the same
  // SteamKit2 roster parser with allowWebFallback disabled below.
  if (!web && allowWebFallback) return null;
  return async (requested, signal, verified, friends) => {
    const ids = [...new Set(requested)];
    const { profiles } = friends ?? await selectedFriends(ctx, ids, signal, friendsTimeoutMs);
    const unnamed = [...profiles.values()].filter(profile => profile.appId && !profile.gameName);
    await Promise.all([resolveTitles(unnamed.map(profile => profile.appId), signal), enrich(profiles, signal)]);
    const missing = ids.filter(id => {
      const profile = profiles.get(id);
      if (!profile) return allowWebFallback;
      if (profile.status !== "in-game" || profile.gameName) return false;
      if (profile.appId) profile.gameName = resolveTitles.cachedName(profile.appId);
      return !profile.gameName;
    });
    if (!allowWebFallback || !missing.length) return profiles;
    // Reuse an account verification response on bind. When only a title is
    // missing, don't hold a complete status result for the full API timeout.
    const parent = ids.length === profiles.size ? deadline(signal, nameTimeoutMs) : signal;
    const fallback = verified || await web(missing, parent);
    for (const id of missing) {
      const live = profiles.get(id);
      const other = fallback.get(id);
      if (!live) {
        profiles.set(id, other);
        continue;
      }
      if (other?.ok && other.steamId64 === id && other.status === "in-game" &&
          other.gameId === live.gameId && other.gameName) {
        live.gameName = other.gameName;
      } else {
        live.gameName = live.isNonSteam ? NON_STEAM_GAME_LABEL : "一款 Steam 游戏";
        live.unnamed = true;
      }
    }
    return profiles;
  };
}

function createSteamKitPresenceReader(ctx, config = {}, resolveTitles = createTitleResolver(config)) {
  return createPresenceReader(ctx, null, config, resolveTitles, { allowWebFallback: false });
}

module.exports = { createPresenceReader, createSteamKitPresenceReader, selectedFriends };
