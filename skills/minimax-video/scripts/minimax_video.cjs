#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { spawn } = require("node:child_process");

const DEFAULT_GATEWAY_URL = "http://127.0.0.1:1081";
const GRANT_NAME = "minimax";
const UPLOAD_PURPOSE = "video_generation_input";

const ALLOWED_MODELS = {
  "MiniMax-H3": {
    resolutions: ["768P", "2K"],
    minDuration: 4,
    maxDuration: 15,
    supportsAdaptiveInRef: true,
    supportsExtra: false
  },
  "MiniMax-H3-Highspeed": {
    resolutions: ["480P", "768P"],
    minDuration: 4,
    maxDuration: 15,
    supportsAdaptiveInRef: true,
    supportsExtra: false
  },
  "MiniMax-H3-Lite": {
    resolutions: ["480P", "768P"],
    minDuration: 4,
    maxDuration: 15,
    supportsAdaptiveInRef: false,
    supportsExtra: false
  },
  "MiniMax-H3-Max": {
    resolutions: ["480P", "768P"],
    minDuration: 5,
    maxDuration: 15,
    supportsAdaptiveInRef: true,
    supportsExtra: true
  }
};

const ALLOWED_RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const ALLOWED_PROMPT_EXPANSION_MODES = ["disabled", "balanced", "quality"];
const ALLOWED_RESPONSE_FORMATS = ["task", "flat"];
const ALLOWED_CONTENT_TYPES = ["text", "image_url", "video_url", "audio_url"];
const ALLOWED_IMAGE_ROLES = new Set(["first_frame", "last_frame", "reference_image"]);

const MAX_TEXT_CHARS = 7000;
const MAX_CONTENT_ITEMS = 20;
const MAX_TASK_ID_LENGTH = 128;
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB (covers MiniMax video 50 MB / image 30 MB / audio 15 MB limits)
const DEFAULT_API_TIMEOUT_MS = 30000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300000;

const DEFAULT_SHORTHAND_MODEL = "MiniMax-H3-Highspeed";
const DEFAULT_SHORTHAND_RESOLUTION = "768P";
const DEFAULT_SHORTHAND_DURATION = 5;

const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg"
};

