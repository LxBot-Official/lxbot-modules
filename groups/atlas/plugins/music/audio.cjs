"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const DEFAULT_OUT_DIR = "/workspace/music";
const DEFAULT_DURATION_SEC = 600;
const MIN_DURATION_SEC = 5;
const MAX_DURATION_SEC = 600;
const LONG_TRACK_BITRATE_THRESHOLD_SEC = 180;
const EXTRA_LONG_TRACK_BITRATE_THRESHOLD_SEC = 250;
const VERY_LONG_TRACK_BITRATE_THRESHOLD_SEC = 330;
const ULTRA_LONG_TRACK_BITRATE_THRESHOLD_SEC = 480;
const STANDARD_AUDIO_BITRATE = "96k";
const LONG_AUDIO_BITRATE = "64k";
const EXTRA_LONG_AUDIO_BITRATE = "48k";
const VERY_LONG_AUDIO_BITRATE = "32k";
const ULTRA_LONG_AUDIO_BITRATE = "24k";
const MIN_AUDIO_BYTES = 4096;
const MIN_AUDIO_DURATION_SEC = 0.5;
const MAX_CACHE_FILES = 20;
const MAX_CACHE_AGE_MS = 30 * 60 * 1000;
const TEMP_FILE_MAX_AGE_MS = 5 * 60 * 1000;
const FFMPEG_TIMEOUT_MS = 45_000;
const FFPROBE_TIMEOUT_MS = 10_000;

/**
 * Select bitrate / channel / sample-rate tiers so even 5~10 min tracks stay
 * compact (~<= 2 MiB MP3) for QQ voice bubble uploads (avoiding HTTP 400 / 40093013).
 */
function selectAudioEncoding(durationSec) {
  const sec = Number(durationSec) || 0;
  if (sec > ULTRA_LONG_TRACK_BITRATE_THRESHOLD_SEC) {
    return { bitrate: ULTRA_LONG_AUDIO_BITRATE, channels: 1, sampleRate: 24000 };
  }
  if (sec > VERY_LONG_TRACK_BITRATE_THRESHOLD_SEC) {
    return { bitrate: VERY_LONG_AUDIO_BITRATE, channels: 1, sampleRate: 24000 };
  }
  if (sec > EXTRA_LONG_TRACK_BITRATE_THRESHOLD_SEC) {
    return { bitrate: EXTRA_LONG_AUDIO_BITRATE, channels: 2, sampleRate: 44100 };
  }
  if (sec > LONG_TRACK_BITRATE_THRESHOLD_SEC) {
    return { bitrate: LONG_AUDIO_BITRATE, channels: 2, sampleRate: 44100 };
  }
  return { bitrate: STANDARD_AUDIO_BITRATE, channels: 2, sampleRate: 44100 };
}

function selectAudioBitrate(durationSec) {
  return selectAudioEncoding(durationSec).bitrate;
}

function runExecFile(bin, args, { timeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error("Operation aborted"));
    }
    const child = execFile(
      bin,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || "").trim();
          const wrapped = new Error(`${bin} failed: ${detail.slice(0, 300)}`);
          wrapped.cause = err;
          return reject(wrapped);
        }
        resolve({ stdout, stderr });
      }
    );
    child.on("error", () => {
      // handled by callback
    });
  });
}

async function probeAudio(filePath, { signal, execFn = runExecFile } = {}) {
  const { stdout } = await execFn(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration,size,bit_rate,format_name:stream=codec_name,codec_type,sample_rate,channels",
      "-of",
      "json",
      filePath,
    ],
    { timeoutMs: FFPROBE_TIMEOUT_MS, signal }
  );

  let parsed;
  try {
    parsed = JSON.parse(stdout || "{}");
  } catch {
    throw new Error("ffprobe returned invalid JSON");
  }

  const audioStream = (parsed.streams || []).find((s) => s.codec_type === "audio") || parsed.streams?.[0];
  const duration = Number(parsed.format?.duration);
  const size = Number(parsed.format?.size);
  if (!audioStream || !Number.isFinite(duration) || duration <= 0) {
    throw new Error("未检测到有效音频流");
  }
  return {
    duration,
    size: Number.isFinite(size) ? size : 0,
    codec: audioStream.codec_name || "",
    sampleRate: Number(audioStream.sample_rate) || 0,
    channels: Number(audioStream.channels) || 0,
  };
}

function buildVoiceOutputPath(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  return path.join(outDir, `music-${Date.now()}-${rand}.mp3`);
}

/**
 * Transcode downloaded audio file into a QQ voice-bubble friendly MP3 (<= 600s, 44.1kHz, 96kbps or 64kbps for >3min).
 */
