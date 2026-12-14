"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

let sharp;
try {
  sharp = require("sharp");
} catch {
  sharp = require("/opt/lxbot/npm/lib/node_modules/sharp");
}

const DEFAULT_OUT_DIR = "/workspace/out";

const STATIC_SINGLE_MAX_SIDE = 2048;
const STATIC_MULTI_MAX_SIDE = 1024;
const MAX_GIF_FRAMES = 80;
const MAX_ANIMATED_INPUT_FRAMES = 2000;
const MAX_ANIMATED_FRAME_PIXELS = 4096 * 4096;
const MAX_SHARP_ANIMATED_INPUT_PIXELS = 120_000_000;
const MAX_GIF_OUTPUT_BYTES = 12 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 30_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ALL_DIRECTIONS = ["left", "right", "top", "bottom"];

const DIRECTION_LABELS = {
  left: "左对称",
  right: "右对称",
  top: "上对称",
  bottom: "下对称",
};

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".tif",
  ".tiff",
  ".avif",
  ".heic",
  ".heif",
]);

const USAGE_TEXT =
  "请附带图片或引用一张图片使用，例如：/对称、/对称 左（支持 左/右/上/下/四向，默认四向，一次发送四张对称图）";

const DIRECTION_ALIASES = new Map([
  ["", "all"],
  ["四向", "all"],
  ["四", "all"],
  ["4", "all"],
  ["全", "all"],
  ["全向", "all"],
  ["全部", "all"],
  ["all", "all"],
  ["quad", "all"],
  ["four", "all"],
  ["4way", "all"],

  ["左", "left"],
  ["左向", "left"],
  ["左边", "left"],
  ["左侧", "left"],
  ["left", "left"],
  ["l", "left"],

  ["右", "right"],
  ["右向", "right"],
  ["右边", "right"],
  ["右侧", "right"],
  ["right", "right"],
  ["r", "right"],

  ["上", "top"],
  ["上向", "top"],
  ["上边", "top"],
  ["上侧", "top"],
  ["顶", "top"],
  ["top", "top"],
  ["up", "top"],
  ["t", "top"],
  ["u", "top"],

  ["下", "bottom"],
  ["下向", "bottom"],
  ["下边", "bottom"],
  ["下侧", "bottom"],
  ["底", "bottom"],
  ["bottom", "bottom"],
  ["down", "bottom"],
  ["b", "bottom"],
  ["d", "bottom"],
]);

const HELP_TOKENS = new Set(["help", "h", "-h", "--help", "帮助", "?", "？"]);

const REGEX_DIRECTION_RE =
  /^\s*(?:(?:([左右上下][向边侧]?|四向|全向?)\s*对称)|(?:对称(?:\s*([左右上下][向边侧]?|四向|全向?|all|left|right|top|up|bottom|down|[lrtubd4]))?))\s*$/i;

function parseDirectionToken(rawToken) {
  if (rawToken == null) return "all";
  const cleaned = String(rawToken).trim().toLowerCase();
  if (!cleaned) return "all";
  if (DIRECTION_ALIASES.has(cleaned)) {
    return DIRECTION_ALIASES.get(cleaned);
  }
  const stripped = cleaned.replace(/(?:对称|镜像)$/u, "").trim();
  if (stripped && DIRECTION_ALIASES.has(stripped)) {
    return DIRECTION_ALIASES.get(stripped);
  }
  return null;
}

function resolveCommandDirection(rawArgs) {
  const trimmed = typeof rawArgs === "string" ? rawArgs.trim() : "";
  if (!trimmed) {
    return { direction: "all" };
  }
  const lower = trimmed.toLowerCase();
  if (HELP_TOKENS.has(lower)) {
    return { direction: null, help: true };
  }
  const direct = parseDirectionToken(trimmed);
  if (direct) {
    return { direction: direct };
  }
  const firstToken = trimmed.split(/\s+/)[0];
  if (HELP_TOKENS.has(firstToken.toLowerCase())) {
    return { direction: null, help: true };
  }
  const fromFirst = parseDirectionToken(firstToken);
  if (fromFirst) {
    return { direction: fromFirst };
  }
  return { direction: null, invalidArg: trimmed };
}

