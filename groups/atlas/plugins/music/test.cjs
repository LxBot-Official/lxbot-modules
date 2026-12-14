"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createTestContext } = require("@lxbot/plugin-sdk");
const musicPlugin = require("./main.cjs");
const {
  MAX_DOWNLOAD_BYTES,
  TrackUnavailableError,
  stripHtml,
  parseDurationSec,
  scoreBiliItem,
  parseSidx,
  isNeteaseTrialDuration,
  isNeteaseNotFoundUrl,
  looksLikeHtmlBuffer,
  prioritizeNeteaseTracks,
  createMusicClient,
} = require("./sources.cjs");
const {
  DEFAULT_DURATION_SEC,
  MAX_DURATION_SEC,
  selectAudioEncoding,
  selectAudioBitrate,
  transcodeToVoiceMp3,
  probeAudio,
  cleanupCacheDir,
  buildVoiceOutputPath,
} = require("./audio.cjs");

const FAKE_MP3 = Buffer.concat([
  Buffer.from("fffb9064", "hex"),
  Buffer.alloc(8192, 0x55),
]);

function makeTempDir(t, prefix = "music-test") {
  const base = fs.existsSync("/workspace") ? "/workspace/music" : "/tmp";
  const dir = path.join(base, `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeTranscoder(calls = [], { inputDurationSec = 180 } = {}) {
  return async ({ inputPath, outDir, trimOffsetSec, durationSec }) => {
    calls.push({
      inputPath,
      inputSize: fs.statSync(inputPath).size,
      trimOffsetSec,
      durationSec,
    });
    const outputPath = buildVoiceOutputPath(outDir);
    fs.writeFileSync(outputPath, FAKE_MP3);
    const available = Math.max(1, inputDurationSec - (trimOffsetSec || 0));
    return {
      outputPath,
      durationSec: Math.min(durationSec, available),
      sizeBytes: FAKE_MP3.length,
      inputDurationSec,
      bitrate: selectAudioBitrate(Math.min(durationSec, available)),
    };
  };
}

function makeJsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    async json() {
      return data;
    },
    async arrayBuffer() {
      const buf = Buffer.from(JSON.stringify(data));
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function makeBinaryResponse(buf, status = 200, extraHeaders = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "audio/mp4", ...extraHeaders }),
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function buildSidxBox({ version = 0, timescale = 1000, earliestPts = 0, firstOffset = 0, refs = [] }) {
  const headerSize = version === 0 ? 32 : 40;
  const totalSize = headerSize + refs.length * 12;
  const buf = Buffer.alloc(totalSize);
  buf.writeUInt32BE(totalSize, 0);
  buf.write("sidx", 4, 4, "ascii");
  buf.writeUInt8(version, 8);
  buf.writeUInt32BE(1, 12); // refId
  buf.writeUInt32BE(timescale, 16);
  let p = 20;
  if (version === 0) {
    buf.writeUInt32BE(earliestPts, p); p += 4;
    buf.writeUInt32BE(firstOffset, p); p += 4;
  } else {
    buf.writeBigUInt64BE(BigInt(earliestPts), p); p += 8;
    buf.writeBigUInt64BE(BigInt(firstOffset), p); p += 8;
  }
  buf.writeUInt16BE(0, p); p += 2;
  buf.writeUInt16BE(refs.length, p); p += 2;
  for (const ref of refs) {
    buf.writeUInt32BE(ref.size & 0x7fffffff, p); p += 4;
    buf.writeUInt32BE(ref.duration, p); p += 4;
    buf.writeUInt32BE(0x90000000, p); p += 4;
  }
  return buf;
}

function buildBiliFixture({ totalSeconds = 180, searchResultsByKeyword } = {}) {
  const segCount = Math.max(1, Math.ceil(totalSeconds / 15));
  const initChunk = Buffer.alloc(128, 0x11);
  const sidxBox = buildSidxBox({
    version: 0,
    timescale: 1000,
    refs: Array.from({ length: segCount }, () => ({ size: 12000, duration: 15000 })),
  });
  const headerPayload = Buffer.concat([initChunk, sidxBox]);
  const initEnd = initChunk.length - 1;
  const idxEnd = headerPayload.length - 1;

  const searchedKeywords = [];
  const searchRequests = [];
  const defaultResults = [
    { bvid: "BV1TEST00001", title: "【Hi-Res无损】<em class=\"keyword\">晴天</em> - 周杰伦", author: "VV音乐局", duration: "4:30", play: 3000000 },
    { bvid: "BV1TEST00002", title: "<em class=\"keyword\">晴天</em> 录音室版", author: "音乐无限", duration: "5:00", play: 1000000 },
    { bvid: "BV1TEST00003", title: "晴天 Live版", author: "现场菌", duration: "4:45", play: 500000 },
  ];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/x/frontend/finger/spi")) {
      return makeJsonResponse({ code: 0, data: { b_3: "test-b3", b_4: "test-b4" } });
    }
    if (u.includes("/x/web-interface/search/type")) {
      const parsedUrl = new URL(u);
      const keyword = parsedUrl.searchParams.get("keyword") || "";
      searchedKeywords.push(keyword);
      searchRequests.push({
        keyword,
        order: parsedUrl.searchParams.get("order"),
        tids: parsedUrl.searchParams.get("tids"),
        pageSize: parsedUrl.searchParams.get("page_size"),
      });
      const list = searchResultsByKeyword?.[keyword] || defaultResults;
      return makeJsonResponse({ code: 0, data: { result: list } });
    }
    if (u.includes("/x/web-interface/view")) {
      const bvid = new URL(u).searchParams.get("bvid");
      return makeJsonResponse({ code: 0, data: { bvid, cid: bvid === "BV1TEST00002" ? 2002 : 1001, duration: totalSeconds } });
    }
    if (u.includes("/x/player/playurl")) {
      return makeJsonResponse({
        code: 0,
        data: {
          dash: {
            audio: [
              {
                id: 30232,
                bandwidth: 128000,
                baseUrl: "https://cdn.example.com/audio.m4s",
                backupUrl: ["https://cdn2.example.com/audio.m4s"],
                SegmentBase: {
                  Initialization: `0-${initEnd}`,
                  indexRange: `${initEnd + 1}-${idxEnd}`,
                },
              },
            ],
          },
        },
      });
    }
    if (u.startsWith("https://cdn.example.com/audio.m4s")) {
      const range = init.headers?.Range || "";
      if (range === `bytes=0-${idxEnd}`) {
        return makeBinaryResponse(headerPayload, 206, { "content-range": `bytes 0-${idxEnd}/500000` });
      }
      const m = range.match(/^bytes=(\d+)-(\d+)$/);
      assert.ok(m, `expected Range header, got ${range}`);
      const len = Number(m[2]) - Number(m[1]) + 1;
      return makeBinaryResponse(Buffer.alloc(len, 0x22), 206, { "content-range": `bytes ${m[1]}-${m[2]}/500000` });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  return { mockFetch, searchedKeywords, searchRequests };
}

test("registers /点歌 command with aliases, description and middleware", async (t) => {
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin);

  assert.deepEqual(harness.getCommands(), [
    {
      name: "点歌",
      aliases: ["song", "music"],
      description: "点歌并发送语音气泡",
      permission: "all",
    },
  ]);
  assert.equal(harness.hasMiddleware(), true);
});

test("parses start time, source option, query intent, mention stripping, reply selection and bilibili scoring", () => {
  assert.equal(DEFAULT_DURATION_SEC, 600);
  assert.equal(MAX_DURATION_SEC, 600);
  assert.equal(MAX_DOWNLOAD_BYTES, 30 * 1024 * 1024);
  assert.equal(selectAudioBitrate(60), "96k");
  assert.equal(selectAudioBitrate(180), "96k");
  assert.equal(selectAudioBitrate(181), "64k");
  assert.equal(selectAudioBitrate(250), "64k");
  assert.equal(selectAudioBitrate(251), "48k");
  assert.equal(selectAudioBitrate(330), "48k");
  assert.equal(selectAudioBitrate(331), "32k");
  assert.equal(selectAudioBitrate(480), "32k");
  assert.equal(selectAudioBitrate(481), "24k");
  assert.equal(selectAudioBitrate(600), "24k");
  assert.deepEqual(selectAudioEncoding(180), { bitrate: "96k", channels: 2, sampleRate: 44100 });
  assert.deepEqual(selectAudioEncoding(300), { bitrate: "48k", channels: 2, sampleRate: 44100 });
  assert.deepEqual(selectAudioEncoding(420), { bitrate: "32k", channels: 1, sampleRate: 24000 });
  assert.deepEqual(selectAudioEncoding(590), { bitrate: "24k", channels: 1, sampleRate: 24000 });

  assert.equal(musicPlugin.parseStartTime(undefined), 0);
  assert.equal(musicPlugin.parseStartTime("45"), 45);
  assert.equal(musicPlugin.parseStartTime("45s"), 45);
  assert.equal(musicPlugin.parseStartTime("45秒"), 45);
  assert.equal(musicPlugin.parseStartTime("1:05"), 65);
  assert.equal(musicPlugin.parseStartTime("01:02:03"), 3723);
  assert.equal(musicPlugin.parseStartTime("1分5秒"), 65);
  assert.equal(musicPlugin.parseStartTime("2m"), 120);
  assert.equal(musicPlugin.parseStartTime("1:75"), null);
  assert.equal(musicPlugin.parseStartTime("abc"), null);
  assert.equal(musicPlugin.parseStartTime("-10"), null);

  assert.equal(musicPlugin.normalizeSourceOption(undefined), "auto");
  assert.equal(musicPlugin.normalizeSourceOption("B站"), "bili");
  assert.equal(musicPlugin.normalizeSourceOption("163"), "netease");
  assert.equal(musicPlugin.normalizeSourceOption("NetEase"), "netease");
  assert.equal(musicPlugin.normalizeSourceOption("wy"), "netease");
  assert.equal(musicPlugin.normalizeSourceOption("网易云"), "netease");
  assert.equal(musicPlugin.normalizeSourceOption("网易云音乐"), "netease");
  assert.equal(musicPlugin.normalizeSourceOption("Apple"), "itunes");
  assert.equal(musicPlugin.normalizeSourceOption("DEEZER"), "deezer");
  assert.equal(musicPlugin.normalizeSourceOption("unknown"), null);

  assert.equal(musicPlugin.sourceLabelToPref("网易云"), "netease");
  assert.equal(musicPlugin.sourceLabelToPref("NetEase"), "netease");
  assert.equal(musicPlugin.sourceLabelToPref("163"), "netease");
  assert.equal(musicPlugin.sourceLabelToPref("B站"), "bili");
  assert.equal(musicPlugin.sourceLabelToPref("Apple Music"), "itunes");
  assert.equal(musicPlugin.sourceLabelToPref("Deezer"), "deezer");

  // NetEase helper checks: trial detection, 404/HTML guard, free-version prioritization
  assert.equal(isNeteaseTrialDuration(30, 261), true);
  assert.equal(isNeteaseTrialDuration(45, 213), true);
  assert.equal(isNeteaseTrialDuration(210, 213), false);
  assert.equal(isNeteaseTrialDuration(40, 45), false);
  assert.equal(isNeteaseNotFoundUrl("https://music.163.com/404"), true);
  assert.equal(isNeteaseNotFoundUrl("http://m701.music.126.net/ok.mp3"), false);
  assert.equal(looksLikeHtmlBuffer(Buffer.from("<!DOCTYPE html><html>404</html>")), true);
  assert.equal(looksLikeHtmlBuffer(FAKE_MP3), false);

  const reordered = prioritizeNeteaseTracks([
    { id: "vip1", title: "Counting Stars", artist: "OneRepublic", durationSec: 257, fee: 1, isVip: true },
    { id: "remix", title: "Counting Stars (Remix)", artist: "DJ", durationSec: 200, fee: 0, isVip: false },
    { id: "free1", title: "Counting Stars", artist: "OneRepublic", durationSec: 257, fee: 8, isVip: false },
    { id: "free2", title: "Counting Stars", artist: "OneRepublic", durationSec: 257, fee: 8, isVip: false },
  ]);
  assert.deepEqual(
    reordered.map((x) => x.id),
    ["free1", "vip1", "remix", "free2"],
    "should promote exactly one free duplicate ahead of VIP to keep list diverse"
  );

  // parseListItemsFromText strips (VIP试听) tag as well as (试听)
  const parsedNeList = musicPlugin.parseListItemsFromText(
    "🎵 「测试」搜索结果（网易云）：\n1. 起风了 - 买辣椒也用券 [05:26]\n2. 夜に駆ける - YOASOBI [04:21] (VIP试听)"
  );
  assert.deepEqual(parsedNeList, [
    { index: 1, label: "起风了 - 买辣椒也用券" },
    { index: 2, label: "夜に駆ける - YOASOBI" },
  ]);

  assert.deepEqual(musicPlugin.parseQueryIntent("", {}), { mode: "help", keyword: "" });
  assert.deepEqual(musicPlugin.parseQueryIntent("帮助", {}), { mode: "help", keyword: "" });
  assert.deepEqual(musicPlugin.parseQueryIntent("列表 晴天", {}), { mode: "list", keyword: "晴天" });
  assert.deepEqual(musicPlugin.parseQueryIntent("list Lemon", {}), { mode: "list", keyword: "Lemon" });
  assert.deepEqual(musicPlugin.parseQueryIntent("晴天", { list: true }), { mode: "list", keyword: "晴天" });
  assert.deepEqual(musicPlugin.parseQueryIntent("列表", {}), { mode: "list_empty", keyword: "" });
  assert.deepEqual(musicPlugin.parseQueryIntent("晴天 周杰伦", {}), { mode: "play", keyword: "晴天 周杰伦" });

  // Mention stripping (including QQ reply auto-@ formats, multiple @, @昵称#代号, fullwidth, XML/CQ)
  assert.equal(musicPlugin.stripLeadingMentions("  2  "), "2");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖酱 2"), "2");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖 2"), "2");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖酱\u20052"), "2");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖酱 @测试君 2 -s 0:45"), "2 -s 0:45");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖酱#A4FB 2"), "2");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖酱(#A4FB) 2"), "2");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖酱 (#A4FB) 2"), "2");
  assert.equal(musicPlugin.stripLeadingMentions("@软糖酱 #A4FB 2"), "2");
  assert.equal(
    musicPlugin.stripLeadingMentions("@软糖酱2", [{ userId: "bot", nickname: "软糖酱", self: true }]),
    "2"
  );
  assert.equal(
    musicPlugin.stripLeadingMentions("@软糖酱2", [], ["软糖酱"]),
    "2"
  );
  assert.equal(musicPlugin.stripLeadingMentions("@Bot 2 -s 0:45"), "2 -s 0:45");
  assert.equal(
    musicPlugin.stripLeadingMentions("@小 助 手\u20052 -s 0:30 -d 20", [
      { userId: "bot1", memberNickname: "小 助 手", self: true },
    ]),
    "2 -s 0:30 -d 20"
  );
  assert.equal(musicPlugin.stripLeadingMentions("<@!123456> 3"), "3");
  assert.equal(musicPlugin.stripLeadingMentions('<at user_id="bot1"/> 2'), "2");
  assert.equal(musicPlugin.stripLeadingMentions("[CQ:at,qq=12345] 2"), "2");
  assert.equal(musicPlugin.stripLeadingMentions("＠点歌娘 1"), "1");
  assert.equal(musicPlugin.stripLeadingMentions("＠软糖酱\u3000２"), "２");

  // Reply selection parsing (including fullwidth digits)
  assert.deepEqual(musicPlugin.parseReplySelection("2"), {
    matched: true,
    index: 2,
    startSec: 0,
    durationSec: 600,
    full: false,
  });
  assert.deepEqual(musicPlugin.parseReplySelection("２"), {
    matched: true,
    index: 2,
    startSec: 0,
    durationSec: 600,
    full: false,
  });
  assert.deepEqual(musicPlugin.parseReplySelection("2 -s 0:45 -d 30"), {
    matched: true,
    index: 2,
    startSec: 45,
    durationSec: 30,
    full: false,
  });
  assert.deepEqual(musicPlugin.parseReplySelection("10 --start=1:05 --duration=120 -f"), {
    matched: true,
    index: 10,
    startSec: 65,
    durationSec: 120,
    full: true,
  });
  assert.equal(musicPlugin.parseReplySelection("0"), null);
  assert.equal(musicPlugin.parseReplySelection("11"), null);
  assert.equal(musicPlugin.parseReplySelection("666"), null);
  assert.equal(musicPlugin.parseReplySelection("2 个人觉得好听"), null);
  assert.equal(musicPlugin.parseReplySelection("/点歌 2"), null);
  assert.match(musicPlugin.parseReplySelection("2 -s bad").error, /起始时间格式不对/);
  assert.match(musicPlugin.parseReplySelection("2 -d 999").error, /5~600 秒/);

  assert.equal(stripHtml('<em class="keyword">晴天</em> &amp; &#39;周杰伦&#39;'), "晴天 & '周杰伦'");
  assert.equal(parseDurationSec("4:5"), 245);
  assert.equal(parseDurationSec("1:02:03"), 3723);

  // Surrogate-safe truncation
  const boldTitle = "🎵𝐇𝐢-𝐑𝐞𝐬无损音质晴天";
  const truncated = musicPlugin.formatTrackLabel({ title: boldTitle, artist: "" }, 6);
  assert.equal(Array.from(truncated).length, 6);
  assert.equal(/\uFFFD|[\uD800-\uDFFF]/.test(truncated.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false);

  const origScore = scoreBiliItem(
    { title: "【Hi-Res无损】《晴天》- 周杰伦 原唱", duration: "4:30", play: 2000000 },
    "晴天",
    0
  );
  const coverScore = scoreBiliItem(
    { title: "《晴天》女声版翻唱 吉他教学", duration: "4:30", play: 2000000 },
    "晴天",
    0
  );
  const loopScore = scoreBiliItem(
    { title: "《晴天》1小时循环合集", duration: "60:00", play: 2000000 },
    "晴天",
    0
  );
  assert.ok(origScore > coverScore);
  assert.ok(origScore > loopScore);

  // Japanese / English karaoke & instrumental penalty terms
  const jpOrig = scoreBiliItem(
    { title: "YOASOBI「アイドル」Official Music Video", duration: "3:45", play: 500000 },
    "アイドル",
    0
  );
  const jpNicoKara = scoreBiliItem(
    { title: "【ニコカラ】アイドル (off vocal) カラオケ", duration: "3:45", play: 500000 },
    "アイドル",
    0
  );
  const enKaraoke = scoreBiliItem(
    { title: "Shape of You (Karaoke Instrumental Version)", duration: "3:55", play: 500000 },
    "Shape of You",
    0
  );
  const enOrig = scoreBiliItem(
    { title: "Shape of You - Ed Sheeran", duration: "3:55", play: 500000 },
    "Shape of You",
    0
  );
  assert.ok(jpOrig > jpNicoKara, "ニコカラ/off vocal should be penalized");
  assert.ok(enOrig > enKaraoke, "karaoke/instrumental should be penalized");

  // Explicit karaoke query should not penalize ニコカラ / off vocal
  const nicoWhenAsked = scoreBiliItem(
    { title: "【ニコカラ】アイドル off vocal", duration: "3:45", play: 100000 },
    "アイドル ニコカラ off vocal",
    0
  );
  const nicoWhenNotAsked = scoreBiliItem(
    { title: "【ニコカラ】アイドル off vocal", duration: "3:45", play: 100000 },
    "アイドル",
    0
  );
  assert.ok(nicoWhenAsked > nicoWhenNotAsked);

  // Explicit piano query should not penalize piano cover
  const pianoWhenAsked = scoreBiliItem(
    { title: "《晴天》钢琴版", duration: "4:20", play: 100000 },
    "晴天 钢琴版",
    0
  );
  const pianoWhenNotAsked = scoreBiliItem(
    { title: "《晴天》钢琴版", duration: "4:20", play: 100000 },
    "晴天",
    0
  );
  assert.ok(pianoWhenAsked > pianoWhenNotAsked);

  // Play count dominates across partitions (e.g. official rhythm-game upload beats low-play music upload)
  const officialGameUpload = scoreBiliItem(
    {
      title: "「Xterfusion」by REDALiCE × t+pazolite | Arcaea Next Stage 主题曲",
      author: "韵律源点Arcaea",
      duration: "2:51",
      play: 2500000,
      typeid: "136",
    },
    "Xterfusion",
    0
  );
  const lowPlayMusicUpload = scoreBiliItem(
    {
      title: "【Hi-Res无损】Xterfusion 原版",
      author: "小搬运",
      duration: "2:51",
      play: 50000,
      typeid: "3",
    },
    "Xterfusion",
    0
  );
  assert.ok(
    officialGameUpload > lowPlayMusicUpload,
    "2.5M-play official rhythm-game upload should outrank 50k-play music-zone upload"
  );

  // Tag-only unrelated viral video & kichiku/livestream VODs are strongly demoted below real song
  const realSong = scoreBiliItem(
    {
      title: "YOASOBI 夜に駆ける Official Music Video",
      author: "Ayase-YOASOBI",
      duration: "4:36",
      play: 2000000,
      typeid: "193",
    },
    "夜に駆ける",
    0
  );
  const tagOnlyViral = scoreBiliItem(
    {
      title: "【中日歌词】YOASOBI《群青》超燃完整版",
      author: "音乐馆",
      duration: "4:08",
      play: 25000000,
      typeid: "193",
    },
    "夜に駆ける",
    0
  );
  const kichikuViral = scoreBiliItem(
    {
      title: "夜に駆ける 鬼畜调教全明星",
      author: "鬼畜区UP",
      duration: "3:30",
      play: 15000000,
      typeid: "22",
    },
    "夜に駆ける",
    0
  );
  const vodLong = scoreBiliItem(
    {
      title: "夜に駆ける 直播回放 歌单合集",
      author: "主播",
      duration: "45:00",
      play: 20000000,
      typeid: "29",
    },
    "夜に駆ける",
    0
  );
  assert.ok(realSong > tagOnlyViral, "tag-only unrelated video should be demoted below actual song");
  assert.ok(realSong > kichikuViral, "kichiku video should be demoted below actual song");
  assert.ok(realSong > vodLong, "overlong livestream VOD should be demoted below actual song");
});

test("parses ISO BMFF sidx boxes for v0 and v1 and safely rejects truncated data", () => {
  const v0 = buildSidxBox({
    version: 0,
    timescale: 1000,
    refs: [
      { size: 4000, duration: 5000 },
      { size: 5000, duration: 5000 },
    ],
  });
  const parsed0 = parseSidx(v0, 100);
  assert.ok(parsed0);
  assert.equal(parsed0.segments.length, 2);
  assert.equal(parsed0.segments[0].start, 0);
  assert.equal(parsed0.segments[0].duration, 5);
  assert.equal(parsed0.segments[0].byteStart, 100 + v0.length);
  assert.equal(parsed0.segments[0].byteEnd, 100 + v0.length + 4000 - 1);
  assert.equal(parsed0.segments[1].start, 5);
  assert.equal(parsed0.segments[1].byteStart, 100 + v0.length + 4000);

  const v1 = buildSidxBox({
    version: 1,
    timescale: 48000,
    earliestPts: 48000,
    refs: [{ size: 10000, duration: 48000 * 10 }],
  });
  const parsed1 = parseSidx(v1, 200);
  assert.ok(parsed1);
  assert.equal(parsed1.segments[0].start, 1);
  assert.equal(parsed1.segments[0].duration, 10);

  assert.equal(parseSidx(Buffer.from("not-sidx")), null);
  assert.equal(parseSidx(v0.subarray(0, 16), 0), null);
});

test("handles usage help and invalid option inputs gracefully", async (t) => {
  const outDir = makeTempDir(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, { outDir });

  const empty = await harness.command("/点歌");
  assert.equal(empty.messages[0].text, musicPlugin.USAGE_TEXT);
  assert.match(empty.messages[0].text, /完整曲目/);
  assert.match(empty.messages[0].text, /--source 163/);
  assert.match(empty.messages[0].text, /网易云/);
  assert.doesNotMatch(empty.messages[0].text, /默认约 58 秒/);

  const help = await harness.command("/点歌 帮助");
  assert.equal(help.messages[0].text, musicPlugin.USAGE_TEXT);

  const listEmpty = await harness.command("/点歌 列表");
  assert.match(listEmpty.messages[0].text, /加上想搜的歌名/);

  const badIndex = await harness.command("/点歌 晴天 -n 99");
  assert.match(badIndex.messages[0].text, /1 到 10/);

  const badStart = await harness.command("/点歌 晴天 -s abc");
  assert.match(badStart.messages[0].text, /起始时间格式不对/);

  const badDurHigh = await harness.command("/点歌 晴天 -d 601");
  assert.match(badDurHigh.messages[0].text, /5~600 秒/);

  const badDurLow = await harness.command("/点歌 晴天 -d 4");
  assert.match(badDurLow.messages[0].text, /5~600 秒/);

  const badSource = await harness.command("/点歌 晴天 --source invalid");
  assert.match(badSource.messages[0].text, /不支持的音源/);
});

test("full Bilibili flow defaults to full track (up to 600s) and supports list, -n/-s/-d/-f", async (t) => {
  const outDir = makeTempDir(t);
  const transcodeCalls = [];
  const { mockFetch, searchedKeywords, searchRequests } = buildBiliFixture({ totalSeconds: 180 });

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(transcodeCalls, { inputDurationSec: 180 }),
  });

  // 1. List mode
  const listRes = await harness.command("/点歌 列表 晴天");
  assert.equal(listRes.messages.length, 1);
  assert.match(listRes.messages[0].text, /「晴天」搜索结果（B站）/);
  assert.match(listRes.messages[0].text, /1\. .*晴天/);
  assert.match(listRes.messages[0].text, /2\. .*录音室版/);
  assert.match(listRes.messages[0].text, /直接引用回复序号/);
  assert.equal(searchedKeywords.length, 1);
  assert.equal(searchRequests[0].tids, null, "should search full-site without tids restriction");
  assert.equal(searchRequests[0].order, "click", "should sort by play count (order=click)");

  // 2. Select #2 with -s 1:05 -d 30 (hits search cache!)
  const pickRes = await harness.command("/点歌 晴天 -n 2 -s 1:05 -d 30");
  assert.equal(searchedKeywords.length, 1, "should reuse recent search cache for -n selection");
  assert.equal(pickRes.messages.length, 2);
  assert.match(pickRes.messages[0].text, /录音室版/);
  assert.match(pickRes.messages[0].text, /片段 01:05–01:35/);
  const audioEl = pickRes.messages[1].elements[0];
  assert.equal(audioEl.type, "audio");
  assert.equal(audioEl.attrs.voice, true);
  assert.ok(audioEl.attrs.path.startsWith(outDir));
  assert.ok(fs.existsSync(audioEl.attrs.path));
  assert.equal(transcodeCalls[0].durationSec, 30);
  // 65s sits inside segment 4 (start=60s), so trimOffsetSec should be 5s
  assert.equal(transcodeCalls[0].trimOffsetSec, 5);

  // Verify raw temp files were cleaned up
  const leftoverTmp = fs.readdirSync(outDir).filter((f) => f.startsWith("tmp-"));
  assert.deepEqual(leftoverTmp, []);

  // 3. Alias /song defaults to full track (durationSec = 600 cap -> full 03:00)
  const aliasRes = await harness.command("/song 晴天");
  assert.equal(aliasRes.messages.length, 2);
  assert.match(aliasRes.messages[0].text, /完整 03:00/);
  assert.equal(transcodeCalls[1].durationSec, 600);
  assert.equal(aliasRes.messages[1].elements[0].type, "audio");
  assert.equal(aliasRes.messages[1].elements[0].attrs.voice, true);

  // 4. Explicit --full and >60s custom -d 150
  const customLongRes = await harness.command("/点歌 晴天 -d 150");
  assert.equal(customLongRes.messages.length, 2);
  assert.equal(transcodeCalls[2].durationSec, 150);
  assert.match(customLongRes.messages[0].text, /片段 00:00–02:30 \/ 全长 03:00/);

  const fullFlagRes = await harness.command("/点歌 晴天 --full");
  assert.equal(fullFlagRes.messages.length, 2);
  assert.equal(transcodeCalls[3].durationSec, 600);
  assert.match(fullFlagRes.messages[0].text, /完整 03:00/);

  // 5. Out-of-range -n
  const tooHigh = await harness.command("/music 晴天 -n 5");
  assert.equal(tooHigh.messages.length, 1);
  assert.match(tooHigh.messages[0].text, /只搜到 3 首/);

  // 6. Out-of-range -s (> 180s)
  const tooLate = await harness.command("/点歌 晴天 -n 1 -s 4:00");
  assert.equal(tooLate.messages.length, 1);
  assert.match(tooLate.messages[0].text, /超出了歌曲全长/);
});

test("middleware handles reply-to-list number selection, @mention stripping, options, multi-list isolation and fallback", async (t) => {
  const outDir = makeTempDir(t);
  const transcodeCalls = [];
  let fakeNow = 1_700_000_000_000;

  const { mockFetch, searchedKeywords } = buildBiliFixture({
    totalSeconds: 180,
    searchResultsByKeyword: {
      晴天: [
        { bvid: "BV1TEST00001", title: "晴天 原唱", author: "周杰伦", duration: "4:30", play: 3000000 },
        { bvid: "BV1TEST00002", title: "晴天 录音室版", author: "音乐无限", duration: "5:00", play: 1000000 },
        { bvid: "BV1TEST00003", title: "晴天 Live版", author: "现场菌", duration: "4:45", play: 500000 },
      ],
      稻香: [
        { bvid: "BV1DAOX00001", title: "稻香 官方MV", author: "周杰伦", duration: "3:45", play: 2000000 },
        { bvid: "BV1DAOX00002", title: "稻香 现场版", author: "演唱会", duration: "4:00", play: 800000 },
      ],
    },
  });

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(transcodeCalls, { inputDurationSec: 180 }),
    now: () => fakeNow,
  });

  // Send list 1 ("晴天") -> createTestContext assigns messageId "test-msg-1"
  const list1 = await harness.command("/点歌 列表 晴天");
  assert.equal(list1.messages.length, 1);
  assert.equal(harness.sent.length, 1);
  const list1MsgId = "test-msg-1";
  const list1Text = list1.messages[0].text;

  // Reply "2" to list 1 by platformMessageId -> plays 2nd track full duration
  const pick2 = await harness.message("2", {
    replyTo: { platformMessageId: list1MsgId, self: true, text: list1Text },
  });
  assert.equal(pick2.consumed, true);
  assert.equal(pick2.passthrough, false);
  assert.equal(pick2.messages.length, 2);
  assert.match(pick2.messages[0].text, /晴天 录音室版/);
  assert.match(pick2.messages[0].text, /完整 03:00/);
  assert.equal(pick2.messages[1].elements[0].type, "audio");
  assert.equal(pick2.messages[1].elements[0].attrs.voice, true);
  assert.equal(transcodeCalls[0].durationSec, 600);
  assert.equal(searchedKeywords.length, 1, "should not re-search when picking from list cache");

  // Reply with leading @mention and "-s 0:30 -d 20"
  const pick2Trim = await harness.message("@点歌 小助手\u20052 -s 0:30 -d 20", {
    mentions: [{ userId: "bot", memberNickname: "点歌 小助手", self: true }],
    replyTo: { platformMessageId: list1MsgId, self: true },
  });
  assert.equal(pick2Trim.consumed, true);
  assert.equal(pick2Trim.passthrough, false);
  assert.equal(pick2Trim.messages.length, 2);
  assert.match(pick2Trim.messages[0].text, /晴天 录音室版/);
  assert.match(pick2Trim.messages[0].text, /片段 00:30–00:50/);
  assert.equal(pick2Trim.messages[1].elements[0].attrs.voice, true);
  assert.equal(transcodeCalls[1].durationSec, 20);
  assert.equal(transcodeCalls[1].trimOffsetSec, 0);

  // Send list 2 ("稻香") -> gets its own messageId
  const beforeList2Sent = harness.sent.length;
  const list2 = await harness.command("/点歌 列表 稻香");
  assert.equal(list2.messages.length, 1);
  const list2MsgId = `test-msg-${beforeList2Sent + 1}`;
  const list2Text = list2.messages[0].text;

  // Replying to OLD list 1 by messageId still picks from "晴天" rather than "稻香"
  const pickOldList = await harness.message("1", {
    replyTo: { platformMessageId: list1MsgId, self: true },
  });
  assert.equal(pickOldList.consumed, true);
  assert.match(pickOldList.messages[0].text, /晴天 原唱/);

  // Fallback by replyTo.text when platformMessageId is missing/unmatched
  const pickByTextFallback = await harness.message("2", {
    replyTo: { text: list2Text, self: true },
  });
  assert.equal(pickByTextFallback.consumed, true);
  assert.match(pickByTextFallback.messages[0].text, /稻香 现场版/);

  // Out-of-range index on list 2 (only 2 items)
  const outOfRange = await harness.message("5", {
    replyTo: { platformMessageId: list2MsgId, self: true },
  });
  assert.equal(outOfRange.consumed, true);
  assert.equal(outOfRange.messages.length, 1);
  assert.match(outOfRange.messages[0].text, /只有 2 首候选，请选择 1~2/);

  // Invalid -s syntax when replying to list
  const badReplyOpt = await harness.message("1 -s bad", {
    replyTo: { platformMessageId: list2MsgId, self: true },
  });
  assert.equal(badReplyOpt.consumed, true);
  assert.match(badReplyOpt.messages[0].text, /起始时间格式不对/);

  // Advance clock past 5-minute TTL -> friendly expiration error
  fakeNow += 5 * 60 * 1000 + 1000;
  const expiredReply = await harness.message("1", {
    replyTo: { platformMessageId: list2MsgId, self: true, text: list2Text },
  });
  assert.equal(expiredReply.consumed, true);
  assert.equal(expiredReply.messages.length, 1);
  assert.match(expiredReply.messages[0].text, /已过期/);
  assert.match(expiredReply.messages[0].text, /\/点歌 列表 稻香/);
});

test("middleware strictly passes through ordinary chat messages and non-list replies", async (t) => {
  const outDir = makeTempDir(t);
  const { mockFetch } = buildBiliFixture({ totalSeconds: 180 });
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(),
  });

  const listRes = await harness.command("/点歌 列表 晴天");
  const listText = listRes.messages[0].text;
  const listMsgId = "test-msg-1";

  // 1. Plain number without replyTo
  const plainNum = await harness.message("2");
  assert.equal(plainNum.consumed, false);
  assert.equal(plainNum.passthrough, true);
  assert.equal(plainNum.messages.length, 0);

  // 2. Number + flags without replyTo
  const plainNumOpt = await harness.message("2 -s 0:30 -d 20");
  assert.equal(plainNumOpt.consumed, false);
  assert.equal(plainNumOpt.passthrough, true);

  // 3. Reply to ordinary user message with "2"
  const replyOther = await harness.message("2", {
    replyTo: { platformMessageId: "user-msg-99", self: false, text: "今晚吃火锅还是烧烤？" },
  });
  assert.equal(replyOther.consumed, false);
  assert.equal(replyOther.passthrough, true);

  // 4. Reply to bot's non-list message (e.g., now-playing card) with "2"
  const replyNowPlaying = await harness.message("2", {
    replyTo: { platformMessageId: "bot-np-1", self: true, text: "🎵 晴天 - 周杰伦\n⏱️ 完整 04:30 · 来源: B站" },
  });
  assert.equal(replyNowPlaying.consumed, false);
  assert.equal(replyNowPlaying.passthrough, true);

  // 5. Reply to real music list with non-selection chat texts
  for (const text of ["谢谢", "666", "0", "11", "2 首都不错", "2 个人听", "/点歌 稻香"]) {
    const res = await harness.message(text, {
      replyTo: { platformMessageId: listMsgId, self: true, text: listText },
    });
    assert.equal(res.consumed, false, `should pass through "${text}"`);
    assert.equal(res.passthrough, true, `should pass through "${text}"`);
  }

  // 6. Reply to real music list with attached image
  const withImg = await harness.message("2", {
    images: [{ path: "/workspace/inbox/a.png" }],
    replyTo: { platformMessageId: listMsgId, self: true, text: listText },
  });
  assert.equal(withImg.consumed, false);
  assert.equal(withImg.passthrough, true);
});

test("middleware handles QQ quote-reply with @软糖酱 2, replyTo.self=false/undefined, mismatched messageId, hot reload & cold refetch", async (t) => {
  const outDir = makeTempDir(t, "music-qq-reply");
  const transcodeCalls = [];
  const specResults = [
    { bvid: "BV1SPEC00001", title: "[IIDX 31] ZAQUVA - Speculation", author: "Langley_D", duration: "2:01", play: 605134, typeid: "136" },
    { bvid: "BV1SPEC00002", title: "【偶像梦幻祭!!/ALKALOID】歌曲MV「You’re Speculation」", author: "为了修改词条", duration: "2:11", play: 138726, typeid: "193" },
    { bvid: "BV1SPEC00003", title: "Speculation 神曲", author: "音游人", duration: "2:05", play: 57496, typeid: "3" },
  ];

  const { mockFetch, searchedKeywords } = buildBiliFixture({
    totalSeconds: 131,
    searchResultsByKeyword: {
      Speculation: specResults,
    },
  });

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(transcodeCalls, { inputDurationSec: 131 }),
  });

  const listRes = await harness.command("/点歌 列表 Speculation");
  const listText = listRes.messages[0].text;
  assert.match(listText, /「Speculation」搜索结果（B站）/);
  assert.match(listText, /1\. \[IIDX 31\] ZAQUVA - Speculation/);
  assert.equal(searchedKeywords.length, 1);

  // Case 1: QQ quote-reply with "@软糖酱 2", self: false, completely different platformMessageId/refIdx
  const qqReplyFalse = await harness.message("@软糖酱 2", {
    mentions: [],
    replyTo: {
      platformMessageId: "qq-ref-idx-unrelated-1",
      refIdx: "REFIDX_123456",
      self: false,
      text: listText,
    },
  });
  assert.equal(qqReplyFalse.consumed, true, "@软糖酱 2 with replyTo.self=false must be consumed");
  assert.equal(qqReplyFalse.passthrough, false);
  assert.equal(qqReplyFalse.messages.length, 2);
  assert.match(qqReplyFalse.messages[0].text, /You’re Speculation/);
  assert.equal(qqReplyFalse.messages[1].elements[0].attrs.voice, true);
  assert.equal(searchedKeywords.length, 1, "should hit in-memory cache without re-searching");

  // Case 2: "@软糖 2", replyTo.self === undefined, multiple @ and @昵称#代号
  for (const variant of [
    "@软糖 2",
    "@软糖酱 @测试君 2",
    "@软糖酱#A4FB 2",
    "@软糖酱(#A4FB) 2",
    "@软糖酱 (#A4FB) 2 -s 0:10 -d 20",
  ]) {
    const res = await harness.message(variant, {
      replyTo: { platformMessageId: "qq-ref-unknown", text: listText },
    });
    assert.equal(res.consumed, true, `variant "${variant}" should be consumed`);
    assert.equal(res.passthrough, false);
    assert.equal(res.messages.length, 2);
    assert.match(res.messages[0].text, /You’re Speculation/);
  }

  // Case 3: Reload plugin in same outDir -> disk-persisted list-cache.json preserves cache
  const harness2 = await createTestContext();
  t.after(() => harness2.dispose());
  await harness2.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(transcodeCalls, { inputDurationSec: 131 }),
  });
  const afterReload = await harness2.message("@软糖酱 1", {
    replyTo: { platformMessageId: "qq-ref-after-reload", self: false, text: listText },
  });
  assert.equal(afterReload.consumed, true);
  assert.match(afterReload.messages[0].text, /ZAQUVA - Speculation/);
  assert.equal(searchedKeywords.length, 1, "persisted list-cache.json should serve reply without re-search");

  // Case 4: Cold start (brand new outDir, empty cache) quoting real list text -> refetches & plays exact track
  const coldDir = makeTempDir(t, "music-cold");
  const harnessCold = await createTestContext();
  t.after(() => harnessCold.dispose());
  await harnessCold.load(musicPlugin, {
    outDir: coldDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(transcodeCalls, { inputDurationSec: 131 }),
  });
  const coldReply = await harnessCold.message("@软糖酱 2", {
    replyTo: { platformMessageId: "qq-cold-ref", self: false, text: listText },
  });
  assert.equal(coldReply.consumed, true);
  assert.equal(coldReply.messages.length, 2);
  assert.match(coldReply.messages[0].text, /You’re Speculation/);
  assert.equal(searchedKeywords.length, 2, "cold cache should refetch keyword from quoted list header");
});

test("Bilibili full-site search uses order=click, retries on HTTP 412 HTML block, and falls back to totalrank if click is empty", async () => {
  const seenUrls = [];
  let spiCalls = 0;
  let searchCalls = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/x/frontend/finger/spi")) {
      spiCalls += 1;
      return makeJsonResponse({ code: 0, data: { b_3: `b3-${spiCalls}`, b_4: `b4-${spiCalls}` } });
    }
    if (u.includes("/x/web-interface/search/type")) {
      const parsed = new URL(u);
      seenUrls.push({
        order: parsed.searchParams.get("order"),
        tids: parsed.searchParams.get("tids"),
        keyword: parsed.searchParams.get("keyword"),
        cookie: init.headers?.Cookie || "",
      });
      searchCalls += 1;
      // 1st call returns HTTP 412 HTML anti-bot page -> should force-refresh buvid cookie and retry
      if (searchCalls === 1) {
        return {
          ok: false,
          status: 412,
          headers: new Headers({ "content-type": "text/html" }),
          async json() {
            throw new Error("not json");
          },
        };
      }
      // For "RareTrack": order=click returns empty -> should fall back to order=totalrank
      if (parsed.searchParams.get("keyword") === "RareTrack") {
        if (parsed.searchParams.get("order") === "click") {
          return makeJsonResponse({ code: 0, data: { result: [] } });
        }
        return makeJsonResponse({
          code: 0,
          data: {
            result: [
              { bvid: "BV1RARE00001", title: "RareTrack Official", author: "Artist", duration: "3:10", play: 12000, typeid: "136" },
            ],
          },
        });
      }
      return makeJsonResponse({
        code: 0,
        data: {
          result: [
            { bvid: "BV1LOW000001", title: "Xterfusion 翻唱", author: "音乐区UP", duration: "2:50", play: 30000, typeid: "31" },
            { bvid: "BV1TOP000001", title: "「Xterfusion」Official 主题曲", author: "韵律源点Arcaea", duration: "2:51", play: 2500000, typeid: "136" },
          ],
        },
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const client = createMusicClient({ fetchImpl: mockFetch });
  const xter = await client.searchBilibili("Xterfusion", { limit: 5 });
  assert.equal(spiCalls, 2, "HTTP 412 should trigger forceRefresh of buvid cookie");
  assert.equal(seenUrls[0].tids, null);
  assert.equal(seenUrls[0].order, "click");
  assert.equal(seenUrls[1].tids, null);
  assert.equal(seenUrls[1].order, "click");
  assert.match(seenUrls[1].cookie, /buvid3=b3-2/);
  assert.equal(xter[0].bvid, "BV1TOP000001", "high-play official upload should rank #1");

  const rare = await client.searchBilibili("RareTrack", { limit: 5 });
  assert.equal(rare.length, 1);
  assert.equal(rare[0].bvid, "BV1RARE00001");
  assert.equal(seenUrls.at(-2).order, "click");
  assert.equal(seenUrls.at(-1).order, "totalrank");
  assert.equal(seenUrls.at(-1).tids, null);
});

test("/点歌 <序号> quick picks from latest list without breaking numeric song titles or empty/expired cache", async (t) => {
  const outDir = makeTempDir(t);
  const transcodeCalls = [];
  let fakeNow = 1_700_000_000_000;

  const { mockFetch, searchedKeywords } = buildBiliFixture({
    totalSeconds: 180,
    searchResultsByKeyword: {
      "2": [{ bvid: "BV1SONG20001", title: "2 (Song Named Two)", author: "Artist2", duration: "3:00", play: 100000 }],
      "1973": [{ bvid: "BV1SONG19731", title: "1973 - James Blunt", author: "James Blunt", duration: "4:40", play: 800000 }],
      "2002年的第一场雪": [{ bvid: "BV1SONG20021", title: "2002年的第一场雪 - 刀郎", author: "刀郎", duration: "4:15", play: 900000 }],
      晴天: [
        { bvid: "BV1TEST00001", title: "晴天 原唱", author: "周杰伦", duration: "4:30", play: 3000000 },
        { bvid: "BV1TEST00002", title: "晴天 录音室版", author: "音乐无限", duration: "5:00", play: 1000000 },
      ],
    },
  });

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(transcodeCalls, { inputDurationSec: 180 }),
    now: () => fakeNow,
  });

  // 1. No list cache yet -> /点歌 2 searches normally for song "2"
  const noCacheRes = await harness.command("/点歌 2");
  assert.equal(noCacheRes.messages.length, 2);
  assert.match(noCacheRes.messages[0].text, /Song Named Two/);
  assert.deepEqual(searchedKeywords, ["2"]);

  // 2. Build a fresh list cache
  await harness.command("/点歌 列表 晴天");
  assert.deepEqual(searchedKeywords, ["2", "晴天"]);

  // 3. /点歌 2 picks #2 directly from latestList without searching
  const quickRes = await harness.command("/点歌 2 -s 0:45 -d 30");
  assert.equal(quickRes.messages.length, 2);
  assert.match(quickRes.messages[0].text, /晴天 录音室版/);
  assert.match(quickRes.messages[0].text, /片段 00:45–01:15/);
  assert.equal(quickRes.messages[1].elements[0].attrs.voice, true);
  assert.equal(searchedKeywords.length, 2, "quick pick should not trigger search");

  // 4. Out-of-range quick index (1~10 but > list length)
  const quickOut = await harness.command("/点歌 5");
  assert.equal(quickOut.messages.length, 1);
  assert.match(quickOut.messages[0].text, /只有 2 首候选，请选择 1~2/);

  // 5. Numeric song title outside 1~10 ("1973") and mixed title ("2002年的第一场雪") search normally
  const song1973 = await harness.command("/点歌 1973");
  assert.equal(song1973.messages.length, 2);
  assert.match(song1973.messages[0].text, /1973 - James Blunt/);
  assert.equal(searchedKeywords.at(-1), "1973");

  const song2002 = await harness.command("/点歌 2002年的第一场雪");
  assert.equal(song2002.messages.length, 2);
  assert.match(song2002.messages[0].text, /2002年的第一场雪/);
  assert.equal(searchedKeywords.at(-1), "2002年的第一场雪");

  // 6. After 5-minute TTL expires, /点歌 2 falls back to normal search
  fakeNow += 5 * 60 * 1000 + 1000;
  const expiredQuick = await harness.command("/点歌 2");
  assert.equal(expiredQuick.messages.length, 2);
  assert.match(expiredQuick.messages[0].text, /Song Named Two/);
  assert.equal(searchedKeywords.at(-1), "2");
});

test("list cache evicts oldest messageId entries beyond max size (20)", async (t) => {
  const outDir = makeTempDir(t);
  const { mockFetch } = buildBiliFixture({ totalSeconds: 180 });
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetch,
    transcoder: makeFakeTranscoder(),
    listCacheMaxSize: 3,
  });

  // Create 4 lists -> messageIds test-msg-1..4; test-msg-1 should be evicted from listByMessageId
  for (let i = 1; i <= 4; i++) {
    await harness.command(`/点歌 列表 歌${i}`);
  }

  // test-msg-2 is still cached -> should succeed
  const res2 = await harness.message("1", { replyTo: { platformMessageId: "test-msg-2", self: true } });
  assert.equal(res2.consumed, true);
  assert.equal(res2.messages.length, 2);

  // test-msg-1 was evicted (and no text provided) -> passes through
  const res1 = await harness.message("1", { replyTo: { platformMessageId: "test-msg-1", self: true } });
  assert.equal(res1.consumed, false);
  assert.equal(res1.passthrough, true);
});

test("falls back across candidate tracks and across sources (bili -> netease -> itunes -> deezer -> error)", async (t) => {
  const outDir = makeTempDir(t);

  // Case A: First track fails download, second track succeeds
  const clientA = {
    getSourceOrder: () => ["bili", "netease", "itunes"],
    searchBySource: async (src) => {
      if (src === "bili") {
        return [
          { source: "bili", sourceLabel: "B站", id: "BV_BAD", title: "坏音轨", artist: "A", durationSec: 200, isPreview: false },
          { source: "bili", sourceLabel: "B站", id: "BV_OK", title: "好音轨", artist: "B", durationSec: 210, isPreview: false },
        ];
      }
      return [];
    },
    downloadTrack: async (track, { tempDir }) => {
      if (track.id === "BV_BAD") throw new Error("CDN 403");
      const rawPath = path.join(tempDir, "tmp-ok.m4a");
      fs.writeFileSync(rawPath, FAKE_MP3);
      return { rawPath, trimOffsetSec: 0, totalDurationSec: 210, actualStartSec: 0, isPreview: false };
    },
  };

  const hA = await createTestContext();
  t.after(() => hA.dispose());
  await hA.load(musicPlugin, { outDir, client: clientA, transcoder: makeFakeTranscoder([], { inputDurationSec: 210 }) });
  const resA = await hA.command("/点歌 稻香");
  assert.equal(resA.messages.length, 2);
  assert.match(resA.messages[0].text, /好音轨/);
  assert.match(resA.messages[0].text, /完整 03:30/);
  assert.equal(resA.messages[1].elements[0].attrs.voice, true);

  // Case A2: Bili fails -> falls back to NetEase full track BEFORE 30s iTunes/Deezer
  const mockFetchAutoNetease = async (url) => {
    const u = String(url);
    if (u.includes("bilibili.com")) {
      return makeJsonResponse({ code: -412, message: "risk" }, 200);
    }
    if (u.includes("music.163.com/api/cloudsearch/pc")) {
      return makeJsonResponse({
        code: 200,
        result: {
          songs: [
            { id: 1330348068, name: "起风了", ar: [{ name: "买辣椒也用券" }], al: { name: "起风了" }, dt: 325900, fee: 8 },
          ],
        },
      });
    }
    if (u.includes("song/enhance/player/url/v1")) {
      return makeJsonResponse({
        code: 200,
        data: [
          { id: 1330348068, code: 200, url: "http://m801.music.126.net/qifengle.mp3", time: 325900, type: "mp3", freeTrialInfo: null },
        ],
      });
    }
    if (u.includes("m801.music.126.net/qifengle.mp3")) {
      return makeBinaryResponse(FAKE_MP3, 200, { "content-type": "audio/mpeg" });
    }
    throw new Error(`Unexpected URL (should not reach iTunes/Deezer): ${u}`);
  };
  const hA2 = await createTestContext();
  t.after(() => hA2.dispose());
  await hA2.load(musicPlugin, {
    outDir,
    client: createMusicClient({ fetchImpl: mockFetchAutoNetease }),
    transcoder: makeFakeTranscoder([], { inputDurationSec: 326 }),
  });
  const resA2 = await hA2.command("/点歌 起风了");
  assert.equal(resA2.messages.length, 2);
  assert.match(resA2.messages[0].text, /起风了 - 买辣椒也用券/);
  assert.match(resA2.messages[0].text, /完整 05:26 · 来源: 网易云/);
  assert.equal(resA2.messages[1].elements[0].attrs.voice, true);

  // Case B: Bili search errors & NetEase unplayable -> falls back cleanly to iTunes 30s preview
  const mockFetchItunes = async (url) => {
    const u = String(url);
    if (u.includes("bilibili.com")) {
      return makeJsonResponse({ code: -412, message: "risk" }, 200);
    }
    if (u.includes("music.163.com/api/cloudsearch/pc")) {
      return makeJsonResponse({
        code: 200,
        result: {
          songs: [{ id: 186016, name: "Lemon", ar: [{ name: "米津玄師" }], dt: 256000, fee: 0 }],
        },
      });
    }
    if (u.includes("song/enhance/player/url/v1")) {
      return makeJsonResponse({ code: 200, data: [{ id: 186016, code: -110, url: null, freeTrialInfo: null }] });
    }
    if (u.includes("song/media/outer/url")) {
      return {
        ok: true,
        status: 200,
        url: "https://music.163.com/404",
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        async arrayBuffer() {
          const b = Buffer.from("<!DOCTYPE html><html>404</html>");
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
      };
    }
    if (u.includes("itunes.apple.com/search")) {
      return makeJsonResponse({
        resultCount: 1,
        results: [
          {
            trackId: 12345,
            trackName: "Lemon",
            artistName: "米津玄師",
            collectionName: "Lemon - Single",
            trackTimeMillis: 256000,
            previewUrl: "https://audio-ssl.itunes.apple.com/preview.m4a",
          },
        ],
      });
    }
    if (u.includes("itunes.apple.com/preview.m4a")) {
      return makeBinaryResponse(Buffer.alloc(16384, 0x33), 200);
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const hB = await createTestContext();
  t.after(() => hB.dispose());
  await hB.load(musicPlugin, {
    outDir,
    client: createMusicClient({ fetchImpl: mockFetchItunes }),
    transcoder: async ({ outDir: dir }) => {
      const outputPath = buildVoiceOutputPath(dir);
      fs.writeFileSync(outputPath, FAKE_MP3);
      return { outputPath, durationSec: 30, sizeBytes: FAKE_MP3.length, inputDurationSec: 30 };
    },
  });
  const resB = await hB.command("/点歌 Lemon");
  assert.equal(resB.messages.length, 2);
  assert.match(resB.messages[0].text, /Lemon - 米津玄師/);
  assert.match(resB.messages[0].text, /30秒试听/);
  assert.match(resB.messages[0].text, /Apple Music/);
  assert.equal(resB.messages[1].elements[0].attrs.voice, true);

  // Case C: Bili, NetEase & iTunes empty -> Deezer fallback
  const mockFetchDeezer = async (url) => {
    const u = String(url);
    if (u.includes("bilibili.com")) return makeJsonResponse({ code: 0, data: { result: [] } });
    if (u.includes("music.163.com")) return makeJsonResponse({ code: 200, result: { songs: [] } });
    if (u.includes("itunes.apple.com")) return makeJsonResponse({ resultCount: 0, results: [] });
    if (u.includes("api.deezer.com/search")) {
      return makeJsonResponse({
        data: [
          {
            id: 99,
            title: "Faded",
            artist: { name: "Alan Walker" },
            duration: 212,
            preview: "https://cdns-preview.dzcdn.net/faded.mp3",
          },
        ],
      });
    }
    if (u.includes("dzcdn.net/faded.mp3")) {
      return makeBinaryResponse(Buffer.alloc(16384, 0x44), 200, { "content-type": "audio/mpeg" });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const hC = await createTestContext();
  t.after(() => hC.dispose());
  await hC.load(musicPlugin, {
    outDir,
    client: createMusicClient({ fetchImpl: mockFetchDeezer }),
    transcoder: makeFakeTranscoder([], { inputDurationSec: 30 }),
  });
  const resC = await hC.command("/点歌 Faded");
  assert.equal(resC.messages.length, 2);
  assert.match(resC.messages[0].text, /Faded - Alan Walker/);
  assert.match(resC.messages[0].text, /30秒试听/);
  assert.match(resC.messages[0].text, /Deezer/);
  assert.equal(resC.messages[1].elements[0].attrs.voice, true);

  // Case D: Nothing found across all sources
  const clientEmpty = {
    getSourceOrder: () => ["bili", "netease", "itunes", "deezer"],
    searchBySource: async () => [],
    downloadTrack: async () => {
      throw new Error("should not download");
    },
  };
  const hD = await createTestContext();
  t.after(() => hD.dispose());
  await hD.load(musicPlugin, { outDir, client: clientEmpty, transcoder: makeFakeTranscoder() });
  const resD = await hD.command("/点歌 完全不存在的一首歌xyz123");
  assert.equal(resD.messages.length, 1);
  assert.match(resD.messages[0].text, /没搜到/);
});

test("NetEase Cloud Music: search, full free track, VIP trial annotation, unplayable/404 handling, list & reply selection", async (t) => {
  const outDir = makeTempDir(t, "music-netease");
  const transcodeCalls = [];
  const searchCalls = [];

  const songsByQuery = {
    起风了: [
      { id: 1330348068, name: "起风了", ar: [{ name: "冯沁苑(买辣椒也用券)" }], al: { name: "起风了" }, dt: 325900, fee: 8 },
      { id: 1330348069, name: "起风了 (VIP版)", ar: [{ name: "周深" }], al: { name: "起风了" }, dt: 311000, fee: 1 },
    ],
    夜に駆ける: [
      { id: 1409311773, name: "夜に駆ける", ar: [{ name: "YOASOBI" }], al: { name: "夜に駆ける" }, dt: 261000, fee: 1 },
    ],
    外链试听: [
      { id: 990011, name: "外链试听曲", ar: [{ name: "测试歌手" }], al: { name: "专辑" }, dt: 240000, fee: 1 },
    ],
    晴天: [
      { id: 186016, name: "晴天", ar: [{ name: "周杰伦" }], al: { name: "叶惠美" }, dt: 269000, fee: 0 },
    ],
    外链404: [
      { id: 186017, name: "外链404曲", ar: [{ name: "测试" }], al: { name: "专辑" }, dt: 210000, fee: 0 },
    ],
    "Counting Stars": [
      { id: 26060065, name: "Counting Stars", ar: [{ name: "OneRepublic" }], al: { name: "Native" }, dt: 257000, fee: 1 },
      { id: 99990001, name: "Counting Stars (Remix)", ar: [{ name: "DJ Test" }], al: { name: "Remix" }, dt: 205000, fee: 0 },
      { id: 1824878724, name: "Counting Stars", ar: [{ name: "OneRepublic" }], al: { name: "Hits" }, dt: 257000, fee: 8 },
      { id: 186016, name: "晴天 (无版权测试项)", ar: [{ name: "周杰伦" }], al: { name: "叶惠美" }, dt: 269000, fee: 0 },
    ],
  };

  const mockFetchNetease = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("bilibili.com")) {
      throw new Error("should not call Bilibili when --source netease/163/wy/网易云 or NetEase list is used");
    }
    if (u.includes("music.163.com/api/cloudsearch/pc")) {
      const bodyStr = String(init.body || "");
      const keyword = new URLSearchParams(bodyStr).get("s") || "";
      searchCalls.push({ keyword, realIp: init.headers?.["X-Real-IP"], cookie: init.headers?.Cookie });
      return makeJsonResponse({
        code: 200,
        result: { songs: songsByQuery[keyword] || [] },
      });
    }
    if (u.includes("song/enhance/player/url/v1")) {
      const idsRaw = new URL(u).searchParams.get("ids") || "";
      const id = Number((idsRaw.match(/\d+/) || [0])[0]);
      if (id === 1330348068) {
        return makeJsonResponse({
          code: 200,
          data: [{ id, code: 200, url: "http://m801.music.126.net/full-qifengle.mp3", time: 325900, type: "mp3", freeTrialInfo: null }],
        });
      }
      if (id === 1824878724) {
        return makeJsonResponse({
          code: 200,
          data: [{ id, code: 200, url: "http://m801.music.126.net/full-counting.mp3", time: 257000, type: "mp3", freeTrialInfo: null }],
        });
      }
      if (id === 1409311773 || id === 26060065) {
        return makeJsonResponse({
          code: 200,
          data: [
            {
              id,
              code: 200,
              url: `http://m701.music.126.net/vip-${id}.mp3`,
              time: 30000,
              type: "mp3",
              freeTrialInfo: { fragmentType: -1, start: 0, end: 30 },
            },
          ],
        });
      }
      if (id === 990011 || id === 186017) {
        // player/url/v1 API fails -> triggers outer/url fallback
        return makeJsonResponse({ code: 500, message: "service busy" }, 500);
      }
      // 186016: real NetEase no-copyright response (code=404, url=null, cannotListenReason=1)
      return makeJsonResponse({
        code: 200,
        data: [{ id, code: 404, url: null, freeTrialInfo: null, freeTrialPrivilege: { cannotListenReason: 1 } }],
      });
    }
    if (u.includes("song/media/outer/url")) {
      const id = new URL(u).searchParams.get("id") || "";
      if (id.startsWith("990011")) {
        return makeBinaryResponse(FAKE_MP3, 200, { "content-type": "audio/mpeg" });
      }
      // 186016 -> redirected to /404 HTML page
      return {
        ok: true,
        status: 200,
        url: "https://music.163.com/404",
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        async arrayBuffer() {
          const b = Buffer.from("<!DOCTYPE html><html><title>404</title></html>");
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
      };
    }
    if (u.includes("music.126.net/")) {
      return makeBinaryResponse(FAKE_MP3, 200, { "content-type": "audio/mpeg" });
    }
    throw new Error(`Unexpected NetEase URL: ${u}`);
  };

  // Duration-aware fake transcoder: simulates actual probed duration for each NetEase fixture
  const durationByMarker = new Map();
  const dynamicTranscoder = async ({ inputPath, outDir: dir, trimOffsetSec, durationSec }) => {
    const inputDurationSec = durationByMarker.get("next") ?? 326;
    transcodeCalls.push({ inputPath, trimOffsetSec, durationSec, inputDurationSec });
    const outputPath = buildVoiceOutputPath(dir);
    fs.writeFileSync(outputPath, FAKE_MP3);
    const available = Math.max(1, inputDurationSec - (trimOffsetSec || 0));
    return {
      outputPath,
      durationSec: Math.min(durationSec, available),
      sizeBytes: FAKE_MP3.length,
      inputDurationSec,
      bitrate: selectAudioBitrate(Math.min(durationSec, available)),
    };
  };

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(musicPlugin, {
    outDir,
    fetchImpl: mockFetchNetease,
    transcoder: dynamicTranscoder,
  });

  // 1. Free full track via --source 163
  durationByMarker.set("next", 326);
  const fullRes = await harness.command("/点歌 起风了 --source 163");
  assert.equal(fullRes.messages.length, 2);
  assert.match(fullRes.messages[0].text, /起风了 - 冯沁苑/);
  assert.match(fullRes.messages[0].text, /完整 05:26 · 来源: 网易云/);
  assert.doesNotMatch(fullRes.messages[0].text, /试听/);
  assert.equal(fullRes.messages[1].elements[0].attrs.voice, true);
  assert.equal(searchCalls[0].realIp, "118.88.88.88");
  assert.equal(searchCalls[0].cookie, "");

  // 2. Trimmed free full track via --source netease -s 1:05 -d 30
  durationByMarker.set("next", 326);
  const trimRes = await harness.command("/点歌 起风了 --source netease -s 1:05 -d 30");
  assert.equal(trimRes.messages.length, 2);
  assert.match(trimRes.messages[0].text, /片段 01:05–01:35 \/ 全长 05:26 · 来源: 网易云/);
  assert.equal(transcodeCalls.at(-1).trimOffsetSec, 65);
  assert.equal(transcodeCalls.at(-1).durationSec, 30);

  // 3. VIP trial via freeTrialInfo using --source 网易云
  durationByMarker.set("next", 30);
  const vipRes = await harness.command("/点歌 夜に駆ける --source 网易云");
  assert.equal(vipRes.messages.length, 2);
  assert.match(vipRes.messages[0].text, /夜に駆ける - YOASOBI/);
  assert.match(vipRes.messages[0].text, /30秒试听（VIP 试听片段） \/ 全长 04:21 · 来源: 网易云/);
  assert.equal(vipRes.messages[1].elements[0].attrs.voice, true);

  // 4. VIP trial detected via probed duration fallback (outer/url without freeTrialInfo)
  durationByMarker.set("next", 30);
  const outerTrialRes = await harness.command("/点歌 外链试听 --source wy");
  assert.equal(outerTrialRes.messages.length, 2);
  assert.match(outerTrialRes.messages[0].text, /30秒试听（VIP 试听片段） \/ 全长 04:00 · 来源: 网易云/);

  // 5. Unplayable / no-copyright song returns friendly error instead of crashing
  const unavailDirect = await harness.command("/点歌 晴天 --source 163");
  assert.equal(unavailDirect.messages.length, 1);
  assert.match(unavailDirect.messages[0].text, /网易云暂无可用直链/);
  assert.match(unavailDirect.messages[0].text, /B 站/);

  const unavailIdx = await harness.command("/点歌 晴天 -n 1 --source 163");
  assert.equal(unavailIdx.messages.length, 1);
  assert.match(unavailIdx.messages[0].text, /网易云该曲暂无版权或无可用直链/);

  // 5b. outer/url redirect to /404 HTML page -> friendly TrackUnavailableError (no crash)
  const unavailOuter404 = await harness.command("/点歌 外链404 -n 1 --source 163");
  assert.equal(unavailOuter404.messages.length, 1);
  assert.match(unavailOuter404.messages[0].text, /返回 404|无直链/);

  // 6. List mode --source 163 promotes free version to #1, tags VIP item, persists to list-cache.json
  const listRes = await harness.command("/点歌 列表 Counting Stars --source 163");
  assert.equal(listRes.messages.length, 1);
  const listText = listRes.messages[0].text;
  assert.match(listText, /「Counting Stars」搜索结果（网易云）/);
  assert.match(listText, /1\. Counting Stars - OneRepublic \[04:17\]\n/);
  assert.match(listText, /2\. Counting Stars - OneRepublic \[04:17\] \(VIP试听\)/);

  const persisted = JSON.parse(fs.readFileSync(path.join(outDir, "list-cache.json"), "utf8"));
  const lastSaved = persisted.entries.at(-1);
  assert.equal(lastSaved.source, "netease");
  assert.equal(lastSaved.sourceLabel, "网易云");

  // 7. Quote-reply to NetEase list ("@软糖酱 2 -d 15") plays VIP trial with annotation
  durationByMarker.set("next", 30);
  const replyVip = await harness.message("@软糖酱 2 -d 15", {
    replyTo: { platformMessageId: "qq-unknown-id", self: false, text: listText },
  });
  assert.equal(replyVip.consumed, true);
  assert.equal(replyVip.messages.length, 2);
  assert.match(replyVip.messages[0].text, /15秒试听（VIP 试听片段） \/ 全长 04:17 · 来源: 网易云/);

  // 8. Quick pick /点歌 1 -s 0:30 -d 20 from latest NetEase list plays free full song segment
  durationByMarker.set("next", 257);
  const quickPick = await harness.command("/点歌 1 -s 0:30 -d 20");
  assert.equal(quickPick.messages.length, 2);
  assert.match(quickPick.messages[0].text, /片段 00:30–00:50 \/ 全长 04:17 · 来源: 网易云/);

  // 9. Quote-reply selecting unplayable item #4 gives friendly error
  const replyUnavail = await harness.message("4", {
    replyTo: { platformMessageId: "qq-unknown-id", self: false, text: listText },
  });
  assert.equal(replyUnavail.consumed, true);
  assert.equal(replyUnavail.messages.length, 1);
  assert.match(replyUnavail.messages[0].text, /网易云该曲暂无版权或无可用直链/);

  // 10. Cold-start refetch (empty cache) on NetEase list parses "网易云" -> calls NetEase, NOT Bilibili
  const coldDir = makeTempDir(t, "music-netease-cold");
  const harnessCold = await createTestContext();
  t.after(() => harnessCold.dispose());
  await harnessCold.load(musicPlugin, {
    outDir: coldDir,
    fetchImpl: mockFetchNetease,
    transcoder: dynamicTranscoder,
  });
  durationByMarker.set("next", 257);
  const coldReply = await harnessCold.message("@软糖酱 1", {
    replyTo: { platformMessageId: "qq-cold-ne", self: false, text: listText },
  });
  assert.equal(coldReply.consumed, true);
  assert.equal(coldReply.messages.length, 2);
  assert.match(coldReply.messages[0].text, /Counting Stars - OneRepublic/);
  assert.match(coldReply.messages[0].text, /完整 04:17 · 来源: 网易云/);
});