function createCliError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function resolveGatewayBaseUrl(options = {}) {
  const raw =
    (options && typeof options.gatewayUrl === "string" && options.gatewayUrl.trim()) ||
    (typeof process.env.LXBOT_SECRET_GATEWAY === "string" && process.env.LXBOT_SECRET_GATEWAY.trim()) ||
    DEFAULT_GATEWAY_URL;
  const cleaned = raw.replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw createCliError("INVALID_GATEWAY_URL", `Invalid LXBOT_SECRET_GATEWAY URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createCliError("INVALID_GATEWAY_URL", "LXBOT_SECRET_GATEWAY must use http or https protocol");
  }
  return cleaned;
}

function buildGatewayUrl(endpointPath, options = {}) {
  const base = resolveGatewayBaseUrl(options);
  const normalizedPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  return `${base}/g/${GRANT_NAME}${normalizedPath}`;
}

function sanitizeOutgoingHeaders(headers = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === "authorization") continue; // Never send Authorization; gateway injects it
    if (v !== undefined && v !== null) {
      clean[k] = String(v);
    }
  }
  return clean;
}

function validateTaskId(raw) {
  if (typeof raw !== "string") {
    throw createCliError("INVALID_TASK_ID", "Field 'task_id' is required and must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TASK_ID_LENGTH || !TASK_ID_RE.test(trimmed)) {
    throw createCliError(
      "INVALID_TASK_ID",
      "Field 'task_id' must be 1-128 ASCII alphanumeric, underscore, or hyphen characters"
    );
  }
  return trimmed;
}

function validateFilename(raw) {
  if (typeof raw !== "string") {
    throw createCliError("INVALID_FILENAME", "Filename is required and must be a non-empty string");
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    /[\/\\"\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw createCliError(
      "INVALID_FILENAME",
      "Filename must be a safe basename (1-128 chars, no path separators, '..', quotes, or control characters)"
    );
  }
  return trimmed;
}

function resolveContentType(rawContentType, filename) {
  if (rawContentType === undefined || rawContentType === null || rawContentType === "") {
    const ext = path.extname(filename).toLowerCase();
    return MIME_BY_EXT[ext] || "application/octet-stream";
  }
  if (typeof rawContentType !== "string") {
    throw createCliError("INVALID_CONTENT_TYPE", "Field 'content_type' must be a MIME type string");
  }
  const trimmed = rawContentType.trim().toLowerCase();
  if (!trimmed || trimmed.length > 100 || !MIME_TYPE_RE.test(trimmed)) {
    throw createCliError("INVALID_CONTENT_TYPE", "Field 'content_type' must be a valid MIME type (e.g. image/png)");
  }
  return trimmed;
}

function validateMediaUrl(url, itemType) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;

  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    if (trimmed.length > 65536) return false;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }

  if (trimmed.startsWith("mm_file://")) {
    const fileIdPart = trimmed.slice("mm_file://".length);
    return /^[A-Za-z0-9_-]{1,128}$/.test(fileIdPart);
  }

  if (trimmed.startsWith("data:")) {
    if (trimmed.length > 20 * 1024 * 1024) return false;
    const dataRegexByType = {
      image_url: /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i,
      video_url: /^data:video\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i,
      audio_url: /^data:audio\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i
    };
    const re = dataRegexByType[itemType];
    return Boolean(re && re.test(trimmed));
  }

  return false;
}

/**
 * Classify a media reference string as a validated URI or a local file path candidate.
 */
function classifyMediaInput(rawUrl, itemType, { allowLocalPaths = false } = {}) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("mm_file://") ||
    trimmed.startsWith("data:")
  ) {
    if (!validateMediaUrl(trimmed, itemType)) {
      return null;
    }
    return { kind: "uri", value: trimmed };
  }

  // Reject unsupported URI schemes like ftp://, s3://, file://
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return null;
  }

  if (allowLocalPaths) {
    return { kind: "local_file", value: trimmed };
  }

  return null;
}

function validateCreateVideoParams(params = {}, { allowLocalPaths = false } = {}) {
  const safeParams = params && typeof params === "object" ? params : {};

  // 1. model
  const model = typeof safeParams.model === "string" ? safeParams.model.trim() : "";
  const modelSpec = ALLOWED_MODELS[model];
  if (!modelSpec) {
    throw createCliError(
      "INVALID_MODEL",
      `Field 'model' is required and must be one of: ${Object.keys(ALLOWED_MODELS).join(", ")}`
    );
  }

  // 2. content
  if (!Array.isArray(safeParams.content) || safeParams.content.length === 0) {
    throw createCliError("INVALID_CONTENT", "Field 'content' is required and must be a non-empty array");
  }
  if (safeParams.content.length > MAX_CONTENT_ITEMS) {
    throw createCliError("INVALID_CONTENT", `Field 'content' cannot exceed ${MAX_CONTENT_ITEMS} items`);
  }

  const cleanContent = [];
  const localUploads = [];
  let textCount = 0;
  let firstFrameCount = 0;
  let lastFrameCount = 0;
  let refImageCount = 0;
  let refVideoCount = 0;
  let refAudioCount = 0;

  for (let i = 0; i < safeParams.content.length; i += 1) {
    const item = safeParams.content[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw createCliError("INVALID_CONTENT", `content[${i}] must be an object`);
    }
    const type = typeof item.type === "string" ? item.type.trim() : "";
    if (!ALLOWED_CONTENT_TYPES.includes(type)) {
      throw createCliError(
        "INVALID_CONTENT",
        `content[${i}].type must be one of: ${ALLOWED_CONTENT_TYPES.join(", ")}`
      );
    }

    if (type === "text") {
      if (typeof item.text !== "string" || !item.text.trim()) {
        throw createCliError("INVALID_CONTENT", `content[${i}].text must be a non-empty string`);
      }
      if (item.text.length > MAX_TEXT_CHARS) {
        throw createCliError(
          "INVALID_CONTENT",
          `content[${i}].text exceeds maximum length of ${MAX_TEXT_CHARS} characters`
        );
      }
      textCount += 1;
      cleanContent.push({ type: "text", text: item.text });
    } else if (type === "image_url") {
      const classified =
        item.image_url && typeof item.image_url === "object"
          ? classifyMediaInput(item.image_url.url, "image_url", { allowLocalPaths })
          : null;
      if (!classified) {
        throw createCliError(
          "INVALID_CONTENT",
          `content[${i}].image_url.url must be a valid http(s) URL, mm_file://<id>, image data URI, or local file path`
        );
      }
      let role;
      if (item.role !== undefined && item.role !== null && item.role !== "") {
        if (typeof item.role !== "string" || !ALLOWED_IMAGE_ROLES.has(item.role.trim())) {
          throw createCliError(
            "INVALID_CONTENT",
            `content[${i}].role for image_url must be 'first_frame', 'last_frame', or 'reference_image'`
          );
        }
        role = item.role.trim();
      }
      if (!role || role === "first_frame") {
        firstFrameCount += 1;
      } else if (role === "last_frame") {
        lastFrameCount += 1;
      } else {
        refImageCount += 1;
      }
      const cleanItem = {
        type: "image_url",
        image_url: { url: classified.value }
      };
      if (role) cleanItem.role = role;
      const idx = cleanContent.push(cleanItem) - 1;
      if (classified.kind === "local_file") {
        localUploads.push({ index: idx, field: "image_url", rawPath: classified.value });
      }
    } else if (type === "video_url") {
      const classified =
        item.video_url && typeof item.video_url === "object"
          ? classifyMediaInput(item.video_url.url, "video_url", { allowLocalPaths })
          : null;
      if (!classified) {
        throw createCliError(
          "INVALID_CONTENT",
          `content[${i}].video_url.url must be a valid http(s) URL, mm_file://<id>, video data URI, or local file path`
        );
      }
      let role = "reference_video";
      if (item.role !== undefined && item.role !== null && item.role !== "") {
        if (item.role !== "reference_video") {
          throw createCliError("INVALID_CONTENT", `content[${i}].role for video_url must be 'reference_video'`);
        }
        role = "reference_video";
      }
      refVideoCount += 1;
      const idx = cleanContent.push({
        type: "video_url",
        video_url: { url: classified.value },
        role
      }) - 1;
      if (classified.kind === "local_file") {
        localUploads.push({ index: idx, field: "video_url", rawPath: classified.value });
      }
    } else if (type === "audio_url") {
      const classified =
        item.audio_url && typeof item.audio_url === "object"
          ? classifyMediaInput(item.audio_url.url, "audio_url", { allowLocalPaths })
          : null;
      if (!classified) {
        throw createCliError(
          "INVALID_CONTENT",
          `content[${i}].audio_url.url must be a valid http(s) URL, mm_file://<id>, audio data URI, or local file path`
        );
      }
      let role = "reference_audio";
      if (item.role !== undefined && item.role !== null && item.role !== "") {
        if (item.role !== "reference_audio") {
          throw createCliError("INVALID_CONTENT", `content[${i}].role for audio_url must be 'reference_audio'`);
        }
        role = "reference_audio";
      }
      refAudioCount += 1;
      const idx = cleanContent.push({
        type: "audio_url",
        audio_url: { url: classified.value },
        role
      }) - 1;
      if (classified.kind === "local_file") {
        localUploads.push({ index: idx, field: "audio_url", rawPath: classified.value });
      }
    }
  }

  if (textCount < 1) {
    throw createCliError("INVALID_CONTENT", "Field 'content' must contain at least one non-empty text item");
  }

  const hasFrame = firstFrameCount > 0 || lastFrameCount > 0;
  const hasRef = refImageCount > 0 || refVideoCount > 0 || refAudioCount > 0;

  if (hasFrame && hasRef) {
    throw createCliError(
      "CONFLICTING_ROLES",
      "first_frame/last_frame cannot be mixed with reference_image/reference_video/reference_audio"
    );
  }
  if (firstFrameCount > 1) {
    throw createCliError("INVALID_CONTENT", "At most 1 first_frame image is allowed");
  }
  if (lastFrameCount > 1) {
    throw createCliError("INVALID_CONTENT", "At most 1 last_frame image is allowed");
  }
  if (refImageCount > 9) {
    throw createCliError("INVALID_CONTENT", "At most 9 reference_image items are allowed");
  }
  if (refVideoCount > 3) {
    throw createCliError("INVALID_CONTENT", "At most 3 reference_video items are allowed");
  }
  if (refAudioCount > 3) {
    throw createCliError("INVALID_CONTENT", "At most 3 reference_audio items are allowed");
  }

  // 3. resolution
  const resolution = typeof safeParams.resolution === "string" ? safeParams.resolution.trim() : "";
  if (!modelSpec.resolutions.includes(resolution)) {
    throw createCliError(
      "INVALID_RESOLUTION",
      `Model '${model}' supports resolution: ${modelSpec.resolutions.join(", ")}`
    );
  }

  // 4. duration
  const duration = safeParams.duration;
  if (
    typeof duration !== "number" ||
    !Number.isInteger(duration) ||
    duration < modelSpec.minDuration ||
    duration > modelSpec.maxDuration
  ) {
    throw createCliError(
      "INVALID_DURATION",
      `Model '${model}' requires integer 'duration' between ${modelSpec.minDuration} and ${modelSpec.maxDuration}`
    );
  }

  // 5. ratio
  let ratio;
  if (safeParams.ratio !== undefined && safeParams.ratio !== null && safeParams.ratio !== "") {
    if (typeof safeParams.ratio !== "string" || !ALLOWED_RATIOS.includes(safeParams.ratio.trim())) {
      throw createCliError(
        "INVALID_RATIO",
        `Field 'ratio' must be one of: ${ALLOWED_RATIOS.join(", ")}`
      );
    }
    ratio = safeParams.ratio.trim();
  }

  const isTextOnly = !hasFrame && !hasRef;
  if (isTextOnly) {
    if (!ratio || ratio === "adaptive") {
      throw createCliError(
        "INVALID_RATIO",
        "Text-to-video requires an explicit 'ratio' (21:9, 16:9, 4:3, 1:1, 3:4, or 9:16; 'adaptive' is not allowed)"
      );
    }
  } else if (hasRef && !modelSpec.supportsAdaptiveInRef) {
    if (!ratio || ratio === "adaptive") {
      throw createCliError(
        "INVALID_RATIO",
        `Model '${model}' does not support 'adaptive' ratio in multimodal reference mode; please specify an explicit ratio`
      );
    }
  }

  // 6. Optional booleans
  if (safeParams.generate_audio !== undefined && typeof safeParams.generate_audio !== "boolean") {
    throw createCliError("INVALID_PARAMETER", "Field 'generate_audio' must be a boolean");
  }
  if (safeParams.aigc_watermark !== undefined && typeof safeParams.aigc_watermark !== "boolean") {
    throw createCliError("INVALID_PARAMETER", "Field 'aigc_watermark' must be a boolean");
  }

  // 7. extra (MiniMax-H3-Max only)
  let cleanExtra;
  if (safeParams.extra !== undefined && safeParams.extra !== null) {
    if (!modelSpec.supportsExtra) {
      throw createCliError("INVALID_EXTRA", "Field 'extra' is only supported for model 'MiniMax-H3-Max'");
    }
    if (typeof safeParams.extra !== "object" || Array.isArray(safeParams.extra)) {
      throw createCliError("INVALID_EXTRA", "Field 'extra' must be an object");
    }
    for (const k of Object.keys(safeParams.extra)) {
      if (k !== "prompt_expansion_mode") {
        throw createCliError("INVALID_EXTRA", `Unsupported key in 'extra': ${k}`);
      }
    }
    if (safeParams.extra.prompt_expansion_mode !== undefined) {
      if (
        typeof safeParams.extra.prompt_expansion_mode !== "string" ||
        !ALLOWED_PROMPT_EXPANSION_MODES.includes(safeParams.extra.prompt_expansion_mode)
      ) {
        throw createCliError(
          "INVALID_EXTRA",
          `extra.prompt_expansion_mode must be one of: ${ALLOWED_PROMPT_EXPANSION_MODES.join(", ")}`
        );
      }
      cleanExtra = { prompt_expansion_mode: safeParams.extra.prompt_expansion_mode };
    }
  }

  // 8. callback_url
  let callbackUrl;
  if (safeParams.callback_url !== undefined && safeParams.callback_url !== null && safeParams.callback_url !== "") {
    if (typeof safeParams.callback_url !== "string" || safeParams.callback_url.length > 2048) {
      throw createCliError("INVALID_CALLBACK_URL", "Field 'callback_url' must be a valid HTTP/HTTPS URL");
    }
    let parsedCb;
    try {
      parsedCb = new URL(safeParams.callback_url.trim());
    } catch {
      throw createCliError("INVALID_CALLBACK_URL", "Field 'callback_url' must be a valid HTTP/HTTPS URL");
    }
    if (parsedCb.protocol !== "http:" && parsedCb.protocol !== "https:") {
      throw createCliError("INVALID_CALLBACK_URL", "Field 'callback_url' must use http or https protocol");
    }
    callbackUrl = parsedCb.toString();
  }

  // 9. response_format
  let responseFormat;
  if (safeParams.response_format !== undefined && safeParams.response_format !== null && safeParams.response_format !== "") {
    if (typeof safeParams.response_format !== "string" || !ALLOWED_RESPONSE_FORMATS.includes(safeParams.response_format)) {
      throw createCliError(
        "INVALID_RESPONSE_FORMAT",
        `Field 'response_format' must be one of: ${ALLOWED_RESPONSE_FORMATS.join(", ")}`
      );
    }
    responseFormat = safeParams.response_format;
  }

  const body = {
    model,
    content: cleanContent,
    resolution,
    duration
  };
  if (ratio !== undefined) body.ratio = ratio;
  if (safeParams.generate_audio !== undefined) body.generate_audio = safeParams.generate_audio;
  if (safeParams.aigc_watermark !== undefined) body.aigc_watermark = safeParams.aigc_watermark;
  if (cleanExtra !== undefined) body.extra = cleanExtra;
  if (callbackUrl !== undefined) body.callback_url = callbackUrl;
  if (responseFormat !== undefined) body.response_format = responseFormat;

  return { body, model, localUploads };
}

