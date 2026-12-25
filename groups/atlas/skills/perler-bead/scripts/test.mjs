import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  rgbToLab,
  ciede2000,
  contrastTextColor,
  readRawPalette,
  loadMardPalette,
  findNearestBead,
} from './color.mjs';
import { generatePattern } from './generate_pattern.mjs';

if (!process.env.XDG_CACHE_HOME) process.env.XDG_CACHE_HOME = '/tmp';
const require = createRequire(import.meta.url);
let sharp;
try {
  sharp = require('sharp');
} catch {
  sharp = require('/opt/lxbot/npm/lib/node_modules/sharp');
}

test('Mard palette integrity and presets', () => {
  const raw = readRawPalette();
  assert.equal(raw.colors.length, 291);
  assert.equal(raw.presets['24'].length, 24);
  assert.equal(raw.presets['48'].length, 48);
  assert.equal(raw.presets['72'].length, 72);
  assert.equal(raw.presets['96'].length, 96);
  assert.equal(raw.presets['120'].length, 120);
  assert.equal(raw.presets['144'].length, 144);
  assert.equal(raw.presets['221'].length, 221);
  assert.equal(raw.presets['291'].length, 291);

  // Default 221 excludes transparent H1 -> 220 solid matchable colors
  const p221 = loadMardPalette({ preset: '221' });
  assert.equal(p221.colors.length, 220);
  assert.equal(p221.colors.some((c) => c.code === 'H1'), false);
  assert.equal(p221.colors.some((c) => c.code === 'H2'), true);
  assert.equal(p221.colors.some((c) => c.code === 'H7'), true);

  // Explicit includeTransparent restores H1 & T1
  const pAllWithTrans = loadMardPalette({ preset: 'all', includeTransparent: true });
  assert.equal(pAllWithTrans.colors.length, 291);
  assert.equal(pAllWithTrans.colors.some((c) => c.code === 'H1'), true);
  assert.equal(pAllWithTrans.colors.some((c) => c.code === 'T1'), true);

  // Pure white maps to H2, pure black maps to H7
  const whiteMatch = findNearestBead(rgbToLab(255, 255, 255), p221.colors);
  assert.equal(whiteMatch.bead.code, 'H2');
  const blackMatch = findNearestBead(rgbToLab(0, 0, 0), p221.colors);
  assert.equal(blackMatch.bead.code, 'H7');
});

test('CIEDE2000 matches Sharma et al. (2005) Table 1 benchmark pairs', () => {
  const pairs = [
    [[50.0, 2.6772, -79.7751], [50.0, 0.0, -82.7485], 2.0425],
    [[50.0, 3.1571, -77.2803], [50.0, 0.0, -82.7485], 2.8615],
    [[50.0, -1.3802, -84.2814], [50.0, 0.0, -82.7485], 1.0000],
    [[50.0, 2.49, -0.001], [50.0, -2.49, 0.0009], 7.1792],
    [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644],
    [[63.0109, -31.0961, -5.8663], [62.8187, -29.7946, -4.0864], 1.2630],
    [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
  ];
  for (const [lab1, lab2, expected] of pairs) {
    const actual = ciede2000(lab1, lab2);
    assert.ok(
      Math.abs(actual - expected) < 0.0005,
      `Expected ${expected}, got ${actual}`,
    );
  }
  assert.equal(ciede2000([50, 10, -20], [50, 10, -20]), 0);
  assert.equal(contrastTextColor(255, 255, 255), '#111827');
  assert.equal(contrastTextColor(0, 0, 0), '#FFFFFF');
});

test('End-to-end pattern generation with transparent PNG and max-colors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perler-test-'));
  try {
    // Create a 160x160 RGBA sprite: transparent border + 4 color quadrants + black outline
    const W = 160;
    const H = 160;
    const buf = Buffer.alloc(W * H * 4, 0);
    const setPx = (x, y, r, g, b, a = 255) => {
      const i = (y * W + x) * 4;
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = a;
    };
    for (let y = 20; y < 140; y++) {
      for (let x = 20; x < 140; x++) {
        if (x < 30 || x >= 130 || y < 30 || y >= 130) {
          setPx(x, y, 0, 0, 0);
        } else if (x < 80 && y < 80) {
          setPx(x, y, 255, 255, 255); // H2 white
        } else if (x >= 80 && y < 80) {
          setPx(x, y, 250, 210, 50); // yellow
        } else if (x < 80 && y >= 80) {
          setPx(x, y, 120, 195, 255); // sky blue
        } else {
          setPx(x, y, 230, 30, 50); // red
        }
      }
    }
    const inputPath = path.join(tmpDir, 'sprite.png');
    await sharp(buf, { raw: { width: W, height: H, channels: 4 } }).png().toFile(inputPath);

    const outPng = path.join(tmpDir, 'pattern.png');
    const outPreview = path.join(tmpDir, 'preview.png');
    const outJson = path.join(tmpDir, 'pattern.json');

    const summary = await generatePattern({
      input: inputPath,
      output: outPng,
      previewOut: outPreview,
      jsonOut: outJson,
      width: 12,
      preset: '221',
      maxColors: 6,
      title: '测试拼豆图纸',
    });

    assert.equal(summary.grid.width, 12);
    assert.equal(summary.grid.height, 12);
    assert.equal(summary.totalBeads, 144);
    assert.ok(summary.colorCount <= 6);
    assert.ok(summary.colors.some((c) => c.code === 'H2'));
    assert.ok(summary.colors.some((c) => c.code === 'H7'));

    const sumCounts = summary.colors.reduce((acc, c) => acc + c.count, 0);
    assert.equal(sumCounts, summary.totalBeads);

    const meta = await sharp(outPng).metadata();
    assert.equal(meta.format, 'png');
    assert.ok(meta.width >= 820);
    assert.ok(meta.height >= 600);

    assert.equal(fs.existsSync(outPreview), true);
    const fullJson = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(fullJson.rows.length, 12);
    assert.equal(fullJson.rows[0].length, 12);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Flood-fill removes opaque solid background cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perler-bg-'));
  try {
    const W = 120;
    const H = 120;
    const buf = Buffer.alloc(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const dx = x - 60;
        const dy = y - 60;
        if (dx * dx + dy * dy <= 35 * 35) {
          buf[i] = 40;
          buf[i + 1] = 110;
          buf[i + 2] = 210;
          buf[i + 3] = 255;
        } else {
          // Solid yellow background
          buf[i] = 235;
          buf[i + 1] = 225;
          buf[i + 2] = 120;
          buf[i + 3] = 255;
        }
      }
    }
    const inputPath = path.join(tmpDir, 'circle.png');
    await sharp(buf, { raw: { width: W, height: H, channels: 4 } }).png().toFile(inputPath);

    const outPng = path.join(tmpDir, 'circle_pattern.png');
    const summary = await generatePattern({
      input: inputPath,
      output: outPng,
      width: 14,
      removeBg: 'flood',
      bgTolerance: 15,
      maxColors: 4,
    });

    assert.equal(summary.bgRemoved, true);
    assert.equal(summary.grid.width, 14);
    assert.equal(summary.grid.height, 14);
    // Circle area is ~pi/4 (~78%) of bounding box -> fewer than 196 beads
    assert.ok(summary.totalBeads > 100 && summary.totalBeads < 175);
    assert.equal(summary.colorCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
