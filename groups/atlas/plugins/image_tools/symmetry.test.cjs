"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { createTestContext } = require("@lxbot/plugin-sdk");

let sharp;
try {
  sharp = require("sharp");
} catch {
  sharp = require("/opt/lxbot/npm/lib/node_modules/sharp");
}

const plugin = require("./main.cjs");
const {
  USAGE_TEXT,
  MAX_GIF_FRAMES,
  parseDirectionToken,
  resolveCommandDirection,
  matchRegexDirection,
  findTargetImage,
  detectApngInfo,
  sampleAnimatedFrames,
  processImage,
} = require("./symmetry.cjs");

function createUniquePatternBuffer(w, h) {
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      buf[i] = (x * 29 + 11) & 255;
      buf[i + 1] = (y * 31 + 17) & 255;
      buf[i + 2] = (x * 7 + y * 13 + 5) & 255;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

async function writePatternPng(filePath, w, h) {
  const buf = createUniquePatternBuffer(w, h);
  await sharp(buf, { raw: { width: w, height: h, channels: 4 } })
    .png()
    .toFile(filePath);
  return buf;
}

async function writeSolidPng(filePath, w, h, rgba) {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) {
    buf[i] = rgba[0];
    buf[i + 1] = rgba[1];
    buf[i + 2] = rgba[2];
    buf[i + 3] = rgba[3];
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 4 } })
    .png()
    .toFile(filePath);
}

function getPixel(buf, w, x, y) {
  const i = (y * w + x) * 4;
  return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]];
}

