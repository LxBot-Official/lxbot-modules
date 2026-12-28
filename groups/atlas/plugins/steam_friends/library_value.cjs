"use strict";

const { createItad } = require("./itad.cjs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { bounded, defaultFetchText, mapWithConcurrency, normalizeAppId } = require("./steam_profile.cjs");
const { cleanText, gameFields } = require("./player_summaries.cjs");
const { atomicWriteJson, readJsonFileOrNull, withStoreLock } = require("./store.cjs");

const BATCH = 35;
const TTL = 24 * 60 * 60 * 1000;
const PRIVATE = "游戏库可能设为私密，或还没有可见的游戏。可将 Steam 隐私设置中的「游戏详情」设为公开后再试。";
const UNAVAILABLE = "暂时无法读取 Steam 游戏库，请稍后再试。";

async function ownedGames(ctx, steamid, parent) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(12_000)]);
  try {
    const { status, body } = await bounded(() => ctx.service.post("steam-client", "/rpc", {
      action: "call", method: "Player.GetOwnedGames",
      parameters: { steamid, include_appinfo: true, include_played_free_games: true },
    }), signal);
    if (status === 429) return "Steam 游戏库查询被限流，请稍后再试。";
    const data = typeof body === "string" ? JSON.parse(body) : body;
    if (data?.error === "AccessDenied") return PRIVATE;
    if (data?.error === "RateLimitExceeded") return "Steam 游戏库查询被限流，请稍后再试。";
    if (status !== 200 || !data || typeof data !== "object" || Array.isArray(data) || data.error) return UNAVAILABLE;
    if (data.games == null && !data.game_count) return PRIVATE;
    if (!Array.isArray(data.games)) return UNAVAILABLE;
    if (!data.games.length) return PRIVATE;
    const byId = new Map();
    for (const row of data.games) {
      const id = normalizeAppId(row?.appid);
      if (!id || byId.has(id)) continue;
      const name = cleanText(row.name, 512) || `AppID ${id}`;
      const minutes = Number.isSafeInteger(row.playtime_forever) && row.playtime_forever > 0 ? row.playtime_forever : 0;
      byId.set(id, { id, name, minutes });
    }
    if (!byId.size) return UNAVAILABLE;
    return { games: [...byId.values()], partial: byId.size < data.games.length || data.game_count > byId.size };
  } catch {
    parent.throwIfAborted();
    return UNAVAILABLE;
  }
}

// Prices stay in fen until formatting.
function validPrice(price) {
  return Number.isSafeInteger(price?.initial) && price.initial >= 0 &&
    Number.isSafeInteger(price.final) && price.final >= 0;
}

