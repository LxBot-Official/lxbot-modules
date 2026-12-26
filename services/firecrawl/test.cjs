"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const {
  GRANT_NAME,
  DEFAULT_LIMIT,
  DEFAULT_MAX_MARKDOWN_CHARS,
  MAX_MARKDOWN_CHARS_LIMIT
} = require("./lib.cjs");
const { createFirecrawlServer } = require("./server.cjs");

function httpJsonRequest(url, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body !== undefined
      ? (typeof body === "string" ? body : JSON.stringify(body))
      : undefined;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: payload !== undefined
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : {}
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function startMockGateway() {
  let lastCaptured = null;
  let nextStatus = 200;
  let nextResponse = null;

  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody = null;
      try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = rawBody; }

      lastCaptured = { method: req.method, url: req.url, headers: req.headers, body: parsedBody };
      const status = nextStatus;
      let defaultPayload;

      if (req.url === `/g/${GRANT_NAME}/v2/scrape`) {
        defaultPayload = {
          success: true,
          data: {
            markdown: "S".repeat(MAX_MARKDOWN_CHARS_LIMIT + 5000),
            html: "<html><body>noisy html</body></html>",
            rawHtml: "<html><body>raw html</body></html>",
            links: ["https://example.com/a"],
            metadata: {
              title: "Scraped Page Title",
              description: "Scraped page description from metadata",
              sourceURL: parsedBody && parsedBody.url ? parsedBody.url : "https://example.com/scraped",
              ogTitle: "OG Title",
              ogImage: "https://example.com/og.png",
              favicon: "https://example.com/favicon.ico",
              statusCode: 200
            }
          }
        };
      } else {
        const wantsMarkdown = Boolean(parsedBody && parsedBody.scrapeOptions);
        defaultPayload = {
          success: true,
          data: { web: [
            {
              title: "Firecrawl Documentation",
              url: "https://docs.firecrawl.dev/introduction",
              description: "Turn websites into LLM-ready markdown data.",
              ...(wantsMarkdown ? { markdown: "# Firecrawl Intro\n\nWelcome to Firecrawl web search and markdown scrape." } : {}),
              html: "<html>noisy</html>",
              metadata: { title: "Firecrawl Meta Title", ogImage: "https://docs.firecrawl.dev/og.png" }
            },
            {
              title: "Long Article Test",
              url: "https://example.com/long-article",
              description: "Article with oversized markdown content",
              ...(wantsMarkdown ? { markdown: "M".repeat(DEFAULT_MAX_MARKDOWN_CHARS + 3000) } : {}),
              metadata: { ogTitle: "Long Article OG" }
            }
          ], news: [{ title: "Ignore non-web results" }] }
        };
      }

      const payloadObj = nextResponse !== null ? nextResponse : defaultPayload;
      nextStatus = 200;
      nextResponse = null;

      const bodyStr = JSON.stringify(payloadObj);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(bodyStr)
      });
      res.end(bodyStr);
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const addr = mockServer.address();
  return {
    mockServer,
    gatewayUrl: `http://127.0.0.1:${addr.port}`,
    getLastCaptured: () => lastCaptured,
    setNextMockResponse: (status, responseObj) => {
      nextStatus = status;
      nextResponse = responseObj;
    }
  };
}