async function readRawRgba(filePath) {
  return sharp(filePath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

test("parseDirectionToken, resolveCommandDirection and matchRegexDirection handle aliases", () => {
  assert.equal(parseDirectionToken(""), "all");
  assert.equal(parseDirectionToken("四向"), "all");
  assert.equal(parseDirectionToken("全"), "all");
  assert.equal(parseDirectionToken("ALL"), "all");
  assert.equal(parseDirectionToken("4"), "all");

  assert.equal(parseDirectionToken("左"), "left");
  assert.equal(parseDirectionToken("左向"), "left");
  assert.equal(parseDirectionToken("left"), "left");
  assert.equal(parseDirectionToken("L"), "left");
  assert.equal(parseDirectionToken("左对称"), "left");

  assert.equal(parseDirectionToken("右"), "right");
  assert.equal(parseDirectionToken("右向"), "right");
  assert.equal(parseDirectionToken("right"), "right");
  assert.equal(parseDirectionToken("r"), "right");

  assert.equal(parseDirectionToken("上"), "top");
  assert.equal(parseDirectionToken("上向"), "top");
  assert.equal(parseDirectionToken("top"), "top");
  assert.equal(parseDirectionToken("up"), "top");
  assert.equal(parseDirectionToken("t"), "top");
  assert.equal(parseDirectionToken("u"), "top");

  assert.equal(parseDirectionToken("下"), "bottom");
  assert.equal(parseDirectionToken("下向"), "bottom");
  assert.equal(parseDirectionToken("bottom"), "bottom");
  assert.equal(parseDirectionToken("down"), "bottom");
  assert.equal(parseDirectionToken("b"), "bottom");
  assert.equal(parseDirectionToken("d"), "bottom");

  assert.equal(parseDirectionToken("斜向"), null);

  assert.deepEqual(resolveCommandDirection(""), { direction: "all" });
  assert.deepEqual(resolveCommandDirection("  LEFT "), { direction: "left" });
  assert.deepEqual(resolveCommandDirection("上向"), { direction: "top" });
  assert.deepEqual(resolveCommandDirection("help"), { direction: null, help: true });
  assert.deepEqual(resolveCommandDirection("--help"), { direction: null, help: true });
  assert.deepEqual(resolveCommandDirection("火星"), { direction: null, invalidArg: "火星" });

  assert.deepEqual(matchRegexDirection("对称"), { direction: "all" });
  assert.deepEqual(matchRegexDirection("左对称"), { direction: "left" });
  assert.deepEqual(matchRegexDirection("对称 右"), { direction: "right" });
  assert.deepEqual(matchRegexDirection("下对称"), { direction: "bottom" });
  assert.deepEqual(matchRegexDirection("对称up"), { direction: "top" });
  assert.deepEqual(matchRegexDirection("四向对称"), { direction: "all" });
  assert.equal(matchRegexDirection("/对称"), null);
  assert.equal(matchRegexDirection("今天天气不错"), null);
  assert.equal(matchRegexDirection("这张图对称吗"), null);
});

test("command registers metadata, handles missing images, help and invalid direction", async (t) => {
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(plugin);

  assert.deepEqual(harness.getCommands().filter(c => c.name === "对称"), [
    {
      name: "对称",
      aliases: ["sym", "symmetry", "镜像"],
      description: "图片镜像对称",
      permission: "all",
    },
  ]);
  assert.equal(harness.hasMiddleware(), true);

  const resNoAtt = await harness.command("/对称");
  assert.equal(resNoAtt.matched, true);
  assert.equal(resNoAtt.messages[0].text, USAGE_TEXT);

  const resMissingFile = await harness.command("/sym 左", {
    images: [{ path: "/nonexistent/fake.png", mimeType: "image/png" }],
  });
  assert.equal(resMissingFile.messages[0].text, USAGE_TEXT);

  const resHelp = await harness.command("/symmetry --help");
  assert.equal(resHelp.messages[0].text, USAGE_TEXT);

  const resInvalid = await harness.command("/镜像 斜向");
  assert.match(resInvalid.messages[0].text, /不支持的方向/);
});

test("static image left/right/top/bottom and all (4 separate images) match pixel-exact expectations", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-static-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const inputPath = path.join(tmpDir, "pattern-8x6.png");
  const w = 8;
  const h = 6;
  const srcBuf = await writePatternPng(inputPath, w, h);

  const leftRes = await processImage(inputPath, "left", { outDir });
  assert.equal(leftRes.images.length, 1);
  const leftRaw = await readRawRgba(leftRes.images[0].path);
  assert.equal(leftRaw.info.width, 8);
  assert.equal(leftRaw.info.height, 6);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w / 2; x++) {
      const expected = getPixel(srcBuf, w, x, y);
      assert.deepEqual(getPixel(leftRaw.data, 8, x, y), expected);
      assert.deepEqual(getPixel(leftRaw.data, 8, 8 - 1 - x, y), expected);
    }
  }

  const rightRes = await processImage(inputPath, "right", { outDir });
  assert.equal(rightRes.images.length, 1);
  const rightRaw = await readRawRgba(rightRes.images[0].path);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w / 2; x++) {
      const expected = getPixel(srcBuf, w, w / 2 + x, y);
      assert.deepEqual(getPixel(rightRaw.data, 8, w / 2 + x, y), expected);
      assert.deepEqual(getPixel(rightRaw.data, 8, w / 2 - 1 - x, y), expected);
    }
  }

  const topRes = await processImage(inputPath, "top", { outDir });
  assert.equal(topRes.images.length, 1);
  const topRaw = await readRawRgba(topRes.images[0].path);
  for (let y = 0; y < h / 2; y++) {
    for (let x = 0; x < w; x++) {
      const expected = getPixel(srcBuf, w, x, y);
      assert.deepEqual(getPixel(topRaw.data, 8, x, y), expected);
      assert.deepEqual(getPixel(topRaw.data, 8, x, 6 - 1 - y), expected);
    }
  }

  const bottomRes = await processImage(inputPath, "bottom", { outDir });
  assert.equal(bottomRes.images.length, 1);
  const bottomRaw = await readRawRgba(bottomRes.images[0].path);
  for (let y = 0; y < h / 2; y++) {
    for (let x = 0; x < w; x++) {
      const expected = getPixel(srcBuf, w, x, h / 2 + y);
      assert.deepEqual(getPixel(bottomRaw.data, 8, x, h / 2 + y), expected);
      assert.deepEqual(getPixel(bottomRaw.data, 8, x, h / 2 - 1 - y), expected);
    }
  }

  const allRes = await processImage(inputPath, "all", { outDir });
  assert.equal(allRes.animated, false);
  assert.equal(allRes.images.length, 4);
  assert.deepEqual(
    allRes.images.map((item) => [item.direction, item.label]),
    [
      ["left", "左对称"],
      ["right", "右对称"],
      ["top", "上对称"],
      ["bottom", "下对称"],
    ]
  );
  const allLeftRaw = await readRawRgba(allRes.images[0].path);
  const allRightRaw = await readRawRgba(allRes.images[1].path);
  const allTopRaw = await readRawRgba(allRes.images[2].path);
  const allBottomRaw = await readRawRgba(allRes.images[3].path);
  assert.deepEqual(allLeftRaw.data, leftRaw.data);
  assert.deepEqual(allRightRaw.data, rightRaw.data);
  assert.deepEqual(allTopRaw.data, topRaw.data);
  assert.deepEqual(allBottomRaw.data, bottomRaw.data);
});