function validLow(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

// Keep legacy { at, price } entries available as a backup. Missing source or
// malformed history fields trigger a refresh even before the old price expires.
function needsItad(row, now) {
  if (row?.source === "steam") return now - (row.checkedAt ?? row.at) >= 15 * 60_000;
  return row?.source !== "itad" || !row.price || !validLow(row.price.steamLow) || !validLow(row.price.allLow);
}

function readCache(file, now) {
  const cache = new Map();
  try {
    for (const [id, row] of Object.entries(readJsonFileOrNull(file) || {})) {
      if (normalizeAppId(id) && Number.isFinite(row?.at) && row.at <= now && now - row.at < TTL &&
          (row.price === null || validPrice(row.price))) cache.set(id, row);
    }
  } catch { /* A damaged or inaccessible price cache must not block a lookup. */ }
  return cache;
}

// Cache explicit no-price results as null. Only StoreBrowse can confirm free
// status for these apps. Leave missing or invalid responses undefined for retry.
function parsePrice(row) {
  if (row?.success === false) return null;
  if (row?.success !== true || !row.data || typeof row.data !== "object") return undefined;
  // Steam also represents empty filtered data as [].
  if (Array.isArray(row.data)) return row.data.length === 0 ? null : undefined;
  const price = row.data.price_overview;
  if (price == null) return null;
  if (price.currency !== "CNY" || !validPrice(price)) return undefined;
  return { initial: price.initial, final: price.final };
}

function createPriceReader(itad, { now, getPaths, fetchPrices = defaultFetchText, priceDelayMs = 250,
    priceTimeoutMs = 6000, itadBudgetMs = 36_000 }) {
  // Pace store calls across simultaneous queries. Only store traffic queues up,
  // never presence polling, RPCs or reads that are satisfied by disk alone.
  let queue = Promise.resolve();
  let nextRequest = 0;
  let retryAfter = 0;
  const recent = new Map();
  function save(id, row, prices, updates) {
    prices.set(id, row);
    updates.set(id, row);
    recent.set(id, row);
    if (recent.size > 4096) recent.delete(recent.keys().next().value);
  }
  async function batch(ids, prices, updates, partial, signal) {
    signal.throwIfAborted();
    for (const id of ids) {
      const row = recent.get(id);
      if (row && now() >= row.at && now() - row.at < TTL) prices.set(id, row);
    }
    const missing = ids.filter(id => !prices.has(id));
    if (!missing.length) return;
    if (now() < retryAfter) return "限流";
    const wait = nextRequest - performance.now();
    if (wait > 0) await delay(wait, undefined, { signal });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(priceTimeoutMs)]);
    const url = `https://store.steampowered.com/api/appdetails?appids=${missing.join(",")}&filters=price_overview&cc=cn`;
    try {
      const raw = await bounded(() => fetchPrices(url, { signal: deadline, timeoutMs: priceTimeoutMs, accept: "application/json" }), deadline);
      const response = JSON.parse(raw);
      if (!response || typeof response !== "object" || Array.isArray(response)) return "返回异常";
      let answered = false;
      for (const id of missing) {
        const price = parsePrice(response[id]);
        if (price === undefined) continue;
        const history = partial.get(id) || { steamLow: null, allLow: null };
        save(id, { at: now(), source: "steam", price: price && { ...price, ...history } }, prices, updates);
        answered = true;
      }
      if (!answered) return "返回异常";
    } catch (error) {
      signal.throwIfAborted();
      if (error?.status === 429) {
        retryAfter = now() + 60_000;
        return "限流";
      }
      return deadline.aborted ? "查询超时" : "网络或接口异常";
    } finally {
      nextRequest = performance.now() + priceDelayMs;
    }
  }

  return async (games, parent) => {
    const file = path.join(path.dirname(getPaths().dataPath), "price-cache.json");
    const prices = readCache(file, now());
    const updates = new Map(), partial = new Map();
    // Leave room for RPC, store art, rendering and delivery within the 90 s plugin run.
    const signal = AbortSignal.any([parent, AbortSignal.timeout(60_000)]);
    // Bound ITAD separately so even a stalled gateway leaves time for Steam.
    const primary = AbortSignal.any([signal, AbortSignal.timeout(itadBudgetMs)]);
    const wanted = games.filter(game => needsItad(prices.get(game.id), now()));
    try {
      await itad.read(wanted, primary, ({ id }, price) => {
        if (primary.aborted) return;
        if (validPrice(price)) save(id, { at: now(), source: "itad", price }, prices, updates);
        else partial.set(id, price);
      });
    } catch { parent.throwIfAborted(); }
    // Recheck Steam fallback prices after a short cooldown. Preserve their
    // original age even when ITAD is still missing the corresponding games.
    for (const { id } of wanted) {
      const row = prices.get(id);
      if (row?.source !== "steam") continue;
      const low = partial.get(id), price = row.price;
      save(id, { ...row, checkedAt: now(), price: price && {
        ...price, steamLow: low?.steamLow ?? price.steamLow, allLow: low?.allLow ?? price.allLow,
      } }, prices, updates);
    }
    const pending = wanted.map(game => game.id).filter(id => !prices.has(id));
    let problem;
    try {
      let failures = 0;
      for (let i = 0; i < pending.length; i += BATCH) {
        const ids = pending.slice(i, i + BATCH);
        const work = queue.then(() => batch(ids, prices, updates, partial, signal));
        queue = work.catch(() => {});
        const failure = await bounded(() => work, signal);
        if (failure) problem = failure;
        failures = failure ? failures + 1 : 0;
        if (failure === "限流" || failures >= 2) break;
      }
    } catch {
      parent.throwIfAborted();
      problem = "查询超时";
    }
    if (updates.size) {
      try {
        await withStoreLock(file, parent, () => {
          const merged = readCache(file, now());
          for (const [id, row] of updates) {
            const previous = merged.get(id);
            if (previous?.source === "itad" && row.source === "steam") continue;
            if (!previous || previous.at <= row.at || row.source === "itad" && previous.source !== "itad") merged.set(id, row);
          }
          atomicWriteJson(file, Object.fromEntries(merged));
        });
      } catch { parent.throwIfAborted(); }
    }
    for (const game of games) {
      const row = prices.get(game.id);
      game.price = row?.price;
      if (game.price && !row.source && partial.has(game.id)) game.price = { ...game.price, ...partial.get(game.id) };
    }
    if (!problem && games.some(game => game.price === undefined)) problem = "部分游戏未返回有效国区价格";
    return problem;
  };
}

