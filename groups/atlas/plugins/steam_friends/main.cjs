"use strict";

const { installPolling, isUsableProfile } = require("./poll.cjs");
const { accountKey, accountIndex, accountsFor, altsFor, countUnit, chooseAlt } = require("./accounts.cjs");
const { createPricing } = require("./library_value.cjs");
const { cleanText, createSummaryReader } = require("./player_summaries.cjs");
const { createPresenceReader, selectedFriends } = require("./presence.cjs");
const { h } = require("@lxbot/plugin-sdk");
const { createTitleResolver, displayEvent, displayName, displayCapsule, localizedCovers } = require("./game_titles.cjs");
const { parseSteamIdentifier, fromSteamId64, profileUrlFor, inviteUrlFor } = require("./steam_id.cjs");
const {
  STATUS_RANK,
  NON_STEAM_GAME_LABEL,
  UNKNOWN_GAME_LABEL,
  createProfileFetcher,
  bounded,
  makeErrorProfile,
  appIdFromUrl,
  normalizeAppId,
  mapWithConcurrency,
} = require("./steam_profile.cjs");
const { resolvePaths, withStoreLock, loadRecords, saveRecords, loadState, saveState } = require("./store.cjs");
const {
  DEFAULT_AVATAR_DATA_URI,
  DEFAULT_GAME_CAPSULE_DATA_URI,
  NON_STEAM_CAPSULE_DATA_URI,
  createImageCache,
  detectImageMime,
} = require("./image_cache.cjs");
const {
  MAX_RENDER_FILES,
  renderStatusCard,
  renderValueCard,
  formatPrice,
  renderNotifyCard,
  saveRenderedPng,
} = require("./render_card.cjs");

const WAKE_KEY = "steam-poll";
const BINDING_CHANGED = "绑定信息已更新，请重新查询。";
const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_POLL_TIMEOUT_MS = 10_000;
const DEFAULT_NOTIFY_RENDER_TIMEOUT_MS = 12_000;
// A valid no-game response can be a SteamKit2 roster gap or a short persona
// update. Require repeated observations and a small wall-clock grace period
// before ending a running game.
const DEFAULT_GAME_STOP_CONFIRM_MS = 90_000;
const DEFAULT_GAME_STOP_CONFIRM_SAMPLES = 2;
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_IMAGE_CONCURRENCY = 4;
const MAX_NOTE_LENGTH = 40;
const LIST_MAX_LENGTH = 500;
const LIST_MAX_LINES = 20;
const LIST_PAGE_SIZE = Math.min(8, LIST_MAX_LINES - 1);

const LIST_CMDS = new Set(["list", "ls", "列表", "全部", "all"]);
const BIND_CMDS = new Set(["绑定", "bind", "add", "set", "记录", "登记"]);
const BIND_ALT_CMDS = new Set(["绑定小号", "bindalt", "alt"]);
const UNBIND_ALT_CMDS = new Set(["解绑小号", "unbindalt"]);
const PRICE_CMDS = new Set(["查价", "price"]);
const VALUE_CMDS = new Set(["估价", "value", "worth"]);
const FIND_CMDS = new Set(["查", "find", "search", "get", "查询"]);
const UNBIND_CMDS = new Set(["解绑", "unbind", "del", "delete", "remove", "删除"]);
const STATUS_CMDS = new Set(["状态", "status", "info", "视奸", "在玩"]);
const WATCH_CMDS = new Set(["播报", "watch", "notify", "monitor"]);
const HELP_CMDS = new Set(["帮助", "help", "h", "-h", "--help", "?", "？"]);

const WATCH_ON_TOKENS = new Set(["开", "开启", "on", "enable", "start", "1", "true"]);
const WATCH_OFF_TOKENS = new Set(["关", "关闭", "off", "disable", "stop", "0", "false"]);

const HELP_TEXT = [
  "🎮 Steam 好友与价格",
  "• /steam [列表 [页码]] — 好友短链（s.team/p/）",
  "• /steam 绑定 <好友码/ID64/主页链接> [备注] — 主号（bind）",
  "• /steam <好友码> [备注] — 快捷绑主号",
  "• /steam 绑定小号 <好友码> [备注] — 可绑多个（bindalt、alt）",
  "• /steam 解绑 — 仅删除主号（unbind）",
  "• /steam 解绑小号 [好友码] — 仅一个可省略（unbindalt）",
  "• /steam 查 <关键词或@某人> — 数字好友码、ID64 和状态",
  "• /steam 状态 [关键词/@某人] — 状态卡片",
  "• /steam 播报 开|关 — 每 30 秒检查",
  "• /steam 估价 [小号/alt/@某人/好友码/ID64] — 默认主号（value、worth）",
  "• /steam 查价 <游戏名或AppID> — 国区现价和史低（price）",
  "• /steam 帮助（help）",
  "绑定新号后我会发好友申请。别名 /好友码、/steamid。备注限 40 字。仅限 Steam 可见信息。",
].join("\n");

const INVALID_ID_TEXT = [
  "未能识别有效的 Steam 好友码或主页链接。",
  "支持格式：",
  "1) 1–10 位纯数字好友码（如 123456789）",
  "2) 17 位 SteamID64（如 76561198083722517）",
  "3) 主页或邀请链接（steamcommunity.com/profiles/... 或 s.team/p/...）",
].join("\n");

function splitFirstToken(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { first: "", rest: "" };
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return { first: trimmed, rest: "" };
  return { first: match[1], rest: (match[2] ?? "").trim() };
}

function getNonSelfMentions(session) {
  const mentions = Array.isArray(session?.mentions) ? session.mentions : [];
  const seen = new Set();
  const result = [];
  for (const m of mentions) {
    if (!m || m.self || !m.userId) continue;
    const uid = String(m.userId);
    if (seen.has(uid)) continue;
    seen.add(uid);
    result.push({
      userId: uid,
      label: m.memberNickname || m.nickname || uid,
    });
  }
  return result;
}

function getSenderDisplayName(session) {
  return (
    String(
      session?.sender?.memberNickname ||
        session?.sender?.displayName ||
        session?.username ||
        session?.sender?.userId ||
        session?.userId ||
        "群友"
    ).trim() || "群友"
  );
}

function normalizeNote(rawNote) {
  return String(rawNote ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 60_000) {
    return "不到 1 分钟";
  }
  const totalMinutes = Math.floor(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) {
    return `${minutes} 分钟`;
  }
  if (minutes === 0) {
    return `${hours} 小时`;
  }
  return `${hours} 小时 ${minutes} 分钟`;
}

function formatDisplayLabel(record, steamName) {
  const groupName = String(record?.displayName || record?.userId || "群友").trim();
  const cleanSteamName = String(steamName || "").trim();
  if (!cleanSteamName) return groupName;
  if (cleanSteamName.toLowerCase() === groupName.toLowerCase()) {
    return groupName;
  }
  return `${groupName}（${cleanSteamName}）`;
}

function resolveInGameName(profile) {
  if (profile?.gameName && String(profile.gameName).trim()) {
    return String(profile.gameName).trim();
  }
  return profile?.isNonSteam ? NON_STEAM_GAME_LABEL : UNKNOWN_GAME_LABEL;
}

function sortRecordsForList(recordsObj) {
  const list = Object.values(recordsObj || {});
  list.sort((a, b) => {
    const timeA = Date.parse(a.updatedAt || "") || 0;
    const timeB = Date.parse(b.updatedAt || "") || 0;
    if (timeB !== timeA) return timeB - timeA;
    return String(a.displayName || "").localeCompare(String(b.displayName || ""), "zh-Hans-CN");
  });
  return list;
}

