"use strict";

process.env.TTS_DEFAULT_VOICE = "synthetic-voice";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const {
  GRANT_NAME,
  TTS_PATH,
  DEFAULT_MODEL,
  DEFAULT_REFERENCE_ID,
  DEFAULT_FORMAT,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_MP3_BITRATE,
  resolveGatewayBase,
  resolveUpstreamUrl,
  buildFishTtsRequest
} = require("./lib.cjs");

function verifyManifest() {
  const manifestPath = path.join(__dirname, "service.json");
  assert.ok(fs.existsSync(manifestPath), "service.json must exist");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.length > 0);
  assert.deepEqual(manifest.command, ["node", "/service/server.cjs"]);
  assert.equal(manifest.port, 3210);
  assert.equal(manifest.healthPath, "/health");
  assert.deepEqual(manifest.test, ["node", "/service/test.cjs"]);
  assert.equal(manifest.state, undefined);
  assert.equal(manifest.egress, undefined);
  assert.deepEqual(manifest.credentials, ["fish-audio"]);
}

function verifyGatewayAndBuilder() {
  assert.equal(GRANT_NAME, "fish-audio");
  assert.equal(TTS_PATH, "/v1/tts");
  assert.equal(resolveGatewayBase({ gatewayUrl: "http://127.0.0.1:1081/" }), "http://127.0.0.1:1081");
  assert.equal(resolveGatewayBase({ ignoreEnv: true }), "");
  assert.equal(
    resolveUpstreamUrl({}, { gatewayUrl: "http://127.0.0.1:1081" }),
    "http://127.0.0.1:1081/g/fish-audio/v1/tts"
  );

  const built = buildFishTtsRequest({ text: "测试语音合成" });
  assert.equal(built.headers["Authorization"], undefined);
  assert.equal(built.headers["Content-Type"], "application/json");
  assert.equal(built.headers["model"], DEFAULT_MODEL);
  assert.equal(built.body.text, "测试语音合成");
  assert.equal(built.body.reference_id, DEFAULT_REFERENCE_ID);
  assert.equal(built.body.format, DEFAULT_FORMAT);
  assert.equal(built.body.sample_rate, DEFAULT_SAMPLE_RATE);
  assert.equal(built.body.mp3_bitrate, DEFAULT_MP3_BITRATE);
}

function main() {
  verifyManifest();
  verifyGatewayAndBuilder();

  execFileSync(process.execPath, [path.join(__dirname, "test.cjs")], {
    stdio: "inherit",
    env: { ...process.env, LXBOT_SERVICE_VERIFY: "1", PORT: "39210" }
  });

  console.log("[fish-tts/verify] Candidate verification succeeded.");
}

main();
