#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  rgbToLab,
  ciede2000,
  parseHexColor,
  loadMardPalette,
  findNearestBead,
} from './color.mjs';

// Silence Fontconfig cache warning inside read-only containers before loading sharp/librsvg
if (!process.env.XDG_CACHE_HOME) {
  process.env.XDG_CACHE_HOME = '/tmp';
}

const require = createRequire(import.meta.url);
let sharp;
try {
  sharp = require('sharp');
} catch {
  sharp = require('/opt/lxbot/npm/lib/node_modules/sharp');
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Estimate dominant border background RGB from edge pixels.
 */
function estimateBorderColor(rgba, width, height) {
  const buckets = new Map();
  const samplePixel = (x, y) => {
    const idx = (y * width + x) * 4;
    if (rgba[idx + 3] < 128) return;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let entry = buckets.get(key);
    if (!entry) {
      entry = { count: 0, sr: 0, sg: 0, sb: 0 };
      buckets.set(key, entry);
    }
    entry.count++;
    entry.sr += r;
    entry.sg += g;
    entry.sb += b;
  };

  for (let x = 0; x < width; x++) {
    samplePixel(x, 0);
    samplePixel(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    samplePixel(0, y);
    samplePixel(width - 1, y);
  }

  let best = null;
  for (const entry of buckets.values()) {
    if (!best || entry.count > best.count) best = entry;
  }
  if (!best) return [255, 255, 255];
  return [
    Math.round(best.sr / best.count),
    Math.round(best.sg / best.count),
    Math.round(best.sb / best.count),
  ];
}

/**
 * Check if border pixels appear mostly uniform (good candidate for auto flood-fill).
 */
function hasUniformBorder(rgba, width, height, refRgb, tolerance) {
  const refLab = rgbToLab(refRgb[0], refRgb[1], refRgb[2]);
  let total = 0;
  let matching = 0;
  const check = (x, y) => {
    const idx = (y * width + x) * 4;
    if (rgba[idx + 3] < 128) return;
    total++;
    const d = ciede2000(refLab, rgbToLab(rgba[idx], rgba[idx + 1], rgba[idx + 2]));
    if (d <= tolerance) matching++;
  };
  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  for (let x = 0; x < width; x += stepX) {
    check(x, 0);
    check(x, height - 1);
  }
  for (let y = 0; y < height; y += stepY) {
    check(0, y);
    check(width - 1, y);
  }
  return total > 0 && matching / total >= 0.55;
}

/**
 * Edge-connected flood-fill background removal using CIEDE2000 tolerance.
 */
function floodFillRemoveBg(rgba, width, height, bgRgb, tolerance) {
  const out = Buffer.from(rgba);
  const bgLab = rgbToLab(bgRgb[0], bgRgb[1], bgRgb[2]);
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;

  const labCache = new Map();
  const isBgPixel = (idx4) => {
    const a = out[idx4 + 3];
    if (a < 32) return true;
    const r = out[idx4];
    const g = out[idx4 + 1];
    const b = out[idx4 + 2];
    const key = ((r >> 1) << 14) | ((g >> 1) << 7) | (b >> 1);
    let dist = labCache.get(key);
    if (dist === undefined) {
      dist = ciede2000(bgLab, rgbToLab(r, g, b));
      labCache.set(key, dist);
    }
    return dist <= tolerance;
  };

  const tryEnqueue = (x, y) => {
    const pos = y * width + x;
    if (visited[pos]) return;
    if (isBgPixel(pos * 4)) {
      visited[pos] = 1;
      queue[tail++] = pos;
    }
  };

  for (let x = 0; x < width; x++) {
    tryEnqueue(x, 0);
    tryEnqueue(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    tryEnqueue(0, y);
    tryEnqueue(width - 1, y);
  }

  while (head < tail) {
    const pos = queue[head++];
    out[pos * 4 + 3] = 0;
    const x = pos % width;
    const y = (pos - x) / width;
    if (x > 0) tryEnqueue(x - 1, y);
    if (x + 1 < width) tryEnqueue(x + 1, y);
    if (y > 0) tryEnqueue(x, y - 1);
    if (y + 1 < height) tryEnqueue(x, y + 1);
  }

  return out;
}

/**
 * Erode alpha mask by `radius` pixels (4-neighborhood iterations) to trim fringe halos.
 */
function erodeAlpha(rgba, width, height, radius) {
  let cur = Buffer.from(rgba);
  for (let iter = 0; iter < radius; iter++) {
    const next = Buffer.from(cur);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4;
        if (cur[p + 3] < 128) continue;
        const borderTransparent =
          x === 0 ||
          y === 0 ||
          x === width - 1 ||
          y === height - 1 ||
          cur[((y) * width + (x - 1)) * 4 + 3] < 128 ||
          cur[((y) * width + (x + 1)) * 4 + 3] < 128 ||
          cur[((y - 1) * width + x) * 4 + 3] < 128 ||
          cur[((y + 1) * width + x) * 4 + 3] < 128;
        if (borderTransparent) {
          next[p + 3] = 0;
        }
      }
    }
    cur = next;
  }
  return cur;
}

/**
 * Compute tight bounding box of pixels with alpha >= threshold.
 */
function computeAlphaBounds(rgba, width, height, alphaMin = 32) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] >= alphaMin) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * Sample an RGBA region into a W x H grid of { r, g, b, lab } | null.
 */