test("Cordis command and middleware return 4 image elements in one message for default all, and passthrough safely", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-cordis-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const imgPath = path.join(tmpDir, "input.png");
  await writePatternPng(imgPath, 16, 12);

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(plugin, { outDir });

  const cmdAll = await harness.command("/对称", {
    images: [{ path: imgPath, mimeType: "image/png" }],
  });
  assert.equal(cmdAll.matched, true);
  assert.equal(cmdAll.messages.length, 1);
  assert.equal(cmdAll.messages[0].elements.length, 4);
  assert.deepEqual(
    cmdAll.messages[0].elements.map((el) => [el.type, el.attrs.alt]),
    [
      ["image", "左对称"],
      ["image", "右对称"],
      ["image", "上对称"],
      ["image", "下对称"],
    ]
  );
  for (const el of cmdAll.messages[0].elements) {
    assert.equal(fs.existsSync(el.attrs.path), true);
  }

  const cmdLeft = await harness.command("/对称 左", {
    images: [{ path: imgPath, mimeType: "image/png" }],
  });
  assert.equal(cmdLeft.messages.length, 1);
  assert.equal(cmdLeft.messages[0].elements.length, 1);
  assert.equal(cmdLeft.messages[0].elements[0].type, "image");
  assert.equal(cmdLeft.messages[0].elements[0].attrs.alt, "左对称");

  const mwAll = await harness.message("对称", {
    images: [{ path: imgPath, mimeType: "image/png" }],
  });
  assert.equal(mwAll.consumed, true);
  assert.equal(mwAll.messages.length, 1);
  assert.equal(mwAll.messages[0].elements.length, 4);

  const mwRight = await harness.message("右对称", {
    images: [{ path: imgPath, mimeType: "image/png", quoted: true }],
  });
  assert.equal(mwRight.consumed, true);
  assert.equal(mwRight.messages.length, 1);
  assert.equal(mwRight.messages[0].elements.length, 1);
  assert.equal(mwRight.messages[0].elements[0].attrs.alt, "右对称");

  const mwNoImg = await harness.message("对称");
  assert.equal(mwNoImg.passthrough, true);
  assert.equal(mwNoImg.messages.length, 0);

  const mwOther = await harness.message("这张图不错", {
    images: [{ path: imgPath, mimeType: "image/png" }],
  });
  assert.equal(mwOther.passthrough, true);
  assert.equal(mwOther.messages.length, 0);

  const mwSlash = await harness.message("/对称", {
    images: [{ path: imgPath, mimeType: "image/png" }],
  });
  assert.equal(mwSlash.passthrough, true);
  assert.equal(mwSlash.messages.length, 0);
});

