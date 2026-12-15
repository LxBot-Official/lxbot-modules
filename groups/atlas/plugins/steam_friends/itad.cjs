"use strict";

const { bounded, defaultFetchText, mapWithConcurrency, normalizeAppId } = require("./steam_profile.cjs");
const { cleanText } = require("./player_summaries.cjs");
const { knownTitleId } = require("./game_titles.cjs");

const BATCH = 200;
const PRICES = "/games/prices/v3?country=CN&shops=61";
const validId = id => typeof id === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
const fen = money => money?.currency === "CNY" && Number.isSafeInteger(money.amountInt) && money.amountInt >= 0
  ? money.amountInt : null;

// Even with shops=61, historyLow.all includes other shops. Only the Steam
// deal's storeLow belongs in Steam totals. A missing historical low is not ¥0.
function parseQuote(row) {
  const allLow = fen(row?.historyLow?.all);
  let steamLow = null;
  if (Array.isArray(row?.deals)) {
    for (const offer of row.deals) {
      if (offer?.shop?.id !== 61) continue;
      steamLow = fen(offer.storeLow) ?? steamLow;
      const initial = fen(offer.regular), final = fen(offer.price);
      if (initial !== null && final !== null && final <= initial) return { initial, final, steamLow, allLow };
    }
  }
  return { steamLow, allLow };
}

function createItad({ fetchItad = globalThis.fetch, itadTimeoutMs = 6000, now = Date.now, fetchSearch = defaultFetchText }) {
  let retryAfter = 0;
  async function request(path, parent, ids) {
    if (now() < retryAfter) return null;
    const gateway = process.env.LXBOT_SECRET_GATEWAY || "http://127.0.0.1:1081";
    const signal = AbortSignal.any([parent, AbortSignal.timeout(itadTimeoutMs)]);
    try {
      return await bounded(async () => {
        const response = await fetchItad(`${gateway}/g/itad${path}`, {
          method: ids ? "POST" : "GET", redirect: "error", signal,
          headers: { Accept: "application/json", ...(ids && { "Content-Type": "application/json" }) },
          body: ids ? JSON.stringify(ids) : undefined,
        });
        if (response.status === 429) retryAfter = now() + 60_000;
        if (!response.ok) {
          response.body?.cancel().catch(() => {});
          return null;
        }
        return response.json();
      }, signal);
    } catch {
      parent.throwIfAborted();
      return null;
    }
  }

  async function prices(ids, signal) {
    const rows = await request(PRICES, signal, ids);
    const result = new Map();
    if (Array.isArray(rows)) {
      for (const row of rows) if (validId(row?.id)) result.set(row.id, parseQuote(row));
    }
    return result;
  }

  // Send only app identifiers, never library names, players or playtime. Join
  // by ID, since both mappings and quotes may be sparse or arrive out of order.
  async function read(games, signal, receive) {
    const batches = [];
    for (let i = 0; i < games.length; i += BATCH) batches.push(games.slice(i, i + BATCH));
    await mapWithConcurrency(batches, 2, async batch => {
      if (signal.aborted || now() < retryAfter) return;
      const keys = batch.filter(g => !g.itadId).map(g => `app/${g.id}`);
      const mapping = keys.length ? await request("/lookup/id/shop/61/v1", signal, keys) : null;
      const ids = batch.map(g => g.itadId || mapping?.[`app/${g.id}`]);
      const unique = [...new Set(ids.filter(validId))];
      if (!unique.length) return;
      const results = await prices(unique, signal);
      for (const [i, id] of ids.entries()) if (results.has(id)) receive(batch[i], results.get(id));
    });
  }

  // ITAD primarily indexes English titles. If a localized title is missing,
  // use the Steam search result only for identification, then price via ITAD.
  async function searchStore(query, parent) {
    const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&cc=cn&l=schinese`;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(4000)]);
    try {
      const text = await bounded(() => fetchSearch(url, { signal, timeoutMs: 4000, accept: "application/json" }), signal);
      const items = JSON.parse(text)?.items;
      const app = items?.find(item => item?.type === "app" && normalizeAppId(item.id));
      return app ? { id: String(app.id), name: cleanText(app.name, 160) } : null;
    } catch {
      parent.throwIfAborted();
      return null;
    }
  }

  async function findGame(query, signal) {
    const id = normalizeAppId(query) || knownTitleId(query);
    if (id) {
      const data = await request(`/games/lookup/v1?appid=${id}`, signal);
      const game = data?.found && data.game;
      return { id, name: cleanText(game?.title, 160), itadId: validId(game?.id) ? game.id : null };
    }
    const hits = await request(`/games/search/v1?title=${encodeURIComponent(query)}&results=5`, signal);
    const matches = Array.isArray(hits) ? hits.filter(x => validId(x?.id) && cleanText(x.title, 160)) : [];
    const game = matches.find(x => x.title.toLowerCase() === query.toLowerCase()) || matches[0];
    if (!game) return searchStore(query, signal);
    // This maps Steam apps and packages. Do not interpret a package as an AppID.
    const links = await request("/lookup/shop/61/id/v1", signal, [game.id]);
    const keys = links?.[game.id];
    const app = Array.isArray(keys) && keys.find(x => typeof x === "string" && /^app\/\d+$/.test(x));
    const result = { id: normalizeAppId(app && app.slice(4)), name: cleanText(game.title, 160), itadId: game.id };
    if (!result.id) {
      // Even without the reverse mapping, a Steam deal can still be usable.
      result.price = (await prices([game.id], signal)).get(game.id);
      if (result.price?.initial == null) return searchStore(result.name, signal);
    }
    return result;
  }

  return { read, findGame };
}

module.exports = { createItad };
