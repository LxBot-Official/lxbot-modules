"use strict";

const http = require("node:http");
const https = require("node:https");

const GRANT_NAME = "firecrawl";
const SEARCH_PATH = "/v1/search";
const SCRAPE_PATH = "/v1/scrape";
const DEFAULT_LIMIT = 5;
const MIN_LIMIT = 1;
const MAX_LIMIT = 20;
const MAX_QUERY_LENGTH = 1000;
const DEFAULT_MAX_MARKDOWN_CHARS = 6000;
const MAX_MARKDOWN_CHARS_LIMIT = 20000;
const MAX_TOTAL_MARKDOWN_BYTES = 850 * 1024;

function normalizeMaxMarkdownChars(raw, fallback = DEFAULT_MAX_MARKDOWN_CHARS) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(MAX_MARKDOWN_CHARS_LIMIT, Math.max(1, Math.trunc(parsed)));
}

function resolveMaxMarkdownChars(params = {}, options = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const safeOptions = options && typeof options === "object" ? options : {};
  const candidate =
    safeParams.max_markdown_chars ??
    safeParams.maxMarkdownChars ??
    safeOptions.max_markdown_chars ??
    safeOptions.maxMarkdownChars;
  return normalizeMaxMarkdownChars(candidate, DEFAULT_MAX_MARKDOWN_CHARS);
}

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

function buildFirecrawlSearchRequest(params = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const query = typeof safeParams.query === "string" ? safeParams.query.trim() : "";
  if (!query) {
    const err = new Error("Field 'query' is required and must be a non-empty string");
    err.statusCode = 400;
    err.code = "INVALID_QUERY";
    throw err;
  }
  if (query.length > MAX_QUERY_LENGTH) {
    const err = new Error(`Field 'query' exceeds maximum length of ${MAX_QUERY_LENGTH} characters`);
    err.statusCode = 400;
    err.code = "INVALID_QUERY";
    throw err;
  }

  let limit = DEFAULT_LIMIT;
  if (safeParams.limit !== undefined && safeParams.limit !== null && safeParams.limit !== "") {
    const parsedLimit = Number(safeParams.limit);
    if (Number.isFinite(parsedLimit)) {
      limit = Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.trunc(parsedLimit)));
    }
  }

  const scrape = safeParams.scrape === true;
  const maxMarkdownChars = resolveMaxMarkdownChars(safeParams);
  const body = { query, limit };

  if (typeof safeParams.tbs === "string" && safeParams.tbs.trim()) body.tbs = safeParams.tbs.trim();
  if (typeof safeParams.location === "string" && safeParams.location.trim()) body.location = safeParams.location.trim();
  if (typeof safeParams.lang === "string" && safeParams.lang.trim()) body.lang = safeParams.lang.trim();
  if (typeof safeParams.country === "string" && safeParams.country.trim()) body.country = safeParams.country.trim();
  if (typeof safeParams.timeout === "number" && Number.isFinite(safeParams.timeout) && safeParams.timeout > 0) {
    body.timeout = Math.trunc(safeParams.timeout);
  }
  if (scrape) {
    body.scrapeOptions = { formats: ["markdown"], onlyMainContent: true };
  }

  return {
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body,
    query,
    limit,
    scrape,
    maxMarkdownChars
  };
}

function buildFirecrawlScrapeRequest(params = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const rawUrl = typeof safeParams.url === "string" ? safeParams.url.trim() : "";
  if (!rawUrl) {
    const err = new Error("Field 'url' is required and must be a non-empty string");
    err.statusCode = 400;
    err.code = "INVALID_URL";
    throw err;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    const err = new Error("Field 'url' must be a valid HTTP or HTTPS URL");
    err.statusCode = 400;
    err.code = "INVALID_URL";
    throw err;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    const err = new Error("Field 'url' must use http or https protocol");
    err.statusCode = 400;
    err.code = "INVALID_URL";
    throw err;
  }

  const url = parsedUrl.toString();
  const maxMarkdownChars = resolveMaxMarkdownChars(safeParams);
  const onlyMainContent = safeParams.onlyMainContent !== undefined ? Boolean(safeParams.onlyMainContent) : true;
  const body = { url, formats: ["markdown"], onlyMainContent };

  if (typeof safeParams.timeout === "number" && Number.isFinite(safeParams.timeout) && safeParams.timeout > 0) {
    body.timeout = Math.trunc(safeParams.timeout);
  }
  if (typeof safeParams.waitFor === "number" && Number.isFinite(safeParams.waitFor) && safeParams.waitFor > 0) {
    body.waitFor = Math.trunc(safeParams.waitFor);
  }

  return {
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body,
    url,
    maxMarkdownChars
  };
}

