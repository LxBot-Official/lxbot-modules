"use strict";

const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const http = require("node:http");
const { Resvg } = require("@resvg/resvg-js");
const { h } = require("@lxbot/plugin-sdk");
const { buildSvgCard } = require("./render_card");

const DEFAULT_SEEN_FILE = "/tmp/bilibili_card_seen.json";
const DEFAULT_DEDUP_WINDOW_MS = 120 * 1000;
const DEFAULT_DEDUP_EXPIRE_MS = 10 * 60 * 1000;
const STANDALONE_URL_RE = /^<?https?:\/\/\S+>?$/i;
const DETAIL_BUTTON_LABEL = "查看详情";
const VALID_BVID_RE = /^BV[a-zA-Z0-9]{10}$/;
const VALID_AID_RE = /^[1-9][0-9]*$/;

function resolveCardUrl(dataOrResult, fallback = null) {
  const bvidCandidates = [
    dataOrResult?.bvid,
    fallback?.type === "bvid" ? fallback.id : null,
  ];
  for (const raw of bvidCandidates) {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (VALID_BVID_RE.test(trimmed)) {
        return `https://www.bilibili.com/video/${trimmed}`;
      }
    }
  }
  const aidCandidates = [
    dataOrResult?.aid,
    fallback?.type === "aid" ? fallback.id : null,
  ];
  for (const raw of aidCandidates) {
    const str = raw !== null && raw !== undefined ? String(raw).trim() : "";
    if (VALID_AID_RE.test(str)) {
      return `https://www.bilibili.com/video/av${str}`;
    }
  }
  const urlCandidates = [dataOrResult?.url, typeof fallback === "string" ? fallback : null];
  for (const raw of urlCandidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    try {
      const u = new URL(raw.trim());
      const host = u.hostname.toLowerCase();
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      if (u.username || u.password || u.port) continue;
      if (["bilibili.com", "www.bilibili.com", "m.bilibili.com"].includes(host)) {
        const bvMatch = /^\/video\/(BV[a-zA-Z0-9]{10})\/?$/i.exec(u.pathname);
        if (bvMatch && VALID_BVID_RE.test(bvMatch[1])) {
          return `https://www.bilibili.com/video/${bvMatch[1]}`;
        }
        const avMatch = /^\/video\/av([1-9][0-9]*)\/?$/i.exec(u.pathname);
        if (avMatch) {
          return `https://www.bilibili.com/video/av${avMatch[1]}`;
        }
      }
    } catch {
      // ignore invalid fallback URL
    }
  }
  return "";
}

function buildCardMessage(result, fallbackUrl = "") {
  if (!result || result.skipped || !result.path) return undefined;
  const detailUrl = resolveCardUrl(result, fallbackUrl);
  return detailUrl
    ? [h.image(result.path), h.link(DETAIL_BUTTON_LABEL, detailUrl)]
    : h.image(result.path);
}