function matchRegexDirection(rawText) {
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text || text.startsWith("/")) {
    return null;
  }
  const match = REGEX_DIRECTION_RE.exec(text);
  if (!match) {
    return null;
  }
  const parsed = parseDirectionToken(match[1] || match[2] || "");
  return parsed ? { direction: parsed } : null;
}

// A mention can be left in the text even when the SDK also lists it in
// session.mentions. Only remove exact mention labels at the boundaries.
function withoutMentions(text, session) {
  if (!text || !session.mentions?.length) return text;
  let result = text.trim();
  const labels = new Set();
  for (const member of session.mentions) {
    for (const value of [member.memberNickname, member.nickname, member.userId]) {
      if (value?.trim()) labels.add(`@${value.trim()}`);
    }
    if (member.userId) {
      labels.add(`<@${member.userId}>`);
      labels.add(`<@!${member.userId}>`);
    }
  }
  const ordered = [...labels].sort((a, b) => b.length - a.length);
  for (let i = 0; i < session.mentions.length; i++) {
    const label = ordered.find(s => result.startsWith(s) || result.endsWith(s));
    if (!label) break;
    result = (result.startsWith(label) ? result.slice(label.length) : result.slice(0, -label.length)).trim();
  }
  return result;
}

function isReadableFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function isImageFileAttachment(file) {
  if (!file || typeof file !== "object" || file.kind !== "file") return false;
  const filename = String(file.name || file.path || "");
  return IMAGE_EXTENSIONS.has(path.extname(filename).toLowerCase());
}

function findTargetImage(session) {
  const images = Array.isArray(session?.images) ? session.images : [];
  let quotedCandidate = null;

  for (const img of images) {
    const filePath = typeof img?.path === "string" ? img.path.trim() : "";
    if (!isReadableFile(filePath)) continue;
    if (!img.quoted) {
      return filePath;
    }
    if (!quotedCandidate) {
      quotedCandidate = filePath;
    }
  }

  const files = Array.isArray(session?.files) ? session.files : [];
  for (const file of files) {
    if (!isImageFileAttachment(file)) continue;
    const filePath = typeof file.path === "string" ? file.path.trim() : "";
    if (!isReadableFile(filePath)) continue;
    if (!file.quoted) {
      return filePath;
    }
    if (!quotedCandidate) {
      quotedCandidate = filePath;
    }
  }

  return quotedCandidate;
}

function toAlignedUint32View(buf) {
  if (buf.byteOffset % 4 === 0 && buf.byteLength % 4 === 0) {
    return new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength >>> 2);
  }
  const copy = Buffer.from(buf);
  return new Uint32Array(copy.buffer, copy.byteOffset, copy.byteLength >>> 2);
}

function ensureMinDimensions(srcData, w, h) {
  if (w >= 2 && h >= 2) {
    return { data: srcData, width: w, height: h };
  }
  const newW = Math.max(2, w);
  const newH = Math.max(2, h);
  const src32 = toAlignedUint32View(srcData);
  const outBuf = Buffer.allocUnsafe(newW * newH * 4);
  const dst32 = new Uint32Array(outBuf.buffer, outBuf.byteOffset, newW * newH);

  for (let y = 0; y < newH; y++) {
    const srcY = Math.min(y, h - 1);
    const srcRow = srcY * w;
    const dstRow = y * newW;
    for (let x = 0; x < newW; x++) {
      const srcX = Math.min(x, w - 1);
      dst32[dstRow + x] = src32[srcRow + srcX];
    }
  }
  return { data: outBuf, width: newW, height: newH };
}

