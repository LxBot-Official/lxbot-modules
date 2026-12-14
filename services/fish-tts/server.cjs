"use strict";

const http = require("node:http");
const {
  GRANT_NAME,
  TTS_PATH,
  DEFAULT_MODEL,
  DEFAULT_REFERENCE_ID,
  DEFAULT_FORMAT,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_MP3_BITRATE,
  resolveGatewayBase,
  synthesizeFishAudio
} = require("./lib.cjs");

const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 980 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("Request body exceeds 64 KiB limit");
        err.statusCode = 413;
        err.code = "PAYLOAD_TOO_LARGE";
        req.destroy(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function createFishTtsServer(options = {}) {
  const verifyMode = options.verifyMode ?? (process.env.LXBOT_SERVICE_VERIFY === "1");
  const runtimeOptions = { ...options, verifyMode };

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (method === "GET" && pathname === "/health") {
        return sendJson(res, 200, {
          ok: true,
          status: "healthy",
          service: "fish-tts",
          configured: Boolean(resolveGatewayBase(runtimeOptions)),
          grant: GRANT_NAME,
          defaults: {
            tts_path: TTS_PATH,
            model: DEFAULT_MODEL,
            reference_id: DEFAULT_REFERENCE_ID,
            format: DEFAULT_FORMAT,
            sample_rate: DEFAULT_SAMPLE_RATE,
            mp3_bitrate: DEFAULT_MP3_BITRATE
          }
        });
      }

      if (method === "POST" && pathname === "/tts") {
        const rawBody = await readRequestBody(req);
        let params = {};
        if (rawBody && rawBody.trim()) {
          try {
            params = JSON.parse(rawBody);
          } catch {
            return sendJson(res, 400, { ok: false, code: "INVALID_JSON", error: "Request body must be valid JSON" });
          }
        }

        const result = await synthesizeFishAudio(params, runtimeOptions);
        const responsePayload = {
          ok: true,
          model: result.model,
          reference_id: result.referenceId,
          format: result.format,
          content_type: result.contentType,
          sample_rate: result.sampleRate,
          mp3_bitrate: result.mp3Bitrate,
          byte_length: result.byteLength,
          sha256: result.sha256,
          audio_base64: result.audioBase64
        };

        const serialized = JSON.stringify(responsePayload);
        if (Buffer.byteLength(serialized) > MAX_RESPONSE_BYTES) {
          return sendJson(res, 413, {
            ok: false,
            code: "AUDIO_TOO_LARGE",
            error: "Synthesized audio exceeds 1 MiB response limit; please split the input text into shorter segments."
          });
        }

        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(serialized),
          "Cache-Control": "no-store"
        });
        return res.end(serialized);
      }

      return sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `Unsupported route: ${method} ${pathname}` });
    } catch (err) {
      const statusCode = Number(err.statusCode) || 500;
      return sendJson(res, statusCode, { ok: false, code: err.code || "INTERNAL_ERROR", error: err.message || "Internal server error" });
    }
  });

  return { server };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3210;
  const host = process.env.HOST || "127.0.0.1";
  const { server } = createFishTtsServer();
  server.listen(port, host, () => {
    console.error(`[fish-tts] listening on http://${host}:${port}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = { createFishTtsServer };
