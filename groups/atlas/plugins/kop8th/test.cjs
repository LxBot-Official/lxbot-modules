"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createHmac, randomBytes } = require("node:crypto");
const { createTestContext } = require("@lxbot/plugin-sdk");

const kopPlugin = require("./main.cjs");
const {
  parseScoreToInt,
  parsePointToInt,
  formatScorePercent,
  formatPointScore,
  formatScoreDiff,
  formatPointDiff,
  parseRankingJson,
  parseRankingHtml,
  parseRankingNuxtChunk,
  parseRankingData,
  buildRegionView,
} = require("./fetcher.cjs");
const {
  CANVAS_WIDTH,
  preparePlayerName,
  formatSectionUpdateTime,
  buildRankingSvg,
  buildChunithmNoticeSvg,
  cleanupOldImages,
  renderRankingPng,
  renderChunithmNoticePng,
} = require("./renderer.cjs");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeJpJsonFixture() {
  return {
    update: "2026/12/12 07:00:00",
    ranking: [
      { rank: "1", userName: "ＤＡＩ－ＫＵＮ", score: "3029944", subScore: "9339", recordDate: "2026/12/10 23:35:39" },
      { rank: "2", userName: "◇はいく＊ＳＦ◇", score: "3029940", subScore: "9515", recordDate: "2026/12/11 12:50:25" },
      { rank: "3", userName: "ＹＯＳＨＩ☆ＮＸ", score: "3029940", subScore: "9492", recordDate: "2026/12/09 20:54:12" },
      { rank: "4", userName: "ＫＥＩＴＡ・∀・", score: "3029926", subScore: "9502", recordDate: "2026/12/05 19:29:34" },
      { rank: "5", userName: "あたまキボォトス", score: "3029926", subScore: "9475", recordDate: "2026/10/31 16:11:33" },
      { rank: "6", userName: "デスえれのあです", score: "3029921", subScore: "9511", recordDate: "2026/12/09 21:29:13" },
      { rank: "7", userName: "まもる－ＰＣｈ", score: "3029904", subScore: "9440", recordDate: "2026/12/11 17:58:34" },
      { rank: "8", userName: "◇コハナ＊ＲＪ◇", score: "3029898", subScore: "9400", recordDate: "2026/12/10 16:31:39" },
      { rank: "9", userName: "いっちゃん", score: "3029870", subScore: "9469", recordDate: "2026/11/01 11:36:42" },
      { rank: "10", userName: "♪エナ♪．ＯＲＡ", score: "3029839", subScore: "9457", recordDate: "2026/10/29 19:15:23" },
      { rank: "11", userName: "◇さよ＊Ｈｍ☆◇", score: "3029822", subScore: "9453", recordDate: "2026/10/29 14:53:51" },
      { rank: "12", userName: "げんマン", score: "3029821", subScore: "9417", recordDate: "2026/12/05 15:20:24" },
    ],
  };
}

function makeIntlJsonFixture() {
  return {
    update: "2026/12/12 02:00:00 (JST)",
    ranking: [
      { rank: "1", userName: "Ｍｉｎｊｉｎ", score: "3029869", subScore: "9451", recordDate: "2026/12/10 15:35:07" },
      { rank: "2", userName: "ＴＮＴ＿Ｍ＋７Ｒ", score: "3029838", subScore: "9413", recordDate: "2026/12/05 23:19:28" },
      { rank: "3", userName: "ＲＴＲ☆ＡＮ", score: "3029835", subScore: "9448", recordDate: "2026/12/11 06:39:25" },
      { rank: "4", userName: "\u3000\u3000ＴａＲ◎", score: "3029655", subScore: "9431", recordDate: "2026/12/09 19:02:04" },
      { rank: "5", userName: "ｏｎｉｏｎ", score: "3029650", subScore: "9375", recordDate: "2026/12/07 17:49:09" },
    ],
  };
}

function makeJpHtmlFixture() {
  return `<!DOCTYPE html>
<html><body>
  <div class="topRank">
    <div class="updatatext">2026/12/12 07:00:00 更新</div>
    <ul class="layout-ranking maimai">
      <li class="layout-ranking-list"><span class="rank">1</span><span class="name">ＤＡＩ－ＫＵＮ &amp; Co</span><div class="pointWrap"><span class="point-main">302.9944%</span><span class="point-sub">9339</span></div></li>
      <li class="layout-ranking-list"><span class="rank">8</span><span class="name">◇コハナ＊ＲＪ◇</span><div class="pointWrap"><span class="point-main">302.9898%</span><span class="point-sub">9400</span></div></li>
    </ul>
  </div>
  <div class="passingLine">予選通過ライン</div>
  <div>
    <ul class="layout-ranking maimai">
      <li class="layout-ranking-list"><span class="rank">9</span><span class="name">いっちゃん</span><div class="pointWrap"><span class="point-main">302.9870%</span><span class="point-sub">9469</span></div></li>
    </ul>
  </div>
</body></html>`;
}

function createMockFetch({ jp, intl }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const isIntl = String(url).includes("/maimai_itr/");
    const handler = isIntl ? intl : jp;
    if (typeof handler === "function") {
      return handler(url, init);
    }
    if (handler instanceof Error) {
      throw handler;
    }
    const status = handler.status ?? 200;
    const body = typeof handler.body === "string" ? handler.body : JSON.stringify(handler.body);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function displayWidth(str) {
  let w = 0;
  for (const ch of str) {
    w += ch.codePointAt(0) <= 0x7f ? 1 : 2;
  }
  return w;
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "kop8th-test-"));
}

test("command registration metadata satisfies platform limits", async () => {
  const t = await createTestContext();
  try {
    await t.load(kopPlugin);
    const commands = t.getCommands();
    assert.equal(commands.length, 1);
    assert.equal(t.hasMiddleware(), true); // passthrough only for wake restoration

    const cmd = commands[0];
    assert.equal(cmd.name, "kop");
    assert.deepEqual(cmd.aliases, ["kop8", "kop8th", "舞萌排名"]);
    assert.equal(cmd.permission, "all");
    assert.ok(displayWidth(`/${cmd.name}`) <= 14);
    assert.ok(displayWidth(cmd.description) <= 30);
  } finally {
    await t.dispose();
  }
});

test("score parsing and formatting avoid floating-point drift", () => {
  assert.equal(parseScoreToInt("3029944"), 3029944);
  assert.equal(parseScoreToInt("302.9944%"), 3029944);
  assert.equal(parseScoreToInt("302.9870%"), 3029870);
  assert.equal(formatScorePercent(3029944), "302.9944%");
  assert.equal(formatScoreDiff(3029870 - 3029898), "-0.0028%");
  assert.equal(formatScoreDiff(3029839 - 3029898), "-0.0059%");
  assert.equal(formatScoreDiff(0), "±0.0000%");
});

test("JSON and HTML parsers extract update time, names, scores and DX scores", () => {
  const jpParsed = parseRankingJson(makeJpJsonFixture(), "jp");
  assert.equal(jpParsed.updatedAt, "2026/12/12 07:00:00");
  assert.equal(jpParsed.passingRank, 8);
  assert.equal(jpParsed.entries.length, 12);
  assert.equal(jpParsed.entries[0].userName, "ＤＡＩ－ＫＵＮ");
  assert.equal(jpParsed.entries[0].scoreText, "302.9944%");
  assert.equal(jpParsed.entries[0].dxScore, 9339);

  const intlParsed = parseRankingData(JSON.stringify(makeIntlJsonFixture()), "intl");
  assert.equal(intlParsed.updatedAt, "2026/12/12 02:00:00");
  assert.equal(intlParsed.passingRank, 2);
  assert.equal(intlParsed.entries[1].userName, "ＴＮＴ＿Ｍ＋７Ｒ");

  const htmlParsed = parseRankingHtml(makeJpHtmlFixture(), "jp");
  assert.equal(htmlParsed.updatedAt, "2026/12/12 07:00:00");
  assert.equal(htmlParsed.entries.length, 3);
  assert.equal(htmlParsed.entries[0].userName, "ＤＡＩ－ＫＵＮ & Co");
  assert.equal(htmlParsed.entries[0].scoreText, "302.9944%");
  assert.equal(htmlParsed.entries[2].rank, 9);
  assert.equal(htmlParsed.entries[2].dxScore, 9469);
});

test("cutoff view computes qualified flags, score diff, and tied-score DX diff", () => {
  const parsed = parseRankingJson(makeJpJsonFixture(), "jp");
  const view = buildRegionView(parsed, 10);

  assert.equal(view.rows.length, 10);
  assert.equal(view.cutoffEntry.rank, 8);
  assert.equal(view.rows[7].qualified, true);
  assert.equal(view.rows[8].qualified, false);
  assert.equal(view.rows[8].diffScoreText, "-0.0028%");
  assert.equal(view.rows[8].diffLabel, "-0.0028%");
  assert.equal(view.rows[9].diffScoreText, "-0.0059%");

  // Tied achievement score at cutoff rank should show DX score delta
  const tiedFixture = makeIntlJsonFixture();
  tiedFixture.ranking[2].score = "3029838";
  tiedFixture.ranking[2].subScore = "9390";
  const tiedView = buildRegionView(parseRankingJson(tiedFixture, "intl"), 3);
  assert.equal(tiedView.rows[2].qualified, false);
  assert.equal(tiedView.rows[2].diffLabel, "±0.0000% (DX -23)");
});

function withoutFontSpans(svg) {
  return svg.replace(/<\/?tspan\b[^>]*>/g, "");
}

