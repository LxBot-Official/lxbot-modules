"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { fromAccountId, fromSteamId64 } = require("./steam_id.cjs");

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 10_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const NON_STEAM_GAME_LABEL = "非 Steam 游戏";
const UNKNOWN_GAME_LABEL = "未知游戏";

const STATUS_RANK = Object.freeze({
  "in-game": 0,
  online: 1,
  offline: 2,
  private: 3,
  error: 4,
});

function decodeXmlEntities(str) {
  if (!str) return "";
  return String(str).replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g,
    (match, entity) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        default: {
          if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const cp = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
              ? String.fromCodePoint(cp)
              : match;
          }
          if (entity.startsWith("#")) {
            const cp = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
              ? String.fromCodePoint(cp)
              : match;
          }
          return match;
        }
      }
    }
  );
}

const decodeHtmlEntities = decodeXmlEntities;

function stripHtmlTags(raw) {
  if (!raw) return "";
  return decodeHtmlEntities(
    String(raw)
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeHttpUrl(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = decodeHtmlEntities(raw).trim();
  if (!cleaned) return null;
  if (!/^https?:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

// IDs must come from an actual Steam game field, link or asset. Never search
// the profile text, rich presence, nicknames or arbitrary URL query strings.
function normalizeAppId(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const id = String(value);
  return /^[1-9]\d{0,9}$/.test(id) && Number(id) < 0xffffffff ? id : null;
}

function appIdFromUrl(raw) {
  const href = normalizeHttpUrl(raw);
  if (!href) return null;
  const { hostname, pathname } = new URL(href);
  if (hostname === "store.steampowered.com" || hostname === "steamcommunity.com") {
    return normalizeAppId(/^\/app\/(\d+)(?:\/|$)/.exec(pathname)?.[1]);
  }
  if (/(?:^|\.)steamstatic\.com$|^(?:steamcdn|steamstore|steammedia)-a\.akamaihd\.net$/.test(hostname)) {
    return normalizeAppId(/\/apps\/(\d+)\//.exec(pathname)?.[1]);
  }
  return null;
}

function appIdFromBlock(html) {
  for (const [tag] of html.matchAll(/<(?:div|a)\b[^>]*>/gi)) {
    const id = normalizeAppId(extractAttr(tag, "data-appid")) || appIdFromUrl(extractAttr(tag, "href"));
    if (id) return id;
  }
  return null;
}

function isNonSteamText(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return /in\s+non-steam\s+game|非\s*steam\s*游戏/i.test(s);
}

function unwrapTagValue(rawValue, { decodeEntitiesEvenInCdata = false } = {}) {
  if (rawValue == null) return "";
  const trimmed = String(rawValue).trim();
  const cdataMatch = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(trimmed);
  if (cdataMatch) {
    const inner = cdataMatch[1];
    return decodeEntitiesEvenInCdata ? decodeXmlEntities(inner).trim() : inner.trim();
  }
  return decodeXmlEntities(trimmed).trim();
}

function extractTag(xml, tagName, options) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const match = re.exec(xml);
  if (!match) return "";
  return unwrapTagValue(match[1], options);
}

function extractGameFromStateMessage(rawStateMessage) {
  if (!rawStateMessage) return "";
  const unwrapped = unwrapTagValue(rawStateMessage, { decodeEntitiesEvenInCdata: false });
  if (!unwrapped) return "";
  const parts = unwrapped
    .split(/<br\s*\/?>/i)
    .map((part) => decodeXmlEntities(part.replace(/<[^>]+>/g, "")).trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    return parts.slice(1).join(" - ");
  }
  return "";
}

function stripNestedSections(profileXml) {
  return profileXml
    .replace(/<groups>[\s\S]*?<\/groups>/gi, "")
    .replace(/<mostPlayedGames>[\s\S]*?<\/mostPlayedGames>/gi, "")
    .replace(/<inGameInfo>[\s\S]*?<\/inGameInfo>/gi, "")
    .replace(/<weblinks>[\s\S]*?<\/weblinks>/gi, "");
}

function makeErrorProfile(expectedSteamId64, error, extra = {}) {
  return {
    ok: false,
    steamId64: expectedSteamId64,
    steamName: "",
    privacyState: "unknown",
    onlineState: "unknown",
    status: "error",
    gameName: null,
    isNonSteam: false,
    avatarUrl: null,
    gameImageUrl: null,
    richPresence: "",
    stateMessage: "",
    error,
    ...extra,
  };
}

function parseProfileXml(xmlText, expectedSteamId64 = "") {
  const xml = String(xmlText ?? "");
  if (!xml.trim()) {
    return makeErrorProfile(expectedSteamId64, "响应为空");
  }

  const errorText = extractTag(xml, "error");
  if (errorText) {
    return makeErrorProfile(expectedSteamId64, errorText);
  }

  const profileMatch = /<profile\b[^>]*>([\s\S]*?)<\/profile>/i.exec(xml);
  if (!profileMatch) {
    return makeErrorProfile(expectedSteamId64, "无效的 Steam XML 响应");
  }

  const profileBody = profileMatch[1];
  const inGameMatch = /<inGameInfo\b[^>]*>([\s\S]*?)<\/inGameInfo>/i.exec(profileBody);
  const inGameBlock = inGameMatch ? inGameMatch[1] : "";
  const topLevelBody = stripNestedSections(profileBody);

  const steamId64 = extractTag(topLevelBody, "steamID64") || expectedSteamId64;
  const steamName = extractTag(topLevelBody, "steamID");
  const avatarUrl =
    normalizeHttpUrl(extractTag(topLevelBody, "avatarFull")) ||
    normalizeHttpUrl(extractTag(topLevelBody, "avatarMedium")) ||
    normalizeHttpUrl(extractTag(topLevelBody, "avatarIcon")) ||
    null;
  const rawOnlineState = extractTag(topLevelBody, "onlineState").toLowerCase();
  const rawPrivacyState = extractTag(topLevelBody, "privacyState").toLowerCase();
  const rawStateMessageMatch = /<stateMessage(?:\s[^>]*)?>([\s\S]*?)<\/stateMessage>/i.exec(
    topLevelBody
  );
  const rawStateMessage = rawStateMessageMatch ? rawStateMessageMatch[1] : "";
  const stateMessage = decodeXmlEntities(
    unwrapTagValue(rawStateMessage).replace(/<br\s*\/?>/gi, " - ").replace(/<[^>]+>/g, "")
  ).trim();

  const privacyState = rawPrivacyState || "unknown";

  if (privacyState && privacyState !== "public" && privacyState !== "unknown") {
    return {
      ok: true,
      steamId64,
      steamName,
      privacyState,
      onlineState: "private",
      status: "private",
      gameName: null,
      isNonSteam: false,
      avatarUrl,
      gameImageUrl: null,
      richPresence: "",
      stateMessage,
      error: null,
    };
  }

  if (rawOnlineState === "in-game") {
    const inGameName = inGameBlock ? extractTag(inGameBlock, "gameName") : "";
    const fallbackGameName = extractGameFromStateMessage(rawStateMessage);
    const isNonSteam = isNonSteamText(stateMessage);
    const gameName =
      inGameName || fallbackGameName || (isNonSteam ? NON_STEAM_GAME_LABEL : UNKNOWN_GAME_LABEL);
    const gameImageUrl =
      (inGameBlock &&
        (normalizeHttpUrl(extractTag(inGameBlock, "gameLogo")) ||
          normalizeHttpUrl(extractTag(inGameBlock, "gameLogoSmall")))) ||
      null;
    return {
      ok: true,
      steamId64,
      steamName,
      privacyState,
      onlineState: "in-game",
      status: "in-game",
      gameName,
      appId: isNonSteam ? null : normalizeAppId(extractTag(inGameBlock, "appID")) ||
        normalizeAppId(extractTag(inGameBlock, "gameID")) ||
        appIdFromUrl(extractTag(inGameBlock, "gameLink")) || appIdFromUrl(gameImageUrl),
      isNonSteam,
      avatarUrl,
      gameImageUrl,
      richPresence: "",
      stateMessage,
      error: null,
    };
  }

  if (rawOnlineState === "online") {
    return {
      ok: true,
      steamId64,
      steamName,
      privacyState,
      onlineState: "online",
      status: "online",
      gameName: null,
      isNonSteam: false,
      avatarUrl,
      gameImageUrl: null,
      richPresence: "",
      stateMessage,
      error: null,
    };
  }

  if (rawOnlineState === "offline") {
    return {
      ok: true,
      steamId64,
      steamName,
      privacyState,
      onlineState: "offline",
      status: "offline",
      gameName: null,
      isNonSteam: false,
      avatarUrl,
      gameImageUrl: null,
      richPresence: "",
      stateMessage,
      error: null,
    };
  }

  return makeErrorProfile(steamId64, `未知在线状态: ${rawOnlineState || "empty"}`, {
    steamName,
    privacyState,
    onlineState: rawOnlineState || "unknown",
    avatarUrl,
    stateMessage,
  });
}

function extractProfileDataJson(html) {
  const marker = /\bg_rgProfileData\s*=\s*/;
  const match = marker.exec(html);
  if (!match) return null;

  let idx = match.index + match[0].length;
  if (html[idx] !== "{") return null;

  const start = idx;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (; idx < html.length; idx += 1) {
    const ch = html[idx];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(html.slice(start, idx + 1));
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

function extractDivBlock(html, targetClass) {
  const openTagRe = /<div\b[^>]*>/gi;
  let openMatch;

  while ((openMatch = openTagRe.exec(html)) !== null) {
    const tag = openMatch[0];
    const classMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (!classMatch) continue;
    const rawClasses = (classMatch[1] ?? classMatch[2] ?? "").trim();
    if (!rawClasses) continue;
    const classList = rawClasses.split(/\s+/).filter(Boolean);
    if (!classList.includes(targetClass)) continue;

    if (/\/>\s*$/.test(tag)) {
      return {
        classList,
        innerHtml: "",
        outerHtml: tag,
        start: openMatch.index,
        end: openMatch.index + tag.length,
      };
    }

    const innerStart = openMatch.index + tag.length;
    const scanRe = /<\/?div\b[^>]*>/gi;
    scanRe.lastIndex = innerStart;
    let depth = 1;
    let scanMatch;

    while ((scanMatch = scanRe.exec(html)) !== null) {
      const piece = scanMatch[0];
      if (/^<\/div/i.test(piece)) {
        depth -= 1;
        if (depth === 0) {
          const end = scanMatch.index + piece.length;
          return {
            classList,
            innerHtml: html.slice(innerStart, scanMatch.index),
            outerHtml: html.slice(openMatch.index, end),
            start: openMatch.index,
            end,
          };
        }
      } else if (!/\/>\s*$/.test(piece)) {
        depth += 1;
      }
    }

    return {
      classList,
      innerHtml: html.slice(innerStart),
      outerHtml: html.slice(openMatch.index),
      start: openMatch.index,
      end: html.length,
    };
  }

  return null;
}

function stripDivBlocksByClass(html, targetClass) {
  let current = String(html || "");
  for (let guard = 0; guard < 10; guard += 1) {
    const block = extractDivBlock(current, targetClass);
    if (!block) break;
    current = current.slice(0, block.start) + current.slice(block.end);
  }
  return current;
}

function extractAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  if (!m) return "";
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "").trim();
}

function firstUrlFromSrcset(srcset) {
  if (!srcset) return null;
  const parts = String(srcset).split(",");
  for (const part of parts) {
    const token = part.trim().split(/\s+/)[0];
    const url = normalizeHttpUrl(token);
    if (url) return url;
  }
  return null;
}

function isVideoUrl(url) {
  if (!url) return false;
  return /\.(?:webm|mp4|mov|m4v)(?:[?#]|$)/i.test(url);
}

function isStaticImageUrl(url) {
  if (!url || isVideoUrl(url)) return false;
  return /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(url);
}

function extractAvatarUrlFromHtml(html) {
  const avatarBlock = extractDivBlock(html, "playerAvatarAutoSizeInner");
  if (avatarBlock) {
    // Exclude overlay avatar frames (.png/.apng/.webm) before picking the base user avatar.
    const cleanInner = stripDivBlocksByClass(avatarBlock.innerHtml, "profile_avatar_frame");

    // 1. Prefer <source media="(prefers-reduced-motion: reduce)" srcset="..."> for crisp static avatar
    const sourceRe = /<source\b[^>]*>/gi;
    let sourceMatch;
    const otherSourceUrls = [];
    while ((sourceMatch = sourceRe.exec(cleanInner)) !== null) {
      const tag = sourceMatch[0];
      const media = extractAttr(tag, "media");
      const url = firstUrlFromSrcset(extractAttr(tag, "srcset")) || normalizeHttpUrl(extractAttr(tag, "src"));
      if (!url || isVideoUrl(url)) continue;
      if (/prefers-reduced-motion/i.test(media)) {
        return url;
      }
      otherSourceUrls.push(url);
    }

    // 2. Check <img> tags inside cleanInner (Steam often uses srcset on <img> inside <picture>, or src directly)
    const imgRe = /<img\b[^>]*>/gi;
    let imgMatch;
    const imgCandidates = [];
    while ((imgMatch = imgRe.exec(cleanInner)) !== null) {
      const tag = imgMatch[0];
      const srcUrl = normalizeHttpUrl(extractAttr(tag, "src"));
      const srcsetUrl = firstUrlFromSrcset(extractAttr(tag, "srcset"));
      if (srcUrl && !isVideoUrl(srcUrl)) imgCandidates.push(srcUrl);
      if (srcsetUrl && !isVideoUrl(srcsetUrl)) imgCandidates.push(srcsetUrl);
    }
    const staticImg = imgCandidates.find(isStaticImageUrl);
    if (staticImg) return staticImg;
    if (imgCandidates.length > 0) return imgCandidates[0];

    // 3. Check <video poster="..."> if user has an animated video avatar without <img>
    const videoRe = /<video\b[^>]*>/gi;
    let videoMatch;
    while ((videoMatch = videoRe.exec(cleanInner)) !== null) {
      const poster = normalizeHttpUrl(extractAttr(videoMatch[0], "poster"));
      if (poster && !isVideoUrl(poster)) return poster;
    }

    const staticSource = otherSourceUrls.find(isStaticImageUrl);
    if (staticSource) return staticSource;
    if (otherSourceUrls.length > 0) return otherSourceUrls[0];
  }

  // Fallback: og:image only when it points to an actual Steam user avatar (never generic steam_share_image).
  const metaRe = /<meta\b[^>]*>/gi;
  let metaMatch;
  while ((metaMatch = metaRe.exec(html)) !== null) {
    const tag = metaMatch[0];
    const prop = extractAttr(tag, "property") || extractAttr(tag, "name");
    if (prop.toLowerCase() !== "og:image") continue;
    const contentUrl = normalizeHttpUrl(extractAttr(tag, "content"));
    if (
      contentUrl &&
      !isVideoUrl(contentUrl) &&
      !/steam_share_image/i.test(contentUrl) &&
      /(?:avatars\.[^/]*steamstatic\.com|\/avatars\/)/i.test(contentUrl)
    ) {
      return contentUrl;
    }
  }

  return null;
}

function extractGameImageFromBlock(blockHtml) {
  const capBlock = extractDivBlock(blockHtml, "game_info_cap");
  const searchScope = capBlock ? capBlock.innerHtml : blockHtml;

  const imgRe = /<img\b[^>]*>/gi;
  let imgMatch;
  while ((imgMatch = imgRe.exec(searchScope)) !== null) {
    const tag = imgMatch[0];
    const url =
      normalizeHttpUrl(extractAttr(tag, "src")) ||
      firstUrlFromSrcset(extractAttr(tag, "srcset"));
    if (url && !isVideoUrl(url)) {
      return url;
    }
  }

  const appMatch = /https?:\/\/(?:steamcommunity\.com|store\.steampowered\.com)\/app\/(\d+)/i.exec(
    blockHtml
  );
  if (appMatch) {
    return `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appMatch[1]}/capsule_231x87.jpg`;
  }

  return null;
}

function extractRecentInGameInfo(html, targetGameName = "") {
  const recentBlock = extractDivBlock(html, "recent_games");
  if (!recentBlock) return { gameName: "", gameImageUrl: null };

  const gameBlocks = recentBlock.innerHtml.split(
    /<div\b[^>]*class\s*=\s*["'][^"']*\brecent_game\b[^"']*["'][^>]*>/i
  );
  const cleanTarget = String(targetGameName || "").trim().toLowerCase();
  let matchedByName = null;

  for (let i = 1; i < gameBlocks.length; i += 1) {
    const block = gameBlocks[i];
    const nameBlock = extractDivBlock(block, "game_name");
    const name = nameBlock ? stripHtmlTags(nameBlock.innerHtml) : "";
    const isActiveBlock = /(?:Currently\s+In-Game|In\s+non-Steam\s+game|当前正在玩|正在玩)/i.test(block);

    const matches = cleanTarget && name && name.toLowerCase() === cleanTarget;
    if (!isActiveBlock && (!matches || matchedByName)) continue;
    const gameImageUrl = extractGameImageFromBlock(block);
    const info = {
      gameName: name,
      gameImageUrl,
      // The recent list can lag behind a game switch. Don't transfer a
      // conflicting title's AppID to the game shown in the profile header.
      appId: cleanTarget && name && !matches ? null :
        appIdFromUrl(gameImageUrl) || appIdFromBlock(nameBlock?.innerHtml || ""),
    };
    if (isActiveBlock) return info;
    matchedByName = info;
  }

  if (matchedByName) {
    return matchedByName;
  }

  return { gameName: "", gameImageUrl: null };
}

function inferStatusFromHeader(headerText) {
  const text = String(headerText || "").trim().toLowerCase();
  if (!text) return null;
  if (
    text.includes("in-game") ||
    text.includes("in non-steam game") ||
    text.includes("正在玩") ||
    text.includes("游戏中")
  ) {
    return "in-game";
  }
  if (
    text.includes("currently online") ||
    text === "online" ||
    text.includes("away") ||
    text.includes("snooze") ||
    text.includes("looking to play") ||
    text.includes("looking to trade") ||
    text.includes("当前在线") ||
    text === "在线"
  ) {
    return "online";
  }
  if (
    text.includes("currently offline") ||
    text.includes("last online") ||
    text === "offline" ||
    text.includes("当前离线") ||
    text.includes("上次在线") ||
    text === "离线"
  ) {
    return "offline";
  }
  return null;
}

function extractSteamId64FromHtml(html, expectedSteamId64 = "") {
  const profileData = extractProfileDataJson(html);
  if (profileData && typeof profileData.steamid === "string" && /^\d{17}$/.test(profileData.steamid)) {
    return profileData.steamid;
  }

  const canonicalMatch =
    /<link\b[^>]*rel=["']canonical["'][^>]*href=["']https?:\/\/steamcommunity\.com\/profiles\/(\d{17})\/?["']/i.exec(
      html
    );
  if (canonicalMatch) {
    return canonicalMatch[1];
  }

  const headerMiniMatch =
    /<div\b[^>]*class=["'][^"']*\bprofile_header_size\b[^"']*["'][^>]*data-miniprofile=["'](\d+)["']/i.exec(
      html
    ) ||
    /<div\b[^>]*data-miniprofile=["'](\d+)["'][^>]*class=["'][^"']*\bprofile_header_size\b[^"']*["']/i.exec(
      html
    );
  if (headerMiniMatch) {
    try {
      const converted = fromAccountId(BigInt(headerMiniMatch[1]), "profileUrl");
      if (converted?.steamId64) return converted.steamId64;
    } catch {
      // ignore invalid account id
    }
  }

  return expectedSteamId64;
}

function extractPersonaNameFromHtml(html, profileData) {
  if (profileData && typeof profileData.personaname === "string" && profileData.personaname.trim()) {
    return profileData.personaname.trim();
  }

  const personaSpan = /<span\b[^>]*class=["'][^"']*\bactual_persona_name\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(
    html
  );
  if (personaSpan) {
    const cleaned = stripHtmlTags(personaSpan[1]);
    if (cleaned) return cleaned;
  }

  const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch) {
    const title = stripHtmlTags(titleMatch[1]);
    const prefix = /^Steam\s+Community\s*::\s*(.+)$/i.exec(title);
    if (prefix && prefix[1] && !/^error$/i.test(prefix[1].trim())) {
      return prefix[1].trim();
    }
  }

  return "";
}

function parseProfileHtml(htmlText, expectedSteamId64 = "") {
  const html = String(htmlText ?? "");
  if (!html.trim()) {
    return makeErrorProfile(expectedSteamId64, "响应为空");
  }

  // Compatibility: if XML was passed directly (e.g. legacy mock), delegate to parseProfileXml.
  if (/^\s*<\?xml\b/i.test(html) || /<profile\b[^>]*>[\s\S]*?<steamID64>/i.test(html)) {
    return parseProfileXml(html, expectedSteamId64);
  }

  const errorBlock = extractDivBlock(html, "error_ctn");
  const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html);
  const titleText = titleMatch ? stripHtmlTags(titleMatch[1]) : "";
  if (errorBlock || /^Steam\s+Community\s*::\s*Error$/i.test(titleText)) {
    const scope = errorBlock ? errorBlock.innerHtml : html;
    const msgH3 = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(scope);
    const errorMsg = (msgH3 ? stripHtmlTags(msgH3[1]) : "") || "Steam 资料页返回错误";
    return makeErrorProfile(expectedSteamId64, errorMsg);
  }

  const profileData = extractProfileDataJson(html);
  const steamId64 = extractSteamId64FromHtml(html, expectedSteamId64);
  const steamName = extractPersonaNameFromHtml(html, profileData);
  const avatarUrl = extractAvatarUrlFromHtml(html);

  const inGameBlock = extractDivBlock(html, "profile_in_game");
  if (inGameBlock) {
    const classes = new Set(inGameBlock.classList.map((c) => c.toLowerCase()));
    const headerBlock = extractDivBlock(inGameBlock.innerHtml, "profile_in_game_header");
    const headerText = headerBlock ? stripHtmlTags(headerBlock.innerHtml) : "";

    let status = null;
    if (classes.has("in-game")) {
      status = "in-game";
    } else if (classes.has("online")) {
      status = "online";
    } else if (classes.has("offline")) {
      status = "offline";
    } else {
      status = inferStatusFromHeader(headerText);
    }

    if (status === "in-game") {
      const nameBlock = extractDivBlock(inGameBlock.innerHtml, "profile_in_game_name");
      const rawGameName = nameBlock ? stripHtmlTags(nameBlock.innerHtml) : "";
      const isNonSteam = isNonSteamText(headerText);
      const recentInfo = extractRecentInGameInfo(html, rawGameName);
      const resolvedGameName = rawGameName || recentInfo.gameName || "";
      const headerImage = extractGameImageFromBlock(inGameBlock.innerHtml);
      const gameImageUrl = headerImage || recentInfo.gameImageUrl || null;
      const appId = isNonSteam ? null : appIdFromBlock(inGameBlock.outerHtml) ||
        appIdFromUrl(headerImage) || recentInfo.appId || null;
      const gameNameInferred = !resolvedGameName && isNonSteam;

      return {
        ok: true,
        steamId64,
        steamName,
        privacyState: "public",
        onlineState: "in-game",
        status: "in-game",
        gameName: resolvedGameName || (isNonSteam ? NON_STEAM_GAME_LABEL : null),
        appId,
        isNonSteam,
        gameNameInferred,
        avatarUrl,
        gameImageUrl,
        richPresence: "",
        stateMessage: headerText || (isNonSteam ? "In non-Steam game" : "Currently In-Game"),
        error: null,
      };
    }

    if (status === "online") {
      return {
        ok: true,
        steamId64,
        steamName,
        privacyState: "public",
        onlineState: "online",
        status: "online",
        gameName: null,
        isNonSteam: false,
        avatarUrl,
        gameImageUrl: null,
        richPresence: "",
        stateMessage: headerText || "Currently Online",
        error: null,
      };
    }

    if (status === "offline") {
      return {
        ok: true,
        steamId64,
        steamName,
        privacyState: "public",
        onlineState: "offline",
        status: "offline",
        gameName: null,
        isNonSteam: false,
        avatarUrl,
        gameImageUrl: null,
        richPresence: "",
        stateMessage: headerText || "Currently Offline",
        error: null,
      };
    }
  }

  const privateBlock = extractDivBlock(html, "profile_private_info");
  if (privateBlock) {
    const privateText = stripHtmlTags(privateBlock.innerHtml);
    return {
      ok: true,
      steamId64,
      steamName,
      privacyState: "private",
      onlineState: "private",
      status: "private",
      gameName: null,
      isNonSteam: false,
      avatarUrl,
      gameImageUrl: null,
      richPresence: "",
      stateMessage: privateText || "This profile is private.",
      error: null,
    };
  }

  return makeErrorProfile(steamId64, "无效的 Steam 主页响应", {
    steamName,
    avatarUrl,
  });
}

function parseMiniprofileJson(jsonInput, expectedSteamId64 = "") {
  let data = null;
  if (typeof jsonInput === "string") {
    const trimmed = jsonInput.trim();
    if (!trimmed) {
      return makeErrorProfile(expectedSteamId64, "miniprofile 响应为空");
    }
    try {
      data = JSON.parse(trimmed);
    } catch {
      return makeErrorProfile(expectedSteamId64, "无效的 miniprofile JSON");
    }
  } else if (jsonInput && typeof jsonInput === "object") {
    data = jsonInput;
  }

  if (!data || typeof data !== "object") {
    return makeErrorProfile(expectedSteamId64, "无效的 miniprofile 数据");
  }

  const steamName = typeof data.persona_name === "string" ? data.persona_name.trim() : "";
  const avatarUrl = normalizeHttpUrl(data.avatar_url) || null;
  const inGame = data.in_game && typeof data.in_game === "object" ? data.in_game : null;
  const rawGameName =
    inGame && typeof inGame.name === "string" ? decodeHtmlEntities(inGame.name).trim() : "";
  const isNonSteam = Boolean(inGame && inGame.is_non_steam);
  const gameImageUrl = inGame ? normalizeHttpUrl(inGame.logo) || null : null;
  const richPresence =
    inGame && typeof inGame.rich_presence === "string"
      ? decodeHtmlEntities(inGame.rich_presence).trim()
      : "";

  if (rawGameName || isNonSteam) {
    return {
      ok: true,
      steamId64: expectedSteamId64,
      steamName,
      privacyState: "public",
      onlineState: "in-game",
      status: "in-game",
      gameName: rawGameName || NON_STEAM_GAME_LABEL,
      appId: isNonSteam ? null : normalizeAppId(inGame.appid ?? inGame.app_id) ||
        normalizeAppId(inGame.gameid) || appIdFromUrl(inGame.logo),
      isNonSteam,
      gameNameInferred: !rawGameName && isNonSteam,
      avatarUrl,
      gameImageUrl,
      richPresence,
      stateMessage: isNonSteam ? "In non-Steam game" : "Currently In-Game",
      error: null,
    };
  }

  // miniprofile JSON does NOT distinguish online vs offline vs private when not in-game.
  // Never misclassify missing in_game as offline!
  return {
    ok: false,
    steamId64: expectedSteamId64,
    steamName,
    privacyState: "unknown",
    onlineState: "unknown",
    status: "unknown",
    gameName: null,
    isNonSteam: false,
    avatarUrl,
    gameImageUrl: null,
    richPresence: "",
    stateMessage: "",
    error: "miniprofile 未包含在线/离线/隐私状态",
  };
}

function hasProxyEnv() {
  return Boolean(
    process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy
  );
}

function combineSignals(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (externalSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return externalSignal || timeoutSignal;
}

class HttpStatusError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

async function fetchWithCurl(url, { accept, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const maxSeconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  const acceptHeader = accept || "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const marker = "\n__LXBOT_HTTP_STATUS__:";
  const { stdout } = await execFileAsync(
    "curl",
    [
      "-sSL",
      "--max-time",
      maxSeconds,
      "-H",
      `User-Agent: ${USER_AGENT}`,
      "-H",
      `Accept: ${acceptHeader}`,
      "-H",
      "Accept-Language: en-US,en;q=0.9",
      "-H",
      "Cache-Control: no-cache",
      "-H",
      "Pragma: no-cache",
      "-w",
      `${marker}%{http_code}`,
      url,
    ],
    {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: timeoutMs + 2000,
      signal,
    }
  );
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) return stdout;
  const body = stdout.slice(0, idx);
  const status = Number.parseInt(stdout.slice(idx + marker.length).trim(), 10);
  if (Number.isFinite(status) && status >= 400) {
    throw new HttpStatusError(status);
  }
  return body;
}

async function defaultFetchText(url, { accept, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const acceptHeader = accept || "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const useNodeFetchFirst =
    typeof globalThis.fetch === "function" &&
    (!hasProxyEnv() || process.env.NODE_USE_ENV_PROXY === "1");

  if (useNodeFetchFirst) {
    try {
      const res = await globalThis.fetch(url, {
        method: "GET",
        redirect: "follow",
        cache: "no-store",
        signal: combineSignals(timeoutMs, signal),
        headers: {
          "User-Agent": USER_AGENT,
          Accept: acceptHeader,
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
      });
      if (!res.ok) {
        throw new HttpStatusError(res.status);
      }
      return await res.text();
    } catch (err) {
      if (signal?.aborted) throw err;
      // Do not double-hit Steam via curl if we already got an HTTP status response (e.g. 429/404/503).
      if (err instanceof HttpStatusError) throw err;
      if (!hasProxyEnv()) throw err;
    }
  }

  return fetchWithCurl(url, { accept: acceptHeader, timeoutMs, signal });
}

async function defaultFetchHtml(url, opts = {}) {
  return defaultFetchText(url, {
    ...opts,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  });
}

async function defaultFetchMiniprofile(url, opts = {}) {
  return defaultFetchText(url, {
    ...opts,
    accept: "application/json, text/plain;q=0.9, */*;q=0.8",
  });
}

async function defaultFetchXml(url, opts = {}) {
  return defaultFetchText(url, {
    ...opts,
    accept: "application/xml, text/xml;q=0.9, */*;q=0.8",
  });
}

function createProfileFetcher(options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const legacyFetchXml = typeof options.fetchXml === "function" ? options.fetchXml : null;
  const fetchHtml = options.fetchHtml ?? (legacyFetchXml ? null : defaultFetchHtml);
  const fetchMiniprofile =
    options.fetchMiniprofile ??
    (typeof options.fetchHtml === "function" || legacyFetchXml ? null : defaultFetchMiniprofile);

  if (typeof options.fetchProfile === "function") {
    return {
      async fetchProfile(steamId64, opts = {}) {
        try {
          const result = await options.fetchProfile(steamId64, opts);
          if (!result || typeof result !== "object") {
            return makeErrorProfile(steamId64, "返回数据无效");
          }
          const status = result.status || result.onlineState || "error";
          const isNonSteam = Boolean(result.isNonSteam) || isNonSteamText(result.stateMessage);
          return {
            ok: result.ok !== undefined ? Boolean(result.ok) : status !== "error",
            steamId64: result.steamId64 || steamId64,
            steamName: result.steamName || "",
            privacyState: result.privacyState || (status === "private" ? "private" : "public"),
            onlineState: result.onlineState || status,
            status,
            gameName:
              status === "in-game"
                ? result.gameName || (isNonSteam ? NON_STEAM_GAME_LABEL : UNKNOWN_GAME_LABEL)
                : null,
            appId: status === "in-game" && !isNonSteam
              ? normalizeAppId(result.appId ?? result.appid) || appIdFromUrl(result.gameImageUrl) : null,
            isNonSteam: status === "in-game" ? isNonSteam : false,
            avatarUrl: normalizeHttpUrl(result.avatarUrl) || null,
            gameImageUrl: status === "in-game" ? normalizeHttpUrl(result.gameImageUrl) || null : null,
            richPresence: typeof result.richPresence === "string" ? result.richPresence : "",
            stateMessage: result.stateMessage || "",
            error: result.error || null,
          };
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          return makeErrorProfile(steamId64, err?.message || String(err));
        }
      },
      async resolveVanity(vanity, opts = {}) {
        if (typeof options.resolveVanity === "function") {
          return options.resolveVanity(vanity, opts);
        }
        return null;
      },
    };
  }

  async function tryMiniprofile(steamId64, opts = {}) {
    if (!fetchMiniprofile) return null;
    const converted = fromSteamId64(String(steamId64), "steamId64");
    if (!converted?.friendCode) return null;
    const url = `https://steamcommunity.com/miniprofile/${encodeURIComponent(converted.friendCode)}/json`;
    try {
      const raw = await fetchMiniprofile(url, { timeoutMs, signal: opts.signal });
      return parseMiniprofileJson(raw, steamId64);
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      return null;
    }
  }

  return {
    async fetchProfile(steamId64, opts = {}) {
      if (legacyFetchXml && !fetchHtml) {
        const xmlUrl = `https://steamcommunity.com/profiles/${encodeURIComponent(steamId64)}/?xml=1`;
        try {
          const xml = await legacyFetchXml(xmlUrl, { timeoutMs, signal: opts.signal });
          return parseProfileXml(xml, steamId64);
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          return makeErrorProfile(steamId64, err?.message || String(err));
        }
      }

      const htmlUrl = `https://steamcommunity.com/profiles/${encodeURIComponent(steamId64)}/`;
      try {
        const html = await fetchHtml(htmlUrl, { timeoutMs, signal: opts.signal });
        const parsed = parseProfileHtml(html, steamId64);

        // When HTML confirms in-game, selectively enrich via miniprofile ONLY if game name,
        // non-Steam inferred title, game cover (for Steam games), or avatar is missing.
        if (parsed.ok && parsed.status === "in-game") {
          const needsMiniForGame = !parsed.gameName || Boolean(parsed.gameNameInferred);
          const needsMiniForCover = !parsed.gameImageUrl && !parsed.isNonSteam;
          const needsMiniForAvatar = !parsed.avatarUrl;

          if (needsMiniForGame || needsMiniForCover || needsMiniForAvatar) {
            const mini = await tryMiniprofile(steamId64, opts);
            if (mini) {
              const miniHasRealGame =
                mini.ok &&
                mini.status === "in-game" &&
                Boolean(mini.gameName) &&
                !mini.gameNameInferred;
              const isNonSteam = Boolean(parsed.isNonSteam || mini.isNonSteam);
              const resolvedGameName =
                (!parsed.gameNameInferred && parsed.gameName) ||
                (miniHasRealGame ? mini.gameName : "") ||
                (isNonSteam ? NON_STEAM_GAME_LABEL : UNKNOWN_GAME_LABEL);

              return {
                ...parsed,
                steamName: parsed.steamName || mini.steamName,
                gameName: resolvedGameName,
                appId: isNonSteam ? null : parsed.appId ||
                  (mini.gameName === resolvedGameName ? mini.appId : null),
                isNonSteam,
                gameNameInferred: false,
                avatarUrl: parsed.avatarUrl || mini.avatarUrl || null,
                gameImageUrl: parsed.gameImageUrl || mini.gameImageUrl || null,
                richPresence: parsed.richPresence || mini.richPresence || "",
              };
            }
          }

          return {
            ...parsed,
            gameName:
              parsed.gameName ||
              (parsed.isNonSteam ? NON_STEAM_GAME_LABEL : UNKNOWN_GAME_LABEL),
            gameNameInferred: false,
          };
        }

        return parsed;
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        // Avoid piling on requests when Steam explicitly rate-limits us with HTTP 429.
        const isRateLimited = err instanceof HttpStatusError && err.status === 429;
        if (!isRateLimited) {
          const mini = await tryMiniprofile(steamId64, opts);
          // Only adopt miniprofile result when it definitively confirms in-game.
          // Never degrade missing in_game to offline/online/private.
          if (mini && mini.ok && mini.status === "in-game" && mini.gameName) {
            return { ...mini, gameNameInferred: false };
          }
        }
        return makeErrorProfile(steamId64, err?.message || String(err));
      }
    },

    async resolveVanity(vanity, opts = {}) {
      if (typeof options.resolveVanity === "function") {
        return options.resolveVanity(vanity, opts);
      }

      if (fetchHtml) {
        const htmlUrl = `https://steamcommunity.com/id/${encodeURIComponent(vanity)}/`;
        try {
          const html = await fetchHtml(htmlUrl, { timeoutMs, signal: opts.signal });
          const parsed = parseProfileHtml(html, "");
          if (parsed.ok && parsed.steamId64 && /^\d{17}$/.test(parsed.steamId64)) {
            return parsed.steamId64;
          }
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
        }
      }

      if (legacyFetchXml) {
        const xmlUrl = `https://steamcommunity.com/id/${encodeURIComponent(vanity)}/?xml=1`;
        try {
          const xml = await legacyFetchXml(xmlUrl, { timeoutMs, signal: opts.signal });
          const parsed = parseProfileXml(xml, "");
          if (parsed.steamId64 && /^\d{17}$/.test(parsed.steamId64)) {
            return parsed.steamId64;
          }
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
        }
      }

      return null;
    },
  };
}

// Stop waiting even if an injected renderer/fetcher ignores AbortSignal.
function bounded(fn, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return fn();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;

  async function runWorker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }

  const workers = [];
  for (let i = 0; i < limit; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return results;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  makeErrorProfile,
  bounded,
  NON_STEAM_GAME_LABEL,
  UNKNOWN_GAME_LABEL,
  STATUS_RANK,
  HttpStatusError,
  decodeXmlEntities,
  decodeHtmlEntities,
  stripHtmlTags,
  normalizeHttpUrl,
  normalizeAppId,
  appIdFromUrl,
  isNonSteamText,
  extractProfileDataJson,
  extractDivBlock,
  stripDivBlocksByClass,
  extractAvatarUrlFromHtml,
  extractRecentInGameInfo,
  parseProfileHtml,
  parseMiniprofileJson,
  parseProfileXml,
  defaultFetchText,
  defaultFetchHtml,
  defaultFetchMiniprofile,
  defaultFetchXml,
  createProfileFetcher,
  mapWithConcurrency,
};
