"use strict";

const { fromSteamId64 } = require("./steam_id.cjs");
const { bounded, makeErrorProfile, mapWithConcurrency, normalizeAppId } = require("./steam_profile.cjs");

const BATCH_SIZE = 100;
const ENDPOINT = "/g/steam-webapi/GetPlayerSummaries/v2/";

function cleanText(value, limit) {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
  return text.length <= limit ? text : "";
}

function avatar(player) {
  for (const raw of [player.avatarfull, player.avatarmedium, player.avatar]) {
    if (typeof raw !== "string" || raw.length > 1024 || !URL.canParse(raw)) continue;
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.port && !url.username && !url.password &&
        /^(?:avatars(?:\.[a-z0-9-]+)?\.steamstatic\.com|steamcdn-a\.akamaihd\.net)$/.test(url.hostname)) {
      return url.href;
    }
  }
  return null;
}

function parsePlayer(player) {
  const id = player.steamid;
  const visibility = player.communityvisibilitystate;
  const base = {
    ok: true, source: "webapi", steamId64: id, steamName: cleanText(player.personaname, 128),
    avatarUrl: avatar(player), gameName: null, isNonSteam: false, appId: null, gameImageUrl: null,
  };
  // Never interpret a private profile's default persona state (0) as offline.
  if (visibility === 1 || visibility === 2) {
    return { ...base, privacyState: "private", onlineState: "private", status: "private" };
  }
  if (visibility !== 3) return makeErrorProfile(id, "unknown visibility");
  const state = player.personastate;
  const gameName = cleanText(player.gameextrainfo, 512);
  const rawId = player.gameid;
  if (!Number.isInteger(state) || state < 0 || state > 6 || !base.steamName ||
      ((rawId !== undefined || player.gameextrainfo !== undefined || player.gameserverip !== undefined ||
        player.gameserversteamid !== undefined) && !gameName)) {
    return makeErrorProfile(id, "incomplete profile");
  }
  const status = gameName ? "in-game" : state === 0 ? "offline" : "online";
  const profile = { ...base, privacyState: "public", onlineState: status, status, personaState: state };
  if (!gameName) return profile;

  const fields = gameFields(rawId);
  return fields ? { ...profile, gameName, ...fields } : makeErrorProfile(id, "invalid game id");
}

// Keep CGameID as a string, including the type and high bits of shortcuts.
// Web API can supply only the title. The friend reader requires an ID.
function gameFields(rawId) {
  if (rawId === undefined) return {};
  if (!(typeof rawId === "string" || Number.isSafeInteger(rawId)) ||
      !/^(?:0|[1-9]\d{0,19})$/.test(rawId) || BigInt(rawId) > 0xffffffffffffffffn) return null;
  const gameId = String(rawId);
  const isNonSteam = gameId === "0" || gameId === "4294967295" || ((BigInt(gameId) >> 24n) & 255n) === 2n;
  const appId = isNonSteam ? null : normalizeAppId(gameId);
  const gameImageUrl = appId ? `https://cdn.fastly.steamstatic.com/steam/apps/${appId}/capsule_231x87.jpg` : null;
  return { gameId, appId, isNonSteam, gameImageUrl };
}

// Keep results from already completed batches when the overall poll times out.
// No remote response bodies, account IDs, URLs or fetch exceptions in errors.
function createSummaryReader({ fetchSummaries = globalThis.fetch, summaryTimeoutMs = 8_000, now = Date.now } = {}) {
  if (fetchSummaries === null) return null; // Offline Community fixtures.
  let retryAfter = 0;
  return async function summaries(ids, parent) {
    const profiles = new Map();
    const unique = [...new Set(ids)].filter(id => {
      if (typeof id === "string" && fromSteamId64(id)) return true;
      profiles.set(id, makeErrorProfile(id, "invalid id"));
      return false;
    });
    const chunks = [];
    for (let i = 0; i < unique.length; i += BATCH_SIZE) chunks.push(unique.slice(i, i + BATCH_SIZE));
    await mapWithConcurrency(chunks, 2, async batch => {
      const fail = error => {
        for (const id of batch) profiles.set(id, makeErrorProfile(id, error));
      };
      if (parent?.aborted) return fail("timeout");
      if (now() < retryAfter) return fail("HTTP 429");
      const deadline = AbortSignal.timeout(summaryTimeoutMs);
      const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
      try {
        const gateway = process.env.LXBOT_SECRET_GATEWAY ?? "http://127.0.0.1:1081";
        const url = new URL(ENDPOINT, gateway);
        url.searchParams.set("steamids", batch.join(","));
        const response = await bounded(() => fetchSummaries(url, { method: "GET", redirect: "error", signal }), signal);
        if (!response.ok) {
          response.body?.cancel().catch(() => {});
          if (response.status === 429) {
            const header = response.headers?.get("retry-after");
            const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now();
            const backoff = Number.isFinite(delay) ? Math.max(60_000, delay) : 60_000;
            retryAfter = Math.max(retryAfter, now() + backoff);
          }
          return fail(`HTTP ${response.status}`);
        }
        const players = (await bounded(() => response.json(), signal))?.response?.players;
        signal.throwIfAborted();
        if (!Array.isArray(players)) return fail("invalid response");
        const wanted = new Set(batch);
        const seen = new Set();
        for (const player of players) {
          const id = player?.steamid;
          if (!wanted.has(id)) continue;
          profiles.set(id, seen.has(id) ? makeErrorProfile(id, "duplicate player") : parsePlayer(player));
          seen.add(id);
        }
        for (const id of batch) {
          if (!seen.has(id)) profiles.set(id, makeErrorProfile(id, "missing player"));
        }
      } catch {
        fail(signal.aborted ? "timeout" : "invalid response");
      }
    });
    return profiles;
  };
}

module.exports = { cleanText, gameFields, createSummaryReader };