test("日文、西文与数字共用 JP 字体，保留中文、全角选手名、字重及分数锚点", () => {
  const data = {
    jp: buildRegionView(parseRankingJson(makeJpJsonFixture(), "jp"), 10),
    intl: buildRegionView(parseRankingJson(makeIntlJsonFixture(), "intl"), 2),
  };
  const original = structuredClone(data);
  const svg = buildRankingSvg(data);
  const texts = [...svg.matchAll(/<text ([^>]*)>(.*?)<\/text>/g)];
  for (const label of ["maimai DX", "2026/12/12", "TOP 10", "1", "302.9944%", "DX  9339", "-0.0028%",
      "予選通過ライン · TOP 8（302.9898%）", "ＤＡＩ－ＫＵＮ", "◇はいく＊ＳＦ◇", "まもる－ＰＣｈ", "ＴＮＴ＿Ｍ＋７Ｒ"]) {
    const attrs = texts.find(([, , value]) => value === label)?.[1];
    assert.match(attrs, /font-family="Noto Sans CJK JP,/, label);
    if (label === "302.9944%" || label === "DX  9339") {
      assert.match(attrs, /x="877" .*text-anchor="end"/);
      assert.match(attrs, label.startsWith("DX") ? /font-weight="500"/ : /font-weight="700"/);
    }
  }
  assert.match(svg, /<text [^>]*font-family="Noto Sans CJK SC,[^>]*>预选排行榜<\/text>/);
  assert.match(svg, /更新<tspan xml:space="preserve" font-family="Noto Sans CJK JP,[^>]*> 12\/12 07:00 JST<\/tspan>/);
  assert.match(svg, /<tspan [^>]*font-family="Noto Sans CJK JP,[^>]*>[^<]*\/kop <\/tspan>竞猜/);
  assert.doesNotMatch(svg, /letter-spacing|word-spacing|textLength|lengthAdjust/);
  assert.deepEqual(data, original);
});

test("SVG/PNG rendering handles special chars, long names, and cleans up old images", async () => {
  const outDir = makeTempDir();
  try {
    const jpFixture = makeJpJsonFixture();
    jpFixture.ranking[0].userName = "<script>&\"'超长玩家名称测试ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺ";
    const data = {
      jp: buildRegionView(parseRankingJson(jpFixture, "jp"), 10),
      intl: buildRegionView(parseRankingJson(makeIntlJsonFixture(), "intl"), 4),
    };

    const fitted = preparePlayerName(jpFixture.ranking[0].userName);
    assert.ok(fitted.fontSize <= 22);
    assert.ok(fitted.text.endsWith("…"));

    assert.equal(formatSectionUpdateTime("2026/12/12 07:00:00"), "更新 12/12 07:00 JST");
    assert.equal(formatSectionUpdateTime("2026/12/12 02:00:00"), "更新 12/12 02:00 JST");

    const svg = buildRankingSvg(data);
    assert.ok(svg.includes("予選通過ライン · TOP 8（302.9898%）"));
    assert.ok(svg.includes("予選通過ライン · TOP 2（302.9838%）"));
    const plain = withoutFontSpans(svg);
    assert.ok(plain.includes("更新 12/12 07:00 JST"));
    assert.ok(plain.includes("更新 12/12 02:00 JST"));
    assert.ok(svg.includes("-0.0028%"));
    assert.ok(svg.includes("-0.0003%"));
    assert.ok(!svg.includes("<script>"));
    // The card includes only packaged artwork. Offline rendering must not rely
    // on a network fetch for any of the logos or textures.
    assert.ok(svg.includes('fill="#14110d"'));
    assert.ok(svg.includes('fill="#2b2822"'));
    assert.ok(svg.includes('fill="#44cbfa"'));
    assert.ok(svg.includes('stroke="#c7b369"'));
    assert.equal((svg.match(/xlink:href="data:image\//g) || []).length, 5);
    assert.doesNotMatch(svg, /xlink:href="https?:/);
    assert.ok(plain.includes("/kop 竞猜"));
    assert.ok(svg.includes("预选排行榜"));
    assert.ok(svg.includes("DX  9339"));
    assert.ok(svg.includes("&lt;script&gt;&amp;&quot;&apos;"));

    // Preserve non-generated file while cleaning up > 10 generated PNGs
    const keepStatic = path.join(outDir, "preview.png");
    fs.writeFileSync(keepStatic, "keep");
    for (let i = 0; i < 12; i++) {
      const f = path.join(outDir, `kop8th-${1700000000000 + i}-aa00${String(i).padStart(2, "0")}.png`);
      fs.writeFileSync(f, "old");
    }

    const rendered = await renderRankingPng(data, { outDir, keepCount: 10 });
    assert.equal(rendered.width, CANVAS_WIDTH);
    assert.ok(rendered.height > 800);
    const bytes = fs.readFileSync(rendered.outputPath);
    assert.deepEqual(bytes.subarray(0, 8), PNG_MAGIC);

    const remaining = fs.readdirSync(outDir);
    assert.ok(remaining.includes("preview.png"));
    const generatedFiles = remaining.filter((name) => /^kop8th-\d+-[a-f0-9]+\.png$/.test(name));
    assert.equal(generatedFiles.length, 10);
    assert.ok(generatedFiles.includes(path.basename(rendered.outputPath)));

    const removedExtra = cleanupOldImages(outDir, 5);
    assert.equal(removedExtra, 5);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("/kop default command and aliases render JP 10 + INTL 2 PNG", async () => {
  const outDir = makeTempDir();
  const mockFetch = createMockFetch({
    jp: { body: makeJpJsonFixture() },
    intl: { body: makeIntlJsonFixture() },
  });
  const t = await createTestContext();
  try {
    await t.load(kopPlugin, { fetchImpl: mockFetch, outDir });

    const res = await t.command("/kop");
    assert.equal(res.matched, true);
    assert.equal(res.consumed, true);
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].elements[0].type, "image");
    const imgPath = res.messages[0].elements[0].attrs.path;
    assert.ok(fs.existsSync(imgPath));
    assert.deepEqual(fs.readFileSync(imgPath).subarray(0, 8), PNG_MAGIC);
    assert.equal(mockFetch.calls.length, 2);

    // Aliases work identically
    for (const aliasCmd of ["/kop8", "/kop8th", "/舞萌排名"]) {
      const aliasRes = await t.command(aliasCmd);
      assert.equal(aliasRes.matched, true);
      assert.equal(aliasRes.messages[0].elements[0].type, "image");
    }
  } finally {
    await t.dispose();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("/kop supports custom -j / -i options and validates invalid inputs", async () => {
  const outDir = makeTempDir();
  const mockFetch = createMockFetch({
    jp: { body: makeJpJsonFixture() },
    intl: { body: makeIntlJsonFixture() },
  });
  const t = await createTestContext();
  try {
    await t.load(kopPlugin, { fetchImpl: mockFetch, outDir });

    const custom1 = await t.command("/kop -j 12 -i 4");
    assert.equal(custom1.messages[0].elements[0].type, "image");
    assert.equal(mockFetch.calls.length, 2);

    const custom2 = await t.command("/kop --jp=6 --intl=3");
    assert.equal(custom2.messages[0].elements[0].type, "image");
    assert.equal(mockFetch.calls.length, 4);

    // Help and invalid parameters return guidance text without network calls
    const helpRes = await t.command("/kop -h");
    assert.ok(helpRes.messages[0].text.includes("KOP 8th"));
    assert.equal(mockFetch.calls.length, 4);

    const badZero = await t.command("/kop -j 0");
    assert.ok(badZero.messages[0].text.includes("1~20"));
    assert.equal(mockFetch.calls.length, 4);

    const badHigh = await t.command("/kop -i 25");
    assert.ok(badHigh.messages[0].text.includes("1~20"));
    assert.equal(mockFetch.calls.length, 4);

    const badAlpha = await t.command("/kop -j abc");
    assert.ok(badAlpha.messages[0].text.includes("整数"));
    assert.equal(mockFetch.calls.length, 4);

    const badPos = await t.command("/kop unknown");
    assert.ok(badPos.messages[0].text.includes("无法识别"));
    assert.equal(mockFetch.calls.length, 4);
  } finally {
    await t.dispose();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("/kop degrades gracefully on single-region failure and both-region failure", async () => {
  const outDir = makeTempDir();

  // Case 1: INTL fails with HTTP 503, JP succeeds -> still renders PNG with error banner
  const partialFetch = createMockFetch({
    jp: { body: makeJpJsonFixture() },
    intl: { status: 503, body: "Service Unavailable" },
  });
  const t1 = await createTestContext();
  try {
    await t1.load(kopPlugin, { fetchImpl: partialFetch, outDir });
    const res = await t1.command("/kop");
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].elements[0].type, "image");
    const imgPath = res.messages[0].elements[0].attrs.path;
    assert.ok(fs.existsSync(imgPath));
    assert.deepEqual(fs.readFileSync(imgPath).subarray(0, 8), PNG_MAGIC);
  } finally {
    await t1.dispose();
  }

  // Case 2: Both regions fail -> returns friendly Chinese text error without crashing
  const failFetch = createMockFetch({
    jp: new DOMException("Timeout", "TimeoutError"),
    intl: { status: 500, body: "Internal Error" },
  });
  const t2 = await createTestContext();
  try {
    await t2.load(kopPlugin, { fetchImpl: failFetch, outDir, timeoutMs: 5000 });
    const res = await t2.command("/kop");
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].elements[0].type, "text");
    assert.ok(res.messages[0].text.includes("暂时无法拉取"));
    assert.ok(res.messages[0].text.includes("请求超时"));
    assert.ok(res.messages[0].text.includes("HTTP 500"));
  } finally {
    await t2.dispose();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// Prediction tests use isolated local SQLite files, SDK sessions, fixture rankings and
// an injected clock. They never touch the live conversation's state or send messages.
const { QUALIFYING_END, REGISTRATION_END, DEADLINE, EVENT_END } = require("./predictions.cjs");
const ADMIN = { userId: "admin-id-private", isAdmin: true };
const OWNER = { userId: "owner-id-private", isOwner: true };
const JP_OPEN = "开盘 日服 1 2 3 4 5 6 7 8 确认";
const INTL_OPEN = "开盘 国际服 1 2 确认";

async function pollFixture(testCase) {
  const dir = makeTempDir();
  const jp = makeJpJsonFixture();
  const intl = makeIntlJsonFixture();
  const ongeki = makeOngekiJsonFixture();
  jp.update = "2026/12/21 07:00:00";
  intl.update = "2026/12/21 02:00:00 (JST)";
  const state = {
    dir,
    jp,
    intl,
    ongeki,
    chuniPublished: false,
    time: REGISTRATION_END,
    offline: false,
    calls: 0,
  };
  const config = {
    outDir: dir,
    now: () => state.clock ? state.clock() : state.time,
    loadFinalists: async () => { state.reads = (state.reads || 0) + 1; return state.page; },
    fetchImpl: async url => {
      state.calls++;
      if (state.offline) throw new Error("network unavailable");
      const u = String(url);
      if (u.includes("/ongeki/")) {
        return { ok: true, status: 200, text: async () => JSON.stringify(ongeki) };
      }
      if (u.includes("/chunithm") || u.includes("/_nuxt/")) {
        if (!state.chuniPublished) {
          return { ok: false, status: 404, text: async () => "404 Not Found" };
        }
        if (u === "https://maimai.sega.jp/kop8th/chunithm/ranking/") {
          return { ok: true, status: 200, text: async () => `<script type="module" src="/kop8th/_nuxt/entryJp.js"></script>` };
        }
        if (u === "https://maimai.sega.jp/kop8th/_nuxt/entryJp.js") {
          return { ok: true, status: 200, text: async () => `{path:"/chunithm/ranking",component:()=>import("./chuniJpRank.js")}` };
        }
        if (u === "https://maimai.sega.jp/kop8th/_nuxt/chuniJpRank.js") {
          return { ok: true, status: 200, text: async () => makeChuniJpNuxtChunkFixture() };
        }
        if (u === "https://maimai.sega.com/kop8th/chunithm_itr_en/ranking/") {
          return { ok: true, status: 200, text: async () => `<script type="module" src="/kop8th/_nuxt/entryIntl.js"></script>` };
        }
        if (u === "https://maimai.sega.com/kop8th/_nuxt/entryIntl.js") {
          return { ok: true, status: 200, text: async () => `{path:"/chunithm_itr_en/ranking",component:()=>import("./chuniIntlRank.js")}` };
        }
        if (u === "https://maimai.sega.com/kop8th/_nuxt/chuniIntlRank.js") {
          return { ok: true, status: 200, text: async () => makeChuniIntlNuxtChunkFixture() };
        }
        return { ok: false, status: 404, text: async () => "404 Not Found" };
      }
      const body = u.includes("/maimai_itr/") ? intl : jp;
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    },
  };
  const reload = async () => {
    await state.ctx?.dispose();
    state.ctx = await createTestContext();
    await state.ctx.load(kopPlugin, config);
  };
  testCase.after(async () => {
    await state.ctx?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await reload();
  async function cmd(args = "", user = "u1-private", alias = "/kop") {
    const sender = typeof user === "string" ? { userId: user, username: "昵称PRIVATE" } : user;
    const result = await state.ctx.command(`${alias} 竞猜 ${args}`.trim(), sender);
    assert.equal(result.matched, true);
    assert.equal(result.consumed, true);
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].elements[0].type, "text");
    const msg = result.messages[0].text;
    assert.doesNotMatch(msg, /private|暂时无法读写|\.sqlite|\/workspace/i);
    return msg;
  }
  async function vote(args, user, alias) {
    const preview = await cmd(args, user, alias);
    return cmd(confirmation(preview), user, alias);
  }
  return Object.assign(state, { cmd, vote, reload });
}

function confirmation(message) {
  assert.match(message, /首投待确认|改票待确认/);
  assert.match(message, /本人在 2 分钟内/);
  const match = message.match(/^\/kop 竞猜 (确认 (?:日服|国际服|音击|中二 日服|中二 国际服) [0-9A-F]{10})$/m);
  assert.ok(match, message);
  return match[1];
}

test("两服候选取自榜单入选线，预选、报名截止及等待核定期间均不可投票", async t => {
  const f = await pollFixture(t);
  f.time = Date.parse("2026-12-21T22:59:59.999+08:00");
  const guide = await f.cmd();
  assert.match(guide, /日服、国际服各猜一位冠军/);
  assert.match(guide, /无押注/);
  assert.match(guide, /北京时间 2027\/2\/14 00:00/);
  assert.match(guide, /封盘前可多次改选/);
  assert.match(guide, /首投和改票均需本人/);
  assert.equal(DEADLINE, Date.parse("2027-02-13T16:00:00Z"));
  assert.equal(EVENT_END, Date.parse("2027-02-14T11:00:00Z"));
  assert.equal(f.calls, 0);
  const preview = await f.cmd("名单", "u1-private", "/舞萌排名");
  assert.match(preview, /暂列入选线内/);
  assert.match(preview, /#8 ◇コハナ/);
  assert.match(preview, /#2 ＴＮＴ/);
  assert.doesNotMatch(preview, /#9|ＲＴＲ/);
  assert.equal(f.calls, 2);
  assert.match(await f.cmd(JP_OPEN, ADMIN), /尚未结束/);
  assert.match(await f.cmd("日服 1"), /未开盘/);
  assert.match(await f.cmd("国际服 Minjin"), /未开盘/);
  f.time++;
  assert.equal(f.time, REGISTRATION_END);
  assert.match(await f.cmd("日服 1"), /未开盘/);
  assert.match(await f.cmd("开盘 日服 1 2 3 4 5 6 7 8", ADMIN), /预览，尚未生效/);
  assert.match(await f.cmd("日服 1"), /未开盘/);
  assert.match(await f.cmd(JP_OPEN, ADMIN), /日服已开盘/);
  assert.match(await f.cmd("国际服 1"), /未开盘/);
  assert.match(await f.cmd("管理", OWNER), /调整 国际服/);
  const help = (await f.ctx.command("/kop --help")).messages[0].text;
  assert.match(help, /竞猜 名单/);
  for (const text of [guide, help, preview, await f.cmd("管理", OWNER)]) {
    assert.match(text, /北京时间 2027\/2\/14 00:00/);
    assert.doesNotMatch(text, /09:00|半决赛|直播/);
  }
  assert.match(help, /竞猜 确认 服名 确认码/);
});

test("管理权限检查在联网前完成，缺失身份拒绝写票，恶意输入无副作用", async t => {
  const f = await pollFixture(t);
  for (const args of ["管理", INTL_OPEN, "调整 日服 1 2 确认", "封盘 国际服 确认", "结算 国际服 #1 确认"]) {
    assert.match(await f.cmd(args, { username: "Owner", userId: "member-private" }), /仅群管理员/);
  }
  assert.equal(f.calls, 0);
  assert.match(await f.cmd(INTL_OPEN, OWNER), /国际服已开盘/);
  assert.match(await f.cmd("国际服 #1", ""), /无法识别/);
  assert.match(await f.cmd("国际服 1 -j 2"), /预选榜与冠军竞猜/);
  assert.match(await f.cmd("国际服 1 2"), /未在国际服/);
  assert.match(await f.cmd("国际服 #3"), /未在国际服/);
  assert.match(await f.cmd("国际服 DAI-KUN"), /未在国际服/);
  assert.match(await f.cmd("国服 1"), /日服、国际服/);
  assert.match(await f.cmd("国际服 名单"), /国际服 · 竞猜中 · 0 票/);
});

test("名单拒绝无效、缺失、过期或未来的预选数据，限制席位与榜外选手", async t => {
  const f = await pollFixture(t);
  f.offline = true;
  assert.match(await f.cmd("名单 日服"), /暂不可用/);
  assert.match(await f.cmd(JP_OPEN, ADMIN), /暂时无法核实/);
  f.offline = false;
  for (const date of ["2026/12/20 07:00:00", "", "2027/01/05 02:00:00", "2026/12/21 29:00:00"]) {
    f.jp.update = date;
    assert.match(await f.cmd(JP_OPEN, ADMIN), /暂时无法核实/);
  }
  for (const args of ["1 2 3", "1 1", "0", "99", "Minjin", "-1", "", "#3.0"]) {
    assert.match(await f.cmd(`开盘 国际服 ${args} 确认`, OWNER), /请按官方/);
  }
  f.intl.ranking[2].rank = "2";
  assert.match(await f.cmd(INTL_OPEN, ADMIN), /请按官方/);
  assert.match(await f.cmd("国际服 1"), /未开盘/);
});

test("按名或编号选人，两服独立、去重、改票，重载后不随实时榜漂移，不保存成员身份", async t => {
  const f = await pollFixture(t);
  await f.cmd(JP_OPEN, ADMIN);
  await f.cmd(INTL_OPEN, OWNER);
  assert.match(await f.vote("日服 dai-kun"), /投票成功 · #1 ＤＡＩ/);
  assert.match(await f.cmd("日服 #1"), /仍计一票/);
  assert.match(await f.vote("国际服 ＭinJin", "u1-private", "/kop8"), /#1 Ｍｉｎｊｉｎ/);
  assert.match(await f.vote("日服 ２"), /已改选 · #2 ◇はいく/);
  assert.match(await f.vote("国际服 2", "u2-private"), /投票成功/);
  f.intl.ranking[0].userName = "changed";
  f.jp.ranking[1].rank = "12";
  await f.reload();
  f.offline = true;
  const stats = await f.cmd("", "u1-private", "/kop8th");
  assert.match(stats, /日服 · 竞猜中 · 1 票\n你的选择 #2 ◇はいく/);
  assert.match(stats, /国际服 · 竞猜中 · 2 票\n你的选择 #1 Ｍｉｎｊｉｎ/);
  const list = await f.cmd("名单 国际服", "u2-private");
  assert.match(list, /你的选择 #2 ＴＮＴ/);
  assert.match(list, /#1 Ｍｉｎｊｉｎ　1 票/);
  assert.match(list, /#2 ＴＮＴ＿Ｍ＋７Ｒ　1 票/);
  assert.doesNotMatch(list, /changed/);
  assert.equal(f.calls, 2);
  const db = fs.readFileSync(path.join(f.dir, ".champions-8th", "ballots.sqlite"));
  assert.equal(db.includes(Buffer.from("private")), false);
  assert.equal(db.includes(Buffer.from("昵称PRIVATE")), false);
});

test("重名必须用编号，退赛不转票，递补仅限原榜，旧票可改给递补者", async t => {
  const f = await pollFixture(t);
  f.intl.ranking[1].userName = "minjin";
  await f.cmd(INTL_OPEN, ADMIN);
  assert.match(await f.cmd("国际服 minjin"), /重名.*#1、#2/);
  assert.match(await f.vote("国际服 #2"), /投票成功 · #2 minjin/);
  assert.match(await f.cmd("调整 国际服 1 66 确认", ADMIN), /请按官方/);
  assert.match(await f.cmd("调整 国际服 1 3", ADMIN), /预览/);
  assert.match(await f.cmd("国际服 2"), /仍计一票/);
  assert.match(await f.cmd("调整 国际服 1 3 确认", ADMIN), /已调整/);
  const msg = await f.cmd("国际服");
  assert.match(msg, /已移出名单，请改选/);
  assert.match(msg, /#3 ＲＴＲ☆ＡＮ　0 票/);
  assert.match(await f.cmd("国际服 #2"), /未在国际服/);
  assert.match(await f.vote("国际服 RTR☆AN"), /已改选 · #3/);
  assert.doesNotMatch(await f.cmd("统计"), /已移出名单/);
});

test("首投与每次改票都需本人确认，同服新预览替换旧码，跨服和转发无效", async t => {
  const f = await pollFixture(t);
  await f.cmd(JP_OPEN, ADMIN);
  await f.cmd(INTL_OPEN, ADMIN);
  const initial = await f.cmd("日服 #1");
  assert.match(initial, /日服 · 首投待确认\n选择 #1 ＤＡＩ－ＫＵＮ（尚未计票）/);
  assert.match(initial, /北京时间 2027\/2\/14 00:00/);
  const first = confirmation(initial);
  const intl = confirmation(await f.cmd("国际服 Minjin"));
  assert.match(await f.cmd("我的"), /日服 · 竞猜中 · 0 票\n你还没投票/);
  assert.match(await f.cmd(first, ""), /无法识别/);
  assert.match(await f.cmd(first, OWNER), /确认码无效/);
  assert.match(await f.cmd(first.replace("日服", "国际服")), /确认码无效/);
  for (const invalid of ["确认", "确认 日服", first + " 1", "确认 日服 #1", "确认 其他服 1234567890"]) {
    assert.match(await f.cmd(invalid), /请复制/);
  }
  assert.match(await f.cmd("日服 #1 确认"), /未在日服/);
  await f.reload();
  assert.match(await f.cmd(first.toLowerCase(), "u1-private", "/kop8"), /日服 · 投票成功 · #1/);
  assert.match(await f.cmd(first), /确认码无效/);
  assert.match(await f.cmd(intl), /国际服 · 投票成功 · #1/);
  const change = await f.cmd("日服 #2");
  assert.match(change, /日服 · 改票待确认\n原选择 #1 .* → 改选 #2 .*保留原选择/);
  const stale = confirmation(change);
  const latest = confirmation(await f.cmd("日服 #3"));
  assert.match(await f.cmd(stale), /确认码无效/);
  assert.match(await f.cmd("名单 日服"), /你的选择 #1 .*\n#1 .*　1 票\n#2 .*　0 票/);
  assert.match(await f.cmd(latest), /已改选 · #3/);
  assert.match(await f.cmd(latest), /确认码无效/);
  const replaced = confirmation(await f.cmd("日服 2"));
  assert.match(await f.cmd("日服 #3"), /仍计一票/);
  assert.match(await f.cmd(replaced), /确认码无效/);
  assert.match(await f.vote("日服 #4"), /已改选 · #4/);
  assert.match(await f.vote("日服 #5"), /已改选 · #5/);
  assert.match(await f.cmd("我的"), /日服 · 竞猜中 · 1 票\n你的选择 #5/);
  assert.match(await f.cmd("我的"), /国际服 · 竞猜中 · 1 票\n你的选择 #1/);
});

test("确认码有效期为两分钟，名单调整、提前封盘清除该服待确认项", async t => {
  const f = await pollFixture(t);
  await f.cmd(JP_OPEN, OWNER);
  await f.cmd(INTL_OPEN, ADMIN);
  const a = confirmation(await f.cmd("日服 1"));
  f.time += 119999;
  assert.match(await f.cmd(a), /投票成功/);
  const b = confirmation(await f.cmd("日服 2"));
  f.time += 120000;
  assert.match(await f.cmd(b), /已过期/);
  assert.match(await f.cmd("我的"), /你的选择 #1/);
  const intl = confirmation(await f.cmd("国际服 2"));
  const c = confirmation(await f.cmd("日服 2"));
  assert.match(await f.cmd("调整 日服 1 3 确认", OWNER), /已调整/);
  assert.match(await f.cmd("调整 日服 1 2 确认", OWNER), /已调整/);
  assert.match(await f.cmd(c), /确认码无效/);
  const d = confirmation(await f.cmd("日服 2"));
  await f.cmd("封盘 日服 确认", OWNER);
  assert.match(await f.cmd(d), /已封盘/);
  assert.doesNotMatch(await f.cmd("名单 日服"), /开盘后用/);
  assert.match(await f.cmd(intl), /投票成功/);
  assert.match(await f.cmd("我的"), /日服 · 已封盘 · 1 票\n你的选择 #1/);
});

test("两服北京时间 2 月 14 日零点封盘，首投和改票的跨日确认都不写票", async t => {
  const f = await pollFixture(t);
  await f.cmd(JP_OPEN, ADMIN);
  await f.cmd(INTL_OPEN, ADMIN);
  f.time = Date.parse("2027-02-13T23:59:59.999+08:00");
  assert.match(await f.vote("日服 1"), /投票成功/);
  assert.match(await f.vote("日服 2"), /已改选/);
  const jp = confirmation(await f.cmd("日服 3"));
  const intl = confirmation(await f.cmd("国际服 2"));
  f.time++;
  assert.equal(f.time, DEADLINE);
  for (const command of [jp, intl, "日服 4", "国际服 1"]) {
    assert.match(await f.cmd(command), /已封盘/);
  }
  await f.reload();
  assert.match(await f.cmd("我的"), /日服 · 已封盘 · 1 票\n你的选择 #2/);
  assert.match(await f.cmd("我的"), /国际服 · 已封盘 · 0 票\n你还没投票/);
  assert.match(await f.cmd("名单"), /两服已封盘/);
  assert.match(await f.cmd("核验"), /封盘时间/);
  assert.equal(f.ctx.wakes.length, 0);
  assert.equal(f.reads, undefined);
  f.time = Date.parse("2027-02-14T08:00:00+08:00");
  assert.match(await f.cmd("日服 4"), /已封盘/);
  assert.match(await f.cmd("国际服 1", "late-private"), /已封盘/);
});

test("确认时复核原票，其他事务已修改原选手时不覆盖", async t => {
  const f = await pollFixture(t);
  await f.cmd(JP_OPEN, OWNER);
  await f.vote("日服 1");
  const request = confirmation(await f.cmd("日服 2"));
  const { transaction } = require("./ballots.cjs");
  transaction(f.dir, "u1-private", store => {
    const third = store.round("jp").snapshot.players.find(p => p.rank === 3);
    store.vote("jp", third.key);
  });
  assert.match(await f.cmd(request), /确认码无效/);
  assert.match(await f.cmd("我的"), /日服 · 竞猜中 · 1 票\n你的选择 #3/);
});

test("确认事务内跨越截止毫秒时拒绝写票，关盘状态持久化", async t => {
  const f = await pollFixture(t);
  await f.cmd(INTL_OPEN, OWNER);
  f.time = DEADLINE - 1;
  const pending = confirmation(await f.cmd("国际服 1"));
  f.clock = () => f.time++;
  assert.match(await f.cmd(pending), /已封盘/);
  f.clock = null;
  f.time = DEADLINE - 10000;
  await f.reload();
  assert.match(await f.cmd("名单 国际服"), /国际服 · 已封盘 · 0 票/);
  assert.match(await f.cmd("国际服 2"), /已封盘/);
});

test("并发重复投票仅计一次，两服分别封盘，精确到截止毫秒，拒绝重开及赛后投票", async t => {
  const f = await pollFixture(t);
  await f.cmd(JP_OPEN, ADMIN);
  await f.cmd(INTL_OPEN, ADMIN);
  // createTestContext shares one reply collector per instance. Use separate
  // clients against a common database to check both concurrency and replies.
  const clients = await Promise.all(Array.from({length: 18}, () => createTestContext()));
  t.after(async () => { await Promise.all(clients.map(client => client.dispose())); });
  await Promise.all(clients.map(client => client.load(kopPlugin, { outDir: f.dir, now: () => f.time })));
  const previews = await Promise.all(clients.map((client, i) =>
    client.command(`/kop 竞猜 日服 ${i % 2 + 1}`, { userId: `private-${i % 3}` })));
  assert.match(await f.cmd(), /日服 · 竞猜中 · 0 票/);
  const requests = previews.map(res => confirmation(res.messages[0].text));
  const responses = await Promise.all(clients.map((client, i) =>
    client.command(`/kop 竞猜 ${requests[i]}`, {userId:`private-${i % 3}`})));
  assert.equal(responses.filter(r => /投票成功/.test(r.messages[0].text)).length, 3);
  assert.equal(responses.filter(r => /确认码无效/.test(r.messages[0].text)).length, 15);
  const change = confirmation(await f.cmd("日服 3", "private-1"));
  const duplicate = await Promise.all(clients.map(client =>
    client.command(`/kop 竞猜 ${change}`, {userId:"private-1"})));
  assert.equal(duplicate.filter(r => /已改选/.test(r.messages[0].text)).length, 1);
  assert.equal(duplicate.filter(r => /确认码无效/.test(r.messages[0].text)).length, 17);
  assert.match(await f.cmd(), /日服 · 竞猜中 · 3 票/);
  assert.match(await f.cmd("封盘 日服", OWNER), /无法重开/);
  assert.match(await f.cmd("封盘 日服 确认", OWNER), /已封盘/);
  assert.match(await f.cmd("日服 4"), /已封盘/);
  assert.match(await f.cmd(JP_OPEN, ADMIN), /不能重开/);
  assert.match(await f.cmd("结算 日服 1 确认", OWNER), /核实 SEGA/);
  f.time = Date.parse("2027-02-13T23:59:59.999+08:00");
  assert.match(await f.vote("国际服 2"), /投票成功/);
  f.time++;
  assert.equal(f.time, DEADLINE);
  assert.match(await f.cmd("国际服 1"), /已封盘/);
  assert.match(await f.cmd("国际服 1", "late-private"), /已封盘/);
  await f.reload();
  f.time -= 1000;
  assert.match(await f.cmd("国际服 1"), /已封盘/);
  assert.match(await f.cmd("我的"), /你的选择 #2 ＴＮＴ/);
});

test("赛后需逐服人工确认，预选第一不自动结算，重名或榜外拒绝，重复结算、改票均无效", async t => {
  const f = await pollFixture(t);
  await f.cmd(JP_OPEN, ADMIN);
  await f.cmd(INTL_OPEN, ADMIN);
  await f.vote("日服 2");
  await f.vote("国际服 1");
  await f.vote("日服 1", "u2-private");
  f.time = EVENT_END - 1;
  assert.match(await f.cmd("结算 日服 #2 确认", OWNER), /核实 SEGA/);
  f.time++;
  assert.doesNotMatch(await f.cmd("名单"), /人猜中|已结算/);
  assert.match(await f.cmd("结算 日服 #2 确认"), /仅群管理员/);
  assert.match(await f.cmd("结算 日服 #9 确认", ADMIN), /未在日服/);
  assert.match(await f.cmd("结算 日服 #2", ADMIN), /核实 SEGA/);
  assert.match(await f.cmd("结算 日服 ◇はいく*SF◇ 确认", ADMIN), /冠军 #2 .*1 人猜中/);
  const result = await f.cmd();
  assert.match(result, /日服 · 已结算/);
  assert.match(result, /猜中啦/);
  assert.match(result, /国际服 · 已封盘/);
  assert.match(await f.cmd("结算 国际服 TNT_M\u002b7R 确认", OWNER), /0 人猜中/);
  await f.reload();
  assert.match(await f.cmd("结算 日服 #1 确认", OWNER), /无法重复结算/);
  assert.match(await f.cmd("调整 日服 1 确认", OWNER), /无法重复结算/);
  assert.match(await f.cmd("日服 1"), /已封盘/);
  assert.match(await f.cmd("我的", "u2-private"), /冠军 #2 .*\n你的选择 #1 .*未猜中/);
});

test("赛事取消可分别作废，无名单也不能赛后补开", async t => {
  const f = await pollFixture(t);
  await f.cmd(INTL_OPEN, OWNER);
  await f.vote("国际服 1");
  f.time = EVENT_END;
  assert.match(await f.cmd(JP_OPEN, ADMIN), /已封盘/);
  assert.match(await f.cmd("结算 国际服 无冠军 确认", OWNER), /作废/);
  assert.match(await f.cmd("结算 国际服 1 确认", ADMIN), /无法重复结算/);
  assert.doesNotMatch(await f.cmd("名单"), /人猜中/);
});

const { KEY, PERIOD } = require("./schedule.cjs");
const { verifiedRanks, extractVerifiedFinalists, finalistSnapshotFromPage } = require("./finalists.cjs");
function mockPage(f, options = {}) {
  const section = (rows, size, title) => rows.slice(0, size).map((row, i) => ({
    name: row.userName || row.name,
    rank: `予選${i + 1}位`,
    photo: `https://maimai.sega.jp/kop8th/_nuxt/${title}0${i + 1}.test.jpg`,
  }));
  const chuniJp = parseRankingNuxtChunk(makeChuniJpNuxtChunkFixture(), "jp", "chunithm").entries;
  const chuniIntl = parseRankingNuxtChunk(makeChuniIntlNuxtChunkFixture(), "intl", "chunithm").entries;
  const groups = [
    section(f.jp.ranking, 8, "maimai"),
    section(f.ongeki.rankingList, 8, "ongeki"),
    section(f.intl.ranking, 2, "maimai-int"),
  ];
  if (options.includeChunithm !== false) {
    groups.push(section(chuniJp, 8, "chunithm"));
    groups.push(section(chuniIntl, 2, "chunithm-int"));
  }
  return {
    location: "https://maimai.sega.jp/kop8th/final/", heading: "ファイナリスト",
    title: "KING of Performai The 8th【KOP8th】",
    groups,
  };
}

test("普通群友只能核验第八届正式参赛名单，按服匹配，已开盘和有票的服不被覆盖", async t => {
  const f = await pollFixture(t);
  f.time--;
  f.page = mockPage(f);
  assert.match(await f.cmd("核验"), /尚未结束/);
  assert.equal(f.reads, undefined);
  f.time++;
  assert.match(await f.cmd("核验 日服 1 2"), /请直接/);
  f.page.groups[2][0].name = "different";
  const response = await f.cmd("核验");
  assert.match(response, /日服已开盘/);
  assert.match(response, /国际服.*暂不开盘/);
  assert.match(response, /音击日服已开盘/);
  assert.match(response, /中二日服已开盘/);
  assert.match(response, /中二国际服已开盘/);
  assert.match(await f.cmd("国际服 1"), /未开盘/);
  assert.match(await f.vote("日服 1"), /投票成功/);
  await f.reload();
  f.page = mockPage(f);
  f.page.groups[0] = [];
  assert.match(await f.cmd("核验"), /国际服已开盘/);
  assert.match(await f.cmd("核验"), /保持不变/);
  assert.match(await f.cmd("名单"), /你的选择 #1 ＤＡＩ/);
  assert.equal(f.reads, 2);
});

test("核验拒绝旧届、错误项目、不完整名单、重复名字、顺序错误和预选榜页面", async t => {
  const f = await pollFixture(t);
  const snap = {players: f.intl.ranking.map(r => ({name:r.userName,rank:+r.rank}))};
  assert.deepEqual(verifiedRanks(mockPage(f, { includeChunithm: false }), "intl", snap), ["1", "2"]);
  for (const change of [
    p => {p.title = "KING of Performai The 7th";},
    p => {p.location = "https://maimai.sega.jp/kop8th/maimai/ranking/";},
    p => {p.heading = "予選ランキング";},
    p => {p.groups[2][0].photo = "https://maimai.sega.jp/kop8th/_nuxt/chunithm-int01.test.jpg";},
    p => p.groups[2].pop(), p => p.groups.push(p.groups[2]),
    p => {p.groups[2][0].rank = "予選3位";},
    p => {p.groups[2][0].name = p.groups[2][1].name;},
    p => p.groups[2].reverse(),
  ]) {
    const page = mockPage(f, { includeChunithm: false }); change(page);
    assert.equal(verifiedRanks(page, "intl", snap), null);
  }
  snap.players.push({rank:91, name:snap.players[0].name});
  assert.equal(verifiedRanks(mockPage(f, { includeChunithm: false }), "intl", snap), null);
  assert.match(await f.cmd("核验"), /暂未/);
  assert.match(await f.cmd("核验"), /暂未/);
  assert.equal(f.reads, 1);
  assert.equal(f.calls, 0);
});

test("普通消息放行，静默唤醒按3小时核验，重启恢复且不重复，全部打开后停止", async t => {
  const f = await pollFixture(t);
  f.time -= 100000;
  const r = await f.ctx.message("随便聊聊");
  assert.equal(r.passthrough, true);
  assert.equal(f.ctx.sent.length, 0);
  assert.equal(f.ctx.wakes.length, 1);
  const first = f.ctx.wakes[0];
  assert.equal(first.key, KEY);
  assert.equal(Date.parse(first.at), REGISTRATION_END);
  await f.ctx.message("还是聊天");
  assert.equal(f.ctx.wakes.length, 1);
  f.time = REGISTRATION_END;
  f.page = null;
  const tick = await f.ctx.wake(KEY, first.payload);
  assert.equal(tick.sentCount, 0);
  assert.equal(f.reads, 1);
  assert.equal(Date.parse(f.ctx.wakes.at(-1).at), REGISTRATION_END + PERIOD);
  await f.reload();
  // First wake with only maimai + ongeki published (no CHUNITHM yet) keeps wake scheduled
  f.page = mockPage(f, { includeChunithm: false });
  await f.ctx.message("继续聊");
  assert.equal(Date.parse(f.ctx.wakes.at(-1).at), REGISTRATION_END + PERIOD);
  await f.ctx.wake(KEY, first.payload);
  assert.equal(f.reads, 1);
  assert.equal(f.ctx.sent.length, 0);
  f.time += PERIOD;
  await f.ctx.wake(KEY, f.ctx.wakes.at(-1).payload);
  assert.equal(f.reads, 2);
  assert.equal(f.ctx.sent.length, 0);
  assert.equal(f.ctx.wakes.at(-1).type, "schedule");
  assert.match(await f.vote("日服 1"), /投票成功/);
  assert.match(await f.vote("国际服 2"), /投票成功/);
  assert.match(await f.vote("音击 1"), /投票成功/);
  // Next wake with CHUNITHM finalists also published opens remaining slots and cancels wake
  f.page = mockPage(f, { includeChunithm: true });
  f.time += PERIOD;
  const sentBefore = f.ctx.sent.length;
  const tickFinal = await f.ctx.wake(KEY, f.ctx.wakes.at(-1).payload);
  assert.equal(f.reads, 3);
  assert.equal(tickFinal.sentCount, 0);
  assert.equal(f.ctx.sent.length, sentBefore);
  assert.equal(f.ctx.wakes.at(-1).type, "cancel");
  assert.match(await f.vote("中二 日服 1"), /投票成功/);
  assert.match(await f.vote("中二 国际服 2"), /投票成功/);
  f.time = DEADLINE;
  await f.ctx.wake(KEY, {});
  assert.equal(f.reads, 3);
  assert.match(await f.cmd("核验"), /封盘时间/);
});

test("核验跨越封盘时刻不能写入，关闭状态可在重载后恢复", async t => {
  const f = await pollFixture(t);
  f.time = DEADLINE - 500;
  f.page = Promise.resolve(mockPage(f));
  const page = mockPage(f);
  Object.defineProperty(page, "title", {get() { f.time = DEADLINE; return "KING of Performai The 8th"; }});
  f.page = page;
  assert.doesNotMatch(await f.cmd("核验"), /已开盘/);
  await f.reload();
  assert.match(await f.cmd("日服 1"), /已封盘/);
  assert.equal(f.ctx.wakes.length, 0);
});

test("官网样式卡片保留短榜入选线说明、双服40人、同分DX分差和本地图片", async t => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const jp = makeJpJsonFixture(), intl = makeIntlJsonFixture();
  for (const fixture of [jp, intl]) {
    while (fixture.ranking.length < 20) {
      const rank = fixture.ranking.length + 1;
      fixture.ranking.push({rank: String(rank), userName: `Player ${rank}`, score:String(3029000 - rank), subScore:"9340"});
    }
  }
  intl.ranking[2].score = "3029838";
  intl.ranking[2].subScore = "9369";
  const view = limit => ({
    jp: buildRegionView(parseRankingJson(jp, "jp"), limit),
    intl: buildRegionView(parseRankingJson(intl, "intl"), limit),
  });
  const short = withoutFontSpans(buildRankingSvg(view(1)));
  assert.match(short, /第 8 名入选线　302.9898%/);
  assert.match(short, /第 2 名入选线　302.9838%/);
  assert.doesNotMatch(short, /予選通過ライン/);
  const full = buildRankingSvg(view(20));
  assert.match(full, /±0.0000% \(DX -44\)/);
  assert.equal((full.match(/>Player 20</g) || []).length, 2);
  assert.equal((full.match(/>予選通過ライン/g) || []).length, 2);
  const result = await renderRankingPng(view(20), {outDir:dir});
  assert.equal(result.width, 960);
  assert.ok(result.height > 4000 && result.height < 4400);
  const sharp = require("sharp");
  const pixels = await sharp(result.outputPath).removeAlpha().raw().toBuffer();
  function pixel(x,y) {const start = (y * result.width + x) * 3;return Array.from(pixels.subarray(start, start+3));}
  assert.deepEqual(pixel(75,360), [20,17,13]);
  assert.deepEqual(pixel(75,440), [43,40,34]);
  const [r,g,b] = pixel(12,12);
  assert.ok(b > r && b > 150 && g > 60); // blue mosaic actually decoded
});

function makeOngekiJsonFixture() {
  return {
    aggregateDate: "2026-12-21 04:00:00",
    rankingList: [
      { userName: "ぷーま", point: 4040000, rank: 1, subPoint: 15456, updateDate: "", imgURL: null },
      { userName: "ＴＡＫＥＲＵＮ", point: 4040000, rank: 2, subPoint: 15447, updateDate: "", imgURL: null },
      { userName: "サメライドかなこ", point: 4040000, rank: 3, subPoint: 15441, updateDate: "", imgURL: null },
      { userName: "ａｂｒ", point: 4040000, rank: 4, subPoint: 15440, updateDate: "", imgURL: null },
      { userName: "のすけナルキッス", point: 4040000, rank: 5, subPoint: 15437, updateDate: "", imgURL: null },
      { userName: "Ｈ：Ｈ", point: 4040000, rank: 6, subPoint: 15436, updateDate: "", imgURL: null },
      { userName: "ＪｕｍｐＫｉｎｇ", point: 4040000, rank: 7, subPoint: 15428, updateDate: "", imgURL: null },
      { userName: "いたがき", point: 4040000, rank: 8, subPoint: 15394, updateDate: "", imgURL: null },
      { userName: "ＰＣＨ", point: 4040000, rank: 9, subPoint: 15379, updateDate: "", imgURL: null },
      { userName: "うめちゃん．．．", point: 4039962, rank: 10, subPoint: 15358, updateDate: "", imgURL: null },
      { userName: "コガチャイ", point: 4039946, rank: 11, subPoint: 15415, updateDate: "", imgURL: null },
      { userName: "ｃ", point: 4039904, rank: 12, subPoint: 15360, updateDate: "", imgURL: null },
    ],
  };
}

function makeChuniJpNuxtChunkFixture() {
  const arr = [
    { rank: "1", name: "設楽", point: "6,059,993 ", date: "2026/12/20 13:48" },
    { rank: "2", name: "うたわれないもの", point: "6,059,985 ", date: "2026/12/19 21:43" },
    { rank: "3", name: "ｈｏｐｅ．", point: "6,059,979 ", date: "2026/12/16 21:49" },
    { rank: "4", name: "ＨＰＳ", point: "6,059,978 ", date: "2026/12/15 18:31" },
    { rank: "5", name: "わむ", point: "6,059,977 ", date: "2026/12/15 20:49" },
    { rank: "6", name: "もうだめだ", point: "6,059,969 ", date: "2026/12/13 16:06" },
    { rank: "7", name: "ＨＡＫＵ", point: "6,059,962 ", date: "2026/12/11 20:49" },
    { rank: "8", name: "ＫＯＥＤＡ", point: "6,059,944 ", date: "2026/12/16 15:49" },
    { rank: "9", name: "しろ", point: "6,059,942 ", date: "2026/12/17 17:17" },
    { rank: "10", name: "Ｓｔａｒｒｙ＊", point: "6,059,941 ", date: "2026/12/20 22:07" },
  ];
  return `const m=JSON.parse('${JSON.stringify(arr)}');export{m as default};`;
}

function makeChuniIntlNuxtChunkFixture() {
  const arr = [
    { rank: "1", name: "ＩＮＦД", point: "6,059,873 ", date: "2026/12/14 01:48" },
    { rank: "2", name: "ＪＡＫＡＤＳ", point: "6,059,860 ", date: "2026/12/20 22:47" },
    { rank: "3", name: "☆ＭＧＭＴ☆", point: "6,059,854 ", date: "2026/12/18 18:24" },
  ];
  return `const a=JSON.parse('${JSON.stringify(arr)}');export{a as r};`;
}

test("ONGEKI JSON parsing, point formatting, tied P-Score diff and SVG/PNG rendering", async () => {
  assert.equal(parsePointToInt("4,040,000"), 4040000);
  assert.equal(parsePointToInt("6,059,993 "), 6059993);
  assert.equal(formatPointScore(4040000), "4,040,000");
  assert.equal(formatPointDiff(-38), "-38");
  assert.equal(formatPointDiff(0), "±0");

  const parsed = parseRankingJson(makeOngekiJsonFixture(), "jp", "ongeki");
  assert.equal(parsed.game, "ongeki");
  assert.equal(parsed.passingRank, 8);
  assert.equal(parsed.updatedAt, "2026/12/21 04:00:00");
  assert.equal(parsed.entries.length, 12);
  assert.equal(parsed.entries[0].scoreText, "4,040,000");
  assert.equal(parsed.entries[0].subScore, 15456);

  const view = buildRegionView(parsed, 10);
  assert.equal(view.rows.length, 10);
  assert.equal(view.cutoffEntry.rank, 8);
  assert.equal(view.rows[7].qualified, true);
  assert.equal(view.rows[8].qualified, false);
  // Rank 9 tied at 4,040,000 with rank 8 (15394 vs 15379 => P -15)
  assert.equal(view.rows[8].diffLabel, "同分 (P -15)");
  // Rank 10 is 38 technical points behind 4,040,000
  assert.equal(view.rows[9].diffLabel, "-38");

  const outDir = makeTempDir();
  try {
    const data = { game: "ongeki", jp: view };
    const svg = buildRankingSvg(data);
    assert.ok(svg.includes("ONGEKI"));
    assert.ok(svg.includes("予選通過ライン · TOP 8（4,040,000）"));
    assert.ok(svg.includes("P  15456"));
    assert.ok(svg.includes("同分 (P -15)"));
    assert.ok(svg.includes("-38"));
    assert.ok(svg.includes("#ff468a"));
    assert.doesNotMatch(svg, /国际服/);

    const rendered = await renderRankingPng(data, { outDir });
    assert.equal(rendered.width, CANVAS_WIDTH);
    assert.ok(rendered.height > 800);
    assert.deepEqual(fs.readFileSync(rendered.outputPath).subarray(0, 8), PNG_MAGIC);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("/kop ogk / ongeki / 音击 commands, limits, button switch, and JP-only validation", async () => {
  const outDir = makeTempDir();
  const calls = [];
  const multiFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/ongeki/eventId1601051701.json")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(makeOngekiJsonFixture()) };
    }
    if (String(url).includes("/maimai_itr/")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(makeIntlJsonFixture()) };
    }
    if (String(url).includes("/maimai/")) {
      return { ok: true, status: 200, text: async () => JSON.stringify(makeJpJsonFixture()) };
    }
    return { ok: false, status: 404, text: async () => "Not Found" };
  };

  const t = await createTestContext();
  try {
    await t.load(kopPlugin, { fetchImpl: multiFetch, outDir });

    for (const cmd of ["/kop ogk", "/kop ongeki 12", "/kop 音击 -n 8", "/kop ogk 日服 10"]) {
      const res = await t.command(cmd);
      assert.equal(res.matched, true);
      assert.equal(res.messages[0].elements[0].type, "image", cmd);
      assert.ok(fs.existsSync(res.messages[0].elements[0].attrs.path));
    }

    // ONGEKI has no international server -> reject intl requests cleanly without fetching
    const beforeCalls = calls.length;
    const noIntl1 = await t.command("/kop ogk 国际服");
    assert.match(noIntl1.messages[0].text, /仅开放日服/);
    const noIntl2 = await t.command("/kop ogk -i 2");
    assert.match(noIntl2.messages[0].text, /仅开放日服/);
    const badRange = await t.command("/kop 音击 25");
    assert.match(badRange.messages[0].text, /1~20/);
    assert.equal(calls.length, beforeCalls);

    // Interactive button callbacks switch across ongeki, maimai, and chunithm
    const swOgk = await t.button({ id: "switch", label: "音击 ONGEKI", messageId: "m1", payload: { game: "ongeki" } });
    assert.equal(swOgk.messages[0].elements[0].type, "image");
    assert.ok(calls.at(-1).includes("/ongeki/eventId1601051701.json"));

    const swMai = await t.button({ id: "switch", label: "舞萌 DX", messageId: "m2", payload: { game: "maimai" } });
    assert.equal(swMai.messages[0].elements[0].type, "image");

    const swChuni = await t.button({ id: "switch", label: "中二 CHUNITHM", messageId: "m3", payload: { game: "chunithm" } });
    assert.equal(swChuni.messages[0].elements[0].type, "image");
    assert.ok(fs.existsSync(swChuni.messages[0].elements[0].attrs.path));
    assert.deepEqual(fs.readFileSync(swChuni.messages[0].elements[0].attrs.path).subarray(0, 8), PNG_MAGIC);
    const chuniLinks = swChuni.messages[0].elements.filter(el => el.type === "link");
    assert.equal(chuniLinks.length, 2);

    // Guess shortcut buttons open the corresponding game's prediction overview
    const guessOgk = await t.button({ id: "guess", label: "音击竞猜", messageId: "m4", payload: { game: "ongeki" } }, { userId: "u-btn" });
    assert.match(guessOgk.messages[0].text, /音击（ONGEKI）冠军竞猜/);
    const guessChuni = await t.button({ id: "guess", label: "中二竞猜", messageId: "m5", payload: { game: "chunithm" } }, { userId: "u-btn" });
    assert.match(guessChuni.messages[0].text, /中二（CHUNITHM）冠军竞猜/);
    const guessMai = await t.button({ id: "guess", label: "舞萌竞猜", messageId: "m6", payload: { game: "maimai" } }, { userId: "u-btn" });
    assert.match(guessMai.messages[0].text, /舞萌冠军竞猜/);
  } finally {
    await t.dispose();
  }

  // ONGEKI upstream failure degrades gracefully
  const tFail = await createTestContext();
  try {
    await tFail.load(kopPlugin, {
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => "Service Unavailable" }),
      outDir,
    });
    const res = await tFail.command("/kop ogk");
    assert.equal(res.messages[0].elements[0].type, "text");
    assert.match(res.messages[0].text, /暂时无法拉取.*音击/);
    assert.match(res.messages[0].text, /HTTP 503/);
  } finally {
    await tFail.dispose();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("CHUNITHM honest unpublished status when official ranking page is 404, and auto-parse when published", async () => {
  const outDir = makeTempDir();

  // Case 1: Current official state (404 on /kop8th/chunithm/ranking/ and /kop8th/chunithm_itr_en/ranking/)
  // Renders a styled KOP 8th CHUNITHM notice card PNG + interactive switch/guess/link buttons (no raw URL text dump).
  const fetch404 = async (url) => ({ ok: false, status: 404, text: async () => "404 Not Found" });
  const t1 = await createTestContext();
  try {
    await t1.load(kopPlugin, { fetchImpl: fetch404, outDir, now: () => QUALIFYING_END + 3600000 });
    for (const cmd of ["/kop chuni", "/kop chunithm", "/kop 中二", "/kop 中二 日服", "/kop chuni 国际服"]) {
      const res = await t1.command(cmd);
      assert.equal(res.matched, true);
      const els = res.messages[0].elements;
      assert.equal(els[0].type, "image", cmd);
      assert.ok(fs.existsSync(els[0].attrs.path), cmd);
      assert.deepEqual(fs.readFileSync(els[0].attrs.path).subarray(0, 8), PNG_MAGIC);
      const btns = els.filter(el => el.type === "button");
      const links = els.filter(el => el.type === "link");
      assert.equal(btns.length, 3, cmd);
      assert.ok(btns.some(b => b.attrs.id === "guess" && b.attrs.payload?.game === "chunithm"), cmd);
      if (cmd.includes("日服")) {
        assert.equal(links.length, 1, cmd);
        assert.equal(links[0].attrs.url, "https://maimai.sega.jp/kop8th/chunithm/");
      } else if (cmd.includes("国际服")) {
        assert.equal(links.length, 1, cmd);
        assert.equal(links[0].attrs.url, "https://maimai.sega.com/kop8th/chunithm_itr_en/");
      } else {
        assert.equal(links.length, 2, cmd);
        assert.equal(links[0].attrs.url, "https://maimai.sega.jp/kop8th/chunithm/");
        assert.equal(links[1].attrs.url, "https://maimai.sega.com/kop8th/chunithm_itr_en/");
      }
    }

    // Verify SVG notice card content across schedule phases and regions
    const svgDuring = withoutFontSpans(buildChunithmNoticeSvg({ regions: ["jp", "intl"], now: QUALIFYING_END - 3600000 }));
    assert.ok(svgDuring.includes("预选进行中"));
    assert.ok(svgDuring.includes("TOP 8 晋级"));
    assert.ok(svgDuring.includes("TOP 2 晋级"));
    assert.ok(svgDuring.includes("chunithm.sega.com"));
    assert.ok(!svgDuring.includes("chunithm-net-eng.com"));
    assert.ok(svgDuring.includes("/kop chuni [日服|国际服]"));

    const svgAfterQual = withoutFontSpans(buildChunithmNoticeSvg({ regions: ["jp"], now: QUALIFYING_END + 3600000 }));
    assert.ok(svgAfterQual.includes("待公布最终榜"));
    assert.ok(svgAfterQual.includes("决赛确认表单截止 2026/12/21 23:59 JST"));
    assert.ok(!svgAfterQual.includes("TOP 2 晋级"));

    const svgAfterReg = withoutFontSpans(buildChunithmNoticeSvg({ regions: ["jp"], now: REGISTRATION_END + 3600000 }));
    assert.ok(svgAfterReg.includes("决赛报名已截止"));

    const renderedNotice = await renderChunithmNoticePng({ regions: ["intl"], now: QUALIFYING_END + 3600000 }, { outDir });
    assert.equal(renderedNotice.width, CANVAS_WIDTH);
    assert.deepEqual(fs.readFileSync(renderedNotice.outputPath).subarray(0, 8), PNG_MAGIC);

    // Exported text notice helper also stays accurate and uses chunithm.sega.com
    const textNotice = kopPlugin.buildChunithmUnpublishedNotice(["jp", "intl"], QUALIFYING_END + 3600000);
    assert.match(textNotice, /线上预选已于 12\/20 23:59 JST 结束/);
    assert.match(textNotice, /chunithm\.sega\.com/);
    assert.doesNotMatch(textNotice, /chunithm-net-eng\.com/);
  } finally {
    await t1.dispose();
  }

  // Case 2: Future state when SEGA publishes static Nuxt ranking pages (KOP 7th pattern)
  const parsedChunk = parseRankingNuxtChunk(makeChuniJpNuxtChunkFixture(), "jp", "chunithm");
  assert.equal(parsedChunk.entries.length, 10);
  assert.equal(parsedChunk.entries[0].scoreText, "6,059,993");
  assert.equal(parsedChunk.entries[0].recordDate, "2026/12/20 13:48");

  const fetchPublished = async (url) => {
    const u = String(url);
    if (u === "https://maimai.sega.jp/kop8th/chunithm/ranking/") {
      return { ok: true, status: 200, text: async () => `<script type="module" src="/kop8th/_nuxt/entryJp.js"></script>` };
    }
    if (u === "https://maimai.sega.jp/kop8th/_nuxt/entryJp.js") {
      return { ok: true, status: 200, text: async () => `{path:"/chunithm/ranking",component:()=>import("./chuniJpRank.js")}` };
    }
    if (u === "https://maimai.sega.jp/kop8th/_nuxt/chuniJpRank.js") {
      return { ok: true, status: 200, text: async () => makeChuniJpNuxtChunkFixture() };
    }
    if (u === "https://maimai.sega.com/kop8th/chunithm_itr_en/ranking/") {
      return { ok: true, status: 200, text: async () => `<script type="module" src="/kop8th/_nuxt/entryIntl.js"></script>` };
    }
    if (u === "https://maimai.sega.com/kop8th/_nuxt/entryIntl.js") {
      return { ok: true, status: 200, text: async () => `{path:"/chunithm_itr_en/ranking",component:()=>import("./chuniIntlRank.js")}` };
    }
    if (u === "https://maimai.sega.com/kop8th/_nuxt/chuniIntlRank.js") {
      return { ok: true, status: 200, text: async () => `import{r as e}from"./chuniIntlData.js";export default{};` };
    }
    if (u === "https://maimai.sega.com/kop8th/_nuxt/chuniIntlData.js") {
      return { ok: true, status: 200, text: async () => makeChuniIntlNuxtChunkFixture() };
    }
    return { ok: false, status: 404, text: async () => "Not Found" };
  };

  const t2 = await createTestContext();
  try {
    await t2.load(kopPlugin, { fetchImpl: fetchPublished, outDir });
    const resBoth = await t2.command("/kop chuni");
    assert.equal(resBoth.messages[0].elements[0].type, "image");
    assert.deepEqual(fs.readFileSync(resBoth.messages[0].elements[0].attrs.path).subarray(0, 8), PNG_MAGIC);

    const resJpOnly = await t2.command("/kop 中二 日服 10");
    assert.equal(resJpOnly.messages[0].elements[0].type, "image");

    const resIntlOnly = await t2.command("/kop chuni 国际服 3");
    assert.equal(resIntlOnly.messages[0].elements[0].type, "image");

    const chuniSvg = buildRankingSvg({
      game: "chunithm",
      jp: buildRegionView(parsedChunk, 10),
      intl: buildRegionView(parseRankingNuxtChunk(makeChuniIntlNuxtChunkFixture(), "intl", "chunithm"), 3),
    });
    assert.ok(chuniSvg.includes("CHUNITHM"));
    assert.ok(chuniSvg.includes("最终结果"));
    assert.ok(chuniSvg.includes("予選通過ライン · TOP 8（6,059,944）"));
    assert.ok(chuniSvg.includes("予選通過ライン · TOP 2（6,059,860）"));
    assert.ok(chuniSvg.includes("#fcea23"));
  } finally {
    await t2.dispose();
  }

  // Case 3: CHUNITHM upstream 500/network failure returns error text (not unpublished notice)
  const t3 = await createTestContext();
  try {
    await t3.load(kopPlugin, {
      fetchImpl: async () => ({ ok: false, status: 502, text: async () => "Bad Gateway" }),
      outDir,
    });
    const resErr = await t3.command("/kop chuni");
    assert.equal(resErr.messages[0].elements[0].type, "text");
    assert.match(resErr.messages[0].text, /暂时无法拉取.*CHUNITHM/);
    assert.match(resErr.messages[0].text, /HTTP 502/);
  } finally {
    await t3.dispose();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("音击（ONGEKI）冠军竞猜全流程：日服前 8、拒绝国际服、多入口别名、独立票仓、调整与结算", async t => {
  const f = await pollFixture(t);

  // Overview via multiple entry syntaxes
  const guide1 = await f.cmd("音击");
  assert.match(guide1, /音击（ONGEKI）冠军竞猜/);
  assert.match(guide1, /仅开放日服分区（前 8 晋级）/);
  assert.match(guide1, /音击日服 · 未开盘/);

  const guideAlt = (await f.ctx.command("/kop 音击 竞猜", { userId: "u1-private" })).messages[0].text;
  assert.match(guideAlt, /音击（ONGEKI）冠军竞猜/);
  const guideMy = await f.cmd("我的 ogk");
  assert.match(guideMy, /音击（ONGEKI）冠军竞猜/);

  // Preview list before opening shows top 8 only (excludes #9)
  const preview = await f.cmd("名单 音击");
  assert.match(preview, /音击冠军竞猜名单/);
  assert.match(preview, /#1 ぷーま/);
  assert.match(preview, /#8 いたがき/);
  assert.doesNotMatch(preview, /#9|ＰＣＨ/);

  // Reject impossible international region on every command form
  for (const bad of ["音击 国际服", "音击国际服 #1", "名单 音击 国际服", "开盘 音击 国际服 1 2 确认"]) {
    assert.match(await f.cmd(bad, ADMIN), /仅开放日服/);
  }

  // Manual preview + confirm opening top 8
  assert.match(await f.cmd("开盘 音击 1 2 3 4 5 6 7 8", ADMIN), /音击日服 · 开盘预览，尚未生效（8\/8 席）/);
  assert.match(await f.cmd("开盘 音击 1 2 3 4 5 6 7 8 确认", ADMIN), /音击日服已开盘 · 8 席/);

  // Open maimai JP as well to verify complete vote isolation
  assert.match(await f.cmd(JP_OPEN, ADMIN), /日服已开盘/);
  assert.match(await f.vote("日服 1", "u1-private"), /日服 · 投票成功 · #1 ＤＡＩ/);

  // Vote on ONGEKI via alias & confirm with both `/kop 竞猜 确认 音击 <code>` and `/kop 竞猜 音击 确认 <code>`
  const ogkPreview = await f.cmd("ogk #2", "u1-private");
  assert.match(ogkPreview, /音击日服 · 首投待确认/);
  assert.match(ogkPreview, /#2 ＴＡＫＥＲＵＮ/);
  const ogkCode = ogkPreview.match(/\/kop 竞猜 确认 音击 ([0-9A-F]{10})/)[1];
  assert.match(await f.cmd(`确认 音击 ${ogkCode}`, "u1-private"), /音击日服 · 投票成功 · #2 ＴＡＫＥＲＵＮ/);

  // Leading-game form `/kop ogk 竞猜 #3` + `/kop 竞猜 音击 确认 <code>`
  const ogkChange = (await f.ctx.command("/kop ogk 竞猜 #3", { userId: "u1-private" })).messages[0].text;
  assert.match(ogkChange, /音击日服 · 改票待确认/);
  const ogkCode2 = ogkChange.match(/\/kop 竞猜 确认 音击 ([0-9A-F]{10})/)[1];
  assert.match(await f.cmd(`音击 确认 ${ogkCode2}`, "u1-private"), /音击日服 · 已改选 · #3 サメライドかなこ/);

  // Default /kop 竞猜 overview shows maimai + compact line for active ONGEKI slot
  const overview = await f.cmd("", "u1-private");
  assert.match(overview, /日服 · 竞猜中 · 1 票\n你的选择 #1 ＤＡＩ/);
  assert.match(overview, /音击日服 · 竞猜中 · 1 票 · 已选 #3 サメライドかなこ/);

  // Roster adjustment, early close, and post-event settlement
  assert.match(await f.cmd("调整 音击 1 2 3 4 5 6 7 9 确认", OWNER), /音击日服已调整 · 8 席/);
  assert.match(await f.cmd("封盘 音击 确认", ADMIN), /音击日服已封盘/);
  f.time = EVENT_END;
  assert.match(await f.cmd("结算 音击 #3 确认", OWNER), /音击日服 · 已结算 · 1 票\n冠军 #3 サメライドかなこ · 1 人猜中/);
});

test("中二（CHUNITHM）冠军竞猜全流程：未公开诚实提示、官网决赛页核验开盘、静态榜开盘与双服独立投票", async t => {
  const f = await pollFixture(t);

  // 1) When official CHUNITHM ranking page is 404 (unpublished): honest status, no fabricated roster
  const guide = await f.cmd("中二");
  assert.match(guide, /中二（CHUNITHM）冠军竞猜/);
  assert.match(guide, /中二日服 · 未开盘/);
  assert.match(guide, /中二国际服 · 未开盘/);

  const unpubList = await f.cmd("名单 中二");
  assert.match(unpubList, /中二日服 · 官网暂未公开免登录预选排名页/);
  assert.match(unpubList, /中二国际服 · 官网暂未公开免登录预选排名页/);

  const unpubOpen = await f.cmd("开盘 中二 日服 1 2 3 4 5 6 7 8 确认", ADMIN);
  assert.match(unpubOpen, /SEGA 官网暂未公开中二日服预选排名页/);

  // Reject invalid / old-edition finalist pages for CHUNITHM
  const badPage = mockPage(f, { includeChunithm: true });
  badPage.title = "KING of Performai The 7th";
  assert.equal(extractVerifiedFinalists(badPage, "chunithm:jp"), null);
  assert.equal(finalistSnapshotFromPage(badPage, "chunithm:intl"), null);

  // 2) Once SEGA publishes official 8th-edition finalist cards on /kop8th/final/ (even while ranking page is 404),
  // `/kop 竞猜 核验 中二` opens both JP (top 8) and INTL (top 2)
  f.page = mockPage(f, { includeChunithm: true });
  const verifyRes = await f.cmd("核验 中二");
  assert.match(verifyRes, /中二日服已开盘 · 8 席/);
  assert.match(verifyRes, /中二国际服已开盘 · 2 席/);

  // Missing region prompt when user writes `/kop 竞猜 中二 #1`
  assert.match(await f.cmd("中二 #1"), /日服、国际服两个分区，请注明分区/);

  // Vote in both JP and INTL using different command styles
  assert.match(await f.vote("中二 日服 #1", "u1-private"), /中二日服 · 投票成功 · #1 設楽/);
  assert.match(await f.vote("中二国际服 #2", "u1-private"), /中二国际服 · 投票成功 · #2 ＪＡＫＡＤＳ/);
  const altVotePreview = (await f.ctx.command("/kop chuni 竞猜 日服 #8", { userId: "u2-private" })).messages[0].text;
  assert.match(altVotePreview, /中二日服 · 首投待确认/);
  assert.match(await f.cmd(confirmation(altVotePreview), "u2-private"), /中二日服 · 投票成功 · #8 ＫＯＥＤＡ/);

  // Roster list & stats reflect votes cleanly
  const chuniList = await f.cmd("名单 中二", "u1-private");
  assert.match(chuniList, /#1 設楽　1 票/);
  assert.match(chuniList, /#8 ＫＯＥＤＡ　1 票/);
  assert.match(chuniList, /#2 ＪＡＫＡＤＳ　1 票/);

  // Close & settle
  assert.match(await f.cmd("封盘 中二 日服 确认", OWNER), /中二日服已封盘/);
  assert.match(await f.cmd("封盘 中二 国际服 确认", OWNER), /中二国际服已封盘/);
  f.time = EVENT_END;
  assert.match(await f.cmd("结算 中二 日服 設楽 确认", ADMIN), /冠军 #1 設楽 · 1 人猜中/);
  assert.match(await f.cmd("结算 中二 国际服 #2 确认", ADMIN), /冠军 #2 ＪＡＫＡＤＳ · 1 人猜中/);

  // 3) Separate fixture: when SEGA publishes CHUNITHM static Nuxt ranking pages (no timestamp -> staticFinal=true),
  // preview list and manual opening + cross-check with /kop8th/final/ both work
  const f2 = await pollFixture(t);
  f2.chuniPublished = true;
  const staticPreview = await f2.cmd("名单 中二");
  assert.match(staticPreview, /官方预选最终结果/);
  assert.match(staticPreview, /#8 ＫＯＥＤＡ/);
  assert.match(staticPreview, /#2 ＪＡＫＡＤＳ/);
  assert.doesNotMatch(staticPreview, /#9|しろ/);
  assert.match(await f2.cmd("开盘 中二 日服 1 2 3 4 5 6 7 8 确认", ADMIN), /中二日服已开盘 · 8 席/);
  assert.match(await f2.cmd("开盘 中二 国际服 1 2 确认", ADMIN), /中二国际服已开盘 · 2 席/);
});

test("既有舞萌（maimai）竞猜旧版 SQLite 数据库无损迁移，保留盐值、原票、待确认码并支持新机种", async t => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Build a genuine legacy ('jp','intl') ballots.sqlite identical to the previous production schema
  const folder = path.join(dir, ".champions-8th");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const dbPath = path.join(folder, "ballots.sqlite");
  const legacySalt = randomBytes(32);
  const voter1 = createHmac("sha256", legacySalt).update("legacy-u1").digest("hex");
  const voter2 = createHmac("sha256", legacySalt).update("legacy-u2").digest("hex");

  const jpSnapshot = {
    players: makeJpJsonFixture().ranking.map(r => ({
      rank: Number(r.rank),
      name: r.userName,
      key: `p${r.rank}:${r.userName}`,
    })),
    updated: REGISTRATION_END - 3600000,
    stamp: "2026/12/21 07:00:00",
  };
  const intlSnapshot = {
    players: makeIntlJsonFixture().ranking.map(r => ({
      rank: Number(r.rank),
      name: r.userName,
      key: `p${r.rank}:${r.userName}`,
    })),
    updated: REGISTRATION_END - 3600000,
    stamp: "2026/12/21 02:00:00",
  };
  const jpRoster = jpSnapshot.players.slice(0, 8).map(p => p.key);
  const intlRoster = intlSnapshot.players.slice(0, 2).map(p => p.key);
  const baseNow = REGISTRATION_END + 10000;

  {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), salt BLOB NOT NULL);
      CREATE TABLE checks (id INTEGER PRIMARY KEY CHECK(id=1), slot INTEGER NOT NULL);
      CREATE TABLE rounds (
        region TEXT PRIMARY KEY CHECK(region IN ('jp','intl')),
        snapshot TEXT, roster TEXT, closed INTEGER, winner TEXT,
        CHECK(winner IS NULL OR closed IS NOT NULL)
      );
      INSERT INTO rounds(region) VALUES ('jp'),('intl');
      CREATE TABLE votes (
        region TEXT NOT NULL REFERENCES rounds(region), voter TEXT NOT NULL, player TEXT NOT NULL,
        PRIMARY KEY(region, voter)
      );
      CREATE TABLE pending_votes (
        region TEXT NOT NULL REFERENCES rounds(region), voter TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE, player TEXT NOT NULL, previous TEXT,
        issued INTEGER NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(region, voter)
      );
    `);
    db.prepare("INSERT INTO settings VALUES (1, ?)").run(legacySalt);
    db.prepare("INSERT INTO checks VALUES (1, ?)").run(3);
    db.prepare("UPDATE rounds SET snapshot=?, roster=? WHERE region='jp'")
      .run(JSON.stringify(jpSnapshot), JSON.stringify(jpRoster));
    db.prepare("UPDATE rounds SET snapshot=?, roster=? WHERE region='intl'")
      .run(JSON.stringify(intlSnapshot), JSON.stringify(intlRoster));
    db.prepare("INSERT INTO votes VALUES ('jp', ?, ?)").run(voter1, jpRoster[0]);
    db.prepare("INSERT INTO votes VALUES ('intl', ?, ?)").run(voter1, intlRoster[1]);
    db.prepare("INSERT INTO pending_votes VALUES ('jp', ?, ?, ?, NULL, ?, ?)")
      .run(voter2, "AABBCCDDEE", jpRoster[1], baseNow - 5000, baseNow + 60000);
    db.close();
  }

  // Load new plugin directly on top of the legacy DB
  const ctx = await createTestContext();
  t.after(() => ctx.dispose());
  const ongeki = makeOngekiJsonFixture();
  await ctx.load(kopPlugin, {
    outDir: dir,
    now: () => baseNow,
    fetchImpl: async url => {
      if (String(url).includes("/ongeki/")) {
        return { ok: true, status: 200, text: async () => JSON.stringify(ongeki) };
      }
      return { ok: false, status: 404, text: async () => "404" };
    },
  });

  // 1) Legacy user still sees their existing maimai JP & INTL picks (salt & votes preserved)
  const overview = (await ctx.command("/kop 竞猜", { userId: "legacy-u1" })).messages[0].text;
  assert.match(overview, /日服 · 竞猜中 · 1 票\n你的选择 #1 ＤＡＩ/);
  assert.match(overview, /国际服 · 竞猜中 · 1 票\n你的选择 #2 ＴＮＴ/);

  // 2) Legacy pending confirmation code for voter2 still succeeds after migration
  const confirmRes = (await ctx.command("/kop 竞猜 确认 日服 AABBCCDDEE", { userId: "legacy-u2" })).messages[0].text;
  assert.match(confirmRes, /日服 · 投票成功 · #2 ◇はいく/);

  // 3) New ONGEKI slot works on the migrated DB without touching maimai votes
  const ogkOpen = (await ctx.command("/kop 竞猜 开盘 音击 1 2 3 4 5 6 7 8 确认", ADMIN)).messages[0].text;
  assert.match(ogkOpen, /音击日服已开盘 · 8 席/);
  const ogkVotePre = (await ctx.command("/kop 竞猜 音击 #1", { userId: "legacy-u1" })).messages[0].text;
  const ogkVoteRes = (await ctx.command(`/kop 竞猜 ${confirmation(ogkVotePre)}`, { userId: "legacy-u1" })).messages[0].text;
  assert.match(ogkVoteRes, /音击日服 · 投票成功 · #1 ぷーま/);

  // 4) Verify SQLite schema integrity, preserved salt/checks, and all 5 slots present
  const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const saltRow = dbCheck.prepare("SELECT salt FROM settings WHERE id=1").get();
    assert.deepEqual(Buffer.from(saltRow.salt), legacySalt);
    assert.equal(dbCheck.prepare("SELECT slot FROM checks WHERE id=1").get().slot, 3);
    const regions = dbCheck.prepare("SELECT region FROM rounds ORDER BY region").all().map(r => r.region);
    assert.deepEqual(regions, ["chunithm:intl", "chunithm:jp", "intl", "jp", "ongeki:jp"]);
    assert.deepEqual(dbCheck.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(dbCheck.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    dbCheck.close();
  }
});

