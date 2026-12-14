"use strict";

process.env.TTS_DEFAULT_VOICE = "synthetic-voice";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createTestContext } = require("@lxbot/plugin-sdk");
const ttsPlugin = require("./main.cjs");

const SAMPLE_MP3 = Buffer.from(
  "fffb90640000000000000000000000000000000000000000000000000000000000000000",
  "hex"
);

function makeOutDir(t) {
  const dir = path.join("/workspace/out", `tts-test-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("registers tts command metadata without middleware", async (t) => {
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(ttsPlugin);

  assert.deepEqual(harness.getCommands(), [
    { name: "tts", description: "文字转语音", permission: "all" },
  ]);
  assert.equal(harness.hasMiddleware(), false);
});

test("synthesizes audio via fish-tts with default and custom options", async (t) => {
  const outDir = makeOutDir(t);
  const requests = [];
  const harness = await createTestContext({
    services: {
      "fish-tts": async (req) => {
        requests.push(req);
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            format: "mp3",
            audio_base64: SAMPLE_MP3.toString("base64"),
          }),
        };
      },
    },
  });
  t.after(() => harness.dispose());
  await harness.load(ttsPlugin, { outDir });

  const basic = await harness.command("/tts 漂泊者同学你好");
  assert.equal(basic.matched, true);
  assert.equal(basic.messages.length, 1);
  const audioEl = basic.messages[0].elements[0];
  assert.equal(audioEl.type, "audio");
  assert.equal(audioEl.attrs.voice, true);
  assert.ok(audioEl.attrs.path.startsWith(outDir));
  assert.ok(audioEl.attrs.path.endsWith(".mp3"));
  assert.equal(fs.readFileSync(audioEl.attrs.path).equals(SAMPLE_MP3), true);

  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].path, "/tts");
  assert.deepEqual(JSON.parse(requests[0].body), {
    text: "漂泊者同学你好",
    model: ttsPlugin.DEFAULT_MODEL,
    reference_id: ttsPlugin.DEFAULT_VOICE,
  });

  await harness.command("/tts --model s2.1-pro-free -v custom-voice-id 语音测试");
  assert.deepEqual(JSON.parse(requests[1].body), {
    text: "语音测试",
    model: "s2.1-pro-free",
    reference_id: "custom-voice-id",
  });

  await harness.command("/tts -m drama-3 --ref ref-voice-01 引用音色");
  assert.deepEqual(JSON.parse(requests[2].body), {
    text: "引用音色",
    model: "drama-3",
    reference_id: "ref-voice-01",
  });
});

test("preserves literal text after -- delimiter including newlines and flag-like tokens", async (t) => {
  const outDir = makeOutDir(t);
  const requests = [];
  const harness = await createTestContext({
    services: {
      "fish-tts": async (req) => {
        requests.push(JSON.parse(req.body));
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            format: "mp3",
            audio_base64: SAMPLE_MP3.toString("base64"),
          }),
        };
      },
    },
  });
  t.after(() => harness.dispose());
  await harness.load(ttsPlugin, { outDir });

  await harness.command("/tts -- 你好\n下一行 --voice literal");
  assert.equal(requests[0].text, "你好\n下一行 --voice literal");
  assert.equal(requests[0].reference_id, ttsPlugin.DEFAULT_VOICE);

  await harness.command("/tts -v custom -- 说出 --model test");
  assert.equal(requests[1].text, "说出 --model test");
  assert.equal(requests[1].reference_id, "custom");
  assert.equal(requests[1].model, ttsPlugin.DEFAULT_MODEL);
});

test("handles empty input, missing/empty option values, and service errors gracefully", async (t) => {
  const outDir = makeOutDir(t);
  let called = 0;
  const harness = await createTestContext({
    services: {
      "fish-tts": async () => {
        called += 1;
        return {
          status: 412,
          body: JSON.stringify({ ok: false, error: "API key not configured" }),
        };
      },
    },
  });
  t.after(() => harness.dispose());
  await harness.load(ttsPlugin, { outDir });

  const empty = await harness.command("/tts");
  assert.equal(empty.messages[0].text, ttsPlugin.USAGE_TEXT);
  assert.equal(called, 0);

  const missingVal = await harness.command("/tts --voice");
  assert.match(missingVal.messages[0].text, /requires a value/);
  assert.equal(called, 0);

  const emptyOpt = await harness.command("/tts --model= 你好");
  assert.match(emptyOpt.messages[0].text, /不能为空/);
  assert.equal(called, 0);

  const failed = await harness.command("/tts 你好");
  assert.equal(called, 1);
  assert.match(failed.messages[0].text, /语音合成失败：API key not configured/);
});