// Accept only filenames from this app's validated StoreBrowse item. In
// particular, header and small_capsule often have *different* asset hashes.
function storeArt(id, assets) {
  const base = `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${id}/`;
  return [assets?.small_capsule, assets?.header].filter(file =>
    typeof file === "string" && /^(?:[a-f0-9]{32,64}\/)?(?:capsule_231x87|capsule_184x69|header)(?:_schinese)?\.(?:jpg|png|webp)$/i.test(file)
  ).map(file => base + file);
}

// Both rankings share at most ten apps. Keep usable disk art even when a
// worker stalls, the batch deadline wins, or a refresh yields invalid bytes.
async function loadValueCovers(games, cache, parent, timeoutMs) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
  for (const game of games) {
    for (const url of game.coverUrls) {
      const image = cache.peekGameCapsule?.(url);
      if (image) { game.gameImageDataUri = image; break; }
    }
  }
  // Start cold misses before refreshes. Give every game a first attempt
  // before trying alternate URLs; don't multiply the deadline by row count.
  const queue = [...games].sort((a, b) => Number(!!a.gameImageDataUri) - Number(!!b.gameImageDataUri));
  for (let round = 0; !signal.aborted; round++) {
    const pending = queue.filter(g => g.coverUrls[round] && (!round || !g.gameImageDataUri));
    if (!pending.length) break;
    await mapWithConcurrency(pending, 5, async game => {
      if (signal.aborted) return;
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      try {
        const image = await bounded(() => cache.getGameCapsuleDataUri(game.coverUrls[round], {
          signal: attempt, fallback: null, followRedirects: false,
        }), attempt);
        if (image) game.gameImageDataUri = image;
      } catch { /* Keep the cached image, or try the next candidate. */ }
    });
  }
  parent.throwIfAborted();
}

// An empty price_overview also occurs for delisted games. Verify free status
// separately and fetch the two rankings' localized capsule filenames in bulk.
// Only app IDs go to the store. A metadata outage must not lose known prices.
function createStoreReader({ now, fetchStoreItems = defaultFetchText, storeItemsTimeoutMs = 4000 }) {
  const recent = new Map();
  let retryAfter = 0;
  return async (games, ranked, parent) => {
    const missing = [];
    const apply = (game, info) => {
      game.free = !game.price && info.free;
      if (info.name) game.name = info.name;
      if (ranked.has(game)) game.coverUrls = info.art;
    };
    for (const game of games) {
      const hit = recent.get(game.id);
      // Later batches only checked free status. A newly ranked game still
      // needs its own asset lookup; keep known URLs if the store is down.
      if (hit && hit.expires > now()) {
        apply(game, hit);
        if (!ranked.has(game) || hit.art) continue;
      }
      if (ranked.has(game)) game.coverUrls = hit?.art;
      missing.push(game);
    }
    if (!missing.length || now() < retryAfter) return;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(storeItemsTimeoutMs)]);
    try {
      for (let i = 0; i < missing.length; i += BATCH) {
        const batch = new Map(missing.slice(i, i + BATCH).map(g => [g.id, g]));
        const input = { ids: [...batch.keys()].map(id => ({ appid: Number(id) })),
          context: { language: "schinese", country_code: "CN" }, data_request: { include_assets: i === 0 } };
        const url = `https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`;
        const raw = await bounded(() => fetchStoreItems(url, { signal, timeoutMs: storeItemsTimeoutMs, accept: "application/json" }), signal);
        const items = JSON.parse(raw)?.response?.store_items;
        if (!Array.isArray(items)) break;
        for (const item of items) {
          const id = normalizeAppId(item?.appid);
          const game = batch.get(id);
          if (!game || item.success !== 1 || item.item_type !== 0 || normalizeAppId(item.id) !== id) continue;
          const art = input.data_request.include_assets ? storeArt(id, item.assets) : null;
          const name = cleanText(item.name, 256);
          const info = { expires: now() + TTL, free: item.is_free === true, art,
            name: /\p{Script=Han}/u.test(name) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(name) ? name : null };
          recent.set(id, info);
          if (recent.size > 4096) recent.delete(recent.keys().next().value);
          apply(game, info);
        }
      }
    } catch (err) {
      // The caller distinguishes its own cancellation from the store budget.
      if (err?.status === 429) retryAfter = now() + 60_000;
    }
  };
}

