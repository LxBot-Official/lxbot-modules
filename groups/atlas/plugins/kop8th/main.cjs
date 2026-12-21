"use strict";

const { h } = require("@lxbot/plugin-sdk");
const { createPredictions, QUALIFYING_END, REGISTRATION_END, CLOSE_HELP, CONFIRM_HELP } = require("./predictions.cjs");
const {
  REGION_CONFIG,
  GAME_CONFIG,
  DEFAULT_TIMEOUT_MS,
  parseRankingJson,
  parseRankingHtml,
  parseRankingNuxtChunk,
  parseRankingData,
  buildRegionView,
  fetchRegionRanking,
  fetchAllRankings,
  fetchOngekiRanking,
  fetchChunithmRankings,
} = require("./fetcher.cjs");
const {
  DEFAULT_OUT_DIR,
  MAX_KEPT_FILES,
  buildRankingSvg,
  buildChunithmNoticeSvg,
  cleanupOldImages,
  renderRankingPng,
  renderChunithmNoticePng,
} = require("./renderer.cjs");

const MIN_LIMIT = 1;
const MAX_LIMIT = 20;
const DEFAULT_JP_LIMIT = REGION_CONFIG.jp.defaultLimit; // 10
const DEFAULT_INTL_LIMIT = REGION_CONFIG.intl.defaultLimit; // 2

const GAME_ALIASES = {
  maimai: "maimai",
  mai: "maimai",
  dx: "maimai",
  舞萌: "maimai",
  ongeki: "ongeki",
  ogk: "ongeki",
  音击: "ongeki",
  オンゲキ: "ongeki",
  chunithm: "chunithm",
  chuni: "chunithm",
  chu: "chunithm",
  中二: "chunithm",
  中二节奏: "chunithm",
  チュウニズム: "chunithm",
};

const USAGE_TEXT = [
  "🏆 KOP 8th 舞萌/音击/中二预选榜与冠军竞猜",
  "【预选榜】",
  "/kop [-j N] [-i N] — 舞萌 DX（默认日服 10 + 国际服 2）",
  "/kop ogk [人数] — 音击 ONGEKI（仅日服，同义词：音击）",
  "/kop chuni [日服|国际服] — 中二 CHUNITHM（同义词：中二）",
  "【冠军竞猜】",
  "/kop 竞猜 [音击|中二] — 查看规则、票数与自己的选择",
  "/kop 竞猜 名单 [音击|中二] — 查看各服候选名单",
  "/kop 竞猜 核验 [舞萌|音击|中二] — 核对官网正式名单",
  "/kop 竞猜 日服 #1 / 国际服 选手名",
  "/kop 竞猜 音击 #1 / 中二 日服 #1 / 中二 国际服 #1",
  "/kop 竞猜 确认 服名 确认码",
  CONFIRM_HELP,
  CLOSE_HELP,
  "别名：/kop8、/kop8th、/舞萌排名",
].join("\n");

function resolveGameToken(token) {
  const key = String(token ?? "").trim().toLowerCase();
  return GAME_ALIASES[key] || null;
}

function isJpToken(token) {
  const lower = String(token ?? "").trim().toLowerCase();
  return lower === "jp" || lower === "japan" || token === "日服" || token === "日本";
}

function isIntlToken(token) {
  const lower = String(token ?? "").trim().toLowerCase();
  return lower === "intl" || lower === "int" || lower === "itr" || token === "国际服" || token === "国际";
}

function parseCountOption(raw, label) {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, value: undefined };
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    return {
      ok: false,
      error: `${label}人数需为 ${MIN_LIMIT}~${MAX_LIMIT} 的整数（收到 "${text}"）。\n${USAGE_TEXT}`,
    };
  }
  const n = Number.parseInt(text, 10);
  if (!Number.isInteger(n) || n < MIN_LIMIT || n > MAX_LIMIT) {
    return {
      ok: false,
      error: `${label}人数需在 ${MIN_LIMIT}~${MAX_LIMIT} 之间（收到 ${n}）。\n${USAGE_TEXT}`,
    };
  }
  return { ok: true, value: n };
}