test("odd dimensions (9x7 and 1x5) are handled cleanly across single and 4-way modes", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-odd-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const oddPath = path.join(tmpDir, "odd-9x7.png");
  const srcBuf = await writePatternPng(oddPath, 9, 7);

  const allRes = await processImage(oddPath, "all", { outDir });
  assert.equal(allRes.images.length, 4);

  const leftMeta = await sharp(allRes.images[0].path).metadata();
  assert.equal(leftMeta.width, 8);
  assert.equal(leftMeta.height, 7);

  const rightRaw = await readRawRgba(allRes.images[1].path);
  assert.equal(rightRaw.info.width, 8);
  assert.equal(rightRaw.info.height, 7);
  assert.deepEqual(getPixel(rightRaw.data, 8, 7, 3), getPixel(srcBuf, 9, 8, 3));
  assert.deepEqual(getPixel(rightRaw.data, 8, 0, 3), getPixel(srcBuf, 9, 8, 3));

  const topMeta = await sharp(allRes.images[2].path).metadata();
  assert.equal(topMeta.width, 9);
  assert.equal(topMeta.height, 6);

  const bottomRaw = await readRawRgba(allRes.images[3].path);
  assert.equal(bottomRaw.info.width, 9);
  assert.equal(bottomRaw.info.height, 6);
  assert.deepEqual(getPixel(bottomRaw.data, 9, 4, 5), getPixel(srcBuf, 9, 4, 6));
  assert.deepEqual(getPixel(bottomRaw.data, 9, 4, 0), getPixel(srcBuf, 9, 4, 6));

  const thinPath = path.join(tmpDir, "thin-1x5.png");
  await writePatternPng(thinPath, 1, 5);
  const thinAll = await processImage(thinPath, "all", { outDir });
  assert.equal(thinAll.images.length, 4);
  const thinLeftMeta = await sharp(thinAll.images[0].path).metadata();
  assert.equal(thinLeftMeta.width, 2);
  assert.equal(thinLeftMeta.height, 5);
});

test("oversized static image is downscaled within single (2048px) and multi (1024px) limits", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-scale-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const bigPath = path.join(tmpDir, "big-2400x1200.png");
  await sharp({
    create: {
      width: 2400,
      height: 1200,
      channels: 4,
      background: { r: 80, g: 120, b: 200, alpha: 1 },
    },
  })
    .png({ compressionLevel: 1 })
    .toFile(bigPath);

  const singleRes = await processImage(bigPath, "left", { outDir });
  const singleMeta = await sharp(singleRes.images[0].path).metadata();
  assert.equal(singleMeta.width, 2048);
  assert.equal(singleMeta.height, 1024);

  const allRes = await processImage(bigPath, "all", { outDir });
  assert.equal(allRes.images.length, 4);
  for (const item of allRes.images) {
    const meta = await sharp(item.path).metadata();
    assert.equal(meta.width, 1024);
    assert.equal(meta.height, 512);
  }
});

test("findTargetImage prefers direct image over quoted image and falls back to quoted", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-att-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const quotedImg = path.join(tmpDir, "quoted-red.png");
  const directImg = path.join(tmpDir, "direct-blue.png");

  await writeSolidPng(quotedImg, 4, 4, [255, 0, 0, 255]);
  await writeSolidPng(directImg, 4, 4, [0, 0, 255, 255]);

  assert.equal(
    findTargetImage({
      images: [
        { path: quotedImg, mimeType: "image/png", quoted: true },
        { path: directImg, mimeType: "image/png" },
      ],
    }),
    directImg
  );

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(plugin, { outDir });

  const resDirect = await harness.command("/对称 左", {
    images: [
      { path: quotedImg, mimeType: "image/png", quoted: true },
      { path: directImg, mimeType: "image/png" },
    ],
  });
  const rawDirect = await readRawRgba(resDirect.messages[0].elements[0].attrs.path);
  assert.deepEqual(getPixel(rawDirect.data, 4, 0, 0), [0, 0, 255, 255]);

  const resQuoted = await harness.message("左对称", {
    images: [{ path: quotedImg, mimeType: "image/png", quoted: true }],
  });
  const rawQuoted = await readRawRgba(resQuoted.messages[0].elements[0].attrs.path);
  assert.deepEqual(getPixel(rawQuoted.data, 4, 0, 0), [255, 0, 0, 255]);
});