test("transcodeToVoiceMp3 chooses tiered bitrate/channels/sampleRate across durations to prevent oversized QQ voice", async (t) => {
  const outDir = makeTempDir(t, "music-bitrate");
  const dummyInput = path.join(outDir, "tmp-in.m4a");
  fs.writeFileSync(dummyInput, FAKE_MP3);

  const capturedFfmpegArgs = [];
  const makeMockExec = (duration) => async (bin, args) => {
    if (bin === "ffprobe") {
      return {
        stdout: JSON.stringify({
          format: { duration: String(duration), size: "100000" },
          streams: [{ codec_type: "audio", codec_name: "aac", sample_rate: "44100", channels: 2 }],
        }),
        stderr: "",
      };
    }
    capturedFfmpegArgs.push(args);
    const outPath = args[args.length - 1];
    fs.writeFileSync(outPath, FAKE_MP3);
    return { stdout: "", stderr: "" };
  };

  // 240s full track -> 64k stereo 44100, no artificial fade
  const longRes = await transcodeToVoiceMp3({
    inputPath: dummyInput,
    outDir,
    trimOffsetSec: 0,
    durationSec: 600,
    execFn: makeMockExec(240),
  });
  assert.equal(longRes.bitrate, "64k");
  const longArgs = capturedFfmpegArgs[0];
  assert.equal(longArgs[longArgs.indexOf("-b:a") + 1], "64k");
  assert.equal(longArgs[longArgs.indexOf("-ac") + 1], "2");
  assert.equal(longArgs[longArgs.indexOf("-ar") + 1], "44100");
  assert.equal(longArgs.includes("-af"), false, "untrimmed full track should preserve natural intro/outro");

  // 45s trimmed clip -> 96k stereo 44100, includes fade-in & fade-out
  const clipRes = await transcodeToVoiceMp3({
    inputPath: dummyInput,
    outDir,
    trimOffsetSec: 30,
    durationSec: 45,
    execFn: makeMockExec(240),
  });
  assert.equal(clipRes.bitrate, "96k");
  const clipArgs = capturedFfmpegArgs[1];
  assert.equal(clipArgs[clipArgs.indexOf("-b:a") + 1], "96k");
  assert.equal(clipArgs.includes("-af"), true);

  // 310s full track -> 48k stereo 44100
  const medLongRes = await transcodeToVoiceMp3({
    inputPath: dummyInput,
    outDir,
    trimOffsetSec: 0,
    durationSec: 600,
    execFn: makeMockExec(310),
  });
  assert.equal(medLongRes.bitrate, "48k");
  assert.equal(capturedFfmpegArgs[2][capturedFfmpegArgs[2].indexOf("-b:a") + 1], "48k");
  assert.equal(capturedFfmpegArgs[2][capturedFfmpegArgs[2].indexOf("-ac") + 1], "2");

  // 420s full track -> 32k mono 24000
  const veryLongRes = await transcodeToVoiceMp3({
    inputPath: dummyInput,
    outDir,
    trimOffsetSec: 0,
    durationSec: 600,
    execFn: makeMockExec(420),
  });
  assert.equal(veryLongRes.bitrate, "32k");
  assert.equal(capturedFfmpegArgs[3][capturedFfmpegArgs[3].indexOf("-b:a") + 1], "32k");
  assert.equal(capturedFfmpegArgs[3][capturedFfmpegArgs[3].indexOf("-ac") + 1], "1");
  assert.equal(capturedFfmpegArgs[3][capturedFfmpegArgs[3].indexOf("-ar") + 1], "24000");

  // 590s (~10min) full track -> 24k mono 24000 (~1.7 MiB instead of >4.5 MiB)
  const ultraLongRes = await transcodeToVoiceMp3({
    inputPath: dummyInput,
    outDir,
    trimOffsetSec: 0,
    durationSec: 600,
    execFn: makeMockExec(590),
  });
  assert.equal(ultraLongRes.bitrate, "24k");
  assert.equal(capturedFfmpegArgs[4][capturedFfmpegArgs[4].indexOf("-b:a") + 1], "24k");
  assert.equal(capturedFfmpegArgs[4][capturedFfmpegArgs[4].indexOf("-ac") + 1], "1");
  assert.equal(capturedFfmpegArgs[4][capturedFfmpegArgs[4].indexOf("-ar") + 1], "24000");
});

