"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { h } = require("@lxbot/plugin-sdk");

const execFileAsync = promisify(execFile);

const DEFAULT_INBOX_DIR = "/workspace/inbox";
const DEFAULT_OUT_DIR = "/workspace/out";
const DEFAULT_SCRIPT_PATH = "/workspace/claude_star.py";
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

function isImageFilename(filename) {
  const ext = path.extname(filename).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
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

function findLatestImage(inboxDir) {
  if (!fs.existsSync(inboxDir)) {
    return null;
  }
  const entries = fs.readdirSync(inboxDir, { withFileTypes: true });
  const candidates = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!isImageFilename(entry.name)) continue;
    if (entry.name.startsWith("eye_")) continue;

    const fullPath = path.join(inboxDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.size > 0) {
        candidates.push({
          path: fullPath,
          mtimeMs: stat.mtimeMs,
          name: entry.name,
        });
      }
    } catch {
      // Ignore unreadable files
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    return b.name.localeCompare(a.name);
  });

  return candidates[0].path;
}

function findSessionImage(session) {
  const images = Array.isArray(session?.images) ? session.images : [];
  let quotedCandidate = null;
  for (const img of images) {
    const filePath = typeof img?.path === "string" ? img.path.trim() : "";
    if (!isReadableFile(filePath)) continue;
    if (!img.quoted) return filePath;
    if (!quotedCandidate) quotedCandidate = filePath;
  }
  return quotedCandidate;
}

function isHttpUrl(str) {
  return /^https?:\/\/\S+$/i.test(str);
}

async function downloadImageToTemp(url, signal) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eye-claude-"));
  let ext = ".png";
  try {
    const parsed = new URL(url);
    const urlExt = path.extname(parsed.pathname).toLowerCase();
    if (IMAGE_EXTENSIONS.has(urlExt)) {
      ext = urlExt;
    }
  } catch {
    // Fallback to .png
  }
  const targetPath = path.join(tmpDir, `input${ext}`);
  try {
    await execFileAsync("curl", ["-fsSL", "--max-time", "15", "-o", targetPath, url], {
      encoding: "utf8",
      signal,
    });
    if (!isReadableFile(targetPath)) {
      throw new Error("下载结果为空");
    }
  } catch (err) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    const detail = (err?.stderr || "").trim() || err?.message || String(err);
    throw new Error(`下载图片失败: ${detail}`);
  }
  return {
    filePath: targetPath,
    cleanup: () => {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

async function resolveInputSource({ target, session, inboxDir, signal }) {
  const token = typeof target === "string" ? target.trim() : "";
  if (token) {
    if (isHttpUrl(token)) {
      const downloaded = await downloadImageToTemp(token, signal);
      return {
        inputPath: downloaded.filePath,
        cleanup: downloaded.cleanup,
        source: "url",
      };
    }
    const candidatePath = path.isAbsolute(token) ? token : path.resolve("/workspace", token);
    if (isReadableFile(candidatePath)) {
      return {
        inputPath: candidatePath,
        cleanup: () => {},
        source: "argument",
      };
    }
    return {
      errorText: `找不到指定的图片文件：${token}`,
    };
  }

  const sessionImg = findSessionImage(session);
  if (sessionImg) {
    return {
      inputPath: sessionImg,
      cleanup: () => {},
      source: "session",
    };
  }

  const latest = findLatestImage(inboxDir);
  if (!latest) {
    return {
      errorText: "没找到最近的群聊图片，先发一张图再试吧！",
    };
  }
  return {
    inputPath: latest,
    cleanup: () => {},
    source: "inbox",
  };
}

function apply(ctx, config = {}) {
  const logger = ctx.logger("eye_claude");

  ctx
    .command("eye [target:string]", "Claude菊花万花筒")
    .usage("/eye [图片路径或链接]")
    .action(async ({ session }, target) => {
      const inboxDir = config.inboxDir || process.env.EYE_CLAUDE_INBOX_DIR || DEFAULT_INBOX_DIR;
      const outDir = config.outDir || process.env.EYE_CLAUDE_OUT_DIR || DEFAULT_OUT_DIR;
      const scriptPath = config.scriptPath || process.env.EYE_CLAUDE_SCRIPT || DEFAULT_SCRIPT_PATH;
      const pythonBin = config.pythonBin || process.env.EYE_CLAUDE_PYTHON || "python3";

      let resolved;
      try {
        resolved = await resolveInputSource({
          target,
          session,
          inboxDir,
          signal: session.signal,
        });
      } catch (err) {
        if (session.signal?.aborted) throw err;
        logger.error("resolveInputSource error:", err);
        return `获取图片失败：${err?.message || String(err)}`;
      }

      if (resolved.errorText) {
        return resolved.errorText;
      }

      try {
        fs.mkdirSync(outDir, { recursive: true });
        const rand = crypto.randomBytes(3).toString("hex");
        const outputPath = path.join(outDir, `eye_${Date.now()}_${rand}.png`);
        await execFileAsync(
          pythonBin,
          [scriptPath, "--input", resolved.inputPath, "--output", outputPath, "--bg", "transparent"],
          {
            encoding: "utf8",
            timeout: 45_000,
            signal: session.signal,
          }
        );

        if (!isReadableFile(outputPath)) {
          logger.error("output missing:", outputPath);
          return "生成失败：未产生有效输出图片。";
        }

        return h.image(outputPath);
      } catch (err) {
        if (session.signal?.aborted) throw err;
        logger.error("script failed:", err?.stderr || err?.stdout || err);
        if (err?.code === "ENOENT") {
          return `生成图片时出错：${err.message}`;
        }
        return "生成 Claude 菊花万花筒失败，请确认输入图片格式有效。";
      } finally {
        if (typeof resolved.cleanup === "function") {
          resolved.cleanup();
        }
      }
    });
}

module.exports = {
  name: "eye_claude",
  apply,
  isImageFilename,
  findLatestImage,
  findSessionImage,
  resolveInputSource,
};
