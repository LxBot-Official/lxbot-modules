"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { h } = require("@lxbot/plugin-sdk");
const {
  DEFAULT_OUT_DIR,
  DEFAULT_DURATION_SEC,
  MIN_DURATION_SEC,
  MAX_DURATION_SEC,
  transcodeToVoiceMp3,
  cleanupCacheDir,
} = require("./audio.cjs");
const {
  UserRangeError,
  TrackUnavailableError,
  isNeteaseTrialDuration,
  formatTimeSec,
  createMusicClient,
} = require("./sources.cjs");

const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const SEARCH_CACHE_MAX_SIZE = 30;
const LIST_CACHE_TTL_MS = 5 * 60 * 1000;
const LIST_CACHE_MAX_SIZE = 20;
const LIST_CACHE_FILENAME = "list-cache.json";
const MAX_INDEX = 10;
const LIST_DISPLAY_COUNT = 5;
const AUTO_CANDIDATE_ATTEMPTS = 3;

const PURE_INDEX_RE = /^(?:[1-9]|10)$/;
const LIST_HEADER_RE =
  /(?:🎵\s*)?「([^」\n]{1,120})」(?:搜索结果|点歌候选)\s*[（(]([^）)\n]{1,40})[）)]\s*[：:]/;
const INVISIBLE_CHARS_RE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;
const MENTION_SEP_RE = /[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff]/;
const LEADING_SHORT_ID_TAG_RE =
  /^(?:[\s\u2005\u00a0\u3000]*)?(?:[(（\[【]#[A-Za-z0-9_-]{2,16}[)）\]】]|#[A-Za-z0-9_-]{2,16})(?=[\s\u2005\u00a0\u3000]+|$)/;

const USAGE_TEXT = [
  "🎵 点歌用法：",
  "/点歌 <歌名或歌手> — 搜歌并发送完整曲目语音气泡（最长 10 分钟；备用源提供 30 秒试听）",
  "/点歌 列表 <关键词> 或 /点歌 <关键词> --list — 查看前 5 首候选",
  "引用列表消息回复序号（如 2，或 2 -s 0:45）或发 /点歌 <序号> — 快捷点播列表曲目",
  "/点歌 <关键词> -n <序号> — 点播指定搜索结果的第几首（1~10）",
  "可选参数：-s <起始时间，如 45 或 1:05>  -d <时长 5~600秒，默认全曲>  -f/--full  --source <auto|bili|163|itunes|deezer>",
  "网易云点歌：--source 163 / netease / wy / 网易云（如 /点歌 起风了 --source 163）",
  "别名：/song、/music",
].join("\n");

function parseStartTime(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  const text = String(raw).trim().toLowerCase();
  if (!text) return 0;

  // Plain seconds: "45", "45s", "45秒"
  let match = text.match(/^(\d+(?:\.\d+)?)\s*(?:s|秒)?$/);
  if (match) {
    const val = Number(match[1]);
    return Number.isFinite(val) && val >= 0 ? Math.floor(val) : null;
  }

  // mm:ss or hh:mm:ss
  match = text.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
  if (match) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    const c = match[3] !== undefined ? Number(match[3]) : null;
    if (c !== null) {
      if (b >= 60 || c >= 60) return null;
      return a * 3600 + b * 60 + c;
    }
    if (b >= 60) return null;
    return a * 60 + b;
  }

  // "1m05s", "1分5秒", "2分"
  match = text.match(/^(\d+)\s*(?:m|分)\s*(?:(\d+)\s*(?:s|秒)?)?$/);
  if (match) {
    const mins = Number(match[1]);
    const secs = match[2] !== undefined ? Number(match[2]) : 0;
    if (secs >= 60) return null;
    return mins * 60 + secs;
  }

  return null;
}

function normalizeSourceOption(raw) {
  if (raw === undefined || raw === null || raw === "") return "auto";
  const val = String(raw).trim().toLowerCase();
  if (val === "auto" || val === "自动") return "auto";
  if (val === "bili" || val === "bilibili" || val === "b站") return "bili";
  if (
    val === "netease" ||
    val === "163" ||
    val === "wy" ||
    val === "网易云" ||
    val === "网易云音乐"
  ) {
    return "netease";
  }
  if (val === "itunes" || val === "apple" || val === "applemusic") return "itunes";
  if (val === "deezer") return "deezer";
  return null;
}

function parseQueryIntent(rawQuery, options) {
  const trimmed = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (!trimmed) {
    return { mode: "help", keyword: "" };
  }
  if (!options.list && /^(?:help|帮助|\?)$/i.test(trimmed)) {
    return { mode: "help", keyword: "" };
  }
  if (options.list) {
    if (/^(?:列表|list)$/i.test(trimmed)) {
      return { mode: "list_empty", keyword: "" };
    }
    const stripped = trimmed.replace(/^(?:列表|list)\s+/i, "").trim();
    return stripped ? { mode: "list", keyword: stripped } : { mode: "list_empty", keyword: "" };
  }
  if (/^(?:列表|list)$/i.test(trimmed)) {
    return { mode: "list_empty", keyword: "" };
  }
  const listMatch = trimmed.match(/^(?:列表|list)\s+(.+)$/i);
  if (listMatch) {
    return { mode: "list", keyword: listMatch[1].trim() };
  }
  return { mode: "play", keyword: trimmed };
}

function normalizeFullwidthDigitsAndSpaces(str) {
  return String(str ?? "")
    .replace(INVISIBLE_CHARS_RE, " ")
    .replace(/\u3000/g, " ")
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xff10 + 0x30));
}

