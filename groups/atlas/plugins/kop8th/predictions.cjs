"use strict";

const { GAME_CONFIG, fetchRegionRanking } = require("./fetcher.cjs");
const { transaction, ALL_SLOTS } = require("./ballots.cjs");
const {
  cachedReader,
  extractVerifiedFinalists,
  verifiedRanks,
  finalistSnapshotFromPage,
} = require("./finalists.cjs");
const { installSchedule } = require("./schedule.cjs");

// Rules: https://maimai.sega.jp/kop8th/ (maimai, ongeki, chunithm) and
// https://maimai.sega.com/kop8th/ (maimai_itr_en, chunithm_itr_en).
// Qualifying ends 2026/12/20 23:59 JST; finals entry form closes 2026/12/21 23:59 JST.
const QUALIFYING_END = Date.parse("2026-12-21T00:00:00+09:00");
const REGISTRATION_END = Date.parse("2026-12-22T00:00:00+09:00");
// The group's cutoff is midnight in Beijing, independent of event/broadcast times.
const DEADLINE = Date.parse("2027-02-14T00:00:00+08:00");
const EVENT_END = Date.parse("2027-02-14T19:00:00+08:00");
const DEADLINE_TEXT = "北京时间 2027/2/14 00:00";
const CONFIRM_MINUTES = 2;
const CONFIRM_HELP = `首投和改票均需本人在 ${CONFIRM_MINUTES} 分钟内按提示确认，封盘后确认无效。`;
const CLOSE_HELP = `各服于${DEADLINE_TEXT}封盘，管理员可分服提前封盘。`;
const CANCEL = "!cancel";

const ONGEKI_NO_INTL = "KOP 8th 音击（ONGEKI）仅开放日服分区，无国际服竞猜。请用 /kop 竞猜 音击 查看或投票。";

const SLOTS = {
  jp: {
    key: "jp",
    game: "maimai",
    region: "jp",
    label: "日服",
    fullLabel: "舞萌日服",
    passingRank: GAME_CONFIG.maimai.regions.jp.passingRank,
    confirmPrefix: "日服",
    listHint: "",
    maxRank: 100,
  },
  intl: {
    key: "intl",
    game: "maimai",
    region: "intl",
    label: "国际服",
    fullLabel: "舞萌国际服",
    passingRank: GAME_CONFIG.maimai.regions.intl.passingRank,
    confirmPrefix: "国际服",
    listHint: "",
    maxRank: 100,
  },
  "ongeki:jp": {
    key: "ongeki:jp",
    game: "ongeki",
    region: "jp",
    label: "音击日服",
    fullLabel: "音击日服",
    passingRank: GAME_CONFIG.ongeki.regions.jp.passingRank,
    confirmPrefix: "音击",
    listHint: " 音击",
    maxRank: 100,
  },
  "chunithm:jp": {
    key: "chunithm:jp",
    game: "chunithm",
    region: "jp",
    label: "中二日服",
    fullLabel: "中二日服",
    passingRank: GAME_CONFIG.chunithm.regions.jp.passingRank,
    confirmPrefix: "中二 日服",
    listHint: " 中二",
    maxRank: 150,
  },
  "chunithm:intl": {
    key: "chunithm:intl",
    game: "chunithm",
    region: "intl",
    label: "中二国际服",
    fullLabel: "中二国际服",
    passingRank: GAME_CONFIG.chunithm.regions.intl.passingRank,
    confirmPrefix: "中二 国际服",
    listHint: " 中二",
    maxRank: 100,
  },
};

const GAME_SLOTS = {
  maimai: ["jp", "intl"],
  ongeki: ["ongeki:jp"],
  chunithm: ["chunithm:jp", "chunithm:intl"],
};

