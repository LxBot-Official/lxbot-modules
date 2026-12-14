"use strict";

const { h } = require("@lxbot/plugin-sdk");
const { createPredictions, CLOSE_HELP, CONFIRM_HELP } = require("./predictions.cjs");
const {
  REGION_CONFIG,
  DEFAULT_TIMEOUT_MS,
  parseRankingJson,
  parseRankingHtml,
  parseRankingData,
  buildRegionView,
  fetchRegionRanking,
  fetchAllRankings,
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

const USAGE_TEXT = [
  "🏆 KOP 8th maimai DX 预选榜与冠军竞猜",
  "/kop — 查看日服前 10 名 + 国际服前 2 名（默认）",
  "/kop -j <N> — 指定日服显示人数（1~20，默认 10）",
  "/kop -i <N> — 指定国际服显示人数（1~20，默认 2）",
  "示例：/kop -j 15 -i 5  或  /kop --jp 12 --intl 4",
  "/kop 竞猜 — 查看规则、票数和自己的选择",
  "/kop 竞猜 名单 — 查看日服与国际服名单",
  "/kop 竞猜 核验 — 从官网核对正式入选名单",
  "/kop 竞猜 日服 #1 或 /kop 竞猜 国际服 选手名",
  "/kop 竞猜 确认 服名 确认码",
  CONFIRM_HELP,
  CLOSE_HELP,
  "别名：/kop8、/kop8th、/舞萌排名",
].join("\n");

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

  let jpRaw = options.jp;
  let intlRaw = options.intl;

  const positional = Array.isArray(args)
    ? args.map((x) => String(x ?? "").trim()).filter(Boolean)
    : [];

  for (let i = 0; i < positional.length; i++) {
    const token = positional[i];
    const lower = token.toLowerCase();
    if (lower === "help" || token === "帮助" || token === "用法" || token === "?") {
      return { ok: true, help: true };
    }
    if ((lower === "jp" || token === "日服") && i + 1 < positional.length) {
      jpRaw = positional[++i];
      continue;
    }
    if ((lower === "intl" || lower === "int" || token === "国际服") && i + 1 < positional.length) {
      intlRaw = positional[++i];
      continue;
    }
    return {
      ok: false,
      error: `无法识别的参数 "${token}"。\n${USAGE_TEXT}`,
    };
  }

  const jpCheck = parseCountOption(jpRaw, "日服");
  if (!jpCheck.ok) return jpCheck;

  const intlCheck = parseCountOption(intlRaw, "国际服");
  if (!intlCheck.ok) return intlCheck;

  return {
    ok: true,
    help: false,
    jpLimit: jpCheck.value ?? DEFAULT_JP_LIMIT,
    intlLimit: intlCheck.value ?? DEFAULT_INTL_LIMIT,
  };
}

function apply(ctx, config = {}) {
  const logger = ctx.logger("kop8th");
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outDir = config.outDir || DEFAULT_OUT_DIR;
  const predictions = createPredictions({
    ctx, logger, outDir, fetchImpl, timeoutMs, now: config.now, loadFinalists: config.loadFinalists,
  });

  ctx
    .command("kop", "KOP 8th 舞萌预选榜与冠军竞猜", { permission: "all" })
    .alias("kop8", "kop8th", "舞萌排名")
    .option("jp", "-j --jp <count:string>", {
      description: "日服显示人数 (1-20，默认 10)",
    })
    .option("intl", "-i --intl <count:string>", {
      description: "国际服显示人数 (1-20，默认 2)",
    })
    .option("help", "-h --help", {
      description: "查看指令用法",
    })
    .usage(USAGE_TEXT)
    .example("/kop")
    .example("/kop -j 15 -i 5")
    .example("/kop 竞猜 名单")
    .action(async ({ session, options, args }) => {
      await predictions.start();
      if (args[0] === "竞猜") {
        if (options.help || options.jp !== undefined || options.intl !== undefined) return USAGE_TEXT;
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
        const rankings = await fetchAllRankings({
          jpLimit: parsed.jpLimit,
          intlLimit: parsed.intlLimit,
          fetchImpl,
          timeoutMs,
          signal: session && session.signal,
        });

        if (rankings.jp.error && rankings.intl.error) {
          return [
            "暂时无法拉取 KOP 8th 官方预选榜，请稍后重试。",
            `• 日服：${rankings.jp.error}`,
            `• 国际服：${rankings.intl.error}`,
          ].join("\n");
        }

        const rendered = await renderRankingPng(rankings, { outDir });
        return h.image(rendered.outputPath, "KOP 8th maimai DX 预选榜");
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
  parseCommandParams,
  parseRankingJson,
  parseRankingHtml,
  parseRankingData,
  buildRegionView,
  fetchRegionRanking,
  fetchAllRankings,
  buildRankingSvg,
  cleanupOldImages,
  renderRankingPng,
};