function loadSeenCache(seenFile = DEFAULT_SEEN_FILE) {
  try {
    if (!fs.existsSync(seenFile)) return {};
    const raw = fs.readFileSync(seenFile, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isRecentlySeen(seenCache, key, nowMs, windowMs = DEFAULT_DEDUP_WINDOW_MS) {
  if (!key || !seenCache || typeof seenCache !== "object") return false;
  const ts = seenCache[key];
  return typeof ts === "number" && Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts < windowMs;
}

function recordSeen(seenFile, keys, nowMs, expireMs = DEFAULT_DEDUP_EXPIRE_MS) {
  try {
    const cache = loadSeenCache(seenFile);
    const nextCache = {};
    for (const [k, ts] of Object.entries(cache)) {
      if (typeof ts === "number" && Number.isFinite(ts) && nowMs - ts <= expireMs) {
        nextCache[k] = ts;
      }
    }
    for (const k of keys) {
      if (k) nextCache[k] = nowMs;
    }
    const dir = path.dirname(seenFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(seenFile, JSON.stringify(nextCache));
  } catch {
    // ignore cache write failure
  }
}

function fetchBuffer(url, redirects = 4) {
  return new Promise((resolve, reject) => {
    if (redirects < 0) return reject(new Error(`Too many redirects: ${url}`));
    const client = url.startsWith("https") ? https : http;
    const req = client.get(
      url,
      {
        headers: {
          "User-Agent": "curl/8.5.0",
          Referer: "https://www.bilibili.com",
        },
      },
      (res) => {
        res.on("error", reject);
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          try {
            const nextUrl = new URL(res.headers.location, url).toString();
            resolve(fetchBuffer(nextUrl, redirects - 1));
          } catch (err) {
            reject(err);
          }
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Failed to fetch ${url}, status: ${res.statusCode}`));
        }
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks)));
      }
    );
    req.setTimeout(15_000, () => {
      req.destroy(new Error(`Request timeout: ${url}`));
    });
    req.on("error", reject);
  });
}

async function fetchJson(url) {
  const buf = await fetchBuffer(url);
  return JSON.parse(buf.toString("utf8"));
}

function formatCount(num) {
  if (num === null || num === undefined) return "-";
  if (num >= 100000000) return (num / 100000000).toFixed(1) + "亿";
  if (num >= 10000) return (num / 10000).toFixed(1) + "万";
  return String(num);
}

function formatDuration(seconds) {
  if (!seconds) return "00:00";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  const hCount = Math.floor(m / 60);
  const remM = m % 60;
  if (hCount > 0) {
    return `${String(hCount).padStart(2, "0")}:${String(remM).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

async function resolveUrl(input) {
  let s = input.trim();
  if (s.includes("b23.tv")) {
    try {
      const resp = await new Promise((resolve) => {
        const req = https.get(s, { headers: { "User-Agent": "Mozilla/5.0" } }, (res) => {
          const location = res.headers.location || s;
          res.resume();
          resolve(location);
        });
        req.setTimeout(10_000, () => {
          req.destroy();
          resolve(s);
        });
        req.on("error", () => resolve(s));
      });
      s = resp;
    } catch {
      // keep original url
    }
  }

  const bvMatch = s.match(/(BV[a-zA-Z0-9]{10})/i);
  if (bvMatch) return { type: "bvid", id: bvMatch[1] };

  const avMatch = s.match(/av([0-9]+)/i);
  if (avMatch) return { type: "aid", id: avMatch[1] };

  if (/^[0-9]+$/.test(s)) return { type: "aid", id: s };

  throw new Error("未识别出有效的 BV号 或 av号");
}

function extractVideoUrl(text) {
  if (typeof text !== "string") return null;
  const find = (value) => {
    const re = /https?:\/\/[^\s<>"'\]\[{}，。]+/gi;
    for (const match of value.matchAll(re)) {
      try {
        const url = new URL(match[0]);
        const host = url.hostname.toLowerCase();
        if (url.username || url.password || url.port) continue;
        if (
          (host === "b23.tv" && /^\/[a-zA-Z0-9]+\/?$/.test(url.pathname)) ||
          (["bilibili.com", "www.bilibili.com", "m.bilibili.com"].includes(host) &&
            /^\/video\/(?:BV[a-zA-Z0-9]{10}|av[0-9]+)\/?$/i.test(url.pathname))
        ) {
          url.search = "";
          url.hash = "";
          return url.toString();
        }
      } catch {
        // ignore invalid URL
      }
    }
    return null;
  };
  const jump = text.match(/\bjump_url\s*[:=]\s*["']?(https?:\/\/[^\s<>"'\]\[{}，。]+)/i);
  return (jump && find(jump[1])) || find(text);
}

function shouldPassthrough(session, text) {
  const isStandalone = STANDALONE_URL_RE.test(text) || Boolean(session.nativeShare);
  const hasExtraParts =
    (session.images && session.images.length > 0) ||
    (session.files && session.files.length > 0) ||
    (Array.isArray(session.mentions) && session.mentions.some((m) => !m.self));
  return (session.scene === "group" && Boolean(session.mentionsSelf)) || !isStandalone || hasExtraParts;
}

async function generateCard(
  targetUrl,
  {
    requestJson = fetchJson,
    requestBuffer = fetchBuffer,
    seenFile = DEFAULT_SEEN_FILE,
    dedupWindowMs = DEFAULT_DEDUP_WINDOW_MS,
    dedupExpireMs = DEFAULT_DEDUP_EXPIRE_MS,
    now = () => Date.now(),
    cacheDir = "/workspace/cache",
    outDir = "/workspace/out",
  } = {}
) {
  const normalizedUrl = extractVideoUrl(targetUrl);
  if (!normalizedUrl) {
    throw new Error("Requires a valid Bilibili video link");
  }
  const { type, id } = await resolveUrl(normalizedUrl);

  const nowMs = typeof now === "function" ? now() : Date.now();
  const seenCache = loadSeenCache(seenFile);
  const initialKey = type === "bvid" ? id : `av${id}`;
  if (
    isRecentlySeen(seenCache, initialKey, nowMs, dedupWindowMs) ||
    isRecentlySeen(seenCache, id, nowMs, dedupWindowMs)
  ) {
    return { skipped: true };
  }

  const apiUrl = `https://api.bilibili.com/x/web-interface/view?${type}=${id}`;
  const res = await requestJson(apiUrl);
  if (res.code !== 0) {
    throw new Error(`B站接口报错: ${res.message} (code: ${res.code})`);
  }

  const data = res.data;
  if (data.bvid && isRecentlySeen(seenCache, data.bvid, nowMs, dedupWindowMs)) {
    return { skipped: true };
  }

  if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

  const coverPath = path.join(cacheDir, `${data.bvid}_cover.jpg`);
  if (!fs.existsSync(coverPath) && data.pic) {
    let picUrl = data.pic;
    if (picUrl.startsWith("http://")) picUrl = "https://" + picUrl.slice(7);
    const coverBuf = await requestBuffer(picUrl);
    fs.writeFileSync(coverPath, coverBuf);
  }

  const facePath = path.join(cacheDir, `${data.bvid}_face.jpg`);
  const owner = data.owner || {};
  if (!fs.existsSync(facePath) && owner.face) {
    let faceUrl = owner.face;
    if (faceUrl.startsWith("http://")) faceUrl = "https://" + faceUrl.slice(7);
    try {
      const faceBuf = await requestBuffer(faceUrl);
      fs.writeFileSync(facePath, faceBuf);
    } catch {
      // avatar is optional
    }
  }

  const videoUrl = resolveCardUrl(data, { type, id }) || `https://www.bilibili.com/video/${data.bvid}`;
  const d = new Date(data.pubdate * 1000);
  const pubDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const stat = data.stat || {};
  const rawLines = String(data.desc || "")
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && s !== "-");
  const desc = rawLines[0] || "";
  const ownerName = owner.name || "未知UP主";

  const cardData = {
    title: data.title,
    coverPath,
    facePath: fs.existsSync(facePath) ? facePath : null,
    ownerName,
    pubDate,
    duration: formatDuration(data.duration),
    bvid: data.bvid,
    views: formatCount(stat.view),
    danmaku: formatCount(stat.danmaku),
    likes: formatCount(stat.like),
    coins: formatCount(stat.coin),
    favorites: formatCount(stat.favorite),
    shares: formatCount(stat.share),
    desc,
    url: videoUrl,
  };

  const svg = buildSvgCard(cardData);
  const outSvgPath = path.join(cacheDir, `${data.bvid}.svg`);
  fs.writeFileSync(outSvgPath, svg);

  const resvg = new Resvg(svg, {
    fitTo: { mode: "zoom", value: 2 },
  });
  const pngData = resvg.render();
  fs.mkdirSync(outDir, { recursive: true });
  const outPngPath = path.join(outDir, `bili_${data.bvid}.png`);
  fs.writeFileSync(outPngPath, pngData.asPng());

  const keysToRecord = [data.bvid];
  if (initialKey && initialKey !== data.bvid) keysToRecord.push(initialKey);
  if (data.aid) keysToRecord.push(`av${data.aid}`);
  recordSeen(seenFile, keysToRecord, nowMs, dedupExpireMs);

  return { skipped: false, path: outPngPath, bvid: data.bvid, url: resolveCardUrl(data, { type, id }) };
}

function apply(ctx, config = {}) {
  ctx.middleware(async (session, next) => {
    if (session.replyTo) return next();
    const text = (session.content || "").trim();
    if (!text || text.startsWith("/")) return next();

    const targetUrl = extractVideoUrl(text);
    if (!targetUrl) return next();

    const run = async () => {
      const result = await generateCard(targetUrl, config);
      return buildCardMessage(result, targetUrl);
    };

    if (shouldPassthrough(session, text)) {
      session.background(() => run());
      return next();
    }

    session.consume();
    return run();
  });
}

module.exports = {
  name: "bilibili_card",
  apply,
  generateCard,
  resolveCardUrl,
  buildCardMessage,
  DETAIL_BUTTON_LABEL,
  resolveUrl,
  extractVideoUrl,
  shouldPassthrough,
  formatCount,
  formatDuration,
  loadSeenCache,
  isRecentlySeen,
  recordSeen,
  DEFAULT_SEEN_FILE,
};