/**
 * Losslessly extract file_id string from raw MiniMax JSON response (protects int64 > 2^53 - 1).
 */
function extractFileIdString(rawText, parsedJson) {
  if (typeof rawText === "string") {
    const match = /"file_id"\s*:\s*(?:"([^"]+)"|(\d+))/.exec(rawText);
    if (match) {
      return match[1] || match[2];
    }
  }
  if (parsedJson && typeof parsedJson === "object") {
    if (parsedJson.file && parsedJson.file.file_id !== undefined && parsedJson.file.file_id !== null) {
      return String(parsedJson.file.file_id);
    }
    if (parsedJson.file_id !== undefined && parsedJson.file_id !== null) {
      return String(parsedJson.file_id);
    }
  }
  return "";
}

function extractTaskIdString(rawText, parsedJson) {
  if (typeof rawText === "string") {
    const match = /"task_id"\s*:\s*(?:"([^"]+)"|(\d+))/.exec(rawText);
    if (match) {
      return match[1] || match[2];
    }
  }
  if (parsedJson && typeof parsedJson === "object" && parsedJson.task_id !== undefined && parsedJson.task_id !== null) {
    return String(parsedJson.task_id);
  }
  return "";
}

/**
 * Direct non-proxied HTTP request for loopback targets (immune to HTTP_PROXY without NO_PROXY).
 */
