"use strict";

const REGION_CONFIG = {
  jp: {
    key: "jp",
    game: "maimai",
    label: "日服",
    enLabel: "JAPAN",
    passingRank: 8,
    defaultLimit: 10,
    scoreMode: "percent",
    pageUrl: "https://maimai.sega.jp/kop8th/maimai/ranking/",
    jsonUrl: "https://maimai.sega.jp/kop8th/json/maimai/maimai_scoreattack_ranking.json",
  },
  intl: {
    key: "intl",
    game: "maimai",
    label: "国际服",
    enLabel: "INTERNATIONAL",
    passingRank: 2,
    defaultLimit: 2,
    scoreMode: "percent",
    pageUrl: "https://maimai.sega.com/kop8th/maimai_itr_en/ranking/",
    jsonUrl: "https://maimai.sega.jp/kop8th/json/maimai_itr/maimai_scoreattack_ranking.json",
  },
};

const GAME_CONFIG = {
  maimai: {
    key: "maimai",
    label: "maimai DX",
    cnLabel: "舞萌 DX",
    scoreMode: "percent",
    subLabel: "DX",
    regions: REGION_CONFIG,
  },
  ongeki: {
    key: "ongeki",
    label: "ONGEKI",
    cnLabel: "音击",
    scoreMode: "point",
    subLabel: "P-SCORE",
    regions: {
      jp: {
        key: "jp",
        game: "ongeki",
        label: "日服",
        enLabel: "JAPAN",
        passingRank: 8,
        defaultLimit: 10,
        scoreMode: "point",
        subLabel: "P-SCORE",
        pageUrl: "https://maimai.sega.jp/kop8th/ongeki/ranking/",
        jsonUrl: "https://maimai.sega.jp/kop8th/json/ongeki/eventId1601051701.json",
      },
    },
  },
  chunithm: {
    key: "chunithm",
    label: "CHUNITHM",
    cnLabel: "中二节奏",
    scoreMode: "point",
    subLabel: null,
    regions: {
      jp: {
        key: "jp",
        game: "chunithm",
        label: "日服",
        enLabel: "JAPAN",
        passingRank: 8,
        defaultLimit: 10,
        scoreMode: "point",
        subLabel: null,
        pageUrl: "https://maimai.sega.jp/kop8th/chunithm/ranking/",
        infoUrl: "https://maimai.sega.jp/kop8th/chunithm/",
        netUrl: "https://new.chunithm-net.com/",
        jsonUrls: [
          "https://maimai.sega.jp/kop8th/json/chunithm/chunithm_ranking.json",
        ],
      },
      intl: {
        key: "intl",
        game: "chunithm",
        label: "国际服",
        enLabel: "INTERNATIONAL",
        passingRank: 2,
        defaultLimit: 2,
        scoreMode: "point",
        subLabel: null,
        pageUrl: "https://maimai.sega.com/kop8th/chunithm_itr_en/ranking/",
        infoUrl: "https://maimai.sega.com/kop8th/chunithm_itr_en/",
        netUrl: "https://chunithm-net-eng.com/mobile/",
        jsonUrls: [
          "https://maimai.sega.jp/kop8th/json/chunithm_itr/chunithm_ranking.json",
        ],
      },
    },
  },
};

const DEFAULT_TIMEOUT_MS = 15_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const HTML_NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function getRegionConfig(game, region) {
  const gameCfg = GAME_CONFIG[game];
  if (!gameCfg) throw new Error(`Unknown game: ${game}`);
  const cfg = gameCfg.regions[region];
  if (!cfg) throw new Error(`Unknown region ${region} for game ${game}`);
  return cfg;
}

