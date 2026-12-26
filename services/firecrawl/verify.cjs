"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  GRANT_NAME,
  SEARCH_PATH,
  SCRAPE_PATH,
  DEFAULT_LIMIT,
  DEFAULT_MAX_MARKDOWN_CHARS,
  MAX_MARKDOWN_CHARS_LIMIT,
  resolveGatewayBase,
  resolveUpstreamUrl,
  buildFirecrawlSearchRequest,
  buildFirecrawlScrapeRequest,
  sanitizeSearchData
} = require("./lib.cjs");

function verifyManifest() {
  const manifestPath = path.join(__dirname, "service.json");
  assert.ok(fs.existsSync(manifestPath), "service.json must exist");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.description, "Firecrawl web search and markdown scrape service");
  assert.deepEqual(manifest.command, ["node", "/service/server.cjs"]);
  assert.equal(manifest.port, 3220);
  assert.equal(manifest.healthPath, "/health");
  assert.deepEqual(manifest.test, ["node", "/service/test.cjs"]);
  assert.equal(manifest.state, undefined);
  assert.equal(manifest.egress, undefined);
  assert.deepEqual(manifest.credentials, ["firecrawl"]);
}

function verifyGatewayAndBuilders() {
  assert.equal(GRANT_NAME, "firecrawl");
  assert.equal(SEARCH_PATH, "/v2/search");
  assert.equal(SCRAPE_PATH, "/v2/scrape");
  assert.equal(DEFAULT_MAX_MARKDOWN_CHARS, 6000);
  assert.equal(MAX_MARKDOWN_CHARS_LIMIT, 20000);

  assert.equal(resolveGatewayBase({ gatewayUrl: "http://127.0.0.1:1081/" }), "http://127.0.0.1:1081");
  assert.equal(resolveGatewayBase({ ignoreEnv: true }), "");
  assert.equal(
    resolveUpstreamUrl({}, { gatewayUrl: "http://127.0.0.1:1081" }, SEARCH_PATH),
    "http://127.0.0.1:1081/g/firecrawl/v2/search"
  );
  assert.equal(
    resolveUpstreamUrl({}, { gatewayUrl: "http://127.0.0.1:1081" }, SCRAPE_PATH),
    "http://127.0.0.1:1081/g/firecrawl/v2/scrape"
  );

  const builtDefault = buildFirecrawlSearchRequest({ query: "Firecrawl" });
  assert.equal(builtDefault.headers["Authorization"], undefined);
  assert.equal(builtDefault.headers["Content-Type"], "application/json");
  assert.equal(builtDefault.body.query, "Firecrawl");
  assert.equal(builtDefault.body.limit, DEFAULT_LIMIT);
  assert.equal(builtDefault.scrape, false);
  assert.equal(builtDefault.body.scrapeOptions, undefined);

  assert.equal(buildFirecrawlSearchRequest({ query: "a".repeat(500) }).query.length, 500);
  assert.throws(() => buildFirecrawlSearchRequest({ query: "a".repeat(501) }), {
    statusCode: 400, code: "INVALID_QUERY"
  });

  const builtScrape = buildFirecrawlScrapeRequest({
    url: "https://docs.firecrawl.dev/introduction",
    max_markdown_chars: 8000
  });
  assert.equal(builtScrape.headers["Authorization"], undefined);
  assert.equal(builtScrape.url, "https://docs.firecrawl.dev/introduction");
  assert.equal(builtScrape.maxMarkdownChars, 8000);

  const refined = sanitizeSearchData([
    {
      markdown: "X".repeat(7500),
      html: "<p>ignore</p>",
      metadata: {
        title: "Meta Title",
        description: "Meta Description",
        sourceURL: "https://example.com/meta-url"
      }
    }
  ]);
  assert.equal(refined[0].title, "Meta Title");
  assert.equal(refined[0].markdown.length, 6000);
  assert.equal(refined[0].markdownTruncated, true);
  assert.equal(refined[0].metadata, undefined);
}

function main() {
  verifyManifest();
  verifyGatewayAndBuilders();

  const candidateTestPath = fs.existsSync(path.join(__dirname, "test.cjs"))
    ? path.join(__dirname, "test.cjs")
    : "/service/test.cjs";

  const res = spawnSync(process.execPath, [candidateTestPath], {
    stdio: "inherit",
    env: { ...process.env, LXBOT_SERVICE_VERIFY: "1" }
  });
  assert.equal(res.status, 0, `Expected test.cjs exit code 0, got ${res.status}`);

  const skillVerifyPath = path.resolve(__dirname, "../../skills/firecrawl/verify.cjs");
  if (fs.existsSync(skillVerifyPath)) {
    const skillRes = spawnSync(process.execPath, [skillVerifyPath], {
      stdio: "inherit",
      env: process.env
    });
    assert.equal(skillRes.status, 0, `Expected skills/firecrawl/verify.cjs exit code 0, got ${skillRes.status}`);
  }

  console.log("[firecrawl/verify] Candidate verification succeeded.");
}

main();