function parseCommandParams(options = {}, args = []) {
  if (options.help) {
    return { ok: true, help: true };
  }

  let game = "maimai";
  let gameSpecified = false;
  let jpRaw = options.jp;
  let intlRaw = options.intl;
  let countRaw = options.count;
  let regionFilter = null; // null = default all regions of the game; "jp" | "intl" for chunithm single-region view

  const positional = Array.isArray(args)
    ? args.map((x) => String(x ?? "").trim()).filter(Boolean)
    : [];

  for (let i = 0; i < positional.length; i++) {
    const token = positional[i];
    const lower = token.toLowerCase();
    if (lower === "help" || token === "帮助" || token === "用法" || token === "?") {
      return { ok: true, help: true };
    }
    const maybeGame = resolveGameToken(token);
    if (maybeGame && !gameSpecified && i === 0) {
      game = maybeGame;
      gameSpecified = true;
      continue;
    }
    if (isJpToken(token)) {
      if (i + 1 < positional.length && /^\d+$/.test(positional[i + 1])) {
        if (game === "chunithm") {
          regionFilter = regionFilter && regionFilter !== "jp" ? "both" : "jp";
        }
        jpRaw = positional[++i];
      } else if (game === "chunithm") {
        regionFilter = regionFilter && regionFilter !== "jp" ? "both" : "jp";
      } else if (game === "ongeki") {
        // ONGEKI is JP-only; tolerate "/kop ogk 日服" gracefully
      } else if (i + 1 < positional.length) {
        jpRaw = positional[++i];
      } else {
        return {
          ok: false,
          error: `请提供日服显示人数（1~20），或使用 /kop -j <人数>。\n${USAGE_TEXT}`,
        };
      }
      continue;
    }
    if (isIntlToken(token)) {
      if (game === "ongeki") {
        return {
          ok: false,
          error: "KOP 8th 音击（ONGEKI）部门官方仅开放日服分区，无国际服榜单。\n请使用 /kop ogk [人数] 查看日服预选榜。",
        };
      }
      if (i + 1 < positional.length && /^\d+$/.test(positional[i + 1])) {
        if (game === "chunithm") {
          regionFilter = regionFilter && regionFilter !== "intl" ? "both" : "intl";
        }
        intlRaw = positional[++i];
      } else if (game === "chunithm") {
        regionFilter = regionFilter && regionFilter !== "intl" ? "both" : "intl";
      } else if (i + 1 < positional.length) {
        intlRaw = positional[++i];
      } else {
        return {
          ok: false,
          error: `请提供国际服显示人数（1~20），或使用 /kop -i <人数>。\n${USAGE_TEXT}`,
        };
      }
      continue;
    }
    if (/^\d+$/.test(token) && (game === "ongeki" || (game === "chunithm" && regionFilter))) {
      if (game === "ongeki") {
        countRaw = token;
      } else if (regionFilter === "jp") {
        jpRaw = token;
      } else if (regionFilter === "intl") {
        intlRaw = token;
      }
      continue;
    }
    return {
      ok: false,
      error: `无法识别的参数 "${token}"。\n${USAGE_TEXT}`,
    };
  }

  if (game === "ongeki") {
    if (intlRaw !== undefined && intlRaw !== null && intlRaw !== "") {
      return {
        ok: false,
        error: "KOP 8th 音击（ONGEKI）部门官方仅开放日服分区，不支持 -i / --intl 参数。\n请使用 /kop ogk [人数] 或 /kop ogk -n <人数>。",
      };
    }
    const effectiveRaw = countRaw !== undefined && countRaw !== null && countRaw !== "" ? countRaw : jpRaw;
    const check = parseCountOption(effectiveRaw, "音击日服");
    if (!check.ok) return check;
    const limit = check.value ?? GAME_CONFIG.ongeki.regions.jp.defaultLimit;
    return {
      ok: true,
      help: false,
      game: "ongeki",
      jpLimit: limit,
      intlLimit: 0,
      regions: ["jp"],
    };
  }

  if (game === "chunithm") {
    if (countRaw !== undefined && countRaw !== null && countRaw !== "") {
      if (regionFilter === "intl") {
        intlRaw = countRaw;
      } else {
        jpRaw = countRaw;
      }
    }
    const jpCheck = parseCountOption(jpRaw, "中二日服");
    if (!jpCheck.ok) return jpCheck;
    const intlCheck = parseCountOption(intlRaw, "中二国际服");
    if (!intlCheck.ok) return intlCheck;

    const regions = regionFilter === "jp" || regionFilter === "intl"
      ? [regionFilter]
      : ["jp", "intl"];

    return {
      ok: true,
      help: false,
      game: "chunithm",
      jpLimit: jpCheck.value ?? GAME_CONFIG.chunithm.regions.jp.defaultLimit,
      intlLimit: intlCheck.value ?? GAME_CONFIG.chunithm.regions.intl.defaultLimit,
      regions,
    };
  }

  // Default: maimai
  if (countRaw !== undefined && countRaw !== null && countRaw !== "" && (jpRaw === undefined || jpRaw === null || jpRaw === "")) {
    jpRaw = countRaw;
  }
  const jpCheck = parseCountOption(jpRaw, "日服");
  if (!jpCheck.ok) return jpCheck;

  const intlCheck = parseCountOption(intlRaw, "国际服");
  if (!intlCheck.ok) return intlCheck;

  return {
    ok: true,
    help: false,
    game: "maimai",
    jpLimit: jpCheck.value ?? DEFAULT_JP_LIMIT,
    intlLimit: intlCheck.value ?? DEFAULT_INTL_LIMIT,
    regions: ["jp", "intl"],
  };
}

