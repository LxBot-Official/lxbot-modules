"use strict";

const { bounded, defaultFetchText, HttpStatusError, mapWithConcurrency, normalizeAppId } = require("./steam_profile.cjs");

const USER_AGENT = "LxBot-Official/lxbot-modules/1.0 (https://github.com/LxBot-Official/lxbot-modules)";
const CONCURRENCY = 3;
const MAX_ENTRIES = 512;
const HOUR = 3600_000;
const RATE_LIMIT_MS = 60_000;

function displayInfo(titles, appId, nonSteam) {
  if (nonSteam || !appId) return null;
  return titles.get(normalizeAppId(appId));
}

function displayName(titles, appId, original, nonSteam) {
  const info = displayInfo(titles, appId, nonSteam);
  // Old polling snapshots may contain the former synthetic AppID label.
  const unnamed = !nonSteam && appId && (original === "一款 Steam 游戏" || original?.toLowerCase() === `appid ${appId}`);
  // Preserve a known client name if the store has no translation. For a
  // missing or synthetic title use Steam's verified original instead.
  if (info?.name) return info.name;
  if (unnamed) return info?.storeName || "一款 Steam 游戏";
  return original || (info?.storeName ?? original);
}

function displayCapsule(titles, appId, original, nonSteam) {
  return original && displayInfo(titles, appId, nonSteam)?.capsule || null;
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
  const storeName = cleanTitle(data.name);
  if (!storeName) throw new Error("Invalid Steam title");
  return { name: chineseTitle(storeName), storeName, capsule: storeCapsule(id, data) };
}

function cleanTitle(value) {
  if (typeof value !== "string" || value.length > 256 || /[<>\p{Cc}\p{Bidi_Control}]/u.test(value)) return;
  return value.trim() || undefined;
}

function chineseTitle(value) {
  const title = cleanTitle(value);
  if (title && /\p{Script=Han}/u.test(title) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(title)) return title;
}

// A single exact statement lookup, including aliases. The order of SPARQL
// bindings is unspecified, so rank the language and predicate together.
const LABEL = "http://www.w3.org/2000/01/rdf-schema#label";
const ALIAS = "http://www.w3.org/2004/02/skos/core#altLabel";
const PRIORITY = [
  [LABEL, "zh-cn"], [LABEL, "zh-hans"], [ALIAS, "zh-cn"], [ALIAS, "zh-hans"],
  [LABEL, "zh"], [ALIAS, "zh"], [LABEL, "zh-hant"], [LABEL, "zh-tw"], [LABEL, "zh-hk"],
];

async function wikidataTitle(id, json) {
  const query = `SELECT ?item ?p ?name WHERE {
    ?item wdt:P1733 "${id}" .
    VALUES ?p { rdfs:label skos:altLabel }
    ?item ?p ?name . FILTER(LANGMATCHES(LANG(?name), "zh"))
  } LIMIT 64`;
  const data = await json(`https://query.wikidata.org/sparql?${new URLSearchParams({ query, format: "json" })}`, 4500);
  const rows = data?.results?.bindings;
  if (!Array.isArray(rows)) throw new Error("Unexpected Wikidata response");
  if (!rows.length || new Set(rows.map(row => row?.item?.value)).size !== 1 ||
      !/^https?:\/\/www\.wikidata\.org\/entity\/Q[1-9]\d*$/.test(rows[0]?.item?.value)) return;
  for (const [predicate, lang] of PRIORITY) {
    const row = rows.find(r => r.p?.value === predicate && r.name?.["xml:lang"] === lang && chineseTitle(r.name.value));
    if (!row) continue;
    const title = row.name.value.trim();
    if (lang === "zh-cn" || lang === "zh-hans") return { name: title };
    // Generic zh and traditional labels may need conversion. Pass only plain
    // public title text, never wiki markup, and keep the label on failure.
    if (/^[\p{Script=Han}a-zA-Z0-9 ：:·，。！？、（）()\-]+$/u.test(title)) {
      const params = new URLSearchParams({ action: "parse", text: title, contentmodel: "wikitext", prop: "text",
        variant: "zh-cn", format: "json", formatversion: "2", disablelimitreport: "1" });
      try {
        const result = await json(`https://zh.wikipedia.org/w/api.php?${params}`, 4500);
        const converted = chineseTitle(/<p>([^<>]+)<\/p>/.exec(result?.parse?.text)?.[1].trim());
        if (converted) return { name: converted };
      } catch { /* Keep the unconverted title until the next retry. */ }
      return { name: title, retry: true };
    }
    return { name: title };
  }
}

