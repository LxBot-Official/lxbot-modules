"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BILI_REFERER = "https://www.bilibili.com/";
const BILI_SEARCH_REFERER = "https://search.bilibili.com/";
const BILI_ORIGIN = "https://www.bilibili.com";
const NETEASE_REFERER = "https://music.163.com/";
const NETEASE_ORIGIN = "https://music.163.com";
const NETEASE_REAL_IP = "118.88.88.88";
const NETEASE_COOKIE = "";
const NETEASE_SEARCH_LIMIT = 15;
const NETEASE_PLAYER_ENDPOINTS = [
  "https://music.163.com/api/song/enhance/player/url/v1",
  "https://interface3.music.163.com/api/song/enhance/player/url/v1",
];
const BUVID_TTL_MS = 30 * 60 * 1000;
const RANGE_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const FALLBACK_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const DEFAULT_DOWNLOAD_DURATION_SEC = 600;
const MIN_RAW_AUDIO_BYTES = 8192;

const BILI_SEARCH_PAGE_SIZE = 30;

const STRONG_PENALTY_TERMS = [
  "伴奏",
  "消音",
  "ktv",
  "卡拉ok",
  "ニコカラ",
  "nicokara",
  "off vocal",
  "offvocal",
  "off-vocal",
  "no vocal",
  "karaoke",
  "カラオケ",
  "instrumental",
  "教学",
  "教程",
  "吉他谱",
  "钢琴谱",
  "简谱",
  "谱面",
  "手元",
  "视唱",
  "reaction",
  "鬼畜",
  "合集",
  "歌单",
  "串烧",
  "全收录",
  "音乐集",
  "循环歌单",
  "循环音乐",
  "循环歌曲",
  "无限循环",
  "循环版",
  "1小时",
  "一小时",
  "十小时",
  "10小时",
  "半小时",
  "30分钟",
  "直播回放",
  "直播录像",
  "录播",
  "盘点",
  "解说",
  "乐评",
  "锐评",
];

const MILD_PENALTY_TERMS = [
  "钢琴版",
  "吉他版",
  "纯钢琴",
  "钢琴改编",
  "翻唱",
  "cover",
  "女声版",
  "男声版",
  "女版",
  "男版",
  "戏腔",
  "唢呐",
  "二胡",
  "古筝",
  "指弹",
  "电吉他",
  "架子鼓",
  "红石音乐",
  "变速",
  "dj版",
  "夜店",
  "0.8x",
  "1.2x",
  "bootleg",
  "remix",
  "mashup",
  "恶搞",
  "整活",
  "沙雕",
];

const PENALTY_TERMS = [...STRONG_PENALTY_TERMS, ...MILD_PENALTY_TERMS];

const BONUS_TERMS = [
  "原唱",
  "官方",
  "official",
  "music video",
  "mv",
  "hi-res",
  "hires",
  "无损",
  "纯享",
  "完整版",
  "flac",
  "动态歌词",
  "高音质",
  "原版",
  "主题曲",
  "插曲",
  "op",
  "ed",
];

// Clearly non-song / kichiku / review / teaching partitions to demote on full-site search
// unless explicitly requested in the query. Game (音游 136, 电竞 171, 单机/手游/网游),
// Anime (动画综合 27, MAD 24, 同人 47), MV/Music/Live/General partitions are NOT penalized.
const HARD_PENALTY_TYPEIDS = new Set([
  "22",  // 鬼畜调教
  "26",  // 音MAD
  "126", // 人力VOCALOID
  "127", // 教程演示
  "216", // 鬼畜剧场
  "243", // 乐评盘点
  "244", // 音乐教学
  "182", // 影视杂谈
  "253", // 动漫杂谈
  "241", // 娱乐杂谈
]);

const NON_MUSIC_TYPEIDS = new Set([
  "138", // 搞笑
  "185", // 国产剧
  "187", // 海外剧
  "71",  // 综艺
  "215", // 美食记录
  "158", // 穿搭
  "161", // 手工
  "164", // 健身
  "250", // 出行
  "208", // 校园学习
  "257", // 配音
  "249", // 足球
  "162", // 绘画
  "255", // 颜值·网红舞
]);

const EXPLICIT_NON_MUSIC_QUERY_RE =
  /鬼畜|音mad|人力|调教|教学|教程|盘点|乐评|解说|reaction|杂谈|合集|歌单|串烧|直播回放|直播录像|录播/i;

class UserRangeError extends Error {
  constructor(message) {
    super(message);
    this.name = "UserRangeError";
  }
}

class TrackUnavailableError extends Error {
  constructor(message, { source = "", code = null } = {}) {
    super(message);
    this.name = "TrackUnavailableError";
    this.source = source;
    this.code = code;
  }
}

function isNeteaseTrialDuration(actualDurSec, originalDurSec) {
  const actual = Number(actualDurSec) || 0;
  const orig = Number(originalDurSec) || 0;
  return orig >= 60 && actual > 0 && actual <= 65 && actual < orig * 0.55;
}