function sampleGrid(rgba, srcW, srcH, bounds, gridW, gridH, opts) {
  const { sampleMode = 'smart', alphaThreshold = 0.45 } = opts;
  const cells = new Array(gridW * gridH).fill(null);

  for (let gy = 0; gy < gridH; gy++) {
    const y0 = bounds.y + Math.floor((gy * bounds.h) / gridH);
    const y1 = Math.max(y0 + 1, bounds.y + Math.floor(((gy + 1) * bounds.h) / gridH));
    for (let gx = 0; gx < gridW; gx++) {
      const x0 = bounds.x + Math.floor((gx * bounds.w) / gridW);
      const x1 = Math.max(x0 + 1, bounds.x + Math.floor(((gx + 1) * bounds.w) / gridW));

      if (sampleMode === 'nearest') {
        const cx = Math.min(srcW - 1, Math.floor((x0 + x1) / 2));
        const cy = Math.min(srcH - 1, Math.floor((y0 + y1) / 2));
        const idx = (cy * srcW + cx) * 4;
        if (rgba[idx + 3] / 255 >= alphaThreshold) {
          const r = rgba[idx];
          const g = rgba[idx + 1];
          const b = rgba[idx + 2];
          cells[gy * gridW + gx] = { r, g, b, lab: rgbToLab(r, g, b) };
        }
        continue;
      }

      let totalPx = 0;
      let alphaSum = 0;
      let fgWeight = 0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      const buckets = sampleMode === 'avg' ? null : new Map();

      for (let y = y0; y < y1 && y < srcH; y++) {
        for (let x = x0; x < x1 && x < srcW; x++) {
          totalPx++;
          const idx = (y * srcW + x) * 4;
          const a = rgba[idx + 3] / 255;
          alphaSum += a;
          if (a < 0.15) continue;
          const r = rgba[idx];
          const g = rgba[idx + 1];
          const b = rgba[idx + 2];
          fgWeight += a;
          sr += r * a;
          sg += g * a;
          sb += b * a;

          if (buckets) {
            // Coarse 5-bit/channel quantization for clean dominant color cluster detection
            const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
            let entry = buckets.get(key);
            if (!entry) {
              entry = { w: 0, r: 0, g: 0, b: 0 };
              buckets.set(key, entry);
            }
            entry.w += a;
            entry.r += r * a;
            entry.g += g * a;
            entry.b += b * a;
          }
        }
      }

      if (totalPx === 0 || alphaSum / totalPx < alphaThreshold || fgWeight <= 0) {
        continue;
      }

      let r = sr / fgWeight;
      let g = sg / fgWeight;
      let b = sb / fgWeight;

      if (buckets && buckets.size > 1) {
        // Merge nearby buckets into dominant cluster to prevent anime outline muddying
        const sorted = [...buckets.values()].sort((u, v) => v.w - u.w);
        const top = sorted[0];
        let clW = top.w;
        let clR = top.r;
        let clG = top.g;
        let clB = top.b;
        const tr = top.r / top.w;
        const tg = top.g / top.w;
        const tb = top.b / top.w;
        for (let i = 1; i < sorted.length; i++) {
          const item = sorted[i];
          const ir = item.r / item.w;
          const ig = item.g / item.w;
          const ib = item.b / item.w;
          if (Math.hypot(ir - tr, ig - tg, ib - tb) <= 38) {
            clW += item.w;
            clR += item.r;
            clG += item.g;
            clB += item.b;
          }
        }
        const ratio = clW / fgWeight;
        if (sampleMode === 'dominant' || ratio >= 0.52) {
          r = clR / clW;
          g = clG / clW;
          b = clB / clW;
        }
      }

      const rr = Math.round(r);
      const gg = Math.round(g);
      const bb = Math.round(b);
      cells[gy * gridW + gx] = { r: rr, g: gg, b: bb, lab: rgbToLab(rr, gg, bb) };
    }
  }

  return cells;
}

/**
 * Remove tiny disconnected foreground islands (<= maxIslandSize beads).
 */
function removeOrphanIslands(beadGrid, gridW, gridH, maxIslandSize) {
  if (maxIslandSize <= 0) return;
  const visited = new Uint8Array(gridW * gridH);
  const components = [];

  for (let i = 0; i < beadGrid.length; i++) {
    if (!beadGrid[i] || visited[i]) continue;
    const comp = [];
    const stack = [i];
    visited[i] = 1;
    while (stack.length > 0) {
      const pos = stack.pop();
      comp.push(pos);
      const x = pos % gridW;
      const y = (pos - x) / gridW;
      const neighbors = [];
      if (x > 0) neighbors.push(pos - 1);
      if (x + 1 < gridW) neighbors.push(pos + 1);
      if (y > 0) neighbors.push(pos - gridW);
      if (y + 1 < gridH) neighbors.push(pos + gridW);
      for (const n of neighbors) {
        if (beadGrid[n] && !visited[n]) {
          visited[n] = 1;
          stack.push(n);
        }
      }
    }
    components.push(comp);
  }

  if (components.length <= 1) return;
  const maxComp = Math.max(...components.map((c) => c.length));
  for (const comp of components) {
    if (comp.length <= maxIslandSize && comp.length < maxComp) {
      for (const pos of comp) beadGrid[pos] = null;
    }
  }
}

/**
 * Reduce active bead palette to <= maxColors using weighted perceptual CIEDE2000 merge.
 * Preserves small high-contrast feature colors (like eyes/highlights/buttons) while merging
 * perceptually similar shades and low-count transitional grays.
 */
