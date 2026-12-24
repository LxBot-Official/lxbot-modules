"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createTestContext } = require("@lxbot/plugin-sdk");
const bilibiliPlugin = require("./main.cjs");
const {
  generateCard,
  resolveCardUrl,
  buildCardMessage,
  DETAIL_BUTTON_LABEL,
  resolveUrl,
  formatCount,
  formatDuration,
  extractVideoUrl,
  loadSeenCache,
  DEFAULT_SEEN_FILE,
} = bilibiliPlugin;
const { buildSvgCard } = require("./render_card");

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZI0AAAAASUVORK5CYII=",
  "base64"
);

function mockBiliResponse(bvid = "BV1DEMO00001") {
  return {
    code: 0,
    data: {
      bvid,
      title: "Fixture <title> & video",
      desc: "A description",
      pic: "https://fixture.invalid/cover.png",
      owner: { name: "Fixture author", face: "https://fixture.invalid/face.png" },
      pubdate: 1700000000,
      duration: 125,
      stat: { view: 123456, danmaku: 88, like: 1200, coin: 45, favorite: 300 },
    },
  };
}

test("BV and av URLs, malformed input and upstream errors", async () => {
  fs.rmSync(DEFAULT_SEEN_FILE, { force: true });
  assert.deepEqual(await resolveUrl("https://www.bilibili.com/video/BV1DEMO00001"), {
    type: "bvid",
    id: "BV1DEMO00001",
  });
  assert.deepEqual(await resolveUrl("https://www.bilibili.com/video/av123"), {
    type: "aid",
    id: "123",
  });
  await assert.rejects(generateCard(""), /valid Bilibili/);
  await assert.rejects(
    generateCard("https://www.bilibili.com/video/av123", {
      requestJson: async () => ({ code: -404, message: "missing" }),
    }),
    /missing/
  );
});

test("offline API and image fixture renders OpenGraph card PNG with bundled icons and fonts", async () => {
  fs.rmSync(DEFAULT_SEEN_FILE, { force: true });
  const result = await generateCard("https://www.bilibili.com/video/av123", {
    requestJson: async (url) => {
      assert.match(url, /aid=123/);
      return mockBiliResponse("BV1DEMO00001");
    },
    requestBuffer: async () => png,
  });
  assert.equal(result.skipped, false);
  assert.equal(result.url, "https://www.bilibili.com/video/BV1DEMO00001");
  assert.match(result.path, /^\/workspace\/out\/bili_/);
  const bytes = fs.readFileSync(result.path);
  assert.equal(bytes.subarray(1, 4).toString(), "PNG");
  assert.equal(bytes.readUInt32BE(16), 1600);
  assert.ok(bytes.readUInt32BE(20) > 1000 && bytes.readUInt32BE(20) < 1500);
  assert.ok(bytes.length > 10000);

  const svg = buildSvgCard({
    title: "<unsafe>&",
    desc: "Subtitle line",
    ownerName: "Fixture",
    views: "12.3万",
    danmaku: "88",
    likes: "1200",
  });
  assert.match(svg, /&lt;unsafe&gt;&amp;/);
  assert.match(svg, /bilibili\.com/);
  assert.equal(formatCount(12345), "1.2万");
  assert.equal(formatDuration(125), "02:05");
});

test("extract links from QQ cards and composite messages", () => {
  const video = "https://www.bilibili.com/video/BV1DEMO00001";
  assert.equal(extractVideoUrl(video + "?share_source=qq#test"), video);
  assert.equal(
    extractVideoUrl("[卡片消息] 图文H5\ntitle: 示例\njump_url: " + video + "?share_source=qq"),
    video
  );
  assert.equal(extractVideoUrl("分享一下 " + video + "?p=2 很好看"), video);
  assert.equal(extractVideoUrl("看看 https://b23.tv/AbC123?share=1 谢谢"), "https://b23.tv/AbC123");
  assert.equal(extractVideoUrl("https://bilibili.com.evil/video/BV1DEMO00001"), null);
  assert.equal(extractVideoUrl("https://bilibili.com/read/cv123"), null);
  assert.equal(extractVideoUrl("https://www.bilibili.com:8443/video/BV1DEMO00002"), null);
});

function assertCardWithDetailButton(message, expectedUrl) {
  assert.equal(message.text, "");
  assert.equal(message.elements.length, 2);
  assert.equal(message.elements[0].type, "image");
  assert.ok(fs.existsSync(message.elements[0].attrs.path), `Expected image file to exist: ${message.elements[0].attrs.path}`);
  assert.deepEqual(message.elements[1], {
    type: "link",
    attrs: {
      label: DETAIL_BUTTON_LABEL,
      url: expectedUrl,
    },
  });
}