const GAME_ALIASES = {
  maimai: "maimai",
  mai: "maimai",
  dx: "maimai",
  舞萌: "maimai",
  舞萌dx: "maimai",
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

const COMBINED_SLOT_ALIASES = {
  舞萌日服: "jp",
  舞萌日本: "jp",
  maimai日服: "jp",
  舞萌国际服: "intl",
  舞萌国际: "intl",
  maimai国际服: "intl",
  音击日服: "ongeki:jp",
  音击日本: "ongeki:jp",
  ogk日服: "ongeki:jp",
  ongeki日服: "ongeki:jp",
  中二日服: "chunithm:jp",
  中二日本: "chunithm:jp",
  chuni日服: "chunithm:jp",
  chunithm日服: "chunithm:jp",
  中二国际服: "chunithm:intl",
  中二国际: "chunithm:intl",
  chuni国际服: "chunithm:intl",
  chunithm国际服: "chunithm:intl",
};

const COMBINED_ONGEKI_INTL = new Set(["音击国际服", "音击国际", "ogk国际服", "ogk国际", "ongeki国际服"]);

const ACTION_WORDS = new Set(["核验", "管理", "开盘", "调整", "封盘", "结算", "确认", "名单", "帮助", "规则", "统计", "我的"]);

const label = (slot) => SLOTS[slot].label;
const normalize = (text) => String(text ?? "").normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const isManager = (sender) => sender.isAdmin === true || sender.isOwner === true;

const GUIDE = [
  "🏆 KOP 8th · 舞萌冠军竞猜",
  "日服、国际服各猜一位冠军，可只猜一服。每服一票，封盘前可多次改选，纯娱乐无押注。",
  "正式名单公布后分服核验开猜。以 SEGA 决赛冠军为准，预选榜首不作冠军。",
  "/kop 竞猜 核验　报名结束后可手动核对官网",
  CLOSE_HELP,
  "/kop 竞猜 名单　查看候选人和票数",
  "/kop 竞猜 日服 #1　或　/kop 竞猜 国际服 选手名",
  CONFIRM_HELP,
  "/kop 竞猜 确认 服名 确认码",
].join("\n");

const ONGEKI_GUIDE = [
  "🏆 KOP 8th · 音击（ONGEKI）冠军竞猜",
  "仅开放日服分区（前 8 晋级），猜一位冠军，封盘前可多次改选，纯娱乐无押注。",
  "正式名单公布后核验开猜。以 SEGA 决赛冠军为准，预选榜首不作冠军。",
  CLOSE_HELP,
  "/kop 竞猜 名单 音击　查看候选人和票数",
  "/kop 竞猜 音击 #1　或　/kop 竞猜 ogk 选手名",
  CONFIRM_HELP,
  "/kop 竞猜 确认 音击 确认码",
].join("\n");

const CHUNITHM_GUIDE = [
  "🏆 KOP 8th · 中二（CHUNITHM）冠军竞猜",
  "日服（前 8）、国际服（前 2）各猜一位冠军，可只猜一服，封盘前可多次改选，纯娱乐无押注。",
  "官网未公开中二名单时不编造候选人，待官网公开排名页或决赛名单后核验开猜。",
  CLOSE_HELP,
  "/kop 竞猜 名单 中二　查看日服/国际服状态与名单",
  "/kop 竞猜 中二 日服 #1　或　/kop 竞猜 中二 国际服 选手名",
  CONFIRM_HELP,
  "/kop 竞猜 确认 中二 日服 确认码",
].join("\n");

const ADMIN_GUIDE = [
  "KOP 8th · 群管理 / Owner",
  "仅在自动核验失败时按 SEGA 正式名单与预选名次核定，北京时间 2026/12/21 23:00 起可开盘。",
  "/kop 竞猜 开盘 日服 1 2 3 4 5 6 7 8（舞萌国际服：国际服 1 2）",
  "/kop 竞猜 开盘 音击 1 2 3 4 5 6 7 8（中二：中二 日服 / 中二 国际服）",
  "先核对预览，末尾加 空格+确认 生效；递补/退赛用 /kop 竞猜 调整 国际服 1 3 确认（原票不转替补）。",
  CLOSE_HELP,
  "/kop 竞猜 封盘 <服名> 确认　提前封盘，无法重开。",
  "北京时间 2/14 19:00 后核对 SEGA 赛果结算：/kop 竞猜 结算 <服名> <#编号|选手名|无冠军> 确认。",
].join("\n");

function parseGameToken(token) {
  const key = normalize(token);
  return GAME_ALIASES[key] || null;
}

function parseRegionToken(token) {
  const key = normalize(token);
  if (key === "日服" || key === "日本" || key === "jp" || key === "japan") return "jp";
  if (key === "国际服" || key === "国际" || key === "intl" || key === "int" || key === "itr") return "intl";
  return null;
}

function slotForGameRegion(game, region) {
  if (game === "maimai") return region;
  if (game === "ongeki") return region === "jp" ? "ongeki:jp" : null;
  if (game === "chunithm") return `chunithm:${region}`;
  return null;
}

/**
 * Parse a leading game/region/slot specification from `tokens`.
 * Returns `{ slot, game, consumed, error? }`:
 * - `slot` is one of ALL_SLOTS if uniquely resolved;
 * - `game` is `"maimai" | "ongeki" | "chunithm" | null` when only the game was specified;
 * - `error` is set when an impossible region like `音击 国际服` is requested.
 */
function parseSlotPrefix(tokens, defaultGame = "maimai") {
  if (!tokens.length) return { slot: null, game: null, consumed: 0 };
  const first = normalize(tokens[0]);
  if (COMBINED_ONGEKI_INTL.has(first)) {
    return { slot: null, game: "ongeki", consumed: 1, error: ONGEKI_NO_INTL };
  }
  if (COMBINED_SLOT_ALIASES[first]) {
    const slot = COMBINED_SLOT_ALIASES[first];
    return { slot, game: SLOTS[slot].game, consumed: 1 };
  }

  const game = parseGameToken(tokens[0]);
  if (game) {
    const nextRegion = tokens.length > 1 ? parseRegionToken(tokens[1]) : null;
    if (game === "ongeki") {
      if (nextRegion === "intl") {
        return { slot: null, game: "ongeki", consumed: 2, error: ONGEKI_NO_INTL };
      }
      return { slot: "ongeki:jp", game: "ongeki", consumed: nextRegion === "jp" ? 2 : 1 };
    }
    if (nextRegion) {
      return { slot: slotForGameRegion(game, nextRegion), game, consumed: 2 };
    }
    return { slot: null, game, consumed: 1 };
  }

  const region = parseRegionToken(tokens[0]);
  if (region) {
    if (defaultGame === "ongeki" && region === "intl") {
      return { slot: null, game: "ongeki", consumed: 1, error: ONGEKI_NO_INTL };
    }
    const slot = slotForGameRegion(defaultGame, region);
    return { slot, game: defaultGame, consumed: 1 };
  }

  return { slot: null, game: null, consumed: 0 };
}

function rankNumber(text) {
  const match = normalize(text).match(/^#?([1-9]\d{0,2})$/);
  return match ? Number(match[1]) : null;
}

function snapshot(parsed, maxRank = 150) {
  const players = [];
  const unique = new Set();
  for (const entry of parsed.entries) {
    const { rank } = entry;
    const name = String(entry.userName).trim();
    // Never guess a tied place or merge players with identical visible names.
    if (!Number.isSafeInteger(rank) || rank < 1 || rank > maxRank || unique.has(rank)) continue;
    unique.add(rank);
    if (!name || name.length > 80 || /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u.test(name)) continue;
    if (parsed.entries.some(other => other !== entry && other.rank === rank)) continue;
    players.push({ rank, name, key: `p${rank}:${name}` });
  }
  const stamp = parsed.updatedAt.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d\d):(\d\d)$/);
  let updated = null;
  if (stamp) {
    const [, year, month, day, hour, minute, second] = stamp.map(Number);
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day &&
        date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second) {
      updated = date.getTime() - 9 * 3600000;
    }
  }
  // SEGA publishes CHUNITHM final results as a static Nuxt page without a top-level `update` field.
  const staticFinal = parsed.game === "chunithm" && !String(parsed.updatedAtRaw || "").trim() && players.length > 0;
  return { players, updated, stamp: parsed.updatedAt, staticFinal };
}