test("real ffmpeg transcoding & ffprobe verification with local sine audio fixture", async (t) => {
  const outDir = makeTempDir(t, "music-ffmpeg");
  const rawInput = path.join(outDir, "tmp-sine.m4a");
  execFileSync("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=7",
    "-c:a",
    "aac",
    rawInput,
  ]);

  const result = await transcodeToVoiceMp3({
    inputPath: rawInput,
    outDir,
    trimOffsetSec: 1,
    durationSec: 5,
  });

  assert.ok(result.outputPath.endsWith(".mp3"));
  assert.ok(result.sizeBytes > 10_000);
  assert.ok(result.durationSec >= 4.7 && result.durationSec <= 5.3, `unexpected duration ${result.durationSec}`);
  assert.equal(result.bitrate, "96k");

  const info = await probeAudio(result.outputPath);
  assert.equal(info.codec, "mp3");
  assert.equal(info.sampleRate, 44100);
  assert.equal(info.channels, 2);

  // Full untrimmed transcode (default durationSec=600) preserves full 7s audio
  const fullResult = await transcodeToVoiceMp3({
    inputPath: rawInput,
    outDir,
    trimOffsetSec: 0,
  });
  assert.ok(fullResult.durationSec >= 6.7 && fullResult.durationSec <= 7.3, `unexpected full duration ${fullResult.durationSec}`);
});

