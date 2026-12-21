"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { GAME_CONFIG } = require("./fetcher.cjs");

// Fixed official site only. Recognize SEGA's finalist-card layout across all 3 games
// (maimai DX, ONGEKI, CHUNITHM), never accepting old editions' data.
const FINALS = "https://maimai.sega.jp/kop8th/final/";
const ORIGIN = "https://maimai.sega.jp";
const CHROME = "/opt/lxbot/artifacts/browser/chrome-linux64/chrome";

const SLOT_FINALIST_RULES = {
  jp: {
    passingRank: GAME_CONFIG.maimai.regions.jp.passingRank,
    photo: /^maimai(\d\d)\.[\w-]+\.(?:jpg|webp|png)$/,
  },
  intl: {
    passingRank: GAME_CONFIG.maimai.regions.intl.passingRank,
    photo: /^maimai-(?:int|itr)(\d\d)\.[\w-]+\.(?:jpg|webp|png)$/,
  },
  "ongeki:jp": {
    passingRank: GAME_CONFIG.ongeki.regions.jp.passingRank,
    photo: /^ongeki(\d\d)\.[\w-]+\.(?:jpg|webp|png)$/,
  },
  "chunithm:jp": {
    passingRank: GAME_CONFIG.chunithm.regions.jp.passingRank,
    photo: /^(?:chunithm|chuni)(\d\d)\.[\w-]+\.(?:jpg|webp|png)$/,
  },
  "chunithm:intl": {
    passingRank: GAME_CONFIG.chunithm.regions.intl.passingRank,
    photo: /^(?:chunithm|chuni)-(?:int|itr)(\d\d)\.[\w-]+\.(?:jpg|webp|png)$/,
  },
};

async function readFinalists() {
  const { chromium } = require("patchright-core");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kop8th-chrome-"));
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: CHROME, headless: true, timeout: 8000, env: { HOME: home, PATH: process.env.PATH },
      proxy: { server: process.env.HTTPS_PROXY || "http://egress:1080", bypass: "<-loopback>" },
    });
    const page = await browser.newPage({ serviceWorkers: "block", acceptDownloads: false });
    await page.context().route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url());
      const allowed = req.method() === "GET" && url.origin === ORIGIN && url.pathname.startsWith("/kop8th/") &&
        (req.resourceType() !== "document" || url.href === FINALS) &&
        !["image", "font", "media"].includes(req.resourceType()) &&
        !/\.(?:jpg|png|webp|woff2?)$/i.test(url.pathname);
      return allowed ? route.continue() : route.abort();
    });
    const response = await page.goto(FINALS, { waitUntil: "domcontentloaded", timeout: 33000 });
    if (!response?.ok() || page.url() !== FINALS) return null;
    await page.locator("#finalist .player-list-item .name").first().waitFor({ state: "attached", timeout: 18000 });
    return await page.evaluate(() => {
      const sections = document.querySelectorAll("section#finalist");
      if (sections.length !== 1) return null;
      const section = sections[0];
      return {
        location: location.href,
        title: document.title,
        heading: section.querySelector("h2")?.textContent?.trim(),
        groups: [...section.querySelectorAll(".player-list")].map(list =>
          [...list.querySelectorAll(".player-list-item")].map(row => ({
            name: row.querySelector(".names .name")?.textContent?.trim(),
            rank: row.querySelector(".player-rank-inner")?.textContent?.trim(),
            photo: row.querySelector(".photo-img")?.src,
          }))),
      };
    });
  } finally {
    await browser?.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function extractVerifiedFinalists(page, slot) {
  const rule = SLOT_FINALIST_RULES[slot];
  if (!rule || page?.location !== FINALS || !/KING of Performai The 8th\b/i.test(page.title) ||
      page.heading !== "ファイナリスト" || !Array.isArray(page.groups)) return null;
  const prefix = `${ORIGIN}/kop8th/_nuxt/`;
  const groups = page.groups.filter(rows =>
    Array.isArray(rows) && rows.some(p => p.photo?.startsWith(prefix) && rule.photo.test(p.photo.slice(prefix.length))),
  );
  if (groups.length !== 1 || groups[0].length !== rule.passingRank) return null;
  const finalists = [];
  const names = new Set();
  for (const player of groups[0]) {
    const index = finalists.length + 1;
    const rawName = String(player?.name ?? "").trim();
    if (!rawName || rawName.length > 80 || /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u.test(rawName)) return null;
    if (!player.photo?.startsWith(prefix) ||
        Number(rule.photo.exec(player.photo.slice(prefix.length))?.[1]) !== index ||
        player.rank !== `予選${index}位`) return null;
    const normalizedName = rawName.normalize("NFKC").trim();
    if (!normalizedName || names.has(normalizedName)) return null;
    names.add(normalizedName);
    finalists.push({ rank: index, name: rawName, normalizedName });
  }
  return finalists;
}

function verifiedRanks(page, slot, snapshot) {
  if (!snapshot || !Array.isArray(snapshot.players)) return null;
  const finalists = extractVerifiedFinalists(page, slot);
  if (!finalists) return null;
  const ranks = [];
  for (const player of finalists) {
    const matches = snapshot.players.filter(p => p.name.normalize("NFKC").trim() === player.normalizedName);
    if (matches.length !== 1 || matches[0].rank !== player.rank) return null;
    ranks.push(String(player.rank));
  }
  return ranks;
}

/**
 * Derive an official snapshot directly from SEGA's verified /kop8th/final/ page
 * (used when CHUNITHM has no public pre-qualifying ranking page on SEGA's site yet,
 * once SEGA publishes the official 8th-edition finalist cards).
 */
function finalistSnapshotFromPage(page, slot) {
  const finalists = extractVerifiedFinalists(page, slot);
  if (!finalists) return null;
  return {
    players: finalists.map(p => ({ rank: p.rank, name: p.name, key: `p${p.rank}:${p.name}` })),
    updated: null,
    stamp: "",
    source: "finalist-page",
  };
}

// Only one browser job per conversation at a time; cache failed checks briefly.
function cachedReader(load = readFinalists, now = Date.now) {
  let pending;
  let expires = 0;
  return () => {
    const time = now();
    if (!pending || time >= expires) {
      expires = time + 2 * 60 * 1000;
      pending = Promise.resolve().then(load).catch(() => null);
    }
    return pending;
  };
}

module.exports = {
  SLOT_FINALIST_RULES,
  readFinalists,
  extractVerifiedFinalists,
  verifiedRanks,
  finalistSnapshotFromPage,
  cachedReader,
};