function isNeteaseNotFoundUrl(url) {
  const s = String(url || "").trim();
  if (!s) return false;
  return /(?:^|\/)404(?:$|[?#])/i.test(s);
}

function looksLikeHtmlBuffer(buf) {
  if (!buf || !buf.length) return false;
  const head = buf.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("<head");
}

function normalizeNeteaseDedupKey(track) {
  const title = String(track?.title || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const primaryArtist = String(track?.artist || "")
    .split(/\s*\/\s*/)[0]
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return title ? `${title}::${primaryArtist}` : "";
}

function prioritizeNeteaseTracks(tracks) {
  const result = [...tracks];
  const promotedKeys = new Set();
  for (let i = 0; i < result.length; i++) {
    const cur = result[i];
    if (!cur || !cur.isVip) continue;
    const key = normalizeNeteaseDedupKey(cur);
    if (!key || promotedKeys.has(key)) continue;
    const freeIdx = result.findIndex((cand, idx) => {
      if (idx <= i || !cand || cand.isVip) return false;
      if (cand.fee !== 0 && cand.fee !== 8) return false;
      if (normalizeNeteaseDedupKey(cand) !== key) return false;
      if (cur.durationSec > 0 && cand.durationSec > 0) {
        return Math.abs(cur.durationSec - cand.durationSec) <= 20;
      }
      return true;
    });
    if (freeIdx > i) {
      const [freeTrack] = result.splice(freeIdx, 1);
      result.splice(i, 0, freeTrack);
      promotedKeys.add(key);
    }
  }
  return result;
}

function stripHtml(input) {
  return String(input || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDurationSec(dur) {
  if (typeof dur === "number") {
    return Number.isFinite(dur) && dur > 0 ? Math.round(dur) : 0;
  }
  const str = String(dur || "").trim();
  if (!str) return 0;
  if (/^\d+$/.test(str)) return Number(str);
  const parts = str.split(":").map((part) => Number(part));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function formatTimeSec(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function stripPunctuationForMatch(str) {
  return String(str || "").replace(
    /[:：\-—_·'"“”‘’!?！？,，.。()（）【】[\]《》「」『』/\\~～]/g,
    ""
  );
}

function scoreBiliItem(item, query, _index = 0) {
  const title = stripHtml(item.title).toLowerCase();
  const author = stripHtml(item.author || "").toLowerCase();
  const titleNoPunct = stripPunctuationForMatch(title);
  const combined = `${title} ${author}`;
  const combinedNoPunct = stripPunctuationForMatch(combined);
  const qLower = String(query || "").toLowerCase().trim();
  const dur = parseDurationSec(item.duration);
  const play = Math.max(0, Number(item.play) || 0);
  const typeid = String(item.typeid ?? "");

  // 1. Play count is the dominant ranking signal (~16 pts per 10x views, uncapped)
  let score = play > 0 ? Math.log10(play + 1) * 16 : 0;

  // 2. Duration adjustment: reward normal single length, demote tiny clips & overlong compilations/VODs
  if (dur >= 90 && dur <= 480) score += 10;
  else if ((dur >= 60 && dur < 90) || (dur > 480 && dur <= 600)) score += 4;
  else if (dur > 0 && dur < 30) score -= 42;
  else if (dur >= 30 && dur < 60) score -= 20;
  else if (dur > 900) score -= 55;
  else if (dur > 600) score -= 30;

  // 3. Query relevance in title / author (prevents tag/description-only unrelated viral videos)
  const tokens = qLower.split(/\s+/).filter(Boolean);
  if (tokens.length) {
    let titleWeight = 0;
    let combinedMatches = 0;
    for (const tok of tokens) {
      const tokNoPunct = stripPunctuationForMatch(tok);
      const exactTitle = title.includes(tok);
      const looseTitle =
        !exactTitle && tokNoPunct.length >= 2 && titleNoPunct.includes(tokNoPunct);
      const inCombined =
        exactTitle ||
        looseTitle ||
        combined.includes(tok) ||
        (tokNoPunct.length >= 2 && combinedNoPunct.includes(tokNoPunct));
      if (exactTitle) titleWeight += 1;
      else if (looseTitle) titleWeight += 0.65;
      if (inCombined) combinedMatches += 1;
    }

    if (titleWeight > 0) {
      score += 14 * (titleWeight / tokens.length);
      if (combinedMatches > titleWeight) {
        score += 4 * ((combinedMatches - titleWeight) / tokens.length);
      }
      if (tokens.length > 1 && combinedMatches < tokens.length) {
        score -= 10 * (1 - combinedMatches / tokens.length);
      }
    } else if (combinedMatches > 0) {
      // Only matched uploader/author name, not the video title
      score -= 18;
    } else {
      // Neither title nor author matched (tag/description-only noise)
      score -= 50;
    }
  }

  // 4. Lightweight partition demotion for kichiku / review / teaching / clearly non-music categories
  const queryWantsNonMusic = EXPLICIT_NON_MUSIC_QUERY_RE.test(qLower);
  if (HARD_PENALTY_TYPEIDS.has(typeid) && !queryWantsNonMusic) {
    score -= 36;
  } else if (NON_MUSIC_TYPEIDS.has(typeid) && !queryWantsNonMusic) {
    score -= 28;
  }

  // 5. Title penalty terms (skipped when explicitly requested by user)
  let strongPenalty = 0;
  for (const term of STRONG_PENALTY_TERMS) {
    if (title.includes(term) && !qLower.includes(term)) {
      strongPenalty += 28;
    }
  }
  score -= Math.min(56, strongPenalty);

  let mildPenalty = 0;
  for (const term of MILD_PENALTY_TERMS) {
    if (title.includes(term) && !qLower.includes(term)) {
      mildPenalty += 10;
    }
  }
  score -= Math.min(20, mildPenalty);

  // 6. Mild tie-breaking bonus for official / MV / original / Hi-Res (capped so play count dominates)
  let bonus = 0;
  for (const term of BONUS_TERMS) {
    const matched = /^[a-z0-9-]+$/.test(term)
      ? new RegExp(`(?:^|[^a-z0-9])${term}(?:$|[^a-z0-9])`, "i").test(title)
      : title.includes(term);
    if (matched) {
      bonus += 3;
    }
  }
  score += Math.min(6, bonus);

  return score;
}

/**
 * Parse ISO BMFF sidx box from fragmented MP4 (Bilibili DASH m4s audio).
 */
function parseSidx(buf, sidxFileOffset = 0) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
  let pos = 0;
  while (pos + 8 <= buf.length) {
    const size = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    if (size < 8) break;
    if (pos + size > buf.length && type !== "sidx") break;
    if (type === "sidx") {
      if (pos + 24 > buf.length) return null;
      const version = buf.readUInt8(pos + 8);
      let p = pos + 12;
      p += 4; // reference_ID
      const timescale = buf.readUInt32BE(p);
      p += 4;
      if (!timescale) return null;

      let earliestPts;
      let firstOffset;
      if (version === 0) {
        if (p + 8 > buf.length) return null;
        earliestPts = buf.readUInt32BE(p);
        p += 4;
        firstOffset = buf.readUInt32BE(p);
        p += 4;
      } else {
        if (p + 16 > buf.length) return null;
        earliestPts = Number(buf.readBigUInt64BE(p));
        p += 8;
        firstOffset = Number(buf.readBigUInt64BE(p));
        p += 8;
      }
      if (p + 4 > buf.length) return null;
      p += 2; // reserved
      const refCount = buf.readUInt16BE(p);
      p += 2;
      if (refCount <= 0 || refCount > 10000 || p + refCount * 12 > buf.length) {
        return null;
      }

      let curOffset = sidxFileOffset + pos + size + firstOffset;
      let curTime = earliestPts / timescale;
      const segments = [];
      for (let i = 0; i < refCount; i++) {
        const w1 = buf.readUInt32BE(p);
        p += 4;
        const subDur = buf.readUInt32BE(p);
        p += 4;
        p += 4; // SAP flags
        const refSize = w1 & 0x7fffffff;
        if (refSize <= 0) return null;
        const durSec = subDur / timescale;
        segments.push({
          start: curTime,
          duration: durSec,
          byteStart: curOffset,
          byteEnd: curOffset + refSize - 1,
        });
        curOffset += refSize;
        curTime += durSec;
      }
      return { timescale, segments };
    }
    pos += size;
  }
  return null;
}

function combineSignals(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Operation aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Operation aborted"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function isHtmlContentType(ct) {
  return String(ct || "").toLowerCase().includes("text/html");
}

function makeTempPath(tempDir, prefix, ext) {
  fs.mkdirSync(tempDir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  return path.join(tempDir, `tmp-${prefix}-${Date.now()}-${rand}.${ext}`);
}

function createMusicClient({ fetchImpl = globalThis.fetch } = {}) {
  let buvidCache = { cookie: "", expiresAt: 0 };

  async function fetchWithRetry(url, options = {}, { timeoutMs = 10_000, retries = 1, signal } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) throw new Error("Operation aborted");
      try {
        const res = await fetchImpl(url, {
          ...options,
          signal: combineSignals(signal, timeoutMs),
        });
        if (
          attempt < retries &&
          (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504)
        ) {
          await res.arrayBuffer().catch(() => {});
          await delay(300 * (attempt + 1), signal);
          continue;
        }
        return res;
      } catch (err) {
        lastError = err;
        if (signal?.aborted || attempt >= retries) throw err;
        await delay(300 * (attempt + 1), signal);
      }
    }
    throw lastError;
  }

  async function getBuvidCookie({ forceRefresh = false, signal } = {}) {
    const now = Date.now();
    if (!forceRefresh && buvidCache.cookie && buvidCache.expiresAt > now) {
      return buvidCache.cookie;
    }
    try {
      const res = await fetchWithRetry(
        "https://api.bilibili.com/x/frontend/finger/spi",
        {
          headers: { "User-Agent": USER_AGENT, Referer: BILI_REFERER },
        },
        { timeoutMs: 8000, retries: 1, signal }
      );
      if (!res.ok) return buvidCache.cookie || "";
      const json = await res.json();
      const b3 = json?.data?.b_3 || "";
      const b4 = json?.data?.b_4 || "";
      if (b3) {
        buvidCache = {
          cookie: b4 ? `buvid3=${b3}; buvid4=${b4}` : `buvid3=${b3}`,
          expiresAt: now + BUVID_TTL_MS,
        };
      }
      return buvidCache.cookie;
    } catch {
      return buvidCache.cookie || "";
    }
  }

  async function searchBilibiliRaw(
    query,
    { order = "click", pageSize = BILI_SEARCH_PAGE_SIZE, cookie, signal } = {}
  ) {
    const params = new URLSearchParams({
      search_type: "video",
      page: "1",
      page_size: String(pageSize),
      keyword: query,
    });
    if (order) params.set("order", String(order));

    const res = await fetchWithRetry(
      `https://api.bilibili.com/x/web-interface/search/type?${params.toString()}`,
      {
        headers: {
          "User-Agent": USER_AGENT,
          Referer: BILI_SEARCH_REFERER,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      { timeoutMs: 10_000, retries: 1, signal }
    );
    if (res.status === 412) {
      return { code: -412, _httpStatus: 412 };
    }
    if (!res.ok) {
      throw new Error(`B站搜索 HTTP ${res.status}`);
    }
    const contentType = res.headers?.get?.("content-type");
    if (isHtmlContentType(contentType)) {
      return { code: -412, _htmlBlocked: true };
    }
    try {
      return await res.json();
    } catch {
      return { code: -412, _parseError: true };
    }
  }

  async function searchBilibili(query, { limit = 5, signal } = {}) {
    let cookie = await getBuvidCookie({ signal });
    let data = await searchBilibiliRaw(query, {
      order: "click",
      pageSize: BILI_SEARCH_PAGE_SIZE,
      cookie,
      signal,
    });

    if (data?.code === -412 || data?.code === -352) {
      cookie = await getBuvidCookie({ forceRefresh: true, signal });
      data = await searchBilibiliRaw(query, {
        order: "click",
        pageSize: BILI_SEARCH_PAGE_SIZE,
        cookie,
        signal,
      });
    }
    if (data?.code !== 0) {
      throw new Error(`B站搜索失败 (code=${data?.code ?? "unknown"})`);
    }

    let rawItems = Array.isArray(data?.data?.result) ? data.data.result : [];
    // If play-sorted search returns no items for an obscure query, fall back to default full-site ranking
    if (!rawItems.length) {
      const fallback = await searchBilibiliRaw(query, {
        order: "totalrank",
        pageSize: BILI_SEARCH_PAGE_SIZE,
        cookie,
        signal,
      });
      if (fallback?.code === 0 && Array.isArray(fallback?.data?.result)) {
        rawItems = fallback.data.result;
      }
    }

    const normalized = rawItems
      .filter((item) => item && item.bvid && item.title)
      .map((item, idx) => {
        const title = stripHtml(item.title);
        const artist = stripHtml(item.author || "");
        const durationSec = parseDurationSec(item.duration);
        return {
          source: "bili",
          sourceLabel: "B站",
          id: item.bvid,
          bvid: item.bvid,
          title,
          artist,
          durationSec,
          play: Number(item.play) || 0,
          isPreview: false,
          url: `https://www.bilibili.com/video/${item.bvid}`,
          _score: scoreBiliItem(item, query, idx),
        };
      });

    // Prefer non-trivial clips (>= 15s) when available
    const filtered = normalized.filter((t) => t.durationSec === 0 || t.durationSec >= 15);
    const pool = filtered.length ? filtered : normalized;
    pool.sort((a, b) => b._score - a._score || b.play - a.play);

    return pool.slice(0, limit).map(({ _score, ...track }) => track);
  }

  async function downloadRangeChunked(url, byteStart, byteEnd, headers, { signal, timeoutMs = 15_000 }) {
    const totalBytes = byteEnd - byteStart + 1;
    if (totalBytes <= 0 || totalBytes > MAX_DOWNLOAD_BYTES) {
      throw new Error(`音频片段大小异常 (${totalBytes} bytes)`);
    }
    const chunks = [];
    let cursor = byteStart;
    while (cursor <= byteEnd) {
      const end = Math.min(byteEnd, cursor + RANGE_CHUNK_BYTES - 1);
      const res = await fetchWithRetry(
        url,
        {
          headers: {
            ...headers,
            Range: `bytes=${cursor}-${end}`,
          },
        },
        { timeoutMs, retries: 1, signal }
      );
      if ((res.status !== 206 && res.status !== 200) || isHtmlContentType(res.headers.get("content-type"))) {
        throw new Error(`音频流响应异常 (HTTP ${res.status})`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) {
        throw new Error("音频流返回空数据");
      }
      chunks.push(buf);
      if (res.status === 200) break;
      cursor += buf.length;
    }
    return Buffer.concat(chunks);
  }

  async function downloadBilibiliDashStream(audioStream, { startSec, durationSec, tempDir, signal }) {
    const urls = Array.from(
      new Set([audioStream.baseUrl, audioStream.base_url, ...(audioStream.backupUrl || audioStream.backup_url || [])].filter(Boolean))
    );
    const headers = {
      "User-Agent": USER_AGENT,
      Referer: BILI_REFERER,
      Origin: BILI_ORIGIN,
    };

    const segBase = audioStream.SegmentBase || audioStream.segment_base || {};
    const initRange = String(segBase.Initialization || segBase.initialization || "");
    const indexRange = String(segBase.indexRange || segBase.index_range || "");
    const initEnd = Number(initRange.split("-")[1]);
    const idxEnd = Number(indexRange.split("-")[1]);

    let lastErr;
    for (const url of urls) {
      try {
        if (Number.isFinite(initEnd) && Number.isFinite(idxEnd) && initEnd > 0 && idxEnd > initEnd && idxEnd < 262_144) {
          const hdrRes = await fetchWithRetry(
            url,
            { headers: { ...headers, Range: `bytes=0-${idxEnd}` } },
            { timeoutMs: 8000, retries: 1, signal }
          );
          if ((hdrRes.status === 206 || hdrRes.status === 200) && !isHtmlContentType(hdrRes.headers.get("content-type"))) {
            const hdrBuf = Buffer.from(await hdrRes.arrayBuffer());
            const initBuf = hdrBuf.subarray(0, initEnd + 1);
            const sidxBuf = hdrBuf.subarray(initEnd + 1);
            const sidx = parseSidx(sidxBuf, initEnd + 1);
            if (sidx && sidx.segments.length) {
              const totalDur = sidx.segments.reduce((acc, s) => acc + s.duration, 0);
              if (startSec >= totalDur - 0.5) {
                throw new UserRangeError(
                  `起始时间 ${formatTimeSec(startSec)} 超出了歌曲全长 ${formatTimeSec(totalDur)}`
                );
              }
              const endSec = startSec + durationSec + 2;
              const picked = sidx.segments.filter((s) => s.start + s.duration > startSec && s.start < endSec);
              if (picked.length) {
                const bStart = picked[0].byteStart;
                const bEnd = picked[picked.length - 1].byteEnd;
                const segBuf = await downloadRangeChunked(url, bStart, bEnd, headers, { signal });
                const combined = Buffer.concat([initBuf, segBuf]);
                if (combined.length < MIN_RAW_AUDIO_BYTES) {
                  throw new Error("下载到的音频分片过小");
                }
                const rawPath = makeTempPath(tempDir, "bili", "m4a");
                fs.writeFileSync(rawPath, combined);
                return {
                  rawPath,
                  trimOffsetSec: Math.max(0, startSec - picked[0].start),
                  totalDurationSec: totalDur,
                  actualStartSec: startSec,
                  isPreview: false,
                };
              }
            }
          }
        }

        // Fallback: chunked Range download from byte 0 (up to 20 MiB within 30 MiB hard cap)
        const fallbackEnd = Math.min(MAX_DOWNLOAD_BYTES - 1, FALLBACK_DOWNLOAD_BYTES - 1);
        const probeRes = await fetchWithRetry(
          url,
          { headers: { ...headers, Range: `bytes=0-${RANGE_CHUNK_BYTES - 1}` } },
          { timeoutMs: 15_000, retries: 1, signal }
        );
        if ((probeRes.status !== 206 && probeRes.status !== 200) || isHtmlContentType(probeRes.headers.get("content-type"))) {
          throw new Error(`音频回退下载失败 (HTTP ${probeRes.status})`);
        }
        const firstBuf = Buffer.from(await probeRes.arrayBuffer());
        const contentRange = probeRes.headers.get("content-range") || "";
        const totalMatch = contentRange.match(/\/(\d+)$/);
        const remoteTotal = totalMatch ? Number(totalMatch[1]) : firstBuf.length;
        const targetEnd = Math.min(remoteTotal - 1, fallbackEnd);

        let fullBuf = firstBuf;
        if (probeRes.status === 206 && firstBuf.length <= targetEnd) {
          const restBuf = await downloadRangeChunked(url, firstBuf.length, targetEnd, headers, { signal });
          fullBuf = Buffer.concat([firstBuf, restBuf]);
        }
        if (fullBuf.length < MIN_RAW_AUDIO_BYTES) {
          throw new Error("下载到的音频数据过小");
        }
        const rawPath = makeTempPath(tempDir, "bili", "m4a");
        fs.writeFileSync(rawPath, fullBuf);
        return {
          rawPath,
          trimOffsetSec: startSec,
          totalDurationSec: 0,
          actualStartSec: startSec,
          isPreview: false,
        };
      } catch (err) {
        if (err instanceof UserRangeError) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error("B站音频流下载失败");
  }

  async function downloadBilibili(track, { startSec = 0, durationSec = DEFAULT_DOWNLOAD_DURATION_SEC, tempDir, signal }) {
    const cookie = await getBuvidCookie({ signal });
    const apiHeaders = {
      "User-Agent": USER_AGENT,
      Referer: BILI_REFERER,
      ...(cookie ? { Cookie: cookie } : {}),
    };

    const viewRes = await fetchWithRetry(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(track.bvid)}`,
      { headers: apiHeaders },
      { timeoutMs: 8000, retries: 1, signal }
    );
    if (!viewRes.ok) throw new Error(`获取视频信息失败 (HTTP ${viewRes.status})`);
    const viewJson = await viewRes.json();
    const cid = viewJson?.data?.cid;
    const viewDuration = Number(viewJson?.data?.duration) || track.durationSec || 0;
    if (!cid) throw new Error("未找到视频 CID");

    if (viewDuration > 0 && startSec >= viewDuration - 0.5) {
      throw new UserRangeError(
        `起始时间 ${formatTimeSec(startSec)} 超出了歌曲全长 ${formatTimeSec(viewDuration)}`
      );
    }

    const playRes = await fetchWithRetry(
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(track.bvid)}&cid=${cid}&fnval=16&qn=64`,
      { headers: apiHeaders },
      { timeoutMs: 8000, retries: 1, signal }
    );
    if (!playRes.ok) throw new Error(`获取播放地址失败 (HTTP ${playRes.status})`);
    const playJson = await playRes.json();
    if (playJson?.code !== 0) {
      throw new Error(`获取播放地址失败 (code=${playJson?.code ?? "unknown"})`);
    }

    const dashAudios = Array.isArray(playJson?.data?.dash?.audio) ? [...playJson.data.dash.audio] : [];
    if (dashAudios.length) {
      // Prefer balanced 80k-200k bitrate (fast download, great quality for MP3/SILK)
      dashAudios.sort((a, b) => {
        const bwA = Number(a.bandwidth) || 0;
        const bwB = Number(b.bandwidth) || 0;
        const idealA = Math.abs(bwA - 128_000) + (bwA < 60_000 ? 100_000 : 0);
        const idealB = Math.abs(bwB - 128_000) + (bwB < 60_000 ? 100_000 : 0);
        return idealA - idealB;
      });

      let lastErr;
      for (const stream of dashAudios) {
        try {
          const result = await downloadBilibiliDashStream(stream, {
            startSec,
            durationSec,
            tempDir,
            signal,
          });
          return {
            ...result,
            totalDurationSec: result.totalDurationSec || viewDuration,
          };
        } catch (err) {
          if (err instanceof UserRangeError) throw err;
          lastErr = err;
        }
      }
      throw lastErr || new Error("B站音频流全部尝试失败");
    }

    // Legacy durl fallback
    const durl = playJson?.data?.durl?.[0]?.url;
    if (!durl) throw new Error("该视频未返回可用音轨");
    const headers = { "User-Agent": USER_AGENT, Referer: BILI_REFERER, Origin: BILI_ORIGIN };
    const buf = await downloadRangeChunked(durl, 0, Math.min(MAX_DOWNLOAD_BYTES - 1, FALLBACK_DOWNLOAD_BYTES - 1), headers, {
      signal,
    });
    const rawPath = makeTempPath(tempDir, "bili", "mp4");
    fs.writeFileSync(rawPath, buf);
    return {
      rawPath,
      trimOffsetSec: startSec,
      totalDurationSec: viewDuration,
      actualStartSec: startSec,
      isPreview: false,
    };
  }

  function pickItunesCountries(query) {
    if (/[\u3040-\u30ff]/.test(query)) return ["jp", "tw", "us"];
    if (/[\u4e00-\u9fff]/.test(query)) return ["tw", "hk", "us"];
    return ["us", "tw"];
  }

  async function searchItunes(query, { limit = 5, signal } = {}) {
    const countries = pickItunesCountries(query);
    let lastErr;
    for (const country of countries) {
      try {
        const params = new URLSearchParams({
          term: query,
          media: "music",
          entity: "song",
          country,
          limit: String(Math.max(limit * 2, 10)),
        });
        const res = await fetchWithRetry(
          `https://itunes.apple.com/search?${params.toString()}`,
          { headers: { "User-Agent": USER_AGENT } },
          { timeoutMs: 8000, retries: 1, signal }
        );
        if (!res.ok) {
          lastErr = new Error(`Apple Music 搜索 HTTP ${res.status}`);
          continue;
        }
        const json = await res.json();
        const tracks = (Array.isArray(json?.results) ? json.results : [])
          .filter((item) => item && item.previewUrl && item.trackName)
          .slice(0, limit)
          .map((item) => ({
            source: "itunes",
            sourceLabel: "Apple Music",
            id: String(item.trackId || item.previewUrl),
            title: String(item.trackName || "").trim(),
            artist: String(item.artistName || "").trim(),
            album: String(item.collectionName || "").trim(),
            durationSec: Math.round((Number(item.trackTimeMillis) || 0) / 1000),
            isPreview: true,
            previewUrl: item.previewUrl,
          }));
        if (tracks.length) return tracks;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    return [];
  }

  async function downloadPreviewUrl(url, prefix, ext, track, { tempDir, signal }) {
    const res = await fetchWithRetry(
      url,
      { headers: { "User-Agent": USER_AGENT } },
      { timeoutMs: 15_000, retries: 1, signal }
    );
    if (!res.ok || isHtmlContentType(res.headers.get("content-type"))) {
      throw new Error(`试听音频下载失败 (HTTP ${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < MIN_RAW_AUDIO_BYTES) {
      throw new Error("试听音频文件为空或过小");
    }
    const rawPath = makeTempPath(tempDir, prefix, ext);
    fs.writeFileSync(rawPath, buf);
    return {
      rawPath,
      trimOffsetSec: 0,
      totalDurationSec: track.durationSec || 30,
      actualStartSec: 0,
      isPreview: true,
    };
  }

  async function searchDeezer(query, { limit = 5, signal } = {}) {
    const res = await fetchWithRetry(
      `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=${Math.max(limit * 2, 10)}`,
      { headers: { "User-Agent": USER_AGENT } },
      { timeoutMs: 8000, retries: 1, signal }
    );
    if (!res.ok) throw new Error(`Deezer 搜索 HTTP ${res.status}`);
    const json = await res.json();
    return (Array.isArray(json?.data) ? json.data : [])
      .filter((item) => item && item.preview && item.title)
      .slice(0, limit)
      .map((item) => ({
        source: "deezer",
        sourceLabel: "Deezer",
        id: String(item.id || item.preview),
        title: String(item.title || "").trim(),
        artist: String(item.artist?.name || "").trim(),
        album: String(item.album?.title || "").trim(),
        durationSec: Number(item.duration) || 30,
        isPreview: true,
        previewUrl: item.preview,
      }));
  }

  async function searchNetease(query, { limit = 5, signal } = {}) {
    const fetchLimit = Math.max(limit * 3, NETEASE_SEARCH_LIMIT);
    const res = await fetchWithRetry(
      "https://music.163.com/api/cloudsearch/pc",
      {
        method: "POST",
        headers: {
          "User-Agent": USER_AGENT,
          Referer: NETEASE_REFERER,
          Origin: NETEASE_ORIGIN,
          "X-Real-IP": NETEASE_REAL_IP,
          Cookie: NETEASE_COOKIE,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          s: query,
          type: "1",
          limit: String(fetchLimit),
          offset: "0",
        }).toString(),
      },
      { timeoutMs: 10_000, retries: 1, signal }
    );
    if (!res.ok) {
      throw new Error(`网易云搜索 HTTP ${res.status}`);
    }
    if (isHtmlContentType(res.headers?.get?.("content-type"))) {
      throw new Error("网易云搜索返回异常页面");
    }
    const json = await res.json();
    if (json?.code !== 200) {
      throw new Error(`网易云搜索失败 (code=${json?.code ?? "unknown"})`);
    }
    const songs = Array.isArray(json?.result?.songs) ? json.result.songs : [];
    const mapped = songs
      .filter((song) => song && song.id && song.name)
      .map((song) => {
        const artists = (
          Array.isArray(song.ar)
            ? song.ar
            : Array.isArray(song.artists)
              ? song.artists
              : []
        )
          .map((a) => String(a?.name || "").trim())
          .filter(Boolean);
        const durationMs = Number(song.dt ?? song.duration) || 0;
        const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : 0;
        const fee = Number.isFinite(Number(song.fee)) ? Number(song.fee) : 0;
        const isVip = fee === 1;
        const songId = String(song.id);
        return {
          source: "netease",
          sourceLabel: "网易云",
          id: songId,
          songId,
          title: String(song.name).trim(),
          artist: artists.join(" / "),
          album: String(song.al?.name || song.album?.name || "").trim(),
          durationSec,
          fee,
          isVip,
          isPreview: isVip,
          url: `https://music.163.com/#/song?id=${songId}`,
        };
      });

    return prioritizeNeteaseTracks(mapped).slice(0, limit);
  }

  async function resolveNeteasePlayUrl(songId, { signal } = {}) {
    const headers = {
      "User-Agent": USER_AGENT,
      Referer: NETEASE_REFERER,
      Origin: NETEASE_ORIGIN,
      "X-Real-IP": NETEASE_REAL_IP,
      Cookie: NETEASE_COOKIE,
    };
    const qs = `ids=[${encodeURIComponent(String(songId))}]&level=standard&encodeType=mp3`;
    let lastErr;
    for (const endpoint of NETEASE_PLAYER_ENDPOINTS) {
      try {
        const res = await fetchWithRetry(
          `${endpoint}?${qs}`,
          { headers },
          { timeoutMs: 10_000, retries: 1, signal }
        );
        if (!res.ok) {
          lastErr = new Error(`网易云取链 HTTP ${res.status}`);
          continue;
        }
        if (isHtmlContentType(res.headers?.get?.("content-type"))) {
          lastErr = new Error("网易云取链返回异常页面");
          continue;
        }
        const json = await res.json();
        if (json?.code !== 200 || !Array.isArray(json?.data) || !json.data.length) {
          lastErr = new Error(`网易云取链异常 (code=${json?.code ?? "unknown"})`);
          continue;
        }
        return json.data[0];
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error("网易云音频地址获取失败");
  }

  async function downloadNetease(
    track,
    { startSec = 0, durationSec = DEFAULT_DOWNLOAD_DURATION_SEC, tempDir, signal } = {}
  ) {
    const songId = String(track.songId || track.id || "").trim();
    if (!songId) {
      throw new TrackUnavailableError(
        "网易云该曲缺少歌曲 ID，无法播放，可改用默认 B 站源或选列表其他版本",
        { source: "netease" }
      );
    }

    if (!track.isVip && track.durationSec > 0 && startSec >= track.durationSec - 0.5) {
      throw new UserRangeError(
        `起始时间 ${formatTimeSec(startSec)} 超出了歌曲全长 ${formatTimeSec(track.durationSec)}`
      );
    }

    let apiItem = null;
    let resolveErr = null;
    try {
      apiItem = await resolveNeteasePlayUrl(songId, { signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      resolveErr = err;
    }

    let audioUrl = typeof apiItem?.url === "string" ? apiItem.url.trim() : "";
    const apiCode = apiItem ? Number(apiItem.code) : null;
    const hasCannotListen = Boolean(apiItem?.freeTrialPrivilege?.cannotListenReason);

    if (!audioUrl && resolveErr) {
      audioUrl = `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(songId)}.mp3`;
    }

    if (!audioUrl || isNeteaseNotFoundUrl(audioUrl)) {
      const reason =
        apiCode === -110 || track.fee === 1 || track.fee === 4
          ? "网易云该曲无直链/需 VIP 或付费专辑，可改用默认 B 站源或选列表其他版本"
          : hasCannotListen || apiCode === 404
            ? "网易云该曲暂无版权或无可用直链，可改用默认 B 站源或选列表其他版本"
            : "网易云该曲无直链/需 VIP，可改用默认 B 站源或选列表其他版本";
      throw new TrackUnavailableError(reason, { source: "netease", code: apiCode });
    }

    const apiDurationSec = Number(apiItem?.time) > 0 ? Math.round(Number(apiItem.time) / 1000) : 0;
    const hasFreeTrialInfo = Boolean(
      apiItem?.freeTrialInfo && typeof apiItem.freeTrialInfo === "object"
    );
    const isVipTrial =
      hasFreeTrialInfo || isNeteaseTrialDuration(apiDurationSec, track.durationSec);

    const totalDurationSec = isVipTrial
      ? track.durationSec || apiDurationSec || 30
      : apiDurationSec || track.durationSec || 0;

    if (!isVipTrial && totalDurationSec > 0 && startSec >= totalDurationSec - 0.5) {
      throw new UserRangeError(
        `起始时间 ${formatTimeSec(startSec)} 超出了歌曲全长 ${formatTimeSec(totalDurationSec)}`
      );
    }

    const res = await fetchWithRetry(
      audioUrl,
      {
        headers: {
          "User-Agent": USER_AGENT,
          Referer: NETEASE_REFERER,
          "X-Real-IP": NETEASE_REAL_IP,
        },
      },
      { timeoutMs: 40_000, retries: 1, signal }
    );

    if (res.status === 404 || (res.url && isNeteaseNotFoundUrl(res.url))) {
      throw new TrackUnavailableError(
        "网易云该曲无直链/需 VIP（返回 404），可改用默认 B 站源或选列表其他版本",
        { source: "netease", code: 404 }
      );
    }
    if (!res.ok) {
      throw new Error(`网易云音频下载失败 (HTTP ${res.status})`);
    }
    if (isHtmlContentType(res.headers?.get?.("content-type"))) {
      throw new TrackUnavailableError(
        "网易云该曲无直链/需 VIP（返回无效页面），可改用默认 B 站源或选列表其他版本",
        { source: "netease", code: 404 }
      );
    }

    const contentLen = Number(res.headers?.get?.("content-length") || 0);
    if (contentLen > MAX_DOWNLOAD_BYTES) {
      throw new Error(`网易云音频体积过大 (${contentLen} bytes)`);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD_BYTES) {
      throw new Error(`网易云音频体积过大 (${buf.length} bytes)`);
    }
    if (looksLikeHtmlBuffer(buf)) {
      throw new TrackUnavailableError(
        "网易云该曲无直链/需 VIP（返回无效页面），可改用默认 B 站源或选列表其他版本",
        { source: "netease", code: 404 }
      );
    }
    if (buf.length < MIN_RAW_AUDIO_BYTES) {
      throw new TrackUnavailableError(
        "网易云该曲音频内容为空或过短，可改用默认 B 站源或选列表其他版本",
        { source: "netease" }
      );
    }

    const extRaw = String(apiItem?.type || "").toLowerCase();
    const ext = /^(mp3|m4a|flac|ogg|wav)$/.test(extRaw) ? extRaw : "mp3";
    const rawPath = makeTempPath(tempDir, "netease", ext);
    fs.writeFileSync(rawPath, buf);

    return {
      rawPath,
      trimOffsetSec: isVipTrial ? 0 : startSec,
      totalDurationSec,
      actualStartSec: isVipTrial ? 0 : startSec,
      isPreview: isVipTrial,
      isVipTrial,
      trialInfo: hasFreeTrialInfo ? apiItem.freeTrialInfo : null,
    };
  }

  async function searchBySource(sourceName, query, opts) {
    if (sourceName === "bili") return searchBilibili(query, opts);
    if (sourceName === "netease") return searchNetease(query, opts);
    if (sourceName === "itunes") return searchItunes(query, opts);
    if (sourceName === "deezer") return searchDeezer(query, opts);
    throw new Error(`不支持的音源：${sourceName}`);
  }

  async function downloadTrack(track, opts) {
    if (track.source === "bili") {
      return downloadBilibili(track, opts);
    }
    if (track.source === "netease") {
      return downloadNetease(track, opts);
    }
    if (track.source === "itunes") {
      return downloadPreviewUrl(track.previewUrl, "itunes", "m4a", track, opts);
    }
    if (track.source === "deezer") {
      return downloadPreviewUrl(track.previewUrl, "deezer", "mp3", track, opts);
    }
    throw new Error(`未知音源：${track.source}`);
  }

  function getSourceOrder(sourcePref = "auto") {
    if (sourcePref === "auto") return ["bili", "netease", "itunes", "deezer"];
    return [sourcePref];
  }

  return {
    searchBySource,
    downloadTrack,
    getSourceOrder,
    searchBilibili,
    searchNetease,
    resolveNeteasePlayUrl,
    downloadNetease,
    searchItunes,
    searchDeezer,
  };
}

module.exports = {
  USER_AGENT,
  MAX_DOWNLOAD_BYTES,
  BILI_SEARCH_PAGE_SIZE,
  NETEASE_REAL_IP,
  NETEASE_COOKIE,
  PENALTY_TERMS,
  STRONG_PENALTY_TERMS,
  MILD_PENALTY_TERMS,
  HARD_PENALTY_TYPEIDS,
  NON_MUSIC_TYPEIDS,
  UserRangeError,
  TrackUnavailableError,
  isNeteaseTrialDuration,
  isNeteaseNotFoundUrl,
  looksLikeHtmlBuffer,
  prioritizeNeteaseTracks,
  stripHtml,
  parseDurationSec,
  formatTimeSec,
  scoreBiliItem,
  parseSidx,
  createMusicClient,
};