function applySymmetryToFrame(srcData, w, h, direction) {
  if (direction === "left" || direction === "right") {
    if (w < 2) {
      const expanded = ensureMinDimensions(srcData, w, h);
      return applySymmetryToFrame(expanded.data, expanded.width, h, direction);
    }
    const halfW = Math.floor(w / 2);
    const outW = halfW * 2;
    const outH = h;
    const src32 = toAlignedUint32View(srcData);
    const outBuf = Buffer.allocUnsafe(outW * outH * 4);
    const dst32 = new Uint32Array(outBuf.buffer, outBuf.byteOffset, outW * outH);

    if (direction === "left") {
      for (let y = 0; y < outH; y++) {
        const srcRow = y * w;
        const dstRow = y * outW;
        for (let x = 0; x < halfW; x++) {
          const px = src32[srcRow + x];
          dst32[dstRow + x] = px;
          dst32[dstRow + (outW - 1 - x)] = px;
        }
      }
    } else {
      const startX = w - halfW;
      for (let y = 0; y < outH; y++) {
        const srcRow = y * w + startX;
        const dstRow = y * outW;
        for (let x = 0; x < halfW; x++) {
          const px = src32[srcRow + x];
          dst32[dstRow + halfW + x] = px;
          dst32[dstRow + (halfW - 1 - x)] = px;
        }
      }
    }
    return { data: outBuf, width: outW, height: outH };
  }

  if (direction === "top" || direction === "bottom") {
    if (h < 2) {
      const expanded = ensureMinDimensions(srcData, w, h);
      return applySymmetryToFrame(expanded.data, w, expanded.height, direction);
    }
    const halfH = Math.floor(h / 2);
    const outW = w;
    const outH = halfH * 2;
    const src32 = toAlignedUint32View(srcData);
    const outBuf = Buffer.allocUnsafe(outW * outH * 4);
    const dst32 = new Uint32Array(outBuf.buffer, outBuf.byteOffset, outW * outH);

    if (direction === "top") {
      for (let y = 0; y < halfH; y++) {
        const rowSlice = src32.subarray(y * w, (y + 1) * w);
        dst32.set(rowSlice, y * outW);
        dst32.set(rowSlice, (outH - 1 - y) * outW);
      }
    } else {
      const startY = h - halfH;
      for (let y = 0; y < halfH; y++) {
        const srcY = startY + y;
        const rowSlice = src32.subarray(srcY * w, (srcY + 1) * w);
        dst32.set(rowSlice, (halfH + y) * outW);
        dst32.set(rowSlice, (halfH - 1 - y) * outW);
      }
    }
    return { data: outBuf, width: outW, height: outH };
  }

  throw new Error(`Unsupported symmetry direction: ${direction}`);
}