test("resolveCardUrl and buildCardMessage normalize Bilibili video URLs and reject unsafe values", () => {
  assert.equal(DETAIL_BUTTON_LABEL, "查看详情");
  assert.equal(
    resolveCardUrl({ bvid: "BV1DEMO00001", aid: 123 }),
    "https://www.bilibili.com/video/BV1DEMO00001"
  );
  assert.equal(
    resolveCardUrl({ bvid: "../evil", aid: 123456 }),
    "https://www.bilibili.com/video/av123456"
  );
  assert.equal(
    resolveCardUrl({ bvid: "bad" }, { type: "bvid", id: "BV1DEMO00002" }),
    "https://www.bilibili.com/video/BV1DEMO00002"
  );
  assert.equal(
    resolveCardUrl({ url: "https://m.bilibili.com/video/av987654?share=1" }),
    "https://www.bilibili.com/video/av987654"
  );
  assert.equal(resolveCardUrl({ bvid: "bad", url: "https://evil.example/video/BV1DEMO00001" }), "");
  assert.equal(resolveCardUrl({ bvid: "bad", url: "javascript:alert(1)" }), "");

  assert.equal(buildCardMessage({ skipped: true }), undefined);
  assert.deepEqual(
    buildCardMessage({
      skipped: false,
      path: "/workspace/out/bili_BV1DEMO00001.png",
      bvid: "BV1DEMO00001",
      url: "https://www.bilibili.com/video/BV1DEMO00001",
    }),
    [
      { type: "image", attrs: { path: "/workspace/out/bili_BV1DEMO00001.png" } },
      { type: "link", attrs: { label: "查看详情", url: "https://www.bilibili.com/video/BV1DEMO00001" } },
    ]
  );
  assert.deepEqual(
    buildCardMessage({
      skipped: false,
      path: "/workspace/out/bili_bad.png",
      bvid: "bad",
      url: "https://evil.example/x",
    }),
    { type: "image", attrs: { path: "/workspace/out/bili_bad.png" } }
  );
});

test("Cordis middleware handles standalone consume, nativeShare, mixed/mention background, slash commands and dedup", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-mw-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const seenFile = path.join(tmpDir, "seen.json");
  let currentNow = 1_000_000;
  let apiCalls = 0;

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(bilibiliPlugin, {
    seenFile,
    now: () => currentNow,
    requestJson: async (url) => {
      apiCalls += 1;
      const bvid = /bvid=(BV[a-zA-Z0-9]{10})/.exec(url)?.[1]
        || (/aid=998877\b/.test(url) ? "BV1DEMO00003" : "BV1DEMO00001");
      return mockBiliResponse(bvid);
    },
    requestBuffer: async () => png,
  });

  assert.deepEqual(harness.getCommands(), []);
  assert.equal(harness.hasMiddleware(), true);

  const standalone = await harness.message("https://www.bilibili.com/video/BV1DEMO00001");
  assert.equal(standalone.consumed, true);
  assert.equal(standalone.messages.length, 1);
  assertCardWithDetailButton(standalone.messages[0], "https://www.bilibili.com/video/BV1DEMO00001");
  assert.equal(apiCalls, 1);

  currentNow += 30_000;
  const dup = await harness.message("https://www.bilibili.com/video/BV1DEMO00001");
  assert.equal(dup.consumed, true);
  assert.equal(dup.messages.length, 0);
  assert.equal(apiCalls, 1);

  currentNow += 91_000;
  const shareCard = await harness.message(
    "[卡片消息] 图文H5\n摘要: [分享]视频\ntag: 哔哩哔哩\njump_url: https://www.bilibili.com/video/BV1DEMO00001?share_source=QQ",
    { nativeShare: true }
  );
  assert.equal(shareCard.consumed, true);
  assert.equal(shareCard.messages.length, 1);
  assertCardWithDetailButton(shareCard.messages[0], "https://www.bilibili.com/video/BV1DEMO00001");
  assert.equal(apiCalls, 2);

  const mixed = await harness.message("分享一下 https://www.bilibili.com/video/BV1DEMO00002 很好看");
  assert.equal(mixed.passthrough, true);
  assert.equal(mixed.backgroundCount, 1);
  assert.equal(mixed.messages.length, 1);
  assertCardWithDetailButton(mixed.messages[0], "https://www.bilibili.com/video/BV1DEMO00002");
  assert.equal(apiCalls, 3);

  const mentioned = await harness.message("https://www.bilibili.com/video/BV1aaBBccDD1", {
    scene: "group",
    mentionsSelf: true,
  });
  assert.equal(mentioned.passthrough, true);
  assert.equal(mentioned.backgroundCount, 1);
  assert.equal(mentioned.messages.length, 1);
  assertCardWithDetailButton(mentioned.messages[0], "https://www.bilibili.com/video/BV1aaBBccDD1");
  assert.equal(apiCalls, 4);

  const avLink = await harness.message("https://m.bilibili.com/video/av998877");
  assert.equal(avLink.consumed, true);
  assert.equal(avLink.messages.length, 1);
  assertCardWithDetailButton(avLink.messages[0], "https://www.bilibili.com/video/BV1DEMO00003");
  assert.equal(apiCalls, 5);

  const slash = await harness.message("/compact https://www.bilibili.com/video/BV1xxYYzzAA1");
  assert.equal(slash.passthrough, true);
  assert.equal(slash.backgroundCount, 0);
  assert.equal(slash.messages.length, 0);

  const reply = await harness.message("https://www.bilibili.com/video/BV1xxYYzzAA2", {
    replyTo: { messageId: "m-1", text: "prev" },
  });
  assert.equal(reply.passthrough, true);
  assert.equal(reply.backgroundCount, 0);
  assert.equal(reply.messages.length, 0);
  assert.equal(apiCalls, 5);

  const cache = loadSeenCache(seenFile);
  assert.ok(cache.BV1DEMO00001);
  assert.ok(cache.BV1DEMO00002);
  assert.ok(cache.BV1DEMO00003);
});