async function runServiceTests() {
  const { mockServer, gatewayUrl, getLastCaptured, setNextMockResponse } = await startMockGateway();

  const { server: unconfiguredServer } = createFirecrawlServer({ ignoreEnv: true, verifyMode: false });
  await new Promise((resolve) => unconfiguredServer.listen(0, "127.0.0.1", resolve));
  const unconfiguredBaseUrl = `http://127.0.0.1:${unconfiguredServer.address().port}`;

  const { server: gatewayServer } = createFirecrawlServer({ gatewayUrl, verifyMode: false });
  await new Promise((resolve) => gatewayServer.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${gatewayServer.address().port}`;

  try {
    const configuredPort = Number(process.env.PORT) || 3220;
    try {
      const liveHealth = await httpJsonRequest(`http://127.0.0.1:${configuredPort}/health`);
      if (liveHealth.status === 200 && liveHealth.json && liveHealth.json.service === "firecrawl") {
        assert.equal(liveHealth.json.ok, true);
        assert.equal(liveHealth.json.grant, GRANT_NAME);
      }
    } catch {}

    const unconfHealth = await httpJsonRequest(`${unconfiguredBaseUrl}/health`);
    assert.equal(unconfHealth.status, 200);
    assert.equal(unconfHealth.json.configured, false);
    assert.equal(unconfHealth.json.grant, GRANT_NAME);

    const noGatewaySearch = await httpJsonRequest(`${unconfiguredBaseUrl}/search`, {
      method: "POST",
      body: { query: "Firecrawl search test" }
    });
    assert.equal(noGatewaySearch.status, 412);
    assert.equal(noGatewaySearch.json.code, "GATEWAY_NOT_CONFIGURED");

    const noGatewayScrape = await httpJsonRequest(`${unconfiguredBaseUrl}/scrape`, {
      method: "POST",
      body: { url: "https://docs.firecrawl.dev/introduction" }
    });
    assert.equal(noGatewayScrape.status, 412);
    assert.equal(noGatewayScrape.json.code, "GATEWAY_NOT_CONFIGURED");

    const healthRes = await httpJsonRequest(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.configured, true);
    assert.equal(healthRes.json.grant, GRANT_NAME);
    assert.equal(healthRes.json.defaults.search_path, "/v2/search");
    assert.equal(healthRes.json.defaults.scrape_path, "/v2/scrape");
    assert.equal(healthRes.json.defaults.limit, DEFAULT_LIMIT);
    assert.equal(healthRes.json.defaults.scrape, false);
    assert.equal(healthRes.json.defaults.max_markdown_chars, 6000);

    const missingQueryRes = await httpJsonRequest(`${baseUrl}/search`, { method: "POST", body: {} });
    assert.equal(missingQueryRes.status, 400);
    assert.equal(missingQueryRes.json.code, "INVALID_QUERY");

    const defaultSearchRes = await httpJsonRequest(`${baseUrl}/search`, {
      method: "POST",
      body: { query: "Firecrawl lightweight search", limit: 3 }
    });
    assert.equal(defaultSearchRes.status, 200);
    assert.equal(defaultSearchRes.json.scrape, false);
    assert.equal(defaultSearchRes.json.count, 2);
    assert.deepEqual(defaultSearchRes.json.results, defaultSearchRes.json.data);
    assert.deepEqual(Object.keys(defaultSearchRes.json.results[0]).sort(), ["description", "title", "url"]);

    const capturedDefault = getLastCaptured();
    assert.equal(capturedDefault.method, "POST");
    assert.equal(capturedDefault.url, `/g/${GRANT_NAME}/v2/search`);
    assert.equal(capturedDefault.headers["authorization"], undefined);
    assert.deepEqual(capturedDefault.body, {
      query: "Firecrawl lightweight search", limit: 3, sources: [{ type: "web" }], highlights: false
    });

    const scrapeSearchRes = await httpJsonRequest(`${baseUrl}/search`, {
      method: "POST",
      body: { query: "Firecrawl documentation", limit: 3, tbs: "qdr:w", location: "Germany", country: "de", lang: "de", scrape: true }
    });
    assert.equal(scrapeSearchRes.status, 200);
    assert.equal(scrapeSearchRes.json.scrape, true);
    assert.match(scrapeSearchRes.json.results[0].markdown, /# Firecrawl Intro/);
    assert.equal(scrapeSearchRes.json.results[1].markdown.length, DEFAULT_MAX_MARKDOWN_CHARS);
    assert.equal(scrapeSearchRes.json.results[1].markdownTruncated, true);

    const capturedScrapeSearch = getLastCaptured();
    assert.equal(capturedScrapeSearch.url, `/g/${GRANT_NAME}/v2/search`);
    assert.equal(capturedScrapeSearch.headers["authorization"], undefined);

    assert.deepEqual(capturedScrapeSearch.body.scrapeOptions, {
      formats: [{ type: "markdown" }], onlyMainContent: true
    });
    assert.equal(capturedScrapeSearch.body.tbs, "qdr:w");
    assert.equal(capturedScrapeSearch.body.location, "Germany");
    assert.equal(capturedScrapeSearch.body.lang, "de");
    assert.equal(capturedScrapeSearch.body.country, "DE");

    setNextMockResponse(200, { success: true, data: { web: [] }, warning: "Empty" });
    const empty = await httpJsonRequest(`${baseUrl}/search`, { method: "POST", body: { query: "nothing" } });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.results, []);
    assert.equal(empty.json.warning, "Empty");

    // An unexpected schema must not masquerade as a successful search with no hits.
    for (const [route, body, data] of [
      ["search", { query: "test" }, []],
      ["search", { query: "test" }, { web: {} }],
      ["scrape", { url: "https://example.com/" }, null]
    ]) {
      setNextMockResponse(200, { success: true, data });
      const invalid = await httpJsonRequest(`${baseUrl}/${route}`, { method: "POST", body });
      assert.equal(invalid.status, 502);
      assert.equal(invalid.json.code, "UPSTREAM_INVALID_DATA");
    }

    const invalidUrlRes = await httpJsonRequest(`${baseUrl}/scrape`, {
      method: "POST",
      body: { url: "not-a-valid-url" }
    });
    assert.equal(invalidUrlRes.status, 400);
    assert.equal(invalidUrlRes.json.code, "INVALID_URL");

    const targetPageUrl = "https://docs.firecrawl.dev/scrape-target";
    const scrapePageRes = await httpJsonRequest(`${baseUrl}/scrape`, {
      method: "POST",
      body: { url: targetPageUrl }
    });
    assert.equal(scrapePageRes.status, 200);
    assert.equal(scrapePageRes.json.results[0].title, "Scraped Page Title");
    assert.equal(scrapePageRes.json.results[0].markdown.length, DEFAULT_MAX_MARKDOWN_CHARS);
    assert.equal(scrapePageRes.json.results[0].markdownTruncated, true);

    const capturedScrape = getLastCaptured();
    assert.equal(capturedScrape.url, `/g/${GRANT_NAME}/v2/scrape`);
    assert.equal(capturedScrape.headers["authorization"], undefined);
    assert.deepEqual(capturedScrape.body, {
      url: targetPageUrl, formats: [{ type: "markdown" }], onlyMainContent: true
    });
    assert.deepEqual(scrapePageRes.json.results, scrapePageRes.json.data);
    assert.equal(scrapePageRes.json.results[0].url, targetPageUrl);

    const customCharsRes = await httpJsonRequest(`${baseUrl}/scrape`, {
      method: "POST",
      body: { url: targetPageUrl, max_markdown_chars: 1500 }
    });
    assert.equal(customCharsRes.status, 200);
    assert.equal(customCharsRes.json.results[0].markdown.length, 1500);

    const cappedCharsRes = await httpJsonRequest(`${baseUrl}/scrape`, {
      method: "POST",
      body: { url: targetPageUrl, max_markdown_chars: 50000 }
    });
    assert.equal(cappedCharsRes.status, 200);
    assert.equal(cappedCharsRes.json.results[0].markdown.length, MAX_MARKDOWN_CHARS_LIMIT);

    setNextMockResponse(401, { success: false, error: "Unauthorized: Invalid token" });
    const upstreamErrRes = await httpJsonRequest(`${baseUrl}/search`, {
      method: "POST",
      body: { query: "test error handling" }
    });
    assert.equal(upstreamErrRes.status, 502);
    assert.equal(upstreamErrRes.json.code, "UPSTREAM_API_ERROR");
    assert.equal(upstreamErrRes.json.upstreamStatus, 401);

    console.log("[firecrawl/test] All service integration tests passed.");
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    await new Promise((resolve) => unconfiguredServer.close(resolve));
    await new Promise((resolve) => gatewayServer.close(resolve));
  }
}

runServiceTests().catch((err) => {
  console.error("[firecrawl/test] FAILED:", err);
  process.exit(1);
});
