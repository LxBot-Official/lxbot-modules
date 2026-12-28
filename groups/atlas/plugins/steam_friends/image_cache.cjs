"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const AVATAR_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const GAME_IMAGE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_IMAGE_TIMEOUT_MS = 6_000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_CACHE_FILES = 200;

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function svgToDataUri(svg) {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

// Authentic Steam default "?" avatar placeholder
const DEFAULT_AVATAR_DATA_URI = svgToDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#3a4c5e"/>
        <stop offset="100%" stop-color="#1d2733"/>
      </linearGradient>
    </defs>
    <rect width="128" height="128" fill="url(#bg)"/>
    <circle cx="64" cy="48" r="22" fill="#8b9db0" opacity="0.72"/>
    <path d="M26 116c2-24 19-38 38-38s36 14 38 38" fill="#8b9db0" opacity="0.72"/>
  </svg>`
);

// Sleek 184x69 (8:3) placeholder for Steam game when cover image unavailable
const DEFAULT_GAME_CAPSULE_DATA_URI = svgToDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 184 69">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#27394c"/>
        <stop offset="100%" stop-color="#16212d"/>
      </linearGradient>
    </defs>
    <rect width="184" height="69" fill="url(#g)"/>
    <rect x="0.5" y="0.5" width="183" height="68" fill="none" stroke="#3b536b" stroke-opacity="0.45"/>
    <g transform="translate(92 34.5)" fill="none" stroke="#90ba3c" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity="0.82">
      <path d="M-16 -7h32c5 0 9 4 10 9l2 10c1 4-2 7-6 7-3 0-5-1.5-7-4l-3-4h-16l-3 4c-2 2.5-4 4-7 4-4 0-7-3-6-7l2-10c1-5 5-9 10-9z"/>
      <path d="M-12 0v6M-15 3h6"/>
      <circle cx="10" cy="1" r="1.4" fill="#90ba3c" stroke="none"/>
      <circle cx="14" cy="4" r="1.4" fill="#90ba3c" stroke="none"/>
    </g>
  </svg>`
);