function makeOutputPath(outDir, ext, suffix) {
  fs.mkdirSync(outDir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  const tag = suffix ? `-${suffix}` : "";
  return path.join(outDir, `symmetry-${Date.now()}${tag}-${rand}.${ext}`);
}

function cleanupFiles(paths) {
  for (const filePath of paths) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

function computeFittedDimensions(w, h, maxSide) {
  const longest = Math.max(w, h);
  if (longest <= maxSide) {
    return { width: w, height: h, resized: false };
  }
  const scale = maxSide / longest;
  return {
    width: Math.max(2, Math.round(w * scale)),
    height: Math.max(2, Math.round(h * scale)),
    resized: true,
  };
}

async function processStaticImage(inputPath, direction, outDir, meta, signal) {
  const directions = direction === "all" ? ALL_DIRECTIONS : [direction];
  const maxSide = direction === "all" ? STATIC_MULTI_MAX_SIDE : STATIC_SINGLE_MAX_SIDE;
  const orientation = meta?.orientation || 1;
  const rotated = orientation >= 5 && orientation <= 8;
  const rawW = rotated ? meta?.height : meta?.width;
  const rawH = rotated ? meta?.width : meta?.height;

  let pipeline = sharp(inputPath).rotate();
  if (!rawW || !rawH || Math.max(rawW, rawH) > maxSide) {
    pipeline = pipeline.resize({
      width: maxSide,
      height: maxSide,
      fit: "inside",
      withoutEnlargement: true,
    });
  }

  const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const premultiplied = Boolean(info.premultiplied);
  const images = [];
  const writtenPaths = [];

  try {
    for (const dir of directions) {
      signal?.throwIfAborted?.();
      const transformed = applySymmetryToFrame(data, info.width, info.height, dir);
      const outPath = makeOutputPath(outDir, "png", dir);
      await sharp(transformed.data, {
        raw: {
          width: transformed.width,
          height: transformed.height,
          channels: 4,
          premultiplied,
        },
      })
        .png({ compressionLevel: 6 })
        .toFile(outPath);
      writtenPaths.push(outPath);
      images.push({
        direction: dir,
        label: DIRECTION_LABELS[dir],
        path: outPath,
        animated: false,
        width: transformed.width,
        height: transformed.height,
      });
    }
  } catch (err) {
    cleanupFiles(writtenPaths);
    throw err;
  }

  return {
    direction,
    animated: false,
    images,
  };
}

function detectApngInfo(filePath) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    if (fileSize < 33) return null;

    fd = fs.openSync(filePath, "r");
    const sig = Buffer.alloc(8);
    if (fs.readSync(fd, sig, 0, 8, 0) !== 8 || !sig.equals(PNG_SIGNATURE)) {
      return null;
    }

    const header = Buffer.alloc(8);
    let offset = 8;
    for (let chunks = 0; chunks < 64 && offset + 12 <= fileSize; chunks++) {
      if (fs.readSync(fd, header, 0, 8, offset) !== 8) break;
      const len = header.readUInt32BE(0);
      const type = header.toString("ascii", 4, 8);
      if (len > fileSize || offset + 12 + len > fileSize) break;

      if (type === "acTL" && len >= 8) {
        const payload = Buffer.alloc(8);
        if (fs.readSync(fd, payload, 0, 8, offset + 8) === 8) {
          const pages = payload.readUInt32BE(0);
          const loop = payload.readUInt32BE(4);
          if (pages > 1) {
            return { isApng: true, pages, loop };
          }
        }
        return null;
      }

      if (type === "IDAT" || type === "IEND") {
        return null;
      }

      offset += 12 + len;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function normalizeFrameDelays(totalFrames, rawDelays) {
  let fallbackDelay = 100;
  if (Array.isArray(rawDelays)) {
    for (const d of rawDelays) {
      if (Number.isFinite(d) && d > 0) {
        fallbackDelay = d;
        break;
      }
    }
  }

  const normalized = new Array(totalFrames);
  for (let i = 0; i < totalFrames; i++) {
    const d = Array.isArray(rawDelays) ? rawDelays[i] : undefined;
    normalized[i] = Number.isFinite(d) && d > 0 ? d : fallbackDelay;
  }
  return normalized;
}

function sampleAnimatedFrames(totalFrames, rawDelays, maxFrames = MAX_GIF_FRAMES) {
  const normDelays = normalizeFrameDelays(totalFrames, rawDelays);
  const limit = Math.max(2, Math.floor(maxFrames));

  if (totalFrames <= limit) {
    const indices = new Array(totalFrames);
    const delays = new Array(totalFrames);
    for (let i = 0; i < totalFrames; i++) {
      indices[i] = i;
      delays[i] = Math.max(10, Math.round(normDelays[i]));
    }
    return { indices, delays, sampled: false };
  }

  const indices = new Array(limit);
  const delays = new Array(limit);
  let cumRawMs = 0;
  let prevQuantizedCumMs = 0;

  for (let k = 0; k < limit; k++) {
    const start = Math.floor((k * totalFrames) / limit);
    const end = Math.floor(((k + 1) * totalFrames) / limit);
    let best = start;
    let bucketDuration = 0;
    for (let i = start; i < end; i++) {
      const d = normDelays[i];
      bucketDuration += d;
      if (d > normDelays[best]) {
        best = i;
      }
    }

    cumRawMs += bucketDuration;
    const targetCumMs = Math.round(cumRawMs / 10) * 10;
    let frameDelay = targetCumMs - prevQuantizedCumMs;
    if (frameDelay < 10) {
      frameDelay = 10;
    }
    prevQuantizedCumMs += frameDelay;

    indices[k] = best;
    delays[k] = frameDelay;
  }

  return { indices, delays, sampled: true };
}

async function resizeRawFrames(frames, frameW, frameH, targetW, targetH, premultiplied) {
  if (frameW === targetW && frameH === targetH) {
    return { frames, width: frameW, height: frameH, premultiplied };
  }

  const resizedFrames = new Array(frames.length);
  let outPremultiplied = premultiplied;
  const batchSize = 8;

  for (let start = 0; start < frames.length; start += batchSize) {
    const batch = [];
    const end = Math.min(frames.length, start + batchSize);
    for (let i = start; i < end; i++) {
      batch.push(
        sharp(frames[i], {
          raw: {
            width: frameW,
            height: frameH,
            channels: 4,
            premultiplied,
          },
        })
          .resize(targetW, targetH, { fit: "fill" })
          .raw()
          .toBuffer({ resolveWithObject: true })
      );
    }
    const results = await Promise.all(batch);
    for (let j = 0; j < results.length; j++) {
      resizedFrames[start + j] = results[j].data;
      if (start === 0 && j === 0) {
        outPremultiplied = Boolean(results[j].info.premultiplied);
      }
    }
  }

  return {
    frames: resizedFrames,
    width: targetW,
    height: targetH,
    premultiplied: outPremultiplied,
  };
}

async function decodeAnimatedWithSharp(inputPath, meta, maxSide, maxFrames) {
  const pages = meta.pages || 1;
  if (pages <= 1 || pages > MAX_ANIMATED_INPUT_FRAMES) {
    throw new Error(`Animated frame count ${pages} out of range (2..${MAX_ANIMATED_INPUT_FRAMES})`);
  }
  if (!meta.width || !meta.height) {
    throw new Error("Missing animated image dimensions");
  }
  if (meta.width * meta.height > MAX_ANIMATED_FRAME_PIXELS) {
    throw new Error("Animated single frame pixel count exceeds limit");
  }
  if (meta.width * meta.height * pages > MAX_SHARP_ANIMATED_INPUT_PIXELS) {
    throw new Error("Animated image total pixel count exceeds sharp decode budget");
  }

  const { data, info } = await sharp(inputPath, {
    animated: true,
    limitInputPixels: MAX_SHARP_ANIMATED_INPUT_PIXELS,
  })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const actualPages = info.pages || pages;
  const frameW = info.width;
  const frameH = info.pageHeight || Math.floor(info.height / actualPages);

  if (actualPages <= 1 || frameH < 1 || frameH * actualPages !== info.height) {
    throw new Error(
      `Unexpected animated raw geometry: ${info.width}x${info.height}, pages=${actualPages}, pageHeight=${info.pageHeight}`
    );
  }

  const sampled = sampleAnimatedFrames(actualPages, meta.delay, maxFrames);
  const frameByteLen = frameW * frameH * 4;
  const selectedFrames = sampled.indices.map((idx) =>
    Buffer.from(data.subarray(idx * frameByteLen, (idx + 1) * frameByteLen))
  );

  const fitted = computeFittedDimensions(frameW, frameH, maxSide);
  const prepared = await resizeRawFrames(
    selectedFrames,
    frameW,
    frameH,
    fitted.width,
    fitted.height,
    Boolean(info.premultiplied)
  );

  return {
    frames: prepared.frames,
    width: prepared.width,
    height: prepared.height,
    delays: sampled.delays,
    loop: typeof meta.loop === "number" ? meta.loop : 0,
    premultiplied: prepared.premultiplied,
    originalPages: actualPages,
    sampled: sampled.sampled,
    decoder: "sharp",
  };
}

async function decodeAnimatedWithFfmpeg(inputPath, maxSide, maxFrames, fallbackMeta, signal) {
  const probeRes = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height:frame=duration_time,pkt_duration_time",
      "-of",
      "json",
      inputPath,
    ],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: FFMPEG_TIMEOUT_MS,
      signal,
    }
  );

  const parsed = JSON.parse(probeRes.stdout || "{}");
  const probeFrames = Array.isArray(parsed.frames) ? parsed.frames : [];
  const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
  const totalFrames = probeFrames.length;
  const srcW = Number(stream?.width) || Number(fallbackMeta?.width) || 0;
  const srcH = Number(stream?.height) || Number(fallbackMeta?.height) || 0;

  if (totalFrames <= 1 || totalFrames > MAX_ANIMATED_INPUT_FRAMES) {
    throw new Error(
      `ffprobe frame count ${totalFrames} out of range (2..${MAX_ANIMATED_INPUT_FRAMES})`
    );
  }
  if (!srcW || !srcH || srcW * srcH > MAX_ANIMATED_FRAME_PIXELS) {
    throw new Error(`Invalid animated dimensions from ffprobe: ${srcW}x${srcH}`);
  }

  const rawDelays = probeFrames.map((f, i) => {
    const sec = Number.parseFloat(f?.duration_time ?? f?.pkt_duration_time);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.round(sec * 1000);
    }
    const fallback = Array.isArray(fallbackMeta?.delay) ? fallbackMeta.delay[i] : undefined;
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 100;
  });

  const sampled = sampleAnimatedFrames(totalFrames, rawDelays, maxFrames);
  const fitted = computeFittedDimensions(srcW, srcH, maxSide);

  const vfParts = [];
  if (sampled.indices.length < totalFrames) {
    const selectExpr = sampled.indices.map((idx) => `eq(n\\,${idx})`).join("+");
    vfParts.push(`select=${selectExpr}`);
  }
  if (fitted.resized) {
    vfParts.push(`scale=${fitted.width}:${fitted.height}:flags=lanczos`);
  }

  const ffmpegArgs = ["-v", "error", "-i", inputPath];
  if (vfParts.length > 0) {
    ffmpegArgs.push("-vf", vfParts.join(","));
  }
  ffmpegArgs.push("-vsync", "0", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1");

  const frameByteLen = fitted.width * fitted.height * 4;
  const maxBuffer = Math.max(16 * 1024 * 1024, frameByteLen * (sampled.indices.length + 2));

  const decodeRes = await execFileAsync("ffmpeg", ffmpegArgs, {
    encoding: "buffer",
    maxBuffer,
    timeout: FFMPEG_TIMEOUT_MS,
    signal,
  });

  const rawBuf = Buffer.isBuffer(decodeRes.stdout)
    ? decodeRes.stdout
    : Buffer.from(decodeRes.stdout || "");
  const decodedCount = Math.floor(rawBuf.length / frameByteLen);
  if (decodedCount < 2) {
    throw new Error(`ffmpeg decoded only ${decodedCount} animated frame(s)`);
  }

  const frameCount = Math.min(decodedCount, sampled.delays.length);
  const frames = new Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    frames[i] = Buffer.from(rawBuf.subarray(i * frameByteLen, (i + 1) * frameByteLen));
  }

  const delays = sampled.delays.slice(0, frameCount);
  if (frameCount < sampled.delays.length) {
    let extraMs = 0;
    for (let i = frameCount; i < sampled.delays.length; i++) {
      extraMs += sampled.delays[i];
    }
    delays[frameCount - 1] += extraMs;
  }

  return {
    frames,
    width: fitted.width,
    height: fitted.height,
    delays,
    loop: typeof fallbackMeta?.loop === "number" ? fallbackMeta.loop : 0,
    premultiplied: false,
    originalPages: totalFrames,
    sampled: sampled.sampled || frameCount < totalFrames,
    decoder: "ffmpeg",
  };
}