function englishKey(value) {
  const title = cleanTitle(value);
  if (!title || !/\p{Script=Latin}/u.test(title) || /(?!\p{Script=Latin})\p{L}/u.test(title)) return;
  return title.replace(/[™®©]/g, "").normalize("NFKC").toLowerCase()
    .replace(/['‘’]/g, "").replace(/[\s\-‐‑‒–—_“”".,:!?()]+/gu, " ").trim();
}

async function bangumiTitle(storeName, json) {
  const key = englishKey(storeName);
  if (!key) return;
  const result = await json("https://api.bgm.tv/v0/search/subjects", 5000, { keyword: storeName, filter: { type: [4] } });
  if (!Array.isArray(result?.data)) throw new Error("Unexpected Bangumi response");
  for (const item of result.data) {
    if (item?.type !== 4 || englishKey(item.name) !== key) continue;
    const title = chineseTitle(item.name_cn);
    if (title) return /\bdemo$/.test(key) && !/demo|试玩|演示/i.test(title) ? `${title} Demo` : title;
  }
}

function createTitleResolver({ fetchStore = defaultFetchText, fetchTitle = globalThis.fetch, now = Date.now, titleTimeoutMs = 8000 } = {}) {
  // Per-plugin memory only. Cache by app, never by account, and never cache a
  // user's original game name as the fallback for another person.
  const cache = new Map();
  const pending = new Map();
  const cooldowns = new Map();

  function remember(id, info, ttl) {
    cache.delete(id);
    cache.set(id, { info, expires: now() + ttl });
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
    return info;
  }

  async function request(id, signal) {
    let failed = false;
    // Each source has a local limit within the shared batch deadline. Bound
    // both the HTTP call and the response body if a transport ignores abort.
    async function read(url, ms, body) {
      const host = new URL(url).hostname;
      if (now() < cooldowns.get(host)) throw new Error("Rate limited");
      const child = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
      try {
        return await bounded(async () => {
          if (host === "store.steampowered.com") {
            return fetchStore(url, { signal: child, timeoutMs: ms, accept: "application/json" });
          }
          const res = await fetchTitle(url, {
            method: body ? "POST" : "GET", redirect: "error", signal: child,
            headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
            body: body && JSON.stringify(body),
          });
          if (!res.ok) {
            res.body?.cancel().catch(() => {});
            throw new HttpStatusError(res.status);
          }
          return res.json();
        }, child);
      } catch (err) {
        if (err?.status === 429) cooldowns.set(host, now() + RATE_LIMIT_MS);
        throw err;
      }
    }

    // Only the ID goes to Wikidata. Bangumi may receive the public, ID-checked
    // store name, never a player's game text, account or rich presence.
    const url = `https://store.steampowered.com/api/appdetails?appids=${id}&l=schinese&cc=cn&filters=basic`;
    let info;
    try { info = storeInfo(id, await read(url, 3500)); } catch { failed = true; }
    if (!info?.name && !signal.aborted) {
      let wiki;
      try { wiki = await wikidataTitle(id, read); } catch { failed = true; }
      if (wiki?.name) {
        info = { ...info, name: wiki.name };
        if (wiki.retry) failed = true;
      } else if (info && !signal.aborted) {
        try { info.name = await bangumiTitle(info.storeName, read); } catch { failed = true; }
      }
    }
    const ttl = failed ? 15 * 60_000 : info?.name ? 7 * 24 * HOUR : 24 * HOUR;
    return remember(id, info || null, ttl);
  }

  async function lookup(id, signal, stopped) {
    while (!signal.aborted) {
      const hit = cache.get(id);
      if (hit && hit.expires > now()) return hit.info;
      if (pending.has(id)) return Promise.race([pending.get(id), stopped]);
      if (pending.size < CONCURRENCY) {
        const work = request(id, signal).finally(() => pending.delete(id));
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
    const ids = [...new Set(appIds.map(normalizeAppId).filter(Boolean))];
    if (!ids.length || parent?.aborted) return names;
    await boundedBatch(ids, CONCURRENCY, titleTimeoutMs, parent, async (id, signal, stopped) => {
      const info = await lookup(id, signal, stopped);
      if (info) names.set(id, info);
    });
    return names;
  }
  // Only public names associated with this AppID.
  resolveTitles.cachedName = id => {
    const hit = cache.get(normalizeAppId(id));
    const info = hit && hit.expires > now() ? hit.info : null;
    return info?.name || info?.storeName || null;
  };
  // Localized price queries can reuse an unambiguous, unexpired match.
  resolveTitles.cachedId = title => {
    let match = null;
    for (const [id, hit] of cache) {
      if (!hit.info?.name || hit.expires <= now() || hit.info.name !== title) continue;
      if (match) return null;
      match = id;
    }
    return match;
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

module.exports = { boundedBatch, createTitleResolver, displayEvent, displayName, displayCapsule, localizedCovers };
