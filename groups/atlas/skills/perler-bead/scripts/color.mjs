import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PALETTE_PATH = path.join(__dirname, 'mard_palette.json');

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const POW25_7 = Math.pow(25, 7);

/**
 * Convert sRGB (0..255) to CIE L*a*b* (D65, 2° observer).
 * @param {number} r
 * @param {number} g
 * @param {number} b
 * @returns {[number, number, number]}
 */
export function rgbToLab(r, g, b) {
  let sr = r / 255;
  let sg = g / 255;
  let sb = b / 255;

  sr = sr <= 0.04045 ? sr / 12.92 : Math.pow((sr + 0.055) / 1.055, 2.4);
  sg = sg <= 0.04045 ? sg / 12.92 : Math.pow((sg + 0.055) / 1.055, 2.4);
  sb = sb <= 0.04045 ? sb / 12.92 : Math.pow((sb + 0.055) / 1.055, 2.4);

  // sRGB to XYZ (D65)
  const x = (sr * 0.4124564 + sg * 0.3575761 + sb * 0.1804375) / 0.95047;
  const y = (sr * 0.2126729 + sg * 0.7151522 + sb * 0.0721750) / 1.00000;
  const z = (sr * 0.0193339 + sg * 0.1191920 + sb * 0.9503041) / 1.08883;

  const eps = 216 / 24389;
  const kappa = 24389 / 27;

  const fx = x > eps ? Math.cbrt(x) : (kappa * x + 16) / 116;
  const fy = y > eps ? Math.cbrt(y) : (kappa * y + 16) / 116;
  const fz = z > eps ? Math.cbrt(z) : (kappa * z + 16) / 116;

  return [
    116 * fy - 16,
    500 * (fx - fy),
    200 * (fy - fz),
  ];
}

/**
 * Exact CIEDE2000 perceptual color difference (Sharma, Wu, Dalal 2005).
 * @param {[number, number, number]} lab1
 * @param {[number, number, number]} lab2
 * @param {{ kL?: number, kC?: number, kH?: number }} [weights]
 * @returns {number}
 */
export function ciede2000(lab1, lab2, weights = {}) {
  const kL = weights.kL ?? 1;
  const kC = weights.kC ?? 1;
  const kH = weights.kH ?? 1;

  const [L1, a1, b1] = lab1;
  const [L2, a2, b2] = lab2;

  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const Cbar7 = Math.pow(Cbar, 7);
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + POW25_7)));

  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);

  const hp = (ap, bp) => {
    if (ap === 0 && bp === 0) return 0;
    const deg = Math.atan2(bp, ap) * DEG;
    return deg >= 0 ? deg : deg + 360;
  };
  const h1p = hp(a1p, b1);
  const h2p = hp(a2p, b2);

  const dLp = L2 - L1;
  const dCp = C2p - C1p;

  let dhp;
  const Cprod = C1p * C2p;
  if (Cprod === 0) {
    dhp = 0;
  } else {
    const diff = h2p - h1p;
    if (Math.abs(diff) <= 180) dhp = diff;
    else if (diff > 180) dhp = diff - 360;
    else dhp = diff + 360;
  }

  const dHp = 2 * Math.sqrt(Cprod) * Math.sin((dhp / 2) * RAD);

  const LpBar = (L1 + L2) / 2;
  const CpBar = (C1p + C2p) / 2;

  let hpBar;
  if (Cprod === 0) {
    hpBar = h1p + h2p;
  } else {
    const hSum = h1p + h2p;
    if (Math.abs(h1p - h2p) <= 180) hpBar = hSum / 2;
    else if (hSum < 360) hpBar = (hSum + 360) / 2;
    else hpBar = (hSum - 360) / 2;
  }

  const T =
    1 -
    0.17 * Math.cos((hpBar - 30) * RAD) +
    0.24 * Math.cos((2 * hpBar) * RAD) +
    0.32 * Math.cos((3 * hpBar + 6) * RAD) -
    0.20 * Math.cos((4 * hpBar - 63) * RAD);

  const dTheta = 30 * Math.exp(-Math.pow((hpBar - 275) / 25, 2));
  const CpBar7 = Math.pow(CpBar, 7);
  const RC = 2 * Math.sqrt(CpBar7 / (CpBar7 + POW25_7));

  const L50sq = Math.pow(LpBar - 50, 2);
  const SL = 1 + (0.015 * L50sq) / Math.sqrt(20 + L50sq);
  const SC = 1 + 0.045 * CpBar;
  const SH = 1 + 0.015 * CpBar * T;
  const RT = -Math.sin(2 * dTheta * RAD) * RC;

  const tL = dLp / (kL * SL);
  const tC = dCp / (kC * SC);
  const tH = dHp / (kH * SH);

  return Math.sqrt(tL * tL + tC * tC + tH * tH + RT * tC * tH);
}