test("sampleAnimatedFrames preserves <= limit and uniformly downsamples > limit with exact duration", () => {
  const keep = sampleAnimatedFrames(3, [90, 110, 130], MAX_GIF_FRAMES);
  assert.equal(keep.sampled, false);
  assert.deepEqual(keep.indices, [0, 1, 2]);
  assert.deepEqual(keep.delays, [90, 110, 130]);

  const sampled97 = sampleAnimatedFrames(97, new Array(97).fill(20), 80);
  assert.equal(sampled97.sampled, true);
  assert.equal(sampled97.indices.length, 80);
  assert.equal(
    sampled97.delays.reduce((a, b) => a + b, 0),
    97 * 20
  );

  const varDelays = new Array(10).fill(20);
  varDelays[1] = 1000;
  const sampledVar = sampleAnimatedFrames(10, varDelays, 5);
  assert.equal(sampledVar.indices[0], 1);
  assert.equal(sampledVar.delays[0], 1020);

  const webpDelays = new Array(100).fill(33);
  const sampledWebp = sampleAnimatedFrames(100, webpDelays, 80);
  assert.equal(
    sampledWebp.delays.reduce((a, b) => a + b, 0),
    3300
  );
  assert.ok(sampledWebp.delays.every((d) => d >= 10 && d % 10 === 0));
});