function currentPlayers(round) {
  return round.roster ? round.snapshot.players.filter(p => round.roster.includes(p.key)) : [];
}

const identify = (p) => `#${p.rank} ${p.name}`;

function resolvePlayer(round, input) {
  const slotCfg = SLOTS[round.region];
  const players = currentPlayers(round);
  const query = normalize(input);
  const rank = rankNumber(input);
  const matches = players.filter(p => normalize(p.name) === query);
  const numbered = players.find(p => p.rank === rank);
  if (numbered && query.startsWith("#")) return { player: numbered };
  if (matches.length > 1 || (numbered && matches.length && numbered !== matches[0])) {
    const choices = [...new Set([...matches, numbered].filter(Boolean))];
    return { error: `有重名或编号冲突，请用 ${choices.map(p => `#${p.rank}`).join("、")} 区分。` };
  }
  if (numbered || matches.length) return { player: numbered || matches[0] };
  return {
    error: `未在${slotCfg.label}核定名单中找到该选手。请用 /kop 竞猜 名单${slotCfg.listHint} 核对服别、完整选手名或 #编号。`,
  };
}

function phase(round) {
  if (round.winner === CANCEL) return "无冠军 · 已结算";
  if (round.winner) return "已结算";
  if (round.closed) return "已封盘";
  return round.roster ? "竞猜中" : "未开盘 · 待官方名单核定";
}

function tally(store, round) {
  const counts = new Map(store.tallies(round.region).map(row => [row.player, row.count]));
  const players = currentPlayers(round);
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  const valid = players.reduce((sum, p) => sum + (counts.get(p.key) || 0), 0);
  const mineKey = store.mine(round.region);
  const mine = round.snapshot?.players.find(p => p.key === mineKey);
  const dropped = mine && !round.roster.includes(mineKey);
  const winner = players.find(p => p.key === round.winner);
  return { players, counts, total, valid, mine, dropped, winner };
}

function summary(store, round, detailed = false) {
  const { players, counts, total, valid, mine, dropped, winner } = tally(store, round);
  const rows = [`${label(round.region)} · ${phase(round)} · ${total} 票`];
  if (winner) rows.push(`冠军 ${identify(winner)} · ${counts.get(winner.key) || 0} 人猜中`);
  if (round.winner === CANCEL) rows.push("本服竞猜作废，不计命中。");
  const note = dropped ? (round.closed ? "（已退赛或被替换，票无效）" : "（已移出名单，请改选）") : "";
  const hit = winner && mine && !dropped ? (mine.key === winner.key ? " · 猜中啦！" : " · 未猜中") : "";
  rows.push(mine ? `你的选择 ${identify(mine)}${note}${hit}` : "你还没投票");
  if (detailed) {
    for (const p of players) rows.push(`${identify(p)}　${counts.get(p.key) || 0} 票`);
  } else if (valid > 0) {
    rows.push(players.filter(p => counts.has(p.key)).map(p => `#${p.rank} ${counts.get(p.key)} 票`).join(" · "));
  }
  if (total !== valid) rows.push(`其中 ${total - valid} 票所选选手已不在名单，未转给递补选手。`);
  return rows.join("\n");
}

function compactSummaryLine(store, round) {
  const { total, mine, dropped, winner } = tally(store, round);
  const parts = [`${label(round.region)} · ${phase(round)} · ${total} 票`];
  if (winner) parts.push(`冠军 ${identify(winner)}`);
  if (mine) {
    const hit = winner && !dropped ? (mine.key === winner.key ? "（猜中）" : "（未中）") : "";
    parts.push(`已选 ${identify(mine)}${hit}`);
  }
  return parts.join(" · ");
}

function getRound(store, slot, now) {
  const round = store.round(slot);
  if (!round.closed && now >= DEADLINE) {
    round.closed = DEADLINE;
    store.save(round);
  }
  return round;
}

function previewList(slot, boardResult) {
  const slotCfg = SLOTS[slot];
  if (boardResult && boardResult.errorCode === "UNPUBLISHED") {
    return [
      `${slotCfg.label} · 官网暂未公开免登录预选排名页，未开盘，不可投票`,
      "当前仅 CHUNITHM-NET 登录后可见；待 SEGA 官网公开排名页或决赛名单后可核验开盘。",
    ].join("\n");
  }
  const board = boardResult && boardResult.board;
  if (!board) return `${slotCfg.label}预选榜暂不可用，请稍后重试。`;
  const players = board.players.filter(p => p.rank <= slotCfg.passingRank);
  return [
    `${slotCfg.label} · 暂列入选线内，未开盘，不可投票`,
    ...(board.updated ? [`预选榜更新 ${board.stamp} JST`] : board.staticFinal ? ["官方预选最终结果"] : []),
    players.length ? players.map(identify).join("\n") : "暂无可核对的预选名次。",
  ].join("\n");
}

function isBoardValidForRoster(board, now) {
  if (!board || !Array.isArray(board.players) || !board.players.length) return false;
  if (board.updated) return board.updated >= QUALIFYING_END && board.updated <= now;
  if (board.staticFinal || board.source === "finalist-page") return now >= REGISTRATION_END;
  return false;
}

function setRoster(store, round, board, numbers, confirm, now, options = {}) {
  const slot = round.region;
  const slotCfg = SLOTS[slot];
  const title = slotCfg.label;
  const seats = slotCfg.passingRank;
  if (now < REGISTRATION_END) return "尚未结束决赛报名。北京时间 2026/12/21 23:00 起，待官方公布该服名单后才能核定开盘。";
  if (!isBoardValidForRoster(board, now)) {
    return "暂时无法核实预选结束后的官方榜单，未改动。请稍后重试。";
  }
  const ranks = numbers.map(rankNumber);
  const players = ranks.map(rank => board.players.find(p => p.rank === rank));
  if (!ranks.length || ranks.length > seats || new Set(ranks).size !== ranks.length || players.includes(undefined)) {
    return `请按官方${title}决赛名单填写 1 至 ${seats} 个不同的预选榜编号，空格分隔。榜外、名次重复或无法核对的选手不可选。`;
  }
  const detail = players.map(identify).join("\n");
  const action = round.roster ? "调整" : "开盘";
  if (!confirm) {
    return [
      `${title} · ${action}预览，尚未生效（${players.length}/${seats} 席）`, detail,
      `请核对 SEGA 正式名单，按${round.roster ? "开盘时固定的" : "该服"}预选榜编号确认。未列的选手将不可选。`,
      `/kop 竞猜 ${action} ${slotCfg.confirmPrefix} ${ranks.join(" ")} 确认`,
    ].join("\n");
  }
  round.snapshot = board;
  round.roster = players.map(p => p.key);
  store.save(round);
  if (options.compact) {
    return `${title}已${action} · ${players.length} 席（用 /kop 竞猜 名单${slotCfg.listHint} 查看）`;
  }
  return `${title}已${action} · ${players.length} 席\n${detail}\n` +
    (round.closed ? "已封盘，原票不转给替补。" : `原票不随名次或替补转移。截止${DEADLINE_TEXT}。${CONFIRM_HELP}`);
}

function manage(store, round, action, params, boardResult, now) {
  const slotCfg = SLOTS[round.region];
  const title = slotCfg.label;
  if (round.winner) return `${title}已结算，无法重复结算或更改。\n${summary(store, round)}`;
  const confirm = params.at(-1) === "确认";
  const values = confirm ? params.slice(0, -1) : params;
  if (action === "开盘") {
    if (round.closed) return `${title}已封盘，不能重开。`;
    if (round.roster) return `${title}已开盘，如有官方递补请用 /kop 竞猜 调整。`;
    if (boardResult && boardResult.errorCode === "UNPUBLISHED") {
      return `SEGA 官网暂未公开${title}预选排名页，无法按预选名次核实开盘。待官网公开排名页或 /kop8th/final/ 决赛名单后，请用 /kop 竞猜 核验 开盘。`;
    }
    return setRoster(store, round, boardResult && boardResult.board, values, confirm, now);
  }
  if (action === "调整") {
    if (!round.roster) return `${title}未核定名单，请先核定开盘。`;
    return setRoster(store, round, round.snapshot, values, confirm, now);
  }
  if (action === "封盘") {
    if (round.closed) return `${title}已封盘。`;
    if (!round.roster) return `${title}尚未开盘。`;
    if (!confirm || values.length) return `封盘后无法重开。请发送 /kop 竞猜 封盘 ${slotCfg.confirmPrefix} 确认`;
    round.closed = now;
    store.save(round);
    return `${title}已封盘，停止投票和改票。请等 SEGA 公布本服决赛冠军再结算。`;
  }
  if (!round.closed || now < EVENT_END) return "请在决赛日北京时间 19:00 后核实 SEGA 正式赛果再结算，预选榜首不能作为依据。";
  const query = values.join(" ");
  if (!query) return `请填写${title}冠军选手名或 #编号。赛事取消时可填 无冠军。`;
  const cancelled = query === "无冠军";
  const { player, error } = cancelled ? {} : resolvePlayer(round, query);
  if (error) return error;
  if (!confirm) {
    return `请核实 SEGA 公布的${title}决赛结果，结算后不可更改。\n/kop 竞猜 结算 ${slotCfg.confirmPrefix} ${cancelled ? "无冠军" : `#${player.rank}`} 确认${cancelled ? "" : `\n冠军 ${player.name}`}`;
  }
  round.winner = cancelled ? CANCEL : player.key;
  store.save(round);
  return summary(store, round);
}

function cast(store, slot, query, code, now) {
  // All reads, the one-time claim and the vote are under BEGIN IMMEDIATE.
  const time = now();
  const round = getRound(store, slot, time);
  const slotCfg = SLOTS[slot];
  const title = slotCfg.label;
  const closed = r => `${title}已封盘，不能投票或改票。\n${summary(store, r)}`;
  if (round.closed) return closed(round);
  if (!round.roster) return `${title}未开盘。正式名单核定后才可竞猜，暂列榜不能投票。`;
  const last = store.mine(slot);
  if (code) {
    const preview = store.takePreview(slot, code);
    const player = preview && currentPlayers(round).find(p => p.key === preview.player);
    if (!player || preview.previous !== last) {
      return `${title}确认码无效。请使用本人在该服最新的确认指令，或重新选择选手。`;
    }
    // Recheck just before applying the change, including when the command
    // started before midnight but acquired the lock near the deadline.
    const confirmed = now();
    if (confirmed >= DEADLINE) return closed(getRound(store, slot, confirmed));
    if (confirmed < preview.issued || confirmed >= preview.expires) {
      return `${title}确认码已过期，本次未计票。请重新选择选手。`;
    }
    store.vote(slot, player.key);
    return `${title} · ${last ? "已改选" : "投票成功"} · ${identify(player)}\n封盘前可再次改选并确认，其他分区不受影响。`;
  }

  const { player, error } = resolvePlayer(round, query);
  if (error) return error;
  if (last === player.key) {
    store.clearPreview(slot);
    return `${title} · 已选过，仍计一票 · ${identify(player)}\n该服此前的待确认改票已失效。`;
  }
  const previous = round.snapshot.players.find(p => p.key === last);
  const expires = Math.min(time + CONFIRM_MINUTES * 60000, DEADLINE);
  const token = store.preview(slot, player.key, last, time, expires);
  return [
    `${title} · ${last ? "改票" : "首投"}待确认`,
    previous ? `原选择 ${identify(previous)} → 改选 ${identify(player)}（确认前保留原选择）` : `选择 ${identify(player)}（尚未计票）`,
    `请本人在 ${CONFIRM_MINUTES} 分钟内且封盘前发送以下指令。仅本人在该服的最新确认码有效。`,
    `/kop 竞猜 确认 ${slotCfg.confirmPrefix} ${token}`,
    `截止${DEADLINE_TEXT}，管理员可提前封盘。`,
  ].join("\n");
}

function guideForGame(game) {
  if (game === "ongeki") return ONGEKI_GUIDE;
  if (game === "chunithm") return CHUNITHM_GUIDE;
  return GUIDE;
}

function createPredictions({ ctx, logger, outDir, fetchImpl, timeoutMs, now = Date.now, loadFinalists }) {
  const readPage = cachedReader(loadFinalists, now);
  const system = fn => transaction(outDir, null, fn);
  const pending = store => ALL_SLOTS.filter(slot => {
    const round = store.round(slot);
    return !round.closed && !round.roster;
  });
  let inFlight;
  let disposed = false;
  ctx.on("dispose", () => { disposed = true; });

  async function boardWithError(slot, signal) {
    const slotCfg = SLOTS[slot];
    try {
      const parsed = await fetchRegionRanking(slotCfg.region, {
        game: slotCfg.game,
        fetchImpl,
        timeoutMs,
        signal,
      });
      return { board: snapshot(parsed, slotCfg.maxRank), errorCode: null };
    } catch (err) {
      return { board: null, errorCode: err && err.code ? err.code : null };
    }
  }

  async function check(targetSlots = ALL_SLOTS) {
    if (now() < REGISTRATION_END) return "决赛报名尚未结束。北京时间 2026/12/21 23:00 起每 3 小时自动核验，须等 SEGA 正式公布。";
    if (now() >= DEADLINE) return "已到封盘时间，不能再开盘。";
    const slots = system(store => targetSlots.filter(slot => {
      const round = store.round(slot);
      return !round.closed && !round.roster;
    }));
    if (!slots.length) return "各服均已核定或已封盘，现有名单保持不变。";
    const page = await readPage();
    if (!page) return "暂未从 SEGA 官网读到第八届决赛名单，未开盘的服将继续等待。";
    const compact = slots.length > 2;
    const messages = await Promise.all(slots.map(async slot => {
      const slotCfg = SLOTS[slot];
      const extracted = extractVerifiedFinalists(page, slot);
      if (!extracted) {
        return `${slotCfg.label}的官网决赛名单与预选榜尚未核对成功，暂不开盘。`;
      }
      const res = await boardWithError(slot);
      let data = res.board;
      let ranks = data ? verifiedRanks(page, slot, data) : null;
      if (!ranks && slotCfg.game === "chunithm" && res.errorCode === "UNPUBLISHED") {
        // When SEGA has not published a public CHUNITHM qualifying ranking page yet,
        // SEGA's verified /kop8th/final/ finalist cards are the official roster source.
        data = finalistSnapshotFromPage(page, slot);
        ranks = data ? data.players.map(p => String(p.rank)) : null;
      }
      if (!ranks) return `${slotCfg.label}的官网决赛名单与预选榜尚未核对成功，暂不开盘。`;
      return system(store => {
        const time = now();
        const round = getRound(store, slot, time);
        if (round.closed || round.roster || disposed) return `${slotCfg.label}未改动。`;
        return setRoster(store, round, data, ranks, true, time, { compact });
      });
    }));
    return messages.join("\n");
  }

  function verify(targetSlots) {
    if (targetSlots) return check(targetSlots);
    if (!inFlight) inFlight = check(ALL_SLOTS).finally(() => { inFlight = null; });
    return inFlight;
  }
  const start = installSchedule(ctx, { now, system, pending, verify, logger,
    earliest: REGISTRATION_END, until: DEADLINE });

  async function command(session, rawArgs) {
    const sender = (session && session.sender) || {};
    const userId = String(sender.userId ?? (session && session.userId) ?? "").trim();
    const run = fn => transaction(outDir, userId, fn);
    const manager = isManager(sender);

    // Optional leading game token when followed by an action keyword (e.g. "/kop 竞猜 音击 名单",
    // "/kop 竞猜 中二 开盘 日服 1 2 ...", "/kop 竞猜 音击 核验", or bare "/kop 竞猜 音击").
    let leadingGame = null;
    let args = rawArgs;
    if (rawArgs.length >= 1) {
      const maybeGame = parseGameToken(rawArgs[0]);
      if (maybeGame && (rawArgs.length === 1 || ACTION_WORDS.has(rawArgs[1]))) {
        leadingGame = maybeGame;
        args = rawArgs.slice(1);
      }
    }

    const [first, second, ...rest] = args;

    // 1) Official verification
    if (first === "核验") {
      if (args.length === 1) {
        return verify(leadingGame ? GAME_SLOTS[leadingGame] : undefined);
      }
      if (args.length === 2 && !leadingGame) {
        const filterGame = parseGameToken(second);
        if (filterGame) return verify(GAME_SLOTS[filterGame]);
      }
      return "请直接发送 /kop 竞猜 核验（可附带 舞萌/音击/中二），核验只读取 SEGA 官网名单。";
    }

    // 2) Manager actions
    if (["管理", "开盘", "调整", "封盘", "结算"].includes(first)) {
      if (!manager) return "仅群管理员和 Owner 可以管理竞猜。";
      if (first === "管理") return ADMIN_GUIDE;
      const tail = args.slice(1);
      const parsed = parseSlotPrefix(tail, leadingGame || "maimai");
      if (parsed.error) return parsed.error;
      const slot = parsed.slot || (leadingGame === "ongeki" ? "ongeki:jp" : null);
      if (!slot) return ADMIN_GUIDE;
      const params = parsed.slot ? tail.slice(parsed.consumed) : tail;
      // Re-read state and clock under the write lock after any network request.
      let fresh = null;
      if (first === "开盘" && now() >= REGISTRATION_END && now() < DEADLINE &&
          run(store => !store.round(slot).roster)) {
        fresh = await boardWithError(slot, session.signal);
      }
      return run(store => {
        const time = now();
        return manage(store, getRound(store, slot, time), first, params, fresh, time);
      });
    }

    // 3) Overview / guide / stats / my picks
    if (!first || ["帮助", "规则", "统计", "我的"].includes(first)) {
      const trailingGame = !leadingGame && args.length === 2 ? parseGameToken(second) : null;
      const game = leadingGame || trailingGame || "maimai";
      const showOtherHint = !leadingGame && !trailingGame;
      const slots = GAME_SLOTS[game];
      return run(store => {
        const time = now();
        const blocks = [guideForGame(game), ...slots.map(s => summary(store, getRound(store, s, time)))];
        if (showOtherHint) {
          const otherSlots = [...GAME_SLOTS.ongeki, ...GAME_SLOTS.chunithm];
          const activeOther = otherSlots
            .map(s => getRound(store, s, time))
            .filter(r => r.roster || r.closed || store.mine(r.region) || store.tallies(r.region).length > 0);
          if (activeOther.length) {
            blocks.push([
              ...activeOther.map(r => compactSummaryLine(store, r)),
              "其他机种：/kop 竞猜 音击 · /kop 竞猜 中二",
            ].join("\n"));
          } else {
            blocks.push("音击/中二竞猜：/kop 竞猜 音击 · /kop 竞猜 中二");
          }
        }
        if (manager) blocks.push("/kop 竞猜 管理　查看核定、封盘与结算用法");
        return blocks.join("\n\n");
      });
    }

    // 4) Confirmation code submission
    if (first === "确认") {
      if (!userId) return "无法识别你的群成员身份，本次未投票。";
      const tail = args.slice(1);
      if (tail.length < 1) {
        return "请复制你选择选手后收到的完整指令，例如 /kop 竞猜 确认 日服 确认码 或 /kop 竞猜 确认 音击 确认码。";
      }
      const codeToken = tail.at(-1);
      const slotTokens = tail.slice(0, -1);
      let slot = null;
      if (slotTokens.length === 0 && leadingGame === "ongeki") {
        slot = "ongeki:jp";
      } else {
        const parsed = parseSlotPrefix(slotTokens, leadingGame || "maimai");
        if (parsed.error) return parsed.error;
        if (parsed.slot && parsed.consumed === slotTokens.length) {
          slot = parsed.slot;
        }
      }
      if (!slot || !/^[0-9a-f]{10}$/i.test(codeToken)) {
        return "请复制你选择选手后收到的完整指令，例如 /kop 竞猜 确认 日服 确认码 或 /kop 竞猜 确认 音击 确认码。";
      }
      return run(store => cast(store, slot, null, codeToken.toUpperCase(), now));
    }

    // 5) Roster inspection (`名单` or bare slot name)
    if (first === "名单") {
      const tail = args.slice(1);
      let slots = null;
      if (tail.length === 0) {
        slots = GAME_SLOTS[leadingGame || "maimai"];
      } else {
        const parsed = parseSlotPrefix(tail, leadingGame || "maimai");
        if (parsed.error) return parsed.error;
        if (parsed.consumed === tail.length) {
          if (parsed.slot) slots = [parsed.slot];
          else if (parsed.game) slots = GAME_SLOTS[parsed.game];
        }
      }
      if (!slots) {
        return "用 /kop 竞猜 名单 查看舞萌两服，或加 日服/国际服/音击/中二（如 /kop 竞猜 名单 音击、/kop 竞猜 名单 中二）。";
      }
      return renderRosterMessage(run, boardWithError, slots, now, session.signal);
    }

    // 6) Leading slot/region without explicit action: either roster view (`日服`, `中二 日服 名单`) or voting (`日服 #1`, `音击 #1`, `中二 日服 #1`)
    const slotParse = parseSlotPrefix(args, leadingGame || "maimai");
    if (slotParse.error) return slotParse.error;

    if (!slotParse.slot) {
      if (slotParse.game === "chunithm" && args.length > slotParse.consumed) {
        return "中二节奏有日服、国际服两个分区，请注明分区，例如 /kop 竞猜 中二 日服 #1 或 /kop 竞猜 中二 国际服 #1。";
      }
      if (slotParse.game === "maimai" && args.length > slotParse.consumed) {
        return "舞萌 DX 有日服、国际服两个分区，请注明分区，例如 /kop 竞猜 日服 #1 或 /kop 竞猜 国际服 #1。";
      }
      return GUIDE;
    }

    const afterSlot = args.slice(slotParse.consumed);
    if (afterSlot.length === 0 || (afterSlot.length === 1 && afterSlot[0] === "名单")) {
      return renderRosterMessage(run, boardWithError, [slotParse.slot], now, session.signal);
    }

    if (!userId) return "无法识别你的群成员身份，本次未投票。";
    return run(store => cast(store, slotParse.slot, afterSlot.join(" "), null, now));
  }

  return { command, start };
}

async function renderRosterMessage(run, boardWithError, slots, now, signal) {
  const text = await Promise.all(slots.map(async s => {
    const status = () => run(store => {
      const round = getRound(store, s, now());
      return round.roster || round.closed ? summary(store, round, true) : null;
    });
    const known = status();
    if (known) return known;
    const fresh = await boardWithError(s, signal);
    return status() ?? previewList(s, fresh);
  }));
  const allClosed = now() >= DEADLINE || run(store => slots.every(s => store.round(s).closed));
  const game = SLOTS[slots[0]].game;
  const header = game === "ongeki"
    ? "🏆 KOP 8th · 音击冠军竞猜名单"
    : game === "chunithm"
      ? "🏆 KOP 8th · 中二冠军竞猜名单"
      : "🏆 KOP 8th · 冠军竞猜名单";
  const voteExample = game === "ongeki"
    ? "/kop 竞猜 音击 #编号"
    : game === "chunithm"
      ? "/kop 竞猜 中二 日服 #编号"
      : "/kop 竞猜 服名 #编号";
  const tip = allClosed
    ? `${slots.length === 1 ? label(slots[0]) : "两服"}已封盘。`
    : `开盘后用 ${voteExample} 或完整选手名选择选手。${CONFIRM_HELP}\n${CLOSE_HELP}`;
  return [header, ...text, tip].join("\n\n");
}

module.exports = {
  createPredictions,
  QUALIFYING_END,
  REGISTRATION_END,
  DEADLINE,
  EVENT_END,
  CLOSE_HELP,
  CONFIRM_HELP,
  SLOTS,
  GAME_SLOTS,
  ALL_SLOTS,
};