async function requestDirectLoopback({ url, method, headers, body, timeoutMs }) {
  const parsed = new URL(url);
  const isHttps = parsed.protocol === "https:";
  const mod = isHttps ? https : http;
  const reqHeaders = sanitizeOutgoingHeaders(headers);
  let payloadBuf = null;

  if (body !== undefined && body !== null) {
    if (typeof FormData !== "undefined" && body instanceof FormData) {
      const encoded = new Response(body);
      const ct = encoded.headers.get("content-type");
      if (ct) reqHeaders["Content-Type"] = ct;
      payloadBuf = Buffer.from(await encoded.arrayBuffer());
    } else if (Buffer.isBuffer(body)) {
      payloadBuf = body;
    } else {
      payloadBuf = Buffer.from(String(body), "utf8");
    }
    reqHeaders["Content-Length"] = String(payloadBuf.length);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
        port: Number(parsed.port) || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers: reqHeaders,
        agent: false,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          finish(resolve, { status: res.statusCode || 500, text });
        });
        res.on("error", (err) => {
          finish(
            reject,
            createCliError("GATEWAY_REQUEST_FAILED", `Gateway request failed: ${err && err.message ? err.message : String(err)}`)
          );
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      finish(reject, createCliError("UPSTREAM_TIMEOUT", `Gateway request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      finish(
        reject,
        createCliError("GATEWAY_REQUEST_FAILED", `Gateway request failed: ${err && err.message ? err.message : String(err)}`)
      );
    });

    if (payloadBuf !== null) {
      req.write(payloadBuf);
    }
    req.end();
  });
}

async function requestGateway({
  endpointPath,
  method = "GET",
  headers = {},
  body,
  timeoutMs = DEFAULT_API_TIMEOUT_MS,
  gatewayUrl
}) {
  const url = buildGatewayUrl(endpointPath, { gatewayUrl });
  const cleanHeaders = sanitizeOutgoingHeaders(headers);
  const parsedTarget = new URL(url);

  let status;
  let text;

  if (isLoopbackHost(parsedTarget.hostname)) {
    const directRes = await requestDirectLoopback({
      url,
      method,
      headers: cleanHeaders,
      body,
      timeoutMs
    });
    status = directRes.status;
    text = directRes.text;
  } else {
    let response;
    try {
      const init = {
        method,
        headers: cleanHeaders,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs)
      };
      if (body !== undefined) {
        init.body = body;
      }
      response = await globalThis.fetch(url, init);
    } catch (err) {
      const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
      if (isTimeout) {
        throw createCliError("UPSTREAM_TIMEOUT", `Gateway request timed out after ${timeoutMs}ms`);
      }
      throw createCliError(
        "GATEWAY_REQUEST_FAILED",
        `Gateway request failed: ${err && err.message ? err.message : String(err)}`
      );
    }
    status = response.status;
    text = await response.text();
  }

  if (status >= 300 && status < 400) {
    throw createCliError(
      "UPSTREAM_REDIRECT_BLOCKED",
      `MiniMax gateway returned unexpected redirect HTTP ${status}`,
      { upstreamStatus: status }
    );
  }

  let json = null;
  if (text && text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  return { status, text, json, url };
}

function assertGatewayResponseSuccess(res) {
  if (res.status < 200 || res.status >= 300) {
    let upstreamMessage = res.text ? res.text.slice(0, 500) : `HTTP ${res.status}`;
    let upstreamErrorType;
    let upstreamCode;
    let requestId;

    if (res.json && typeof res.json === "object") {
      const j = res.json;
      if (j.request_id) requestId = String(j.request_id);

      // Detect sandboxd secret gateway error payloads like {"error":"secret_grant_not_authorized"}
      if (typeof j.error === "string" && j.error.startsWith("secret_grant_")) {
        throw createCliError(
          "GRANT_NOT_AUTHORIZED",
          `Credential gateway rejected grant '${GRANT_NAME}' (HTTP ${res.status}: ${j.error}). Ensure global secret grant '${GRANT_NAME}' is approved and active via secret_grants(action: "list").`,
          {
            upstreamStatus: res.status,
            gatewayError: j.error
          }
        );
      }

      if (j.error && typeof j.error === "object") {
        if (typeof j.error.message === "string" && j.error.message) upstreamMessage = j.error.message;
        if (typeof j.error.type === "string" && j.error.type) upstreamErrorType = j.error.type;
        if (j.error.code !== undefined) upstreamCode = j.error.code;
      } else if (j.base_resp && typeof j.base_resp === "object") {
        if (typeof j.base_resp.status_msg === "string" && j.base_resp.status_msg) {
          upstreamMessage = j.base_resp.status_msg;
        }
        if (j.base_resp.status_code !== undefined) upstreamCode = j.base_resp.status_code;
      } else if (typeof j.message === "string" && j.message) {
        upstreamMessage = j.message;
      } else if (typeof j.error === "string" && j.error) {
        upstreamMessage = j.error;
      }
    }

    const extra = { upstreamStatus: res.status };
    if (upstreamErrorType) extra.upstreamErrorType = upstreamErrorType;
    if (upstreamCode !== undefined) extra.upstreamCode = upstreamCode;
    if (requestId) extra.request_id = requestId;
    if (res.status === 401 || res.status === 403) {
      extra.hint = `Check or rotate the '${GRANT_NAME}' API key via secret_grants(action: "rotate", name: "${GRANT_NAME}").`;
    }

    throw createCliError(
      "UPSTREAM_API_ERROR",
      `MiniMax API returned HTTP ${res.status}: ${upstreamMessage}`,
      extra
    );
  }

  if (!res.json || typeof res.json !== "object") {
    throw createCliError("UPSTREAM_INVALID_JSON", "MiniMax API returned invalid JSON response", {
      upstreamStatus: res.status
    });
  }

  if (res.json.base_resp && typeof res.json.base_resp === "object") {
    const code = Number(res.json.base_resp.status_code);
    if (Number.isFinite(code) && code !== 0) {
      const msg = res.json.base_resp.status_msg || `status_code=${code}`;
      const extra = { upstreamStatus: res.status, upstreamCode: code };
      if (code === 1004 || code === 1001) {
        extra.hint = `MiniMax authentication failed; rotate the '${GRANT_NAME}' credential via secret_grants(action: "rotate", name: "${GRANT_NAME}").`;
      }
      throw createCliError(
        "UPSTREAM_API_ERROR",
        `MiniMax API error (status_code ${code}): ${msg}`,
        extra
      );
    }
  }
}

function inspectLocalFile(filePath, { filenameOverride, contentTypeOverride } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw createCliError("INVALID_FILE", "Local file path must be a non-empty string");
  }
  const resolvedPath = path.resolve(filePath.trim());
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw createCliError("FILE_NOT_FOUND", `Local file not found: ${resolvedPath}`);
    }
    throw createCliError("FILE_READ_ERROR", `Cannot stat local file '${resolvedPath}': ${err.message}`);
  }
  if (!stat.isFile()) {
    throw createCliError("INVALID_FILE", `Path is not a regular file: ${resolvedPath}`);
  }
  if (stat.size < 1) {
    throw createCliError("EMPTY_FILE", `Local file is empty: ${resolvedPath}`);
  }
  if (stat.size > MAX_UPLOAD_FILE_BYTES) {
    throw createCliError(
      "FILE_TOO_LARGE",
      `Local file (${stat.size} bytes) exceeds upload limit of ${MAX_UPLOAD_FILE_BYTES} bytes (${Math.floor(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MiB)`
    );
  }

  const filename = validateFilename(filenameOverride || path.basename(resolvedPath));
  const contentType = resolveContentType(contentTypeOverride, filename);
  return {
    resolvedPath,
    size: stat.size,
    filename,
    contentType
  };
}

async function uploadLocalFile(filePath, options = {}) {
  const info = inspectLocalFile(filePath, {
    filenameOverride: options.filename,
    contentTypeOverride: options.contentType
  });

  const fileBuffer = fs.readFileSync(info.resolvedPath);
  const form = new FormData();
  form.append("purpose", UPLOAD_PURPOSE);
  form.append("file", new Blob([fileBuffer], { type: info.contentType }), info.filename);

  const res = await requestGateway({
    endpointPath: "/v1/files/upload",
    method: "POST",
    headers: { Accept: "application/json" },
    body: form,
    timeoutMs: options.timeoutMs || DEFAULT_UPLOAD_TIMEOUT_MS,
    gatewayUrl: options.gatewayUrl
  });

  assertGatewayResponseSuccess(res);

  const fileId = extractFileIdString(res.text, res.json);
  if (!fileId) {
    throw createCliError("UPSTREAM_INVALID_RESPONSE", "MiniMax file upload response missing 'file_id'");
  }

  const rawFile =
    res.json.file && typeof res.json.file === "object"
      ? { ...res.json.file, file_id: fileId }
      : {
          file_id: fileId,
          bytes: info.size,
          filename: info.filename,
          purpose: UPLOAD_PURPOSE
        };

  return {
    ok: true,
    file_id: fileId,
    mm_file_uri: `mm_file://${fileId}`,
    file: rawFile,
    source_path: info.resolvedPath
  };
}

async function createVideoTask(params, options = {}) {
  // Phase 1: Validate model, resolution, duration, ratio, roles, counts BEFORE uploading local files
  const preValidated = validateCreateVideoParams(params, { allowLocalPaths: true });

  // Phase 2: Validate all referenced local files exist & meet constraints before starting any upload
  const uniquePaths = [];
  const seenPaths = new Set();
  for (const item of preValidated.localUploads) {
    const info = inspectLocalFile(item.rawPath);
    item.resolvedPath = info.resolvedPath;
    if (!seenPaths.has(info.resolvedPath)) {
      seenPaths.add(info.resolvedPath);
      uniquePaths.push(info.resolvedPath);
    }
  }

  // Phase 3: Upload unique local files and replace paths with mm_file://<file_id>
  const uploadedByPath = new Map();
  const uploadedFiles = [];
  for (const localPath of uniquePaths) {
    const uploaded = await uploadLocalFile(localPath, {
      gatewayUrl: options.gatewayUrl,
      timeoutMs: options.uploadTimeoutMs || DEFAULT_UPLOAD_TIMEOUT_MS
    });
    uploadedByPath.set(localPath, uploaded);
    uploadedFiles.push({
      path: localPath,
      file_id: uploaded.file_id,
      mm_file_uri: uploaded.mm_file_uri
    });
  }

  const finalBody = {
    ...preValidated.body,
    content: preValidated.body.content.map((c) => ({ ...c }))
  };
  for (const item of preValidated.localUploads) {
    const uploaded = uploadedByPath.get(item.resolvedPath);
    finalBody.content[item.index] = {
      ...finalBody.content[item.index],
      [item.field]: { url: uploaded.mm_file_uri }
    };
  }

  // Phase 4: Final strict validation (no local paths remain)
  const validated = validateCreateVideoParams(finalBody, { allowLocalPaths: false });

  const res = await requestGateway({
    endpointPath: "/v2/video_generation",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(validated.body),
    timeoutMs: options.timeoutMs || DEFAULT_API_TIMEOUT_MS,
    gatewayUrl: options.gatewayUrl
  });

  assertGatewayResponseSuccess(res);

  const taskId = extractTaskIdString(res.text, res.json);
  if (!taskId) {
    throw createCliError("UPSTREAM_INVALID_RESPONSE", "MiniMax API response missing 'task_id'");
  }

  const result = {
    ok: true,
    task_id: taskId,
    model: validated.model,
    raw: res.json
  };
  if (uploadedFiles.length > 0) {
    result.uploaded_files = uploadedFiles;
  }
  return result;
}

async function queryVideoTask(taskIdRaw, options = {}) {
  const taskId = validateTaskId(taskIdRaw);
  const res = await requestGateway({
    endpointPath: `/v2/query/video_generation/${encodeURIComponent(taskId)}`,
    method: "GET",
    headers: { Accept: "application/json" },
    timeoutMs: options.timeoutMs || DEFAULT_API_TIMEOUT_MS,
    gatewayUrl: options.gatewayUrl
  });

  assertGatewayResponseSuccess(res);

  const raw = res.json;
  const taskObj = raw.task && typeof raw.task === "object" ? raw.task : raw;
  const videoUrl =
    (taskObj && taskObj.content && typeof taskObj.content.url === "string" && taskObj.content.url) ||
    (raw.content && typeof raw.content.url === "string" && raw.content.url) ||
    null;

  const resolvedTaskId =
    (taskObj && taskObj.id !== undefined && taskObj.id !== null && String(taskObj.id)) ||
    (taskObj && taskObj.task_id !== undefined && taskObj.task_id !== null && String(taskObj.task_id)) ||
    taskId;

  return {
    ok: true,
    task_id: resolvedTaskId,
    status: taskObj && typeof taskObj.status === "string" ? taskObj.status : null,
    video_url: videoUrl,
    task: taskObj,
    raw
  };
}

async function cancelVideoTask(taskIdRaw, options = {}) {
  const taskId = validateTaskId(taskIdRaw);
  const res = await requestGateway({
    endpointPath: `/v2/video_generation/${encodeURIComponent(taskId)}`,
    method: "DELETE",
    headers: { Accept: "application/json" },
    timeoutMs: options.timeoutMs || DEFAULT_API_TIMEOUT_MS,
    gatewayUrl: options.gatewayUrl
  });

  assertGatewayResponseSuccess(res);

  const raw = res.json;
  return {
    ok: true,
    task_id: raw.task_id !== undefined && raw.task_id !== null ? String(raw.task_id) : taskId,
    action: typeof raw.action === "string" ? raw.action : null,
    status: typeof raw.status === "string" ? raw.status : null,
    raw
  };
}

function downloadViaNodeFallback(urlStr, destPath, timeoutMs, redirectDepth = 0) {
  if (redirectDepth > 5) {
    return Promise.reject(createCliError("DOWNLOAD_FAILED", "Too many redirects while downloading video"));
  }
  const parsed = new URL(urlStr);
  if (isLoopbackHost(parsed.hostname)) {
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const req = mod.get(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
          port: Number(parsed.port) || (isHttps ? 443 : 80),
          path: parsed.pathname + parsed.search,
          agent: false,
          timeout: timeoutMs
        },
        (res) => {
          const code = res.statusCode || 500;
          if (code >= 300 && code < 400 && res.headers.location) {
            res.resume();
            const nextUrl = new URL(res.headers.location, urlStr).toString();
            settled = true;
            downloadViaNodeFallback(nextUrl, destPath, timeoutMs, redirectDepth + 1).then(resolve, reject);
            return;
          }
          if (code < 200 || code >= 300) {
            res.resume();
            fail(createCliError("DOWNLOAD_FAILED", `Download failed with HTTP ${code}`, { upstreamStatus: code }));
            return;
          }
          const outStream = fs.createWriteStream(destPath);
          res.pipe(outStream);
          outStream.on("finish", () => {
            if (settled) return;
            settled = true;
            resolve();
          });
          outStream.on("error", (err) => fail(createCliError("DOWNLOAD_FAILED", `Failed writing downloaded file: ${err.message}`)));
          res.on("error", (err) => fail(createCliError("DOWNLOAD_FAILED", `Download stream error: ${err.message}`)));
        }
      );
      req.on("timeout", () => {
        req.destroy();
        fail(createCliError("DOWNLOAD_TIMEOUT", `Video download timed out after ${timeoutMs}ms`));
      });
      req.on("error", (err) => fail(createCliError("DOWNLOAD_FAILED", `Video download failed: ${err.message}`)));
    });
  }

  return (async () => {
    const response = await globalThis.fetch(urlStr, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      throw createCliError("DOWNLOAD_FAILED", `Download failed with HTTP ${response.status}`, {
        upstreamStatus: response.status
      });
    }
    const buf = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(destPath, buf);
  })();
}

function downloadViaCurl(urlStr, destPath, { isLoopback, timeoutMs }) {
  const maxSec = Math.max(5, Math.ceil(timeoutMs / 1000));
  const args = ["-fsSL", "--connect-timeout", "30", "--max-time", String(maxSec)];
  if (isLoopback) {
    args.push("--noproxy", "*");
  } else {
    args.push("--retry", "2", "--retry-delay", "2");
  }
  args.push("-o", destPath, "--", urlStr);

  return new Promise((resolve, reject) => {
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      reject(err);
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          createCliError(
            "DOWNLOAD_FAILED",
            `curl download failed (exit ${code}): ${stderr.trim() || "unknown error"}`,
            { curlExitCode: code }
          )
        );
      }
    });
  });
}

