"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");

const GRANT_NAME = "fish-audio";
const TTS_PATH = "/v1/tts";
const DEFAULT_MODEL = "drama-3";
const DEFAULT_REFERENCE_ID = process.env.TTS_DEFAULT_VOICE || "";
const DEFAULT_FORMAT = "mp3";
const DEFAULT_SAMPLE_RATE = 44100;
const DEFAULT_MP3_BITRATE = 128;

const SYNTHETIC_MP3_FRAME = Buffer.from(
  "fffb90640000000000000000000000000000000000000000000000000000000000000000" +
  "496e666f0000000000000000000000000000000000000000000000000000000000000000",
  "hex"
);

function resolveGatewayBase(options = {}) {
  const safeOptions = options && typeof options === "object" ? options : {};
  const candidate =
    typeof safeOptions.gatewayUrl === "string" && safeOptions.gatewayUrl.trim()
      ? safeOptions.gatewayUrl.trim()
      : !safeOptions.ignoreEnv && typeof process.env.LXBOT_SECRET_GATEWAY === "string"
        ? process.env.LXBOT_SECRET_GATEWAY.trim()
        : "";
  if (!candidate) return "";
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return candidate.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function resolveUpstreamUrl(params = {}, options = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const safeOptions = options && typeof options === "object" ? options : {};
  const allowMock = Boolean(
    safeOptions.verifyMode || safeOptions.allowMockUpstream || process.env.LXBOT_SERVICE_VERIFY === "1"
  );
  const mockCandidate = safeOptions.mockUpstreamUrl || (allowMock ? safeParams.mockUpstreamUrl : null);
  if (typeof mockCandidate === "string" && mockCandidate.trim()) {
    let parsedMock;
    try {
      parsedMock = new URL(mockCandidate.trim());
    } catch {
      const err = new Error("Invalid mockUpstreamUrl");
      err.statusCode = 400;
      err.code = "INVALID_MOCK_URL";
      throw err;
    }
    if (parsedMock.hostname === "127.0.0.1" || parsedMock.hostname === "localhost" || parsedMock.hostname === "::1") {
      return parsedMock.toString();
    }
    const err = new Error("mockUpstreamUrl must target localhost or 127.0.0.1");
    err.statusCode = 400;
    err.code = "INVALID_MOCK_URL";
    throw err;
  }
  if (safeOptions.apiUrl) return safeOptions.apiUrl;

  const gatewayBase = resolveGatewayBase(safeOptions);
  if (!gatewayBase) {
    const err = new Error(`Secret gateway is not configured for grant '${GRANT_NAME}'`);
    err.statusCode = 412;
    err.code = "GATEWAY_NOT_CONFIGURED";
    throw err;
  }
  return `${gatewayBase}/g/${GRANT_NAME}${TTS_PATH}`;
}

function buildFishTtsRequest(params = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const text = typeof safeParams.text === "string" ? safeParams.text.trim() : "";
  if (!text) {
    const err = new Error("Field 'text' is required and must be a non-empty string");
    err.statusCode = 400;
    err.code = "INVALID_TEXT";
    throw err;
  }
  if (text.length > 10000) {
    const err = new Error("Field 'text' exceeds maximum length of 10000 characters");
    err.statusCode = 400;
    err.code = "TEXT_TOO_LONG";
    throw err;
  }

  const model = typeof safeParams.model === "string" && safeParams.model.trim()
    ? safeParams.model.trim()
    : DEFAULT_MODEL;
  const referenceId = safeParams.reference_id !== undefined && safeParams.reference_id !== ""
    ? String(safeParams.reference_id)
    : (safeParams.referenceId !== undefined && safeParams.referenceId !== ""
      ? String(safeParams.referenceId)
      : DEFAULT_REFERENCE_ID);
  const format = typeof safeParams.format === "string" && ["mp3", "wav", "pcm", "opus"].includes(safeParams.format)
    ? safeParams.format
    : DEFAULT_FORMAT;
  const sampleRate = Number(safeParams.sample_rate ?? safeParams.sampleRate ?? DEFAULT_SAMPLE_RATE);
  const mp3Bitrate = Number(safeParams.mp3_bitrate ?? safeParams.mp3Bitrate ?? DEFAULT_MP3_BITRATE);

  const body = {
    text,
    reference_id: referenceId,
    format,
    sample_rate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : DEFAULT_SAMPLE_RATE,
    mp3_bitrate: [64, 128, 192].includes(mp3Bitrate) ? mp3Bitrate : DEFAULT_MP3_BITRATE,
    normalize: safeParams.normalize !== undefined ? Boolean(safeParams.normalize) : true,
    latency: typeof safeParams.latency === "string" && ["low", "normal", "balanced"].includes(safeParams.latency)
      ? safeParams.latency
      : "normal"
  };

  if (typeof safeParams.temperature === "number") body.temperature = safeParams.temperature;
  if (typeof safeParams.top_p === "number") body.top_p = safeParams.top_p;
  if (safeParams.prosody && typeof safeParams.prosody === "object") body.prosody = safeParams.prosody;
  if (typeof safeParams.chunk_length === "number") body.chunk_length = safeParams.chunk_length;
  if (typeof safeParams.repetition_penalty === "number") body.repetition_penalty = safeParams.repetition_penalty;

  return {
    headers: { "Content-Type": "application/json", "model": model },
    body,
    model,
    referenceId,
    format: body.format,
    sampleRate: body.sample_rate,
    mp3Bitrate: body.mp3_bitrate
  };
}

function requestUpstream(targetUrl, { method = "POST", headers = {}, body = "", timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: Number(target.port) || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method,
        headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode || 500, headers: res.headers, buffer: Buffer.concat(chunks) });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Upstream request timed out")));
    req.on("error", (err) => {
      const wrapped = new Error(`Upstream request failed: ${err && err.message ? err.message : String(err)}`);
      wrapped.statusCode = 502;
      wrapped.code = "UPSTREAM_REQUEST_FAILED";
      wrapped.cause = err;
      reject(wrapped);
    });
    req.write(body);
    req.end();
  });
}