// Sleek 184x69 (8:3) placeholder for Non-Steam game
const NON_STEAM_CAPSULE_DATA_URI = svgToDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 184 69">
    <defs>
      <linearGradient id="ng" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#243a34"/>
        <stop offset="100%" stop-color="#162328"/>
      </linearGradient>
    </defs>
    <rect width="184" height="69" fill="url(#ng)"/>
    <rect x="0.5" y="0.5" width="183" height="68" fill="none" stroke="#90ba3c" stroke-opacity="0.32"/>
    <g transform="translate(52 34.5)" fill="none" stroke="#90ba3c" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="0.9">
      <path d="M-13 -6h26c4 0 7 3 8 7l1.5 8c.8 3.2-1.5 5.8-4.8 5.8-2.4 0-4-1.2-5.5-3.2L10 8.5H-10l-2.2 3.1c-1.5 2-3.1 3.2-5.5 3.2-3.3 0-5.6-2.6-4.8-5.8l1.5-8c1-4 4-7 8-7z"/>
      <path d="M-9 0v5M-11.5 2.5h5"/>
      <circle cx="8" cy="1" r="1.2" fill="#90ba3c" stroke="none"/>
      <circle cx="11.5" cy="3.5" r="1.2" fill="#90ba3c" stroke="none"/>
    </g>
    <text x="86" y="39" fill="#a8cf59" font-family="Noto Sans CJK SC, Noto Sans CJK JP" font-size="11.5" font-weight="700" letter-spacing="0.6">NON-STEAM</text>
  </svg>`
);

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function hasProxyEnv() {
  return Boolean(
    process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy
  );
}

function combineSignals(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (externalSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return externalSignal || timeoutSignal;
}

async function fetchBufferWithCurl(url, { timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS, signal, followRedirects = true } = {}) {
  const maxSeconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  const { stdout } = await execFileAsync(
    "curl",
    [
      followRedirects ? "-fsSL" : "-fsS",
      "--max-time",
      maxSeconds,
      "--max-filesize",
      String(MAX_IMAGE_BYTES),
      "-H",
      `User-Agent: ${USER_AGENT}`,
      "-H",
      "Accept: image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      url,
    ],
    {
      encoding: "buffer",
      maxBuffer: MAX_IMAGE_BYTES + 64 * 1024,
      timeout: timeoutMs + 2000,
      signal,
    }
  );
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

async function defaultFetchBuffer(url, { timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS, signal, followRedirects = true } = {}) {
  const useNodeFetchFirst =
    typeof globalThis.fetch === "function" &&
    (!hasProxyEnv() || process.env.NODE_USE_ENV_PROXY === "1");

  if (useNodeFetchFirst) {
    try {
      const res = await globalThis.fetch(url, {
        method: "GET",
        redirect: followRedirects ? "follow" : "error",
        signal: combineSignals(timeoutMs, signal),
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        },
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const arr = await res.arrayBuffer();
      if (arr.byteLength > MAX_IMAGE_BYTES) {
        throw new Error(`Image too large: ${arr.byteLength} bytes`);
      }
      return Buffer.from(arr);
    } catch (err) {
      if (signal?.aborted) throw err;
      // Never double-hit Steam CDN on HTTP status errors (e.g. 429/404)
      if (err && typeof err.status === "number") throw err;
      if (!hasProxyEnv()) throw err;
    }
  }

  return fetchBufferWithCurl(url, { timeoutMs, signal, followRedirects });
}

function cacheFilePathFor(cacheDir, kind, url) {
  const hash = crypto.createHash("sha256").update(String(url)).digest("hex").slice(0, 24);
  const safeKind = kind === "game" ? "game" : "avatar";
  return path.join(cacheDir, `${safeKind}_${hash}.img`);
}

function pruneCacheDir(cacheDir, maxFiles = MAX_CACHE_FILES) {
  try {
    const names = fs.readdirSync(cacheDir).filter((n) => n.endsWith(".img"));
    if (names.length <= maxFiles) return;
    const entries = names
      .map((name) => {
        const full = path.join(cacheDir, name);
        try {
          const stat = fs.statSync(full);
          return { full, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const old of entries.slice(maxFiles)) {
      try {
        fs.rmSync(old.full, { force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function writeBufferAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${rand}.tmp`);
  try {
    fs.writeFileSync(tmpPath, buf, { mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function createImageCache(options = {}) {
  const getCacheDir =
    typeof options.getCacheDir === "function"
      ? options.getCacheDir
      : () => options.cacheDir || "/workspace/steam-friends/cache";
  const fetchBuffer =
    typeof options.fetchBuffer === "function" ? options.fetchBuffer : defaultFetchBuffer;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const avatarTtlMs =
    typeof options.avatarTtlMs === "number" && options.avatarTtlMs > 0
      ? options.avatarTtlMs
      : AVATAR_TTL_MS;
  const gameTtlMs =
    typeof options.gameTtlMs === "number" && options.gameTtlMs > 0
      ? options.gameTtlMs
      : GAME_IMAGE_TTL_MS;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_IMAGE_TIMEOUT_MS;
  const maxFiles =
    typeof options.maxFiles === "number" && options.maxFiles > 0
      ? options.maxFiles
      : MAX_CACHE_FILES;

  const inFlight = new Map();

  function readFreshFromDisk(filePath, ttlMs) {
    try {
      const stat = fs.statSync(filePath);
      const ageMs = nowFn() - stat.mtimeMs;
      if (stat.isFile() && stat.size <= MAX_IMAGE_BYTES && ageMs >= 0 && ageMs < ttlMs) {
        const buf = fs.readFileSync(filePath);
        const mime = detectImageMime(buf);
        if (mime) {
          return `data:${mime};base64,${buf.toString("base64")}`;
        }
      }
    } catch {
      // cache miss
    }
    return null;
  }

  function readStaleFromDisk(filePath) {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) return null;
      const buf = fs.readFileSync(filePath);
      const mime = detectImageMime(buf);
      if (mime) {
        return `data:${mime};base64,${buf.toString("base64")}`;
      }
    } catch {
      // not present
    }
    return null;
  }

  async function getImageDataUri(url, kind = "avatar", { signal, fallback, followRedirects = true } = {}) {
    const defaultFallback =
      fallback !== undefined
        ? fallback
        : kind === "game"
        ? DEFAULT_GAME_CAPSULE_DATA_URI
        : DEFAULT_AVATAR_DATA_URI;

    if (!url || typeof url !== "string") {
      return defaultFallback;
    }
    if (url.startsWith("data:image/")) {
      return url;
    }
    if (!/^https?:\/\//i.test(url)) {
      return defaultFallback;
    }

    const cacheDir = getCacheDir();
    const ttlMs = kind === "game" ? gameTtlMs : avatarTtlMs;
    const filePath = cacheFilePathFor(cacheDir, kind, url);

    const fresh = readFreshFromDisk(filePath, ttlMs);
    if (fresh) {
      return fresh;
    }

    const flightKey = `${cacheDir}::${kind}::${followRedirects}::${url}`;
    if (inFlight.has(flightKey)) {
      const shared = await inFlight.get(flightKey);
      return shared || defaultFallback;
    }

    const promise = (async () => {
      try {
        const raw = await fetchBuffer(url, { timeoutMs, signal, followRedirects });
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (buf.length > MAX_IMAGE_BYTES) {
          return null;
        }
        const mime = detectImageMime(buf);
        if (!mime) {
          return null;
        }
        try {
          writeBufferAtomic(filePath, buf);
          const tsSec = nowFn() / 1000;
          fs.utimesSync(filePath, tsSec, tsSec);
          pruneCacheDir(cacheDir, maxFiles);
        } catch {
          // still return downloaded data even if disk cache write failed
        }
        return `data:${mime};base64,${buf.toString("base64")}`;
      } catch (err) {
        if (signal?.aborted) throw err;
        // If download failed (e.g. transient error or 429), reuse stale cached copy if available!
        return readStaleFromDisk(filePath);
      }
    })();

    inFlight.set(flightKey, promise);
    try {
      const result = await promise;
      return result || defaultFallback;
    } finally {
      inFlight.delete(flightKey);
    }
  }

  return {
    getImageDataUri,
    getAvatarDataUri(url, opts) {
      return getImageDataUri(url, "avatar", opts);
    },
    // A batch deadline can fire before a queued download even starts. Peek
    // without refreshing the timestamp or caching a negative result.
    peekGameCapsule(url) {
      return readFreshFromDisk(cacheFilePathFor(getCacheDir(), "game", url), Infinity);
    },
    getGameCapsuleDataUri(url, opts) {
      return getImageDataUri(url, "game", opts);
    },
  };
}

module.exports = {
  AVATAR_TTL_MS,
  GAME_IMAGE_TTL_MS,
  DEFAULT_IMAGE_TIMEOUT_MS,
  MAX_IMAGE_BYTES,
  MAX_CACHE_FILES,
  DEFAULT_AVATAR_DATA_URI,
  DEFAULT_GAME_CAPSULE_DATA_URI,
  NON_STEAM_CAPSULE_DATA_URI,
  detectImageMime,
  cacheFilePathFor,
  defaultFetchBuffer,
  createImageCache,
};