function createPricing(ctx, options) {
  const itad = createItad(options);
  const readPrices = createPriceReader(itad, options);
  const readStore = createStoreReader(options);
  const duration = minutes => minutes ? options.formatDuration(minutes * 60_000) : "0 分钟";
  async function lookupPrice(input, parent) {
    const query = cleanText(input, 128);
    if (!query || (/^\d+$/.test(query) && !normalizeAppId(query))) return "用法 /steam 查价 <游戏名或 AppID>";
    const signal = AbortSignal.any([parent, AbortSignal.timeout(30_000)]);
    try {
      const game = await itad.findGame(query, signal);
      if (!game) return "暂未找到这款游戏，可改用英文名或 Steam AppID。";
      if (game.id) await readPrices([game], signal);
      if (validPrice(game.price)) return game;
    } catch { parent.throwIfAborted(); }
    return "暂时查不到这款游戏的 Steam 国区价格，请稍后再试。";
  }
  async function estimateLibrary(steamid, signal) {
    // Preserve the original worst-case 12s + 60s + 2s pre-render budget.
    const storeDeadline = AbortSignal.any([signal, AbortSignal.timeout(74_000)]);
    const library = await ownedGames(ctx, steamid, signal);
    signal.throwIfAborted();
    if (typeof library === "string") return library;
    const { games, partial } = library;
    const problem = await readPrices(games, signal);
    signal.throwIfAborted();
    const priced = games.filter(game => game.price?.initial > 0);
    const expensive = priced.sort((a, b) => b.price.initial - a.price.initial).slice(0, 5);
    const longest = games.filter(g => g.minutes).sort((a, b) => b.minutes - a.minutes).slice(0, 5);
    const ranked = new Set([...expensive, ...longest]);
    await readStore(new Set([...ranked, ...games.filter(g => !g.price)]), ranked, storeDeadline);
    signal.throwIfAborted();
    for (const game of ranked) {
      game.duration = duration(game.minutes);
      const art = game.coverUrls || [];
      const legacy = gameFields(game.id)?.gameImageUrl;
      const urls = new Set(art);
      if (legacy) urls.add(legacy);
      if (!art.length) urls.add(`https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${game.id}/header.jpg`);
      game.coverUrls = [...urls];
    }
    const free = games.filter(g => g.free || g.price?.initial === 0).length;
    const unpriced = games.length - priced.length - free;
    const sum = key => priced.length || !unpriced ? priced.reduce((n, g) => n + g.price[key], 0) : null;
    const lows = priced.map(game => game.price.steamLow).filter(value => value != null && validLow(value));
    const notices = [];
    if (partial) notices.push("Steam 返回的游戏列表不完整，仅统计可读取的游戏。");
    if (problem === "部分游戏未返回有效国区价格") notices.push(`${problem}，合计仅包含已查到的项目。`);
    else if (problem) notices.push(`Steam 商店${problem}，仅统计已查到的价格，请稍后再试。`);
    return {
      total: games.length, paid: priced.length, free, unpriced,
      lowCount: lows.length, steamLow: lows.length ? lows.reduce((sum, price) => sum + price, 0) : null,
      initial: sum("initial"), final: sum("final"), duration: duration(games.reduce((n, g) => n + g.minutes, 0)),
      expensive, longest, notices,
    };
  }
  return { estimateLibrary, lookupPrice };
}

module.exports = { createPricing, loadValueCovers };