async function encodeSymmetryGif(frames, frameW, frameH, delays, direction, encodeOpts) {
  let outW = 0;
  let outH = 0;
  let outAllBuf = null;

  for (let p = 0; p < frames.length; p++) {
    const transformed = applySymmetryToFrame(frames[p], frameW, frameH, direction);
    if (p === 0) {
      outW = transformed.width;
      outH = transformed.height;
      outAllBuf = Buffer.allocUnsafe(outW * outH * frames.length * 4);
    }
    transformed.data.copy(outAllBuf, p * outW * outH * 4);
  }

  const gifBuf = await sharp(outAllBuf, {
    raw: {
      width: outW,
      height: outH * frames.length,
      channels: 4,
      pageHeight: outH,
      premultiplied: Boolean(encodeOpts.premultiplied),
    },
  })
    .gif({
      delay: delays,
      loop: encodeOpts.loop,
      effort: encodeOpts.effort,
      colours: encodeOpts.colours,
    })
    .toBuffer();

  return {
    buffer: gifBuf,
    width: outW,
    height: outH,
    pages: frames.length,
  };
}

async function encodeAnimatedDirection(decoded, dir, maxOutputBytes, isMulti, signal) {
  const attempts = [
    {
      frameLimit: decoded.frames.length,
      scale: 1,
      minScaleTrigger: Infinity,
      colours: isMulti && decoded.frames.length > 30 ? 128 : 256,
      effort: 4,
    },
    {
      frameLimit: Math.min(decoded.frames.length, 48),
      scale: 0.75,
      minScaleTrigger: 120,
      colours: isMulti ? 64 : 128,
      effort: 5,
    },
    {
      frameLimit: Math.min(decoded.frames.length, 30),
      scale: 0.55,
      minScaleTrigger: 96,
      colours: 64,
      effort: 6,
    },
  ];

  let lastSize = 0;

  for (const plan of attempts) {
    signal?.throwIfAborted?.();
    let curFrames = decoded.frames;
    let curDelays = decoded.delays;

    if (plan.frameLimit < curFrames.length) {
      const resampled = sampleAnimatedFrames(curFrames.length, curDelays, plan.frameLimit);
      curFrames = resampled.indices.map((idx) => curFrames[idx]);
      curDelays = resampled.delays;
    }

    let curW = decoded.width;
    let curH = decoded.height;
    let curPremul = decoded.premultiplied;
    if (plan.scale < 1 && Math.max(curW, curH) > plan.minScaleTrigger) {
      const targetW = Math.max(2, Math.round(curW * plan.scale));
      const targetH = Math.max(2, Math.round(curH * plan.scale));
      const resized = await resizeRawFrames(curFrames, curW, curH, targetW, targetH, curPremul);
      curFrames = resized.frames;
      curW = resized.width;
      curH = resized.height;
      curPremul = resized.premultiplied;
    }

    const encoded = await encodeSymmetryGif(curFrames, curW, curH, curDelays, dir, {
      loop: decoded.loop,
      premultiplied: curPremul,
      colours: plan.colours,
      effort: plan.effort,
    });

    lastSize = encoded.buffer.length;
    if (lastSize <= maxOutputBytes) {
      return encoded;
    }
  }

  throw new Error(`Encoded GIF size ${lastSize} exceeds limit ${maxOutputBytes}`);
}

