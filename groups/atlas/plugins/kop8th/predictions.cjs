"use strict";

const { REGION_CONFIG, fetchRegionRanking } = require("./fetcher.cjs");
const { transaction } = require("./ballots.cjs");
const { cachedReader, verifiedRanks } = require("./finalists.cjs");
const { installSchedule } = require("./schedule.cjs");

// Rules: https://maimai.sega.jp/kop8th/maimai/#finalEntry and
// https://maimai.sega.com/kop8th/maimai_itr_en/#finalEntry . Neither leaderboard
// publishes registration/withdrawal status. Only a verified roster opens voting.
const QUALIFYING_END = Date.parse("2026-12-21T00:00:00+09:00");
const REGISTRATION_END = Date.parse("2026-12-22T00:00:00+09:00");
// The group's cutoff is midnight in Beijing, independent of event/broadcast times.
const DEADLINE = Date.parse("2027-02-14T00:00:00+08:00");
const EVENT_END = Date.parse("2027-02-14T19:00:00+08:00");
const DEADLINE_TEXT = "北京时间 2027/2/14 00:00";
const CONFIRM_MINUTES = 2;
const CONFIRM_HELP = `首投和改票均需本人在 ${CONFIRM_MINUTES} 分钟内按提示确认，封盘后确认无效。`;
const CLOSE_HELP = `两服于${DEADLINE_TEXT}封盘，管理员可分服提前封盘。`;
const REGIONS = ["jp", "intl"];
const CANCEL = "!cancel";
const label = (region) => REGION_CONFIG[region].label;
const regionOf = (token) => REGIONS.find((region) => label(region) === token);
const normalize = (text) => text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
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
const ADMIN_GUIDE = [
  "KOP 8th · 群管理 / Owner",
  "仅在自动核验失败时按 SEGA 正式名单和 /kop 对应服的预选名次核定，递补请填实际名次。",
  "北京时间 2026/12/21 23:00 起才可开盘，报名截止不会自动开盘。",
  "/kop 竞猜 开盘 日服 1 2 3 4 5 6 7 8",
  "/kop 竞猜 开盘 国际服 1 2",
  "先核对预览，在原指令末尾加 空格+确认 生效。名次按开盘时的榜单固定。",
  "/kop 竞猜 调整 国际服 1 3　按官方递补或退赛重列全部在赛者，末尾加 确认 生效。原票不转给替补。",
  CLOSE_HELP,
  "/kop 竞猜 封盘 日服 确认　提前封盘，无法重开。",
  "北京时间 2/14 19:00 起，核对 SEGA 公布的各服决赛结果后再结算。",
  "/kop 竞猜 结算 国际服 选手名 确认　可用 #编号，赛事取消填 无冠军，结算后不可更改。",
  "以上命令均可替换服名。",
].join("\n");

