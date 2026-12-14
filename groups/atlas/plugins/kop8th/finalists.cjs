"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { REGION_CONFIG } = require("./fetcher.cjs");

// Fixed official site only. The finals page was not published as of 2026-12-13.
// Recognize the previous edition's finalist-card layout, never its actual data.
const FINALS = "https://maimai.sega.jp/kop8th/final/";
const ORIGIN = "https://maimai.sega.jp";
const CHROME = "/opt/lxbot/artifacts/browser/chrome-linux64/chrome";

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

function verifiedRanks(page, region, snapshot) {
  if (!snapshot || page?.location !== FINALS || !/KING of Performai The 8th\b/i.test(page.title) ||
      page.heading !== "ファイナリスト" || !Array.isArray(page.groups)) return null;
  const photo = region === "jp" ? /^maimai(\d\d)\.[\w-]+\.(?:jpg|webp|png)$/ :
    /^maimai-(?:int|itr)(\d\d)\.[\w-]+\.(?:jpg|webp|png)$/;
  const prefix = `${ORIGIN}/kop8th/_nuxt/`;
  const groups = page.groups.filter(rows => rows.some(p => p.photo?.startsWith(prefix) && photo.test(p.photo.slice(prefix.length))));
  if (groups.length !== 1 || groups[0].length !== REGION_CONFIG[region].passingRank) return null;
  const ranks = [];
  const names = new Set();
  for (const player of groups[0]) {
    const index = ranks.length + 1;
    if (!player.name || !player.photo?.startsWith(prefix) ||
        Number(photo.exec(player.photo.slice(prefix.length))?.[1]) !== index || player.rank !== `予選${index}位`) return null;
    const name = player.name.normalize("NFKC").trim();
    const matches = snapshot.players.filter(p => p.name.normalize("NFKC").trim() === name);
    if (names.has(name) || matches.length !== 1 || matches[0].rank !== index) return null;
    names.add(name);
    ranks.push(String(index));
  }
  return ranks;
}

// Only one browser job per conversation at a time; cache failed checks briefly.
function cachedReader(load = readFinalists) {
  let pending;
  let expires = 0;
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Date.now() + 2 * 60 * 1000;
      pending = Promise.resolve().then(load).catch(() => null);
    }
    return pending;
  };
}

module.exports = { readFinalists, verifiedRanks, cachedReader };