/**
 * WCAG 2.x relative luminance (0..1) for selecting readable label color.
 */
export function relativeLuminance(r, g, b) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/**
 * Choose high-contrast text color (#111827 or #FFFFFF) for a given RGB fill.
 */
export function contrastTextColor(r, g, b) {
  const lum = relativeLuminance(r, g, b);
  // Compare WCAG contrast ratios against white (1.0) vs near-black (#111827, lum ~0.0086)
  const contrastWhite = (1.0 + 0.05) / (lum + 0.05);
  const contrastDark = (lum + 0.05) / (0.0086 + 0.05);
  return contrastDark >= contrastWhite ? '#111827' : '#FFFFFF';
}

export function parseHexColor(hex) {
  const clean = String(hex).trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

let cachedRawPalette = null;

export function readRawPalette() {
  if (!cachedRawPalette) {
    cachedRawPalette = JSON.parse(fs.readFileSync(PALETTE_PATH, 'utf8'));
  }
  return cachedRawPalette;
}

/**
 * Load Mard palette entries with precomputed CIELAB values.
 * @param {{ preset?: string, codes?: string[], includeTransparent?: boolean }} [options]
 */
export function loadMardPalette(options = {}) {
  const raw = readRawPalette();
  const presetKeyRaw = String(options.preset ?? raw.defaultPreset ?? '221').toLowerCase();
  const presetKey = presetKeyRaw === 'all' ? '291' : presetKeyRaw;

  let allowedCodes;
  if (Array.isArray(options.codes) && options.codes.length > 0) {
    allowedCodes = new Set(options.codes.map((c) => String(c).trim().toUpperCase()));
  } else {
    const presetList = raw.presets[presetKey];
    if (!presetList) {
      const valid = [...Object.keys(raw.presets), 'all'].join(', ');
      throw new Error(`Unknown Mard preset "${options.preset}". Valid presets: ${valid}`);
    }
    allowedCodes = new Set(presetList);
  }

  const includeTransparent = Boolean(options.includeTransparent);
  const colors = [];
  for (const c of raw.colors) {
    if (!allowedCodes.has(c.code)) continue;
    if (c.transparent && !includeTransparent) continue;
    const [r, g, b] = c.rgb;
    colors.push({
      ...c,
      lab: rgbToLab(r, g, b),
      textColor: contrastTextColor(r, g, b),
    });
  }

  if (colors.length === 0) {
    throw new Error('Selected palette contains 0 matchable colors');
  }

  return {
    brand: raw.brand,
    brandZh: raw.brandZh,
    preset: Array.isArray(options.codes) && options.codes.length > 0 ? 'custom' : presetKey,
    presetSize: colors.length,
    series: raw.series,
    colors,
  };
}

/**
 * Find nearest bead in a precomputed palette using CIEDE2000.
 */
export function findNearestBead(lab, paletteColors) {
  let best = paletteColors[0];
  let bestDist = Infinity;
  for (let i = 0; i < paletteColors.length; i++) {
    const c = paletteColors[i];
    const d = ciede2000(lab, c.lab);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return { bead: best, deltaE: bestDist };
}