function reducePalette(sampledCells, beadGrid, paletteColors, options) {
  const {
    maxColors = 16,
    minBeads = 0,
    mergeDelta = 0,
    protectDelta = 30,
  } = options;

  const byCode = new Map(paletteColors.map((c) => [c.code, c]));

  const countColors = () => {
    const counts = new Map();
    for (const b of beadGrid) {
      if (!b) continue;
      counts.set(b.code, (counts.get(b.code) || 0) + 1);
    }
    return counts;
  };

  // Precompute pairwise CIEDE2000 among initially used colors
  const distCache = new Map();
  const beadDist = (c1, c2) => {
    const k = c1.code < c2.code ? `${c1.code}|${c2.code}` : `${c2.code}|${c1.code}`;
    let d = distCache.get(k);
    if (d === undefined) {
      d = ciede2000(c1.lab, c2.lab);
      distCache.set(k, d);
    }
    return d;
  };

  const reassignAllToActive = (activeSet) => {
    const activeList = [...activeSet].map((code) => byCode.get(code));
    for (let i = 0; i < beadGrid.length; i++) {
      if (!beadGrid[i]) continue;
      const cell = sampledCells[i];
      if (!cell) continue;
      beadGrid[i] = findNearestBead(cell.lab, activeList).bead;
    }
  };

  // Phase 1: Optional threshold merge of very close shades
  if (mergeDelta > 0) {
    while (true) {
      const counts = countColors();
      const codes = [...counts.keys()];
      if (codes.length <= 1) break;
      let bestPair = null;
      let bestD = Infinity;
      for (let i = 0; i < codes.length; i++) {
        for (let j = i + 1; j < codes.length; j++) {
          const d = beadDist(byCode.get(codes[i]), byCode.get(codes[j]));
          if (d < bestD) {
            bestD = d;
            bestPair = [codes[i], codes[j]];
          }
        }
      }
      if (!bestPair || bestD > mergeDelta) break;
      const [a, b] = bestPair;
      const drop = counts.get(a) <= counts.get(b) ? a : b;
      const active = new Set(codes);
      active.delete(drop);
      reassignAllToActive(active);
    }
  }

  // Phase 2: Reduce to maxColors using sublinear count-weighted CIEDE2000 cost
  if (maxColors > 0) {
    while (true) {
      const counts = countColors();
      const codes = [...counts.keys()];
      if (codes.length <= maxColors || codes.length <= 1) break;

      let dropCode = null;
      let bestCost = Infinity;
      for (const code of codes) {
        const c = byCode.get(code);
        const n = counts.get(code);
        let nearestD = Infinity;
        for (const otherCode of codes) {
          if (otherCode === code) continue;
          const d = beadDist(c, byCode.get(otherCode));
          if (d < nearestD) nearestD = d;
        }
        // Cost balances perceptual loss (nearestD) and visual area (n^0.62)
        const cost = nearestD * Math.pow(n, 0.62);
        if (cost < bestCost) {
          bestCost = cost;
          dropCode = code;
        }
      }
      if (!dropCode) break;
      const active = new Set(codes);
      active.delete(dropCode);
      reassignAllToActive(active);
    }
  }

  // Phase 3: Optional min-beads cleanup (while protecting high-contrast deliberate highlights)
  if (minBeads > 1) {
    while (true) {
      const counts = countColors();
      const codes = [...counts.keys()];
      if (codes.length <= 1) break;
      let candidate = null;
      let bestD = Infinity;
      for (const code of codes) {
        const n = counts.get(code);
        if (n >= minBeads) continue;
        const c = byCode.get(code);
        let nearestD = Infinity;
        for (const otherCode of codes) {
          if (otherCode === code) continue;
          const d = beadDist(c, byCode.get(otherCode));
          if (d < nearestD) nearestD = d;
        }
        if (nearestD <= protectDelta && nearestD < bestD) {
          bestD = nearestD;
          candidate = code;
        }
      }
      if (!candidate) break;
      const active = new Set(codes);
      active.delete(candidate);
      reassignAllToActive(active);
    }
  }
}

/**
 * Clean isolated single-bead speckles whose color is close to its majority 4-neighbor.
 */
function denoiseIsolatedBeads(beadGrid, gridW, gridH, maxDelta = 18) {
  const snapshot = beadGrid.slice();
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const pos = y * gridW + x;
      const cur = snapshot[pos];
      if (!cur) continue;
      const neighbors = [];
      if (x > 0 && snapshot[pos - 1]) neighbors.push(snapshot[pos - 1]);
      if (x + 1 < gridW && snapshot[pos + 1]) neighbors.push(snapshot[pos + 1]);
      if (y > 0 && snapshot[pos - gridW]) neighbors.push(snapshot[pos - gridW]);
      if (y + 1 < gridH && snapshot[pos + gridW]) neighbors.push(snapshot[pos + gridW]);
      if (neighbors.length < 3) continue;
      if (neighbors.some((n) => n.code === cur.code)) continue;

      const freq = new Map();
      for (const n of neighbors) freq.set(n.code, (freq.get(n.code) || 0) + 1);
      let topBead = null;
      let topCount = 0;
      for (const n of neighbors) {
        const cnt = freq.get(n.code);
        if (cnt > topCount) {
          topCount = cnt;
          topBead = n;
        }
      }
      if (topBead && topCount >= 2 && ciede2000(cur.lab, topBead.lab) <= maxDelta) {
        beadGrid[pos] = topBead;
      }
    }
  }
}

/**
 * Render high-resolution Perler Bead Pattern Sheet as SVG string.
 */
