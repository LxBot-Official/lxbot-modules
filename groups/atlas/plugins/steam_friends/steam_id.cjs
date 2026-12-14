"use strict";

const STEAM_ID64_BASE = 76561197960265728n;
const MAX_ACCOUNT_ID = 4294967295n; // 2^32 - 1
const INVITE_ALPHABET = "bcdfghjkmnpqrtvw";

const INVITE_CHAR_TO_HEX = new Map(
  [...INVITE_ALPHABET].map((ch, idx) => [ch, idx.toString(16)])
);

function profileUrlFor(steamId64) {
  return `https://steamcommunity.com/profiles/${steamId64}`;
}

function fromAccountId(accountIdBigInt, kind) {
  if (accountIdBigInt < 1n || accountIdBigInt > MAX_ACCOUNT_ID) {
    return null;
  }
  const friendCode = accountIdBigInt.toString(10);
  const steamId64 = (STEAM_ID64_BASE + accountIdBigInt).toString(10);
  return {
    kind,
    friendCode,
    steamId64,
    profileUrl: profileUrlFor(steamId64),
  };
}

function fromSteamId64(steamId64Str, kind) {
  if (!/^\d{17}$/.test(steamId64Str)) {
    return null;
  }
  const id64 = BigInt(steamId64Str);
  const accountId = id64 - STEAM_ID64_BASE;
  if (accountId < 1n || accountId > MAX_ACCOUNT_ID) {
    return null;
  }
  return {
    kind,
    friendCode: accountId.toString(10),
    steamId64: id64.toString(10),
    profileUrl: profileUrlFor(id64.toString(10)),
  };
}

function inviteUrlFor(friendCode) {
  if (!/^[1-9]\d{0,9}$/.test(friendCode)) return null;
  const accountId = BigInt(friendCode);
  if (accountId > MAX_ACCOUNT_ID) return null;
  const code = [...accountId.toString(16)].map(ch => INVITE_ALPHABET[parseInt(ch, 16)]).join("");
  const split = Math.floor(code.length / 2);
  return `https://s.team/p/${code.slice(0, split)}-${code.slice(split)}`;
}

function decodeSteamInviteCode(rawCode) {
  if (typeof rawCode !== "string") return null;
  const cleaned = rawCode.trim().toLowerCase().replace(/-/g, "");
  if (!cleaned || cleaned.length > 8) return null;
  let hex = "";
  for (const ch of cleaned) {
    const mapped = INVITE_CHAR_TO_HEX.get(ch);
    if (!mapped) return null;
    hex += mapped;
  }
  try {
    const accountId = BigInt(`0x${hex}`);
    return fromAccountId(accountId, "inviteUrl");
  } catch {
    return null;
  }
}

function stripWrappingPunctuation(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^<+/, "")
    .replace(/>+$/, "")
    .trim();
}

function parseSteamUrl(text) {
  let normalized = text;
  if (/^(?:www\.)?(?:steamcommunity\.com|s\.team)\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  if (!/^https?:\/\//i.test(normalized)) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter(Boolean);

  if (host === "steamcommunity.com" || host === "www.steamcommunity.com") {
    if (segments[0]?.toLowerCase() === "profiles" && segments[1]) {
      return fromSteamId64(segments[1], "profileUrl");
    }
    if (segments[0]?.toLowerCase() === "user" && segments[1]) {
      return decodeSteamInviteCode(segments[1]);
    }
    if (segments[0]?.toLowerCase() === "id" && segments[1]) {
      const vanity = segments[1].trim();
      if (/^[a-zA-Z0-9_-]{2,64}$/.test(vanity)) {
        return { kind: "vanityUrl", vanity };
      }
    }
    return null;
  }

  if (host === "s.team" || host === "www.s.team") {
    const profileIdx = segments.findIndex((s) => s.toLowerCase() === "profiles");
    if (profileIdx >= 0 && segments[profileIdx + 1]) {
      return fromSteamId64(segments[profileIdx + 1], "profileUrl");
    }
    if (segments[0]?.toLowerCase() === "p" && segments[1]) {
      return decodeSteamInviteCode(segments[1]);
    }
    return null;
  }

  return null;
}

function parseSteamIdentifier(rawInput) {
  const token = stripWrappingPunctuation(rawInput);
  if (!token) return null;

  // 1. 17-digit SteamID64
  if (/^\d{17}$/.test(token)) {
    return fromSteamId64(token, "steamId64");
  }

  // 2. Pure numeric friend code (AccountID: 1-10 digit positive integer < 4294967296)
  if (/^[1-9]\d{0,9}$/.test(token)) {
    return fromAccountId(BigInt(token), "friendCode");
  }

  // 3. Steam community profile URL or s.team invite link
  return parseSteamUrl(token);
}

module.exports = {
  STEAM_ID64_BASE,
  MAX_ACCOUNT_ID,
  INVITE_ALPHABET,
  profileUrlFor,
  inviteUrlFor,
  fromAccountId,
  fromSteamId64,
  decodeSteamInviteCode,
  parseSteamIdentifier,
};
