"use strict";

const http = require("node:http");
const {
  GRANT_NAME,
  SEARCH_PATH,
  SCRAPE_PATH,
  DEFAULT_LIMIT,
  DEFAULT_MAX_MARKDOWN_CHARS,
  resolveGatewayBase,
  executeSearch,
  executeScrape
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

async function parseJsonBody(req, res) {
  const rawBody = await readRequestBody(req);
  if (!rawBody || !rawBody.trim()) return {};
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { ok: false, code: "INVALID_JSON", error: "Request body must be a JSON object" });
      return null;
    }
    return parsed;
  } catch {
    sendJson(res, 400, { ok: false, code: "INVALID_JSON", error: "Request body must be valid JSON" });
    return null;
  }
}

function createFirecrawlServer(options = {}) {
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
          service: "firecrawl",
          configured: Boolean(resolveGatewayBase(runtimeOptions)),
          grant: GRANT_NAME,
          defaults: {
            search_path: SEARCH_PATH,
            scrape_path: SCRAPE_PATH,
            limit: DEFAULT_LIMIT,
            scrape: false,
            max_markdown_chars: DEFAULT_MAX_MARKDOWN_CHARS
          }
        });
      }

      if (method === "POST" && pathname === "/search") {
        const body = await parseJsonBody(req, res);
        if (body === null) return;
        const result = await executeSearch(body, runtimeOptions);
        const serialized = JSON.stringify(result);
        if (Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES) {
          return sendJson(res, 413, {
            ok: false,
            code: "RESPONSE_TOO_LARGE",
            error: "Search results exceed 1 MiB response limit; please lower 'limit' or disable 'scrape'."
          });
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(serialized, "utf8"),
          "Cache-Control": "no-store"
        });
        return res.end(serialized);
      }

      if (method === "POST" && pathname === "/scrape") {
        const body = await parseJsonBody(req, res);
        if (body === null) return;
        const result = await executeScrape(body, runtimeOptions);
        const serialized = JSON.stringify(result);
        if (Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES) {
          return sendJson(res, 413, {
            ok: false,
            code: "RESPONSE_TOO_LARGE",
            error: "Scrape result exceeds 1 MiB response limit; please lower 'max_markdown_chars'."
          });
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(serialized, "utf8"),
          "Cache-Control": "no-store"
        });
        return res.end(serialized);
      }

      return sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `Unsupported route: ${method} ${pathname}` });
    } catch (err) {
      const statusCode = Number(err.statusCode) || 500;
      const errorPayload = { ok: false, code: err.code || "INTERNAL_ERROR", error: err.message || "Internal server error" };
      if (err.upstreamStatus) errorPayload.upstreamStatus = err.upstreamStatus;
      return sendJson(res, statusCode, errorPayload);
    }
  });

  return { server };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3220;
  const host = process.env.HOST || "127.0.0.1";
  const { server } = createFirecrawlServer();
  server.listen(port, host, () => {
    console.error(`[firecrawl] listening on http://${host}:${port}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = { createFirecrawlServer };