async function downloadVideoFile(videoUrl, outPath, options = {}) {
  if (typeof videoUrl !== "string" || !videoUrl.trim()) {
    throw createCliError("MISSING_VIDEO_URL", "Task succeeded but response contains no video_url");
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(videoUrl.trim());
  } catch {
    throw createCliError("INVALID_VIDEO_URL", `Invalid video_url: ${videoUrl}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw createCliError("INVALID_VIDEO_URL", "video_url must use http or https protocol");
  }
  if (typeof outPath !== "string" || !outPath.trim()) {
    throw createCliError("INVALID_OUT_PATH", "Option '--out' must be a non-empty file path");
  }

  const resolvedOut = path.resolve(outPath.trim());
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    throw createCliError("INVALID_OUT_PATH", `Output path is a directory: ${resolvedOut}`);
  }

  const parentDir = path.dirname(resolvedOut);
  fs.mkdirSync(parentDir, { recursive: true });

  const tmpPath = path.join(
    parentDir,
    `.${path.basename(resolvedOut)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
  );
  const timeoutMs = options.downloadTimeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS;

  try {
    try {
      await downloadViaCurl(parsedUrl.toString(), tmpPath, {
        isLoopback: isLoopbackHost(parsedUrl.hostname),
        timeoutMs
      });
    } catch (err) {
      if (err && err.code === "ENOENT") {
        await downloadViaNodeFallback(parsedUrl.toString(), tmpPath, timeoutMs);
      } else {
        throw err;
      }
    }

    const stat = fs.statSync(tmpPath);
    if (!stat.isFile() || stat.size < 1) {
      throw createCliError("DOWNLOAD_EMPTY", "Downloaded video file is empty");
    }
    fs.renameSync(tmpPath, resolvedOut);
    return {
      output_path: resolvedOut,
      bytes: stat.size
    };
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitVideoTask(taskIdRaw, options = {}) {
  const taskId = validateTaskId(taskIdRaw);
  const intervalSec = options.intervalSec !== undefined ? options.intervalSec : 10;
  const timeoutSec = options.timeoutSec !== undefined ? options.timeoutSec : 600;

  if (typeof intervalSec !== "number" || !Number.isFinite(intervalSec) || intervalSec <= 0) {
    throw createCliError("INVALID_ARGUMENT", "Option '--interval' must be a positive number of seconds");
  }
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw createCliError("INVALID_ARGUMENT", "Option '--timeout' must be a positive number of seconds");
  }

  const intervalMs = Math.max(10, Math.round(intervalSec * 1000));
  const timeoutMs = Math.round(timeoutSec * 1000);
  const startMs = Date.now();
  const deadlineMs = startMs + timeoutMs;

  let polls = 0;
  let lastQuery = null;

  while (true) {
    polls += 1;
    lastQuery = await queryVideoTask(taskId, {
      gatewayUrl: options.gatewayUrl,
      timeoutMs: options.apiTimeoutMs || DEFAULT_API_TIMEOUT_MS
    });

    const normalizedStatus = typeof lastQuery.status === "string" ? lastQuery.status.trim().toLowerCase() : "";
    const elapsedMs = Date.now() - startMs;

    if (normalizedStatus === "succeeded" || normalizedStatus === "success") {
      const output = {
        ok: true,
        task_id: lastQuery.task_id,
        status: lastQuery.status,
        video_url: lastQuery.video_url,
        polls,
        elapsed_ms: elapsedMs,
        task: lastQuery.task,
        raw: lastQuery.raw
      };
      if (options.outPath) {
        const downloaded = await downloadVideoFile(lastQuery.video_url, options.outPath, {
          downloadTimeoutMs: options.downloadTimeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS
        });
        output.output_path = downloaded.output_path;
        output.bytes = downloaded.bytes;
      }
      return output;
    }

    if (normalizedStatus === "failed" || normalizedStatus === "fail") {
      const reason =
        (lastQuery.task && (lastQuery.task.fail_reason || lastQuery.task.error_message || lastQuery.task.message)) ||
        (lastQuery.task && lastQuery.task.error && lastQuery.task.error.message) ||
        "Video generation task failed";
      throw createCliError("TASK_FAILED", String(reason), {
        task_id: lastQuery.task_id,
        status: lastQuery.status,
        polls,
        elapsed_ms: elapsedMs,
        task: lastQuery.task,
        raw: lastQuery.raw
      });
    }

    if (normalizedStatus === "cancelled" || normalizedStatus === "canceled") {
      throw createCliError("TASK_CANCELLED", "Video generation task was cancelled", {
        task_id: lastQuery.task_id,
        status: lastQuery.status,
        polls,
        elapsed_ms: elapsedMs,
        task: lastQuery.task,
        raw: lastQuery.raw
      });
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw createCliError(
        "WAIT_TIMEOUT",
        `Timed out after ${timeoutSec}s waiting for task '${lastQuery.task_id}' (last status: ${lastQuery.status || "unknown"})`,
        {
          task_id: lastQuery.task_id,
          status: lastQuery.status,
          polls,
          elapsed_ms: Date.now() - startMs,
          task: lastQuery.task
        }
      );
    }

    await sleep(Math.min(intervalMs, remainingMs));
  }
}

function parseBooleanValue(val, flagName) {
  const lower = String(val).trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  throw createCliError("INVALID_ARGUMENT", `Option '${flagName}' expects true or false`);
}

function parseStrictInt(val, flagName, errCode = "INVALID_ARGUMENT") {
  const trimmed = String(val).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw createCliError(errCode, `Option '${flagName}' must be an integer, got: ${val}`);
  }
  return Number.parseInt(trimmed, 10);
}

function parseStrictNumber(val, flagName) {
  const trimmed = String(val).trim();
  if (!trimmed) {
    throw createCliError("INVALID_ARGUMENT", `Option '${flagName}' requires a numeric value`);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw createCliError("INVALID_ARGUMENT", `Option '${flagName}' must be a valid number, got: ${val}`);
  }
  return num;
}

function readNextFlagValue(args, idx, inlineVal, flagName) {
  if (inlineVal !== undefined) {
    return { value: inlineVal, nextIdx: idx };
  }
  if (idx + 1 >= args.length) {
    throw createCliError("INVALID_ARGUMENT", `Option '${flagName}' requires a value`);
  }
  return { value: args[idx + 1], nextIdx: idx + 1 };
}

function splitFlagToken(token) {
  const eqIdx = token.indexOf("=");
  if (eqIdx === -1) return { name: token, inlineVal: undefined };
  return { name: token.slice(0, eqIdx), inlineVal: token.slice(eqIdx + 1) };
}

function parseUploadArgs(args) {
  const positional = [];
  let contentType;
  let filename;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token.startsWith("--")) {
      const { name, inlineVal } = splitFlagToken(token);
      if (name === "--content-type") {
        const res = readNextFlagValue(args, i, inlineVal, name);
        contentType = res.value;
        i = res.nextIdx;
      } else if (name === "--filename") {
        const res = readNextFlagValue(args, i, inlineVal, name);
        filename = res.value;
        i = res.nextIdx;
      } else {
        throw createCliError("UNKNOWN_OPTION", `Unknown option for 'upload': ${name}`);
      }
    } else {
      positional.push(token);
    }
  }

  if (positional.length !== 1) {
    throw createCliError("INVALID_ARGUMENT", "Usage: upload <filePath> [--content-type <mime>] [--filename <name>]");
  }

  return { filePath: positional[0], contentType, filename };
}

