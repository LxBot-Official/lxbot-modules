"use strict";

const REGION_CONFIG = {
  jp: {
    key: "jp",
    label: "日服",
    enLabel: "JAPAN",
    passingRank: 8,
    defaultLimit: 10,
    pageUrl: "https://maimai.sega.jp/kop8th/maimai/ranking/",
    jsonUrl: "https://maimai.sega.jp/kop8th/json/maimai/maimai_scoreattack_ranking.json",
  },
  intl: {
    key: "intl",
    label: "国际服",
    enLabel: "INTERNATIONAL",
    passingRank: 2,
    defaultLimit: 2,
    pageUrl: "https://maimai.sega.com/kop8th/maimai_itr_en/ranking/",
    jsonUrl: "https://maimai.sega.jp/kop8th/json/maimai_itr/maimai_scoreattack_ranking.json",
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
 * Parse raw score to integer scaled by 10,000 (e.g. "3029944" or "302.9944%" -> 3029944).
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
 * Format score difference against cutoff (e.g. -28 -> "-0.0028%", 0 -> "±0.0000%").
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

function normalizeUpdateTime(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  const match = text.match(/(\d{4}\/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}:\d{2})/);
  if (match) return match[1];
  const dateOnly = text.match(/(\d{4}\/\d{1,2}\/\d{1,2})/);
  if (dateOnly) return dateOnly[1];
  return text
    .replace(/\s*\(JST\)\s*$/i, "")
    .replace(/\s*更新\s*$/i, "")
    .replace(/^Updated\s+/i, "")
    .trim();
}

function normalizeEntry(raw, fallbackRank) {
  const rank = Number.parseInt(String(raw.rank ?? fallbackRank), 10);
  const scoreInt = parseScoreToInt(raw.score ?? raw.percent);
  const dxRaw = raw.subScore ?? raw.dxScore ?? raw.subPoint;
  const dxParsed =
    dxRaw !== undefined && dxRaw !== null && String(dxRaw).trim() !== ""
      ? Number.parseInt(String(dxRaw).replace(/,/g, "").trim(), 10)
      : null;

  if (!Number.isInteger(rank) || rank <= 0 || scoreInt === null) {
    return null;
  }

  return {
    rank,
    userName: String(raw.userName ?? raw.name ?? ""),
    scoreInt,
    scoreText: formatScorePercent(scoreInt),
    dxScore: Number.isFinite(dxParsed) ? dxParsed : null,
    recordDate: raw.recordDate ? String(raw.recordDate).trim() : "",
  };
}

function parseRankingJson(payload, region) {
  const cfg = REGION_CONFIG[region];
  if (!cfg) throw new Error(`Unknown region: ${region}`);
  const obj = typeof payload === "string" ? JSON.parse(payload) : payload;
  if (!obj || typeof obj !== "object") {
    throw new Error("官方榜单 JSON 格式异常");
  }

  const list = Array.isArray(obj.ranking)
    ? obj.ranking
    : Array.isArray(obj.rankingList)
      ? obj.rankingList
      : null;

  if (!list) {
    throw new Error("官方榜单 JSON 缺少 ranking 列表");
  }

  const entries = [];
  for (let i = 0; i < list.length; i++) {
    const normalized = normalizeEntry(list[i] || {}, i + 1);
    if (normalized) entries.push(normalized);
  }
  entries.sort((a, b) => a.rank - b.rank);

  if (entries.length === 0) {
    throw new Error("官方榜单暂无有效排名数据");
  }

  const rawUpdate =
    obj.update ||
    (obj.aggregateDate ? `${String(obj.aggregateDate).split(" ")[0]} 07:00:00` : "");

  return {
    region: cfg.key,
    label: cfg.label,
    enLabel: cfg.enLabel,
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
function parseRankingHtml(html, region) {
  const cfg = REGION_CONFIG[region];
  if (!cfg) throw new Error(`Unknown region: ${region}`);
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
    const normalized = normalizeEntry(
      {
        rank: stripTags(rankMatch[1]),
        // Preserve inner fullwidth characters in player name (only decode HTML entities)
        userName: decodeHtmlEntities(nameMatch[1].replace(/<[^>]*>/g, "")),
        score: stripTags(mainMatch[1]),
        subScore: subMatch ? stripTags(subMatch[1]) : null,
        recordDate: dateMatch ? stripTags(dateMatch[1]) : "",
      },
      entries.length + 1,
    );
    if (normalized) entries.push(normalized);
  }

  entries.sort((a, b) => a.rank - b.rank);
  if (entries.length === 0) {
    throw new Error("未能从页面 HTML 中解析到排名条目");
  }

  return {
    region: cfg.key,
    label: cfg.label,
    enLabel: cfg.enLabel,
    passingRank: cfg.passingRank,
    updatedAt: normalizeUpdateTime(rawUpdate),
    updatedAtRaw: rawUpdate,
    totalCount: entries.length,
    entries,
  };
}

function parseRankingData(raw, region) {
  if (raw && typeof raw === "object") {
    return parseRankingJson(raw, region);
  }
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("官方返回内容为空");
  if (text.startsWith("{") || text.startsWith("[")) {
    return parseRankingJson(text, region);
  }
  return parseRankingHtml(text, region);
}

/**
 * Slice top N entries and attach qualification status & cutoff delta info.
 */
function buildRegionView(parsed, limit) {
  const safeLimit = Math.max(1, Math.min(limit, parsed.entries.length));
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
      diffScoreText = formatScoreDiff(diffScoreInt);
      if (entry.dxScore !== null && cutoffEntry.dxScore !== null) {
        diffDxScore = entry.dxScore - cutoffEntry.dxScore;
      }
      if (diffScoreInt === 0 && diffDxScore !== null) {
        const dxSign = diffDxScore > 0 ? "+" : "";
        diffLabel = `±0.0000% (DX ${dxSign}${diffDxScore})`;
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
    region: parsed.region,
    label: parsed.label,
    enLabel: parsed.enLabel,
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

async function fetchRegionRanking(region, options = {}) {
  const cfg = REGION_CONFIG[region];
  if (!cfg) throw new Error(`Unknown region: ${region}`);

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const url = `${cfg.jsonUrl}?_=${Date.now()}`;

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
        Accept: "application/json, text/html;q=0.9, */*;q=0.8",
        "Cache-Control": "no-cache",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`官方接口返回 HTTP ${res.status}`);
    }
    const text = await res.text();
    return parseRankingData(text, region);
  } catch (err) {
    throw new Error(formatFetchError(err, timeoutMs), { cause: err });
  } finally {
    clearTimeout(timer);
    if (options.signal && onParentAbort) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

async function fetchAllRankings(options = {}) {
  const jpLimit = options.jpLimit ?? REGION_CONFIG.jp.defaultLimit;
  const intlLimit = options.intlLimit ?? REGION_CONFIG.intl.defaultLimit;

  const [jpRes, intlRes] = await Promise.allSettled([
    fetchRegionRanking("jp", options),
    fetchRegionRanking("intl", options),
  ]);

  const jp =
    jpRes.status === "fulfilled"
      ? buildRegionView(jpRes.value, jpLimit)
      : {
          region: "jp",
          label: REGION_CONFIG.jp.label,
          enLabel: REGION_CONFIG.jp.enLabel,
          passingRank: REGION_CONFIG.jp.passingRank,
          updatedAt: "",
          updatedAtRaw: "",
          totalCount: 0,
          limit: jpLimit,
          cutoffEntry: null,
          rows: [],
          error: jpRes.reason ? jpRes.reason.message : "日服数据拉取失败",
        };

  const intl =
    intlRes.status === "fulfilled"
      ? buildRegionView(intlRes.value, intlLimit)
      : {
          region: "intl",
          label: REGION_CONFIG.intl.label,
          enLabel: REGION_CONFIG.intl.enLabel,
          passingRank: REGION_CONFIG.intl.passingRank,
          updatedAt: "",
          updatedAtRaw: "",
          totalCount: 0,
          limit: intlLimit,
          cutoffEntry: null,
          rows: [],
          error: intlRes.reason ? intlRes.reason.message : "国际服数据拉取失败",
        };

  return { jp, intl };
}

module.exports = {
  REGION_CONFIG,
  DEFAULT_TIMEOUT_MS,
  decodeHtmlEntities,
  parseScoreToInt,
  formatScorePercent,
  formatScoreDiff,
  normalizeUpdateTime,
  parseRankingJson,
  parseRankingHtml,
  parseRankingData,
  buildRegionView,
  fetchRegionRanking,
  fetchAllRankings,
};
