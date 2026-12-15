"use strict";

const { defaultFetchText, mapWithConcurrency, normalizeAppId } = require("./steam_profile.cjs");

// Verified against both appHubAppName and appdetails.name on the CN store.
// https://store.steampowered.com/app/4150720/?cc=cn&l=schinese
// https://store.steampowered.com/app/2835570/?cc=cn&l=schinese
const verified = new Map([
  ["4150720", {
    name: "酒鬼女神的酒诡",
    capsule: "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4150720/aa8fc8fc919dfefefffa5cfc218bb30703ede66a/capsule_231x87_schinese.jpg?t=1796777147",
  }],
  ["2835570", {
    name: "恶魔轮盘",
    capsule: "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/2835570/capsule_231x87_schinese.jpg?t=1783085442",
  }],
]);
// For legacy snapshots lacking *both* a usable AppID and a Steam capsule.
// This exact match is local only. Never submit the observed game name.
const legacy = new Map([
  ["Drunken Goddess Reflux", "4150720"],
  ["Buckshot Roulette", "2835570"],
]);

// Only use these when a successful, ID-matched schinese response has no
// Chinese title. Only these verified aliases are eligible, keyed by AppID.
const aliases = new Map([
  ["367520", "空洞骑士"], // https://store.steampowered.com/app/367520/?l=schinese
  ["413150", "星露谷物语"], // https://zh.stardewvalleywiki.com/Stardew_Valley_Wiki
  ["105600", "泰拉瑞亚"], // https://zh.wikipedia.org/zh-cn/泰拉瑞亚
  ["570", "刀塔2"], // https://www.dota2.com.cn/ (DOTA2 - 刀塔)
  ["2379780", "小丑牌"], // https://zh.wikipedia.org/zh-cn/小丑牌_(电子游戏)
  ["620", "传送门2"], // https://zh.wikipedia.org/zh-cn/传送门2
  ["730", "反恐精英2"], // https://zh.wikipedia.org/zh-cn/反恐精英2
  ["1145360", "哈迪斯"], // https://zh.wikipedia.org/zh-cn/哈迪斯_(游戏)
]);

const CONCURRENCY = 3;
const MAX_ENTRIES = 512;
const HOUR = 3600_000;
const RETRY_MS = 60_000;

function displayInfo(titles, appId, original, nonSteam) {
  if (nonSteam || !original) return null;
  const id = appId || legacy.get(original);
  return titles.get(id) || verified.get(id);
}

function displayName(titles, appId, original, nonSteam) {
  const info = displayInfo(titles, appId, original, nonSteam);
  // Old polling snapshots may contain the former synthetic AppID label.
  const unnamed = !nonSteam && appId && (original === "一款 Steam 游戏" || original?.toLowerCase() === `appid ${appId}`);
  return info?.name || (unnamed ? info?.storeName || "一款 Steam 游戏" : original);
}

function displayCapsule(titles, appId, original, nonSteam) {
  return displayInfo(titles, appId, original, nonSteam)?.capsule || null;
}

function displayEvent(event, names) {
  return {
    ...event,
    gameName: displayName(names, event.appId, event.gameName, event.isNonSteam),
    prevGame: displayName(names, event.prevAppId, event.prevGame, event.prevIsNonSteam),
  };
}

// Match the language variant in the actual filename, never in the query
// string. Use only a Steam HTTPS asset in the requested app's own directory.
// 231x87 and 184x69 fit the card; use a Chinese header if neither exists.
function storeCapsule(id, data) {
  for (const raw of [data.capsule_image, data.capsule_imagev5, data.header_image]) {
    if (typeof raw !== "string" || raw.length > 1024 || !URL.canParse(raw)) continue;
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^(?:[a-z0-9-]+\.)+steamstatic\.com$/.test(url.hostname)) continue;
    const match = /^\/(?:store_item_assets\/)?steam\/apps\/(\d+)\/(?:[a-f0-9]{32,64}\/)?(?:capsule_231x87|capsule_184x69|header)_schinese\.(?:jpg|png|webp)$/i.exec(url.pathname);
    if (match?.[1] === id) return url.href;
  }
  return null;
}