function stripLeadingMentions(rawText, mentions = [], extraNames = []) {
  let text = String(rawText ?? "")
    .replace(/^[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+/, "")
    .replace(/[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+$/, "");
  if (!text) return "";

  const nameSet = new Set();
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (!m || typeof m !== "object") continue;
      for (const field of [m.memberNickname, m.nickname, m.displayName, m.userId]) {
        if (typeof field === "string" && field.trim()) {
          nameSet.add(field.trim());
        }
      }
    }
  }
  if (Array.isArray(extraNames)) {
    for (const rawName of extraNames) {
      if (typeof rawName === "string" && rawName.trim()) {
        nameSet.add(rawName.trim());
      }
    }
  }
  const knownNames = Array.from(nameSet).sort((a, b) => b.length - a.length);

  const trimStartClean = (s) =>
    s.replace(/^[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+/, "");

  let changed = true;
  while (changed && text) {
    changed = false;
    text = trimStartClean(text);
    if (!text) break;

    // Discord / angle-bracket mention: <@12345> or <@!12345>
    const discordMatch = text.match(
      /^<@!?\d+>(?:[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+|$)/
    );
    if (discordMatch) {
      text = trimStartClean(text.slice(discordMatch[0].length));
      changed = true;
      continue;
    }

    // QQ / OneBot XML or CQ-code mention: <at user_id="..."/> or [CQ:at,qq=...]
    const structuredMatch = text.match(
      /^(?:<at\b[^>]*\/?>|\[CQ:at,[^\]]+\])(?:[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+|$)/i
    );
    if (structuredMatch) {
      text = trimStartClean(text.slice(structuredMatch[0].length));
      changed = true;
      continue;
    }

    if (text.startsWith("@") || text.startsWith("＠")) {
      const afterAt = text.slice(1);
      let matchedKnown = false;
      for (const name of knownNames) {
        if (!afterAt.startsWith(name)) continue;
        let rest = afterAt.slice(name.length);
        // Strip optional short-id suffix like (#A4FB), [#A4FB], #A4FB
        const tagMatch = rest.match(LEADING_SHORT_ID_TAG_RE);
        if (tagMatch) {
          rest = rest.slice(tagMatch[0].length);
        }
        const cleanedRest = trimStartClean(rest);
        if (
          rest.length === 0 ||
          MENTION_SEP_RE.test(rest[0]) ||
          Boolean(tagMatch) ||
          Boolean(parseReplySelection(cleanedRest))
        ) {
          text = cleanedRest;
          changed = true;
          matchedKnown = true;
          break;
        }
      }
      if (matchedKnown) continue;

      const genericMatch = text.match(
        /^[@＠][^\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+(?:[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+|$)/
      );
      if (genericMatch) {
        let rest = trimStartClean(text.slice(genericMatch[0].length));
        const tagMatch = rest.match(LEADING_SHORT_ID_TAG_RE);
        if (tagMatch) {
          rest = trimStartClean(rest.slice(tagMatch[0].length));
        }
        text = rest;
        changed = true;
        continue;
      }
    }
  }

  return text
    .replace(/^[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+/, "")
    .replace(/[\s\u2005\u00a0\u3000\u200b-\u200f\u2060\ufeff\u00ad]+$/, "");
}

function parseReplySelection(rawText) {
  const text = normalizeFullwidthDigitsAndSpaces(rawText).trim();
  if (!text || text.startsWith("/")) return null;

  const tokens = text.split(/\s+/).filter(Boolean);
  if (!tokens.length || !PURE_INDEX_RE.test(tokens[0])) {
    return null;
  }

  const index = Number(tokens[0]);
  let rawStart;
  let rawDuration;
  let full = false;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "-s" || tok === "--start") {
      if (i + 1 >= tokens.length) {
        return { matched: true, error: "起始时间参数 -s 后面缺少时间值哦，例如：2 -s 0:45" };
      }
      rawStart = tokens[++i];
      continue;
    }
    if (tok.startsWith("--start=")) {
      rawStart = tok.slice("--start=".length);
      if (!rawStart) {
        return { matched: true, error: "起始时间参数 --start 缺少时间值哦，例如：2 --start=0:45" };
      }
      continue;
    }
    if (tok === "-d" || tok === "--duration") {
      if (i + 1 >= tokens.length) {
        return { matched: true, error: "时长参数 -d 后面缺少秒数哦，例如：2 -d 30" };
      }
      rawDuration = tokens[++i];
      continue;
    }
    if (tok.startsWith("--duration=")) {
      rawDuration = tok.slice("--duration=".length);
      if (!rawDuration) {
        return { matched: true, error: "时长参数 --duration 缺少秒数哦，例如：2 --duration=30" };
      }
      continue;
    }
    if (tok === "-f" || tok === "--full") {
      full = true;
      continue;
    }
    // Any unrecognized text means this is regular chat (e.g. "2 个人", "2 首都不错"), pass through
    return null;
  }

  const startSec = parseStartTime(rawStart);
  if (startSec === null) {
    return { matched: true, error: "起始时间格式不对哦，支持秒数（如 -s 45）或分秒（如 -s 1:05）" };
  }

  let durationSec = DEFAULT_DURATION_SEC;
  if (rawDuration !== undefined) {
    if (!/^\d+$/.test(rawDuration)) {
      return {
        matched: true,
        error: `QQ 语音气泡时长请设为 ${MIN_DURATION_SEC}~${MAX_DURATION_SEC} 秒（不填则默认播放全曲）哦～`,
      };
    }
    const parsedDur = Number(rawDuration);
    if (!Number.isInteger(parsedDur) || parsedDur < MIN_DURATION_SEC || parsedDur > MAX_DURATION_SEC) {
      return {
        matched: true,
        error: `QQ 语音气泡时长请设为 ${MIN_DURATION_SEC}~${MAX_DURATION_SEC} 秒（不填则默认播放全曲）哦～`,
      };
    }
    durationSec = parsedDur;
  }

  return {
    matched: true,
    index,
    startSec,
    durationSec,
    full,
  };
}

function collectMessageIds(rawValues) {
  const ids = [];
  const add = (val) => {
    const trimmed = String(val).trim();
    if (trimmed && !ids.includes(trimmed)) ids.push(trimmed);
  };
  for (const raw of rawValues) {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      add(raw);
      continue;
    }
    if (typeof raw === "string" && raw.trim()) {
      const trimmed = raw.trim();
      add(trimmed);
      if (trimmed.includes(",")) {
        for (const part of trimmed.split(",")) {
          add(part);
        }
      }
    }
  }
  return ids;
}

function getReplyMessageIds(replyTo) {
  if (!replyTo || typeof replyTo !== "object") return [];
  return collectMessageIds([
    replyTo.platformMessageId,
    replyTo.messageId,
    replyTo.id,
    replyTo.refIdx,
  ]);
}

function getReceiptMessageIds(receipt) {
  if (!receipt || typeof receipt !== "object") return [];
  return collectMessageIds([
    receipt.messageId,
    receipt.platformMessageId,
    receipt.refIdx,
    receipt.id,
  ]);
}

function extractListHeaderInfo(replyText) {
  if (typeof replyText !== "string" || !replyText.trim()) return null;
  const match = replyText.match(LIST_HEADER_RE);
  if (match) {
    return {
      matched: true,
      keyword: match[1].trim(),
      sourceLabel: match[2].trim(),
    };
  }
  if (/(?:点歌候选|搜索结果)/.test(replyText) && /(?:^|\n)\s*1\.\s+\S+/.test(replyText)) {
    return { matched: true, keyword: null, sourceLabel: null };
  }
  return null;
}

function parseListItemsFromText(replyText) {
  if (typeof replyText !== "string" || !replyText.trim()) return [];
  const items = [];
  for (const line of replyText.split(/\r?\n/)) {
    const m = line.match(/^\s*([1-9]|10)\.\s+(.+?)\s*$/);
    if (!m) continue;
    const index = Number(m[1]);
    let label = m[2].trim();
    label = label.replace(/\s*\((?:VIP试听|VIP|试听)\)\s*$/i, "");
    label = label.replace(/\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s*$/, "").trim();
    if (label) {
      items.push({ index, label });
    }
  }
  return items;
}

function sourceLabelToPref(sourceLabel) {
  const s = String(sourceLabel || "").trim().toLowerCase();
  if (!s) return "auto";
  if (s.includes("b站") || s.includes("bili")) return "bili";
  if (s.includes("网易云") || s.includes("netease") || s.includes("163") || s === "wy") {
    return "netease";
  }
  if (s.includes("apple") || s.includes("itunes")) return "itunes";
  if (s.includes("deezer")) return "deezer";
  return "auto";
}

function matchTrackByQuotedLabel(tracks, quotedLabel) {
  if (!Array.isArray(tracks) || !tracks.length || !quotedLabel) return null;
  const cleanQuoted = String(quotedLabel).replace(/…+$/, "").trim().toLowerCase();
  if (!cleanQuoted) return null;

  for (const track of tracks) {
    const formatted = formatTrackLabel(track, 38).replace(/…+$/, "").trim().toLowerCase();
    const rawTitle = String(track.title || "").trim().toLowerCase();
    if (
      formatted === cleanQuoted ||
      (cleanQuoted.length >= 4 && (formatted.startsWith(cleanQuoted) || cleanQuoted.startsWith(formatted))) ||
      (cleanQuoted.length >= 4 && rawTitle.startsWith(cleanQuoted))
    ) {
      return track;
    }
  }
  return null;
}

function hasDisqualifyingAttachments(session) {
  if (!session) return false;
  if (session.nativeShare) return true;
  if (Array.isArray(session.images) && session.images.some((img) => !img?.quoted)) return true;
  if (Array.isArray(session.files) && session.files.some((file) => !file?.quoted)) return true;
  return false;
}

function truncateText(text, maxLen = 48) {
  const chars = Array.from(String(text || "").trim());
  if (chars.length <= maxLen) return chars.join("");
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join("")}…`;
}

function formatTrackLabel(track, maxTitleLen = 46) {
  const title = truncateText(track.title, maxTitleLen);
  const artist = String(track.artist || "").trim();
  if (!artist || title.toLowerCase().includes(artist.toLowerCase())) {
    return title;
  }
  return `${title} - ${truncateText(artist, 20)}`;
}

function formatListReply(keyword, sourceLabel, tracks) {
  const shown = tracks.slice(0, LIST_DISPLAY_COUNT);
  const lines = [`🎵 「${keyword}」搜索结果（${sourceLabel}）：`];
  shown.forEach((track, i) => {
    const dur = track.durationSec > 0 ? ` [${formatTimeSec(track.durationSec)}]` : "";
    let tag = "";
    if (track.source === "netease" && track.isVip) {
      tag = " (VIP试听)";
    } else if (track.isPreview) {
      tag = " (试听)";
    }
    lines.push(`${i + 1}. ${formatTrackLabel(track, 38)}${dur}${tag}`);
  });
  lines.push("💡 直接引用回复序号（如 2，或 2 -s 0:45）或发 /点歌 序号 即可播放");
  return lines.join("\n");
}

function formatNowPlaying(track, clipInfo) {
  const titleLine = `🎵 ${formatTrackLabel(track, 48)}`;
  const startSec = Math.max(0, Math.round(clipInfo.actualStartSec || 0));
  const clipDur = Math.max(1, Math.round(clipInfo.durationSec || 0));
  const endSec = startSec + clipDur;
  const totalSec = Math.round(clipInfo.totalDurationSec || track.durationSec || 0);
  const totalPart = totalSec > 0 ? ` / 全长 ${formatTimeSec(totalSec)}` : "";

  let rangePart;
  if (clipInfo.isVipTrial) {
    rangePart = `${clipDur}秒试听（VIP 试听片段）${totalPart}`;
  } else if (clipInfo.isPreview) {
    rangePart = `${clipDur}秒试听${totalPart}`;
  } else if (totalSec > 0 && startSec === 0 && clipDur >= totalSec - 2) {
    rangePart = `完整 ${formatTimeSec(clipDur)}`;
  } else {
    rangePart = `片段 ${formatTimeSec(startSec)}–${formatTimeSec(endSec)}${totalPart}`;
  }

  return `${titleLine}\n⏱️ ${rangePart} · 来源: ${track.sourceLabel}`;
}

function apply(ctx, config = {}) {
  const logger = ctx.logger("music");
  const outDir = config.outDir || process.env.MUSIC_OUT_DIR || DEFAULT_OUT_DIR;
  const client = config.client || createMusicClient({ fetchImpl: config.fetchImpl });
  const transcoder = config.transcoder || transcodeToVoiceMp3;
  const now = typeof config.now === "function" ? config.now : () => Date.now();
  const listCacheTtlMs = Number.isFinite(config.listCacheTtlMs)
    ? config.listCacheTtlMs
    : LIST_CACHE_TTL_MS;
  const listCacheMaxSize = Number.isFinite(config.listCacheMaxSize)
    ? Math.max(1, Math.floor(config.listCacheMaxSize))
    : LIST_CACHE_MAX_SIZE;
  const persistListCache = config.persistListCache !== false;
  const listCachePath = path.join(outDir, LIST_CACHE_FILENAME);

  const searchCache = new Map();
  const listByMessageId = new Map();
  const recentLists = [];
  let latestList = null;

  function loadPersistedListCache() {
    if (!persistListCache) return;
    try {
      if (!fs.existsSync(listCachePath)) return;
      const raw = fs.readFileSync(listCachePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.entries)) return;
      const currentNow = now();
      for (const item of parsed.entries.slice(-listCacheMaxSize)) {
        if (
          !item ||
          typeof item.query !== "string" ||
          !Array.isArray(item.items) ||
          !item.items.length ||
          !Number.isFinite(item.createdAt)
        ) {
          continue;
        }
        // Skip stale entries from a different clock epoch
        if (item.createdAt > currentNow + 60_000) continue;
        const ids = collectMessageIds([
          ...(Array.isArray(item.messageIds) ? item.messageIds : []),
          item.messageId,
        ]);
        const entry = {
          items: item.items,
          query: item.query,
          source: item.source || "bili",
          sourceLabel: item.sourceLabel || "B站",
          messageId: ids[0] || null,
          messageIds: ids,
          createdAt: item.createdAt,
        };
        recentLists.push(entry);
        latestList = entry;
        for (const id of ids) {
          listByMessageId.set(id, entry);
        }
      }
    } catch {
      // Ignore corrupt or unreadable cache file
    }
  }

  function savePersistedListCache() {
    if (!persistListCache) return;
    try {
      fs.mkdirSync(outDir, { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        entries: recentLists.slice(-listCacheMaxSize).map((e) => ({
          items: e.items,
          query: e.query,
          source: e.source,
          sourceLabel: e.sourceLabel,
          messageId: e.messageId,
          messageIds: e.messageIds,
          createdAt: e.createdAt,
        })),
      });
      const tmpPath = path.join(outDir, `.${LIST_CACHE_FILENAME}.tmp`);
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, listCachePath);
    } catch {
      // Non-fatal persistence error
    }
  }

  loadPersistedListCache();

  ctx.on("dispose", () => {
    searchCache.clear();
    listByMessageId.clear();
    recentLists.length = 0;
    latestList = null;
  });

  function getCachedSearch(key) {
    const entry = searchCache.get(key);
    if (!entry) return null;
    if (now() > entry.expiresAt) {
      searchCache.delete(key);
      return null;
    }
    return entry.value;
  }

  function setCachedSearch(key, value) {
    if (searchCache.size >= SEARCH_CACHE_MAX_SIZE) {
      const oldestKey = searchCache.keys().next().value;
      if (oldestKey !== undefined) searchCache.delete(oldestKey);
    }
    searchCache.set(key, { value, expiresAt: now() + SEARCH_CACHE_TTL_MS });
  }

  function isListExpired(entry) {
    if (!entry) return true;
    return now() - entry.createdAt > listCacheTtlMs;
  }

  function recordListCache({ items, query, source, sourceLabel, messageId, messageIds }) {
    const ids = collectMessageIds([...(Array.isArray(messageIds) ? messageIds : []), messageId]);
    const entry = {
      items,
      query,
      source,
      sourceLabel,
      messageId: ids[0] || null,
      messageIds: ids,
      createdAt: now(),
    };
    latestList = entry;
    recentLists.push(entry);
    for (const id of ids) {
      if (listByMessageId.has(id)) {
        listByMessageId.delete(id);
      }
      listByMessageId.set(id, entry);
    }
    while (recentLists.length > listCacheMaxSize) {
      const evicted = recentLists.shift();
      if (evicted && Array.isArray(evicted.messageIds)) {
        for (const oldId of evicted.messageIds) {
          if (listByMessageId.get(oldId) === evicted) {
            listByMessageId.delete(oldId);
          }
        }
      }
    }
    savePersistedListCache();
    return entry;
  }

  function resolveReplyList(replyTo) {
    if (!replyTo || typeof replyTo !== "object") return null;

    const replyText =
      typeof replyTo.text === "string" && replyTo.text.trim()
        ? replyTo.text
        : typeof replyTo.content === "string" && replyTo.content.trim()
          ? replyTo.content
          : typeof replyTo.rawContent === "string"
            ? replyTo.rawContent
            : "";
    const parsedItems = parseListItemsFromText(replyText);

    // 1. Exact match by messageId (platformMessageId / messageId / id / refIdx)
    const replyIds = getReplyMessageIds(replyTo);
    for (const id of replyIds) {
      const entry = listByMessageId.get(id);
      if (entry) {
        return {
          matched: true,
          expired: isListExpired(entry),
          needsRefetch: false,
          entry,
          keyword: entry.query,
          sourceLabel: entry.sourceLabel,
          parsedItems,
        };
      }
    }

    // 2. Text-feature match (do not block on replyTo.self === false/undefined because QQ reply
    //    metadata may not mark quoted bot messages as self: true or match send receipt IDs)
    const headerInfo = extractListHeaderInfo(replyText);
    if (!headerInfo) {
      return null;
    }

    if (headerInfo.keyword) {
      const targetKey = headerInfo.keyword.toLowerCase();
      const targetSource = String(headerInfo.sourceLabel || "").toLowerCase();
      const candidates = [];
      if (latestList) candidates.push(latestList);
      for (let i = recentLists.length - 1; i >= 0; i--) {
        if (recentLists[i] !== latestList) candidates.push(recentLists[i]);
      }

      const matching = candidates.filter((e) => e.query.toLowerCase() === targetKey);
      // Prefer unexpired entry (and matching sourceLabel when available)
      const freshExact = matching.find(
        (e) =>
          !isListExpired(e) &&
          (!targetSource || String(e.sourceLabel || "").toLowerCase() === targetSource)
      );
      if (freshExact) {
        return {
          matched: true,
          expired: false,
          needsRefetch: false,
          entry: freshExact,
          keyword: freshExact.query,
          sourceLabel: headerInfo.sourceLabel || freshExact.sourceLabel,
          parsedItems,
        };
      }
      const freshAny = matching.find((e) => !isListExpired(e));
      if (freshAny) {
        return {
          matched: true,
          expired: false,
          needsRefetch: false,
          entry: freshAny,
          keyword: freshAny.query,
          sourceLabel: headerInfo.sourceLabel || freshAny.sourceLabel,
          parsedItems,
        };
      }
      // If we have a cached entry for this keyword and it expired, inform user
      if (matching.length) {
        const expiredEntry = matching[0];
        return {
          matched: true,
          expired: true,
          needsRefetch: false,
          entry: expiredEntry,
          keyword: expiredEntry.query,
          sourceLabel: headerInfo.sourceLabel || expiredEntry.sourceLabel,
          parsedItems,
        };
      }
      // Valid list header quoted, but cache was cold/evicted (e.g. after hot reload): refetch gracefully
      return {
        matched: true,
        expired: false,
        needsRefetch: true,
        entry: null,
        keyword: headerInfo.keyword,
        sourceLabel: headerInfo.sourceLabel,
        parsedItems,
      };
    }

    if (latestList) {
      return {
        matched: true,
        expired: isListExpired(latestList),
        needsRefetch: false,
        entry: latestList,
        keyword: latestList.query,
        sourceLabel: latestList.sourceLabel,
        parsedItems,
      };
    }

    return {
      matched: true,
      expired: true,
      needsRefetch: false,
      entry: null,
      keyword: null,
      sourceLabel: null,
      parsedItems,
    };
  }

  async function searchWithFallback(keyword, sourcePref, { limit = MAX_INDEX, signal, skipCache = false } = {}) {
    const cacheKey = `${sourcePref}:${keyword.toLowerCase()}`;
    if (!skipCache) {
      const cached = getCachedSearch(cacheKey);
      if (cached) return cached;
    }

    const order = client.getSourceOrder(sourcePref);
    let lastError = null;
    for (const sourceName of order) {
      try {
        const tracks = await client.searchBySource(sourceName, keyword, { limit, signal });
        if (tracks && tracks.length) {
          const result = { sourceName, sourceLabel: tracks[0].sourceLabel, tracks };
          setCachedSearch(cacheKey, result);
          return result;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
        logger.warn(`search failed on ${sourceName}:`, err?.message || err);
      }
    }

    if (lastError) {
      const wrapped = new Error(`音源搜索失败：${lastError.message}`);
      wrapped.isSearchError = true;
      throw wrapped;
    }
    return null;
  }

  async function prepareTrackVoice(track, { startSec, durationSec, signal }) {
    let downloadResult;
    try {
      downloadResult = await client.downloadTrack(track, {
        startSec,
        durationSec,
        tempDir: outDir,
        signal,
      });
      const encoded = await transcoder({
        inputPath: downloadResult.rawPath,
        outDir,
        trimOffsetSec: downloadResult.trimOffsetSec,
        durationSec,
        signal,
      });
      cleanupCacheDir(outDir, { keepFile: encoded.outputPath });
      let isVipTrial = Boolean(downloadResult.isVipTrial);
      let isPreview = Boolean(downloadResult.isPreview);
      if (
        track.source === "netease" &&
        !isVipTrial &&
        isNeteaseTrialDuration(encoded.inputDurationSec, track.durationSec)
      ) {
        isVipTrial = true;
        isPreview = true;
      }
      return {
        outputPath: encoded.outputPath,
        durationSec: encoded.durationSec,
        totalDurationSec: isVipTrial
          ? track.durationSec || downloadResult.totalDurationSec || encoded.inputDurationSec
          : downloadResult.totalDurationSec || track.durationSec || encoded.inputDurationSec,
        actualStartSec: downloadResult.actualStartSec,
        isPreview,
        isVipTrial,
      };
    } finally {
      if (downloadResult?.rawPath) {
        fs.rmSync(downloadResult.rawPath, { force: true });
      }
    }
  }

  async function playSelectedTrack(session, track, { index, startSec, durationSec, signal }) {
    try {
      const clip = await prepareTrackVoice(track, { startSec, durationSec, signal });
      await session.send(formatNowPlaying(track, clip));
      return h.audio(clip.outputPath, { voice: true });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof UserRangeError) {
        return `${err.message}，换个更靠前的 -s 起始时间再试试吧～`;
      }
      if (err instanceof TrackUnavailableError) {
        return `第 ${index} 首「${truncateText(track.title, 26)}」${err.message}～`;
      }
      logger.error("selected track prepare failed:", err);
      const hint =
        track.source === "netease"
          ? "可改用默认 B 站源或选列表其他版本"
          : "可以换个序号或加 --source 163 / --source itunes 试试";
      return `第 ${index} 首「${truncateText(track.title, 26)}」暂时没拉到可用音频，${hint}～`;
    }
  }

  ctx
    .command("点歌 [query:text]", "点歌并发送语音气泡", { permission: "all" })
    .alias("song", "music")
    .option("list", "-l --list", { description: "只展示搜索列表（前5首）" })
    .option("index", "-n --index <index:posint>", { description: "选择搜索结果序号（1-10）" })
    .option("start", "-s --start <start:string>", { description: "起始时间（秒或 mm:ss）" })
    .option("duration", "-d --duration <duration:posint>", { description: "语音时长（5-600秒，默认全曲）" })
    .option("full", "-f --full", { description: "播放完整曲目（默认）" })
    .option("source", "--source <source:string>", { description: "指定音源（auto/bili/163/itunes/deezer）" })
    .usage("/点歌 <歌名/歌手|序号> [-n 序号] [-l|--list] [-s 起始时间] [-d 时长秒数] [-f|--full] [--source 163]")
    .action(async ({ session, options }, query) => {
      const intent = parseQueryIntent(query, options);
      if (intent.mode === "help") {
        return USAGE_TEXT;
      }
      if (intent.mode === "list_empty") {
        return "请在「列表」后面加上想搜的歌名，例如：/点歌 列表 晴天";
      }

      const sourcePref = normalizeSourceOption(options.source);
      if (!sourcePref) {
        return "不支持的音源参数哦，可选值：auto、bili、163（网易云）、itunes、deezer";
      }

      if (options.index !== undefined && (options.index < 1 || options.index > MAX_INDEX)) {
        return `选曲序号 -n 请填写 1 到 ${MAX_INDEX} 之间的整数哦～`;
      }

      const startSec = parseStartTime(options.start);
      if (startSec === null) {
        return "起始时间格式不对哦，支持秒数（如 -s 45）或分秒（如 -s 1:05）";
      }

      let durationSec = DEFAULT_DURATION_SEC;
      if (options.duration !== undefined) {
        if (options.duration < MIN_DURATION_SEC || options.duration > MAX_DURATION_SEC) {
          return `QQ 语音气泡时长请设为 ${MIN_DURATION_SEC}~${MAX_DURATION_SEC} 秒（不填则默认播放全曲）哦～`;
        }
        durationSec = options.duration;
      }

      const { keyword } = intent;
      const signal = session.signal;

      // List mode
      if (intent.mode === "list") {
        try {
          const found = await searchWithFallback(keyword, sourcePref, { limit: MAX_INDEX, signal });
          if (!found || !found.tracks.length) {
            return `没搜到「${keyword}」相关的歌，换个歌名或加上歌手名再试试吧～`;
          }
          const shown = found.tracks.slice(0, LIST_DISPLAY_COUNT);
          const listText = formatListReply(keyword, found.sourceLabel, shown, sourcePref);
          const receipt = await session.send(listText);
          if (receipt?.status !== "failed") {
            const receiptIds = getReceiptMessageIds(receipt);
            recordListCache({
              items: shown,
              query: keyword,
              source: found.sourceName,
              sourceLabel: found.sourceLabel,
              messageId: receiptIds[0] || null,
              messageIds: receiptIds,
            });
          }
          return;
        } catch (err) {
          if (signal?.aborted) throw err;
          logger.error("list search failed:", err);
          return `搜歌暂时开小差了（${err?.message || "网络超时"}），稍后再试一下吧～`;
        }
      }

      // Quick pick from latest unexpired list: /点歌 <1~10> [-s ...] [-d ...]
      if (
        options.index === undefined &&
        options.source === undefined &&
        PURE_INDEX_RE.test(keyword) &&
        latestList &&
        !isListExpired(latestList)
      ) {
        const quickIndex = Number(keyword);
        if (quickIndex > latestList.items.length) {
          return `最近的点歌列表（「${latestList.query}」）只有 ${latestList.items.length} 首候选，请选择 1~${latestList.items.length} 哦～`;
        }
        const chosen = latestList.items[quickIndex - 1];
        return playSelectedTrack(session, chosen, {
          index: quickIndex,
          startSec,
          durationSec,
          signal,
        });
      }

      // Play mode with explicit index (-n)
      if (options.index !== undefined) {
        let found;
        try {
          found = await searchWithFallback(keyword, sourcePref, { limit: MAX_INDEX, signal });
        } catch (err) {
          if (signal?.aborted) throw err;
          logger.error("indexed search failed:", err);
          return `搜歌暂时开小差了（${err?.message || "网络超时"}），稍后再试一下吧～`;
        }
        if (!found || !found.tracks.length) {
          return `没搜到「${keyword}」相关的歌，换个歌名或加上歌手名再试试吧～`;
        }
        if (options.index > found.tracks.length) {
          return `「${keyword}」只搜到 ${found.tracks.length} 首结果，-n 序号不能超过 ${found.tracks.length} 哦～`;
        }
        const chosen = found.tracks[options.index - 1];
        return playSelectedTrack(session, chosen, {
          index: options.index,
          startSec,
          durationSec,
          signal,
        });
      }

      // Play mode (auto pick first working track across preferred/fallback sources)
      const sourceOrder = client.getSourceOrder(sourcePref);
      let hadAnyTrack = false;
      let lastError = null;

      for (const sourceName of sourceOrder) {
        let tracks = [];
        try {
          const cacheKey = `${sourcePref === "auto" ? sourceName : sourcePref}:${keyword.toLowerCase()}`;
          const cached = getCachedSearch(cacheKey);
          if (cached && cached.sourceName === sourceName) {
            tracks = cached.tracks;
          } else {
            const autoCached = sourcePref === "auto" ? getCachedSearch(`auto:${keyword.toLowerCase()}`) : null;
            if (autoCached && autoCached.sourceName === sourceName) {
              tracks = autoCached.tracks;
            } else {
              tracks = await client.searchBySource(sourceName, keyword, { limit: MAX_INDEX, signal });
              if (tracks && tracks.length) {
                const payload = { sourceName, sourceLabel: tracks[0].sourceLabel, tracks };
                setCachedSearch(cacheKey, payload);
                if (sourcePref === "auto") {
                  setCachedSearch(`auto:${keyword.toLowerCase()}`, payload);
                }
              }
            }
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          lastError = err;
          logger.warn(`auto search failed on ${sourceName}:`, err?.message || err);
          continue;
        }

        if (!tracks || !tracks.length) continue;
        hadAnyTrack = true;

        const candidates = tracks.slice(0, AUTO_CANDIDATE_ATTEMPTS);
        for (const track of candidates) {
          try {
            const clip = await prepareTrackVoice(track, { startSec, durationSec, signal });
            await session.send(formatNowPlaying(track, clip));
            return h.audio(clip.outputPath, { voice: true });
          } catch (err) {
            if (signal?.aborted) throw err;
            if (err instanceof UserRangeError) {
              return `${err.message}，换个更靠前的 -s 起始时间再试试吧～`;
            }
            lastError = err;
            logger.warn(`track failed (${sourceName}:${track.id}):`, err?.message || err);
          }
        }
      }

      if (!hadAnyTrack) {
        if (lastError) {
          return `搜歌暂时开小差了（${lastError.message}），稍后再试一下吧～`;
        }
        return `没搜到「${keyword}」相关的歌，换个歌名或加上歌手名再试试吧～`;
      }

      if (sourcePref === "netease" && lastError instanceof TrackUnavailableError) {
        return `「${keyword}」在网易云暂无可用直链（可能无版权或需 VIP），可改用默认 B 站源或发 /点歌 列表 ${keyword} --source 163 选其他版本试试～`;
      }

      return `搜到了「${keyword}」，但音频下载或转码暂时没成功，可以稍后再试，或发 /点歌 ${keyword} --source 163 换个音源试试～`;
    });

  // Middleware: reply to a music list message with a track number (e.g. "2" or "@软糖酱 2 -s 0:45 -d 30")
  ctx.middleware(async (session, next) => {
    if (!session.replyTo || typeof session.replyTo !== "object") {
      return next();
    }
    if (hasDisqualifyingAttachments(session)) {
      return next();
    }

    const rawMessageText =
      typeof session.content === "string" && session.content.trim()
        ? session.content
        : typeof session.rawContent === "string"
          ? session.rawContent
          : "";
    const extraMentionNames = [
      session.replyTo.senderMemberNickname,
      session.replyTo.senderNickname,
    ];
    const cleanedText = stripLeadingMentions(rawMessageText, session.mentions, extraMentionNames);
    const selection = parseReplySelection(cleanedText);
    if (!selection) {
      return next();
    }

    const listMatch = resolveReplyList(session.replyTo);
    if (!listMatch) {
      return next();
    }

    // Confirmed list reply selection: consume immediately before any I/O
    session.consume();

    if (selection.error) {
      return selection.error;
    }

    if (listMatch.expired) {
      const retryHint = listMatch.keyword
        ? `请重新发 /点歌 列表 ${listMatch.keyword} 获取最新列表哦～`
        : "请重新发 /点歌 列表 <歌名> 获取最新列表哦～";
      return `这份点歌列表已过期（超过 5 分钟），${retryHint}`;
    }

    // If the list header matched a real list message but cache was cold/evicted (e.g., after reload),
    // re-search and match the quoted item so reply selection still works seamlessly.
    if (listMatch.needsRefetch && listMatch.keyword) {
      const parsedItems = Array.isArray(listMatch.parsedItems) ? listMatch.parsedItems : [];
      if (parsedItems.length && selection.index > parsedItems.length) {
        return `这份点歌列表（「${listMatch.keyword}」）只有 ${parsedItems.length} 首候选，请选择 1~${parsedItems.length} 哦～`;
      }
      try {
        const pref = sourceLabelToPref(listMatch.sourceLabel);
        const found = await searchWithFallback(listMatch.keyword, pref, {
          limit: MAX_INDEX,
          signal: session.signal,
        });
        if (!found || !found.tracks.length) {
          return `这份点歌列表缓存已失效，重新搜索「${listMatch.keyword}」也没找到结果，请重新发 /点歌 列表 ${listMatch.keyword} 试试～`;
        }
        const quotedItem = parsedItems.find((it) => it.index === selection.index);
        let chosen = quotedItem
          ? matchTrackByQuotedLabel(found.tracks, quotedItem.label)
          : null;
        if (!chosen) {
          if (selection.index > found.tracks.length) {
            return `这份点歌列表（「${listMatch.keyword}」）只有 ${found.tracks.length} 首候选，请选择 1~${found.tracks.length} 哦～`;
          }
          chosen = found.tracks[selection.index - 1];
        }
        return playSelectedTrack(session, chosen, {
          index: selection.index,
          startSec: selection.startSec,
          durationSec: selection.durationSec,
          signal: session.signal,
        });
      } catch (err) {
        if (session.signal?.aborted) throw err;
        logger.error("reply list refetch failed:", err);
        return `这份点歌列表缓存已失效，重新搜索「${listMatch.keyword}」暂时开小差了，请重新发 /点歌 列表 ${listMatch.keyword} 试试～`;
      }
    }

    if (!listMatch.entry) {
      const retryHint = listMatch.keyword
        ? `请重新发 /点歌 列表 ${listMatch.keyword} 获取最新列表哦～`
        : "请重新发 /点歌 列表 <歌名> 获取最新列表哦～";
      return `这份点歌列表已过期（超过 5 分钟），${retryHint}`;
    }

    const { entry } = listMatch;
    if (selection.index > entry.items.length) {
      return `这份点歌列表（「${entry.query}」）只有 ${entry.items.length} 首候选，请选择 1~${entry.items.length} 哦～`;
    }

    const chosen = entry.items[selection.index - 1];
    return playSelectedTrack(session, chosen, {
      index: selection.index,
      startSec: selection.startSec,
      durationSec: selection.durationSec,
      signal: session.signal,
    });
  });
}

module.exports = {
  name: "music",
  apply,
  USAGE_TEXT,
  LIST_CACHE_TTL_MS,
  LIST_CACHE_MAX_SIZE,
  parseStartTime,
  normalizeSourceOption,
  parseQueryIntent,
  stripLeadingMentions,
  parseReplySelection,
  getReplyMessageIds,
  getReceiptMessageIds,
  extractListHeaderInfo,
  parseListItemsFromText,
  sourceLabelToPref,
  matchTrackByQuotedLabel,
  formatTrackLabel,
  formatListReply,
  formatNowPlaying,
};