async function processAnimatedImage(inputPath, direction, outDir, meta, options = {}) {
  const directions = direction === "all" ? ALL_DIRECTIONS : [direction];
  const isMulti = direction === "all";
  const maxFrames = options.maxGifFrames || MAX_GIF_FRAMES;
  const maxOutputBytes = options.maxGifOutputBytes || MAX_GIF_OUTPUT_BYTES;
  const signal = options.signal;
  const rawPages = meta.pages || 1;
  if (rawPages <= 1) {
    throw new Error(`Animated frame count ${rawPages} is not animated`);
  }

  const targetPages = Math.min(rawPages, maxFrames);
  const maxSide = isMulti
    ? targetPages > 40
      ? 280
      : 360
    : targetPages > 40
      ? 400
      : 512;

  let decoded;
  if (meta._apng || options.forceFfmpeg) {
    decoded = await decodeAnimatedWithFfmpeg(inputPath, maxSide, maxFrames, meta, signal);
  } else {
    try {
      decoded = await decodeAnimatedWithSharp(inputPath, meta, maxSide, maxFrames);
    } catch (sharpErr) {
      if (signal?.aborted) throw sharpErr;
      console.error("[symmetry] sharp animated decode failed, trying ffmpeg fallback:", sharpErr);
      decoded = await decodeAnimatedWithFfmpeg(inputPath, maxSide, maxFrames, meta, signal);
    }
  }

  const images = [];
  const writtenPaths = [];
  let anySampled = decoded.sampled;

  try {
    for (const dir of directions) {
      signal?.throwIfAborted?.();
      const encoded = await encodeAnimatedDirection(decoded, dir, maxOutputBytes, isMulti, signal);
      const outPath = makeOutputPath(outDir, "gif", dir);
      fs.writeFileSync(outPath, encoded.buffer);
      writtenPaths.push(outPath);
      if (encoded.pages < decoded.originalPages) {
        anySampled = true;
      }
      images.push({
        direction: dir,
        label: DIRECTION_LABELS[dir],
        path: outPath,
        animated: true,
        width: encoded.width,
        height: encoded.height,
        pages: encoded.pages,
      });
    }
  } catch (err) {
    cleanupFiles(writtenPaths);
    throw err;
  }

  return {
    direction,
    animated: true,
    images,
    originalPages: decoded.originalPages,
    sampled: anySampled,
    decoder: decoded.decoder,
  };
}

