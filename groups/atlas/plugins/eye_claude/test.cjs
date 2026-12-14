"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createTestContext } = require("@lxbot/plugin-sdk");

const eyePlugin = require("./main.cjs");
const { findLatestImage, isImageFilename } = eyePlugin;

function createMockScript(dir) {
  const mockScript = path.join(dir, "mock_claude_star.py");
  fs.writeFileSync(
    mockScript,
    [
      "import argparse, os",
      "p = argparse.ArgumentParser()",
      "p.add_argument('--input', required=True)",
      "p.add_argument('--output', required=True)",
      "p.add_argument('--bg', default='transparent')",
      "a = p.parse_args()",
      "assert a.bg == 'transparent'",
      "with open(a.input, 'rb') as src:",
      "    data = src.read()",
      "os.makedirs(os.path.dirname(a.output), exist_ok=True)",
      "with open(a.output, 'wb') as dst:",
      "    dst.write(b'MOCK_OUT:' + data)",
    ].join("\n")
  );
  return mockScript;
}

test("isImageFilename validates supported image extensions", () => {
  assert.equal(isImageFilename("photo.png"), true);
  assert.equal(isImageFilename("photo.JPG"), true);
  assert.equal(isImageFilename("anim.gif"), true);
  assert.equal(isImageFilename("doc.txt"), false);
  assert.equal(isImageFilename("noext"), false);
});

test("findLatestImage returns most recently modified valid image and ignores non-images", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eye-test-inbox-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const oldImg = path.join(tmpDir, "old.png");
  const newImg = path.join(tmpDir, "new.jpg");
  const txtFile = path.join(tmpDir, "note.txt");
  const emptyImg = path.join(tmpDir, "empty.png");

  fs.writeFileSync(oldImg, Buffer.from("old-image-bytes"));
  fs.writeFileSync(newImg, Buffer.from("new-image-bytes"));
  fs.writeFileSync(txtFile, "not an image");
  fs.writeFileSync(emptyImg, Buffer.alloc(0));

  const nowSec = Date.now() / 1000;
  fs.utimesSync(oldImg, nowSec - 100, nowSec - 100);
  fs.utimesSync(newImg, nowSec - 10, nowSec - 10);
  fs.utimesSync(txtFile, nowSec, nowSec);

  assert.equal(findLatestImage(tmpDir), newImg);
});

test("command returns friendly text when inbox and session images are empty", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "eye-test-empty-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const inboxDir = path.join(tmpRoot, "inbox");
  const outDir = path.join(tmpRoot, "out");
  fs.mkdirSync(inboxDir, { recursive: true });

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(eyePlugin, { inboxDir, outDir });

  assert.deepEqual(harness.getCommands(), [
    { name: "eye", description: "Claude菊花万花筒", permission: "all" },
  ]);
  assert.equal(harness.hasMiddleware(), false);

  const res = await harness.command("/eye");
  assert.equal(res.matched, true);
  assert.equal(res.messages[0].text, "没找到最近的群聊图片，先发一张图再试吧！");
});

test("command prioritizes explicit target, then direct session image, then quoted image, then inbox", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "eye-test-prio-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const inboxDir = path.join(tmpRoot, "inbox");
  const outDir = path.join(tmpRoot, "out");
  fs.mkdirSync(inboxDir, { recursive: true });
  const scriptPath = createMockScript(tmpRoot);

  const inboxImg = path.join(inboxDir, "inbox.png");
  const quotedImg = path.join(tmpRoot, "quoted.png");
  const directImg = path.join(tmpRoot, "direct.png");
  const argImg = path.join(tmpRoot, "arg.png");
  fs.writeFileSync(inboxImg, "INBOX");
  fs.writeFileSync(quotedImg, "QUOTED");
  fs.writeFileSync(directImg, "DIRECT");
  fs.writeFileSync(argImg, "ARG");

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(eyePlugin, { inboxDir, outDir, scriptPath });

  const r1 = await harness.command("/eye", {
    images: [
      { path: quotedImg, quoted: true },
      { path: directImg },
    ],
  });
  assert.equal(r1.messages[0].elements[0].type, "image");
  assert.equal(fs.readFileSync(r1.messages[0].elements[0].attrs.path, "utf8"), "MOCK_OUT:DIRECT");

  const r2 = await harness.command("/eye", {
    images: [{ path: quotedImg, quoted: true }],
  });
  assert.equal(fs.readFileSync(r2.messages[0].elements[0].attrs.path, "utf8"), "MOCK_OUT:QUOTED");

  const r3 = await harness.command("/eye");
  assert.equal(fs.readFileSync(r3.messages[0].elements[0].attrs.path, "utf8"), "MOCK_OUT:INBOX");

  const r4 = await harness.command(`/eye ${argImg}`, {
    images: [{ path: directImg }],
  });
  assert.equal(fs.readFileSync(r4.messages[0].elements[0].attrs.path, "utf8"), "MOCK_OUT:ARG");

  const r5 = await harness.command("/eye /workspace/no-such-file.png");
  assert.match(r5.messages[0].text, /找不到指定的图片文件/);
});