async function synthesizeFishAudio(params = {}, options = {}) {
  const { headers, body, model, referenceId, format, sampleRate, mp3Bitrate } = buildFishTtsRequest(params);
  const apiUrl = resolveUpstreamUrl(params, options);
  const payloadStr = JSON.stringify(body);

  let status;
  let contentType = "";
  let responseBuffer;

  if (typeof options.fetchImpl === "function") {
    const res = await options.fetchImpl(apiUrl, { method: "POST", headers, body: payloadStr });
    status = res.status;
    contentType = (res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") : "") || "";
    responseBuffer = Buffer.from(await res.arrayBuffer());
  } else {
    const res = await requestUpstream(apiUrl, {
      method: "POST",
      headers,
      body: payloadStr,
      timeoutMs: options.timeoutMs || 30000
    });
    status = res.status;
    contentType = String(res.headers["content-type"] || "");
    responseBuffer = res.buffer;
  }

  if (status < 200 || status >= 300) {
    let upstreamMessage = responseBuffer.toString("utf8").slice(0, 500);
    try {
      const parsedErr = JSON.parse(upstreamMessage);
      if (parsedErr && typeof parsedErr.message === "string") upstreamMessage = parsedErr.message;
    } catch {}
    const err = new Error(`Fish Audio API returned HTTP ${status}: ${upstreamMessage}`);
    err.statusCode = status;
    err.code = "UPSTREAM_API_ERROR";
    throw err;
  }

  const sha256 = crypto.createHash("sha256").update(responseBuffer).digest("hex");
  return {
    ok: true,
    model,
    referenceId,
    format,
    sampleRate,
    mp3Bitrate,
    contentType: contentType || "audio/mpeg",
    byteLength: responseBuffer.length,
    sha256,
    audioBase64: responseBuffer.toString("base64"),
    audioBuffer: responseBuffer
  };
}

module.exports = {
  GRANT_NAME,
  TTS_PATH,
  DEFAULT_MODEL,
  DEFAULT_REFERENCE_ID,
  DEFAULT_FORMAT,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_MP3_BITRATE,
  SYNTHETIC_MP3_FRAME,
  resolveGatewayBase,
  resolveUpstreamUrl,
  buildFishTtsRequest,
  synthesizeFishAudio
};