function rankNumber(text) {
  const match = normalize(text).match(/^#?([1-9]\d{0,2})$/);
  return match ? Number(match[1]) : null;
}

function snapshot(parsed) {
  const players = [];
  const unique = new Set();
  for (const entry of parsed.entries) {
    const { rank } = entry;
    const name = String(entry.userName).trim();
    // Never guess a tied place or merge players with identical visible names.
    if (!Number.isSafeInteger(rank) || rank < 1 || rank > 100 || unique.has(rank)) continue;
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
  return { players, updated, stamp: parsed.updatedAt };
}

function currentPlayers(round) {
  return round.roster ? round.snapshot.players.filter(p => round.roster.includes(p.key)) : [];
}

const identify = (p) => `#${p.rank} ${p.name}`;

function resolvePlayer(round, input) {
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
  return { error: `未在${label(round.region)}核定名单中找到该选手。请用 /kop 竞猜 名单 核对服别、完整选手名或 #编号。` };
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

function getRound(store, region, now) {
  const round = store.round(region);
  if (!round.closed && now >= DEADLINE) {
    round.closed = DEADLINE;
    store.save(round);
  }
  return round;
}

function previewList(region, board) {
  if (!board) return `${label(region)}预选榜暂不可用，请稍后重试。`;
  const players = board.players.filter(p => p.rank <= REGION_CONFIG[region].passingRank);
  return [
    `${label(region)} · 暂列入选线内，未开盘，不可投票`,
    ...(board.updated ? [`预选榜更新 ${board.stamp} JST`] : []),
    players.length ? players.map(identify).join("\n") : "暂无可核对的预选名次。",
  ].join("\n");
}

function setRoster(store, round, board, numbers, confirm, now) {
  const region = round.region;
  const title = label(region);
  const seats = REGION_CONFIG[region].passingRank;
  if (now < REGISTRATION_END) return "尚未结束决赛报名。北京时间 2026/12/21 23:00 起，待官方公布该服名单后才能核定开盘。";
  if (!board || !board.updated || board.updated < QUALIFYING_END || board.updated > now) {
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
      `/kop 竞猜 ${action} ${title} ${ranks.join(" ")} 确认`,
    ].join("\n");
  }
  round.snapshot = board;
  round.roster = players.map(p => p.key);
  store.save(round);
  return `${title}已${action} · ${players.length} 席\n${detail}\n` +
    (round.closed ? "已封盘，原票不转给替补。" : `原票不随名次或替补转移。截止${DEADLINE_TEXT}。${CONFIRM_HELP}`);
}

function manage(store, round, action, params, board, now) {
  const title = label(round.region);
  if (round.winner) return `${title}已结算，无法重复结算或更改。\n${summary(store, round)}`;
  const confirm = params.at(-1) === "确认";
  const values = confirm ? params.slice(0, -1) : params;
  if (action === "开盘") {
    if (round.closed) return `${title}已封盘，不能重开。`;
    if (round.roster) return `${title}已开盘，如有官方递补请用 /kop 竞猜 调整。`;
    return setRoster(store, round, board, values, confirm, now);
  }
  if (action === "调整") {
    if (!round.roster) return `${title}未核定名单，请先核定开盘。`;
    return setRoster(store, round, round.snapshot, values, confirm, now);
  }
  if (action === "封盘") {
    if (round.closed) return `${title}已封盘。`;
    if (!round.roster) return `${title}尚未开盘。`;
    if (!confirm || values.length) return `封盘后无法重开。请发送 /kop 竞猜 封盘 ${title} 确认`;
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
  if (!confirm) return `请核实 SEGA 公布的${title}决赛结果，结算后不可更改。\n/kop 竞猜 结算 ${title} ${cancelled ? "无冠军" : `#${player.rank}`} 确认${cancelled ? "" : `\n冠军 ${player.name}`}`;
  round.winner = cancelled ? CANCEL : player.key;
  store.save(round);
  return summary(store, round);
}

function cast(store, region, query, code, now) {
  // All reads, the one-time claim and the vote are under BEGIN IMMEDIATE.
  const time = now();
  const round = getRound(store, region, time);
  const title = label(region);
  const closed = r => `${title}已封盘，不能投票或改票。\n${summary(store, r)}`;
  if (round.closed) return closed(round);
  if (!round.roster) return `${title}未开盘。正式名单核定后才可竞猜，暂列榜不能投票。`;
  const last = store.mine(region);
  if (code) {
    const preview = store.takePreview(region, code);
    const player = preview && currentPlayers(round).find(p => p.key === preview.player);
    if (!player || preview.previous !== last) {
      return `${title}确认码无效。请使用本人在该服最新的确认指令，或重新选择选手。`;
    }
    // Recheck just before applying the change, including when the command
    // started before midnight but acquired the lock near the deadline.
    const confirmed = now();
    if (confirmed >= DEADLINE) return closed(getRound(store, region, confirmed));
    if (confirmed < preview.issued || confirmed >= preview.expires) {
      return `${title}确认码已过期，本次未计票。请重新选择选手。`;
    }
    store.vote(region, player.key);
    return `${title} · ${last ? "已改选" : "投票成功"} · ${identify(player)}\n封盘前可再次改选并确认，另一服不受影响。`;
  }

  const { player, error } = resolvePlayer(round, query);
  if (error) return error;
  if (last === player.key) {
    store.clearPreview(region);
    return `${title} · 已选过，仍计一票 · ${identify(player)}\n该服此前的待确认改票已失效。`;
  }
  const previous = round.snapshot.players.find(p => p.key === last);
  const expires = Math.min(time + CONFIRM_MINUTES * 60000, DEADLINE);
  const token = store.preview(region, player.key, last, time, expires);
  return [
    `${title} · ${last ? "改票" : "首投"}待确认`,
    previous ? `原选择 ${identify(previous)} → 改选 ${identify(player)}（确认前保留原选择）` : `选择 ${identify(player)}（尚未计票）`,
    `请本人在 ${CONFIRM_MINUTES} 分钟内且封盘前发送以下指令。仅本人在该服的最新确认码有效。`,
    `/kop 竞猜 确认 ${title} ${token}`,
    `截止${DEADLINE_TEXT}，管理员可提前封盘。`,
  ].join("\n");
}

function createPredictions({ ctx, logger, outDir, fetchImpl, timeoutMs, now = Date.now, loadFinalists }) {
  const readPage = cachedReader(loadFinalists);
  const system = fn => transaction(outDir, null, fn);
  const pending = store => REGIONS.filter(region => {
    const round = store.round(region);
    return !round.closed && !round.roster;
  });
  let inFlight;
  let disposed = false;
  ctx.on("dispose", () => { disposed = true; });

  async function board(region, signal) {
    try {
      return snapshot(await fetchRegionRanking(region, { fetchImpl, timeoutMs, signal }));
    } catch {
      return null;
    }
  }

  async function check() {
    if (now() < REGISTRATION_END) return "决赛报名尚未结束。北京时间 2026/12/21 23:00 起每 3 小时自动核验，须等 SEGA 正式公布。";
    if (now() >= DEADLINE) return "已到封盘时间，不能再开盘。";
    const regions = system(pending);
    if (!regions.length) return "两服均已核定或已封盘，现有名单保持不变。";
    const page = await readPage();
    if (!page) return "暂未从 SEGA 官网读到第八届决赛名单，未开盘的服将继续等待。";
    const messages = await Promise.all(regions.map(async region => {
      const data = await board(region);
      const ranks = verifiedRanks(page, region, data);
      if (!ranks) return `${label(region)}的官网决赛名单与预选榜尚未核对成功，暂不开盘。`;
      return system(store => {
        const time = now();
        const round = getRound(store, region, time);
        if (round.closed || round.roster || disposed) return `${label(region)}未改动。`;
        return setRoster(store, round, data, ranks, true, time);
      });
    }));
    return messages.join("\n");
  }

  function verify() {
    if (!inFlight) inFlight = check().finally(() => { inFlight = null; });
    return inFlight;
  }
  const start = installSchedule(ctx, { now, system, pending, verify, logger,
    earliest: REGISTRATION_END, until: DEADLINE });

  async function command(session, args) {
    const sender = session.sender;
    const userId = String(sender.userId ?? "").trim();
    const run = fn => transaction(outDir, userId, fn);
    const [first, second, ...rest] = args;
    const manager = isManager(sender);
    if (first === "核验") {
      if (args.length > 1) return "请直接发送 /kop 竞猜 核验，核验只读取 SEGA 官网名单。";
      return verify();
    }
    if (["管理", "开盘", "调整", "封盘", "结算"].includes(first)) {
      if (!manager) return "仅群管理员和 Owner 可以管理竞猜。";
      const region = regionOf(second);
      if (first === "管理" || !region) return ADMIN_GUIDE;
      // Re-read state and clock under the write lock after any network request.
      let fresh;
      if (first === "开盘" && now() >= REGISTRATION_END && now() < DEADLINE &&
          run(store => !store.round(region).roster)) fresh = await board(region, session.signal);
      return run(store => {
        const time = now();
        return manage(store, getRound(store, region, time), first, rest, fresh, time);
      });
    }
    if (!first || ["帮助", "规则", "统计", "我的"].includes(first)) {
      return run(store => [GUIDE, ...REGIONS.map(r => summary(store, getRound(store, r, now()))),
        ...(manager ? ["/kop 竞猜 管理　查看核定、封盘与结算用法"] : []),
      ].join("\n\n"));
    }
    if (first === "确认") {
      if (!userId) return "无法识别你的群成员身份，本次未投票。";
      const region = regionOf(second);
      if (!region || rest.length !== 1 || !/^[0-9a-f]{10}$/i.test(rest[0])) {
        return "请复制你选择选手后收到的完整指令，例如 /kop 竞猜 确认 日服 确认码。";
      }
      return run(store => cast(store, region, null, rest[0].toUpperCase(), now));
    }
    const region = regionOf(first === "名单" ? second : first);
    if (first === "名单" || (region && (!second || second === "名单"))) {
      if ((!region && second) || rest.length) return "用 /kop 竞猜 名单 查看两服，或在末尾加 日服 或 国际服。";
      const regions = region ? [region] : REGIONS;
      const text = await Promise.all(regions.map(async r => {
        const status = () => run(store => {
          const round = getRound(store, r, now());
          return round.roster || round.closed ? summary(store, round, true) : null;
        });
        const known = status();
        if (known) return known;
        const fresh = await board(r, session.signal);
        return status() ?? previewList(r, fresh);
      }));
      const allClosed = now() >= DEADLINE || run(store => regions.every(r => store.round(r).closed));
      const tip = allClosed ? `${region ? label(region) : "两服"}已封盘。` :
        `开盘后用 /kop 竞猜 服名 #编号 或完整选手名选择选手。${CONFIRM_HELP}\n${CLOSE_HELP}`;
      return ["🏆 KOP 8th · 冠军竞猜名单", ...text, tip].join("\n\n");
    }
    if (!region) return GUIDE;
    if (!userId) return "无法识别你的群成员身份，本次未投票。";
    return run(store => cast(store, region, args.slice(1).join(" "), null, now));
  }
  return { command, start };
}

module.exports = { createPredictions, QUALIFYING_END, REGISTRATION_END, DEADLINE, EVENT_END, CLOSE_HELP, CONFIRM_HELP };