function buildPatternSvg({
  beadGrid,
  gridW,
  gridH,
  legend,
  totalBeads,
  paletteInfo,
  title,
  cellSize,
}) {
  const C = cellSize;
  const axisPad = Math.max(32, Math.round(C * 0.96));
  const outerPad = 36;
  const cardPad = 24;

  const gridPixelW = gridW * C;
  const gridPixelH = gridH * C;
  const gridBlockW = gridPixelW + axisPad * 2;
  const gridBlockH = gridPixelH + axisPad * 2;

  const contentW = Math.max(gridBlockW + cardPad * 2, 820);
  const svgW = contentW + outerPad * 2;

  // Header geometry (with right-side crisp pixel preview)
  const previewMaxW = 176;
  const previewMaxH = 152;
  const previewCell = Math.max(
    2,
    Math.min(Math.floor(previewMaxW / gridW), Math.floor(previewMaxH / gridH)),
  );
  const previewDrawW = gridW * previewCell;
  const previewDrawH = gridH * previewCell;
  const previewCardW = Math.max(156, previewDrawW + 26);
  const previewCardH = Math.max(132, previewDrawH + 40);
  const headerH = Math.max(152, previewCardH + 22);

  // Main grid card geometry
  const gridCardY = outerPad + headerH + 20;
  const gridCardH = gridBlockH + cardPad * 2;
  const gridOriginX = outerPad + Math.round((contentW - gridPixelW) / 2);
  const gridOriginY = gridCardY + cardPad + axisPad;

  // Legend card geometry
  const legendCardY = gridCardY + gridCardH + 22;
  const legendInnerW = contentW - cardPad * 2;
  const legendCols = Math.max(3, Math.min(6, Math.floor((legendInnerW + 10) / 176)));
  const legendGap = 10;
  const legendItemW = Math.floor((legendInnerW - legendGap * (legendCols - 1)) / legendCols);
  const legendItemH = 50;
  const legendRows = Math.max(1, Math.ceil(legend.length / legendCols));
  const legendHeaderH = 44;
  const legendFooterH = 34;
  const legendCardH =
    cardPad +
    legendHeaderH +
    legendRows * legendItemH +
    Math.max(0, legendRows - 1) * legendGap +
    legendFooterH +
    cardPad -
    8;

  const svgH = legendCardY + legendCardH + outerPad;

  const size26W = (gridW * 0.26).toFixed(1);
  const size26H = (gridH * 0.26).toFixed(1);
  const size50W = (gridW * 0.5).toFixed(1);
  const size50H = (gridH * 0.5).toFixed(1);
  const presetLabel =
    paletteInfo.preset === 'custom'
      ? `自定义 ${paletteInfo.presetSize} 色`
      : `${paletteInfo.preset} 色套卡`;

  const fontSans = 'Noto Sans CJK SC, DejaVu Sans, sans-serif';
  const fontCode = 'DejaVu Sans, Noto Sans CJK SC, sans-serif';

  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}">`,
  );

  // Page background
  parts.push(`<rect width="${svgW}" height="${svgH}" fill="#F3F5F8"/>`);

  // Header card
  const headerX = outerPad;
  const headerY = outerPad;
  parts.push(
    `<rect x="${headerX}" y="${headerY}" width="${contentW}" height="${headerH}" rx="14" fill="#FFFFFF" stroke="#DCE2EC" stroke-width="1.5"/>`,
  );

  // Header left info
  const infoX = headerX + 28;
  const infoCenterY = headerY + Math.round(headerH / 2);
  parts.push(
    `<text x="${infoX}" y="${infoCenterY - 36}" font-family="${fontSans}" font-size="26" font-weight="700" fill="#0F172A">${escapeXml(title)}</text>`,
  );
  parts.push(
    `<text x="${infoX}" y="${infoCenterY - 4}" font-family="${fontSans}" font-size="15" font-weight="600" fill="#1E293B">Mard 漫豆标准色卡 (${escapeXml(presetLabel)})  ·  图纸 ${gridW} × ${gridH} 豆  ·  共 ${totalBeads} 颗 (${legend.length} 色)</text>`,
  );
  parts.push(
    `<text x="${infoX}" y="${infoCenterY + 24}" font-family="${fontSans}" font-size="14" fill="#475569">成品尺寸参考：2.6mm 迷你豆约 ${size26W} × ${size26H} cm  |  5mm 标准豆约 ${size50W} × ${size50H} cm</text>`,
  );
  parts.push(
    `<text x="${infoX}" y="${infoCenterY + 48}" font-family="${fontSans}" font-size="12.5" fill="#64748B">坐标由 1 起计 · 网格：1 格细线 / 5 格中线 / 10 格粗线 · 浅灰带点格为空背景</text>`,
  );

  // Header right preview card
  const pvCardX = headerX + contentW - previewCardW - 18;
  const pvCardY = headerY + Math.round((headerH - previewCardH) / 2);
  parts.push(
    `<rect x="${pvCardX}" y="${pvCardY}" width="${previewCardW}" height="${previewCardH}" rx="10" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1.2"/>`,
  );
  const pvOx = pvCardX + Math.round((previewCardW - previewDrawW) / 2);
  const pvOy = pvCardY + 10 + Math.round((previewCardH - 28 - previewDrawH) / 2);
  // Subtle checkerboard behind preview so white beads stand out
  parts.push(
    `<rect x="${pvOx - 2}" y="${pvOy - 2}" width="${previewDrawW + 4}" height="${previewDrawH + 4}" rx="3" fill="#E2E8F0"/>`,
  );
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const b = beadGrid[y * gridW + x];
      if (!b) continue;
      const px = pvOx + x * previewCell;
      const py = pvOy + y * previewCell;
      parts.push(
        `<rect x="${px}" y="${py}" width="${previewCell}" height="${previewCell}" fill="${b.hex}"/>`,
      );
    }
  }
  parts.push(
    `<text x="${pvCardX + Math.round(previewCardW / 2)}" y="${pvCardY + previewCardH - 8}" font-family="${fontSans}" font-size="11.5" font-weight="600" fill="#64748B" text-anchor="middle">成品像素预览</text>`,
  );

  // Main grid card
  parts.push(
    `<rect x="${outerPad}" y="${gridCardY}" width="${contentW}" height="${gridCardH}" rx="14" fill="#FFFFFF" stroke="#DCE2EC" stroke-width="1.5"/>`,
  );

  // Grid cells background (soft gray so H2 white beads pop cleanly)
  parts.push(
    `<rect x="${gridOriginX}" y="${gridOriginY}" width="${gridPixelW}" height="${gridPixelH}" fill="#F1F5F9"/>`,
  );

  // Render cells
  const font2 = (C * 0.36).toFixed(1);
  const font3 = (C * 0.30).toFixed(1);
  const font4 = (C * 0.25).toFixed(1);

  for (let y = 0; y < gridH; y++) {
    const cy = gridOriginY + y * C;
    const textY = cy + C / 2;
    for (let x = 0; x < gridW; x++) {
      const cx = gridOriginX + x * C;
      const b = beadGrid[y * gridW + x];
      if (!b) {
        parts.push(
          `<circle cx="${cx + C / 2}" cy="${textY}" r="1.25" fill="#CBD5E1"/>`,
        );
        continue;
      }
      parts.push(`<rect x="${cx}" y="${cy}" width="${C}" height="${C}" fill="${b.hex}"/>`);
      const fs = b.code.length <= 2 ? font2 : b.code.length === 3 ? font3 : font4;
      parts.push(
        `<text x="${cx + C / 2}" y="${textY}" dy="0.36em" font-family="${fontCode}" font-size="${fs}" font-weight="700" fill="${b.textColor}" text-anchor="middle">${b.code}</text>`,
      );
    }
  }

  // 3-tier grid lines: fine (1), medium (5), bold (10)
  // Uses contrast-safe dual strokes on 5/10 guides so lines stay readable on both H7 black and H2 white
  const buildTierLines = (step) => {
    const lines = [];
    for (let x = step; x < gridW; x += step) {
      if (step === 1 && x % 5 === 0) continue;
      if (step === 5 && x % 10 === 0) continue;
      const px = gridOriginX + x * C;
      lines.push(`<line x1="${px}" y1="${gridOriginY}" x2="${px}" y2="${gridOriginY + gridPixelH}"/>`);
    }
    for (let y = step; y < gridH; y += step) {
      if (step === 1 && y % 5 === 0) continue;
      if (step === 5 && y % 10 === 0) continue;
      const py = gridOriginY + y * C;
      lines.push(`<line x1="${gridOriginX}" y1="${py}" x2="${gridOriginX + gridPixelW}" y2="${py}"/>`);
    }
    return lines.join('');
  };

  const fineLines = buildTierLines(1);
  if (fineLines) {
    parts.push(`<g stroke="#94A3B8" stroke-opacity="0.48" stroke-width="0.9">${fineLines}</g>`);
  }
  const midLines = buildTierLines(5);
  if (midLines) {
    parts.push(`<g stroke="#FFFFFF" stroke-opacity="0.58" stroke-width="2.6">${midLines}</g>`);
    parts.push(`<g stroke="#334155" stroke-opacity="0.88" stroke-width="1.5">${midLines}</g>`);
  }
  const boldLines = buildTierLines(10);
  if (boldLines) {
    parts.push(`<g stroke="#FFFFFF" stroke-opacity="0.78" stroke-width="3.8">${boldLines}</g>`);
    parts.push(`<g stroke="#0F172A" stroke-opacity="0.96" stroke-width="2.2">${boldLines}</g>`);
  }

  // Outer border of grid
  parts.push(
    `<rect x="${gridOriginX}" y="${gridOriginY}" width="${gridPixelW}" height="${gridPixelH}" fill="none" stroke="#0F172A" stroke-width="2.4"/>`,
  );

  // Coordinate axes (top, bottom, left, right)
  const axisFont = Math.max(10, Math.min(13, Math.round(C * 0.34)));
  for (let x = 0; x < gridW; x++) {
    const num = x + 1;
    const tx = gridOriginX + x * C + C / 2;
    const isMajor = num % 5 === 0 || num === 1 || num === gridW;
    const fill = isMajor ? '#0F172A' : '#64748B';
    const fw = isMajor ? '700' : '500';
    parts.push(
      `<text x="${tx}" y="${gridOriginY - Math.round(axisPad * 0.42)}" dy="0.35em" font-family="${fontCode}" font-size="${axisFont}" font-weight="${fw}" fill="${fill}" text-anchor="middle">${num}</text>`,
    );
    parts.push(
      `<text x="${tx}" y="${gridOriginY + gridPixelH + Math.round(axisPad * 0.48)}" dy="0.35em" font-family="${fontCode}" font-size="${axisFont}" font-weight="${fw}" fill="${fill}" text-anchor="middle">${num}</text>`,
    );
  }
  for (let y = 0; y < gridH; y++) {
    const num = y + 1;
    const ty = gridOriginY + y * C + C / 2;
    const isMajor = num % 5 === 0 || num === 1 || num === gridH;
    const fill = isMajor ? '#0F172A' : '#64748B';
    const fw = isMajor ? '700' : '500';
    parts.push(
      `<text x="${gridOriginX - Math.round(axisPad * 0.46)}" y="${ty}" dy="0.35em" font-family="${fontCode}" font-size="${axisFont}" font-weight="${fw}" fill="${fill}" text-anchor="middle">${num}</text>`,
    );
    parts.push(
      `<text x="${gridOriginX + gridPixelW + Math.round(axisPad * 0.48)}" y="${ty}" dy="0.35em" font-family="${fontCode}" font-size="${axisFont}" font-weight="${fw}" fill="${fill}" text-anchor="middle">${num}</text>`,
    );
  }

  // Legend card
  parts.push(
    `<rect x="${outerPad}" y="${legendCardY}" width="${contentW}" height="${legendCardH}" rx="14" fill="#FFFFFF" stroke="#DCE2EC" stroke-width="1.5"/>`,
  );
  const legX = outerPad + cardPad;
  const legTitleY = legendCardY + cardPad + 16;
  parts.push(
    `<text x="${legX}" y="${legTitleY}" font-family="${fontSans}" font-size="18" font-weight="700" fill="#0F172A">Mard 用豆色号清单</text>`,
  );
  parts.push(
    `<text x="${outerPad + contentW - cardPad}" y="${legTitleY}" font-family="${fontSans}" font-size="14" font-weight="600" fill="#334155" text-anchor="end">共 ${legend.length} 种色号 · 总计 ${totalBeads} 颗</text>`,
  );

  const itemsStartY = legendCardY + cardPad + legendHeaderH;
  for (let i = 0; i < legend.length; i++) {
    const item = legend[i];
    const col = i % legendCols;
    const row = Math.floor(i / legendCols);
    const ix = legX + col * (legendItemW + legendGap);
    const iy = itemsStartY + row * (legendItemH + legendGap);

    parts.push(
      `<rect x="${ix}" y="${iy}" width="${legendItemW}" height="${legendItemH}" rx="8" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1"/>`,
    );
    // Color swatch
    const swX = ix + 9;
    const swY = iy + 9;
    const swS = 32;
    parts.push(
      `<rect x="${swX}" y="${swY}" width="${swS}" height="${swS}" rx="6" fill="${item.hex}" stroke="#94A3B8" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${swX + swS / 2}" y="${swY + swS / 2}" dy="0.36em" font-family="${fontCode}" font-size="${item.code.length <= 2 ? 11 : 9.5}" font-weight="700" fill="${item.textColor}" text-anchor="middle">${item.code}</text>`,
    );

    // Code + label
    const subLabel = item.name ? `${item.name} ${item.hex}` : item.hex;
    parts.push(
      `<text x="${swX + swS + 10}" y="${iy + 21}" font-family="${fontCode}" font-size="14" font-weight="700" fill="#0F172A">${item.code}</text>`,
    );
    parts.push(
      `<text x="${swX + swS + 10}" y="${iy + 38}" font-family="${fontSans}" font-size="10.5" fill="#64748B">${escapeXml(subLabel)}</text>`,
    );

    // Count right-aligned
    parts.push(
      `<text x="${ix + legendItemW - 10}" y="${iy + 26}" dy="0.1em" font-family="${fontSans}" font-size="13.5" font-weight="700" fill="#0F172A" text-anchor="end">${item.count} 颗</text>`,
    );
  }

  // Footer note
  const footY = legendCardY + legendCardH - 16;
  parts.push(
    `<text x="${legX}" y="${footY}" font-family="${fontSans}" font-size="12" fill="#64748B">色差算法：CIEDE2000 · 色号标准：Mard 漫豆 (${escapeXml(presetLabel)}) · 备料建议每色多准备 5–10 颗损耗豆</text>`,
  );

  parts.push('</svg>');
  return { svg: parts.join('\n'), width: svgW, height: svgH };
}

