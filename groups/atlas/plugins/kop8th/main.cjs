"use strict";

const { h } = require("@lxbot/plugin-sdk");
const { createPredictions, CLOSE_HELP, CONFIRM_HELP } = require("./predictions.cjs");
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
  cleanupOldImages,
  renderRankingPng,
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
  "/kop — 舞萌 DX 预选榜（日服前 10 + 国际服前 2，默认）",
  "/kop -j <N> -i <N> — 指定舞萌日服/国际服显示人数（1~20）",
  "/kop ogk [人数] — 音击 ONGEKI 预选榜（仅日服，默认前 10，1~20）",
  "  同义词：ogk / ongeki / 音击（支持 -n / -j 指定人数）",
  "/kop chuni [日服|国际服] [-j N] [-i N] — 中二 CHUNITHM 预选榜",
  "  同义词：chuni / chunithm / 中二（日服前 8 晋级，国际服前 2 晋级）",
  "  ※ 官网未公开免登录中二排名页时将显示官方状态与 CHUNITHM-NET 入口",
  "/kop 竞猜 — 查看舞萌冠军竞猜规则、票数与自己的选择",
  "/kop 竞猜 名单 — 查看日服与国际服名单",
  "/kop 竞猜 核验 — 从官网核对正式入选名单",
  "/kop 竞猜 日服 #1 或 /kop 竞猜 国际服 选手名",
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

function buildChunithmUnpublishedNotice(regions) {
  const showJp = regions.includes("jp");
  const showIntl = regions.includes("intl");
  const lines = [
    "🏆 KOP 8th · CHUNITHM（中二节奏）预选榜状态",
    "SEGA 官网目前尚未公开免登录的 CHUNITHM 预选排名页（官网实时排名页仅开放了舞萌 DX 与音击 ONGEKI）。",
    "• 线上预选期间：2026/12/4 07:00 ~ 2026/12/20 23:59 (JST)（LCQ 已取消）",
    "• 计分规则：课题 Course ① + ②（MASTER 共 6 曲）合计分数，同分按达成时间先后排名",
  ];
  if (showJp) {
    lines.push("• 日服分区：上位前 8 名晋级决赛（榜单上限 150 名）");
    lines.push(`  需登录日服 CHUNITHM-NET 查看：${GAME_CONFIG.chunithm.regions.jp.netUrl}`);
    lines.push(`  官网说明：${GAME_CONFIG.chunithm.regions.jp.infoUrl}`);
  }
  if (showIntl) {
    lines.push("• 国际服分区：上位前 2 名晋级决赛（榜单上限 50 名）");
    lines.push(`  需登录国际服 CHUNITHM-NET 查看：${GAME_CONFIG.chunithm.regions.intl.netUrl}`);
    lines.push(`  官网说明：${GAME_CONFIG.chunithm.regions.intl.infoUrl}`);
  }
  lines.push("待 SEGA 官网后续公开最终排名页（/kop8th/chunithm/ranking/）后，本指令将自动拉取并渲染榜单。");
  return lines.join("\n");
}

function apply(ctx, config = {}) {
  const logger = ctx.logger("kop8th");
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outDir = config.outDir || DEFAULT_OUT_DIR;
  const predictions = createPredictions({
    ctx, logger, outDir, fetchImpl, timeoutMs, now: config.now, loadFinalists: config.loadFinalists,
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
          return [
            h.text(buildChunithmUnpublishedNotice(parsed.regions)),
            h.button("查看舞萌榜", "switch", { payload: { game: "maimai" } }),
            h.button("查看音击榜", "switch", { payload: { game: "ongeki" } }),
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
      ];
    }

    // Default: maimai DX (keep exact legacy response shape: single h.image for backward compatibility)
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
    ];
  }

  ctx.on("button", async (event, session) => {
    if (event.id !== "switch") return;
    const game = event.payload && event.payload.game;
    if (!["maimai", "ongeki", "chunithm"].includes(game)) return;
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
    .action(async ({ session, options, args }) => {
      await predictions.start();
      if (args[0] === "竞猜") {
        if (options.help || options.jp !== undefined || options.intl !== undefined || options.count !== undefined) {
          return USAGE_TEXT;
        }
        try {
          return await predictions.command(session, args.slice(1));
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
  cleanupOldImages,
  renderRankingPng,
};