function buildChunithmUnpublishedNotice(regions = ["jp", "intl"], nowMs = Date.now()) {
  const showJp = regions.includes("jp");
  const showIntl = regions.includes("intl");
  const qualifyingEnded = nowMs >= QUALIFYING_END;
  const lines = [
    "🏆 KOP 8th · CHUNITHM（中二节奏）预选榜状态",
    qualifyingEnded
      ? "线上预选已于 12/20 23:59 JST 结束，SEGA 官网暂未公开免登录最终排名页。"
      : "线上预选进行中（至 12/20 23:59 JST），SEGA 官网暂未公开免登录排名页。",
    "• 课题 Course ①+② MASTER 共 6 曲（满分 6,060,000），同分先达者优先；LCQ 已取消",
  ];
  if (showJp) {
    const jpExtra = nowMs < REGISTRATION_END ? "，决赛确认表单至 12/21 23:59 JST" : "";
    lines.push(`• 日服前 8 晋级（榜上限 150${jpExtra}），需登录日服 CHUNITHM-NET 查看`);
  }
  if (showIntl) {
    lines.push("• 国际服前 2 晋级（榜上限 50），需经国际服官网（chunithm.sega.com）登录后查看");
  }
  lines.push("待 SEGA 官网公开最终榜或决赛名单后，/kop chuni 与 /kop 竞猜 中二 将自动拉取。");
  return lines.join("\n");
}

