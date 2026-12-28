"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

// This group's invitation wake was already running on that release, which
// had no separate marker yet. Never opt a fresh install into automatic accepts.
const LEGACY_INVITATIONS = "08b1cacc7a226316490c1fd08653a4cc3ca11a8bc744ed64a6c26a7ac8d0c48b";
const DEFAULT_BASE_DIR = "/workspace/steam-friends";
const DEFAULT_DATA_PATH = path.join(DEFAULT_BASE_DIR, "records.json");
const DEFAULT_STATE_PATH = path.join(DEFAULT_BASE_DIR, "state.json");
const DEFAULT_CACHE_DIR = path.join(DEFAULT_BASE_DIR, "cache");
const DEFAULT_RENDERS_DIR = path.join(DEFAULT_BASE_DIR, "renders");

function resolvePaths(config = {}) {
  const customDataPath = config.dataPath || process.env.STEAM_FRIENDS_DATA_PATH || "";
  const dataPath = customDataPath || DEFAULT_DATA_PATH;
  const baseDir = customDataPath ? path.dirname(dataPath) : DEFAULT_BASE_DIR;

  const customStatePath = config.statePath || process.env.STEAM_FRIENDS_STATE_PATH || "";
  const statePath =
    customStatePath ||
    (customDataPath ? path.join(baseDir, "state.json") : DEFAULT_STATE_PATH);

  const customCacheDir = config.cacheDir || process.env.STEAM_FRIENDS_CACHE_DIR || "";
  const cacheDir =
    customCacheDir ||
    (customDataPath ? path.join(baseDir, "cache") : DEFAULT_CACHE_DIR);

  const customRendersDir = config.rendersDir || process.env.STEAM_FRIENDS_RENDERS_DIR || "";
  const rendersDir =
    customRendersDir ||
    (customDataPath ? path.join(baseDir, "renders") : DEFAULT_RENDERS_DIR);

  return { dataPath, statePath, cacheDir, rendersDir };
}

function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  const serialized = JSON.stringify(payload, null, 2) + "\n";
  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function readJsonFileOrNull(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function loadRecords(dataPath) {
  const parsed = readJsonFileOrNull(dataPath);
  if (!parsed || typeof parsed !== "object") {
    return { version: 1, records: {}, alts: {} };
  }
  const records =
    parsed.records && typeof parsed.records === "object" && !Array.isArray(parsed.records)
      ? parsed.records
      : {};
  return {
    version: 1,
    records: { ...records },
    alts: { ...parsed.alts },
  };
}

function saveRecords(dataPath, data) {
  atomicWriteJson(dataPath, {
    version: 1,
    records: data?.records && typeof data.records === "object" ? data.records : {},
    ...(Object.keys(data?.alts || {}).length && { alts: data.alts }),
  });
}

function loadState(statePath) {
  const parsed = readJsonFileOrNull(statePath);
  if (!parsed || typeof parsed !== "object") {
    return {
      version: 1,
      watchEnabled: false,
      updatedAt: null,
      snapshots: {},
      poll: {},
    };
  }
  const snapshots =
    parsed.snapshots && typeof parsed.snapshots === "object" && !Array.isArray(parsed.snapshots)
      ? parsed.snapshots
      : {};
  return {
    version: 1,
    watchEnabled: Boolean(parsed.watchEnabled),
    invitations: parsed.invitations,
    invitationRevision: parsed.invitationRevision ??
      (parsed.poll?.initializedRevision === LEGACY_INVITATIONS ? LEGACY_INVITATIONS : undefined),
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
    snapshots: { ...snapshots },
    poll: parsed.poll && typeof parsed.poll === "object" ? { ...parsed.poll } : {},
  };
}

function saveState(statePath, state) {
  atomicWriteJson(statePath, {
    version: 1,
    watchEnabled: Boolean(state?.watchEnabled),
    invitationRevision: state?.invitationRevision,
    invitations: state?.invitations,
    updatedAt: typeof state?.updatedAt === "string" ? state.updatedAt : new Date().toISOString(),
    poll: state?.poll || {},
    snapshots: state?.snapshots && typeof state.snapshots === "object" ? state.snapshots : {},
  });
}

// Serialize only synchronous read/modify/write sections, including across two
// plugin hosts sharing this workspace. Never keep the lock over network I/O.
async function withStoreLock(statePath, signal, update) {
  const lock = statePath + ".lock";
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let fd;
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (err) {
      if (err.code !== "EEXIST" || attempt >= 100) throw err;
      try {
        // Only a crashed process should leave this small synchronous section locked.
        if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.unlinkSync(lock);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      await delay(10, null, { signal });
      continue;
    }
    try {
      return update();
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }
}

module.exports = {
  withStoreLock,
  DEFAULT_BASE_DIR,
  DEFAULT_DATA_PATH,
  DEFAULT_STATE_PATH,
  DEFAULT_CACHE_DIR,
  DEFAULT_RENDERS_DIR,
  resolvePaths,
  atomicWriteJson,
  readJsonFileOrNull,
  loadRecords,
  saveRecords,
  loadState,
  saveState,
};