function sanitizeSearchData(data, maxMarkdownChars = DEFAULT_MAX_MARKDOWN_CHARS, options = {}) {
  if (!Array.isArray(data)) return [];
  const safeOptions = options && typeof options === "object" ? options : {};
  const includeMarkdown = safeOptions.includeMarkdown !== false;
  const fallbackUrl = typeof safeOptions.fallbackUrl === "string" ? safeOptions.fallbackUrl : "";
  const charLimit = normalizeMaxMarkdownChars(maxMarkdownChars, DEFAULT_MAX_MARKDOWN_CHARS);
  let remainingBytes = MAX_TOTAL_MARKDOWN_BYTES;

  return data.map((item) => {
    if (!item || typeof item !== "object") return item;
    const meta = item.metadata && typeof item.metadata === "object" ? item.metadata : {};
    const title = typeof item.title === "string" && item.title
      ? item.title
      : (typeof meta.title === "string" ? meta.title : (typeof meta.ogTitle === "string" ? meta.ogTitle : ""));
    const url = typeof item.url === "string" && item.url
      ? item.url
      : (typeof meta.sourceURL === "string" && meta.sourceURL
          ? meta.sourceURL
          : (typeof meta.url === "string" && meta.url ? meta.url : fallbackUrl));
    const description = typeof item.description === "string" && item.description
      ? item.description
      : (typeof item.snippet === "string" && item.snippet
          ? item.snippet
          : (typeof meta.description === "string"
              ? meta.description
              : (typeof meta.ogDescription === "string" ? meta.ogDescription : "")));

    const refined = { title, url, description };
    if (includeMarkdown && typeof item.markdown === "string") {
      let md = item.markdown;
      let truncated = Boolean(item.markdownTruncated);
      if (md.length > charLimit) {
        md = md.slice(0, charLimit);
        truncated = true;
      }
      if (Buffer.byteLength(md, "utf8") > remainingBytes) {
        md = remainingBytes <= 0 ? "" : Buffer.from(md, "utf8").subarray(0, remainingBytes).toString("utf8");
        truncated = true;
      }
      remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(md, "utf8"));
      refined.markdown = md;
      if (truncated) refined.markdownTruncated = true;
    }
    return refined;
  });
}

function resolveUpstreamUrl(params = {}, options = {}, apiPath = SEARCH_PATH) {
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
  if (safeOptions.url || safeOptions.apiUrl) return safeOptions.url || safeOptions.apiUrl;

  const gatewayBase = resolveGatewayBase(safeOptions);
  if (!gatewayBase) {
    const err = new Error(`Secret gateway is not configured for grant '${GRANT_NAME}'`);
    err.statusCode = 412;
    err.code = "GATEWAY_NOT_CONFIGURED";
    throw err;
  }
  return `${gatewayBase}/g/${GRANT_NAME}${apiPath}`;
}

function requestUpstream(urlOrOptions, maybeOptions = {}) {
  const options = typeof urlOrOptions === "string"
    ? { ...maybeOptions, url: urlOrOptions }
    : (urlOrOptions && typeof urlOrOptions === "object" ? urlOrOptions : {});
  const targetUrl = options.url;
  const method = options.method || "POST";
  const headers = options.headers || {};
  const rawBody = options.body !== undefined
    ? (typeof options.body === "string" ? options.body : JSON.stringify(options.body))
    : "";
  const timeoutMs = Number(options.timeoutMs) || 30000;
  const maxMarkdownChars = normalizeMaxMarkdownChars(options.maxMarkdownChars, DEFAULT_MAX_MARKDOWN_CHARS);
  const includeMarkdown = options.includeMarkdown !== false;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(targetUrl);
    } catch {
      const urlErr = new Error(`Invalid upstream URL: ${targetUrl}`);
      urlErr.statusCode = 502;
      urlErr.code = "UPSTREAM_URL_INVALID";
      return reject(urlErr);
    }
    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: Number(target.port) || (isHttps ? 443 : 80),
        path: target.pathname + target.search,
        method,
        headers: { ...headers, "Content-Length": Buffer.byteLength(rawBody) },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
            if (json && typeof json === "object" && Array.isArray(json.data)) {
              json.data = sanitizeSearchData(json.data, maxMarkdownChars, { includeMarkdown });
            }
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 500, headers: res.headers, buffer, text, json });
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
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

