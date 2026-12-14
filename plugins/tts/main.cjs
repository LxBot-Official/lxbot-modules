"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { h } = require("@lxbot/plugin-sdk");

const DEFAULT_MODEL = "drama-3";
const DEFAULT_VOICE = process.env.TTS_DEFAULT_VOICE || "";
const DEFAULT_OUT_DIR = "/workspace/out";
const ALLOWED_FORMATS = new Set(["mp3", "wav", "pcm", "opus"]);
const USAGE_TEXT = "用法: /tts <要说的话> [-m|--model drama-3] [-v|--voice|--ref <音色ID>]";

function apply(ctx, config = {}) {
  const logger = ctx.logger("tts");
  const outDir = config.outDir || process.env.TTS_OUT_DIR || DEFAULT_OUT_DIR;

  ctx
    .command("tts [text:text]", "文字转语音")
    .option("model", "-m --model <model:string>", { fallback: DEFAULT_MODEL })
    .option("voice", "-v --voice <voice:string>", { fallback: DEFAULT_VOICE })
    .option("ref", "--ref <ref:string>")
    .usage("/tts <要说的话> [-m|--model drama-3] [-v|--voice|--ref <音色ID>]")
    .action(async ({ session, options }, text) => {
      const speech = typeof text === "string" ? text.trim() : "";
      if (!speech) {
        return USAGE_TEXT;
      }

      const model = typeof options.model === "string" ? options.model.trim() : "";
      const rawVoice = options.ref !== undefined ? options.ref : options.voice;
      const voice = typeof rawVoice === "string" ? rawVoice.trim() : "";
      if (!model || !voice) {
        return `模型或音色参数不能为空\n${USAGE_TEXT}`;
      }

      let response;
      try {
        response = await ctx.service.post("fish-tts", "/tts", {
          text: speech,
          model,
          reference_id: voice,
        });
      } catch (err) {
        if (session.signal?.aborted) throw err;
        logger.error("fish-tts request failed:", err);
        return `语音合成失败：${err?.message || String(err)}`;
      }

      let parsed = null;
      if (typeof response?.body === "string" && response.body.trim()) {
        try {
          parsed = JSON.parse(response.body);
        } catch {
          parsed = null;
        }
      }

      if (!response || response.status < 200 || response.status >= 300 || !parsed?.ok) {
        const detail =
          parsed?.error || parsed?.message || (response ? `HTTP ${response.status}` : "服务无响应");
        return `语音合成失败：${detail}`;
      }

      if (typeof parsed.audio_base64 !== "string" || !parsed.audio_base64.trim()) {
        return "语音合成失败：服务未返回音频数据";
      }

      const audioBuffer = Buffer.from(parsed.audio_base64, "base64");
      if (!audioBuffer.length) {
        return "语音合成失败：生成的音频为空";
      }

      const fmt = String(parsed.format || "mp3").trim().toLowerCase();
      const ext = ALLOWED_FORMATS.has(fmt) ? fmt : "mp3";
      fs.mkdirSync(outDir, { recursive: true });
      const rand = crypto.randomBytes(4).toString("hex");
      const outPath = path.join(outDir, `tts-${Date.now()}-${rand}.${ext}`);
      fs.writeFileSync(outPath, audioBuffer);

      return h.audio(outPath, { voice: true });
    });
}

module.exports = {
  name: "tts",
  apply,
  DEFAULT_MODEL,
  DEFAULT_VOICE,
  USAGE_TEXT,
};