async function processImage(inputPath, direction, options = {}) {
  const outDir = options.outDir || process.env.SYMMETRY_OUT_DIR || DEFAULT_OUT_DIR;
  const signal = options.signal;
  const meta = await sharp(inputPath).metadata();
  let isAnimated = (meta.pages || 1) > 1;
  let animMeta = meta;

  if (!isAnimated && meta.format === "png") {
    const apngInfo = detectApngInfo(inputPath);
    if (apngInfo && apngInfo.pages > 1) {
      isAnimated = true;
      animMeta = {
        ...meta,
        pages: apngInfo.pages,
        loop: apngInfo.loop,
        _apng: true,
      };
    }
  }

  if (isAnimated) {
    try {
      return await processAnimatedImage(inputPath, direction, outDir, animMeta, options);
    } catch (err) {
      if (signal?.aborted) throw err;
      console.error("[symmetry] Animated processing failed, falling back to static PNG:", err);
    }
  }

  return processStaticImage(inputPath, direction, outDir, meta, signal);
}

function toMessageElements(result) {
  const { h } = require("@lxbot/plugin-sdk");
  if (result.images.length === 1) {
    const only = result.images[0];
    return h.image(only.path, only.label);
  }
  return result.images.map((item) => h.image(item.path, item.label));
}