function storeInfo(id, raw) {
  const item = JSON.parse(raw)?.[id];
  const data = item?.data;
  if (item?.success !== true || normalizeAppId(data?.steam_appid) !== id || typeof data.name !== "string") {
    throw new Error("Unexpected Steam appdetails response");
  }
  const name = data.name.trim();
  if (!name || name.length > 256 || /[<>\p{Cc}\p{Bidi_Control}]/u.test(name)) return null;
  // Steam falls back to the original language for unlocalized app names.
  const localized = /\p{Script=Han}/u.test(name) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(name);
  const title = localized ? name : aliases.get(id);
  const capsule = storeCapsule(id, data);
  // An untranslated store title can fill a blank, but must never replace
  // an already known name from the client.
  return { name: title, storeName: name, capsule };
}

function createTitleResolver({ fetchStore = defaultFetchText, now = Date.now, titleTimeoutMs = 3500 } = {}) {
  // Per-plugin memory only. Cache by app, never by account, and never cache a
  // user's original game name as the fallback for another person.
  const cache = new Map();
  const pending = new Map();
  let cooldown = 0;

  function remember(id, info, ttl) {
    cache.delete(id);
    cache.set(id, { info, expires: now() + ttl });
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
    return info;
  }

  async function request(id, signal, stopped) {
    const url = `https://store.steampowered.com/api/appdetails?appids=${id}&l=schinese&cc=cn&filters=basic`;
    try {
      const raw = await Promise.race([
        fetchStore(url, { signal, timeoutMs: titleTimeoutMs, accept: "application/json" }),
        stopped,
      ]);
      signal.throwIfAborted();
      const info = storeInfo(id, raw);
      return remember(id, info, info ? 24 * HOUR : 6 * HOUR);
    } catch (err) {
      if (err?.status === 429) cooldown = now() + RETRY_MS;
      return remember(id, null, RETRY_MS);
    }
  }

  async function lookup(id, signal, stopped) {
    while (!signal.aborted) {
      const hit = cache.get(id);
      if (hit && hit.expires > now()) return hit.info;
      if (pending.has(id)) return Promise.race([pending.get(id), stopped]);
      if (now() < cooldown) return null;
      if (pending.size < CONCURRENCY) {
        const work = request(id, signal, stopped).finally(() => pending.delete(id));
        pending.set(id, work);
        return work;
      }
      // Other status requests and notifications share the same three slots.
      await Promise.race([...pending.values(), stopped]);
    }
    return null;
  }

  // One deadline for the full batch, including queueing. A stalled lookup
  // cannot delay fallback indefinitely even if the transport ignores abort.
  async function resolveTitles(appIds, parent, names = new Map()) {
    const ids = [...new Set(appIds.map(normalizeAppId).filter(id => id && !verified.has(id)))];
    if (!ids.length || parent?.aborted) return names;
    await boundedBatch(ids, CONCURRENCY, titleTimeoutMs, parent, async (id, signal, stopped) => {
      const info = await lookup(id, signal, stopped);
      if (info) names.set(id, info);
    });
    return names;
  }
  // Only ID-verified store titles. Never use another player's game text.
  resolveTitles.cachedName = id => {
    const hit = cache.get(id);
    const info = verified.get(id) || (hit && hit.expires > now() ? hit.info : null);
    return info?.name || info?.storeName || null;
  };
  return resolveTitles;
}

async function boundedBatch(items, limit, timeoutMs, parent, worker) {
  if (!items.length || parent?.aborted) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const { promise: stopped, resolve } = Promise.withResolvers();
  const stop = () => resolve(null);
  signal.addEventListener("abort", stop, { once: true });
  try {
    await mapWithConcurrency(items, limit, item => signal.aborted ? null : worker(item, signal, stopped));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

async function localizedCovers(urls, imageCache, parent, timeoutMs = 3000, concurrency = CONCURRENCY) {
  const covers = new Map();
  const unique = [...new Set(urls.filter(Boolean))];
  // The existing cache hashes the whole URL. A fresh English capsule must
  // never suppress a request for a different localized Steam asset.
  await boundedBatch(unique, concurrency, timeoutMs, parent, async (url, signal, stopped) => {
    try {
      const image = await Promise.race([
        imageCache.getGameCapsuleDataUri(url, { signal, fallback: null }), stopped,
      ]);
      if (image) covers.set(url, image);
    } catch {
      // Missing, invalid or timed-out images use the original URL in the caller.
    }
  });
  parent?.throwIfAborted();
  return covers;
}

function knownTitleId(title) {
  for (const [id, name] of aliases) if (name === title) return id;
  for (const [id, info] of verified) if (info.name === title) return id;
  return null;
}

module.exports = { knownTitleId, boundedBatch, createTitleResolver, displayEvent, displayName, displayCapsule, localizedCovers };