function parseCreateArgs(args) {
  let jsonStr;
  let jsonFile;
  let model;
  let resolution;
  let duration;
  let ratio;
  let generateAudio;
  let watermark;
  let promptExpansionMode;
  let callbackUrl;
  let responseFormat;
  const shorthandContent = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith("--")) {
      throw createCliError("INVALID_ARGUMENT", `Unexpected positional argument for 'create': ${token}`);
    }
    const { name, inlineVal } = splitFlagToken(token);

    switch (name) {
      case "--json": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        jsonStr = res.value;
        i = res.nextIdx;
        break;
      }
      case "--json-file": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        jsonFile = res.value;
        i = res.nextIdx;
        break;
      }
      case "--model": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        model = res.value;
        i = res.nextIdx;
        break;
      }
      case "--prompt": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        shorthandContent.push({ type: "text", text: res.value });
        i = res.nextIdx;
        break;
      }
      case "--resolution": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        resolution = res.value;
        i = res.nextIdx;
        break;
      }
      case "--duration": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        duration = parseStrictInt(res.value, name, "INVALID_DURATION");
        i = res.nextIdx;
        break;
      }
      case "--ratio": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        ratio = res.value;
        i = res.nextIdx;
        break;
      }
      case "--first-frame": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        shorthandContent.push({ type: "image_url", image_url: { url: res.value }, role: "first_frame" });
        i = res.nextIdx;
        break;
      }
      case "--last-frame": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        shorthandContent.push({ type: "image_url", image_url: { url: res.value }, role: "last_frame" });
        i = res.nextIdx;
        break;
      }
      case "--ref-image": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        shorthandContent.push({ type: "image_url", image_url: { url: res.value }, role: "reference_image" });
        i = res.nextIdx;
        break;
      }
      case "--ref-video": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        shorthandContent.push({ type: "video_url", video_url: { url: res.value }, role: "reference_video" });
        i = res.nextIdx;
        break;
      }
      case "--ref-audio": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        shorthandContent.push({ type: "audio_url", audio_url: { url: res.value }, role: "reference_audio" });
        i = res.nextIdx;
        break;
      }
      case "--no-audio": {
        if (inlineVal !== undefined) {
          throw createCliError("INVALID_ARGUMENT", "Option '--no-audio' does not take a value");
        }
        generateAudio = false;
        break;
      }
      case "--audio":
      case "--generate-audio": {
        generateAudio = inlineVal !== undefined ? parseBooleanValue(inlineVal, name) : true;
        break;
      }
      case "--watermark": {
        watermark = inlineVal !== undefined ? parseBooleanValue(inlineVal, name) : true;
        break;
      }
      case "--no-watermark": {
        if (inlineVal !== undefined) {
          throw createCliError("INVALID_ARGUMENT", "Option '--no-watermark' does not take a value");
        }
        watermark = false;
        break;
      }
      case "--prompt-expansion-mode": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        promptExpansionMode = res.value;
        i = res.nextIdx;
        break;
      }
      case "--callback-url": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        callbackUrl = res.value;
        i = res.nextIdx;
        break;
      }
      case "--response-format": {
        const res = readNextFlagValue(args, i, inlineVal, name);
        responseFormat = res.value;
        i = res.nextIdx;
        break;
      }
      default:
        throw createCliError("UNKNOWN_OPTION", `Unknown option for 'create': ${name}`);
    }
  }

  if (jsonStr !== undefined && jsonFile !== undefined) {
    throw createCliError("INVALID_ARGUMENT", "Cannot specify both '--json' and '--json-file'");
  }

  let payload;
  const usingJsonInput = jsonStr !== undefined || jsonFile !== undefined;

  if (usingJsonInput) {
    let rawJsonText = jsonStr;
    if (jsonFile !== undefined) {
      try {
        rawJsonText = jsonFile === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(jsonFile), "utf8");
      } catch (err) {
        throw createCliError("FILE_READ_ERROR", `Failed to read '--json-file': ${err.message}`);
      }
    }
    try {
      payload = JSON.parse(rawJsonText);
    } catch (err) {
      throw createCliError("INVALID_JSON", `Failed to parse JSON input: ${err.message}`);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw createCliError("INVALID_JSON", "Create JSON input must be a JSON object");
    }
  } else {
    if (args.length === 0) {
      throw createCliError(
        "INVALID_ARGUMENT",
        "Missing create arguments. Pass --json, --json-file, or shorthand flags such as --prompt and --ratio."
      );
    }
    payload = {
      model: model !== undefined ? model : DEFAULT_SHORTHAND_MODEL,
      resolution: resolution !== undefined ? resolution : DEFAULT_SHORTHAND_RESOLUTION,
      duration: duration !== undefined ? duration : DEFAULT_SHORTHAND_DURATION,
      content: []
    };
  }

  // Apply explicit shorthand overrides/additions
  if (usingJsonInput) {
    if (model !== undefined) payload.model = model;
    if (resolution !== undefined) payload.resolution = resolution;
    if (duration !== undefined) payload.duration = duration;
  }
  if (ratio !== undefined) payload.ratio = ratio;
  if (generateAudio !== undefined) payload.generate_audio = generateAudio;
  if (watermark !== undefined) payload.aigc_watermark = watermark;
  if (promptExpansionMode !== undefined) {
    payload.extra = {
      ...(payload.extra && typeof payload.extra === "object" && !Array.isArray(payload.extra) ? payload.extra : {}),
      prompt_expansion_mode: promptExpansionMode
    };
  }
  if (callbackUrl !== undefined) payload.callback_url = callbackUrl;
  if (responseFormat !== undefined) payload.response_format = responseFormat;
  if (shorthandContent.length > 0) {
    const existing = Array.isArray(payload.content) ? payload.content : [];
    payload.content = [...existing, ...shorthandContent];
  }

  return payload;
}