async function transcodeToVoiceMp3({
  inputPath,
  outDir = DEFAULT_OUT_DIR,
  trimOffsetSec = 0,
  durationSec = DEFAULT_DURATION_SEC,
  signal,
  execFn = runExecFile,
}) {
  const safeOffset = Math.max(0, Number(trimOffsetSec) || 0);
  const targetDuration = Math.min(
    MAX_DURATION_SEC,
    Math.max(MIN_DURATION_SEC, Number(durationSec) || DEFAULT_DURATION_SEC)
  );

  const inputInfo = await probeAudio(inputPath, { signal, execFn });
  const availableDuration = Math.max(0, inputInfo.duration - safeOffset);
  if (availableDuration < MIN_AUDIO_DURATION_SEC) {
    throw new Error("指定起始时间超出了歌曲长度");
  }

  const clipDuration = Math.min(targetDuration, availableDuration);
  const isTrimmedStart = safeOffset > 0.01;
  const isTrimmedEnd = clipDuration < availableDuration - 0.5;
  const encoding = selectAudioEncoding(clipDuration);
  const bitrate = encoding.bitrate;
  const outputPath = buildVoiceOutputPath(outDir);

  const filters = [];
  if (isTrimmedStart && clipDuration >= 3) {
    filters.push("afade=t=in:st=0:d=0.25");
  }
  if (isTrimmedEnd && clipDuration >= 6) {
    const fadeOutDur = 1.2;
    const fadeOutStart = Math.max(1, clipDuration - fadeOutDur);
    filters.push(`afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeOutDur}`);
  }

  const ffmpegArgs = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputPath,
  ];
  if (safeOffset > 0.01) {
    ffmpegArgs.push("-ss", safeOffset.toFixed(2));
  }
  ffmpegArgs.push(
    "-t",
    clipDuration.toFixed(2),
    "-vn",
    "-sn",
    "-dn",
    "-ac",
    String(encoding.channels),
    "-ar",
    String(encoding.sampleRate),
    "-c:a",
    "libmp3lame",
    "-b:a",
    bitrate
  );
  if (filters.length) {
    ffmpegArgs.push("-af", filters.join(","));
  }
  ffmpegArgs.push(outputPath);

  try {
    await execFn("ffmpeg", ffmpegArgs, { timeoutMs: FFMPEG_TIMEOUT_MS, signal });

    const stat = fs.statSync(outputPath);
    if (!stat.isFile() || stat.size < MIN_AUDIO_BYTES) {
      throw new Error("转码后的音频文件异常或过小");
    }

    const outInfo = await probeAudio(outputPath, { signal, execFn });
    if (outInfo.duration < MIN_AUDIO_DURATION_SEC) {
      throw new Error("转码后的音频时长过短");
    }

    return {
      outputPath,
      durationSec: outInfo.duration,
      sizeBytes: stat.size,
      inputDurationSec: inputInfo.duration,
      bitrate,
    };
  } catch (err) {
    fs.rmSync(outputPath, { force: true });
    throw err;
  }
}

/**
 * Clean up old generated voice files & orphaned temp files in outDir.
 * Always keeps `keepFile` and at least the newest `maxFiles` final mp3 files within maxAgeMs.
 */
function cleanupCacheDir(
  dir,
  {
    maxFiles = MAX_CACHE_FILES,
    maxAgeMs = MAX_CACHE_AGE_MS,
    keepFile = "",
    nowMs = Date.now(),
  } = {}
) {
  if (!dir || !fs.existsSync(dir)) return { removed: 0 };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { removed: 0 };
  }

  const keepResolved = keepFile ? path.resolve(keepFile) : "";
  const mp3Files = [];
  let removed = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(dir, entry.name);
    if (keepResolved && path.resolve(fullPath) === keepResolved) continue;

    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }

    const age = nowMs - stat.mtimeMs;
    if (entry.name.startsWith("tmp-") || entry.name.endsWith(".tmp")) {
      if (age > TEMP_FILE_MAX_AGE_MS) {
        try {
          fs.rmSync(fullPath, { force: true });
          removed += 1;
        } catch {
          // ignore
        }
      }
      continue;
    }

    if (entry.name.startsWith("music-") && entry.name.endsWith(".mp3")) {
      mp3Files.push({ fullPath, mtimeMs: stat.mtimeMs, age });
    }
  }

  // Sort newest first
  mp3Files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Reserve slot for keepFile if present
  const keptQuota = Math.max(0, maxFiles - (keepResolved ? 1 : 0));
  for (let i = 0; i < mp3Files.length; i++) {
    const file = mp3Files[i];
    if (i >= keptQuota || file.age > maxAgeMs) {
      try {
        fs.rmSync(file.fullPath, { force: true });
        removed += 1;
      } catch {
        // ignore
      }
    }
  }

  return { removed };
}

module.exports = {
  DEFAULT_OUT_DIR,
  DEFAULT_DURATION_SEC,
  MIN_DURATION_SEC,
  MAX_DURATION_SEC,
  LONG_TRACK_BITRATE_THRESHOLD_SEC,
  EXTRA_LONG_TRACK_BITRATE_THRESHOLD_SEC,
  VERY_LONG_TRACK_BITRATE_THRESHOLD_SEC,
  ULTRA_LONG_TRACK_BITRATE_THRESHOLD_SEC,
  STANDARD_AUDIO_BITRATE,
  LONG_AUDIO_BITRATE,
  EXTRA_LONG_AUDIO_BITRATE,
  VERY_LONG_AUDIO_BITRATE,
  ULTRA_LONG_AUDIO_BITRATE,
  MIN_AUDIO_BYTES,
  MAX_CACHE_FILES,
  MAX_CACHE_AGE_MS,
  selectAudioEncoding,
  selectAudioBitrate,
  runExecFile,
  probeAudio,
  buildVoiceOutputPath,
  transcodeToVoiceMp3,
  cleanupCacheDir,
};
