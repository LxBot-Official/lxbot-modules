"use strict";

const { cleanText } = require("./player_summaries.cjs");
const { boundedBatch } = require("./game_titles.cjs");

// These are public localization tables, shared by app. Never cache player
// values or send them to the localization service.
function tokenTable(id, reply) {
  if (String(reply?.appid) !== id || !Array.isArray(reply.token_lists)) return null;
  const tokens = new Map();
  for (const language of ["english", "schinese"]) {
    for (const list of reply.token_lists) {
      if (list?.language?.toLowerCase() !== language || !Array.isArray(list.tokens)) continue;
      for (const item of list.tokens) {
        const name = cleanText(item?.name, 128).toLowerCase();
        const value = cleanText(item?.value, 512);
        if (name && value && tokens.size < 4096) tokens.set(name.startsWith("#") ? name : `#${name}`, value);
      }
    }
  }
  return tokens.size ? tokens : null;
}

// Steamworks permits nested tokens such as {#Hero_%hero%}. Expand only the
// template, not markup or new placeholders supplied by a player parameter.
function localize(tokens, params) {
  let remaining = 32;
  const parameter = (_, key) => {
    const value = params.get(key.toLowerCase());
    if (!value) throw new Error("Missing parameter");
    return value;
  };
  function expand(token, depth) {
    const template = tokens?.get(token.toLowerCase());
    if (!template || depth > 8 || --remaining < 0) throw new Error("Unresolved localization token");
    const output = template.replace(/\{(#[^{}]+|%[\w.:-]+%)\}|%([\w.:-]+)%/g, (_, nested, key) => {
      if (nested) return expand(nested.replace(/%([\w.:-]+)%/g, parameter), depth + 1);
      const value = parameter(_, key);
      return value.startsWith("#") && tokens.has(value.toLowerCase()) ? expand(value, depth + 1) : value;
    });
    if (output.length > 512) throw new Error("Long localization result");
    return output;
  }
  return cleanText(expand(params.get("steam_display"), 0), 256);
}

function createRichPresenceResolver(ctx, { now = Date.now, localizationTimeoutMs = 1800 } = {}) {
  const cache = new Map();
  const pending = new Map();
  async function lookup(id, stopped) {
    const cached = cache.get(id);
    if (cached?.expires > now()) return cached.tokens;
    if (pending.has(id)) return Promise.race([pending.get(id), stopped]);
    const job = (async () => {
      let tokens = null;
      try {
        const result = await Promise.race([stopped, ctx.steam.call("Community.GetAppRichPresenceLocalization", {
          appid: Number(id), language: "schinese",
        })]);
        tokens = tokenTable(id, result);
      } catch { /* Unsupported game, offline service or malformed reply. */ }
      cache.delete(id);
      cache.set(id, { tokens, expires: now() + (tokens ? 6 * 3600_000 : 60_000) });
      if (cache.size > 64) cache.delete(cache.keys().next().value);
      return tokens;
    })().finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  }

  return async function enrich(profiles, signal) {
    const byApp = new Map();
    for (const profile of profiles.values()) {
      const data = profile.richPresence;
      if (!data) continue;
      delete profile.richPresence;
      const params = new Map();
      for (const [name, value] of Object.entries(data)) {
        const key = name.toLowerCase();
        if (key === "connect" || key === "steam_player_group") continue;
        const text = cleanText(value, 512);
        if (text) params.set(key, text);
      }
      const status = cleanText(params.get("status"), 256);
      if (status && !/^#[\w.:-]+$/.test(status)) profile.richText = status;
      const id = profile.appId;
      if (!id || Number(id) > 0x7fffffff || !params.get("steam_display")?.startsWith("#")) continue;
      if (!byApp.has(id)) byApp.set(id, []);
      byApp.get(id).push({ profile, params });
    }
    await boundedBatch([...byApp], 3, localizationTimeoutMs, signal, async ([id, entries], _, stopped) => {
      const tokens = await lookup(id, stopped);
      if (!tokens) return;
      for (const { profile, params } of entries) {
        try {
          const text = localize(tokens, params);
          if (text) profile.richText = text;
        } catch { /* Keep the plain status if the template is incomplete or recursive. */ }
      }
    });
  };
}

module.exports = { createRichPresenceResolver };