test("cleanupCacheDir keeps newest files & keepFile while removing expired and overflow files", (t) => {
  const dir = makeTempDir(t, "music-clean");
  const now = Date.now();

  const keepFile = path.join(dir, "music-keep.mp3");
  fs.writeFileSync(keepFile, "keep");

  const recentFiles = [];
  for (let i = 0; i < 6; i++) {
    const p = path.join(dir, `music-recent-${i}.mp3`);
    fs.writeFileSync(p, `recent-${i}`);
    const ts = (now - (6 - i) * 1000) / 1000;
    fs.utimesSync(p, ts, ts);
    recentFiles.push(p);
  }

  const oldFile = path.join(dir, "music-old.mp3");
  fs.writeFileSync(oldFile, "old");
  const oldTs = (now - 45 * 60 * 1000) / 1000;
  fs.utimesSync(oldFile, oldTs, oldTs);

  const staleTmp = path.join(dir, "tmp-stale.m4a");
  fs.writeFileSync(staleTmp, "tmp");
  const tmpTs = (now - 10 * 60 * 1000) / 1000;
  fs.utimesSync(staleTmp, tmpTs, tmpTs);

  const { removed } = cleanupCacheDir(dir, {
    maxFiles: 4,
    maxAgeMs: 30 * 60 * 1000,
    keepFile,
    nowMs: now,
  });

  assert.equal(fs.existsSync(keepFile), true);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(removed, 5);
  assert.equal(fs.existsSync(recentFiles[5]), true);
  assert.equal(fs.existsSync(recentFiles[4]), true);
  assert.equal(fs.existsSync(recentFiles[3]), true);
  assert.equal(fs.existsSync(recentFiles[0]), false);
});