function validateUpstreamResponse(upstreamRes) {
  if (upstreamRes.status < 200 || upstreamRes.status >= 300) {
    let upstreamMessage = upstreamRes.text ? upstreamRes.text.slice(0, 500) : `HTTP ${upstreamRes.status}`;
    if (upstreamRes.json && typeof upstreamRes.json === "object") {
      upstreamMessage = upstreamRes.json.error || upstreamRes.json.message || upstreamMessage;
    }
    const err = new Error(`Firecrawl API returned HTTP ${upstreamRes.status}: ${upstreamMessage}`);
    err.statusCode = 502;
    err.upstreamStatus = upstreamRes.status;
    err.code = "UPSTREAM_API_ERROR";
    throw err;
  }
  if (!upstreamRes.json || typeof upstreamRes.json !== "object") {
    const err = new Error("Firecrawl API returned invalid JSON response");
    err.statusCode = 502;
    err.code = "UPSTREAM_INVALID_JSON";
    throw err;
  }
  if (upstreamRes.json.success === false) {
    const err = new Error(`Firecrawl API error: ${upstreamRes.json.error || upstreamRes.json.message || "Unknown upstream error"}`);
    err.statusCode = 502;
    err.code = "UPSTREAM_API_ERROR";
    throw err;
  }
}

async function executeSearch(params = {}, options = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const safeOptions = options && typeof options === "object" ? options : {};
  const { headers, body, query, scrape } = buildFirecrawlSearchRequest(safeParams);
  const targetUrl = resolveUpstreamUrl(safeParams, safeOptions, SEARCH_PATH);
  const effectiveMaxChars = resolveMaxMarkdownChars(safeParams, safeOptions);

  const upstreamRes = await requestUpstream({
    url: targetUrl,
    method: "POST",
    headers,
    body,
    timeoutMs: safeOptions.timeoutMs,
    maxMarkdownChars: effectiveMaxChars,
    includeMarkdown: scrape
  });
  validateUpstreamResponse(upstreamRes);

  const results = sanitizeSearchData(
    Array.isArray(upstreamRes.json.data) ? upstreamRes.json.data : [],
    effectiveMaxChars,
    { includeMarkdown: scrape }
  );
  const responsePayload = { ok: true, query, scrape, count: results.length, results, data: results };
  if (upstreamRes.json.warning) responsePayload.warning = upstreamRes.json.warning;
  return responsePayload;
}

async function executeScrape(params = {}, options = {}) {
  const safeParams = params && typeof params === "object" ? params : {};
  const safeOptions = options && typeof options === "object" ? options : {};
  const { headers, body, url } = buildFirecrawlScrapeRequest(safeParams);
  const targetUrl = resolveUpstreamUrl(safeParams, safeOptions, SCRAPE_PATH);
  const effectiveMaxChars = resolveMaxMarkdownChars(safeParams, safeOptions);

  const upstreamRes = await requestUpstream({
    url: targetUrl,
    method: "POST",
    headers,
    body,
    timeoutMs: safeOptions.timeoutMs,
    maxMarkdownChars: effectiveMaxChars,
    includeMarkdown: true
  });
  validateUpstreamResponse(upstreamRes);

  const rawData = upstreamRes.json.data;
  const rawItems = Array.isArray(rawData) ? rawData : (rawData && typeof rawData === "object" ? [rawData] : []);
  const results = sanitizeSearchData(rawItems, effectiveMaxChars, { includeMarkdown: true, fallbackUrl: url });
  const responsePayload = { ok: true, url, count: results.length, results, data: results };
  if (upstreamRes.json.warning) responsePayload.warning = upstreamRes.json.warning;
  return responsePayload;
}

module.exports = {
  GRANT_NAME,
  SEARCH_PATH,
  SCRAPE_PATH,
  DEFAULT_LIMIT,
  MIN_LIMIT,
  MAX_LIMIT,
  MAX_QUERY_LENGTH,
  DEFAULT_MAX_MARKDOWN_CHARS,
  MAX_MARKDOWN_CHARS_LIMIT,
  normalizeMaxMarkdownChars,
  resolveMaxMarkdownChars,
  resolveGatewayBase,
  resolveUpstreamUrl,
  buildFirecrawlSearchRequest,
  buildFirecrawlScrapeRequest,
  sanitizeSearchData,
  requestUpstream,
  executeSearch,
  executeScrape
};