function registerSymmetry(ctx, config = {}) {
  const logger = ctx.logger("symmetry");

  const getOutDir = () => config.outDir || process.env.SYMMETRY_OUT_DIR || DEFAULT_OUT_DIR;

  const executeSymmetry = async (session, direction, imagePath = findTargetImage(session)) => {
    if (!imagePath) {
      if (session.mentionsSelf || session.mentions?.length) {
        return "插件无法直接读取被 @ 的头像，请把头像图片和指令一起发，或引用头像图片再发指令。";
      }
      return USAGE_TEXT;
    }
    try {
      const result = await processImage(imagePath, direction, {
        outDir: getOutDir(),
        signal: session.signal,
      });
      return toMessageElements(result);
    } catch (err) {
      if (session.signal?.aborted) throw err;
      logger.error("Image processing error:", err);
      return `图片处理失败：${err?.message || String(err)}`;
    }
  };

  ctx
    .command("对称 [dir:text]", "图片镜像对称")
    .alias("sym", "symmetry", "镜像")
    .usage("/对称 [左|右|上|下|四向]")
    .action(async ({ session }, dir) => {
      const dirResult = resolveCommandDirection(withoutMentions(dir, session));
      if (dirResult.help) {
        return USAGE_TEXT;
      }
      if (dirResult.invalidArg) {
        return `不支持的方向「${dirResult.invalidArg}」。支持：左、右、上、下、四向（默认四向，一次发送四张对称图）。\n${USAGE_TEXT}`;
      }
      return executeSymmetry(session, dirResult.direction);
    });

  return function symmetryShortcut(session) {
    const matched = matchRegexDirection(withoutMentions(session.content, session));
    if (!matched) return null;
    const imagePath = findTargetImage(session);
    if (!imagePath) return null;
    session.consume();
    return executeSymmetry(session, matched.direction, imagePath);
  };
}

module.exports = {
  registerSymmetry,
  USAGE_TEXT,
  MAX_GIF_FRAMES,
  ALL_DIRECTIONS,
  DIRECTION_LABELS,
  REGEX_DIRECTION_RE,
  parseDirectionToken,
  resolveCommandDirection,
  matchRegexDirection,
  findTargetImage,
  withoutMentions,
  decodeAnimatedWithFfmpeg,
  applySymmetryToFrame,
  detectApngInfo,
  sampleAnimatedFrames,
  processImage,
  toMessageElements,
};