test("animated GIF produces single or 4 separate animated GIFs and downsamples >80 frames cleanly", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-gif-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");

  const w = 12;
  const h = 8;
  const pages = 3;
  const animBuf = Buffer.alloc(w * h * pages * 4);
  const frameColors = [
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
  ];
  for (let p = 0; p < pages; p++) {
    const c = frameColors[p];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = ((p * h + y) * w + x) * 4;
        if (x < w / 2) {
          animBuf[i] = c[0];
          animBuf[i + 1] = c[1];
          animBuf[i + 2] = c[2];
          animBuf[i + 3] = 255;
        } else {
          animBuf[i] = p * 50;
          animBuf[i + 1] = 40 + p * 40;
          animBuf[i + 2] = 60 + p * 60;
          animBuf[i + 3] = 255;
        }
      }
    }
  }
  const gifPath = path.join(tmpDir, "anim-3f.gif");
  await sharp(animBuf, {
    raw: { width: w, height: h * pages, channels: 4, pageHeight: h },
  })
    .gif({ delay: [90, 110, 130], loop: 0 })
    .toFile(gifPath);

  const gifLeftRes = await processImage(gifPath, "left", { outDir });
  assert.equal(gifLeftRes.animated, true);
  assert.equal(gifLeftRes.images.length, 1);
  assert.ok(gifLeftRes.images[0].path.endsWith(".gif"));
  const outGifMeta = await sharp(gifLeftRes.images[0].path).metadata();
  assert.equal(outGifMeta.format, "gif");
  assert.equal(outGifMeta.pages, 3);
  assert.deepEqual(outGifMeta.delay, [90, 110, 130]);

  const { data: outFramesData } = await sharp(gifLeftRes.images[0].path, { animated: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const rightPxFrame0 = getPixel(outFramesData, 12, 11, 0);
  assert.ok(rightPxFrame0[0] > 200 && rightPxFrame0[1] < 30 && rightPxFrame0[2] < 30);

  const gifAllRes = await processImage(gifPath, "all", { outDir });
  assert.equal(gifAllRes.animated, true);
  assert.equal(gifAllRes.images.length, 4);
  for (const item of gifAllRes.images) {
    assert.ok(item.path.endsWith(".gif"));
    const meta = await sharp(item.path).metadata();
    assert.equal(meta.format, "gif");
    assert.equal(meta.pages, 3);
    assert.equal(meta.width, 12);
    assert.equal(meta.height, 8);
    assert.deepEqual(meta.delay, [90, 110, 130]);
  }

  const manyPages = 97;
  const mw = 16;
  const mh = 16;
  const manyBuf = Buffer.alloc(mw * mh * manyPages * 4);
  for (let p = 0; p < manyPages; p++) {
    const markerXL = p % (mw / 2);
    const markerXR = mw / 2 + (p % (mw / 2));
    const markerYT = Math.floor(p / (mw / 2)) % (mh / 2);
    const markerYB = mh / 2 + (Math.floor(p / (mw / 2)) % (mh / 2));
    const bg = [(p * 17 + 20) & 255, (p * 29 + 40) & 255, (p * 43 + 80) & 255];
    for (let y = 0; y < mh; y++) {
      for (let x = 0; x < mw; x++) {
        const i = ((p * mh + y) * mw + x) * 4;
        const isMarker = (x === markerXL || x === markerXR) && (y === markerYT || y === markerYB);
        manyBuf[i] = isMarker ? 255 : bg[0];
        manyBuf[i + 1] = isMarker ? 0 : bg[1];
        manyBuf[i + 2] = isMarker ? 0 : bg[2];
        manyBuf[i + 3] = 255;
      }
    }
  }
  const bigGifPath = path.join(tmpDir, "anim-97f.gif");
  await sharp(manyBuf, {
    raw: { width: mw, height: mh * manyPages, channels: 4, pageHeight: mh },
  })
    .gif({ delay: new Array(manyPages).fill(20), loop: 0 })
    .toFile(bigGifPath);

  const sampledAll = await processImage(bigGifPath, "all", { outDir });
  assert.equal(sampledAll.animated, true);
  assert.equal(sampledAll.sampled, true);
  assert.equal(sampledAll.images.length, 4);
  for (const item of sampledAll.images) {
    const meta = await sharp(item.path).metadata();
    assert.equal(meta.format, "gif");
    assert.equal(meta.pages, MAX_GIF_FRAMES);
    assert.equal(
      meta.delay.reduce((a, b) => a + b, 0),
      manyPages * 20
    );
  }

  const firstSize = fs.statSync(sampledAll.images[0].path).size;
  const tightRes = await processImage(bigGifPath, "left", {
    outDir,
    maxGifOutputBytes: firstSize - 100,
  });
  assert.equal(tightRes.animated, true);
  const tightMeta = await sharp(tightRes.images[0].path).metadata();
  assert.equal(tightMeta.format, "gif");
  assert.ok(tightMeta.pages > 1 && tightMeta.pages <= 48);
  assert.equal(
    tightMeta.delay.reduce((a, b) => a + b, 0),
    manyPages * 20
  );
});

test("animated WebP input produces animated GIF with preserved playback duration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-webp-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const w = 16;
  const h = 12;
  const pages = 6;
  const buf = Buffer.alloc(w * h * pages * 4);
  for (let p = 0; p < pages; p++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = ((p * h + y) * w + x) * 4;
        buf[i] = x < w / 2 ? (p * 40 + 20) & 255 : 0;
        buf[i + 1] = x < w / 2 ? 120 : 0;
        buf[i + 2] = x < w / 2 ? 220 : 0;
        buf[i + 3] = 255;
      }
    }
  }
  const webpPath = path.join(tmpDir, "anim.webp");
  await sharp(buf, { raw: { width: w, height: h * pages, channels: 4, pageHeight: h } })
    .webp({ delay: [50, 50, 50, 50, 50, 50], loop: 0 })
    .toFile(webpPath);

  const res = await processImage(webpPath, "left", { outDir });
  assert.equal(res.animated, true);
  const outMeta = await sharp(res.images[0].path).metadata();
  assert.equal(outMeta.format, "gif");
  assert.equal(outMeta.pages, pages);
  assert.equal(
    outMeta.delay.reduce((a, b) => a + b, 0),
    pages * 50
  );
});