function parseSingleTaskIdArgs(cmdName, args) {
  if (args.length !== 1 || args[0].startsWith("--")) {
    throw createCliError("INVALID_ARGUMENT", `Usage: ${cmdName} <task_id>`);
  }
  return { taskId: args[0] };
}

function parseWaitArgs(args) {
  const positional = [];
  let intervalSec = 10;
  let timeoutSec = 600;
  let outPath;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token.startsWith("--")) {
      const { name, inlineVal } = splitFlagToken(token);
      if (name === "--interval") {
        const res = readNextFlagValue(args, i, inlineVal, name);
        intervalSec = parseStrictNumber(res.value, name);
        i = res.nextIdx;
      } else if (name === "--timeout") {
        const res = readNextFlagValue(args, i, inlineVal, name);
        timeoutSec = parseStrictNumber(res.value, name);
        i = res.nextIdx;
      } else if (name === "--out") {
        const res = readNextFlagValue(args, i, inlineVal, name);
        outPath = res.value;
        i = res.nextIdx;
      } else {
        throw createCliError("UNKNOWN_OPTION", `Unknown option for 'wait': ${name}`);
      }
    } else {
      positional.push(token);
    }
  }

  if (positional.length !== 1) {
    throw createCliError(
      "INVALID_ARGUMENT",
      "Usage: wait <task_id> [--interval <sec>] [--timeout <sec>] [--out <filePath>]"
    );
  }

  return {
    taskId: positional[0],
    intervalSec,
    timeoutSec,
    outPath
  };
}