function decodeHtmlEntities(str) {
  return String(str ?? "").replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (match, body) => {
      if (body.startsWith("#x") || body.startsWith("#X")) {
        const cp = Number.parseInt(body.slice(2), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (body.startsWith("#")) {
        const cp = Number.parseInt(body.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, body)
        ? HTML_NAMED_ENTITIES[body]
        : match;
    },
  );
}

function stripTags(html) {
  return decodeHtmlEntities(String(html ?? "").replace(/<[^>]*>/g, "")).trim();
}

/**
 * Parse raw maimai score to integer scaled by 10,000 (e.g. "3029944" or "302.9944%" -> 3029944).
 */
function parseScoreToInt(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;

  if (text.includes(".") || text.endsWith("%")) {
    const cleaned = text.replace(/%/g, "").replace(/,/g, "").trim();
    const match = cleaned.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
    if (!match) return null;
    const sign = match[1] === "-" ? -1 : 1;
    const whole = Number.parseInt(match[2], 10);
    const fracStr = (match[3] || "").padEnd(4, "0").slice(0, 4);
    const frac = Number.parseInt(fracStr, 10);
    return sign * (whole * 10000 + frac);
  }

  const cleaned = text.replace(/,/g, "");
  if (!/^[+-]?\d+$/.test(cleaned)) return null;
  const n = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Parse integer point score (e.g. 4040000 or "6,059,993 " -> 4040000 / 6059993).
 */
function parsePointToInt(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/,/g, "").trim();
  if (!/^[+-]?\d+$/.test(cleaned)) return null;
  const n = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Format scaled integer score (e.g. 3029944 -> "302.9944%").
 */
function formatScorePercent(scoreInt) {
  if (!Number.isFinite(scoreInt)) return "-";
  const sign = scoreInt < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(scoreInt));
  const whole = Math.floor(abs / 10000);
  const frac = String(abs % 10000).padStart(4, "0");
  return `${sign}${whole}.${frac}%`;
}

/**
 * Format integer point score with commas (e.g. 4040000 -> "4,040,000").
 */
function formatPointScore(pointInt) {
  if (!Number.isFinite(pointInt)) return "-";
  const trunc = Math.trunc(pointInt);
  const sign = trunc < 0 ? "-" : "";
  const abs = Math.abs(trunc).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${abs}`;
}

/**
 * Format maimai score difference against cutoff (e.g. -28 -> "-0.0028%", 0 -> "±0.0000%").
 */
function formatScoreDiff(diffInt) {
  if (!Number.isFinite(diffInt)) return "";
  const trunc = Math.trunc(diffInt);
  if (trunc === 0) return "±0.0000%";
  const sign = trunc > 0 ? "+" : "-";
  const abs = Math.abs(trunc);
  const whole = Math.floor(abs / 10000);
  const frac = String(abs % 10000).padStart(4, "0");
  return `${sign}${whole}.${frac}%`;
}

/**
 * Format integer point difference against cutoff (e.g. -38 -> "-38", 0 -> "±0").
 */
function formatPointDiff(diffInt) {
  if (!Number.isFinite(diffInt)) return "";
  const trunc = Math.trunc(diffInt);
  if (trunc === 0) return "±0";
  const sign = trunc > 0 ? "+" : "-";
  const abs = Math.abs(trunc).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${abs}`;
}

function normalizeUpdateTime(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  // Support both YYYY/MM/DD and YYYY-MM-DD (ONGEKI aggregateDate uses hyphens)
  const match = text.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (match) {
    const [, y, m, d, hh, mm, ss] = match;
    return `${y}/${m.padStart(2, "0")}/${d.padStart(2, "0")} ${hh.padStart(2, "0")}:${mm}:${ss || "00"}`;
  }
  const dateOnly = text.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    return `${y}/${m.padStart(2, "0")}/${d.padStart(2, "0")}`;
  }
  return text
    .replace(/\s*\(JST\)\s*$/i, "")
    .replace(/\s*更新\s*$/i, "")
    .replace(/^Updated\s+/i, "")
    .trim();
}

function normalizeEntry(raw, fallbackRank, scoreMode = "percent") {
  const rank = Number.parseInt(String(raw.rank ?? fallbackRank), 10);
  const isPoint = scoreMode === "point";
  const scoreInt = isPoint
    ? parsePointToInt(raw.point ?? raw.score)
    : parseScoreToInt(raw.score ?? raw.percent);
  const subRaw = raw.subScore ?? raw.dxScore ?? raw.subPoint;
  const subParsed =
    subRaw !== undefined && subRaw !== null && String(subRaw).trim() !== ""
      ? Number.parseInt(String(subRaw).replace(/,/g, "").trim(), 10)
      : null;

  if (!Number.isInteger(rank) || rank <= 0 || scoreInt === null) {
    return null;
  }

  const recordDate = raw.recordDate ?? raw.date ?? raw.updateDate ?? "";
  return {
    rank,
    userName: String(raw.userName ?? raw.name ?? ""),
    scoreInt,
    scoreText: isPoint ? formatPointScore(scoreInt) : formatScorePercent(scoreInt),
    dxScore: Number.isFinite(subParsed) ? subParsed : null,
    subScore: Number.isFinite(subParsed) ? subParsed : null,
    recordDate: String(recordDate || "").trim(),
  };
}

function parseRankingJson(payload, region, game = "maimai") {
  const cfg = getRegionConfig(game, region);
  const obj = typeof payload === "string" ? JSON.parse(payload) : payload;
  if (!obj || typeof obj !== "object") {
    throw new Error("官方榜单 JSON 格式异常");
  }

  const list = Array.isArray(obj)
    ? obj
    : Array.isArray(obj.ranking)
      ? obj.ranking
      : Array.isArray(obj.rankingList)
        ? obj.rankingList
        : null;

  if (!list) {
    throw new Error("官方榜单 JSON 缺少 ranking 列表");
  }

  const entries = [];
  for (let i = 0; i < list.length; i++) {
    const normalized = normalizeEntry(list[i] || {}, i + 1, cfg.scoreMode);
    if (normalized) entries.push(normalized);
  }
  entries.sort((a, b) => a.rank - b.rank);

  if (entries.length === 0) {
    throw new Error("官方榜单暂无有效排名数据");
  }

  let rawUpdate = "";
  if (!Array.isArray(obj)) {
    if (obj.update) {
      rawUpdate = obj.update;
    } else if (obj.aggregateDate) {
      // KOP 8th ONGEKI JSON provides aggregateDate like "2026-12-21 04:00:00",
      // while the official page prints `${aggregateDate.split(" ")[0]} 07:00:00 更新`.
      // Preserve the exact aggregateDate timestamp if present; fall back to 07:00:00 when date-only.
      const agg = String(obj.aggregateDate).trim();
      rawUpdate = /\d{1,2}:\d{2}/.test(agg) ? agg : `${agg.split(" ")[0]} 07:00:00`;
    }
  }

  return {
    game: cfg.game,
    region: cfg.key,
    label: cfg.label,
    enLabel: cfg.enLabel,
    scoreMode: cfg.scoreMode,
    subLabel: cfg.subLabel ?? (cfg.game === "maimai" ? "DX" : null),
    passingRank: cfg.passingRank,
    updatedAt: normalizeUpdateTime(rawUpdate),
    updatedAtRaw: String(rawUpdate || "").trim(),
    totalCount: entries.length,
    entries,
  };
}

/**
 * Fallback / compatibility HTML parser for rendered official KOP 8th ranking pages.
 */
function parseRankingHtml(html, region, game = "maimai") {
  const cfg = getRegionConfig(game, region);
  const source = String(html ?? "");

  const updateMatch = source.match(/<div[^>]*class=["'][^"']*\bupdatatext\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const rawUpdate = updateMatch ? stripTags(updateMatch[1]) : "";

  const entries = [];
  const liRegex = /<li[^>]*class=["'][^"']*\blayout-ranking-list\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
  let liMatch;
  while ((liMatch = liRegex.exec(source)) !== null) {
    const inner = liMatch[1];
    const rankMatch = inner.match(/<span[^>]*class=["'][^"']*\brank\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const nameMatch = inner.match(/<span[^>]*class=["'][^"']*\bname\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const mainMatch = inner.match(/<span[^>]*class=["'][^"']*\bpoint-main\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const subMatch = inner.match(/<span[^>]*class=["'][^"']*\bpoint-sub\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const dateMatch = inner.match(/<span[^>]*class=["'][^"']*\bdate\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);

    if (!rankMatch || !nameMatch || !mainMatch) continue;
    const scoreRaw = stripTags(mainMatch[1]);
    const normalized = normalizeEntry(
      {
        rank: stripTags(rankMatch[1]),
        userName: decodeHtmlEntities(nameMatch[1].replace(/<[^>]*>/g, "")),
        score: cfg.scoreMode === "percent" ? scoreRaw : undefined,
        point: cfg.scoreMode === "point" ? scoreRaw : undefined,
        subScore: subMatch ? stripTags(subMatch[1]) : null,
        recordDate: dateMatch ? stripTags(dateMatch[1]) : "",
      },
      entries.length + 1,
      cfg.scoreMode,
    );
    if (normalized) entries.push(normalized);
  }

  entries.sort((a, b) => a.rank - b.rank);
  if (entries.length === 0) {
    throw new Error("未能从页面 HTML 中解析到排名条目");
  }

  return {
    game: cfg.game,
    region: cfg.key,
    label: cfg.label,
    enLabel: cfg.enLabel,
    scoreMode: cfg.scoreMode,
    subLabel: cfg.subLabel ?? (cfg.game === "maimai" ? "DX" : null),
    passingRank: cfg.passingRank,
    updatedAt: normalizeUpdateTime(rawUpdate),
    updatedAtRaw: rawUpdate,
    totalCount: entries.length,
    entries,
  };
}

/**
 * Parse embedded static ranking JSON inside Nuxt JS chunks (used by KOP 7th CHUNITHM final results,
 * e.g. `JSON.parse('[{"rank":"1","name":"...","point":"6,059,993 ","date":"..."},...]')`).
 */
function parseRankingNuxtChunk(jsText, region, game = "chunithm") {
  const source = String(jsText ?? "");
  const match = source.match(/JSON\.parse\(\s*(['"])(\[\s*\{[\s\S]*?"rank"[\s\S]*?\}\s*\])\1\s*\)/);
  if (!match) return null;
  let unescaped = match[2];
  if (match[1] === "'") {
    unescaped = unescaped.replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  } else {
    unescaped = unescaped.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  const arr = JSON.parse(unescaped);
  return parseRankingJson(arr, region, game);
}

function parseRankingData(raw, region, game = "maimai") {
  if (raw && typeof raw === "object") {
    return parseRankingJson(raw, region, game);
  }
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("官方返回内容为空");
  if (text.startsWith("{") || text.startsWith("[")) {
    return parseRankingJson(text, region, game);
  }
  return parseRankingHtml(text, region, game);
}

/**
 * Slice top N entries and attach qualification status & cutoff delta info.
 */
function buildRegionView(parsed, limit) {
  const safeLimit = Math.max(1, Math.min(limit, parsed.entries.length));
  const scoreMode = parsed.scoreMode || "percent";
  const subLabel = parsed.subLabel !== undefined ? parsed.subLabel : (parsed.game === "ongeki" ? "P-SCORE" : "DX");
  const cutoffEntry =
    parsed.entries.find((item) => item.rank === parsed.passingRank) ||
    parsed.entries[parsed.passingRank - 1] ||
    null;

  const rows = parsed.entries.slice(0, safeLimit).map((entry) => {
    const qualified = entry.rank <= parsed.passingRank;
    let diffScoreInt = null;
    let diffScoreText = "";
    let diffDxScore = null;
    let diffLabel = "";

    if (!qualified && cutoffEntry) {
      diffScoreInt = entry.scoreInt - cutoffEntry.scoreInt;
      diffScoreText = scoreMode === "point"
        ? formatPointDiff(diffScoreInt)
        : formatScoreDiff(diffScoreInt);

      const entrySub = entry.subScore ?? entry.dxScore;
      const cutoffSub = cutoffEntry.subScore ?? cutoffEntry.dxScore;
      if (entrySub !== null && entrySub !== undefined && cutoffSub !== null && cutoffSub !== undefined) {
        diffDxScore = entrySub - cutoffSub;
      }

      if (diffScoreInt === 0 && diffDxScore !== null && subLabel) {
        const subSign = diffDxScore > 0 ? "+" : "";
        const tag = subLabel === "P-SCORE" ? "P" : subLabel;
        diffLabel = scoreMode === "point"
          ? `同分 (${tag} ${subSign}${diffDxScore})`
          : `±0.0000% (${tag} ${subSign}${diffDxScore})`;
      } else {
        diffLabel = diffScoreText;
      }
    }

    return {
      ...entry,
      qualified,
      diffScoreInt,
      diffScoreText,
      diffDxScore,
      diffLabel,
    };
  });

  return {
    game: parsed.game || "maimai",
    region: parsed.region,
    label: parsed.label,
    enLabel: parsed.enLabel,
    scoreMode,
    subLabel,
    passingRank: parsed.passingRank,
    updatedAt: parsed.updatedAt,
    updatedAtRaw: parsed.updatedAtRaw,
    totalCount: parsed.totalCount,
    limit: safeLimit,
    cutoffEntry,
    rows,
    error: null,
  };
}

function formatFetchError(err, timeoutMs) {
  if (!err) return "未知网络错误";
  if (err.name === "TimeoutError" || err.name === "AbortError") {
    return `请求超时 (${Math.round(timeoutMs / 1000)}s)`;
  }
  const msg = String(err.message || err);
  if (/fetch failed/i.test(msg)) {
    const causeMsg = err.cause && err.cause.message ? ` (${err.cause.message})` : "";
    return `网络连接失败${causeMsg}`;
  }
  return msg.length > 80 ? `${msg.slice(0, 77)}...` : msg;
}

async function fetchTextWithTimeout(url, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), timeoutMs);

  let onParentAbort = null;
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      throw new DOMException("Aborted", "AbortError");
    }
    onParentAbort = () => controller.abort(options.signal.reason);
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: options.accept || "application/json, text/html;q=0.9, */*;q=0.8",
        "Cache-Control": "no-cache",
      },
      signal: controller.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
    if (options.signal && onParentAbort) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

async function fetchRegionRanking(region, options = {}) {
  const game = options.game || "maimai";
  const cfg = getRegionConfig(game, region);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

  if (game === "chunithm") {
    return fetchChunithmRegionRanking(region, options);
  }

  const url = `${cfg.jsonUrl}?_=${Date.now()}`;
  try {
    const res = await fetchTextWithTimeout(url, options);
    if (!res.ok) {
      throw new Error(`官方接口返回 HTTP ${res.status}`);
    }
    return parseRankingData(res.text, region, game);
  } catch (err) {
    throw new Error(formatFetchError(err, timeoutMs), { cause: err });
  }
}

/**
 * Probe official KOP 8th CHUNITHM public ranking endpoints:
 * 1) Try official ranking HTML page (`https://maimai.sega.jp/kop8th/chunithm/ranking/`
 *    or `https://maimai.sega.com/kop8th/chunithm_itr_en/ranking/`):
 *    - If 200 and SSR HTML contains `.layout-ranking-list`, parse HTML directly.
 *    - If 200 and Nuxt app entry chunk lists a static ranking chunk (like KOP 7th),
 *      extract embedded `JSON.parse('[...]')` ranking data.
 * 2) If page is 404 (currently unpublished during/just after qualifying), mark as
 *    `UNPUBLISHED` so caller returns a clear, factual status notice with CHUNITHM-NET links.
 */
async function fetchChunithmRegionRanking(region, options = {}) {
  const cfg = getRegionConfig("chunithm", region);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

  try {
    const pageRes = await fetchTextWithTimeout(cfg.pageUrl, {
      ...options,
      accept: "text/html, application/json;q=0.9, */*;q=0.8",
    });

    if (pageRes.ok) {
      const trimmed = pageRes.text.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        return parseRankingJson(trimmed, region, "chunithm");
      }
      if (/\blayout-ranking-list\b/i.test(trimmed)) {
        return parseRankingHtml(trimmed, region, "chunithm");
      }
      // Check if Nuxt static page references a ranking chunk (KOP 7th style)
      const origin = new URL(cfg.pageUrl).origin;
      const entryMatch = trimmed.match(/src=["'](\/kop8th\/_nuxt\/[A-Za-z0-9_.-]+\.js)["']/);
      if (entryMatch) {
        const entryRes = await fetchTextWithTimeout(`${origin}${entryMatch[1]}`, options);
        if (entryRes.ok) {
          const routeKey = region === "intl" ? "chunithm_itr_en/ranking" : "chunithm/ranking";
          const routeIdx = entryRes.text.indexOf(`"${routeKey}"`) !== -1
            ? entryRes.text.indexOf(`"${routeKey}"`)
            : entryRes.text.indexOf(`"/${routeKey}"`);
          if (routeIdx >= 0) {
            const windowStr = entryRes.text.slice(routeIdx, routeIdx + 320);
            const impMatch = windowStr.match(/import\(["']\.\/([A-Za-z0-9_.-]+\.js)["']\)/);
            if (impMatch) {
              const chunkUrl = `${origin}/kop8th/_nuxt/${impMatch[1]}`;
              const chunkRes = await fetchTextWithTimeout(chunkUrl, options);
              if (chunkRes.ok) {
                const direct = parseRankingNuxtChunk(chunkRes.text, region, "chunithm");
                if (direct) return direct;
                // KOP 7th INTL split the static array into one imported data chunk
                const subImports = [...chunkRes.text.matchAll(/import\{[^}]*\}from["']\.\/([A-Za-z0-9_.-]+\.js)["']/g)]
                  .map((m) => m[1]);
                for (const subFile of subImports.slice(0, 6)) {
                  const subRes = await fetchTextWithTimeout(`${origin}/kop8th/_nuxt/${subFile}`, options);
                  if (subRes.ok) {
                    const parsed = parseRankingNuxtChunk(subRes.text, region, "chunithm");
                    if (parsed) return parsed;
                  }
                }
              }
            }
          }
        }
      }
    }

    if (pageRes.status === 404 || pageRes.status === 403 || pageRes.ok) {
      const err = new Error("SEGA 官网暂未公开 CHUNITHM 预选排名页（当前仅 CHUNITHM-NET 登录后可见）");
      err.code = "UNPUBLISHED";
      throw err;
    }

    throw new Error(`官方页面返回 HTTP ${pageRes.status}`);
  } catch (err) {
    if (err && err.code === "UNPUBLISHED") throw err;
    throw new Error(formatFetchError(err, timeoutMs), { cause: err });
  }
}

function makeErrorSection(cfg, limit, err, fallbackMsg) {
  return {
    game: cfg.game,
    region: cfg.key,
    label: cfg.label,
    enLabel: cfg.enLabel,
    scoreMode: cfg.scoreMode,
    subLabel: cfg.subLabel ?? (cfg.game === "maimai" ? "DX" : null),
    passingRank: cfg.passingRank,
    updatedAt: "",
    updatedAtRaw: "",
    totalCount: 0,
    limit,
    cutoffEntry: null,
    rows: [],
    error: err ? err.message : fallbackMsg,
    errorCode: err && err.code ? err.code : null,
  };
}

async function fetchAllRankings(options = {}) {
  const jpLimit = options.jpLimit ?? REGION_CONFIG.jp.defaultLimit;
  const intlLimit = options.intlLimit ?? REGION_CONFIG.intl.defaultLimit;

  const [jpRes, intlRes] = await Promise.allSettled([
    fetchRegionRanking("jp", { ...options, game: "maimai" }),
    fetchRegionRanking("intl", { ...options, game: "maimai" }),
  ]);

  const jp =
    jpRes.status === "fulfilled"
      ? buildRegionView(jpRes.value, jpLimit)
      : makeErrorSection(REGION_CONFIG.jp, jpLimit, jpRes.reason, "日服数据拉取失败");

  const intl =
    intlRes.status === "fulfilled"
      ? buildRegionView(intlRes.value, intlLimit)
      : makeErrorSection(REGION_CONFIG.intl, intlLimit, intlRes.reason, "国际服数据拉取失败");

  return { game: "maimai", jp, intl };
}

async function fetchOngekiRanking(options = {}) {
  const cfg = GAME_CONFIG.ongeki.regions.jp;
  const limit = options.limit ?? options.jpLimit ?? cfg.defaultLimit;
  const res = await Promise.allSettled([
    fetchRegionRanking("jp", { ...options, game: "ongeki" }),
  ]);
  const jp =
    res[0].status === "fulfilled"
      ? buildRegionView(res[0].value, limit)
      : makeErrorSection(cfg, limit, res[0].reason, "音击日服数据拉取失败");
  return { game: "ongeki", jp };
}

async function fetchChunithmRankings(options = {}) {
  const regions = Array.isArray(options.regions) && options.regions.length
    ? options.regions
    : ["jp", "intl"];
  const jpCfg = GAME_CONFIG.chunithm.regions.jp;
  const intlCfg = GAME_CONFIG.chunithm.regions.intl;
  const jpLimit = options.jpLimit ?? jpCfg.defaultLimit;
  const intlLimit = options.intlLimit ?? intlCfg.defaultLimit;

  const result = { game: "chunithm", jp: null, intl: null };
  const tasks = [];
  if (regions.includes("jp")) {
    tasks.push(
      fetchRegionRanking("jp", { ...options, game: "chunithm" })
        .then((val) => { result.jp = buildRegionView(val, jpLimit); })
        .catch((err) => { result.jp = makeErrorSection(jpCfg, jpLimit, err, "中二日服数据拉取失败"); }),
    );
  }
  if (regions.includes("intl")) {
    tasks.push(
      fetchRegionRanking("intl", { ...options, game: "chunithm" })
        .then((val) => { result.intl = buildRegionView(val, intlLimit); })
        .catch((err) => { result.intl = makeErrorSection(intlCfg, intlLimit, err, "中二国际服数据拉取失败"); }),
    );
  }
  await Promise.all(tasks);
  return result;
}

module.exports = {
  REGION_CONFIG,
  GAME_CONFIG,
  DEFAULT_TIMEOUT_MS,
  getRegionConfig,
  decodeHtmlEntities,
  parseScoreToInt,
  parsePointToInt,
  formatScorePercent,
  formatPointScore,
  formatScoreDiff,
  formatPointDiff,
  normalizeUpdateTime,
  parseRankingJson,
  parseRankingHtml,
  parseRankingNuxtChunk,
  parseRankingData,
  buildRegionView,
  fetchRegionRanking,
  fetchAllRankings,
  fetchOngekiRanking,
  fetchChunithmRankings,
};