/**
 * Main programmatic entry point for generating a Mard Perler Bead pattern.
 */
export async function generatePattern(options) {
  const {
    input,
    output,
    width: optWidth,
    height: optHeight,
    preset = '221',
    codes = null,
    includeTransparent = false,
    maxColors = 16,
    minBeads = 0,
    mergeDelta = 0,
    protectDelta = 30,
    denoise = true,
    denoiseDelta = 18,
    removeOrphans = 2,
    removeBg = 'auto',
    bgTolerance = 18,
    bgColor = null,
    erode = 0,
    crop = null,
    trim = true,
    pad = 0,
    alphaThreshold = 0.45,
    sampleMode = 'smart',
    sharpen = false,
    contrast = 1,
    saturation = 1,
    cellSize = 34,
    title = null,
    sortLegend = 'count',
    previewOut = null,
    cutoutOut = null,
    jsonOut = null,
  } = options;

  if (!input) throw new Error('Missing input image path');
  if (!output) throw new Error('Missing output PNG path');

  const paletteInfo = loadMardPalette({ preset, codes, includeTransparent });

  // Load image as raw RGBA
  let img = sharp(input, { animated: false }).ensureAlpha();
  if (crop) {
    img = img.extract({
      left: crop.x,
      top: crop.y,
      width: crop.w,
      height: crop.h,
    });
  }
  if (sharpen) {
    img = img.sharpen({ sigma: typeof sharpen === 'number' ? sharpen : 1.2 });
  }
  if (saturation !== 1) {
    img = img.modulate({ saturation });
  }
  if (contrast !== 1) {
    const bias = -(128 * contrast) + 128;
    img = img.linear([contrast, contrast, contrast, 1], [bias, bias, bias, 0]);
  }
  const { data: rawData, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const srcW = info.width;
  const srcH = info.height;

  // Check existing alpha ratio
  let transparentCount = 0;
  for (let i = 3; i < rawData.length; i += 4) {
    if (rawData[i] < 128) transparentCount++;
  }
  const existingTransRatio = transparentCount / (srcW * srcH);

  let rgba = Buffer.from(rawData);
  let bgRemoved = false;

  if (removeBg === 'flood' || (removeBg === 'auto' && existingTransRatio < 0.02)) {
    const refRgb = bgColor ? parseHexColor(bgColor) : estimateBorderColor(rgba, srcW, srcH);
    const shouldRun =
      removeBg === 'flood' || hasUniformBorder(rgba, srcW, srcH, refRgb, bgTolerance);
    if (shouldRun) {
      rgba = floodFillRemoveBg(rgba, srcW, srcH, refRgb, bgTolerance);
      bgRemoved = true;
    }
  }

  if (erode > 0) {
    rgba = erodeAlpha(rgba, srcW, srcH, erode);
  }

  if (cutoutOut) {
    fs.mkdirSync(path.dirname(path.resolve(cutoutOut)), { recursive: true });
    await sharp(rgba, { raw: { width: srcW, height: srcH, channels: 4 } })
      .png()
      .toFile(cutoutOut);
  }

  // Trim bounding box
  let bounds = { x: 0, y: 0, w: srcW, h: srcH };
  if (trim) {
    const tight = computeAlphaBounds(rgba, srcW, srcH, 32);
    if (tight) bounds = tight;
  }

  // Resolve target grid dimensions (inner foreground dimensions + optional pad)
  const aspect = bounds.h / bounds.w;
  let innerW;
  let innerH;
  if (optWidth && optHeight) {
    innerW = Math.max(1, optWidth - pad * 2);
    innerH = Math.max(1, optHeight - pad * 2);
  } else if (optWidth) {
    innerW = Math.max(1, optWidth - pad * 2);
    innerH = Math.max(1, Math.round(innerW * aspect));
  } else if (optHeight) {
    innerH = Math.max(1, optHeight - pad * 2);
    innerW = Math.max(1, Math.round(innerH / aspect));
  } else {
    innerW = 32;
    innerH = Math.max(1, Math.round(innerW * aspect));
  }

  const sampledInner = sampleGrid(rgba, srcW, srcH, bounds, innerW, innerH, {
    sampleMode,
    alphaThreshold,
  });

  const gridW = innerW + pad * 2;
  const gridH = innerH + pad * 2;
  const sampledCells = new Array(gridW * gridH).fill(null);
  const beadGrid = new Array(gridW * gridH).fill(null);

  for (let y = 0; y < innerH; y++) {
    for (let x = 0; x < innerW; x++) {
      const cell = sampledInner[y * innerW + x];
      if (!cell) continue;
      const dst = (y + pad) * gridW + (x + pad);
      sampledCells[dst] = cell;
      beadGrid[dst] = findNearestBead(cell.lab, paletteInfo.colors).bead;
    }
  }

  // Remove floating orphan specks
  if (removeOrphans > 0) {
    removeOrphanIslands(beadGrid, gridW, gridH, removeOrphans);
  }

  // Color count reduction & consolidation
  reducePalette(sampledCells, beadGrid, paletteInfo.colors, {
    maxColors,
    minBeads,
    mergeDelta,
    protectDelta,
  });

  // Optional isolated 1-bead speckle smoothing
  if (denoise) {
    denoiseIsolatedBeads(beadGrid, gridW, gridH, denoiseDelta);
  }

  // Compute legend & stats
  const countMap = new Map();
  let totalBeads = 0;
  for (const b of beadGrid) {
    if (!b) continue;
    totalBeads++;
    const prev = countMap.get(b.code);
    if (prev) prev.count++;
    else countMap.set(b.code, { ...b, count: 1 });
  }

  const legend = [...countMap.values()];
  if (sortLegend === 'code') {
    const order = new Map(paletteInfo.colors.map((c, idx) => [c.code, idx]));
    legend.sort((a, b) => (order.get(a.code) ?? 0) - (order.get(b.code) ?? 0));
  } else {
    legend.sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  }

  const resolvedTitle =
    title || `${path.basename(input, path.extname(input))} 拼豆图纸`;

  const { svg, width: chartWidth, height: chartHeight } = buildPatternSvg({
    beadGrid,
    gridW,
    gridH,
    legend,
    totalBeads,
    paletteInfo,
    title: resolvedTitle,
    cellSize,
  });

  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  await sharp(Buffer.from(svg, 'utf8'), { limitInputPixels: false })
    .png({ compressionLevel: 9 })
    .toFile(output);

  if (previewOut) {
    const scale = Math.max(8, Math.round(320 / Math.max(gridW, gridH)));
    const pBuf = Buffer.alloc(gridW * gridH * 4);
    for (let i = 0; i < beadGrid.length; i++) {
      const b = beadGrid[i];
      if (!b) continue;
      pBuf[i * 4] = b.rgb[0];
      pBuf[i * 4 + 1] = b.rgb[1];
      pBuf[i * 4 + 2] = b.rgb[2];
      pBuf[i * 4 + 3] = 255;
    }
    fs.mkdirSync(path.dirname(path.resolve(previewOut)), { recursive: true });
    await sharp(pBuf, { raw: { width: gridW, height: gridH, channels: 4 } })
      .resize(gridW * scale, gridH * scale, { kernel: sharp.kernel.nearest })
      .png()
      .toFile(previewOut);
  }

  const summary = {
    input: path.resolve(input),
    output: path.resolve(output),
    brand: paletteInfo.brand,
    preset: paletteInfo.preset,
    grid: { width: gridW, height: gridH },
    chartImage: { width: chartWidth, height: chartHeight },
    physicalCm: {
      mini26mm: {
        width: Number((gridW * 0.26).toFixed(1)),
        height: Number((gridH * 0.26).toFixed(1)),
      },
      midi5mm: {
        width: Number((gridW * 0.5).toFixed(1)),
        height: Number((gridH * 0.5).toFixed(1)),
      },
    },
    bgRemoved,
    totalBeads,
    colorCount: legend.length,
    colors: legend.map((c) => ({
      code: c.code,
      hex: c.hex,
      series: c.series,
      ...(c.name ? { name: c.name } : {}),
      count: c.count,
    })),
  };

  if (jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
    const fullJson = {
      ...summary,
      rows: Array.from({ length: gridH }, (_, y) =>
        Array.from({ length: gridW }, (_, x) => beadGrid[y * gridW + x]?.code ?? null),
      ),
    };
    fs.writeFileSync(jsonOut, JSON.stringify(fullJson, null, 2) + '\n', 'utf8');
  }

  return summary;
}

function printHelp() {
  console.log(`Mard Perler Bead Pattern Generator (CIEDE2000)

Usage:
  node generate_pattern.mjs <input> -o <output.png> [options]

Options:
  -o, --output <path>       Output pattern PNG path (required)
  --size <W|WxH>            Target width in beads, or WxH (default: 32)
  --width <W>               Target grid width in beads
  --height <H>              Target grid height in beads
  --palette <preset>        Mard preset: 24|48|72|96|120|144|221|291|all (default: 221)
  --codes <list>            Custom comma-separated Mard codes (e.g. H2,H7,C3,A5)
  --include-transparent     Allow matching transparent beads (H1, T1)
  --max-colors <N>          Max distinct colors (default: 16; 0 = unlimited)
  --min-beads <K>           Merge colors with fewer than K beads if close (default: 0)
  --merge-delta <dE>        Merge color pairs closer than dE in CIEDE2000 (default: 0)
  --protect-delta <dE>      Protect high-contrast accents above dE in min-beads (default: 30)
  --no-denoise              Disable isolated 1-bead speckle smoothing
  --denoise-delta <dE>      Max CIEDE2000 for speckle smoothing (default: 18)
  --remove-orphans <N>      Remove detached islands <= N beads (default: 2; 0 = off)
  --remove-bg <mode>        auto | flood | none (default: auto)
  --bg-tolerance <dE>       Flood-fill CIEDE2000 tolerance (default: 18)
  --bg-color <#RRGGBB>      Override flood-fill background color
  --erode <px>              Erode alpha mask by N source pixels (default: 0)
  --crop <x,y,w,h>          Crop input rectangle before processing
  --no-trim                 Disable auto-trimming transparent border
  --pad <cells>             Empty cell padding around subject (default: 0)
  --alpha-threshold <0..1>  Min foreground coverage per cell (default: 0.45)
  --sample <mode>           smart | dominant | avg | nearest (default: smart)
  --sharpen                 Apply subtle unsharp mask before pixelating soft art
  --contrast <num>          Linear contrast factor, e.g. 1.12 (default: 1)
  --saturation <num>        Color saturation factor, e.g. 1.15 (default: 1)
  --cell-size <px>          Pixels per grid cell in PNG (default: 34)
  --title <text>            Custom pattern title
  --sort-legend <mode>      count | code (default: count)
  --preview-out <path>      Also export standalone pixel preview PNG
  --cutout-out <path>       Also export background-removed RGBA PNG
  --json <path>             Write full pattern JSON (including 2D bead matrix)
  -h, --help                Show this help
`);
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      return opts;
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '-o' || arg === '--output') opts.output = next();
    else if (arg === '--size') {
      const val = next();
      if (/^\d+[xX]\d+$/.test(val)) {
        const [w, h] = val.toLowerCase().split('x').map(Number);
        opts.width = w;
        opts.height = h;
      } else {
        opts.width = Number(val);
      }
    } else if (arg === '--width') opts.width = Number(next());
    else if (arg === '--height') opts.height = Number(next());
    else if (arg === '--palette') opts.preset = next();
    else if (arg === '--codes') {
      opts.codes = next()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--include-transparent') opts.includeTransparent = true;
    else if (arg === '--max-colors') opts.maxColors = Number(next());
    else if (arg === '--min-beads') opts.minBeads = Number(next());
    else if (arg === '--merge-delta') opts.mergeDelta = Number(next());
    else if (arg === '--protect-delta') opts.protectDelta = Number(next());
    else if (arg === '--no-denoise') opts.denoise = false;
    else if (arg === '--denoise-delta') opts.denoiseDelta = Number(next());
    else if (arg === '--remove-orphans') opts.removeOrphans = Number(next());
    else if (arg === '--remove-bg') opts.removeBg = next();
    else if (arg === '--bg-tolerance') opts.bgTolerance = Number(next());
    else if (arg === '--bg-color') opts.bgColor = next();
    else if (arg === '--erode') opts.erode = Number(next());
    else if (arg === '--crop') {
      const parts = next().split(',').map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
        throw new Error('--crop requires x,y,w,h');
      }
      opts.crop = { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
    } else if (arg === '--no-trim') opts.trim = false;
    else if (arg === '--pad') opts.pad = Number(next());
    else if (arg === '--alpha-threshold') opts.alphaThreshold = Number(next());
    else if (arg === '--sample') opts.sampleMode = next();
    else if (arg === '--sharpen') opts.sharpen = true;
    else if (arg === '--contrast') opts.contrast = Number(next());
    else if (arg === '--saturation') opts.saturation = Number(next());
    else if (arg === '--cell-size') opts.cellSize = Number(next());
    else if (arg === '--title') opts.title = next();
    else if (arg === '--sort-legend') opts.sortLegend = next();
    else if (arg === '--preview-out') opts.previewOut = next();
    else if (arg === '--cutout-out') opts.cutoutOut = next();
    else if (arg === '--json') opts.jsonOut = next();
    else if (!arg.startsWith('-') && !opts.input) opts.input = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const isMain =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help || (!opts.input && !opts.output)) {
      printHelp();
      process.exit(opts.help ? 0 : 1);
    }
    const summary = await generatePattern(opts);
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