function apply(ctx, config = {}) {
  const logger = ctx.logger("kop8th");
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outDir = config.outDir || DEFAULT_OUT_DIR;
  const nowFn = config.now || Date.now;
  const predictions = createPredictions({
    ctx, logger, outDir, fetchImpl, timeoutMs, now: nowFn, loadFinalists: config.loadFinalists,
  });

  async function runRankingQuery(parsed, signal) {
    if (parsed.game === "ongeki") {
      const rankings = await fetchOngekiRanking({
        limit: parsed.jpLimit,
        fetchImpl,
        timeoutMs,
        signal,
      });
      if (rankings.jp.error) {
        return [
          "暂时无法拉取 KOP 8th 音击（ONGEKI）官方预选榜，请稍后重试。",
          `• 音击日服：${rankings.jp.error}`,
        ].join("\n");
      }
      const rendered = await renderRankingPng(rankings, { outDir });
      return [
        h.image(rendered.outputPath, "KOP 8th ONGEKI 预选榜"),
        h.button("舞萌 DX", "switch", { payload: { game: "maimai" } }),
        h.button("中二 CHUNITHM", "switch", { payload: { game: "chunithm" } }),
        h.button("音击竞猜", "guess", { payload: { game: "ongeki" } }),
      ];
    }

    if (parsed.game === "chunithm") {
      const rankings = await fetchChunithmRankings({
        regions: parsed.regions,
        jpLimit: parsed.jpLimit,
        intlLimit: parsed.intlLimit,
        fetchImpl,
        timeoutMs,
        signal,
      });
      const activeSections = parsed.regions.map((r) => rankings[r]).filter(Boolean);
      const allFailed = activeSections.every((s) => Boolean(s.error));
      if (allFailed) {
        const allUnpublished = activeSections.every((s) => s.errorCode === "UNPUBLISHED");
        if (allUnpublished) {
          const rendered = await renderChunithmNoticePng(
            { regions: parsed.regions, now: nowFn() },
            { outDir },
          );
          const links = [];
          if (parsed.regions.includes("jp")) {
            links.push(h.link("日服官网", GAME_CONFIG.chunithm.regions.jp.infoUrl, { newRow: true }));
          }
          if (parsed.regions.includes("intl")) {
            links.push(h.link("国际服官网", GAME_CONFIG.chunithm.regions.intl.infoUrl, {
              newRow: links.length === 0,
            }));
          }
          return [
            h.image(rendered.outputPath, "KOP 8th CHUNITHM 预选榜状态"),
            h.button("舞萌 DX", "switch", { payload: { game: "maimai" } }),
            h.button("音击 ONGEKI", "switch", { payload: { game: "ongeki" } }),
            h.button("中二竞猜", "guess", { payload: { game: "chunithm" } }),
            ...links,
          ];
        }
        const details = activeSections.map((s) => `• ${s.label}：${s.error}`);
        return [
          "暂时无法拉取 KOP 8th CHUNITHM（中二节奏）官方预选榜，请稍后重试。",
          ...details,
        ].join("\n");
      }
      const rendered = await renderRankingPng(rankings, { outDir });
      return [
        h.image(rendered.outputPath, "KOP 8th CHUNITHM 预选榜"),
        h.button("舞萌 DX", "switch", { payload: { game: "maimai" } }),
        h.button("音击 ONGEKI", "switch", { payload: { game: "ongeki" } }),
        h.button("中二竞猜", "guess", { payload: { game: "chunithm" } }),
      ];
    }

    // Default: maimai DX
    const rankings = await fetchAllRankings({
      jpLimit: parsed.jpLimit,
      intlLimit: parsed.intlLimit,
      fetchImpl,
      timeoutMs,
      signal,
    });

    if (rankings.jp.error && rankings.intl.error) {
      return [
        "暂时无法拉取 KOP 8th 官方预选榜，请稍后重试。",
        `• 日服：${rankings.jp.error}`,
        `• 国际服：${rankings.intl.error}`,
      ].join("\n");
    }

    const rendered = await renderRankingPng(rankings, { outDir });
    return [
      h.image(rendered.outputPath, "KOP 8th maimai DX 预选榜"),
      h.button("音击 ONGEKI", "switch", { payload: { game: "ongeki" } }),
      h.button("中二 CHUNITHM", "switch", { payload: { game: "chunithm" } }),
      h.button("舞萌竞猜", "guess", { payload: { game: "maimai" } }),
    ];
  }

  ctx.on("button", async (event, session) => {
    const game = event.payload && event.payload.game;
    if (!["maimai", "ongeki", "chunithm"].includes(game)) return;
    if (event.id === "guess") {
      await predictions.start();
      try {
        return await predictions.command(session, game === "maimai" ? [] : [game]);
      } catch (err) {
        logger.error("KOP 8th prediction button failed:", err?.code || err);
        return "暂时无法读写竞猜数据，请稍后用 /kop 竞猜 查看状态。";
      }
    }
    if (event.id !== "switch") return;
    const parsed = parseCommandParams({}, game === "maimai" ? [] : [game]);
    if (!parsed.ok || parsed.help) return;
    try {
      return await runRankingQuery(parsed, session && session.signal);
    } catch (err) {
      logger.error("Failed to handle KOP 8th button callback:", err);
      const detail = err && err.message ? err.message : String(err);
      return `生成 KOP 8th 预选榜图片失败：${detail}`;
    }
  });

  ctx
    .command("kop", "KOP 8th 舞萌/音击/中二预选榜", { permission: "all" })
    .alias("kop8", "kop8th", "舞萌排名")
    .option("jp", "-j --jp <count:string>", {
      description: "日服显示人数 (1-20，默认 10)",
    })
    .option("intl", "-i --intl <count:string>", {
      description: "国际服显示人数 (1-20，默认 2)",
    })
    .option("count", "-n --limit <count:string>", {
      description: "单分区显示人数 (1-20)",
    })
    .option("help", "-h --help", {
      description: "查看指令用法",
    })
    .usage(USAGE_TEXT)
    .example("/kop")
    .example("/kop ogk 12")
    .example("/kop chuni")
    .example("/kop -j 15 -i 5")
    .example("/kop 竞猜 名单")
    .example("/kop 竞猜 音击")
    .example("/kop 竞猜 中二")
    .action(async ({ session, options, args }) => {
      await predictions.start();
      const leadingGameForGuess =
        args.length >= 2 && args[1] === "竞猜" ? resolveGameToken(args[0]) : null;
      if (args[0] === "竞猜" || leadingGameForGuess) {
        if (options.help || options.jp !== undefined || options.intl !== undefined || options.count !== undefined) {
          return USAGE_TEXT;
        }
        const predArgs = leadingGameForGuess ? [args[0], ...args.slice(2)] : args.slice(1);
        try {
          return await predictions.command(session, predArgs);
        } catch (error) {
          logger.error("KOP 8th prediction failed", error?.code || "unknown");
          return "暂时无法读写竞猜数据，请稍后用 /kop 竞猜 查看状态。";
        }
      }
      const parsed = parseCommandParams(options, args);
      if (!parsed.ok) {
        return parsed.error;
      }
      if (parsed.help) {
        return USAGE_TEXT;
      }

      try {
        return await runRankingQuery(parsed, session && session.signal);
      } catch (err) {
        logger.error("Failed to generate KOP 8th ranking image:", err);
        const detail = err && err.message ? err.message : String(err);
        return `生成 KOP 8th 预选榜图片失败：${detail}`;
      }
    });
}

module.exports = {
  name: "kop8th",
  apply,
  USAGE_TEXT,
  MIN_LIMIT,
  MAX_LIMIT,
  DEFAULT_JP_LIMIT,
  DEFAULT_INTL_LIMIT,
  GAME_ALIASES,
  parseCommandParams,
  buildChunithmUnpublishedNotice,
  parseRankingJson,
  parseRankingHtml,
  parseRankingNuxtChunk,
  parseRankingData,
  buildRegionView,
  fetchRegionRanking,
  fetchAllRankings,
  fetchOngekiRanking,
  fetchChunithmRankings,
  buildRankingSvg,
  buildChunithmNoticeSvg,
  cleanupOldImages,
  renderRankingPng,
  renderChunithmNoticePng,
};