test("detectApngInfo distinguishes static PNG from APNG acTL header", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-apng-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const staticPath = path.join(tmpDir, "static.png");
  await writePatternPng(staticPath, 8, 8);
  assert.equal(detectApngInfo(staticPath), null);

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrChunk = Buffer.concat([
    Buffer.from([0, 0, 0, 13]),
    Buffer.from("IHDR", "ascii"),
    Buffer.alloc(13),
    Buffer.alloc(4),
  ]);
  const actlPayload = Buffer.alloc(8);
  actlPayload.writeUInt32BE(12, 0);
  actlPayload.writeUInt32BE(0, 4);
  const actlChunk = Buffer.concat([
    Buffer.from([0, 0, 0, 8]),
    Buffer.from("acTL", "ascii"),
    actlPayload,
    Buffer.alloc(4),
  ]);
  const idatChunk = Buffer.concat([
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("IDAT", "ascii"),
    Buffer.alloc(4),
  ]);
  const fakeApngPath = path.join(tmpDir, "fake.apng");
  fs.writeFileSync(fakeApngPath, Buffer.concat([sig, ihdrChunk, actlChunk, idatChunk]));

  assert.deepEqual(detectApngInfo(fakeApngPath), { isApng: true, pages: 12, loop: 0 });
});

test("ffmpeg fallback decodes >80-frame animated GIF cleanly when ffmpeg is installed", async (t) => {
  const check = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  const probeCheck = spawnSync("ffprobe", ["-version"], { encoding: "utf8" });
  if (check.status !== 0 || probeCheck.status !== 0) {
    t.skip("ffmpeg/ffprobe not installed in this test environment");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-ffmpeg-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const manyPages = 90;
  const w = 16;
  const h = 16;
  const buf = Buffer.alloc(w * h * manyPages * 4);
  for (let p = 0; p < manyPages; p++) {
    const mx = p % (w / 2);
    const my = Math.floor(p / (w / 2)) % h;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = ((p * h + y) * w + x) * 4;
        const isMark = x === mx && y === my;
        buf[i] = isMark ? 255 : p % 2 ? 30 : 200;
        buf[i + 1] = isMark ? 0 : 100;
        buf[i + 2] = isMark ? 0 : 150;
        buf[i + 3] = 255;
      }
    }
  }
  const gifPath = path.join(tmpDir, "anim-90f.gif");
  await sharp(buf, { raw: { width: w, height: h * manyPages, channels: 4, pageHeight: h } })
    .gif({ delay: new Array(manyPages).fill(20), loop: 0 })
    .toFile(gifPath);

  const res = await processImage(gifPath, "left", { outDir, forceFfmpeg: true });
  assert.equal(res.animated, true);
  assert.equal(res.decoder, "ffmpeg");
  const meta = await sharp(res.images[0].path).metadata();
  assert.equal(meta.format, "gif");
  assert.equal(meta.pages, MAX_GIF_FRAMES);
  assert.equal(
    meta.delay.reduce((a, b) => a + b, 0),
    manyPages * 20
  );
});

test("EXIF orientation is auto-rotated before applying symmetry", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-exif-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const outDir = path.join(tmpDir, "out");
  const buf = createUniquePatternBuffer(12, 6);
  const exifPath = path.join(tmpDir, "oriented.jpg");
  await sharp(buf, { raw: { width: 12, height: 6, channels: 4 } })
    .jpeg({ quality: 95 })
    .withMetadata({ orientation: 6 })
    .toFile(exifPath);

  const res = await processImage(exifPath, "left", { outDir });
  const outMeta = await sharp(res.images[0].path).metadata();
  assert.equal(outMeta.width, 6);
  assert.equal(outMeta.height, 12);
});
