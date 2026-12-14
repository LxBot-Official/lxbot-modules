"use strict";

process.env.TTS_DEFAULT_VOICE = "synthetic-voice";

const assert = require("node:assert/strict");
const http = require("node:http");
const {
  GRANT_NAME,
  DEFAULT_MODEL,
  DEFAULT_REFERENCE_ID,
  DEFAULT_FORMAT,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_MP3_BITRATE,
  SYNTHETIC_MP3_FRAME
} = require("./lib.cjs");
const { createFishTtsServer } = require("./server.cjs");

function httpJsonRequest(url, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined;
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
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody = null;
      try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = rawBody; }
      lastCaptured = { method: req.method, url: req.url, headers: req.headers, body: parsedBody };
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": SYNTHETIC_MP3_FRAME.length });
      res.end(SYNTHETIC_MP3_FRAME);
    });
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const addr = mockServer.address();
  return {
    mockServer,
    gatewayUrl: `http://127.0.0.1:${addr.port}`,
    getLastCaptured: () => lastCaptured
  };
}

async function runServiceTests() {
  const { mockServer, gatewayUrl, getLastCaptured } = await startMockGateway();

  const { server: unconfiguredServer } = createFishTtsServer({ ignoreEnv: true, verifyMode: false });
  await new Promise((resolve) => unconfiguredServer.listen(0, "127.0.0.1", resolve));
  const unconfiguredBaseUrl = `http://127.0.0.1:${unconfiguredServer.address().port}`;

  const { server: gatewayServer } = createFishTtsServer({ gatewayUrl, verifyMode: false });
  await new Promise((resolve) => gatewayServer.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${gatewayServer.address().port}`;

  try {
    const configuredPort = Number(process.env.PORT) || 3210;
    try {
      const liveHealth = await httpJsonRequest(`http://127.0.0.1:${configuredPort}/health`);
      if (liveHealth.status === 200 && liveHealth.json && liveHealth.json.service === "fish-tts") {
        assert.equal(liveHealth.json.ok, true);
        assert.equal(liveHealth.json.grant, GRANT_NAME);
      }
    } catch {}

    const unconfHealth = await httpJsonRequest(`${unconfiguredBaseUrl}/health`);
    assert.equal(unconfHealth.status, 200);
    assert.equal(unconfHealth.json.configured, false);
    assert.equal(unconfHealth.json.grant, GRANT_NAME);

    const noGatewayRes = await httpJsonRequest(`${unconfiguredBaseUrl}/tts`, {
      method: "POST",
      body: { text: "测试未配置网关" }
    });
    assert.equal(noGatewayRes.status, 412);
    assert.equal(noGatewayRes.json.code, "GATEWAY_NOT_CONFIGURED");

    const healthRes = await httpJsonRequest(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.configured, true);
    assert.equal(healthRes.json.grant, GRANT_NAME);
    assert.equal(healthRes.json.defaults.model, DEFAULT_MODEL);
    assert.equal(healthRes.json.defaults.reference_id, DEFAULT_REFERENCE_ID);
    assert.equal(healthRes.json.defaults.format, DEFAULT_FORMAT);
    assert.equal(healthRes.json.defaults.sample_rate, DEFAULT_SAMPLE_RATE);
    assert.equal(healthRes.json.defaults.mp3_bitrate, DEFAULT_MP3_BITRATE);

    const secretRes = await httpJsonRequest(`${baseUrl}/secret`, {
      method: "POST",
      body: { secret: "should-not-exist" }
    });
    assert.equal(secretRes.status, 404);
    assert.equal(secretRes.json.code, "NOT_FOUND");

    const badTextRes = await httpJsonRequest(`${baseUrl}/tts`, {
      method: "POST",
      body: { text: "   " }
    });
    assert.equal(badTextRes.status, 400);
    assert.equal(badTextRes.json.code, "INVALID_TEXT");

    const ttsRes = await httpJsonRequest(`${baseUrl}/tts`, {
      method: "POST",
      body: { text: "你好，Owner！这是一条合成语音测试。" }
    });
    assert.equal(ttsRes.status, 200);
    assert.equal(ttsRes.json.model, DEFAULT_MODEL);
    assert.equal(ttsRes.json.reference_id, DEFAULT_REFERENCE_ID);
    assert.equal(Buffer.from(ttsRes.json.audio_base64, "base64").equals(SYNTHETIC_MP3_FRAME), true);

    const captured = getLastCaptured();
    assert.equal(captured.method, "POST");
    assert.equal(captured.url, `/g/${GRANT_NAME}/v1/tts`);
    assert.equal(captured.headers["model"], DEFAULT_MODEL);
    assert.equal(captured.headers["authorization"], undefined);
    assert.equal(captured.body.reference_id, DEFAULT_REFERENCE_ID);

    const customRes = await httpJsonRequest(`${baseUrl}/tts`, {
      method: "POST",
      body: { text: "自定义模型与音色测试", reference_id: "custom_ref_001", model: "speech-1.6" }
    });
    assert.equal(customRes.status, 200);
    assert.equal(customRes.json.model, "speech-1.6");
    assert.equal(customRes.json.reference_id, "custom_ref_001");

    const customCaptured = getLastCaptured();
    assert.equal(customCaptured.url, `/g/${GRANT_NAME}/v1/tts`);
    assert.equal(customCaptured.headers["model"], "speech-1.6");
    assert.equal(customCaptured.headers["authorization"], undefined);

    console.log("[fish-tts/test] All service integration tests passed.");
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    await new Promise((resolve) => unconfiguredServer.close(resolve));
    await new Promise((resolve) => gatewayServer.close(resolve));
  }
}

runServiceTests().catch((err) => {
  console.error("[fish-tts/test] FAILED:", err);
  process.exit(1);
});