// CommonMark allows escaping all ASCII punctuation. Measure each escaped
// code point as a unit so clipping cannot leave a dangling slash or surrogate.
function listField(value, limit) {
  const text = String(value ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();
  let escaped = "";
  let offset = 0;
  for (const char of text) {
    const token = /[!-/:-@[-`{-~]/u.test(char) ? `\\${char}` : char;
    offset += char.length;
    const budget = offset === text.length ? limit : limit - 1; // Leave room for …
    if (escaped.length + token.length > budget) return escaped + "…";
    escaped += token;
  }
  return escaped;
}

function briefStatus(profile) {
  switch (profile?.status) {
    case "in-game": return "游戏中";
    case "online": return "在线";
    case "offline": return "离线或隐身";
    case "private": return "资料未公开";
    default: return "状态未知";
  }
}

function summaryLine(profile) {
  if (!profile) return "";
  if (!profile.ok || profile.status === "private") return `Steam · ${briefStatus(profile)}`;
  const game = profile.status === "in-game" ? ` · ${listField(profile.gameName, 100)}` : "";
  const name = profile.steamName ? `${listField(profile.steamName, 96)} · ` : "";
  return `Steam · ${name}${briefStatus(profile)}${game}`;
}

// Steam persona states 5 and 6 mean looking to trade and looking to play.
const LIST_PERSONA_ICONS = ["⚪", "🟢", "🔴", "🟡", "🟡", "🤝", "🕹️"];
// Keep the previous eight-unit status allowance, even when nobody is playing.
// This guarantees enough space for an icon and the start of a title on every row.
const LIST_STATUS_RESERVE = 8;

function listStatusIcon(profile) {
  if (!profile?.ok) return "❔";
  switch (profile.status) {
    case "private": return "🔒";
    case "in-game": return "🎮";
    case "online":
    case "offline": return LIST_PERSONA_ICONS[profile.personaState] ?? "❔";
    default: return "❔";
  }
}

function formatListRow(record, index, limit, withStatus) {
  const prefix = `${index}. `;
  const url = inviteUrlFor(record.friendCode);
  const link = name => url ? `[${name}](${url})` : name;
  const suffix = url ? "" : " — 链接不可用";
  const reserve = url && withStatus ? LIST_STATUS_RESERVE : 0;
  const available = limit - prefix.length - link("").length - suffix.length - reserve;
  const noteText = listField(record.note, available - "群友（）".length);
  const note = noteText ? `（${noteText}）` : "";
  const name = listField(record.displayName, available - note.length) || "群友";
  return { record, text: `${prefix}${link(name)}${note}${suffix}`, reserve };
}

function listHeader(count, page, pages, unit) {
  return `🎮 本群 Steam 好友短链（共 ${count} ${unit}）· 第 ${page}/${pages} 页`;
}

// Reserve the widest possible page numbers and status before fetching. Changes
// in online state must not shift a name across pages between two clicks.
function listPages(list, withStatus) {
  const budget = LIST_MAX_LENGTH - listHeader(list.length, list.length, list.length, countUnit(list)).length;
  const pages = [[]];
  let used = 0;
  for (const [i, record] of list.entries()) {
    const row = formatListRow(record, i + 1, budget - 1, withStatus);
    const size = 1 + row.text.length + row.reserve;
    if (pages.at(-1).length >= LIST_PAGE_SIZE || used + size > budget) {
      pages.push([]);
      used = 0;
    }
    pages.at(-1).push(row);
    used += size;
  }
  return pages;
}

function formatListPage(header, rows, profiles) {
  const games = [];
  const lines = [header];
  for (const { record, text, reserve } of rows) {
    const profile = reserve ? profiles.get(record.steamId64) : null;
    const icon = reserve ? listStatusIcon(profile) : "";
    if (icon === "🎮") {
      const title = resolveInGameName(profile);
      games.push({ line: lines.length, title, length: listField(title, LIST_MAX_LENGTH).length });
    }
    lines.push(icon ? `${text} ${icon}` : text);
  }
  // Fit short titles first, then split the remaining space between long ones.
  // Only the allocation order changes. Links stay in registration order.
  let remaining = LIST_MAX_LENGTH - lines.join("\n").length;
  games.sort((a, b) => a.length - b.length);
  for (const [i, { line, title }] of games.entries()) {
    const allowance = Math.floor(remaining / (games.length - i));
    const caption = ` ${listField(title, allowance - 1)}`;
    lines[line] += caption;
    remaining -= caption.length;
  }
  return lines.join("\n");
}

function formatRecordDetail(record, profile) {
  const lines = [
    `• ${record.displayName}`,
    `  好友码：${record.friendCode}`,
    `  SteamID64：${record.steamId64}`,
  ];
  if (profile) lines.push(`  ${summaryLine(profile)}`);
  if (record.note) {
    lines.push(`  备注：${record.note}`);
  }
  lines.push(`  主页：${profileUrlFor(record.steamId64)}`);
  return lines.join("\n");
}

function filterRecordsByQuery(recordsObj, keyword) {
  const list = sortRecordsForList(recordsObj);
  const q = String(keyword ?? "").trim();
  if (!q) return [];
  const lower = q.toLowerCase();
  const parsedId = parseSteamIdentifier(q);
  const targetSteamId64 = parsedId && parsedId.steamId64 ? parsedId.steamId64 : null;
  const targetFriendCode = parsedId && parsedId.friendCode ? parsedId.friendCode : null;

  return list.filter((rec) => {
    if (targetSteamId64 && rec.steamId64 === targetSteamId64) return true;
    if (targetFriendCode && rec.friendCode === targetFriendCode) return true;
    return (
      String(rec.displayName || "").toLowerCase().includes(lower) ||
      String(rec.note || "").toLowerCase().includes(lower) ||
      String(rec.friendCode || "").toLowerCase().includes(lower) ||
      String(rec.steamId64 || "").toLowerCase().includes(lower) ||
      String(rec.userId || "").toLowerCase().includes(lower)
    );
  });
}

function sortStatusEntries(items) {
  return [...items].sort((a, b) => {
    const rankA = STATUS_RANK[a.profile?.status] ?? 99;
    const rankB = STATUS_RANK[b.profile?.status] ?? 99;
    if (rankA !== rankB) return rankA - rankB;
    return String(a.record.displayName || "").localeCompare(
      String(b.record.displayName || ""),
      "zh-Hans-CN"
    );
  });
}

function formatStatusEntry(record, profile) {
  const label = formatDisplayLabel(record, profile?.steamName);
  const status = profile?.status || "error";
  if (status === "in-game") {
    return `🎮 ${label} — 正在玩 ${resolveInGameName(profile)}${profile.richText ? ` · ${profile.richText}` : ""}`;
  }
  if (status === "online") {
    return `🟢 ${label} — 在线`;
  }
  if (status === "offline") {
    return `⚪ ${label} — 离线`;
  }
  if (status === "private") {
    return `🔒 ${label} — 资料未公开`;
  }
  return `⚠️ ${label} — 获取失败`;
}

function formatStatusList(items) {
  const sorted = sortStatusEntries(items);

  let inGameCount = 0;
  let onlineCount = 0;
  for (const item of sorted) {
    if (item.profile?.status === "in-game") inGameCount += 1;
    else if (item.profile?.status === "online") onlineCount += 1;
  }

  const lines = [
    `👀 本群 Steam 实时状态（共 ${sorted.length} ${countUnit(sorted.map(item => item.record))}｜游玩 ${inGameCount}｜在线 ${onlineCount}）`,
  ];
  for (const item of sorted) {
    lines.push(formatStatusEntry(item.record, item.profile));
  }
  return lines.join("\n");
}

function formatNotifyEvent(event) {
  const { groupName, steamName, kind, gameName, prevGame, duration } = event;
  const label = formatDisplayLabel({ displayName: groupName }, steamName);
  const detail = event.richText ? ` · ${event.richText}` : "";
  if (kind === "start") return `🎮 ${label} 开始玩 ${gameName} 了${detail}`;
  if (kind === "switch") return `🎮 ${label} 玩了 ${duration} ${prevGame} 后，开始玩 ${gameName} 了${detail}`;
  return `💤 ${label} 不玩 ${prevGame} 了（本次游玩 ${duration}）`;
}

function gameAppId(game) {
  if (game.isNonSteam) return null;
  // Old snapshots predate appId. An explicit null in new ones is deliberate,
  // e.g. the recent game and the profile header disagreed.
  return game.appId === undefined ? appIdFromUrl(game.gameImageUrl) : normalizeAppId(game.appId);
}

function normalizeGameIdentityName(value) {
  return String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase("en-US");
}

function gameIdentity(game, gameName) {
  if (!gameName) return null;
  const appId = gameAppId(game);
  if (appId) return `app:${appId}`;
  const rawGameId = game?.gameId;
  if (rawGameId !== undefined && rawGameId !== null && String(rawGameId) !== "0" && String(rawGameId) !== "4294967295") {
    return `game:${String(rawGameId)}`;
  }
  const title = normalizeGameIdentityName(gameName);
  if (!title) return null;
  return `${game?.isNonSteam ? "nonsteam" : "name"}:${title}`;
}

function computePollTransitions(records, profilesByAccount, prevSnapshots, nowMs, titles = new Map(), options = {}) {
  const stopConfirmMs = Number.isFinite(options.stopConfirmMs) && options.stopConfirmMs >= 0
    ? options.stopConfirmMs : 0;
  const stopConfirmSamples = Number.isInteger(options.stopConfirmSamples) && options.stopConfirmSamples >= 1
    ? options.stopConfirmSamples : 1;
  const nextSnapshots = {};
  const events = [];
  const isoNow = new Date(nowMs).toISOString();

  for (const record of records) {
    const uid = accountKey(record);
    const prev = prevSnapshots?.[uid]?.steamId64 === record.steamId64 ? prevSnapshots[uid] : null;
    const profile = profilesByAccount.get(uid);

    // Transient fetch failure: preserve previous snapshot and never emit false alerts.
    if (!isUsableProfile(profile, record.steamId64)) {
      if (prev) {
        nextSnapshots[uid] = prev;
      }
      continue;
    }

    const currStatus = profile.status;
    const fromApi = profile.source === "webapi" || profile.source === "steamkit2";
    const source = fromApi ? { source: profile.source } : {};
    // Legacy shortcut sentinels are shared by unrelated games.
    const gameId = profile.gameId;
    if (currStatus === "in-game" && gameId && gameId !== "0" && gameId !== "4294967295") source.gameId = gameId;
    const isNonSteam = currStatus === "in-game" ? Boolean(profile.isNonSteam) : false;
    let currGame = currStatus === "in-game" ? resolveInGameName(profile) : null;
    const steamName = profile.steamName || prev?.steamName || "";
    const avatarUrl = profile.avatarUrl || prev?.avatarUrl || null;
    const currGameImageUrl = currGame ? profile.gameImageUrl || null : null;
    const appId = currGame ? gameAppId(profile) : null;

    // Baseline: first snapshot after enabling watch or after binding a new Steam account.
    if (!prev || prev.onlineState === "private") {
      nextSnapshots[uid] = {
        ...source,
        steamId64: record.steamId64,
        steamName,
        avatarUrl,
        privacyState: profile.privacyState || "unknown",
        onlineState: currStatus,
        gameName: currGame,
        appId,
        isNonSteam,
        gameImageUrl: currGameImageUrl,
        gameStartedAt: currGame ? nowMs : null,
        updatedAt: isoNow,
      };
      continue;
    }

    // Profile switched to private: update silently without emitting misleading stop messages.
    if (currStatus === "private") {
      nextSnapshots[uid] = {
        ...source,
        steamId64: record.steamId64,
        steamName,
        avatarUrl,
        privacyState: profile.privacyState || "private",
        onlineState: "private",
        gameName: null,
        isNonSteam: false,
        gameImageUrl: null,
        gameStartedAt: null,
        updatedAt: isoNow,
      };
      continue;
    }

    const prevGame = prev.gameName || null;
    const prevGameImageUrl = prev.gameImageUrl || null;
    const prevAppId = prevGame ? gameAppId(prev) : null;
    // AppIDs survive language, casing and title changes. If the old page had
    // no usable ID, keep its running timer over the one-time source change.
    const migration = fromApi && !prev.source;
    const currentIdentity = currGame ? gameIdentity({ ...profile, ...source, appId }, currGame) : null;
    const previousIdentity = prevGame ? gameIdentity(prev, prevGame) : null;
    // Prefer a shared stable ID. When one source omits that ID, fall back to
    // the normalized title so a Web API/SteamKit2 handoff cannot split a game.
    // If both IDs are present and disagree, the game really changed.
    let sameGame = false;
    if (source.gameId && prev.gameId) sameGame = source.gameId === prev.gameId;
    else if (appId && prevAppId) sameGame = appId === prevAppId;
    else if (prevGame && currGame) {
      sameGame = normalizeGameIdentityName(prevGame) === normalizeGameIdentityName(currGame) &&
        Boolean(prev.isNonSteam) === isNonSteam;
    }
    // A legacy snapshot may only contain a title while the first API sample
    // supplies an AppID. Preserve that session when both titles agree.
    if (!sameGame && migration && prevGame && currGame &&
        (normalizeGameIdentityName(prevGame) === normalizeGameIdentityName(currGame) || !prevAppId)) sameGame = true;
    if (sameGame && profile.unnamed && prevGame && prevGame.toLowerCase() !== `appid ${appId}` && ((appId && prevAppId === appId) ||
        (source.gameId && prev.gameId === source.gameId))) currGame = prevGame;

    // On a service outage Web API may still show a game just closed or
    // switched away from. Confirm only a contradictory fallback transition.
    // A live friend update never waits for an additional start/switch poll.
    let startedAt = nowMs;
    if (prev.source === "steamkit2" && profile.source === "webapi" && currGame && !sameGame) {
      const identity = currentIdentity || `name:${normalizeGameIdentityName(currGame)}`;
      if (prev.unconfirmedGame?.identity !== identity) {
        const { unconfirmedStopAt, unconfirmedStopCount, ...baseline } = prev;
        nextSnapshots[uid] = { ...baseline, unconfirmedGame: { identity, at: nowMs } };
        continue;
      }
      startedAt = prev.unconfirmedGame.at;
    }
    // A valid online/offline response without a game can be a transient
    // SteamKit2 or Web API observation. Keep the running session while the
    // same game has a chance to return. Old snapshots with only
    // unconfirmedStopAt are treated as their first sample for migration.
    if (prevGame && !currGame) {
      const firstAbsentAt = Number.isFinite(prev.unconfirmedStopAt) ? prev.unconfirmedStopAt : nowMs;
      const absentSamples = Number.isInteger(prev.unconfirmedStopCount)
        ? Math.max(1, prev.unconfirmedStopCount) + 1
        : Number.isFinite(prev.unconfirmedStopAt) ? 2 : 1;
      const elapsed = Math.max(0, nowMs - firstAbsentAt);
      const confirmed = absentSamples >= Math.max(stopConfirmSamples, fromApi ? 2 : 1) && elapsed >= stopConfirmMs;
      if (!confirmed) {
        const { unconfirmedGame, ...baseline } = prev;
        nextSnapshots[uid] = {
          ...baseline,
          unconfirmedStopAt: firstAbsentAt,
          unconfirmedStopCount: absentSamples,
        };
        continue;
      }
    }
    const groupName = String(record?.displayName || record?.userId || "群友").trim();
    let nextGameStartedAt = null;
    let nextGameImageUrl = currGameImageUrl;

    if (!prevGame && currGame) {
      events.push({
        kind: "start",
        userId: record.userId,
        accountKey: uid,
        groupName,
        steamName,
        onlineState: currStatus,
        gameName: currGame,
        ...(profile.richText && { richText: profile.richText }),
        gameId: source.gameId,
        appId,
        prevGame: null,
        duration: null,
        isNonSteam,
        avatarUrl,
        gameImageUrl: currGameImageUrl,
      });
      nextGameStartedAt = startedAt;
    } else if (prevGame && currGame && !sameGame) {
      const startTs = Number.isFinite(prev.gameStartedAt) ? prev.gameStartedAt : nowMs;
      const duration = formatDuration(startedAt - startTs);
      events.push({
        kind: "switch",
        userId: record.userId,
        accountKey: uid,
        groupName,
        steamName,
        onlineState: currStatus,
        gameName: currGame,
        ...(profile.richText && { richText: profile.richText }),
        gameId: source.gameId,
        appId,
        prevGame,
        prevAppId,
        prevGameId: prev.gameId,
        prevIsNonSteam: Boolean(prev.isNonSteam),
        duration,
        isNonSteam,
        avatarUrl,
        gameImageUrl: currGameImageUrl,
      });
      nextGameStartedAt = startedAt;
    } else if (prevGame && !currGame) {
      const startTs = Number.isFinite(prev.gameStartedAt) ? prev.gameStartedAt : nowMs;
      // Use the first confirmed absence as the best estimate of the real exit
      // time. The extra samples only establish that the absence was genuine.
      const end = Number.isFinite(prev.unconfirmedStopAt) ? prev.unconfirmedStopAt : nowMs;
      const duration = formatDuration(end - startTs);
      events.push({
        kind: "stop",
        userId: record.userId,
        accountKey: uid,
        groupName,
        steamName,
        onlineState: currStatus,
        gameName: null,
        prevGame,
        prevAppId,
        prevGameId: prev.gameId,
        prevIsNonSteam: Boolean(prev.isNonSteam),
        duration,
        isNonSteam: Boolean(prev.isNonSteam),
        avatarUrl,
        gameImageUrl: prevGameImageUrl,
      });
      nextGameStartedAt = null;
      nextGameImageUrl = null;
    } else if (prevGame && currGame && sameGame) {
      nextGameStartedAt = Number.isFinite(prev.gameStartedAt) ? prev.gameStartedAt : nowMs;
      nextGameImageUrl = currGameImageUrl || prevGameImageUrl;
    }

    nextSnapshots[uid] = {
      ...source,
      steamId64: record.steamId64,
      steamName,
      avatarUrl,
      privacyState: profile.privacyState || "public",
      onlineState: currStatus,
      gameName: currGame,
      appId: appId || (currGame && sameGame && !isNonSteam ? prevAppId : null),
      isNonSteam,
      gameImageUrl: nextGameImageUrl,
      gameStartedAt: nextGameStartedAt,
      updatedAt: isoNow,
    };
  }

  // Compare, hash, retry and persist only the original names. Text and image
  // are projections of the same events and use the same per-batch titles.
  const messages = events.map(event => formatNotifyEvent(displayEvent(event, titles)));
  return { nextSnapshots, messages, events };
}

function apply(ctx, config = {}) {
  const logger = ctx.logger("steam_friends");
  // Upgrades cancel wakes. Restore the already-enabled invitation loop once
  // from a live group dispatch, independently of the broadcast switch.
  const revision = ctx.pluginMeta?.revision || "local";
  let checkedInvitations = false;
  ctx.middleware((session, next) => {
    if (!checkedInvitations && session.scene === "group" && !session.signal.aborted &&
        typeof ctx.steam?.call === "function") {
      checkedInvitations = true;
      session.background(async bg => {
        const { statePath } = getPaths();
        const previous = await withStoreLock(statePath, bg.signal, () => {
          const state = loadState(statePath);
          const last = state.invitationRevision;
          if (!last || last === revision) return;
          state.invitationRevision = revision;
          saveState(statePath, state);
          return last;
        });
        if (!previous) return;
        try {
          await ctx.wake.in("steam-invitations", 30_000);
        } catch {
          bg.signal.throwIfAborted();
          await withStoreLock(statePath, bg.signal, () => {
            const state = loadState(statePath);
            if (state.invitationRevision !== revision) return;
            state.invitationRevision = previous;
            saveState(statePath, state);
          });
          checkedInvitations = false;
          logger.warn("steam-invitations scheduling failed");
        }
      });
    }
    return next();
  });
  ctx.on("wake", async (event, session) => {
    if (event.key !== "steam-invitations" || session.scene !== "group") return;
    await ctx.wake.in(event.key, 30_000);
    if ((await ctx.steam?.call("Friends.AcceptNext"))?.accepted) {
      await ctx.wake.in(event.key, 3_000);
    }
  });
  const pollIntervalMs =
    typeof config.pollIntervalMs === "number" && config.pollIntervalMs > 0
      ? config.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs =
    typeof config.pollTimeoutMs === "number" && config.pollTimeoutMs >= 0
      ? config.pollTimeoutMs
      : DEFAULT_POLL_TIMEOUT_MS;
  const notifyRenderTimeoutMs =
    typeof config.notifyRenderTimeoutMs === "number" && config.notifyRenderTimeoutMs >= 0
      ? config.notifyRenderTimeoutMs
      : DEFAULT_NOTIFY_RENDER_TIMEOUT_MS;
  const gameStopConfirmMs =
    typeof config.gameStopConfirmMs === "number" && config.gameStopConfirmMs >= 0
      ? config.gameStopConfirmMs
      : DEFAULT_GAME_STOP_CONFIRM_MS;
  const gameStopConfirmSamples =
    Number.isInteger(config.gameStopConfirmSamples) && config.gameStopConfirmSamples >= 1
      ? config.gameStopConfirmSamples
      : DEFAULT_GAME_STOP_CONFIRM_SAMPLES;
  const concurrency =
    typeof config.concurrency === "number" && config.concurrency > 0
      ? config.concurrency
      : DEFAULT_CONCURRENCY;
  const maxRenderFiles =
    typeof config.maxRenderFiles === "number" && config.maxRenderFiles > 0
      ? config.maxRenderFiles
      : MAX_RENDER_FILES;
  const nowFn = typeof config.now === "function" ? config.now : () => Date.now();
  const statusCardRenderer =
    typeof config.renderStatusCard === "function" ? config.renderStatusCard : renderStatusCard;
  const valueCardRenderer = config.renderValueCard || renderValueCard;
  const notifyCardRenderer =
    typeof config.renderNotifyCard === "function" ? config.renderNotifyCard : renderNotifyCard;

  const resolveTitles = createTitleResolver({
    fetchStore: config.fetchStore, fetchTitle: config.fetchTitle,
    titleTimeoutMs: config.titleTimeoutMs,
    now: nowFn,
  });
  const { estimateLibrary, lookupPrice } = createPricing(ctx, {
    cachedTitleId: resolveTitles.cachedId,
    fetchItad: config.fetchItad, itadTimeoutMs: config.itadTimeoutMs, itadBudgetMs: config.itadBudgetMs, fetchSearch: config.fetchSearch,
    now: nowFn, getPaths, formatDuration, fetchPrices: config.fetchPrices,
    fetchStoreItems: config.fetchStoreItems, storeItemsTimeoutMs: config.storeItemsTimeoutMs,
    priceDelayMs: config.priceDelayMs, priceTimeoutMs: config.priceTimeoutMs,
  });
  const web = createSummaryReader(config);
  const summaries = createPresenceReader(ctx, web, config, resolveTitles);
  const fetcher = createProfileFetcher({
    fetchProfile: config.fetchProfile,
    fetchHtml: config.fetchHtml,
    fetchMiniprofile: config.fetchMiniprofile,
    fetchXml: config.fetchXml,
    resolveVanity: config.resolveVanity,
    timeoutMs: config.timeoutMs,
  });

  function getPaths() {
    return resolvePaths(config);
  }

  const imageCache =
    config.imageCache ||
    createImageCache({
      getCacheDir: () => getPaths().cacheDir,
      fetchBuffer: config.fetchImageBuffer,
      now: nowFn,
      avatarTtlMs: config.avatarTtlMs,
      gameTtlMs: config.gameTtlMs,
      timeoutMs: config.imageTimeoutMs,
    });

  // A slow transport or render must not disclose a former binding. Polls
  // perform their own locked revalidation immediately before delivery.
  function stillBound(records) {
    const current = accountIndex(loadRecords(getPaths().dataPath));
    return records.every(rec => {
      const live = current[accountKey(rec)];
      return live?.steamId64 === rec.steamId64 && live.updatedAt === rec.updatedAt &&
        live.displayName === rec.displayName;
    });
  }

  async function readSummaries(records, signal) {
    if (!summaries) return new Map();
    const results = await summaries(records.map(record => record.steamId64), signal);
    signal?.throwIfAborted();
    return results;
  }

  async function details(records, session) {
    const profiles = await readSummaries(records, session.signal);
    if (!stillBound(records)) return [BINDING_CHANGED];
    return records.map(record => formatRecordDetail(record, profiles.get(record.steamId64)));
  }

  async function buildList(session, requested, fromButton) {
    const { dataPath } = getPaths();
    const store = loadRecords(dataPath);
    const list = sortRecordsForList(accountIndex(store));
    if (list.length === 0) {
      return { content: "本群还没有人登记 Steam 好友码～\n发送 /steam 绑定 <好友码> [备注] 或直接 /steam <好友码> [备注] 即可登记。" };
    }
    const groups = listPages(list, Boolean(summaries));
    const pages = groups.length;
    if (!fromButton && requested > pages) return { content: `当前共 ${pages} 页，请输入 1 到 ${pages} 的页码。` };
    // Old buttons can outlive an unbind. Fall back to the last remaining page.
    const page = Math.min(requested, pages);
    const rows = groups[page - 1];
    const pageRecords = rows.map(row => row.record);
    const profiles = await readSummaries(pageRecords, session.signal);
    if (!stillBound(pageRecords)) return { content: BINDING_CHANGED };
    const text = formatListPage(listHeader(list.length, page, pages, countUnit(list)), rows, profiles);
    const userId = session.userId;
    if (pages === 1 || !userId) return { content: text, page };
    const options = { userId, payload: { userId, page, pages } };
    const result = [h.text(text)];
    if (page > 1) result.push(h.button("上一页", "steam-list-prev", options));
    if (page < pages) result.push(h.button("下一页", "steam-list-next", { ...options, primary: true }));
    return { content: result, page };
  }

  async function handleList(session, requested = 1) {
    return (await buildList(session, requested, false)).content;
  }

  // Both directions on one message share a lock. Other lists stay independent.
  const turning = new Set();
  const recentTurns = new Map();
  ctx.on("button", async (event, session) => {
    if (event?.id !== "steam-list-prev" && event?.id !== "steam-list-next") return;
    const { userId, page, pages } = event.payload ?? {};
    if (!userId || userId !== session.userId || !Number.isSafeInteger(page) ||
        !Number.isSafeInteger(pages) || page < 1 || page > pages || pages > 0xffffffff) return;
    const target = page + (event.id === "steam-list-prev" ? -1 : 1);
    if (target < 1 || target > pages) return;

    // Only the host's original button message is a recall target. Never use
    // payload IDs, quoted messages, or a last-sent fallback. SDK recall trims IDs.
    const source = event.messageId;
    if (typeof source !== "string" || !source || source.trim() !== source || source !== session.messageId) return;
    const key = JSON.stringify([session.conversationId, source]);
    if (turning.has(key) || recentTurns.get(key) > nowFn()) return;
    turning.add(key);
    let delivered = false;
    try {
      const next = await buildList(session, target, true);
      let receipt;
      try {
        receipt = await session.send(next.content);
      } catch {
        return; // Delivery is unknown. Never retry automatically.
      }
      delivered = receipt?.status === "delivered";
      // A fallback after the list shrank is not the requested page.
      if (!delivered || next.page !== target || session.signal.aborted ||
          (typeof receipt.messageId === "string" && receipt.messageId.trim() === source)) return;
      try {
        await session.recall(source);
      } catch {
        // Expired or rejected recalls leave the new page as the only reply.
      }
    } finally {
      turning.delete(key);
      // Allow a deliberate retry after a failed send. Suppress stale clicks
      // after delivery even when the platform could not remove the source.
      recentTurns.delete(key);
      recentTurns.set(key, nowFn() + (delivered ? 300_000 : 3_000));
      if (recentTurns.size > 512) recentTurns.delete(recentTurns.keys().next().value);
    }
  });

  async function inviteBoundAccount(record, friendIds, parent) {
    const steamid = record.steamId64;
    if (friendIds?.has(steamid)) return "";
    const failed = "未能自动发送 Steam 好友申请，你可以手动加我。";
    const unknown = "未能确认 Steam 好友申请是否发出，请查看 Steam 通知或手动加我。";
    if (!friendIds) return failed;
    let attempted = false;
    try {
      const steam = ctx.steam;
      const signal = AbortSignal.any([parent, AbortSignal.timeout(config.friendRequestTimeoutMs ?? 3500)]);
      const account = await bounded(() => steam.call("Account.Status"), signal);
      if (account?.steamId === steamid) return "";
      if (account?.status !== "online" || typeof account.steamId !== "string" || !fromSteamId64(account.steamId)) return failed;
      const reply = await bounded(() => {
        if (!stillBound([record])) return;
        attempted = true;
        return steam.call("Player.AddFriend", { steamid });
      }, signal);
      // EFriendRelationship.Friend (including an accepted incoming request)
      // and RequestInitiator are distinct from a newly sent invitation.
      if (reply?.friend_relationship === 3) return "我们已经是 Steam 好友了。";
      if (reply?.result !== undefined && reply.result !== 1) return failed;
      if (reply?.invite_sent === true) return "已向你发送 Steam 好友申请，记得通过一下。";
      if (reply?.friend_relationship === 4) return "Steam 好友申请正在等待你通过。";
      return unknown;
    } catch {
      // Once dispatched, a timeout or disconnect does not prove failure.
      // Do not retry a write or leak the transport error into the reply.
      parent.throwIfAborted();
      return attempted ? unknown : failed;
    }
  }

  async function handleBind(session, rawToken, rawNote, isAlt = false) {
    const idToken = String(rawToken ?? "").trim();
    if (!idToken) {
      return `请提供好友码、17 位 SteamID64 或主页链接，例如\n/steam ${isAlt ? "绑定小号" : "绑定"} 123456789 喜欢玩CS2`;
    }

    const note = normalizeNote(rawNote);
    if ([...note].length > MAX_NOTE_LENGTH) {
      return `备注最多 ${MAX_NOTE_LENGTH} 字（当前 ${[...note].length} 字），请精简后重试。`;
    }

    let parsed = parseSteamIdentifier(idToken);
    if (!parsed) {
      return INVALID_ID_TEXT;
    }

    if (parsed.kind === "vanityUrl") {
      const resolvedId64 = await fetcher.resolveVanity(parsed.vanity, {
        signal: session.signal,
      });
      const converted = resolvedId64 ? fromSteamId64(resolvedId64, "profileUrl") : null;
      if (!converted) {
        return `未能解析自定义 Steam 主页（${parsed.vanity}），请改用好友码、17 位 SteamID64 或 profiles 主页链接。`;
      }
      parsed = converted;
    }

    const userId = String(session?.userId || session?.sender?.userId || "").trim();
    if (!userId) {
      return "无法识别当前用户信息，绑定失败。";
    }

    // Verify the exact account before taking the write lock. A private Steam
    // account is a valid binding. An outage or omission cannot replace one.
    // Do not consult the private roster for an unbound account. Keep the
    // existing exact Web API verification requirement for all writes.
    const verified = web && await web([parsed.steamId64], session.signal);
    session.signal.throwIfAborted();
    const checked = verified?.get(parsed.steamId64);
    if (summaries && !isUsableProfile(checked, parsed.steamId64)) {
      return checked?.error === "missing player"
        ? "Steam 未返回该账号的资料，未更改绑定。请核对好友码或稍后再试。"
        : "暂时无法核验 Steam 账号，未更改绑定。请稍后再试。";
    }
    const displayName = getSenderDisplayName(session);
    const { dataPath, statePath } = getPaths();
    const result = await withStoreLock(statePath, session.signal, () => {
      const store = loadRecords(dataPath);
      const main = store.records[userId];
      const alts = altsFor(store, userId);
      const index = alts.findIndex(alt => alt.steamId64 === parsed.steamId64);
      if (isAlt && main?.steamId64 === parsed.steamId64) return "这个账号已是你的主号，不能重复登记为小号。";
      if (!isAlt && index !== -1) return "这个账号已是你的小号。如需改为主号，请先解绑该小号。";
      const record = {
        userId, displayName, friendCode: parsed.friendCode, steamId64: parsed.steamId64,
        note, updatedAt: new Date(nowFn()).toISOString(),
      };
      if (isAlt) {
        alts[index === -1 ? alts.length : index] = record;
        store.alts[userId] = alts;
      } else {
        store.records[userId] = record;
      }
      saveRecords(dataPath, store);
      const key = accountKey({ ...record, isAlt });
      const updated = isAlt ? index !== -1 : Boolean(main);
      const changed = !updated || (!isAlt && main.steamId64 !== parsed.steamId64);
      if (changed) resetSnapshot(statePath, key);
      return { record: accountIndex(store)[key], updated, changed };
    });
    if (typeof result === "string") return result;
    const { record, updated, changed } = result;
    // Share the post-commit roster read with the summary. Metadata-only
    // updates never send another request, even if the first one timed out.
    const friends = changed && session.scene === "group"
      ? await selectedFriends(ctx, [record.steamId64], session.signal, config.friendsTimeoutMs)
      : null;
    const lines = [
      `✅ 已${updated ? "更新" : "绑定"} Steam 好友码`,
      `群友：${record.displayName}`,
      `好友码：${record.friendCode}`,
      `SteamID64：${record.steamId64}`,
    ];
    if (record.note) lines.push(`备注：${record.note}`);
    if (checked) {
      const profiles = await summaries([parsed.steamId64], session.signal, verified, friends);
      lines.push(summaryLine(profiles.get(parsed.steamId64)));
    }
    lines.push(`主页：${parsed.profileUrl}`);
    if (friends) {
      const notice = await inviteBoundAccount(record, friends.friendIds, session.signal);
      if (notice) lines.push(notice);
    }
    session.signal.throwIfAborted();
    return stillBound([record]) ? lines.join("\n") : BINDING_CHANGED;
  }

  // Called with the store lock held. Never reset a sibling account's timer.
  function resetSnapshot(statePath, key) {
    try {
      const state = loadState(statePath);
      if (state.snapshots[key]) {
        delete state.snapshots[key];
        saveState(statePath, state);
      }
    } catch (err) {
      logger.warn("failed to reset Steam snapshot:", err);
    }
  }

  async function handleFind(session, rawKeyword) {
    const { dataPath } = getPaths();
    const index = accountIndex(loadRecords(dataPath));
    const nonSelfMentions = getNonSelfMentions(session);

    if (nonSelfMentions.length > 0) {
      const found = [];
      const missing = [];
      for (const m of nonSelfMentions) {
        const rows = accountsFor(index, m.userId);
        if (rows.length) found.push(...rows);
        else missing.push(m.label);
      }
      if (found.length === 0) {
        return `未找到 ${missing.join("、")} 的 Steam 好友码记录。`;
      }
      const lines = [`🔍 查询结果（共 ${found.length} 条）`];
      lines.push(...await details(found, session));
      if (missing.length > 0) {
        lines.push(`未绑定：${missing.join("、")}`);
      }
      return lines.join("\n");
    }

    const keyword = String(rawKeyword ?? "").trim();
    if (!keyword) {
      if (session?.replyTo?.senderUserId && !session.replyTo.self) {
        const rows = accountsFor(index, String(session.replyTo.senderUserId));
        if (rows.length) {
          return `🔍 查询结果\n${(await details(rows, session)).join("\n")}`;
        }
        const replyName =
          session.replyTo.senderMemberNickname ||
          session.replyTo.senderNickname ||
          session.replyTo.senderUserId;
        return `未找到 ${replyName} 的 Steam 好友码记录。`;
      }
      return "请提供要查询的关键词或 @某人，例如：/steam 查 昵称";
    }

    const matched = filterRecordsByQuery(index, keyword);
    if (matched.length === 0) {
      return `未找到与「${keyword}」相关的 Steam 好友码记录。`;
    }

    const lines = [`🔍 查询「${keyword}」（共 ${matched.length} 条）`];
    lines.push(...await details(matched, session));
    return lines.join("\n");
  }

  async function handleUnbind(session, isAlt = false, token = "") {
    const userId = String(session?.userId || session?.sender?.userId || "").trim();
    if (!userId) return "无法识别当前用户信息，解绑失败。";
    const id = token && parseSteamIdentifier(token);
    if (isAlt && token && !id?.steamId64) return "请使用 /steam 解绑小号 [好友码]。";
    const { dataPath, statePath } = getPaths();
    return withStoreLock(statePath, session.signal, () => {
      const store = loadRecords(dataPath);
      const alts = altsFor(store, userId);
      let existing;
      if (isAlt) {
        if (!alts.length || (!token && alts.length > 1)) return chooseAlt(alts, "解绑小号");
        const index = token ? alts.findIndex(alt => alt.steamId64 === id.steamId64) : 0;
        if (index < 0) return "没有找到你绑定的这个小号，未更改绑定。";
        [existing] = alts.splice(index, 1);
        if (!alts.length) delete store.alts[userId];
      } else {
        existing = store.records[userId];
        if (!existing) return alts.length ? "你还没有绑定主号。解绑小号请用 /steam 解绑小号 [好友码]。" : "你还没有绑定 Steam 好友码。";
        delete store.records[userId];
      }
      saveRecords(dataPath, store);
      resetSnapshot(statePath, accountKey({ ...existing, isAlt }));
      const kind = isAlt ? "小号" : alts.length ? "主号" : "好友码";
      return `已解绑你的 Steam ${kind}（原好友码：${existing.friendCode}）。`;
    });
  }

  async function valueProfile(steamId64, parent) {
    const timeoutMs = config.valueProfileTimeoutMs ?? 6_000;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
    // Reserve the last second of the default budget for a snapshot avatar if Steam stalls.
    const lookup = AbortSignal.any([signal, AbortSignal.timeout(Math.floor(timeoutMs * 5 / 6))]);
    let live;
    try {
      const profiles = await bounded(() => readSummaries([{ steamId64 }], lookup), lookup);
      const profile = profiles.get(steamId64);
      if (profile?.ok && profile.steamId64 === steamId64) live = profile;
    } catch { parent.throwIfAborted(); }

    async function avatar(url) {
      if (!url || signal.aborted) return;
      try {
        return await bounded(() => imageCache.getAvatarDataUri(url, { signal, fallback: null }), signal);
      } catch { parent.throwIfAborted(); }
    }

    let steamName = live?.steamName;
    let avatarDataUri = await avatar(live?.avatarUrl);
    if (!steamName || !avatarDataUri) {
      let snapshot;
      try {
        const { snapshots } = loadState(getPaths().statePath);
        snapshot = Object.values(snapshots).find(row => row?.steamId64 === steamId64);
      } catch { /* A bad snapshot must not discard usable live fields. */ }
      steamName ||= cleanText(snapshot?.steamName, 128);
      if (!avatarDataUri && snapshot?.avatarUrl !== live?.avatarUrl) {
        avatarDataUri = await avatar(snapshot?.avatarUrl);
      }
    }
    return { steamName, avatarDataUri };
  }

  async function handleValue(session, input) {
    const mentions = getNonSelfMentions(session);
    if (mentions.length > 1) return "一次只能估算一个游戏库，请只 @ 一位群友。";
    const index = accountIndex(loadRecords(getPaths().dataPath));
    const userId = mentions[0]?.userId || session.userId;
    let record, parsed;
    if (mentions.length || !input) {
      record = index[userId];
      if (!record) return mentions.length ? "这位群友还没有绑定主号，可用好友码估价。" :
        "你还没有绑定主号。可用 /steam 绑定 <好友码>，或直接 /steam 估价 <好友码>。";
    } else if (/^(小号|alt)$/i.test(input)) {
      const alts = accountsFor(index, userId).filter(rec => rec.isAlt);
      if (alts.length !== 1) return chooseAlt(alts, "估价");
      record = alts[0];
    } else {
      parsed = /^\d+$/.test(input) && parseSteamIdentifier(input);
      if (!parsed?.steamId64) return "请使用 /steam 估价 [小号/alt/@某人/好友码/SteamID64]。";
      // Direct lookups can identify the caller's own alt, never another member's binding.
      record = accountsFor(index, session.userId).find(rec => rec.steamId64 === parsed.steamId64);
    }
    const { steamId64, friendCode } = record || parsed;
    const valid = () => !record || stillBound([record]);
    const report = await estimateLibrary(steamId64, session.signal);
    if (!valid()) return BINDING_CHANGED;
    if (typeof report === "string") return report;
    try {
      const games = [...new Set([...report.expensive, ...report.longest])];
      const [profile, covers] = await Promise.all([
        valueProfile(steamId64, session.signal),
        localizedCovers(games.map(g => g.capsule), imageCache, session.signal, config.coverTimeoutMs ?? 3200, 5),
      ]);
      session.signal.throwIfAborted();
      if (!valid()) return BINDING_CHANGED;
      for (const game of games) game.gameImageDataUri = covers.get(game.capsule);
      const accountLabel = record ? record.accountLabel || "主号" : "";
      const groupName = record?.accountLabel ? record.displayName.slice(`【${accountLabel}】`.length) : record?.displayName;
      const data = { ...report, ...profile, accountLabel, groupName: cleanText(groupName, 128), friendCode, nowMs: nowFn() };
      const signal = AbortSignal.any([session.signal, AbortSignal.timeout(config.valueRenderTimeoutMs ?? 10_000)]);
      const result = await bounded(() => valueCardRenderer(data, { signal }), signal);
      session.signal.throwIfAborted();
      if (!valid()) return BINDING_CHANGED;
      if (detectImageMime(result?.png) !== "image/png" || result.png.length < 45 ||
          result.png.subarray(-8, -4).toString("ascii") !== "IEND") throw new Error("Invalid value card");
      const file = saveRenderedPng(getPaths().rendersDir, "value", result.png, maxRenderFiles);
      return h.image(file, "Steam 游戏库估价");
    } catch {
      session.signal.throwIfAborted();
      return valid() ? "Steam 估价图片生成失败，请稍后再试。" : BINDING_CHANGED;
    }
  }

  async function buildStatusRenderItems(sortedEntries, prevSnapshots, signal) {
    const covers = await localizedCovers(sortedEntries.map(entry => entry.capsule), imageCache, signal, config.coverTimeoutMs);
    return mapWithConcurrency(sortedEntries, DEFAULT_IMAGE_CONCURRENCY, async ({ record, profile, capsule }) => {
      const status = profile?.status || "error";
      const snapshot = prevSnapshots?.[accountKey(record)];
      const prevSnap = snapshot?.steamId64 === record.steamId64 ? snapshot : null;
      const avatarUrl = profile?.avatarUrl || prevSnap?.avatarUrl || null;
      const isNonSteam = status === "in-game" ? Boolean(profile?.isNonSteam) : false;
      const gameName = status === "in-game" ? resolveInGameName(profile) : null;
      const gameImageUrl = status === "in-game" ? profile?.gameImageUrl || null : null;

      const avatarDataUri = await imageCache.getAvatarDataUri(avatarUrl, {
        signal,
        fallback: DEFAULT_AVATAR_DATA_URI,
      });

      let gameImageDataUri = null;
      if (status === "in-game") {
        const capsuleFallback = isNonSteam
          ? NON_STEAM_CAPSULE_DATA_URI
          : DEFAULT_GAME_CAPSULE_DATA_URI;
        gameImageDataUri = covers.get(capsule) || (gameImageUrl && gameImageUrl !== capsule
          ? await imageCache.getGameCapsuleDataUri(gameImageUrl, { signal, fallback: capsuleFallback })
          : capsuleFallback);
      }

      return {
        userId: record.userId,
        accountLabel: record.accountLabel,
        groupName: String(record.displayName || record.userId || "群友").trim(),
        steamName: String(profile?.steamName || prevSnap?.steamName || "").trim(),
        status,
        gameName,
        ...(status === "in-game" && profile.richText && { richText: profile.richText }),
        isNonSteam,
        avatarDataUri,
        gameImageDataUri,
      };
    });
  }

  async function buildNotifyRenderEvents(events, signal, titles) {
    const urls = events.map(ev => ev.kind === "stop"
      ? displayCapsule(titles, ev.prevAppId, ev.prevGame, ev.prevIsNonSteam)
      : displayCapsule(titles, ev.appId, ev.gameName, ev.isNonSteam));
    const covers = await localizedCovers(urls, imageCache, signal, config.coverTimeoutMs);
    return mapWithConcurrency(events, DEFAULT_IMAGE_CONCURRENCY, async (ev, index) => {
      const avatarDataUri = await imageCache.getAvatarDataUri(ev.avatarUrl, {
        signal,
        fallback: DEFAULT_AVATAR_DATA_URI,
      });

      const fallback = ev.kind === "stop" ? null :
        ev.isNonSteam ? NON_STEAM_CAPSULE_DATA_URI : DEFAULT_GAME_CAPSULE_DATA_URI;
      const gameImageDataUri = covers.get(urls[index]) || (ev.gameImageUrl && ev.gameImageUrl !== urls[index]
        ? await imageCache.getGameCapsuleDataUri(ev.gameImageUrl, { signal, fallback })
        : fallback);

      return {
        ...ev,
        avatarDataUri,
        gameImageDataUri,
      };
    });
  }

  async function handleStatus(session, rawFilter) {
    const { dataPath, statePath, rendersDir } = getPaths();
    const index = accountIndex(loadRecords(dataPath));
    const allRecords = sortRecordsForList(index);
    if (allRecords.length === 0) {
      return "本群还没有人绑定 Steam 好友码，先发送 /steam 绑定 <好友码> 登记吧！";
    }

    let targetRecords = allRecords;
    let filterLabel = "";
    const nonSelfMentions = getNonSelfMentions(session);
    const filterText = String(rawFilter ?? "").trim();

    if (nonSelfMentions.length > 0) {
      targetRecords = nonSelfMentions.flatMap(m => accountsFor(index, m.userId));
      if (targetRecords.length === 0) {
        return `未找到 ${nonSelfMentions.map((m) => m.label).join("、")} 的 Steam 绑定记录。`;
      }
      filterLabel =
        targetRecords.length === 1
          ? targetRecords[0].displayName
          : `筛选 ${targetRecords.length} ${countUnit(targetRecords)}`;
    } else if (filterText) {
      targetRecords = filterRecordsByQuery(index, filterText);
      if (targetRecords.length === 0) {
        return `未找到与「${filterText}」相关的 Steam 绑定记录。`;
      }
      filterLabel =
        targetRecords.length === 1 ? targetRecords[0].displayName : `「${filterText}」`;
    }

    const profiles = await readSummaries(targetRecords, session.signal);
    if (!stillBound(targetRecords)) return BINDING_CHANGED;
    // Only interactive cards use the public Community fallback. A missing
    // summary must never make a poll infer a change from another source.
    const missing = [...new Set(targetRecords.map(record => record.steamId64))].filter(id => {
      const item = profiles.get(id);
      if (!summaries) return true;
      return item?.ok === false && !["unknown visibility", "duplicate player", "invalid id", "HTTP 429"].includes(item.error);
    });
    if (missing.length) {
      const signal = AbortSignal.any([session.signal, AbortSignal.timeout(15_000)]);
      await mapWithConcurrency(missing, concurrency, async id => {
        if (signal.aborted) return;
        try {
          const profile = await bounded(() => fetcher.fetchProfile(id, { signal }), signal);
          if (profile.steamId64 === id) profiles.set(id, profile);
        } catch {
          session.signal.throwIfAborted();
        }
      });
    }
    session.signal.throwIfAborted();
    const entries = targetRecords.map(record => ({
      record, profile: profiles.get(record.steamId64) || makeErrorProfile(record.steamId64, "unavailable"),
    }));

    const ids = entries.map(({ record, profile }) =>
      profile.status === "in-game" && isUsableProfile(profile, record.steamId64) ? gameAppId(profile) : null
    );
    const titles = await resolveTitles(ids, session.signal);
    session.signal?.throwIfAborted();
    const sortedEntries = sortStatusEntries(entries.map(({ record, profile }, i) => {
      if (profile.status !== "in-game") return { record, profile };
      if (profile.privacyState === "private") return { record, profile: { status: "private" } };
      if (profile.ok === false || profile.steamId64 !== record.steamId64) {
        return { record, profile: { status: "error" } };
      }
      const gameName = displayName(titles, ids[i], profile.gameName, profile.isNonSteam);
      const capsule = displayCapsule(titles, ids[i], profile.gameName, profile.isNonSteam);
      return { record, profile: { ...profile, gameName }, capsule };
    }));
    const fallbackText = formatStatusList(sortedEntries);

    try {
      let prevSnapshots = {};
      try {
        prevSnapshots = loadState(statePath).snapshots || {};
      } catch {
        prevSnapshots = {};
      }

      const items = await buildStatusRenderItems(sortedEntries, prevSnapshots, session.signal);
      const rendered = await statusCardRenderer(
        {
          items,
          nowMs: nowFn(),
          filterLabel,
        },
        { signal: session.signal }
      );
      if (!rendered || !Buffer.isBuffer(rendered.png) || rendered.png.length === 0) {
        throw new Error("Status card renderer returned empty PNG");
      }
      if (!stillBound(targetRecords)) return BINDING_CHANGED;
      const pngPath = saveRenderedPng(rendersDir, "status", rendered.png, maxRenderFiles);
      return h.image(pngPath, "Steam 好友状态");
    } catch (err) {
      if (session.signal?.aborted) throw err;
      logger.warn("failed to render steam status card, falling back to text:", err);
      return stillBound(targetRecords) ? fallbackText : BINDING_CHANGED;
    }
  }

  const watch = installPolling(ctx, {
    logger, getPaths, wakeKey: WAKE_KEY, pollIntervalMs, pollTimeoutMs, notifyRenderTimeoutMs,
    concurrency, now: nowFn, fetcher, summaries,
    computePollTransitions: (records, profiles, snapshots, observed, titles) =>
      computePollTransitions(records, profiles, snapshots, observed, titles, {
        stopConfirmMs: gameStopConfirmMs,
        stopConfirmSamples: gameStopConfirmSamples,
      }),
    async render(events, nowMs, signal, titles) {
      // The same metadata supplies the localized caption and capsule. Keep
      // titles available for text even if the subsequent image rendering fails.
      await resolveTitles(events.flatMap(event => [event.appId, event.prevAppId]), signal, titles);
      signal.throwIfAborted();
      const images = await buildNotifyRenderEvents(events, signal, titles);
      signal.throwIfAborted();
      const localized = images.map(event => displayEvent(event, titles));
      const rendered = await notifyCardRenderer({ events: localized, nowMs }, { signal });
      signal.throwIfAborted();
      if (!Buffer.isBuffer(rendered?.png) || !rendered.png.length) throw new Error("Empty PNG");
      const file = saveRenderedPng(getPaths().rendersDir, "notify", rendered.png, maxRenderFiles);
      return h.image(file, "Steam 好友动态");
    },
  });

  async function handleWatch(session, rawMode) {
    const { dataPath, statePath } = getPaths();
    const mode = String(rawMode ?? "").trim().toLowerCase();
    const interval = pollIntervalMs % 60_000 === 0
      ? `${pollIntervalMs / 60_000} 分钟` : `${Math.max(1, Math.round(pollIntervalMs / 1000))} 秒`;
    if (!mode) {
      const state = loadState(statePath);
      const accounts = Object.values(accountIndex(loadRecords(dataPath)));
      const statusText = state.watchEnabled ? "已开启" : "已关闭";
      const last = state.poll.history?.at(-1);
      const summary = last && state.watchEnabled
        ? `\n最近一轮于 ${new Date(last.at + 8 * 3600_000).toISOString().slice(11, 19)} 开始，${last.result === "running" ? "正在检查" : `成功获取 ${last.ok}/${last.total} ${countUnit(accounts)}`}。`
        : "";
      return `Steam 游戏状态播报当前：${statusText}（已绑定 ${accounts.length} ${countUnit(accounts)}，轮询间隔 ${interval}）。${summary}\n发送 /steam 播报 开 或 /steam 播报 关 切换。`;
    }
    if (WATCH_ON_TOKENS.has(mode)) {
      const { changed, scheduled } = await watch.setEnabled(true, session.signal);
      if (!scheduled) return "播报设置已保存，但定时任务安排失败，请稍后重试 /steam 播报 开。";
      if (!changed) return `Steam 状态播报已处于开启状态（每 ${interval} 检查一次）。`;
      const accounts = Object.values(accountIndex(loadRecords(dataPath)));
      const hint = accounts.length ? "" : "\n提示：当前尚无人绑定好友码，绑定后会自动纳入监控。";
      return `✅ 已开启 Steam 状态播报（每 ${interval} 检查一次，首轮仅记录基线状态，不误报）。${hint}`;
    }
    if (WATCH_OFF_TOKENS.has(mode)) {
      const { changed } = await watch.setEnabled(false, session.signal);
      return changed ? "🛑 已关闭 Steam 状态播报。" : "Steam 状态播报原本就是关闭状态。";
    }
    return "参数无效，请使用：/steam 播报 开 或 /steam 播报 关";
  }

  ctx
    .command("steam [input:text]", "Steam好友码记录与查询", { permission: "all" })
    .alias("好友码", "steamid")
    .usage("/steam [绑定|绑定小号|列表|查|状态|播报|估价|查价|解绑|解绑小号|帮助]")
    .action(async ({ session, rest }) => {
      const raw = String(rest ?? "").trim();
      const { first, rest: afterFirst } = splitFirstToken(raw);
      const lowerFirst = first.toLowerCase();

      if (!first) {
        if (getNonSelfMentions(session).length > 0) {
          return handleFind(session, "");
        }
        return handleList(session);
      }

      if (LIST_CMDS.has(lowerFirst)) {
        if (!afterFirst) return handleList(session);
        const page = Number(afterFirst);
        if (!/^\d+$/.test(afterFirst) || !Number.isSafeInteger(page) || page < 1) {
          return "页码须为正整数，例如 /steam 列表 2。";
        }
        return handleList(session, page);
      }

      if (HELP_CMDS.has(lowerFirst)) {
        return HELP_TEXT;
      }

      if (BIND_CMDS.has(lowerFirst) || BIND_ALT_CMDS.has(lowerFirst)) {
        const { first: idToken, rest: noteText } = splitFirstToken(afterFirst);
        return handleBind(session, idToken, noteText, BIND_ALT_CMDS.has(lowerFirst));
      }

      if (UNBIND_ALT_CMDS.has(lowerFirst)) return handleUnbind(session, true, afterFirst);
      if (VALUE_CMDS.has(lowerFirst)) return handleValue(session, afterFirst);
      if (PRICE_CMDS.has(lowerFirst)) {
        const result = await lookupPrice(afterFirst, session.signal);
        return typeof result === "string" ? result : formatPrice(result);
      }

      if (FIND_CMDS.has(lowerFirst)) {
        return handleFind(session, afterFirst);
      }

      if (UNBIND_CMDS.has(lowerFirst)) {
        return handleUnbind(session);
      }

      if (STATUS_CMDS.has(lowerFirst)) {
        return handleStatus(session, afterFirst);
      }

      if (WATCH_CMDS.has(lowerFirst)) {
        const { first: modeToken } = splitFirstToken(afterFirst);
        return handleWatch(session, modeToken);
      }

      // Quick bind: /steam <好友码|SteamID64|主页链接> [备注]
      if (parseSteamIdentifier(first)) {
        return handleBind(session, first, afterFirst);
      }

      return `${INVALID_ID_TEXT}\n发送 /steam 帮助 查看全部指令用法。`;
    });

}

module.exports = {
  name: "steam_friends",
  inject: { steam: { required: false } },
  apply,
  WAKE_KEY,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_POLL_TIMEOUT_MS,
  DEFAULT_NOTIFY_RENDER_TIMEOUT_MS,
  DEFAULT_GAME_STOP_CONFIRM_MS,
  DEFAULT_GAME_STOP_CONFIRM_SAMPLES,
  HELP_TEXT,
  formatDuration,
  formatDisplayLabel,
  sortStatusEntries,
  formatStatusList,
  computePollTransitions,
};