function getUsageText() {
  return [
    "MiniMax V2 Video Generation CLI (via LXBOT_SECRET_GATEWAY /g/minimax)",
    "",
    "Commands:",
    "  upload <filePath> [--content-type <mime>] [--filename <name>]",
    "  create --json <json> | --json-file <path> | [shorthand options]",
    "      --model <MiniMax-H3|MiniMax-H3-Highspeed|MiniMax-H3-Lite|MiniMax-H3-Max>",
    "      --prompt <text>",
    "      --resolution <480P|768P|2K>",
    "      --duration <4-15>",
    "      --ratio <adaptive|21:9|16:9|4:3|1:1|3:4|9:16>",
    "      --first-frame <url|mm_file://|localPath>",
    "      --last-frame <url|mm_file://|localPath>",
    "      --ref-image <url|mm_file://|localPath>   (repeatable, max 9)",
    "      --ref-video <url|mm_file://|localPath>   (repeatable, max 3)",
    "      --ref-audio <url|mm_file://|localPath>   (repeatable, max 3)",
    "      --no-audio | --generate-audio[=true|false]",
    "      --watermark | --no-watermark",
    "      --prompt-expansion-mode <disabled|balanced|quality>  (MiniMax-H3-Max only)",
    "      --callback-url <url>",
    "      --response-format <task|flat>",
    "  query <task_id>",
    "  wait <task_id> [--interval 10] [--timeout 600] [--out /workspace/out/video.mp4]",
    "  cancel <task_id>",
    "",
    "Environment:",
    `  LXBOT_SECRET_GATEWAY  Credential gateway base URL (default: ${DEFAULT_GATEWAY_URL})`
  ].join("\n");
}

function formatErrorPayload(err) {
  const payload = {
    ok: false,
    code: (err && err.code) || "INTERNAL_ERROR",
    error: (err && err.message) || String(err)
  };
  const optionalFields = [
    "upstreamStatus",
    "upstreamErrorType",
    "upstreamCode",
    "request_id",
    "gatewayError",
    "hint",
    "task_id",
    "status",
    "polls",
    "elapsed_ms",
    "task",
    "curlExitCode"
  ];
  for (const field of optionalFields) {
    if (err && err[field] !== undefined) {
      payload[field] = err[field];
    }
  }
  return payload;
}

async function runCli(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const subcommand = args[0];
  const rest = args.slice(1);

  if (!subcommand || subcommand === "-h" || subcommand === "--help" || subcommand === "help") {
    if (!subcommand) {
      throw createCliError("MISSING_COMMAND", "Subcommand is required (upload, create, query, wait, cancel)", {
        hint: "Run with --help for usage."
      });
    }
    return {
      ok: true,
      usage: getUsageText()
    };
  }

  if (rest.length === 1 && (rest[0] === "-h" || rest[0] === "--help")) {
    return {
      ok: true,
      usage: getUsageText()
    };
  }

  switch (subcommand) {
    case "upload": {
      const parsed = parseUploadArgs(rest);
      return uploadLocalFile(parsed.filePath, {
        contentType: parsed.contentType,
        filename: parsed.filename
      });
    }
    case "create": {
      const payload = parseCreateArgs(rest);
      return createVideoTask(payload);
    }
    case "query": {
      const parsed = parseSingleTaskIdArgs("query", rest);
      return queryVideoTask(parsed.taskId);
    }
    case "wait": {
      const parsed = parseWaitArgs(rest);
      return waitVideoTask(parsed.taskId, {
        intervalSec: parsed.intervalSec,
        timeoutSec: parsed.timeoutSec,
        outPath: parsed.outPath
      });
    }
    case "cancel": {
      const parsed = parseSingleTaskIdArgs("cancel", rest);
      return cancelVideoTask(parsed.taskId);
    }
    default:
      throw createCliError(
        "INVALID_COMMAND",
        `Unsupported subcommand '${subcommand}'. Expected one of: upload, create, query, wait, cancel`
      );
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`${JSON.stringify(formatErrorPayload(err), null, 2)}\n`);
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_GATEWAY_URL,
  GRANT_NAME,
  UPLOAD_PURPOSE,
  ALLOWED_MODELS,
  ALLOWED_RATIOS,
  ALLOWED_PROMPT_EXPANSION_MODES,
  ALLOWED_RESPONSE_FORMATS,
  ALLOWED_CONTENT_TYPES,
  MAX_TEXT_CHARS,
  MAX_UPLOAD_FILE_BYTES,
  MIME_BY_EXT,
  createCliError,
  resolveGatewayBaseUrl,
  buildGatewayUrl,
  validateTaskId,
  validateFilename,
  resolveContentType,
  validateMediaUrl,
  validateCreateVideoParams,
  extractFileIdString,
  extractTaskIdString,
  uploadLocalFile,
  createVideoTask,
  queryVideoTask,
  waitVideoTask,
  cancelVideoTask,
  downloadVideoFile,
  parseUploadArgs,
  parseCreateArgs,
  parseWaitArgs,
  runCli,
  formatErrorPayload
};
