"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createTestContext, createPluginContext } = require("@lxbot/plugin-sdk");
const { loadRecords } = require("./store.cjs");

const plugin = require("./main.cjs");
// Original Community-only fixtures never make a network request. New tests
// inject a gateway transport and exercise the real Web API dispatch path.
const steamPlugin = { ...plugin, apply: (ctx, config) => plugin.apply(ctx, { fetchSummaries: null, ...config }) };
const { createTitleResolver, displayName, displayEvent, displayCapsule, localizedCovers } = require("./game_titles.cjs");
const { appIdFromUrl, normalizeAppId } = require("./steam_profile.cjs");

function storeReply(id, name, steam_appid = Number(id)) {
  return JSON.stringify({ [id]: { success: true, data: { steam_appid, name } } });
}

async function storeFixture(url) {
  const id = new URL(url).searchParams.get("appids");
  const names = { 570: "刀塔2", 730: "反恐精英2", 367520: "空洞骑士", 4150720: "酒鬼女神的酒诡", 2835570: "恶魔轮盘",
    1245620: "艾尔登法环", 2358720: "黑神话：悟空", 42: "Steam Test Game" };
  const folder = id === "4150720" ? "a".repeat(40) + "/" : "";
  const capsule_image = ["4150720", "2835570"].includes(id) ?
    `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${id}/${folder}capsule_231x87_schinese.jpg?t=17` : null;
  return JSON.stringify({ [id]: { success: true, data: { steam_appid: Number(id), name: names[id], capsule_image } } });
}
const { parseSteamIdentifier, decodeSteamInviteCode, inviteUrlFor, STEAM_ID64_BASE } = require("./steam_id.cjs");
const {
  HttpStatusError,
  NON_STEAM_GAME_LABEL,
  parseProfileHtml,
  parseMiniprofileJson,
  parseProfileXml,
  createProfileFetcher,
} = require("./steam_profile.cjs");
const {
  AVATAR_TTL_MS,
  GAME_IMAGE_TTL_MS,
  DEFAULT_AVATAR_DATA_URI,
  DEFAULT_GAME_CAPSULE_DATA_URI,
  NON_STEAM_CAPSULE_DATA_URI,
  detectImageMime,
  createImageCache,
} = require("./image_cache.cjs");
const {
  STATUS_CARD_WIDTH,
  VALUE_CARD_WIDTH,
  buildValueCardHtml,
  NOTIFY_CARD_WIDTH,
  buildStatusCardHtml,
  buildNotifyCardHtml,
  renderStatusCard,
  renderNotifyCard,
  saveRenderedPng,
} = require("./render_card.cjs");

// Valid minimal 1x1 PNG buffer for offline image cache & render mock fixtures
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function makeTmpPaths(t, prefix = "steam-friends-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    dataPath: path.join(dir, "records.json"),
    statePath: path.join(dir, "state.json"),
    cacheDir: path.join(dir, "cache"),
    rendersDir: path.join(dir, "renders"),
  };
}

function makeHtmlProfile({
  steamID64 = "76561198083722517",
  personaName = "PlayerOne",
  summary = "Hello world",
  url = "",
  status = "online", // in-game | online | offline | private | empty-private
  headerText = "",
  gameName = null,
  recentGameName = null,
  avatarUrl = "https://avatars.fastly.steamstatic.com/abcdef0123456789_full.jpg",
  avatarFrameUrl = null,
  animatedAvatarUrl = null,
  gameImageUrl = null,
  ogImage = null,
} = {}) {
  const profileUrl = url || `https://steamcommunity.com/profiles/${steamID64}/`;
  const profileData = JSON.stringify({
    url: profileUrl,
    steamid: steamID64,
    personaname: personaName,
    summary,
  });

  const avatarClass = status === "in-game" ? "in-game" : status === "online" ? "online" : "offline";
  const frameHtml = avatarFrameUrl
    ? `<div class="profile_avatar_frame"><img src="${avatarFrameUrl}"></div>`
    : "";
  let baseAvatarHtml = "";
  if (animatedAvatarUrl && avatarUrl) {
    baseAvatarHtml = `<picture>
      <source srcset="${avatarUrl}" media="(prefers-reduced-motion: reduce)">
      <source srcset="${animatedAvatarUrl}" type="image/webp">
      <img srcset="${avatarUrl}">
    </picture>`;
  } else if (avatarUrl) {
    baseAvatarHtml = `<picture><img srcset="${avatarUrl}"></picture>`;
  }

  let statusBlock = "";
  let privateBlock = "";

  if (status === "private") {
    privateBlock = `
      <div class="profile_header_summary desktop">
        <div class="profile_private_info">This profile is private.</div>
      </div>`;
  } else if (status === "empty-private") {
    privateBlock = `
      <div class="profile_header_summary desktop">
        <div class="profile_private_info">
        </div>
      </div>`;
  } else if (status === "in-game") {
    const hdr = headerText || "Currently In-Game";
    const gameDiv =
      gameName !== null
        ? `<div class="profile_in_game_name">\n\t\t\t${gameName}\t\t</div>`
        : `<div class="profile_in_game_name"></div>`;
    statusBlock = `
      <div class="responsive_status_info">
        <div class="profile_in_game persona in-game">
          <div class="profile_in_game_header">${hdr}</div>
          ${gameDiv}
          <div class="profile_in_game_joingame"></div>
        </div>
      </div>`;
  } else if (status === "online") {
    const hdr = headerText || "Currently Online";
    statusBlock = `
      <div class="responsive_status_info">
        <div class="profile_in_game persona online">
          <div class="profile_in_game_header">${hdr}</div>
        </div>
      </div>`;
  } else if (status === "offline") {
    const hdr = headerText || "Currently Offline";
    statusBlock = `
      <div class="responsive_status_info">
        <div class="profile_in_game persona offline">
          <div class="profile_in_game_header">${hdr}</div>
        </div>
      </div>`;
  }

  const recentGamesBlock =
    recentGameName || gameImageUrl
      ? `
      <div class="recent_games">
        <div class="recent_game">
          <div class="recent_game_content">
            <div class="game_info">
              <div class="game_info_cap">
                ${gameImageUrl ? `<img class="game_capsule" src="${gameImageUrl}">` : ""}
              </div>
              <div class="game_info_details">Currently In-Game</div>
              <div class="game_name"><a class="whiteLink" href="https://steamcommunity.com/app/1802720">${recentGameName || gameName || ""}</a></div>
            </div>
          </div>
        </div>
      </div>`
      : "";

  const ogTag = ogImage ? `<meta property="og:image" content="${ogImage}">` : "";

  return `<!DOCTYPE html>
<html>
<head><title>Steam Community :: ${personaName}</title>${ogTag}</head>
<body>
<script>g_rgProfileData = ${profileData};</script>
<div class="playerAvatar profile_header_size ${avatarClass}" data-miniprofile="100000002">
  <div class="playerAvatarAutoSizeInner">
    ${frameHtml}
    ${baseAvatarHtml}
  </div>
</div>
<span class="actual_persona_name">${personaName}</span>
${privateBlock}
${statusBlock}
${recentGamesBlock}
</body>
</html>`;
}

function makeSteamErrorHtml(message = "The specified profile could not be found.") {
  return `<!DOCTYPE html>
<html>
<head><title>Steam Community :: Error</title></head>
<body>
<div class="error_ctn">
  <div id="BG_top"><div id="mainContents"><h2>Error</h2></div></div>
  <div id="BG_bottom">
    <div id="message">
      <h1>Sorry!</h1>
      <p class="sectionText">An error was encountered while processing your request:</p>
      <h3>${message}</h3>
    </div>
  </div>
</div>
</body>
</html>`;
}

function makeXml({
  steamID64 = "76561198083722517",
  steamID = "PlayerOne",
  onlineState = "online",
  stateMessage = "Online",
  privacyState = "public",
  avatarFull = "https://avatars.fastly.steamstatic.com/xml_avatar_full.jpg",
  inGameName = null,
  gameLogo = null,
  mostPlayedGame = null,
} = {}) {
  const inGameBlock =
    inGameName || gameLogo
      ? `\n\t<inGameInfo>\n\t\t${inGameName ? `<gameName><![CDATA[${inGameName}]]></gameName>` : ""}\n\t\t${gameLogo ? `<gameLogo><![CDATA[${gameLogo}]]></gameLogo>` : ""}\n\t</inGameInfo>`
      : "";
  const mostPlayedBlock = mostPlayedGame
    ? `\n\t<mostPlayedGames>\n\t\t<mostPlayedGame>\n\t\t\t<gameName><![CDATA[${mostPlayedGame}]]></gameName>\n\t\t</mostPlayedGame>\n\t</mostPlayedGames>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<profile>
	<steamID64>${steamID64}</steamID64>
	<steamID><![CDATA[${steamID}]]></steamID>
	<onlineState>${onlineState}</onlineState>
	<stateMessage><![CDATA[${stateMessage}]]></stateMessage>
	<privacyState>${privacyState}</privacyState>
	<avatarFull><![CDATA[${avatarFull}]]></avatarFull>
	<visibilityState>${privacyState === "public" ? 3 : 1}</visibilityState>${inGameBlock}${mostPlayedBlock}
</profile>`;
}

test("parseSteamIdentifier parses friend codes, SteamID64, profile URLs and s.team links", () => {
  const fromCode = parseSteamIdentifier("123456789");
  assert.equal(fromCode.kind, "friendCode");
  assert.equal(fromCode.friendCode, "123456789");
  assert.equal(fromCode.steamId64, (123456789n + STEAM_ID64_BASE).toString());
  assert.equal(fromCode.profileUrl, "https://steamcommunity.com/profiles/76561198083722517");

  const fromId64 = parseSteamIdentifier("76561198083722517");
  assert.equal(fromId64.kind, "steamId64");
  assert.equal(fromId64.friendCode, "123456789");
  assert.equal(fromId64.steamId64, "76561198083722517");

  const fromProfileUrl = parseSteamIdentifier(
    "https://steamcommunity.com/profiles/76561197960287930/?l=schinese"
  );
  assert.equal(fromProfileUrl.kind, "profileUrl");
  assert.equal(fromProfileUrl.friendCode, "22202");
  assert.equal(fromProfileUrl.steamId64, "76561197960287930");

  const fromBareUrl = parseSteamIdentifier("steamcommunity.com/profiles/76561197960287930");
  assert.equal(fromBareUrl.friendCode, "22202");

  // 22202 = 0x56ba -> h j q p -> hj-qp
  const fromInvite = parseSteamIdentifier("https://s.team/p/hj-qp/ABCDEFGH");
  assert.equal(fromInvite.kind, "inviteUrl");
  assert.equal(fromInvite.friendCode, "22202");
  assert.equal(fromInvite.steamId64, "76561197960287930");

  assert.equal(decodeSteamInviteCode("hj-qp").friendCode, "22202");

  // Boundary checks
  assert.equal(parseSteamIdentifier("1").steamId64, "76561197960265729");
  assert.equal(parseSteamIdentifier("4294967295").friendCode, "4294967295");
  assert.equal(parseSteamIdentifier("0"), null);
  assert.equal(parseSteamIdentifier("4294967296"), null);
  assert.equal(parseSteamIdentifier("76561197960265728"), null);
  assert.equal(parseSteamIdentifier("76561190000000000"), null);
  assert.equal(parseSteamIdentifier("not-a-steam-id"), null);
  assert.equal(parseSteamIdentifier("https://example.com/profiles/76561198083722517"), null);
});

test("Steam invite URLs encode the account ID with the floor split and round-trip", () => {
  for (const [friendCode, token] of [
    ["1", "-c"], ["16", "c-b"], ["256", "c-bb"], ["22202", "hj-qp"],
    ["19088743", "cdf-ghjk"], ["2309737967", "mnpq-rtvw"],
    ["1073741824", "gbbb-bbbb"], ["4294967295", "wwww-wwww"],
  ]) {
    const url = inviteUrlFor(friendCode);
    assert.equal(url, `https://s.team/p/${token}`);
    assert.equal(parseSteamIdentifier(url).friendCode, friendCode);
  }
  for (const bad of ["0", "4294967296", "76561198083722517", "oops", undefined]) {
    assert.equal(inviteUrlFor(bad), null);
  }
});

test("parseProfileHtml extracts avatar (excluding frame), game cover, non-Steam game label, and all states", () => {
  const inGame = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265730",
      personaName: "TestProfile0",
      summary: 'Contains tricky }; and {"nested": true} chars!',
      status: "in-game",
      gameName: "Sixtar Gate: STARTRAIL",
      avatarFrameUrl: "https://cdn.fastly.steamstatic.com/steamcommunity/public/images/items/123/frame.png",
      avatarUrl: "https://avatars.fastly.steamstatic.com/real_avatar_full.jpg",
      animatedAvatarUrl: "https://avatars.fastly.steamstatic.com/real_avatar_anim.webp",
      gameImageUrl:
        "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1802720/capsule_184x69.jpg",
    }),
    "76561198060265730"
  );
  assert.equal(inGame.ok, true);
  assert.equal(inGame.status, "in-game");
  assert.equal(inGame.privacyState, "public");
  assert.equal(inGame.steamId64, "76561198060265730");
  assert.equal(inGame.steamName, "TestProfile0");
  assert.equal(inGame.gameName, "Sixtar Gate: STARTRAIL");
  assert.equal(inGame.isNonSteam, false);
  // Excludes frame.png overlay and prefers static avatar
  assert.equal(inGame.avatarUrl, "https://avatars.fastly.steamstatic.com/real_avatar_full.jpg");
  assert.equal(
    inGame.gameImageUrl,
    "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1802720/capsule_184x69.jpg"
  );

  // Non-Steam game WITH explicit name
  const nonSteamNamed = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265732",
      personaName: "TestProfile1",
      status: "in-game",
      headerText: "In non-Steam game",
      gameName: "Tom &amp; Jerry &#39;Deluxe&#39;",
    }),
    "76561198060265732"
  );
  assert.equal(nonSteamNamed.ok, true);
  assert.equal(nonSteamNamed.status, "in-game");
  assert.equal(nonSteamNamed.isNonSteam, true);
  assert.equal(nonSteamNamed.gameName, "Tom & Jerry 'Deluxe'");

  // Non-Steam game WITHOUT game name -> MUST show "非 Steam 游戏" instead of "未知游戏"
  const nonSteamUnnamed = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265732",
      personaName: "TestProfile1",
      status: "in-game",
      headerText: "In non-Steam game",
      gameName: null,
    }),
    "76561198060265732"
  );
  assert.equal(nonSteamUnnamed.ok, true);
  assert.equal(nonSteamUnnamed.status, "in-game");
  assert.equal(nonSteamUnnamed.isNonSteam, true);
  assert.equal(nonSteamUnnamed.gameName, NON_STEAM_GAME_LABEL);

  const fromRecent = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265730",
      personaName: "FallbackUser",
      status: "in-game",
      gameName: null,
      recentGameName: "Maitetsu:Last Run!!",
    }),
    "76561198060265730"
  );
  assert.equal(fromRecent.ok, true);
  assert.equal(fromRecent.status, "in-game");
  assert.equal(fromRecent.gameName, "Maitetsu:Last Run!!");
  // Fallback capsule derived from /app/1802720
  assert.match(fromRecent.gameImageUrl, /\/apps\/1802720\/capsule_231x87\.jpg$/);

  const online = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265729",
      personaName: "TestProfile2",
      status: "online",
    }),
    "76561198060265729"
  );
  assert.equal(online.ok, true);
  assert.equal(online.status, "online");
  assert.equal(online.steamName, "TestProfile2");
  assert.equal(online.gameName, null);

  const offline = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265731",
      personaName: "TestProfile3",
      status: "offline",
      headerText: "Currently Offline",
    }),
    "76561198060265731"
  );
  assert.equal(offline.ok, true);
  assert.equal(offline.status, "offline");
  assert.equal(offline.privacyState, "public");
  assert.equal(offline.steamName, "TestProfile3");
  assert.equal(offline.gameName, null);

  // Private profile still keeps real avatar inside playerAvatarAutoSizeInner, ignores generic og:image
  const priv = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265733",
      personaName: "TestProfile4",
      status: "private",
      avatarUrl: "https://avatars.fastly.steamstatic.com/priv_real_full.jpg",
      ogImage: "https://community.fastly.steamstatic.com/public/shared/images/responsive/steam_share_image.jpg",
    }),
    "76561198060265733"
  );
  assert.equal(priv.ok, true);
  assert.equal(priv.status, "private");
  assert.equal(priv.privacyState, "private");
  assert.equal(priv.steamName, "TestProfile4");
  assert.equal(priv.avatarUrl, "https://avatars.fastly.steamstatic.com/priv_real_full.jpg");

  // Private profile without inner avatar does NOT pick generic steam_share_image.jpg
  const privNoAvatar = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198060265733",
      personaName: "TestProfile4",
      status: "private",
      avatarUrl: null,
      ogImage: "https://community.fastly.steamstatic.com/public/shared/images/responsive/steam_share_image.jpg",
    }),
    "76561198060265733"
  );
  assert.equal(privNoAvatar.avatarUrl, null);

  const emptyPriv = parseProfileHtml(
    makeHtmlProfile({
      steamID64: "76561198000000000",
      personaName: "UnconfiguredUser",
      status: "empty-private",
    }),
    "76561198000000000"
  );
  assert.equal(emptyPriv.ok, true);
  assert.equal(emptyPriv.status, "private");
  assert.equal(emptyPriv.steamName, "UnconfiguredUser");

  const errPage = parseProfileHtml(
    makeSteamErrorHtml("The specified profile could not be found."),
    "76561199999999999"
  );
  assert.equal(errPage.ok, false);
  assert.equal(errPage.status, "error");
  assert.match(errPage.error, /could not be found/);

  const gatewayErr = parseProfileHtml("<html><body>503 Service Unavailable</body></html>", "76561198000000000");
  assert.equal(gatewayErr.ok, false);
  assert.equal(gatewayErr.status, "error");
});

test("parseMiniprofileJson extracts logo/avatar, handles unnamed non-Steam games, and never misclassifies offline", () => {
  const inGame = parseMiniprofileJson(
    JSON.stringify({
      persona_name: "TestProfile0",
      avatar_url: "https://avatars.fastly.steamstatic.com/mini_avatar.jpg",
      in_game: {
        name: "Sixtar Gate: STARTRAIL",
        is_non_steam: false,
        logo: "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1802720/capsule_231x87.jpg",
        rich_presence: "Playing Solar System",
      },
    }),
    "76561198060265730"
  );
  assert.equal(inGame.ok, true);
  assert.equal(inGame.status, "in-game");
  assert.equal(inGame.steamName, "TestProfile0");
  assert.equal(inGame.gameName, "Sixtar Gate: STARTRAIL");
  assert.equal(inGame.avatarUrl, "https://avatars.fastly.steamstatic.com/mini_avatar.jpg");
  assert.equal(
    inGame.gameImageUrl,
    "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1802720/capsule_231x87.jpg"
  );
  assert.equal(inGame.richPresence, "Playing Solar System");

  // Unnamed non-Steam game -> "非 Steam 游戏"
  const nonSteamMini = parseMiniprofileJson(
    JSON.stringify({
      persona_name: "ModPlayer",
      in_game: {
        name: "",
        is_non_steam: true,
      },
    }),
    "76561198060265730"
  );
  assert.equal(nonSteamMini.ok, true);
  assert.equal(nonSteamMini.status, "in-game");
  assert.equal(nonSteamMini.isNonSteam, true);
  assert.equal(nonSteamMini.gameName, NON_STEAM_GAME_LABEL);

  const notInGame = parseMiniprofileJson(
    JSON.stringify({
      level: 20,
      persona_name: "TestProfile2",
      avatar_url: "https://avatars.fastly.steamstatic.com/TestProfile5.jpg",
    }),
    "76561198060265729"
  );
  assert.equal(notInGame.ok, false);
  assert.equal(notInGame.status, "unknown");
  assert.notEqual(notInGame.status, "offline");
  assert.notEqual(notInGame.status, "online");
  assert.equal(notInGame.steamName, "TestProfile2");
  assert.equal(notInGame.avatarUrl, "https://avatars.fastly.steamstatic.com/TestProfile5.jpg");

  const invalid = parseMiniprofileJson("{bad json", "76561198060265729");
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, "error");
});

test("createProfileFetcher enriches missing covers/names via miniprofile, respects 429, and resolves vanity", async () => {
  const requestedUrls = [];
  const fetcher = createProfileFetcher({
    fetchHtml: async (url) => {
      requestedUrls.push(url);
      if (url.includes("/id/TestProfile6/")) {
        return makeHtmlProfile({
          steamID64: "76561198060265730",
          personaName: "TestProfile0",
          status: "in-game",
          gameName: "Sixtar Gate: STARTRAIL",
        });
      }
      if (url.includes("/id/privatevanity/")) {
        return makeHtmlProfile({
          steamID64: "76561198060265733",
          personaName: "TestProfile4",
          status: "private",
        });
      }
      if (url.includes("/id/missing/")) {
        return makeSteamErrorHtml("The specified profile could not be found.");
      }
      if (url.includes("76561198060265730")) {
        // HTML says in-game, has name, but missing game cover -> should enrich logo via miniprofile
        return makeHtmlProfile({
          steamID64: "76561198060265730",
          personaName: "TestProfile0",
          status: "in-game",
          gameName: "Sixtar Gate: STARTRAIL",
          avatarUrl: null,
          gameImageUrl: null,
        });
      }
      if (url.includes("76561198000000099")) {
        // Non-Steam game without name on HTML -> miniprofile also has empty name & is_non_steam: true
        return makeHtmlProfile({
          steamID64: "76561198000000099",
          personaName: "NonSteamUser",
          status: "in-game",
          headerText: "In non-Steam game",
          gameName: null,
        });
      }
      if (url.includes("76561198060265732")) {
        throw new Error("ECONNRESET");
      }
      if (url.includes("76561198060265729")) {
        throw new Error("ECONNRESET");
      }
      if (url.includes("76561198060265731")) {
        // HTTP 429 -> MUST NOT call miniprofile
        throw new HttpStatusError(429);
      }
      throw new Error("unexpected url");
    },
    fetchMiniprofile: async (url) => {
      requestedUrls.push(url);
      if (url.includes("/miniprofile/100000002/json")) {
        return JSON.stringify({
          persona_name: "TestProfile0",
          avatar_url: "https://avatars.fastly.steamstatic.com/from_mini.jpg",
          in_game: {
            name: "Sixtar Gate: STARTRAIL",
            is_non_steam: false,
            logo: "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1802720/capsule_231x87.jpg",
          },
        });
      }
      if (url.includes("/miniprofile/39734371/json")) {
        return JSON.stringify({
          persona_name: "NonSteamUser",
          in_game: { name: "", is_non_steam: true },
        });
      }
      if (url.includes("/miniprofile/100000004/json")) {
        return JSON.stringify({
          persona_name: "TestProfile1",
          in_game: { name: "Maitetsu:Last Run!!", is_non_steam: false },
        });
      }
      if (url.includes("/miniprofile/100000001/json")) {
        return JSON.stringify({ persona_name: "TestProfile2" });
      }
      throw new Error(`unexpected miniprofile call: ${url}`);
    },
  });

  // 1. Vanity resolution
  assert.equal(await fetcher.resolveVanity("TestProfile6"), "76561198060265730");
  assert.equal(await fetcher.resolveVanity("privatevanity"), "76561198060265733");
  assert.equal(await fetcher.resolveVanity("missing"), null);

  // 2. HTML in-game missing cover & avatar -> enriched from miniprofile
  const enriched = await fetcher.fetchProfile("76561198060265730");
  assert.equal(enriched.ok, true);
  assert.equal(enriched.status, "in-game");
  assert.equal(enriched.gameName, "Sixtar Gate: STARTRAIL");
  assert.equal(enriched.avatarUrl, "https://avatars.fastly.steamstatic.com/from_mini.jpg");
  assert.match(enriched.gameImageUrl, /capsule_231x87\.jpg$/);

  // 3. Unnamed non-Steam game resolves cleanly to "非 Steam 游戏"
  const nonSteam = await fetcher.fetchProfile("76561198000000099");
  assert.equal(nonSteam.ok, true);
  assert.equal(nonSteam.status, "in-game");
  assert.equal(nonSteam.isNonSteam, true);
  assert.equal(nonSteam.gameName, NON_STEAM_GAME_LABEL);

  // 4. HTML error -> miniprofile confirms in-game
  const fallbackInGame = await fetcher.fetchProfile("76561198060265732");
  assert.equal(fallbackInGame.ok, true);
  assert.equal(fallbackInGame.status, "in-game");
  assert.equal(fallbackInGame.gameName, "Maitetsu:Last Run!!");

  // 5. HTML error -> miniprofile has no in_game -> stays error, NEVER offline
  const fallbackNoGame = await fetcher.fetchProfile("76561198060265729");
  assert.equal(fallbackNoGame.ok, false);
  assert.equal(fallbackNoGame.status, "error");

  // 6. HTTP 429 -> stays error and NEVER hits miniprofile
  const rateLimited = await fetcher.fetchProfile("76561198060265731");
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.status, "error");
  assert.equal(
    requestedUrls.some((u) => u.includes("/miniprofile/100000003/json")),
    false
  );
});

test("parseProfileXml extracts avatar, game logo, non-Steam label and all states", () => {
  const inGame = parseProfileXml(
    makeXml({
      steamID: "AliceSteam",
      onlineState: "in-game",
      stateMessage: "In-Game<br/>Counter-Strike 2",
      inGameName: "Counter-Strike 2",
      gameLogo: "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/730/capsule_184x69.jpg",
    })
  );
  assert.equal(inGame.ok, true);
  assert.equal(inGame.status, "in-game");
  assert.equal(inGame.avatarUrl, "https://avatars.fastly.steamstatic.com/xml_avatar_full.jpg");
  assert.equal(
    inGame.gameImageUrl,
    "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/730/capsule_184x69.jpg"
  );

  const nonSteamUnnamed = parseProfileXml(
    makeXml({
      steamID: "BobSteam",
      onlineState: "in-game",
      stateMessage: "In non-Steam game",
      inGameName: null,
    })
  );
  assert.equal(nonSteamUnnamed.status, "in-game");
  assert.equal(nonSteamUnnamed.isNonSteam, true);
  assert.equal(nonSteamUnnamed.gameName, NON_STEAM_GAME_LABEL);
});

test("image_cache caches avatars/game covers with TTL, deduplicates, reuses stale on error, and falls back", async (t) => {
  const { cacheDir } = makeTmpPaths(t);
  let nowMs = Date.parse("2026-12-10T10:00:00.000Z");
  let fetchCount = 0;
  let shouldFail = false;

  const cache = createImageCache({
    cacheDir,
    now: () => nowMs,
    fetchBuffer: async (url) => {
      fetchCount += 1;
      if (shouldFail) {
        const err = new Error("HTTP 429");
        err.status = 429;
        throw err;
      }
      if (url.includes("invalid-html")) {
        return Buffer.from("<html>404 Not Found</html>", "utf8");
      }
      return TINY_PNG;
    },
  });

  assert.equal(detectImageMime(TINY_PNG), "image/png");
  assert.equal(detectImageMime(Buffer.from("<html></html>")), null);

  const avatarUrl = "https://avatars.fastly.steamstatic.com/test_user_full.jpg";
  const gameUrl = "https://shared.fastly.steamstatic.com/apps/730/capsule_231x87.jpg";

  // Concurrent requests deduplicate to 1 download
  const [a1, a2] = await Promise.all([
    cache.getAvatarDataUri(avatarUrl),
    cache.getAvatarDataUri(avatarUrl),
  ]);
  assert.equal(fetchCount, 1);
  assert.ok(a1.startsWith("data:image/png;base64,"));
  assert.equal(a1, a2);

  // Within 6h TTL -> cache hit (no new fetch)
  nowMs += AVATAR_TTL_MS - 60_000;
  const a3 = await cache.getAvatarDataUri(avatarUrl);
  assert.equal(fetchCount, 1);
  assert.equal(a3, a1);

  // After 6h TTL with transient 429 error -> returns stale cached copy instead of placeholder
  nowMs += 120_000;
  shouldFail = true;
  const aStale = await cache.getAvatarDataUri(avatarUrl);
  assert.equal(fetchCount, 2);
  assert.equal(aStale, a1);

  // Uncached URL on error -> returns Steam default placeholder
  const aFallback = await cache.getAvatarDataUri("https://avatars.fastly.steamstatic.com/never_cached.jpg");
  assert.equal(aFallback, DEFAULT_AVATAR_DATA_URI);

  // Recover network & test 24h game cover TTL
  shouldFail = false;
  const g1 = await cache.getGameCapsuleDataUri(gameUrl);
  assert.ok(g1.startsWith("data:image/png;base64,"));
  const countAfterGame = fetchCount;
  nowMs += GAME_IMAGE_TTL_MS - 60_000;
  const g2 = await cache.getGameCapsuleDataUri(gameUrl);
  assert.equal(fetchCount, countAfterGame);
  assert.equal(g2, g1);

  // Non-image response -> rejected and falls back cleanly
  const bad = await cache.getGameCapsuleDataUri("https://example.com/invalid-html.jpg");
  assert.equal(bad, DEFAULT_GAME_CAPSULE_DATA_URI);
  assert.equal(await cache.getAvatarDataUri(null), DEFAULT_AVATAR_DATA_URI);
});

test("render_card builds escaped HTML, renders valid PNGs offline via Chromium, and prunes old renders", async (t) => {
  const { rendersDir } = makeTmpPaths(t);
  const tinyDataUri = `data:image/png;base64,${TINY_PNG.toString("base64")}`;

  const statusHtml = buildStatusCardHtml({
    nowMs: Date.parse("2026-12-10T10:30:00.000Z"),
    filterLabel: "<script>alert(1)</script>",
    items: [
      {
        groupName: "群友A",
        steamName: "SteamA",
        status: "in-game",
        gameName: "Sixtar Gate: STARTRAIL",
        isNonSteam: false,
        avatarDataUri: tinyDataUri,
        gameImageDataUri: tinyDataUri,
      },
      {
        groupName: "群友B",
        steamName: "",
        status: "in-game",
        gameName: NON_STEAM_GAME_LABEL,
        isNonSteam: true,
        avatarDataUri: DEFAULT_AVATAR_DATA_URI,
        gameImageDataUri: NON_STEAM_CAPSULE_DATA_URI,
      },
      {
        groupName: "群友C",
        steamName: "OnlineC",
        status: "online",
        avatarDataUri: DEFAULT_AVATAR_DATA_URI,
      },
      {
        groupName: "群友D",
        steamName: "OfflineD",
        status: "offline",
        avatarDataUri: DEFAULT_AVATAR_DATA_URI,
      },
    ],
  });
  assert.ok(!statusHtml.includes("<script>alert(1)</script>"));
  assert.ok(statusHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(statusHtml.includes("Sixtar Gate: STARTRAIL"));

  const notifyHtml = buildNotifyCardHtml({
    nowMs: Date.parse("2026-12-10T10:30:00.000Z"),
    events: [
      {
        kind: "start",
        groupName: "群友A",
        steamName: "SteamA",
        onlineState: "in-game",
        gameName: "Sixtar Gate: STARTRAIL",
        avatarDataUri: tinyDataUri,
        gameImageDataUri: tinyDataUri,
      },
      {
        kind: "stop",
        groupName: "群友B",
        steamName: "SteamB",
        onlineState: "online",
        prevGame: "Counter-Strike 2",
        duration: "32 分钟",
        avatarDataUri: DEFAULT_AVATAR_DATA_URI,
        gameImageDataUri: tinyDataUri,
      },
    ],
  });
  assert.ok(notifyHtml.includes("正在玩"));
  assert.ok(notifyHtml.includes("已退出"));
  assert.ok(notifyHtml.includes("32 分钟"));

  // Real offline Chromium rendering check
  const renderedStatus = await renderStatusCard({
    nowMs: Date.parse("2026-12-10T10:30:00.000Z"),
    items: [
      {
        groupName: "群友A",
        steamName: "SteamA",
        status: "in-game",
        gameName: "Sixtar Gate: STARTRAIL",
        isNonSteam: false,
        avatarDataUri: tinyDataUri,
        gameImageDataUri: tinyDataUri,
      },
      {
        groupName: "群友B",
        steamName: "OnlineB",
        status: "online",
        avatarDataUri: DEFAULT_AVATAR_DATA_URI,
      },
    ],
  });
  assert.equal(detectImageMime(renderedStatus.png), "image/png");
  assert.equal(renderedStatus.width, STATUS_CARD_WIDTH * 2);
  assert.ok(renderedStatus.height > 200);

  const renderedNotify = await renderNotifyCard({
    nowMs: Date.parse("2026-12-10T10:30:00.000Z"),
    events: [
      {
        kind: "switch",
        groupName: "群友A",
        steamName: "SteamA",
        onlineState: "in-game",
        gameName: "Sixtar Gate: STARTRAIL",
        prevGame: "Counter-Strike 2",
        duration: "1 小时 5 分钟",
        avatarDataUri: tinyDataUri,
        gameImageDataUri: tinyDataUri,
      },
    ],
  });
  assert.equal(detectImageMime(renderedNotify.png), "image/png");
  assert.equal(renderedNotify.width, NOTIFY_CARD_WIDTH * 2);
  assert.ok(renderedNotify.height > 150);

  // Pruning keeps only newest maxFiles PNGs
  const created = [];
  for (let i = 0; i < 6; i += 1) {
    const p = saveRenderedPng(rendersDir, "status", TINY_PNG, 20);
    const ts = (Date.now() - (10 - i) * 1000) / 1000;
    fs.utimesSync(p, ts, ts);
    created.push(p);
  }
  const latestPath = saveRenderedPng(rendersDir, "status", TINY_PNG, 3);
  const remaining = fs.readdirSync(rendersDir).filter((f) => f.endsWith(".png"));
  assert.equal(remaining.length, 3);
  assert.equal(fs.existsSync(latestPath), true);
  assert.equal(fs.existsSync(created[5]), true);
  assert.equal(fs.existsSync(created[4]), true);
  assert.equal(fs.existsSync(created[0]), false);
});

test("bind, quick-bind, update, list, find (keyword & @mention), unbind, invalid input and help", async (t) => {
  const { dataPath, statePath, cacheDir, rendersDir } = makeTmpPaths(t);
  let clock = Date.parse("2026-12-10T10:00:00.000Z");

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, {
    dataPath,
    statePath,
    cacheDir,
    rendersDir,
    now: () => {
      clock += 1000;
      return clock;
    },
  });

  assert.deepEqual(harness.getCommands(), [
    {
      name: "steam",
      aliases: ["好友码", "steamid"],
      description: "Steam好友码记录与查询",
      permission: "all",
    },
  ]);
  assert.equal(harness.hasMiddleware(), false);
  assert.equal(harness.hasStartupListener(), true);
  const ordinary = await harness.message("正常群聊");
  assert.equal(ordinary.passthrough, true);
  assert.equal(ordinary.messages.length, 0);
  assert.equal(ordinary.backgroundCount, 0);
  assert.equal(harness.wakes.length, 0);

  const emptyRes = await harness.command("/steam");
  assert.equal(emptyRes.matched, true);
  assert.match(emptyRes.messages[0].text, /还没有人登记/);

  const helpRes = await harness.command("/steam 帮助");
  const help = helpRes.messages[0].text;
  for (const input of ["/steam help", "/steam h", "/steam ?", "/好友码 帮助", "/steamid help"]) {
    assert.equal((await harness.command(input)).messages[0].text, help, input);
  }
  // QQ renders long responses as Markdown. Soft line breaks alone collapse.
  const lists = help.split("\n\n").filter(block => block.startsWith("- "));
  assert.deepEqual(lists.map(block => block.split("\n").length), [3, 5, 1, 2, 1]);
  for (const line of lists.join("\n").split("\n")) {
    assert.match(line, /^- `\/steam [^`]+`[^`]*$/);
  }
  assert.match(helpRes.messages[0].text, /列表.*好友短链.*s\.team\/p\//);
  assert.match(helpRes.messages[0].text, /查 .*数字好友码/);
  assert.match(helpRes.messages[0].text, /\/steam 绑定/);
  assert.match(helpRes.messages[0].text, /\/steam 状态/);
  assert.match(helpRes.messages[0].text, /\/steam 播报/);

  const bind1 = await harness.command("/steam 绑定 123456789 主打CS2", {
    userId: "u1",
    username: "小明",
  });
  assert.match(bind1.messages[0].text, /已绑定/);
  assert.match(bind1.messages[0].text, /123456789/);
  assert.match(bind1.messages[0].text, /76561198083722517/);

  const bind2 = await harness.command("/steam bind 76561197960287930 G胖粉丝", {
    userId: "u2",
    username: "小红",
  });
  assert.match(bind2.messages[0].text, /好友码：22202/);

  const bind3 = await harness.command(
    "/steam add https://steamcommunity.com/profiles/76561198000000001/ 老头环玩家",
    { userId: "u3", username: "阿强" }
  );
  assert.match(bind3.messages[0].text, /好友码：39734273/);

  const bind4 = await harness.command("/好友码 888888 快捷绑定备注", {
    userId: "u4",
    username: "土豆",
  });
  assert.match(bind4.messages[0].text, /888888/);

  const update4 = await harness.command("/steam https://s.team/p/hj-qp/TOKEN123 改绑邀请码", {
    userId: "u4",
    username: "土豆",
  });
  assert.match(update4.messages[0].text, /已更新/);
  assert.match(update4.messages[0].text, /好友码：22202/);

  const listRes = await harness.command("/steam 列表");
  const listText = listRes.messages[0].text;
  assert.match(listText, /共 4 人/);
  assert.ok(listText.indexOf("土豆") < listText.indexOf("阿强"));
  assert.match(listText, /\[土豆\]\(https:\/\/s\.team\/p\/hj-qp\)（改绑邀请码）\n/);
  assert.match(listText, /\[小明\]\(https:\/\/s\.team\/p\/khq-rtch\)（主打CS2）$/);
  assert.doesNotMatch(listText, /22202|39734273|123456789|7656119|TOKEN123/);

  const findByNote = await harness.command("/steam 查 老头环");
  assert.match(findByNote.messages[0].text, /阿强/);

  const findByMention = await harness.command("/steam 查 @小明", {
    mentions: [
      { userId: "bot-self", nickname: "Bot", self: true },
      { userId: "u1", nickname: "小明", memberNickname: "群友小明", self: false },
    ],
  });
  assert.match(findByMention.messages[0].text, /123456789/);

  const longNoteRes = await harness.command(`/steam 绑定 123456789 ${"一".repeat(41)}`, {
    userId: "u1",
    username: "小明",
  });
  assert.match(longNoteRes.messages[0].text, /备注最多 40 字/);

  const unbindRes = await harness.command("/steam 解绑", { userId: "u4", username: "土豆" });
  assert.match(unbindRes.messages[0].text, /已解绑/);

  const listAfter = await harness.command("/steam list");
  assert.match(listAfter.messages[0].text, /共 3 人/);
});

test("default and alias lists link only the nickname to the Steam short URL, while bind and single lookup keep IDs and profile", async (t) => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, paths);
  const user = { userId: "u1", username: "橙子" };
  const code = "1073741824";
  const id = String(STEAM_ID64_BASE + BigInt(code));
  const bind = await harness.command(`/steam 绑定 ${code} 一起玩`, user);
  const saved = fs.readFileSync(paths.dataPath, "utf8");
  for (const cmd of ["/steam", "/steam 列表", "/steam list", "/steam ls", "/steam 全部", "/steam ALL", "/好友码", "/steamid list"]) {
    const { messages } = await harness.command(cmd);
    assert.equal(messages.length, 1, cmd);
    assert.deepEqual(messages[0].elements.map(el => el.type), ["text"]);
    assert.equal(messages[0].text, "🎮 本群 Steam 好友短链（共 1 人）· 第 1/1 页\n1. [橙子](https://s.team/p/gbbb-bbbb)（一起玩）");
  }
  const query = await harness.command("/steam 查 橙子");
  const mention = await harness.command("/steam", { mentions: [{ userId: "u1", nickname: "橙子" }] });
  for (const result of [bind, query, mention]) {
    const { text } = result.messages[0];
    assert.ok(text.includes(`好友码：${code}`));
    assert.ok(text.includes(`SteamID64：${id}`));
    assert.ok(text.includes(`主页：https://steamcommunity.com/profiles/${id}`));
    assert.doesNotMatch(text, /s\.team/);
  }
  assert.deepEqual(harness.recalled, []);
  assert.equal(fs.readFileSync(paths.dataPath, "utf8"), saved);
});

test("list fields stay literal inside and outside the link across punctuation, newlines and attempted links", async (t) => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, paths);
  const first = { userId: "u1", friendCode: "22202", updatedAt: "2026-12-10",
    displayName: "[A](B)\r\n**猫** ](https://x.test)\\",
    note: "(组队)\u2028![图](x)\t`a`_~|<b>\\" };
  const second = { userId: "u2", friendCode: "0", displayName: "\n \u2029", note: "[旧]" };
  const saved = JSON.stringify({ version: 1, records: { u1: first, u2: second } });
  fs.writeFileSync(paths.dataPath, saved);
  const { messages } = await harness.command("/steam");
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].text.split("\n"), [
    "🎮 本群 Steam 好友短链（共 2 人）· 第 1/1 页",
    "1. [\\[A\\]\\(B\\) \\*\\*猫\\*\\* \\]\\(https\\:\\/\\/x\\.test\\)\\\\](https://s.team/p/hj-qp)（\\(组队\\) \\!\\[图\\]\\(x\\) \\`a\\`\\_\\~\\|\\<b\\>\\\\）",
    "2. 群友（\\[旧\\]） — 链接不可用",
  ]);
  assert.equal(fs.readFileSync(paths.dataPath, "utf8"), saved);
});

function pageButton(harness, message, label) {
  const button = message.elements.find(el => el.type === "button" && el.attrs.label === label);
  assert.ok(button, `missing ${label}`);
  const { id, payload } = button.attrs;
  // createTestContext assigns one-based message IDs in send order.
  const index = harness.sent.indexOf(message);
  assert.notEqual(index, -1);
  return { id, label, payload: structuredClone(payload), messageId: `test-msg-${index + 1}` };
}

// Walk the actual returned buttons. Each click must deliver exactly one message.
async function readAllPages(harness, command) {
  let result = await harness.command(command);
  const messages = [];
  for (;;) {
    assert.equal(result.messages.length, 1);
    const [message] = result.messages;
    messages.push(message);
    const page = messages.length;
    const match = /第 (\d+)\/(\d+) 页\n/.exec(message.text);
    assert.ok(match);
    assert.equal(Number(match[1]), page);
    const total = Number(match[2]);
    assert.ok(page <= total && total < 100);
    assert.deepEqual(message.elements.slice(1).map(el => el.attrs.label), [
      ...(page > 1 ? ["上一页"] : []), ...(page < total ? ["下一页"] : []),
    ]);
    if (page === total) return messages;
    result = await harness.button(pageButton(harness, message, "下一页"));
  }
}

function sampleList(count) {
  return Array.from({ length: count }, (_, i) => ({
    userId: `u${i}`, displayName: `玩家${i}`, friendCode: String(1073741824 + i),
    steamId64: String(STEAM_ID64_BASE + BigInt(1073741824 + i)),
    updatedAt: new Date(1800000000000 - i * 1000).toISOString(),
  }));
}

function writeList(paths, rows) {
  const records = Object.fromEntries(rows.map(row => [row.userId, row]));
  fs.writeFileSync(paths.dataPath, JSON.stringify({ version: 1, records }));
}

test("short links show Steam persona icons, explicit privacy and game names without changing detail text", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext();
  t.after(() => harness.dispose());
  const rows = sampleList(14);
  const states = [0, 1, 2, 3, 4, 5, 6].map(personastate => ({ personastate }));
  states.push({ ...game, personastate: 2 }, { ...game, communityvisibilitystate: 1 },
    { ...game, communityvisibilitystate: 2 }, { personastate: 99 }, { communityvisibilitystate: 0 },
    { personastate: null }, null);
  writeList(paths, rows);
  await harness.load(plugin, { ...paths, fetchSummaries: async url => {
    const requested = new Set(batchIds(url));
    return summariesResponse(rows.flatMap(({ steamId64 }, i) => requested.has(steamId64) && states[i]
      ? [player(steamId64, states[i])] : []).reverse());
  } });
  const pages = await readAllPages(harness, "/steam");
  const icons = ["⚪", "🟢", "🔴", "🟡", "🟡", "🤝", "🕹️", "🎮 Test Game", "🔒", "🔒", "❔", "❔", "❔", "❔"];
  assert.deepEqual(pages.flatMap(m => m.text.split("\n").slice(1)), rows.map((row, i) =>
    `${i + 1}. [${row.displayName}](${inviteUrlFor(row.friendCode)}) ${icons[i]}`));
  assert.match((await harness.command("/steam 查 玩家2")).messages[0].text, /Steam · Player · 在线/);
  assert.match((await harness.command("/steam 查 玩家8")).messages[0].text, /资料未公开/);
});

test("short-link pagination and escaping remain stable when every game name changes", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext();
  t.after(() => harness.dispose());
  const rows = sampleList(22);
  rows[16].displayName = "🍊".repeat(300);
  rows[17].note = "[队友]";
  writeList(paths, rows);
  let mode = "offline";
  const shortTitle = "Age of Empires II: Definitive Edition";
  const longTitle = "🎲]".repeat(125);
  await harness.load(plugin, { ...paths, fetchSummaries: async url => summariesResponse(batchIds(url).map((id, i) =>
    player(id, mode === "offline" ? { personastate: 0 } : { gameextrainfo:
      mode === "normal" ? (i === 0 ? shortTitle : "Dota 2") : (i === 1 ? "[a]\n(b)" : longTitle) }))) });
  const before = await readAllPages(harness, "/steam");
  mode = "normal";
  const normal = await readAllPages(harness, "/steam");
  mode = "long";
  const after = await readAllPages(harness, "/steam");
  const links = messages => messages.map(m => m.text.split("\n").slice(1).map(line => line.split(/ (?:🎮|⚪)/u)[0]));
  assert.deepEqual(links(normal), links(before));
  assert.deepEqual(links(after), links(before));
  assert.equal(links(after).flat().length, rows.length);
  assert.match(normal[0].text, /🎮 Age of Empires II\\: Definitive Edition\n/);
  assert.match(after[0].text, /🎮 \\\[a\\\] \\\(b\\\)\n/);
  for (const { text } of after) {
    assert.ok(text.length <= 500 && text.isWellFormed());
    assert.doesNotMatch(text, /\\…/);
    for (const row of text.split("\n").slice(1)) {
      assert.match(row, /\]\(https:\/\/s\.team\/p\/[a-z-]+\).* 🎮 \S/);
      if (row.includes("🎲")) assert.match(row, /🎮 (?:🎲\\\])*🎲?…$/u);
    }
  }
});

test("list buttons and manual aliases navigate the same sorted page and fetch only visible summaries", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext();
  t.after(() => harness.dispose());
  const rows = sampleList(17), calls = [];
  rows[8].updatedAt = rows[7].updatedAt; // tie at the page boundary
  rows[7].displayName = "A";
  rows[8].displayName = "B";
  writeList(paths, [...rows].reverse());
  const saved = fs.readFileSync(paths.dataPath, "utf8");
  await harness.load(plugin, { ...paths, fetchSummaries: async url => {
    const ids = batchIds(url);
    calls.push(ids);
    return summariesResponse(ids.map(id => player(id, { communityvisibilitystate: calls.length % 2 ? 3 : 1 })));
  } });
  const messages = await readAllPages(harness, "/steam");
  assert.equal(messages.length, 3);
  assert.deepEqual(calls, [0, 8, 16].map(i => rows.slice(i, i + 8).map(r => r.steamId64)));
  assert.match(messages[0].text, /8\. \[A\].+ 🟢$/);
  assert.match(messages[1].text, /第 2\/3 页\n9\. \[B\].+ 🔒/);
  assert.match(messages[2].text, /第 3\/3 页\n17\. \[玩家16\]/);
  const back = await harness.button(pageButton(harness, messages[2], "上一页"));
  assert.deepEqual(back.messages, [messages[1]]);
  const first = await harness.button(pageButton(harness, back.messages[0], "上一页"));
  assert.deepEqual(first.messages, [messages[0]]);
  const turns = [1, 2, 3, 4].map(i => ({ messageId: `test-msg-${i}` }));
  assert.deepEqual(harness.recalled, turns);
  for (const cmd of ["/steam 列表 2", "/steamid ls 2", "/好友码 全部 2", "/steam ALL 2", "/steam list 2"]) {
    const { messages } = await harness.command(cmd);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /第 2\/3 页\n9\. \[B\]/);
    assert.deepEqual(calls.at(-1), calls[1]);
  }
  assert.deepEqual(harness.recalled, turns);
  assert.equal(fs.readFileSync(paths.dataPath, "utf8"), saved);
  assert.equal(fs.existsSync(paths.statePath), false);
  assert.deepEqual(harness.wakes, []);
});

test("list buttons ignore other users, unknown actions and invalid payloads without querying Steam", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext();
  t.after(() => harness.dispose());
  writeList(paths, sampleList(10));
  let requests = 0;
  await harness.load(plugin, { ...paths, fetchSummaries: async () => {
    requests++;
    return new Response("failed", { status: 502 });
  } });
  const viewer = { userId: "viewer" };
  const [first] = (await harness.command("/steam", viewer)).messages;
  assert.match(first.text, /s\.team.*❔/);
  assert.equal(first.elements[1].attrs.userId, viewer.userId);
  const next = pageButton(harness, first, "下一页");
  assert.equal((await harness.button(next, { userId: "someone-else" })).messages.length, 0);
  const invalid = [null, {}, [], { page: 1, pages: 2 }, ...[0, 2, -1, 1.5, "1", null, Number.MAX_VALUE]
    .map(page => ({ ...next.payload, page })), ...[0, 1, 1.5, "2", 2 ** 32].map(pages => ({ ...next.payload, pages }))];
  for (const event of [{ ...next, id: "other" }, { ...next, id: "steam-list-prev" },
      ...invalid.map(payload => ({ ...next, payload }))]) {
    assert.deepEqual((await harness.button(event, viewer)).messages, []);
  }
  for (const page of ["0", "-1", "1.2", "1e0", "2 3", "9007199254740992", "abc"]) {
    assert.match((await harness.command(`/steam 列表 ${page}`, viewer)).messages[0].text, /正整数/);
  }
  assert.match((await harness.command("/steam list 3", viewer)).messages[0].text, /共 2 页/);
  assert.equal(requests, 1);
  assert.deepEqual(harness.recalled, []);
  const [last] = (await harness.button(next, viewer)).messages;
  assert.deepEqual(harness.recalled, [{ messageId: next.messageId }]);
  assert.match(last.text, /第 2\/2 页\n9\..*❔/);
  assert.equal(last.elements[1].attrs.userId, viewer.userId);
  assert.equal(requests, 2);
});

// Use SDK dispatch (including automatic sending of returned fragments) with a
// controlled delivery bridge so we can pause and reject individual receipts.
async function turnHarness(t) {
  const paths = makeTmpPaths(t);
  writeList(paths, sampleList(17));
  const h = { sent: [], recalled: [], now: 1_800_000_000_000 };
  const runtime = await createPluginContext({ bridge: {
    async send({ elements, runId }) {
      h.sent.push({ elements, runId });
      if (h.send) return h.send();
      return { status: "delivered", messageId: `test-msg-${h.sent.length}` };
    },
    async recall({ messageId, runId }) {
      h.recalled.push({ messageId, runId });
      if (h.recall) return h.recall();
      return { status: "recalled", messageId };
    },
  } });
  t.after(() => runtime.dispose());
  const meta = { name: plugin.name, scope: "conversation", revision: "turns" };
  await runtime.loadPlugin(meta, steamPlugin, { ...paths, now: () => h.now });
  const sessionData = { conversationId: "qq:test:group:list", scene: "group", sender: { userId: "reader" },
    messageId: "user-message", replyTo: { platformMessageId: "quoted-message" } };
  let seq = 0;
  h.list = async () => {
    const result = await runtime.dispatchCommand({ runId: `list-${++seq}`, plugin: meta.name,
      command: "steam", rawArgs: "list 2", sessionData });
    assert.equal(result.sentCount, 1);
    const message = h.sent.at(-1);
    return { next: pageButton(h, message, "下一页"), prev: pageButton(h, message, "上一页") };
  };
  h.click = (event, signal) => runtime.dispatchButton({ runId: `click-${++seq}`, plugin: meta.name,
    pluginScope: meta.scope, event, sessionData, signal });
  return h;
}

test("list turns only recall the clicked message after delivery, ignoring payload, user and quote IDs", async t => {
  const h = await turnHarness(t);
  const a = await h.list(), b = await h.list();
  a.next.payload.messageId = b.next.messageId;
  a.next.payload.oldMessageId = "user-message";
  const entered = Promise.withResolvers(), receipt = Promise.withResolvers();
  h.send = () => { entered.resolve(); return receipt.promise; };
  const pending = h.click(a.next);
  await entered.promise;
  assert.deepEqual(h.recalled, []);
  assert.match(h.sent.at(-1).elements[0].attrs.content, /第 3\/3 页/);
  // An in-flight request blocks both directions on A, but never B.
  h.send = null;
  for (const event of [a.next, a.prev]) assert.equal((await h.click(event)).sentCount, 0);
  assert.equal((await h.click(b.prev)).sentCount, 1);
  assert.match(h.sent.at(-1).elements[0].attrs.content, /第 1\/3 页/);
  assert.deepEqual(h.recalled, [{ messageId: b.prev.messageId, runId: h.sent[3].runId }]);
  receipt.resolve({ status: "delivered", messageId: "replacement" });
  assert.equal((await pending).sentCount, 1);
  assert.deepEqual(h.recalled[1], { messageId: a.next.messageId, runId: h.sent[2].runId });
  assert.equal((await h.click(a.prev)).sentCount, 0);
  assert.equal(h.recalled.length, 2);
  assert.equal(h.sent.length, 4);
});

test("list turns ignore absent or malformed event message IDs, even with a payload ID", async t => {
  const h = await turnHarness(t), { next } = await h.list();
  next.payload.messageId = "user-message";
  for (const messageId of [undefined, null, 1, {}, "", "   ", " trimmed "]) {
    assert.equal((await h.click({ ...next, messageId })).sentCount, 0);
  }
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.recalled, []);
  assert.equal((await h.click(next)).sentCount, 1);
  assert.deepEqual(h.recalled.map(x => x.messageId), [next.messageId]);
});

test("list turns preserve old pages on negative, uncertain, missing or thrown receipts and never auto-retry", async t => {
  const h = await turnHarness(t);
  for (const status of ["failed", "skipped", "unknown", "unexpected", "missing", "throw"]) {
    const { next } = await h.list();
    const before = h.sent.length;
    h.send = () => {
      if (status === "throw") throw new Error("transport");
      if (status !== "missing") return { status, messageId: "unconfirmed" };
    };
    await h.click(next);
    assert.equal((await h.click(next)).sentCount, 0);
    assert.equal(h.sent.length, before + 1);
    assert.deepEqual(h.recalled, []);
    h.send = null;
    h.last = next;
  }
  h.now += 4_000;
  h.send = () => ({ status: "delivered" }); // SendReceipt.messageId is optional.
  assert.equal((await h.click(h.last)).sentCount, 1);
  assert.deepEqual(h.recalled.map(x => x.messageId), [h.last.messageId]);
});

test("list turns avoid recall on cancellation and on a replacement with the source ID", async t => {
  const h = await turnHarness(t);
  const a = await h.list(), b = await h.list();
  const controller = new AbortController();
  h.send = () => { controller.abort(); return { status: "delivered", messageId: "new" }; };
  await h.click(a.next, controller.signal);
  h.send = () => ({ status: "delivered", messageId: b.next.messageId });
  await h.click(b.next);
  assert.equal(h.sent.length, 4);
  assert.deepEqual(h.recalled, []);
});

test("list turns never resend or post an error if a recall expires, is refused, is unknown or throws", async t => {
  const h = await turnHarness(t);
  for (const reason of ["expired", "no_permission", "already_recalled", "not_found", "transport", "throw"]) {
    const { prev } = await h.list();
    const sent = h.sent.length, recalled = h.recalled.length;
    h.recall = () => {
      if (reason === "throw") throw new Error("recall unavailable");
      return { status: reason === "transport" ? "unknown" : "failed", reason, messageId: prev.messageId };
    };
    assert.equal((await h.click(prev)).sentCount, 1);
    h.now += 4_000;
    assert.equal((await h.click(prev)).sentCount, 0);
    assert.equal(h.sent.length, sent + 1);
    assert.equal(h.recalled.length, recalled + 1);
    assert.equal(h.recalled.at(-1).messageId, prev.messageId);
  }
});

test("old list buttons re-read current records, clamp shrinking pages and handle single and empty lists", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, paths);
  const rows = sampleList(17);
  writeList(paths, rows);
  // A successful turn consumes the source. Give each scenario a fresh list.
  const buttons = [];
  for (let i = 0; i < 4; i++) {
    const [original] = (await harness.command("/steam 列表 2")).messages;
    buttons.push(pageButton(harness, original, "下一页"));
  }
  const click = async () => {
    const { messages } = await harness.button(buttons.shift());
    assert.equal(messages.length, 1);
    return messages[0];
  };
  writeList(paths, sampleList(25));
  const larger = await click();
  assert.match(larger.text, /第 3\/4 页\n17\. \[玩家16\]/);
  assert.equal(larger.elements.length, 3);
  writeList(paths, rows.slice(0, 9));
  const smaller = await click();
  assert.match(smaller.text, /第 2\/2 页\n9\. \[玩家8\]/);
  assert.doesNotMatch(smaller.text, /玩家16/);
  assert.equal(smaller.elements[1].attrs.label, "上一页");
  writeList(paths, rows.slice(0, 1));
  const single = await click();
  assert.match(single.text, /第 1\/1 页/);
  assert.deepEqual(single.elements.map(el => el.type), ["text"]);
  writeList(paths, []);
  const empty = await click();
  assert.match(empty.text, /还没有人登记/);
  assert.deepEqual(empty.elements.map(el => el.type), ["text"]);
  // Only the first click actually delivered the requested third page.
  assert.deepEqual(harness.recalled, [{ messageId: "test-msg-1" }]);
  assert.equal(fs.existsSync(paths.statePath), false);
  assert.deepEqual(harness.wakes, []);
  assert.match((await harness.command("/steam 2", { userId: "u2" })).messages[0].text, /已绑定.*\n.*\n好友码：2\n/);
});

test("escaping and clipping never split Markdown escapes or let a note take over a link", async (t) => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, paths);
  const records = {
    u1: { userId: "u1", friendCode: "22202", displayName: "]".repeat(400), note: "[组]", updatedAt: "2026-12-10" },
    u2: { userId: "u2", friendCode: "22202", displayName: "A", note: "\\".repeat(400) },
  };
  fs.writeFileSync(paths.dataPath, JSON.stringify({ version: 1, records }));
  const messages = await readAllPages(harness, "/steam");
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => m.text.length <= 500 && m.text.split("\n").length === 2));
  assert.match(messages[0].text, /\n1\. \[(?:\\\])+…\]\(https:\/\/s\.team\/p\/hj-qp\)（\\\[组\\\]）$/u);
  assert.match(messages[1].text, /\n2\. \[A\]\(https:\/\/s\.team\/p\/hj-qp\)（(?:\\\\)+…）$/u);
});

test("long QQ lists send complete ordered Markdown links within 500 characters and 20 lines", async (t) => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, paths);
  const records = {};
  const expected = [];
  for (let i = 0; i < 55; i++) {
    const userId = `u${i}`;
    const displayName = i ? `玩家${i}` : "小\r\n橘";
    const note = i % 2 ? "🎮".repeat(40) : "";
    const friendCode = String(1073741824 + i);
    records[userId] = { userId, displayName, note, friendCode, steamId64: String(STEAM_ID64_BASE + BigInt(friendCode)),
      updatedAt: new Date(1800000000000 - i * 1000).toISOString() };
    expected.push(`${i + 1}. [${i ? displayName : "小 橘"}](${inviteUrlFor(friendCode)})${note ? `（${note}）` : ""}`);
  }
  fs.writeFileSync(paths.dataPath, JSON.stringify({ version: 1, records }));
  const messages = await readAllPages(harness, "/steam ls");
  assert.ok(messages.length > 2);
  const actual = [];
  for (const { text, elements } of messages) {
    assert.equal(elements[0].type, "text");
    assert.ok(elements.slice(1).every(el => el.type === "button"));
    assert.ok(text.length <= 500);
    const [header, ...rows] = text.split("\n");
    assert.match(header, /共 55 人/);
    assert.ok(rows.length > 0 && rows.length <= 8);
    actual.push(...rows);
  }
  assert.deepEqual(actual, expected);
});

test("an oversized display name does not split the short URL, note, or an emoji across messages", async (t) => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, paths);
  const first = { userId: "u1", displayName: "🍊".repeat(300), friendCode: "22202", note: "一起玩" };
  const second = { userId: "u2", displayName: "A", friendCode: "1073741824" };
  fs.writeFileSync(paths.dataPath, JSON.stringify({ version: 1, records: { u1: first, u2: second } }));
  const messages = await readAllPages(harness, "/steam");
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => m.text.length <= 500 && m.text.split("\n").length === 2));
  assert.ok(messages.some(m => /\[🍊+…\]\(https:\/\/s\.team\/p\/hj-qp\)（一起玩）$/u.test(m.text)));
  assert.ok(messages.some(m => m.text.endsWith("[A](https://s.team/p/gbbb-bbbb)")));
});

test("/steam 状态 renders Steam image card, supports filtering, and gracefully falls back to text on render error", async (t) => {
  const { dataPath, statePath, cacheDir, rendersDir } = makeTmpPaths(t);
  let failRender = false;
  const renderCalls = [];

  const htmlFixtures = new Map([
    [
      "76561198000000001",
      makeHtmlProfile({
        steamID64: "76561198000000001",
        personaName: "OfflineGuy",
        status: "offline",
      }),
    ],
    [
      "76561198000000002",
      makeHtmlProfile({
        steamID64: "76561198000000002",
        personaName: "ProGamer",
        status: "in-game",
        gameName: "Black Myth: Wukong",
        gameImageUrl: "https://shared.fastly.steamstatic.com/apps/2358720/capsule_184x69.jpg",
      }),
    ],
    [
      "76561198000000003",
      makeHtmlProfile({
        steamID64: "76561198000000003",
        personaName: "OnlineBuddy",
        status: "online",
      }),
    ],
    [
      "76561198000000004",
      makeHtmlProfile({
        steamID64: "76561198000000004",
        personaName: "SecretNick",
        status: "private",
      }),
    ],
  ]);

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, {
    dataPath,
    statePath,
    cacheDir,
    rendersDir,
    fetchStore: storeFixture,
    fetchImageBuffer: async () => TINY_PNG,
    renderStatusCard: async (payload) => {
      renderCalls.push(payload);
      if (failRender) {
        throw new Error("chromium crashed");
      }
      return { png: TINY_PNG, width: 1160, height: 600 };
    },
    fetchHtml: async (url) => {
      const m = /profiles\/(\d{17})/.exec(url);
      const id = m?.[1];
      if (id === "76561198000000005") {
        throw new Error("ETIMEDOUT");
      }
      if (!htmlFixtures.has(id)) throw new Error("404");
      return htmlFixtures.get(id);
    },
  });

  // Empty status
  const emptyStatus = await harness.command("/steam 状态");
  assert.match(emptyStatus.messages[0].text, /还没有人绑定/);

  // Bind 5 users in arbitrary order
  await harness.command("/steam 76561198000000001", { userId: "u1", username: "离线甲" });
  await harness.command("/steam 76561198000000004", { userId: "u4", username: "隐私丁" });
  await harness.command("/steam 76561198000000005", { userId: "u5", username: "超时戊" });
  await harness.command("/steam 76561198000000003", { userId: "u3", username: "在线丙" });
  await harness.command("/steam 76561198000000002", { userId: "u2", username: "开黑乙" });

  // 1. Happy path -> returns h.image pointing to saved PNG in rendersDir
  const imgRes = await harness.command("/steam 视奸");
  assert.equal(imgRes.messages.length, 1);
  assert.equal(imgRes.messages[0].elements[0].type, "image");
  const imgPath = imgRes.messages[0].elements[0].attrs.path;
  assert.ok(imgPath.startsWith(rendersDir));
  assert.equal(fs.existsSync(imgPath), true);

  // Verify sorted items passed to renderer
  assert.equal(renderCalls.length, 1);
  assert.deepEqual(
    renderCalls[0].items.map((x) => x.status),
    ["in-game", "online", "offline", "private", "error"]
  );
  assert.equal(renderCalls[0].items[0].gameName, "黑神话：悟空");
  assert.ok(renderCalls[0].items[0].avatarDataUri.startsWith("data:image/png;base64,"));
  assert.ok(renderCalls[0].items[0].gameImageDataUri.startsWith("data:image/png;base64,"));

  // 2. Single-user filter query
  const filterRes = await harness.command("/steam 状态 开黑乙");
  assert.equal(filterRes.messages[0].elements[0].type, "image");
  assert.equal(renderCalls.length, 2);
  assert.equal(renderCalls[1].items.length, 1);
  assert.equal(renderCalls[1].filterLabel, "开黑乙");

  // 3. Renderer failure -> gracefully degrades to sorted plain text!
  failRender = true;
  const fallbackRes = await harness.command("/steam 状态");
  const text = fallbackRes.messages[0].text;
  assert.match(text, /共 5 人｜游玩 1｜在线 1/);
  assert.match(text, /🎮 开黑乙（ProGamer） — 正在玩 黑神话：悟空/);
  assert.match(text, /🟢 在线丙（OnlineBuddy） — 在线/);
  assert.match(text, /⚪ 离线甲（OfflineGuy） — 离线/);
  assert.match(text, /🔒 隐私丁（SecretNick） — 资料未公开/);
  assert.match(text, /⚠️ 超时戊 — 获取失败/);
  const idxGame = text.indexOf("开黑乙");
  const idxOnline = text.indexOf("在线丙");
  const idxOffline = text.indexOf("离线甲");
  const idxPrivate = text.indexOf("隐私丁");
  const idxError = text.indexOf("超时戊");
  assert.ok(idxGame < idxOnline && idxOnline < idxOffline && idxOffline < idxPrivate && idxPrivate < idxError);
});

test("/steam 播报 and steam-poll send merged Steam toast image, preserve stop cover, and fall back to text on error", async (t) => {
  const { dataPath, statePath, cacheDir, rendersDir } = makeTmpPaths(t);
  let nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  let failNotifyRender = false;
  const notifyCalls = [];

  const liveProfiles = new Map([
    [
      "76561198000000011",
      {
        status: "in-game",
        steamName: "Alpha",
        gameName: "Dota 2",
        avatarUrl: "https://avatars.fastly.steamstatic.com/alpha.jpg",
        gameImageUrl: "https://shared.fastly.steamstatic.com/apps/570/capsule_231x87.jpg",
        privacyState: "public",
      },
    ],
    [
      "76561198000000012",
      {
        status: "online",
        steamName: "Beta",
        gameName: null,
        avatarUrl: "https://avatars.fastly.steamstatic.com/beta.jpg",
        privacyState: "public",
      },
    ],
    [
      "76561198000000013",
      {
        status: "in-game",
        steamName: "Gamma",
        gameName: "Hollow Knight",
        avatarUrl: "https://avatars.fastly.steamstatic.com/gamma.jpg",
        gameImageUrl: "https://shared.fastly.steamstatic.com/apps/367520/capsule_231x87.jpg",
        privacyState: "public",
      },
    ],
  ]);

  const harness = await createTestContext({ now: nowMs });
  t.after(() => harness.dispose());
  await harness.load(steamProvider({
    call: async method => {
      assert.equal(method, "Friends.List");
      return [...liveProfiles].map(([steamId64, profile]) => {
        const match = /apps\/(\d+)\//.exec(profile.gameImageUrl || "");
        return live(steamId64, {
          name: profile.steamName,
          presence: profile.status === "offline" ? "Offline" : "Online",
          game: profile.status === "in-game" ? {
            gameId: match?.[1] || "730", appId: Number(match?.[1] || 730), name: profile.gameName,
          } : null,
        });
      });
    },
  }));
  await harness.load(steamPlugin, {
    dataPath, statePath, cacheDir, rendersDir,
    now: () => nowMs,
    fetchStore: storeFixture,
    fetchImageBuffer: async () => TINY_PNG,
    gameStopConfirmMs: 0,
    gameStopConfirmSamples: 1,
    renderNotifyCard: async (payload) => {
      notifyCalls.push(payload);
      if (failNotifyRender) {
        throw new Error("notify render failed");
      }
      return { png: TINY_PNG, width: 1080, height: 480 };
    },
    fetchProfile: async (steamId64) => {
      const p = liveProfiles.get(steamId64);
      if (!p) throw new Error("network error");
      return { steamId64, ...p };
    },
  });

  await harness.command("/steam 76561198000000011", { userId: "u1", username: "群友A" });
  await harness.command("/steam 76561198000000012", { userId: "u2", username: "群友B" });
  await harness.command("/steam 76561198000000013", { userId: "u3", username: "群友C" });

  // Turn watch ON
  const onRes = await harness.command("/steam 播报 开");
  assert.match(onRes.messages[0].text, /开启/);
  assert.equal(harness.wakes.length, 1);
  assert.equal(harness.wakes[0].type, "schedule");
  assert.equal(harness.wakes[0].key, "steam-poll");

  // Poll 1 (baseline): silent, stores gameImageUrl in snapshot
  nowMs += 180_000;
  const poll1 = await harness.wake("steam-poll", {}, { scope: "conversation" });
  assert.equal(poll1.messages.length, 0);
  const state1 = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(
    state1.snapshots.u3.gameImageUrl,
    "https://cdn.fastly.steamstatic.com/steam/apps/367520/capsule_231x87.jpg"
  );

  // Poll 2 (25 min later): switch + start + stop merged into ONE image notification!
  nowMs += 25 * 60_000;
  liveProfiles.set("76561198000000011", {
    status: "in-game",
    steamName: "Alpha",
    gameName: "Counter-Strike 2",
    avatarUrl: "https://avatars.fastly.steamstatic.com/alpha.jpg",
    gameImageUrl: "https://shared.fastly.steamstatic.com/apps/730/capsule_231x87.jpg",
    privacyState: "public",
  });
  liveProfiles.set("76561198000000012", {
    status: "in-game",
    steamName: "Beta",
    gameName: "Elden Ring",
    avatarUrl: "https://avatars.fastly.steamstatic.com/beta.jpg",
    gameImageUrl: "https://shared.fastly.steamstatic.com/apps/1245620/capsule_231x87.jpg",
    privacyState: "public",
  });
  liveProfiles.set("76561198000000013", {
    status: "online",
    steamName: "Gamma",
    gameName: null,
    avatarUrl: "https://avatars.fastly.steamstatic.com/gamma.jpg",
    privacyState: "public",
  });

  const poll2 = await harness.wake("steam-poll", {}, { scope: "conversation" });
  assert.equal(poll2.messages.length, 1);
  assert.equal(poll2.messages[0].elements[0].type, "image");
  const notifyImgPath = poll2.messages[0].elements[0].attrs.path;
  assert.ok(notifyImgPath.startsWith(rendersDir));
  assert.equal(fs.existsSync(notifyImgPath), true);

  assert.equal(notifyCalls.length, 1);
  assert.equal(notifyCalls[0].events.length, 2);
  const byUser = Object.fromEntries(notifyCalls[0].events.map((e) => [e.userId, e]));
  assert.equal(byUser.u1.kind, "switch");
  assert.equal(byUser.u1.prevGame, "刀塔2");
  assert.equal(byUser.u1.gameName, "反恐精英2");
  assert.equal(byUser.u1.duration, "25 分钟");
  assert.equal(byUser.u2.kind, "start");
  assert.equal(byUser.u2.gameName, "艾尔登法环");

  // Poll 3: renderer fails -> gracefully falls back to plain-text broadcast!
  failNotifyRender = true;
  nowMs += 40 * 60_000;
  liveProfiles.set("76561198000000012", {
    status: "online",
    steamName: "Beta",
    gameName: null,
    avatarUrl: "https://avatars.fastly.steamstatic.com/beta.jpg",
    privacyState: "public",
  });
  const poll3 = await harness.wake("steam-poll", {}, { scope: "conversation" });
  assert.equal(poll3.messages.length, 1);
  assert.match(poll3.messages[0].text, /💤 群友C（Gamma） 已退出 空洞骑士（本次游玩 25 分钟，当前在线）/);

  // Turn watch OFF -> cancels wake explicitly
  const wakesBeforeOff = harness.wakes.length;
  const offRes = await harness.command("/steam watch off");
  assert.match(offRes.messages[0].text, /已关闭/);
  assert.equal(harness.wakes[wakesBeforeOff].type, "cancel");
  assert.equal(harness.wakes[wakesBeforeOff].key, "steam-poll");
});

test("env STEAM_FRIENDS_DATA_PATH isolates data, state, cache and renders paths", async (t) => {
  const { dir, dataPath, statePath } = makeTmpPaths(t);
  const prevEnv = process.env.STEAM_FRIENDS_DATA_PATH;
  process.env.STEAM_FRIENDS_DATA_PATH = dataPath;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.STEAM_FRIENDS_DATA_PATH;
    else process.env.STEAM_FRIENDS_DATA_PATH = prevEnv;
  });

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, {
    fetchImageBuffer: async () => TINY_PNG,
    renderStatusCard: async () => ({ png: TINY_PNG, width: 1160, height: 400 }),
    fetchProfile: async (steamId64) => ({
      steamId64,
      status: "online",
      steamName: "Alpha",
      avatarUrl: "https://avatars.fastly.steamstatic.com/env_test.jpg",
      privacyState: "public",
    }),
  });

  await harness.command("/steam 123456789", { userId: "u1", username: "群友A" });
  assert.equal(fs.existsSync(dataPath), true);

  const res = await harness.command("/steam 状态");
  const imgPath = res.messages[0].elements[0].attrs.path;
  assert.ok(imgPath.startsWith(path.join(dir, "renders")));
  assert.equal(fs.existsSync(path.join(dir, "cache")), true);

  await harness.command("/steam 播报 开");
  assert.equal(fs.existsSync(statePath), true);
});

test("wake renews steam-poll on fetch/send errors and enforces internal poll & render timeouts", async (t) => {
  const { dataPath, statePath, cacheDir, rendersDir } = makeTmpPaths(t);
  let nowMs = Date.parse("2026-12-11T10:00:00.000Z");
  let mode = "throw-fetch";
  let failSend = false;

  const wakes = [];
  const sent = [];
  const runtime = await createPluginContext({
    bridge: {
      async send({ elements }) {
        if (failSend) throw new Error("QQ send gateway error");
        const rec = {
          elements,
          text: elements
            .filter((item) => item.type === "text")
            .map((item) => item.attrs.content)
            .join(""),
        };
        sent.push(rec);
        return { status: "delivered", messageId: `m-${sent.length}` };
      },
      async recall() {
        return { status: "recalled" };
      },
      async serviceRequest() {
        throw new Error("unused");
      },
      async scheduleWake(params) {
        wakes.push({ type: "schedule", ...params });
        return { ok: true };
      },
      async cancelWake(params) {
        wakes.push({ type: "cancel", ...params });
        return { ok: true };
      },
    },
  });
  t.after(() => runtime.dispose());

  const steam = {
    async call(method) {
      assert.equal(method, "Friends.List");
      if (mode === "throw-fetch" || mode === "syncing") throw new Error("SteamKit2 unavailable");
      if (mode === "timeout") return new Promise(() => {});
      const gameName = mode === "hang-render" ? "Slay the Spire"
        : mode === "send-error" ? "Hades II" : "Balatro";
      const gameId = mode === "hang-render" ? "570" : mode === "send-error" ? "620" : "730";
      return [live("76561198000000021", {
        game: { gameId, appId: Number(gameId), name: gameName },
      })];
    },
  };
  await runtime.loadPlugin({ name: "steam_fixture", scope: "global", revision: "rev-timeout-steamkit" }, steamProvider(steam));
  await runtime.loadPlugin(
    { name: "steam_friends", scope: "conversation", revision: "rev-timeout-test" },
    steamPlugin,
    {
      dataPath,
      statePath,
      cacheDir,
      rendersDir,
      pollIntervalMs: 180_000,
      pollTimeoutMs: 60,
      notifyRenderTimeoutMs: 60,
        now: () => nowMs,
      fetchImageBuffer: async () => TINY_PNG,
      renderNotifyCard: async () => {
        if (mode === "hang-render") {
          // Hang forever (ignoring signal) to test notifyRenderTimeoutMs fallback
          return new Promise(() => {});
        }
        return { png: TINY_PNG, width: 1080, height: 480 };
      },
      fetchProfile: async (steamId64) => {
        if (mode === "throw-fetch") {
          throw new Error("unexpected socket crash");
        }
        if (mode === "partial-timeout") {
          if (steamId64 === "76561198000000022") {
            // Hang forever (ignoring signal) to test pollTimeoutMs bounding
            return new Promise(() => {});
          }
          return {
            steamId64,
            status: "in-game",
            steamName: "FastUser",
            gameName: "Balatro",
            privacyState: "public",
          };
        }
        if (mode === "hang-render" || mode === "send-error") {
          return {
            steamId64,
            status: "in-game",
            steamName: "FastUser",
            gameName: mode === "hang-render" ? "Slay the Spire" : "Hades II",
            privacyState: "public",
          };
        }
        return {
          steamId64,
          status: "online",
          steamName: "User",
          privacyState: "public",
        };
      },
    }
  );

  fs.writeFileSync(
    dataPath,
    JSON.stringify({
      version: 1,
      records: {
        u1: {
          userId: "u1",
          displayName: "群友快",
          friendCode: "111",
          steamId64: "76561198000000021",
          note: "",
          updatedAt: "2026-12-11T09:00:00.000Z",
        },
        u2: {
          userId: "u2",
          displayName: "群友慢",
          friendCode: "222",
          steamId64: "76561198000000022",
          note: "",
          updatedAt: "2026-12-11T09:00:00.000Z",
        },
      },
    })
  );
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      watchEnabled: true,
      updatedAt: "2026-12-11T09:57:00.000Z",
      snapshots: {
        u1: {
          steamId64: "76561198000000021",
          steamName: "FastUser",
          status: "online",
          gameName: null,
          gameStartedAt: null,
        },
        u2: {
          steamId64: "76561198000000022",
          steamName: "SlowUser",
          status: "in-game",
          gameName: "Dota 2",
          gameStartedAt: nowMs - 600_000,
        },
      },
    })
  );

  await runtime.dispatchEvent("startup", {
    runId: "restore", plugin: "steam_friends", event: { revision: "rev-timeout-test" },
    sessionData: { conversationId: "qq:test:group:g1", scene: "group" },
  });
  const runWake = () =>
    runtime.dispatchEvent("wake", {
      runId: `wake-${Date.now()}-${Math.random()}`,
      plugin: "steam_friends",
      event: { scope: "conversation", key: "steam-poll", scheduledAt: new Date(nowMs).toISOString(), payload: { poll: true } },
      sessionData: {
        conversationId: "qq:test:group:g1",
        scene: "group",
        sender: { userId: "system", displayName: "System" },
        content: "",
        rawContent: "",
      },
    });

  // 1. Fetch throws error -> wake still renews and preserves existing snapshots with zero false alerts
  wakes.length = 0;
  mode = "throw-fetch";
  await runWake();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].type, "schedule");
  assert.equal(sent.length, 0);
  const stateAfterThrow = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(stateAfterThrow.snapshots.u2.gameName, "Dota 2");

  // 2. SteamKit2 syncing/error keeps every snapshot unchanged and never calls Web API.
  wakes.length = 0;
  nowMs += 180_000;
  mode = "syncing";
  await runWake();
  assert.equal(wakes.length, 1);
  assert.equal(sent.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).snapshots.u1.gameName, null);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).snapshots.u2.gameName, "Dota 2");

  // 3. A SteamKit2 roster timeout also preserves snapshots and renews the wake.
  wakes.length = 0;
  nowMs += 180_000;
  mode = "timeout";
  const tSteamStart = Date.now();
  await runWake();
  assert.ok(Date.now() - tSteamStart < 1000);
  assert.equal(wakes.length, 1);
  assert.equal(sent.length, 0);
  const stateAfterTimeout = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(stateAfterTimeout.snapshots.u1.gameName, null);
  assert.equal(stateAfterTimeout.snapshots.u2.gameName, "Dota 2");

  // 4. A valid SteamKit2 observation can start a game. A renderer timeout
  // falls back to text while leaving the SteamKit2-only poll path intact.
  wakes.length = 0;
  nowMs += 180_000;
  mode = "playing";
  await runWake();
  assert.equal(sent.length, 1);
  assert.ok(["image", "text"].includes(sent[0].elements[0].type));
  wakes.length = 0;
  sent.length = 0;
  nowMs += 180_000;
  mode = "hang-render";
  const tRenderStart = Date.now();
  await runWake();
  const renderElapsed = Date.now() - tRenderStart;
  assert.ok(renderElapsed < 1000, `render fallback should finish promptly, took ${renderElapsed}ms`);
  assert.equal(wakes.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Slay the Spire/);

  // 5. An exception from session.send has unknown delivery and still renews.
  wakes.length = 0;
  nowMs += 180_000;
  mode = "send-error";
  failSend = true;
  await runWake();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].type, "schedule");
});

const INTERVAL = 180_000;
const KEY = "steam-poll";
const user1 = "76561198000000021";
const user2 = "76561198000000022";

async function pollingHarness(t, { steam, paths = makeTmpPaths(t), config = {}, time = { now: Date.parse("2026-12-11T13:00:00Z") }, count = 1, init = true, startupErrors = 0, revision = "test" } = {}) {
  const { dataPath, statePath } = paths;
  const h = {
    paths, time, wakes: [], sent: [], fetches: [], pollGames: new Map(), status: "in-game", game: "TestGame",
    state: () => JSON.parse(fs.readFileSync(statePath, "utf8")),
    last: () => h.state().poll.history.at(-1),
    tick: (ms = INTERVAL) => { time.now += ms; },
    scheduleErrors: startupErrors,
    delivery: "delivered",
  };
  if (init) {
    const records = {}, snapshots = {};
    const updatedAt = new Date(time.now - INTERVAL).toISOString();
    for (let i = 1; i <= count; i++) {
      const id = `u${i}`;
      const steamId64 = i === 1 ? user1 : user2;
      records[id] = { userId: id, displayName: `TestMember${i}`, steamId64, updatedAt, friendCode: String(100 + i) };
      snapshots[id] = { steamId64, onlineState: "online", gameName: null, updatedAt };
    }
    fs.writeFileSync(dataPath, JSON.stringify({ version: 1, records }));
    fs.writeFileSync(statePath, JSON.stringify({ version: 1, updatedAt, watchEnabled: true, snapshots }));
  }
  const runtime = await createPluginContext({ bridge: {
    async send({ elements, runId }) {
      if (!runId.startsWith("tick-")) return { status: "delivered" };
      h.sent.push(elements);
      if (h.onSend) return h.onSend();
      if (h.delivery === "throw") throw new Error("No reply after handoff");
      return { status: h.delivery };
    },
    async scheduleWake(params) {
      if (h.scheduleErrors > 0) {
        h.scheduleErrors--;
        throw new Error("Temporary bridge outage");
      }
      h.wakes.push({ type: "schedule", ...params });
      return { ok: true };
    },
    async cancelWake(params) {
      h.wakes.push({ type: "cancel", ...params });
      return { ok: true };
    },
  } });
  t.after(() => runtime.dispose());
  const pollSteam = steam || {
    async call(method) {
      assert.equal(method, "Friends.List");
      const records = Object.values(require("./accounts.cjs").accountIndex(loadRecords(dataPath)));
      const rows = [];
      for (const record of records) {
        let profile;
        if (config.fetchProfile) profile = await config.fetchProfile(record.steamId64);
        else {
          h.fetches.push(record.steamId64);
          profile = { status: h.status, gameName: h.game };
        }
        if (!profile || (profile.steamId64 && profile.steamId64 !== record.steamId64) ||
            profile.ok === false || profile.status === "error" ||
            !["in-game", "online", "offline"].includes(profile.status)) continue;
        const presence = profile.status === "offline" ? "Offline" : "Online";
        const explicitGameId = profile.gameId ?? profile.appId;
        const previousGame = h.pollGames.get(record.steamId64);
        let gameId = explicitGameId;
        if (gameId == null && previousGame &&
            (previousGame.explicit || previousGame.name === profile.gameName)) gameId = previousGame.id;
        if (gameId == null) {
          gameId = String(100000 + [...String(profile.gameName || "TestGame")]
            .reduce((sum, char) => (sum * 31 + char.codePointAt(0)) % 900000000, 7));
        }
        h.pollGames.set(record.steamId64, {
          id: String(gameId), name: profile.gameName, explicit: explicitGameId != null,
        });
        const gameData = profile.status === "in-game"
          ? { gameId: String(gameId), appId: Number(gameId), name: profile.gameName || h.game }
          : null;
        rows.push(live(record.steamId64, { presence, game: gameData }));
      }
      return rows;
    },
  };
  await runtime.loadPlugin({ name: "steam_fixture", scope: "global", revision }, steamProvider(pollSteam));
  h.fork = await runtime.loadPlugin({ name: "steam_friends", scope: "conversation", revision }, steamPlugin, {
    ...paths,
    fetchStore: storeFixture, fetchTitle: emptyTitleSearch,
    pollIntervalMs: INTERVAL, // existing three-minute transition fixtures
    now: () => time.now,
    renderStatusCard: async () => ({ png: TINY_PNG }),
    renderNotifyCard: async () => ({ png: TINY_PNG }),
    fetchImageBuffer: async () => TINY_PNG,
    steam: pollSteam,
    gameStopConfirmMs: 0,
    gameStopConfirmSamples: 1,
    fetchProfile: async (id) => {
      h.fetches.push(id);
      return { steamId64: id, status: h.status, gameName: h.game };
    },
    ...config,
  });
  let serial = 0;
  const data = (userId = "u1") => ({ conversationId: "qq:test:group:poll", scene: "group", sender: { userId, displayName: userId } });
  h.wake = (signal, payload = {}) => runtime.dispatchEvent("wake", {
    runId: `tick-${++serial}`, plugin: "steam_friends", signal,
    event: { scope: "conversation", key: KEY, payload, scheduledAt: new Date(time.now).toISOString() }, sessionData: data("system"),
  });
  h.cmd = (rawArgs, userId) => runtime.dispatchCommand({
    runId: `cmd-${++serial}`, plugin: "steam_friends", command: "steam", rawArgs, sessionData: data(userId),
  });
  h.message = () => runtime.dispatchMiddleware({ dispatchId: `msg-${++serial}`, sessionData: data() });
  assert.equal(h.wakes.length, 0, "no unscoped wake on ready");
  await runtime.dispatchEvent("startup", {
    runId: "startup", plugin: "steam_friends", event: { revision }, sessionData: data(),
  });
  return h;
}

test("two hosts, duplicate wakes and reload preserve the same deadline and fetch only once", async (t) => {
  const a = await pollingHarness(t);
  assert.equal(a.wakes.length, 1);
  const first = a.wakes[0].payload;
  const b = await pollingHarness(t, { paths: a.paths, time: a.time, init: false });
  assert.deepEqual(b.wakes, a.wakes);
  assert.equal(a.wakes[0].scope, "conversation");
  assert.equal(a.state().poll.restoreConfirmedAt, a.time.now);
  await Promise.all([a.wake(undefined, first), b.wake(undefined, first), a.wake(undefined, first)]);
  assert.equal(a.sent.length + b.sent.length, 1);
  assert.equal(a.fetches.length + b.fetches.length, 1);
  assert.equal(a.state().poll.history.length, 1);
  const expected = a.time.now + INTERVAL;
  assert.equal(a.state().poll.nextAt, expected);
  a.tick(30_000);
  await b.wake(undefined, first);
  assert.equal(a.fetches.length + b.fetches.length, 1);
  assert.equal(a.state().poll.history.length, 1);
  const count = a.wakes.length;
  await a.fork.dispose();
  assert.equal(a.wakes.length, count);
  const c = await pollingHarness(t, { paths: a.paths, time: a.time, init: false, revision: "next" });
  assert.equal(c.wakes.length, 1);
  assert.equal(Date.parse(c.wakes[0].at), expected);
  a.tick(INTERVAL - 30_000);
  await c.wake(undefined, c.wakes[0].payload);
  assert.equal(c.fetches.length, 1);
  assert.equal(c.sent.length, 0);
  assert.equal(c.last().at - c.state().poll.history[0].at, INTERVAL);
  assert.equal(c.state().poll.nextAt, expected + INTERVAL);
  const history = JSON.stringify(c.state().poll.history);
  for (const privateValue of [user1, "TestMember1", "TestGame", "u1"]) assert.ok(!history.includes(privateValue));
});

test("repeated enable during fetch does not drop changes, refresh timestamps, or reset timers", async (t) => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const h = await pollingHarness(t, { config: { fetchProfile: async () => {
    started.resolve();
    await release.promise;
    return { status: "in-game", gameName: "Game" };
  } } });
  const pending = h.wake();
  await started.promise;
  const before = h.state();
  const count = h.wakes.length;
  h.tick(25_000);
  await Promise.all([h.cmd("播报 开"), h.cmd("watch on")]);
  assert.deepEqual(h.state(), before);
  assert.equal(h.wakes.length, count + 2);
  assert.ok(h.wakes.slice(count).every(w => w.scope === "conversation" && Date.parse(w.at) === before.poll.nextAt));
  release.resolve();
  await pending;
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameName, "Game");
  assert.equal(h.last().delivery, "delivered");
  assert.equal(h.state().poll.nextAt, before.poll.nextAt);
});

test("manual status, list and watch queries do not consume a game transition or restart a cancelled wake", async (t) => {
  const h = await pollingHarness(t);
  const before = h.state();
  h.tick(4 * INTERVAL);
  await h.cmd("状态");
  await h.cmd("列表");
  await h.cmd("播报");
  assert.equal(h.wakes.length, 1);
  assert.deepEqual(h.state(), before);
  await h.cmd("播报 开");
  assert.equal(h.wakes.length, 2);
  await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.last().delivery, "delivered");
  assert.equal(h.last().events, 1);
});

test("host abort does not detach, schedule again, send or commit observations", async (t) => {
  const started = Promise.withResolvers();
  const h = await pollingHarness(t, { config: { fetchProfile: async () => {
    started.resolve();
    return new Promise(() => {});
  } } });
  const ac = new AbortController();
  h.scheduleErrors = 1;
  const pending = h.wake(ac.signal);
  await started.promise;
  assert.equal(h.wakes.length, 2);
  assert.match(h.wakes.at(-1).runId, /^tick-/);
  ac.abort(new Error("Host cancelled"));
  await assert.rejects(pending, /Host cancelled/);
  assert.equal(h.wakes.length, 2);
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().snapshots.u1.gameName, null);
  h.tick(2 * INTERVAL);
  await h.cmd("列表");
  assert.equal(h.wakes.length, 2);
});

test("off during rendering suppresses both formats, reload stays off, and re-enable silently baselines", async (t) => {
  const started = Promise.withResolvers();
  const h = await pollingHarness(t, { config: { renderNotifyCard: async () => {
    started.resolve();
    return new Promise(() => {});
  } } });
  const pending = h.wake();
  await started.promise;
  const old = h.wakes.at(-1).payload;
  await h.cmd("播报 关");
  await pending;
  assert.equal(h.wakes.at(-1).type, "cancel");
  assert.equal(h.state().watchEnabled, false);
  assert.equal(h.sent.length, 0);
  const b = await pollingHarness(t, { paths: h.paths, time: h.time, init: false });
  assert.equal(b.wakes.length, 0);
  await b.wake();
  assert.equal(b.wakes.length, 0);
  await b.cmd("播报 开");
  b.tick();
  await b.wake(undefined, old);
  assert.equal(b.fetches.length, 0);
  await b.wake(undefined, b.wakes.at(-1).payload);
  assert.equal(b.sent.length, 0);
  assert.equal(b.state().snapshots.u1.gameName, "TestGame");
});

test("unbind while rendering invalidates the card and keeps only the unaffected member", async (t) => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const h = await pollingHarness(t, { count: 2, config: { renderNotifyCard: async () => {
    started.resolve();
    await release.promise;
    return { png: TINY_PNG };
  } } });
  const pending = h.wake();
  await started.promise;
  await h.cmd("解绑");
  release.resolve();
  await pending;
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0][0].type, "text");
  assert.match(h.sent[0][0].attrs.content, /TestMember2/);
  assert.doesNotMatch(h.sent[0][0].attrs.content, /TestMember1/);
  assert.equal(h.state().snapshots.u1, undefined);
  assert.equal(h.state().snapshots.u2.gameName, "TestGame");
});

test("rebind mid-fetch cannot attach the old account's profile to the new account", async (t) => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const h = await pollingHarness(t, { config: { fetchProfile: async (id) => {
    started.resolve();
    await release.promise;
    return { steamId64: id, status: "in-game", gameName: id === user1 ? "Old" : "New" };
  } } });
  const pending = h.wake();
  await started.promise;
  await h.cmd(`绑定 ${user2}`);
  release.resolve();
  await pending;
  assert.equal(h.state().snapshots.u1, undefined);
  h.tick();
  await h.wake();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().snapshots.u1.gameName, "New");
});

for (const status of ["failed", "skipped", "unknown", "throw", "delivered"]) {
  test(`delivery ${status} never sends twice and only definite failures retry after revalidation`, async (t) => {
    const h = await pollingHarness(t);
    h.delivery = status;
    await h.wake();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0][0].type, "image");
    assert.equal(h.last().delivery, status === "throw" ? "unknown" : status);
    const retry = ["failed", "skipped"].includes(status);
    assert.equal(h.state().snapshots.u1.gameName, retry ? null : "TestGame");
    h.delivery = "delivered";
    h.tick();
    await h.wake();
    assert.equal(h.sent.length, retry ? 2 : 1);
    assert.equal(h.state().snapshots.u1.gameName, "TestGame");
    h.tick();
    await h.wake();
    assert.equal(h.sent.length, retry ? 2 : 1);
  });
}

test("failed start that is no longer current is never replayed", async (t) => {
  const h = await pollingHarness(t);
  h.delivery = "failed";
  await h.wake();
  h.status = "offline";
  h.tick();
  await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.onlineState, "offline");
});

test("interruption during send keeps the old snapshot, avoids replay of an uncertain receipt after reload", async (t) => {
  const h = await pollingHarness(t);
  const ac = new AbortController();
  h.onSend = () => {
    assert.equal(h.state().snapshots.u1.gameName, null);
    ac.abort(new Error("Cancelled during send"));
    throw new Error("bridge closed");
  };
  await assert.rejects(h.wake(ac.signal), /Cancelled during send/);
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameName, null);
  const b = await pollingHarness(t, { time: h.time, paths: h.paths, init: false });
  b.tick();
  await b.wake();
  assert.equal(b.sent.length, 0);
  assert.equal(b.state().snapshots.u1.gameName, "TestGame");
  assert.equal(b.state().poll.pending, undefined);
});

test("invalid, rate-limited and hidden profiles cannot cause a false stop or reappearance alert", async (t) => {
  let profile = { status: "in-game", gameName: "TestGame" };
  const h = await pollingHarness(t, { config: { fetchProfile: async () => profile } });
  await h.wake();
  const old = h.state().snapshots.u1;
  for (profile of [{ status: "error", error: "HTTP 429" }, { status: "unknown" },
    { status: "offline", ok: false }, { status: "offline", steamId64: user2 }]) {
    h.tick();
    await h.wake();
    assert.equal(h.last().failed, 1);
    assert.equal(h.last().rateLimited, 0);
    assert.equal(h.last().webapi, 0);
    assert.deepEqual(h.state().snapshots.u1, old);
  }
  profile = { status: "private" };
  h.tick();
  await h.wake();
  assert.equal(h.state().snapshots.u1.onlineState, "in-game");
  profile = { status: "in-game", gameName: "AnotherGame" };
  h.tick();
  await h.wake();
  assert.equal(h.sent.length, 2);
});

test("failure during upgrade dispatch is retried once and an explicit enable restores scheduling without clearing snapshots", async (t) => {
  const h = await pollingHarness(t, { startupErrors: 2 });
  assert.equal(h.wakes.length, 0);
  const before = h.state();
  assert.equal(before.poll.scheduleFailed, true);
  assert.equal(before.poll.lastScheduleError.errors.length, 2);
  await h.cmd("播报 开");
  assert.equal(h.wakes.length, 1);
  assert.match(h.wakes[0].runId, /^cmd-/);
  assert.equal(h.state().poll.scheduleFailed, undefined);
  assert.deepEqual(h.state().snapshots, before.snapshots);
  assert.equal(h.state().updatedAt, before.updatedAt);
  await h.wake(undefined, h.wakes[0].payload);
  assert.equal(h.sent.length, 1);
});

test("ordinary messages leave a lost timer alone, startup repairs it and disabled watches stay off", async t => {
  const h = await pollingHarness(t);
  h.tick(3 * INTERVAL);
  const before = h.state();
  assert.equal((await h.message()).outcomes.length, 0);
  assert.equal(h.wakes.length, 1);
  const same = await pollingHarness(t, { time: h.time, paths: h.paths, init: false });
  assert.equal(same.wakes.length, 1);
  assert.equal(same.wakes[0].payload.due, before.poll.nextAt);
  assert.deepEqual(same.state().snapshots, before.snapshots);
  await same.cmd("播报 关");
  const next = await pollingHarness(t, { time: h.time, paths: h.paths, init: false, revision: "next" });
  assert.equal(next.wakes.length, 0);
  assert.equal(next.state().watchEnabled, false);
});

test("restore leaves bridge latency margin for overdue polls and preserves subsequent three-minute deadlines", async (t) => {
  const h = await pollingHarness(t);
  assert.equal(Date.parse(h.wakes[0].at), h.time.now + 5_000);
  h.tick(5_000);
  await h.wake(undefined, h.wakes[0].payload);
  assert.equal(h.wakes.length, 2);
  assert.equal(Date.parse(h.wakes[1].at), h.time.now + INTERVAL);
  assert.equal(h.wakes[1].payload.due, h.time.now + INTERVAL);
  assert.equal(h.last().delivery, "delivered");
});

test("cards show filtered and empty states, keep each status distinct, and do not leak hidden game data", () => {
  assert.match(buildStatusCardHtml(), /暂无好友状态/);
  assert.match(buildStatusCardHtml({ filterLabel: "示范" }), /没有匹配的好友/);
  assert.match(buildNotifyCardHtml(), /暂无好友动态/);
  const hidden = {
    groupName: "<好友>", steamName: "<好友>", userId: "local-id-never-show",
    gameName: "previous-hidden-game", gameImageDataUri: `data:image/png;base64,${TINY_PNG.toString("base64")}`,
  };
  const html = buildStatusCardHtml({
    nowMs: Date.parse("2026-12-10T17:22:00Z"), filterLabel: "<filter>&",
    items: [
      ...["private", "error", "offline", "online"].map(status => ({ ...hidden, status })),
      { status: "in-game", groupName: "Play", steamName: "play", gameName: "Arcade & Co.", isNonSteam: true,
        avatarDataUri: DEFAULT_AVATAR_DATA_URI, gameImageDataUri: NON_STEAM_CAPSULE_DATA_URI },
      { status: "in-game", groupName: "Guest", gameImageDataUri: DEFAULT_GAME_CAPSULE_DATA_URI },
    ],
  });
  assert.match(html, /12\/11 01:22/);
  assert.match(html, /&lt;filter&gt;&amp;/);
  assert.match(html, /&lt;好友&gt;/);
  assert.match(html, /游戏中<b>2<\/b>/);
  assert.match(html, /共 6 人/);
  assert.match(html, /资料未公开/);
  assert.match(html, /查询失败/);
  assert.match(html, /非 Steam/);
  assert.match(html, /未知游戏/);
  assert.match(html, /Arcade &amp; Co\./);
  assert.doesNotMatch(html, /<img |previous-hidden-game|local-id-never-show|class="secondary clip"/);
  assert.deepEqual([...html.matchAll(/class="row ([\w-]+)"/g)].map(m => m[1]),
    ["in-game", "in-game", "online", "offline", "private", "error"]);
});

test("long names and games retain all rows and escape text, URLs and activity metadata", () => {
  const member = {
    groupName: "🌒中文".repeat(80), steamName: "nickname".repeat(80),
    gameName: "<game title>".repeat(100), avatarDataUri: "https://invalid.example/x.png",
    gameImageDataUri: 'data:image/png;base64,AAAA" onerror="boom',
  };
  const items = Array.from({ length: 50 }, (_, i) => ({
    ...member, status: ["online", "offline", "in-game", "private", "error"][i % 5],
  }));
  const html = buildStatusCardHtml({ items });
  assert.match(html, /class="friends compact"/);
  assert.equal(html.match(/class="row /g).length, 50);
  assert.equal(html.match(/<b>10<\/b>/g).length, 5);
  assert.doesNotMatch(html, /<game title>|<img |onerror|invalid\.example/);
  const events = [
    { ...member, kind: "start" },
    { ...member, kind: "switch", prevGame: "<Old & New>", duration: "1 小时 8 分钟" },
    { ...member, kind: "stop", prevGame: "Last Game", duration: "<10 分钟", onlineState: "offline" },
  ];
  const notify = buildNotifyCardHtml({ events });
  assert.match(notify, /正在玩[\s\S]+切换到[\s\S]+已退出/);
  assert.match(notify, /&lt;Old &amp; New&gt;/);
  assert.match(notify, /class="elapsed clip">.+class="clock".+1 小时 8 分钟/);
  assert.match(notify, /本次游玩 .+&lt;10 分钟/);
  assert.match(notify, /当前离线/);
  assert.match(notify, /Last Game/);
  assert.doesNotMatch(notify, /<game title>|<img |onerror|invalid\.example/);
  assert.equal(notify.match(/&lt;game title&gt;/g).length, 200, "the stopped row uses the previous game");
});

test("desktop activity toasts use avatars only and preserve online/offline state and timing in a stack", () => {
  const photo = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
  const game = { gameName: "雪原", gameImageDataUri: photo };
  const html = buildNotifyCardHtml({ events: [
    { ...game, kind: "start", groupName: "甜橙", steamName: "Mikan", avatarDataUri: photo },
    { ...game, kind: "switch", groupName: "Sol", steamName: "sol", prevGame: "海岸", duration: "5 分钟" },
    { ...game, kind: "stop", onlineState: "online", prevGame: "港口", duration: "1 小时" },
    { ...game, kind: "stop", onlineState: "offline", prevGame: "草原" },
  ] });
  assert.doesNotMatch(html, /<header|<time|class="cover"|好友动态/);
  assert.equal(html.split(photo).length - 1, 1);
  assert.equal(html.match(/class="bar"/g).length, 4);
  assert.equal(html.match(/class="alias"/g).length, 1);
  assert.match(html, /甜橙.+Mikan[\s\S]+正在玩.+雪原/);
  assert.match(html, /switch in-game[\s\S]+切换到.+雪原.+上一款.+海岸.+clock.+5 分钟/);
  assert.match(html, /stop online[\s\S]+已退出.+港口.+本次游玩.+1 小时.+当前在线/);
  assert.match(html, /stop offline[\s\S]+已退出.+草原.+当前离线/);
});

test("activity copy keeps start, switch and stop compact across names, durations and non-Steam games", () => {
  const events = [
    { kind: "start", groupName: "同名玩家", steamName: "同名玩家", gameName: "Steam 游戏" },
    { kind: "switch", groupName: "群友", steamName: "Steam昵称", gameName: NON_STEAM_GAME_LABEL,
      isNonSteam: true, prevGame: "旧游戏" },
    { kind: "stop", groupName: "结束者", steamName: "结束者", prevGame: "旧游戏" },
  ];
  const html = buildNotifyCardHtml({ events });
  assert.match(html, /start in-game[\s\S]+正在玩[\s\S]+Steam 游戏/);
  assert.match(html, /switch in-game[\s\S]+切换到[\s\S]+非 Steam 游戏[\s\S]+上一款[\s\S]+旧游戏/);
  assert.match(html, /stop offline[\s\S]+已退出[\s\S]+旧游戏/);
  assert.doesNotMatch(html, /切换为|刚退出/);
  assert.equal(html.match(/class="alias"/g)?.length || 0, 1, "only the different Steam name gets an alias");
  assert.equal(plugin.formatNotifyEvent(events[0]), "🎮 同名玩家 正在玩 Steam 游戏");
  assert.equal(plugin.formatNotifyEvent(events[1]), "🎮 群友（Steam昵称） 切换到 非 Steam 游戏（上一款：旧游戏）");
  assert.equal(plugin.formatNotifyEvent(events[2]), "💤 结束者 已退出 旧游戏");
});

test("toast action owns the game title; optional metadata cannot produce orphan separators", () => {
  const body = item => buildNotifyCardHtml({ events: [item] }).split("<body>")[1];
  const base = { kind: "stop", groupName: "Demo", prevGame: "旧游戏", gameName: "忽略", richText: "忽略" };
  for (const onlineState of ["online", "offline", "private", undefined]) {
    const state = onlineState === "online" ? "当前在线" : onlineState === "offline" ? "当前离线" : "";
    for (const duration of ["1 分钟", " ", null]) {
      const item = { ...base, onlineState, duration };
      const html = body(item);
      const meta = [duration?.trim() && "本次游玩 1 分钟", state].filter(Boolean);
      assert.match(html, /class="action"><span class="verb">已退出<\/span><div class="game"><bdi>旧游戏<\/bdi><\/div><\/div>/);
      assert.doesNotMatch(html, /·|忽略|undefined|null/);
      assert.equal(html.includes('class="meta"'), !!meta.length);
      assert.equal(html.includes('class="after"'), !!state);
      assert.equal(html.includes('class="elapsed clip"'), !!duration?.trim());
      assert.equal(plugin.formatNotifyEvent(item), `💤 Demo 已退出 旧游戏${meta.length ? `（${meta.join("，")}）` : ""}`);
      const rendered = html.match(/<div class="meta">(.*?)<\/div>/)?.[1] || "";
      assert.equal(rendered.replace(/<[^>]+>/g, ""), meta.join(""));
    }
  }
  const change = { ...base, kind: "switch", prevGame: "", duration: "5 分钟", gameName: "新游戏", richText: "" };
  assert.match(body(change), /切换到.+新游戏.+上一款玩了 .+5 分钟/);
  assert.doesNotMatch(body(change), /·|class="clock"|class="previous clip"/);
  assert.doesNotMatch(body({ ...change, duration: null }), /class="meta"|上一款/);
  assert.equal(plugin.formatNotifyEvent(change), "🎮 Demo 切换到 新游戏（上一款玩了 5 分钟）");
});

test("toasts normalize multiline fields and Rich Presence without repeating external-game labels", () => {
  const start = { kind: "start", groupName: "Demo", gameName: "  Alpha\n  <B>  ", duration: "旧时长", isNonSteam: true,
    richText: " ·  等待匹配 ·  2 人 ·  A·B · " };
  const html = buildNotifyCardHtml({ events: [start, { ...start, kind: "stop", prevIsNonSteam: true,
    duration: undefined, prevGame: " " }] }).split("<body>")[1];
  assert.equal(html.match(/非 Steam/g).length, 2);
  assert.equal(html.match(/class="external"/g).length, 1);
  assert.equal(html.match(/class="presence-detail"/g).length, 1);
  assert.match(html, /正在玩.+Alpha &lt;B&gt;.+等待匹配　2 人　A·B/);
  assert.doesNotMatch(html, /旧时长|class="meta"| ·|· /);
  assert.equal(plugin.formatNotifyEvent(start), "🎮 Demo 正在玩 Alpha <B>（非 Steam，等待匹配　2 人　A·B）");
});

test("long CJK toasts keep the 283 by 70 desktop ratio at 4x and replace corrupt avatars", async () => {
  const item = {
    kind: "start", groupName: "橘子🍊".repeat(40), steamName: "みかん".repeat(40),
    gameName: "바닷가의 작은 집".repeat(40), avatarDataUri: DEFAULT_AVATAR_DATA_URI,
  };
  const fallback = await renderNotifyCard({ events: [item] });
  assert.equal(fallback.width, 283 * 4);
  assert.equal(fallback.height, 70 * 4);
  assert.doesNotMatch(fallback.html, /<img /);
  const broken = await renderNotifyCard({ events: [{ ...item, avatarDataUri: "data:image/png;base64,AAAA" }] });
  assert.match(broken.html, /<img /);
  assert.ok(broken.png.equals(fallback.png), "decoding failure should show the same question mark as an absent avatar");
});

test("long switch titles and Rich Presence grow independently but remain bounded in a batch", async () => {
  const item = { groupName: "Demo", kind: "switch", gameName: "新游戏", prevGame: "旧游戏", duration: "1 小时 5 分钟" };
  const long = { ...item, gameName: "长标题".repeat(80), prevGame: "old".repeat(120), richText: "详情".repeat(100) };
  const toast = await renderNotifyCard({ events: [item, long] });
  assert.equal(toast.width, 283 * 4);
  assert.ok(toast.height > (70 + 100) * 4 && toast.height < (70 + 125) * 4);
  assert.equal(toast.html.match(/1 小时 5 分钟/g).length, 2);
});

test("offline SDK delivers real PNGs for a status command and a merged wake without consuming transitions", async (t) => {
  const paths = makeTmpPaths(t);
  let now = Date.parse("2026-12-10T10:30:00Z");
  const harness = await createTestContext({ now: now });
  t.after(() => harness.dispose());
  let changed = false;
  const storeImage = "https://shared.fastly.steamstatic.com/apps/42/capsule_231x87.jpg";
  await harness.load(steamProvider({
    call: async method => {
      assert.equal(method, "Friends.List");
      return ["76561198000000011", "76561198000000012"].map(steamId64 => {
        const playing = steamId64.endsWith("1") && changed;
        return live(steamId64, { game: playing ? { gameId: "42", appId: 42, name: "Steam Test Game" } : null });
      });
    },
  }));
  await harness.load(steamPlugin, {
    ...paths, now: () => now,
    gameStopConfirmSamples: 1,
    fetchStore: storeFixture, fetchTitle: emptyTitleSearch,
    fetchImageBuffer: async () => TINY_PNG,
    fetchProfile: async steamId64 => {
      const playing = steamId64.endsWith("1") === changed;
      return { steamId64, steamName: "Example", status: playing ? "in-game" : "online",
        gameName: playing ? "Steam Test Game" : null, gameImageUrl: playing ? storeImage : null };
    },
  });
  const checkCard = (reply, prefix, width) => {
    assert.equal(reply.messages.length, 1);
    const [image] = reply.messages[0].elements;
    assert.equal(image.type, "image");
    assert.equal(path.dirname(image.attrs.path), paths.rendersDir);
    assert.ok(path.basename(image.attrs.path).startsWith(prefix));
    const png = fs.readFileSync(image.attrs.path);
    assert.equal(detectImageMime(png), "image/png");
    assert.equal(png.readUInt32BE(16), width * 2);
    assert.ok(png.readUInt32BE(20) > 0);
  };
  await harness.command("/steam 76561198000000011", { userId: "demo-a", username: "甲" });
  await harness.command("/steam 76561198000000012", { userId: "demo-b", username: "乙" });
  await harness.command("/steam 播报 开");
  now += 180_000;
  assert.equal((await harness.wake("steam-poll", {}, { scope: "conversation" })).messages.length, 0);
  const baseline = fs.readFileSync(paths.statePath, "utf8");
  changed = true;
  checkCard(await harness.command("/steam 状态"), "status-", STATUS_CARD_WIDTH);
  assert.equal(fs.readFileSync(paths.statePath, "utf8"), baseline);
  now += 180_000;
  checkCard(await harness.wake("steam-poll", {}, { scope: "conversation" }), "notify-", NOTIFY_CARD_WIDTH);
  now += 180_000;
  assert.equal((await harness.wake("steam-poll", {}, { scope: "conversation" })).messages.length, 0);
});

test("both card styles use local fonts, load missing ranges on demand, and preserve literal symbols", async () => {
  const { fontCss } = require("./card_fonts.cjs");
  const normal = buildStatusCardHtml({ items:[{ groupName:"玩家 0123", steamName:"Player", status:"online" }] });
  assert.doesNotMatch(normal, /@font-face|DejaVu/i);
  assert.match(normal, /Noto Sans CJK SC/);
  const placeholder = Buffer.from(NON_STEAM_CAPSULE_DATA_URI.split(",")[1], "base64").toString();
  assert.match(placeholder, /Noto Sans CJK SC/);
  assert.doesNotMatch(placeholder, /DejaVu/i);
  for (const { name, ranges } of require("./fonts/index.json")) {
    const codepoint = ranges.split(/[,-]/).map(s => parseInt(s, 16)).find(cp => cp >= 160);
    const rules = fontCss(String.fromCodePoint(codepoint));
    assert.ok(rules.includes(`@font-face{font-family:'${name}';src:url(data:font/woff2;base64,d09G`), name);
  }
  const groupName = "Český ✧ ᕕ( ᐛ )ᕗ";
  const gameName = "𝔸 ♛ 🎮 𝟙𝟚𝟛";
  const rendered = await renderNotifyCard({ events:[{ groupName, gameName, kind:"start" }] });
  assert.ok(rendered.html.includes(groupName));
  assert.ok(rendered.html.includes(gameName));
  assert.ok(rendered.html.includes("NotoSansMath"));
  assert.ok(rendered.html.includes("NotoSansSymbols2"));
  assert.doesNotMatch(rendered.html, /DejaVu/i);
  assert.equal(rendered.width, NOTIFY_CARD_WIDTH * 2);
  assert.equal(detectImageMime(rendered.png), "image/png");
});

test("AppID extraction stays within current Steam game metadata, including older capsules", async () => {
  const img = "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4150720/abc/capsule_231x87.jpg?t=1796777147";
  assert.equal(appIdFromUrl(img), "4150720");
  assert.equal(appIdFromUrl("https://cdn.fastly.steamstatic.com/steamcommunity/public/images/apps/2835570/a.jpg"), "2835570");
  for (const raw of ["https://notsteamstatic.com/apps/730/a.jpg", "https://steamstatic.com.example/apps/730/x.jpg",
    "https://steamcommunity.com/profiles/123?next=/app/730", "data:text/plain,apps/123/", "https://store.steampowered.com/app/123abc/"]) {
    assert.equal(appIdFromUrl(raw), null);
  }
  for (const raw of [0, -1, "042", "-42", "730&foo=1", 4294967295, user1, {}, []]) assert.equal(normalizeAppId(raw), null);
  const parse = opts => parseProfileHtml(makeHtmlProfile({ status: "in-game", gameName: "Game", ...opts }));
  assert.equal(parse({ gameImageUrl: img }).appId, "4150720");
  assert.equal(parse({ gameName: '<a href="https://steamcommunity.com/app/2835570/">Game</a>' }).appId, "2835570");
  assert.equal(parse({ gameName: "Game", recentGameName: "Different", gameImageUrl: img }).appId, null);
  assert.equal(parse({ headerText: "In non-Steam game", gameImageUrl: img }).appId, null);
  assert.equal(parse({ summary: "https://store.steampowered.com/app/730/" }).appId, null);
  assert.equal(parseMiniprofileJson({ in_game: { name: "Game", appid: 570, logo: img } }).appId, "570");
  assert.equal(parseMiniprofileJson({ in_game: { name: "Game", is_non_steam: true, appid: 570 } }).appId, null);
  const xml = makeXml({ onlineState: "in-game", inGameName: "Game" }).replace("</inGameInfo>",
    "<gameLink>https://store.steampowered.com/app/2835570/</gameLink></inGameInfo>");
  assert.equal(parseProfileXml(xml).appId, "2835570");
  const fetcher = createProfileFetcher({ fetchHtml: async () => makeHtmlProfile({ status: "in-game", gameName: "Game" }),
    fetchMiniprofile: async () => ({ in_game: { name: "Different", logo: img, appid: 730 } }) });
  assert.equal((await fetcher.fetchProfile("76561198083722517")).appId, null);
});

function wikiRow(lang, value, alias = false, qid = "Q123") {
  const predicate = alias ? "http://www.w3.org/2004/02/skos/core#altLabel" : "http://www.w3.org/2000/01/rdf-schema#label";
  return { item: { value: `http://www.wikidata.org/entity/${qid}` }, p: { value: predicate }, name: { "xml:lang": lang, value } };
}
const wikiResponse = (...bindings) => Response.json({ results: { bindings } });
const emptyTitleSearch = async url => new URL(url).hostname === "api.bgm.tv" ? Response.json({ data: [] }) : wikiResponse();

test("formerly mapped apps have no built-in names or capsules and Steam Chinese titles short-circuit lookups", async () => {
  const ids = [4150720, 2835570, 367520, 413150, 105600, 570, 2379780, 620, 730, 1145360];
  const requests = [], fallbacks = [];
  const resolve = createTitleResolver({ fetchStore: async url => {
    const id = new URL(url).searchParams.get("appids");
    requests.push(Number(id));
    return storeReply(id, `动态标题 ${id}`);
  }, fetchTitle: async url => { fallbacks.push(url); return emptyTitleSearch(url); } });
  for (const id of ids) assert.equal(resolve.cachedName(String(id)), null);
  const result = await resolve(ids);
  assert.deepEqual(requests, ids);
  assert.deepEqual(fallbacks, []);
  for (const id of ids) {
    assert.equal(result.get(String(id)).name, `动态标题 ${id}`);
    assert.equal(result.get(String(id)).capsule, null);
  }
  const untranslated = createTitleResolver({ fetchStore: async url => storeReply(new URL(url).searchParams.get("appids"), "Unknown Game"), fetchTitle: emptyTitleSearch });
  await untranslated(ids);
  for (const id of ids) assert.equal(untranslated.cachedName(String(id)), "Unknown Game");
});

test("exact P1733 match ranks Simplified labels and aliases, shares active lookups and expires at seven days", async () => {
  const calls = [];
  let now = 0;
  const rows = [wikiRow("zh", "通用名稱"), wikiRow("zh-hans", "备选", true), wikiRow("zh-cn", "DELTARUNE"),
    wikiRow("zh-cn", "不安全\u202e名称", true), wikiRow("zh-cn", "三角符文", true)];
  const resolve = createTitleResolver({ now: () => now, fetchStore: async () => storeReply(1671210, "DELTARUNE"),
    fetchTitle: async (url, opts) => { calls.push([new URL(url), opts]); return wikiResponse(...rows); } });
  const [a,b] = await Promise.all([resolve([1671210, "1671210"]), resolve([1671210])]);
  assert.equal(a.get("1671210").name, "三角符文");
  assert.equal(b.get("1671210").storeName, "DELTARUNE");
  assert.equal(resolve.cachedId("三角符文"), "1671210");
  const [[url, opts]] = calls;
  assert.equal(url.origin + url.pathname, "https://query.wikidata.org/sparql");
  assert.match(url.searchParams.get("query"), /wdt:P1733 "1671210"/);
  assert.doesNotMatch(url.searchParams.get("query"), /DELTARUNE/);
  assert.equal(opts.method, "GET");
  assert.match(opts.headers["User-Agent"], /github.com\/LxBot-Official/);
  now = 7 * 86400_000 - 1;
  await resolve([1671210]);
  assert.equal(calls.length, 1);
  now++;
  assert.equal(resolve.cachedId("三角符文"), null);
  rows.push(wikiRow("zh-hans", "简体标签"));
  assert.equal((await resolve([1671210])).get("1671210").name, "简体标签");
  now *= 2;
  rows.push(wikiRow("zh-cn", "大陆标签"));
  assert.equal((await resolve([1671210])).get("1671210").name, "大陆标签");
});

test("generic Wikidata labels use zh-cn conversion and retain the label if conversion is unavailable", async () => {
  for (const convert of [true, false]) {
    const calls = [];
    let now = 0;
    const resolve = createTitleResolver({ now: () => now, fetchStore: async () => storeReply(367520, "Hollow Knight"),
      fetchTitle: async url => {
        calls.push(new URL(url));
        if (calls.at(-1).hostname === "query.wikidata.org") return wikiResponse(wikiRow("zh", "空洞騎士"));
        if (!convert && calls.length === 2) throw Error("unavailable");
        return Response.json({ parse: { text: '<div><p>空洞骑士\n</p></div>' } });
      } });
    assert.equal((await resolve([367520])).get("367520").name, convert ? "空洞骑士" : "空洞騎士");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].hostname, "zh.wikipedia.org");
    assert.equal(calls[1].searchParams.get("text"), "空洞騎士");
    assert.equal(calls[1].searchParams.get("variant"), "zh-cn");
    now = 15 * 60_000;
    assert.equal((await resolve([367520])).get("367520").name, "空洞骑士");
    assert.equal(calls.length, convert ? 2 : 4);
  }
});

test("Bangumi accepts only exact normalized English game titles, never a sequel, wrong type or demo mismatch", async () => {
  const original = "Lost-Island™: Dawn";
  const distractors = [
    { type: 4, name: "Lost Island", name_cn: "前作" }, { type: 4, name: "Lost Island Dawn 2", name_cn: "续作" },
    { type: 4, name: "Lost Island Dawn Demo", name_cn: "试玩版" }, { type: 2, name: original, name_cn: "动画版" },
    { type: 4, name: original, name_cn: "Only English" }, { type: 4, name: original, name_cn: "伪造\n<链接>" },
  ];
  let now = 0;
  const calls = [];
  const resolve = createTitleResolver({ now: () => now, fetchStore: async () => storeReply(44, original),
    fetchTitle: async (url, opts) => {
      calls.push([url, opts]);
      return url.includes("wikidata.org") ? wikiResponse() : Response.json({ data: distractors });
    } });
  const names = await resolve([44]);
  assert.equal(displayName(names, "44", original), original);
  assert.equal(resolve.cachedName("44"), original);
  const [url, opts] = calls[1];
  assert.equal(url, "https://api.bgm.tv/v0/search/subjects");
  assert.equal(opts.method, "POST");
  assert.match(opts.headers["User-Agent"], /github.com\/LxBot-Official/);
  assert.deepEqual(JSON.parse(opts.body), { keyword: original, filter: { type: [4] } });
  distractors.push({ type: 4, name: "  LOST island — dawn  ", name_cn: "迷岛黎明" });
  now += 86400_000 - 1;
  await resolve([44]);
  assert.equal(calls.length, 2);
  now++;
  assert.equal((await resolve([44])).get("44").name, "迷岛黎明");
  assert.equal(calls.length, 4);
});

test("only a validated Steam English title can go to Bangumi, even when Wikidata fails or is ambiguous", async () => {
  const searches = [];
  const resolve = createTitleResolver({ fetchStore: async url => {
    const id = new URL(url).searchParams.get("appids");
    return id === "11" ? storeReply(id, "Wrong ID", 99) : storeReply(id, id === "12" ? "漢字とかな" : "Island Demo");
  }, fetchTitle: async (url, opts) => {
    if (url.includes("wikidata.org")) {
      if (new URL(url).searchParams.get("query").includes('"13"')) throw Error("offline");
      return wikiResponse(wikiRow("zh-cn", "有歧义"), wikiRow("zh-cn", "另一款", false, "Q42"));
    }
    searches.push(JSON.parse(opts.body).keyword);
    return Response.json({ data: [{ type: 4, name: "Island", name_cn: "正式版" }, { type: 4, name: "Island DEMO", name_cn: "小岛" }] });
  } });
  const titles = await resolve([11,12,13]);
  assert.deepEqual(searches, ["Island Demo"]);
  assert.equal(displayName(titles, "11", "Private client text"), "Private client text");
  assert.equal(resolve.cachedName("12"), "漢字とかな");
  assert.equal(resolve.cachedName("13"), "小岛 Demo");
});

test("Steam outage still permits AppID-based lookups and duplicate Chinese names never guess a price ID", async () => {
  const calls = [];
  const resolve = createTitleResolver({ fetchStore: async () => { throw Error("Store offline"); },
    fetchTitle: async url => {
      calls.push(new URL(url).hostname);
      return wikiResponse(wikiRow("zh-hans", "同名作品"));
    } });
  await resolve([123]);
  assert.equal(resolve.cachedName(123), "同名作品");
  assert.equal(resolve.cachedId("同名作品"), "123");
  await resolve([456]);
  assert.equal(resolve.cachedId("同名作品"), null);
  assert.deepEqual(calls, ["query.wikidata.org", "query.wikidata.org"]);
});

test("stalled fallback bodies and network failures keep Steam metadata and do not retry each poll", async () => {
  for (const mode of ["http", "body", "fetch"]) {
    const requests = [];
    const resolve = createTitleResolver({ titleTimeoutMs: 40, fetchStore: async () => storeReply(77, "Sample Game"),
      fetchTitle: async (url, { signal }) => {
        requests.push(signal);
        if (mode === "fetch") return new Promise(() => {});
        if (url.includes("wikidata.org")) return new Response("error", { status: 503 });
        return mode === "body" ? { ok: true, json: () => new Promise(() => {}) } : new Response("bad json");
      } });
    const start = Date.now();
    const info = await resolve([77]);
    assert.ok(Date.now() - start < 800);
    assert.equal(displayName(info, "77", "AppID 77"), "Sample Game");
    assert.equal(displayName(info, 77, null), "Sample Game");
    assert.equal(resolve.cachedName("77"), "Sample Game");
    await resolve([77]);
    assert.equal(requests.length, mode === "fetch" ? 1 : 2);
    if (mode !== "http") assert.ok(requests.at(-1).aborted);
  }
});

test("wake resolves a Wikidata alias for the card and text without changing the stored transition", async t => {
  const seen = [];
  const h = await pollingHarness(t, { config: {
    fetchProfile: async () => ({ status: "in-game", appId: 1671210, gameName: "DELTARUNE" }),
    fetchStore: async () => storeReply(1671210, "DELTARUNE"),
    fetchTitle: async () => wikiResponse(wikiRow("zh-cn", "三角符文", true)),
    renderNotifyCard: async ({ events }) => { seen.push(events[0]); throw Error("renderer unavailable"); },
  } });
  await h.wake();
  assert.equal(seen[0].gameName, "三角符文");
  assert.match(h.sent[0][0].attrs.content, /正在玩 三角符文/);
  assert.equal(h.state().snapshots.u1.gameName, "DELTARUNE");
  assert.equal(h.state().poll.nextAt, h.time.now + INTERVAL);
});

test("store titles cover a switch and never infer an AppID from legacy or non-Steam text", async () => {
  const titles = await createTitleResolver({ fetchStore: storeFixture })([4150720, 2835570, null]);
  const now = Date.now();
  const rec = { userId: "a", displayName: "Demo", steamId64: user1 };
  const previous = { steamId64: user1, onlineState: "in-game", gameName: "Buckshot Roulette", gameStartedAt: now - 360000,
    gameImageUrl: "https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/2835570/capsule_231x87.jpg" };
  const raw = { status: "in-game", gameName: "Drunken Goddess Reflux", appId: 4150720 };
  const step = (profile, prev) => steamPlugin.computePollTransitions([rec], new Map([["a", profile]]), { a: prev }, now, titles);
  const changed = step(raw, previous);
  assert.equal(changed.events[0].gameName, raw.gameName);
  assert.equal(changed.events[0].prevAppId, "2835570");
  assert.equal(changed.nextSnapshots.a.gameName, raw.gameName);
  assert.equal(changed.nextSnapshots.a.appId, "4150720");
  assert.equal(changed.messages[0], "🎮 Demo 切换到 酒鬼女神的酒诡（上一款：恶魔轮盘，玩了 6 分钟）");
  const event = displayEvent(changed.events[0], titles);
  const html = buildNotifyCardHtml({ events: [event] });
  assert.match(html, /酒鬼女神的酒诡/);
  assert.match(html, /上一款 <bdi>恶魔轮盘<\/bdi>/);
  assert.match(html, /class="clock".+6 分钟/);
  assert.doesNotMatch(html, /Buckshot Roulette|Drunken Goddess Reflux/);
  assert.match(step({ status: "offline" }, changed.nextSnapshots.a).messages[0], /已退出 酒鬼女神的酒诡/);
  assert.match(step({ status: "online" }, { ...previous, gameImageUrl: null }).messages[0], /已退出 Buckshot Roulette/);
  assert.equal(displayName(titles, "999", "Buckshot Roulette", false), "Buckshot Roulette");
  assert.equal(displayName(titles, "2835570", "Anything", false), "恶魔轮盘");
  assert.equal(displayName(titles, null, "Buckshot Roulette Demo", false), "Buckshot Roulette Demo");
  assert.match(step({ ...raw, isNonSteam: true }, previous).messages[0], /切换到 Drunken Goddess Reflux（非 Steam，上一款：恶魔轮盘，玩了 6 分钟）/);
  assert.match(step(raw, { ...previous, isNonSteam: true }).messages[0], /切换到 酒鬼女神的酒诡（上一款：Buckshot Roulette，玩了 6 分钟）/);
  assert.match(step({ status: "online" }, { ...previous, isNonSteam: true }).messages[0], /已退出 Buckshot Roulette/);
});

test("localized lookup checks IDs, prioritizes Steam, caches hits and misses and limits combined concurrency", async () => {
  let now = 10, active = 0, peak = 0;
  const calls = [];
  const resolve = createTitleResolver({ now: () => now, fetchTitle: emptyTitleSearch, fetchStore: async url => {
    calls.push(url);
    peak = Math.max(peak, ++active);
    await new Promise(done => setTimeout(done, 5));
    active--;
    const id = new URL(url).searchParams.get("appids");
    const replies = {
      730: storeReply(730, "商店中文优先"), 367520: storeReply(367520, "空洞骑士"),
      1: storeReply(1, "No translation"), 2: storeReply(2, "错误游戏", 3), 3: "not json",
      4: storeReply(4, "转义\n<bad>"), 5: storeReply(5, "漢字とかな"),
      6: storeReply(6, "原样保留：A & B"), 7: JSON.stringify({ 7: { success: false } }),
    };
    return replies[id];
  } });
  const [a, b] = await Promise.all([resolve([730, "730", 367520, 1, 2, 3, 4]), resolve([1, 5, 6, 7, "evil", user1, 730])]);
  assert.equal(peak, 3);
  assert.equal(calls.length, 9);
  for (const url of calls) assert.match(url, /^https:\/\/store\.steampowered\.com\/api\/appdetails\?appids=\d+&l=schinese&cc=cn&filters=basic$/);
  const names = map => Object.fromEntries([...map].map(([id, game]) => [id, game.name]));
  assert.deepEqual(names(a), { 730: "商店中文优先", 367520: "空洞骑士", 1: undefined });
  assert.equal(resolve.cachedName("1"), "No translation");
  assert.deepEqual(names(b), { 730: "商店中文优先", 6: "原样保留：A & B", 1: undefined, 5: undefined });
  assert.equal(resolve.cachedName("5"), "漢字とかな");
  assert.equal(displayName(a, "1", "Original A"), "Original A");
  assert.equal(displayName(b, "1", "Original B"), "Original B");
  await resolve([1, 2, 3, 4, 5, 6, 7, 730, 367520]);
  assert.equal(calls.length, 9);
  now += 15 * 60_000 + 1;
  await resolve([1, 2, 730]);
  assert.equal(calls.length, 10);
  now += 86_400_000;
  await resolve([1, 730]);
  assert.equal(calls.length, 11);
});

test("one shared title timeout, rate-limit cooldown, cancellation and original-name fallback", async () => {
  const calls = [];
  const resolve = createTitleResolver({ titleTimeoutMs: 40, fetchStore: async (url, { signal }) => {
    calls.push(signal);
    return new Promise(() => {});
  } });
  const start = Date.now();
  const titles = await resolve([730, ...Array.from({ length: 80 }, (_, i) => i + 1)]);
  assert.ok(Date.now() - start < 800);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(signal => signal.aborted));
  assert.equal(displayName(titles, "730", "Counter-Strike 2"), "Counter-Strike 2");
  await resolve([730]);
  assert.equal(calls.length, 3);
  const cancel = new AbortController();
  const batch = resolve([444], cancel.signal);
  cancel.abort();
  assert.equal((await batch).size, 0);
  assert.ok(calls.at(-1).aborted);
  let attempts = 0, now = 0;
  const limited = createTitleResolver({ now: () => now, fetchTitle: emptyTitleSearch, fetchStore: async () => { attempts++; throw new HttpStatusError(429); } });
  await limited([367520]);
  await limited([1, 2, 3]);
  assert.equal(attempts, 1);
  now += 60_001;
  await limited([4]);
  assert.equal(attempts, 2);
});

test("SDK status hides private/failed titles, preserves non-Steam names and uses the same Chinese text on image failure", async (t) => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  const calls = [], rendered = [];
  const profiles = [
    { appId: 4150720, gameName: "Drunken Goddess Reflux" }, { appId: 2835570, gameName: "Buckshot Roulette" },
    { appId: 123, gameName: "private game", privacyState: "private" }, { appId: 124, gameName: "bad game", ok: false },
    { appId: 125, gameName: "Buckshot Roulette", isNonSteam: true }, { gameName: "unknown original" },
    { appId: 2358720, gameName: "Black Myth: Wukong" },
  ];
  await harness.load(steamPlugin, { ...paths,
    fetchImageBuffer: async () => TINY_PNG,
    fetchProfile: async id => ({ status: "in-game", ...profiles[Number(id.at(-1))] }),
    fetchStore: async url => { calls.push(url); return storeFixture(url); },
    renderStatusCard: async ({ items }) => { rendered.push(items); return rendered.length === 1 ? { png: TINY_PNG } : null; },
  });
  for (let i = 0; i < profiles.length; i++) await harness.command(`/steam 7656119800000001${i}`, { userId: `u${i}`, username: `成员${i}` });
  const image = await harness.command("/steam 状态");
  assert.equal(image.messages[0].elements[0].type, "image");
  const text = (await harness.command("/steam 状态")).messages[0].text;
  assert.deepEqual(calls.map(url => new URL(url).searchParams.get("appids")).sort(), ["2358720", "2835570", "4150720"]);
  assert.deepEqual(rendered[0], rendered[1]);
  const html = buildStatusCardHtml({ items: rendered[0] });
  for (const title of ["酒鬼女神的酒诡", "恶魔轮盘", "黑神话：悟空", "Buckshot Roulette", "unknown original"]) {
    assert.ok(html.includes(title) && text.includes(title));
  }
  assert.doesNotMatch(html + text, /private game|bad game|Drunken Goddess Reflux|Black Myth: Wukong/);
  assert.equal(fs.existsSync(paths.statePath), false);
});

test("wake text localizes start/switch/stop without changing raw snapshots, schedule or transition identity", async t => {
  let profile = { status: "in-game", appId: 2358720, gameName: "Black Myth: Wukong" };
  const seen = [], requests = [];
  const h = await pollingHarness(t, { config: {
    gameStopConfirmMs: 0,
    gameStopConfirmSamples: 1,
    fetchProfile: async () => profile,
    fetchStore: async url => { requests.push(url); return storeFixture(url); },
    renderNotifyCard: async ({ events }) => { seen.push(events[0]); throw new Error("offline renderer"); },
  } });
  await h.wake();
  const startAt = h.time.now;
  assert.match(h.sent[0][0].attrs.content, /正在玩 黑神话：悟空/);
  assert.equal(h.state().snapshots.u1.gameName, profile.gameName);
  assert.equal(h.state().snapshots.u1.appId, "2358720");
  profile = { status: "in-game", gameName: "Black Myth: Wukong" };
  h.tick(); await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameStartedAt, startAt);
  assert.equal(h.state().snapshots.u1.appId, "2358720");
  profile = { status: "in-game", appId: 1245620, gameName: "Elden Ring" };
  h.tick(); await h.wake();
  assert.match(h.sent[1][0].attrs.content, /切换到 艾尔登法环（上一款：黑神话：悟空，玩了 6 分钟）/);
  assert.equal(seen[1].prevGame, "黑神话：悟空");
  assert.equal(seen[1].gameName, "艾尔登法环");
  assert.equal(h.state().snapshots.u1.gameName, "Elden Ring");
  profile = { status: "offline" };
  h.tick(); await h.wake();
  h.tick(); await h.wake();
  assert.equal(seen[2].prevGame, "艾尔登法环");
  assert.match(h.sent[2][0].attrs.content, /已退出 艾尔登法环（本次游玩 3 分钟，当前离线）/);
  assert.equal(requests.length, 2);
  assert.equal(h.state().snapshots.u1.appId, null);
  assert.equal(h.state().poll.nextAt, h.time.now + INTERVAL);
  assert.doesNotMatch(JSON.stringify(h.state().poll.history), /黑神话|艾尔登|2358720|1245620/);
});

test("slow title service cannot postpone the next wake or taint the next transition", async t => {
  let profile = { status: "in-game", appId: 730, gameName: "Counter-Strike 2" };
  const h = await pollingHarness(t, { config: {
    fetchProfile: async () => profile, titleTimeoutMs: 40,
    fetchStore: url => url.includes("appids=730&") ? new Promise(() => {}) : storeFixture(url),
    renderNotifyCard: async () => { throw new Error("renderer failed"); },
  } });
  const start = Date.now();
  await h.wake();
  assert.ok(Date.now() - start < 800);
  assert.match(h.sent[0][0].attrs.content, /Counter-Strike 2/);
  assert.equal(h.state().poll.nextAt, h.time.now + INTERVAL);
  h.tick(); await h.wake();
  assert.equal(h.sent.length, 1);
  profile = { status: "in-game", gameName: "Buckshot Roulette", appId: 2835570 };
  h.tick(); await h.wake();
  assert.match(h.sent[1][0].attrs.content, /切换到 恶魔轮盘（上一款：Counter-Strike 2，玩了 6 分钟）/);
});

test("store art uses the matching Simplified Chinese capsule, then smaller capsule or header, never a foreign URL", async () => {
  const asset = (id, filename) => `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${id}/${filename}.jpg?t=17`;
  const entries = {
    11: { capsule_image: asset(11, 'capsule_231x87_schinese'), header_image: asset(11, 'header_schinese') },
    12: { capsule_image: asset(12, 'capsule_231x87'), capsule_imagev5: asset(12, 'capsule_184x69_schinese') },
    13: { capsule_image: asset(13, 'capsule_231x87_tchinese'), header_image: asset(13, 'header_schinese') },
    14: { capsule_image: asset(14, 'capsule_231x87') + '&x=header_schinese.jpg' },
    15: { capsule_image: asset(15, 'capsule_231x87_schinese').replace('steamstatic.com', 'steamstatic.com.example') },
    16: { capsule_image: asset(54, 'capsule_231x87_schinese') },
    17: { capsule_image: asset(17, 'capsule_231x87_schinese').replace('https:', 'http:') },
    18: { capsule_image: asset(18, 'capsule_231x87_schinese'), name: 'English only' },
    19: { capsule_image: 'not a URL', header_image: null },
  };
  const resolver = createTitleResolver({ fetchTitle: emptyTitleSearch, fetchStore: async url => {
    const id = new URL(url).searchParams.get('appids');
    return JSON.stringify({ [id]: { success: true, data: { steam_appid: Number(id), name: '游戏', ...entries[id] } } });
  } });
  const info = await resolver(Object.keys(entries));
  const art = id => displayCapsule(info, String(id), 'original', false);
  assert.equal(art(11), entries[11].capsule_image);
  assert.equal(art(12), entries[12].capsule_imagev5);
  assert.equal(art(13), entries[13].header_image);
  for (const id of [14,15,16,17,19]) assert.equal(art(id), null);
  assert.equal(art(18), entries[18].capsule_image);
  assert.equal(displayName(info, '18', 'Original title'), 'Original title');
  assert.equal(displayCapsule(info, '11', 'original', true), null);
  assert.equal(displayCapsule(info, null, 'Buckshot Roulette', true), null);
  assert.equal(displayCapsule(info, null, 'Buckshot Roulette', false), null);
});

test("old English disk cache cannot shadow localized switch, status and stop capsules; snapshots keep raw URLs", async t => {
  const paths = makeTmpPaths(t);
  let now = Date.parse('2026-12-13T11:46:00Z');
  const harness = await createTestContext({ now: now });
  t.after(() => harness.dispose());
  const old = id => `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${id}/capsule_231x87.jpg`;
  const oldCache = createImageCache({ cacheDir: paths.cacheDir, now: () => now, fetchBuffer: async () => TINY_PNG });
  for (const id of [4150720, 2835570]) await oldCache.getGameCapsuleDataUri(old(id));
  const calls = [], cards = [], status = [];
  const pngFor = id => Buffer.concat([TINY_PNG, Buffer.from(`-localized-${id}`)]);
  const uri = id => `data:image/png;base64,${pngFor(id).toString('base64')}`;
  let app = 2835570;
  await harness.load(steamProvider({
    call: async method => {
      assert.equal(method, "Friends.List");
      return ["76561198000000011", "76561198000000012"].map(steamId64 => {
        const id = steamId64.endsWith("1") ? app : 2835570;
        return live(steamId64, { game: id ? { gameId: String(id), appId: id, name: id === 4150720 ? "Drunken Goddess Reflux" : "Buckshot Roulette" } : null });
      });
    },
  }));
  await harness.load(steamPlugin, { ...paths, now: () => now,
    gameStopConfirmMs: 0,
    gameStopConfirmSamples: 1,
    fetchProfile: async id => {
      const current = id.endsWith('1') ? app : 2835570;
      return { status: current ? 'in-game' : 'online', gameName: current === 4150720 ? 'Drunken Goddess Reflux' : 'Buckshot Roulette',
        gameImageUrl: current ? old(current) : null };
    },
    fetchStore: storeFixture,
    fetchImageBuffer: async url => { calls.push(url); return pngFor(appIdFromUrl(url)); },
    renderStatusCard: async args => { status.push(args.items); return { png: TINY_PNG }; },
    renderNotifyCard: async args => { cards.push(args.events); return { png: TINY_PNG }; },
  });
  for (let i = 1; i <= 2; i++) await harness.command(`/steam 7656119800000001${i}`, { userId: `u${i}`, username: `Demo${i}` });
  await harness.command('/steam 播报 开');
  now += INTERVAL;
  await harness.wake(KEY, {}, { scope: "conversation" });
  assert.deepEqual(calls, []);
  const baseline = JSON.parse(fs.readFileSync(paths.statePath));
  delete baseline.snapshots.u1.appId; // old snapshot
  fs.writeFileSync(paths.statePath, JSON.stringify(baseline));
  app = 4150720;
  now += 2 * INTERVAL;
  await harness.wake(KEY, {}, { scope: "conversation" });
  const switched = cards[0][0];
  assert.equal(switched.gameName, '酒鬼女神的酒诡');
  assert.equal(switched.prevGame, '恶魔轮盘');
  assert.equal(switched.gameImageDataUri, uri(4150720));
  assert.equal(switched.duration, '6 分钟');
  assert.equal(JSON.parse(fs.readFileSync(paths.statePath)).snapshots.u1.gameImageUrl,
    "https://cdn.fastly.steamstatic.com/steam/apps/4150720/capsule_231x87.jpg");
  await harness.command('/steam 状态');
  assert.deepEqual(status[0].map(x => x.gameImageDataUri), [uri(4150720), uri(2835570)]);
  app = null;
  now += INTERVAL;
  await harness.wake(KEY, {}, { scope: "conversation" });
  now += INTERVAL;
  await harness.wake(KEY, {}, { scope: "conversation" });
  assert.equal(cards[1][0].kind, 'stop');
  assert.equal(cards[1][0].gameImageDataUri, uri(4150720));
  assert.equal(cards[1][0].prevGame, '酒鬼女神的酒诡');
  assert.equal(calls.length, 3);
  assert.match(calls.find(url => url.includes('4150720')), /apps\/4150720\/[a-f0-9]{40}\/capsule_231x87_schinese\.jpg\?t=/);
  assert.match(calls.find(url => url.includes('2835570')), /apps\/2835570\/capsule_231x87_schinese\.jpg\?t=/);
});

test("localized artwork shares a deadline and falls back to the original on timeouts and invalid images", async t => {
  const calls = [], events = [];
  let current = 4150720;
  const old = id => `https://cdn.fastly.steamstatic.com/steam/apps/${id}/capsule_231x87.jpg`;
  const h = await pollingHarness(t, { steam: { call: async method => {
    assert.equal(method, "Friends.List");
    return [live(user1, { game: liveGame(String(current), current === 4150720 ? "Drunken Goddess Reflux" : "Buckshot Roulette") })];
  } }, config: {
    coverTimeoutMs: 40,
    fetchProfile: async () => ({ status: 'in-game', gameName: current === 4150720 ? 'Drunken Goddess Reflux' : 'Buckshot Roulette',
      gameImageUrl: old(current) }),
    fetchImageBuffer: async (url, { signal }) => {
      calls.push(url);
      if (!url.includes('_schinese')) return TINY_PNG;
      if (url.includes('/2835570/')) return Buffer.from('unavailable');
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')), { once:true }));
    },
    renderNotifyCard: async ({ events: batch }) => { events.push(batch[0]); return { png: TINY_PNG }; },
  } });
  const start = Date.now();
  await h.wake();
  assert.ok(Date.now() - start < 800);
  current = 2835570;
  h.tick(); await h.wake();
  assert.equal(events[0].kind, 'start');
  assert.equal(events[0].gameName, '酒鬼女神的酒诡');
  assert.equal(events[1].gameName, '恶魔轮盘');
  assert.equal(events[1].prevGame, '酒鬼女神的酒诡');
  for (const event of events) assert.equal(event.gameImageDataUri, `data:image/png;base64,${TINY_PNG.toString('base64')}`);
  assert.deepEqual(calls.filter(url => url.includes("/apps/") && !url.includes("_schinese")), [old(4150720), old(2835570)]);
  assert.equal(h.state().poll.nextAt, h.time.now + INTERVAL);
  let requests = 0;
  const cache = { getGameCapsuleDataUri: () => { requests++; return new Promise(() => {}); } };
  const result = await localizedCovers(Array.from({length: 64}, (_, i) => `asset-${i}`), cache, null, 20);
  assert.equal(requests, 3);
  assert.equal(result.size, 0);
});

const { createSummaryReader } = require("./player_summaries.cjs");
const player = (steamid, extras = {}) => ({
  steamid, personaname: "Player", personastate: 1, communityvisibilitystate: 3, ...extras,
});
const summariesResponse = players => Response.json({ response: { players } });
const batchIds = url => url.searchParams.get("steamids").split(",");
const game = { gameextrainfo: "Test Game", gameid: "4150720" };

test("Web API uses a fixed keyless gateway path, unique requested string IDs and chunks of 100", async () => {
  const ids = Array.from({ length: 203 }, (_, i) => String(STEAM_ID64_BASE + BigInt(i + 1)));
  const requests = [];
  const summaries = createSummaryReader({ fetchSummaries: async (url, opts) => {
    const batch = batchIds(url);
    requests.push({ url, opts, batch });
    return summariesResponse([player(user2), ...batch.reverse().map(id => player(id, { personaname: `P${id}` }))]);
  } });
  const results = await summaries([...ids, ids[5], "1234", user1 + "&foo=1", Number(user1)]);
  assert.deepEqual(requests.map(r => r.batch.length), [100, 100, 3]);
  for (const { url, opts } of requests) {
    assert.equal(url.origin, new URL(process.env.LXBOT_SECRET_GATEWAY ?? "http://127.0.0.1:1081").origin);
    assert.equal(url.pathname, "/g/steam-webapi/GetPlayerSummaries/v2/");
    assert.deepEqual([...url.searchParams.keys()], ["steamids"]);
    assert.equal(opts.method, "GET"); assert.equal(opts.redirect, "error"); assert.equal(opts.headers, undefined);
  }
  for (const id of ids) assert.equal(results.get(id).steamName, `P${id}`);
  assert.ok(!results.has(user2));
  assert.equal(results.get("1234").ok, false);
  assert.equal(results.get(Number(user1)).ok, false);
  assert.equal((await summaries([])).size, 0);
  assert.equal(requests.length, 3);
});

test("Web API interprets private, offline, non-Steam and malformed data conservatively", async () => {
  const read = async (...players) => (await createSummaryReader({ fetchSummaries: async () => summariesResponse(players) })([user1])).get(user1);
  for (const state of [1, 2, 3, 4, 5, 6]) assert.equal((await read(player(user1, { personastate: state }))).status, "online");
  assert.equal((await read(player(user1, { personastate: 0 }))).status, "offline");
  for (const communityvisibilitystate of [1, 2]) {
    const hidden = await read(player(user1, { communityvisibilitystate, ...game, personastate: 0 }));
    assert.equal(hidden.status, "private"); assert.equal(hidden.gameName, null); assert.equal(hidden.appId, null);
    assert.ok(!JSON.stringify(hidden).includes(game.gameextrainfo));
  }
  const playing = await read(player(user1, { ...game, personastate: 0, avatarfull: "https://x.invalid/avatars.steamstatic.com/a",
    avatar: "https://avatars.steamstatic.com/a.jpg", realname: "Secret name", gameserverip: "Hidden server" }));
  assert.equal(playing.appId, game.gameid); assert.equal(playing.status, "in-game");
  assert.equal(playing.avatarUrl, "https://avatars.steamstatic.com/a.jpg");
  assert.match(playing.gameImageUrl, /\/apps\/4150720\//);
  assert.doesNotMatch(JSON.stringify(playing), /Secret name|Hidden server/);
  for (const gameid of ["4294967295", String(0x8abcdeff02000000n), "0"]) {
    const shortcut = await read(player(user1, { gameid, gameextrainfo: "Custom" }));
    assert.equal(shortcut.isNonSteam, true); assert.equal(shortcut.appId, null); assert.equal(shortcut.gameImageUrl, null);
  }
  for (const malformed of [{ personastate: null }, { personastate: 99 }, { communityvisibilitystate: 0 },
    { gameid: "730" }, { gameextrainfo: "  " }, { gameid: "4&x", gameextrainfo: "Test" }, { personaname: {} }]) {
    assert.equal((await read(player(user1, malformed))).status, "error");
  }
  for (const bad of [[], [player(user2)], [player(user1), player(user1)], [null], [{ steamid: user1 }]]) {
    assert.equal((await read(...bad)).ok, false);
  }
});

test("Web API keeps completed batches on hangs, throttles 429, ignores server details and invalid JSON", async () => {
  let now = 0, calls = 0;
  const summaries = createSummaryReader({ now: () => now, fetchSummaries: async () => {
    calls++;
    if (calls === 1) return new Response("do not copy upstream detail", { status: 429, headers: { "retry-after": "120" } });
    return summariesResponse([player(user1)]);
  } });
  for (now of [0, 30_000, 60_000, 90_000]) assert.equal((await summaries([user1])).get(user1).error, "HTTP 429");
  assert.equal(calls, 1);
  now = 120_000; assert.equal((await summaries([user1])).get(user1).status, "online");
  for (const response of [new Response("upstream"), Response.json({}), new Response("private details", { status: 403 })]) {
    const results = await createSummaryReader({ fetchSummaries: async () => response })([user1]);
    assert.equal(results.get(user1).ok, false);
    assert.doesNotMatch(JSON.stringify([...results]), /private details|upstream/);
  }
  const ids = Array.from({ length: 101 }, (_, i) => String(STEAM_ID64_BASE + BigInt(i + 1)));
  const fetchSummaries = async url => batchIds(url).length === 1 ? new Promise(() => {}) : summariesResponse([player(ids[0])]);
  const timer = setTimeout(() => {}, 1000);
  try {
    const partial = await createSummaryReader({ fetchSummaries, summaryTimeoutMs: 40 })(ids);
    assert.equal(partial.get(ids[0]).status, "online");
    assert.equal(partial.get(ids[1]).error, "missing player");
    assert.equal(partial.get(ids.at(-1)).error, "timeout");
  } finally { clearTimeout(timer); }
});

test("Web API SDK bind, aliases, invite and vanity, keyword, mentions, reply, list and status share validated IDs", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext();
  t.after(() => harness.dispose());
  let mode = "ok";
  const calls = [], fallback = [], rendered = [];
  const one = { userId: "u1", username: "甲" }, two = { userId: "u2", username: "乙" };
  const config = { ...paths, fetchStore: storeFixture,
    fetchSummaries: async url => {
      const ids = batchIds(url);
      calls.push(ids);
      if (mode === "fail") return new Response("never expose body", { status: 502 });
      if (mode === "missing") return summariesResponse([player(String(STEAM_ID64_BASE + 5n))]);
      return summariesResponse(ids.filter(id => mode !== "partial" || id !== user1).map(id => id === user1
        ? player(id, { ...game, personaname: "Alpha\n](x)" })
        : player(id, { ...game, personaname: "Beta", communityvisibilitystate: 1 })).reverse());
    },
    resolveVanity: async name => name === "demo" ? user2 : null,
    fetchProfile: async id => { fallback.push(id); return { steamId64: id, status: "offline" }; },
    renderStatusCard: async ({ items }) => { rendered.push(items); return { png: TINY_PNG }; },
    fetchImageBuffer: async () => TINY_PNG,
  };
  await harness.load(plugin, config);
  const text = async (cmd, session) => (await harness.command(cmd, session)).messages.map(m => m.text).join("\n");
  assert.match(await text("/steam 帮助"), /每 30 秒/);
  assert.match(await text("/steam 播报"), /轮询间隔 30 秒/);
  assert.match(await text("/steam 0", one), /未能识别/);
  assert.match(await text("/steam 查 甲"), /未找到/);
  assert.equal(calls.length, 0);
  const invite = inviteUrlFor(String(BigInt(user1) - STEAM_ID64_BASE));
  assert.match(await text(`/好友码 ${invite} 约战`, one), /Alpha.*游戏中/);
  assert.deepEqual(calls.at(-1), [user1]);
  assert.match(await text("/steam 绑定 steamcommunity.com/id/demo 约战", two), /资料未公开/);
  assert.deepEqual(calls.at(-1), [user2]);
  const before = fs.readFileSync(paths.dataPath, "utf8");
  const list = await text("/steamid 列表");
  assert.match(list, /\[甲\]\(https:\/\/s\.team\/p\/.+\)（约战） 🎮 Test Game/);
  assert.match(list, /\[乙\].+ 🔒/);
  assert.doesNotMatch(list, /7656|Alpha|Beta/);
  assert.deepEqual(new Set(calls.at(-1)), new Set([user1, user2]));
  const detail = await text("/steam 查 约战");
  assert.match(detail, /Alpha.*Test Game/); assert.match(detail, /SteamID64：7656/);
  assert.doesNotMatch(detail, /Beta|\n\]\(x\)/);
  assert.match(await text("/steam", { mentions: [{ userId: "u2" }] }), /资料未公开/);
  assert.deepEqual(calls.at(-1), [user2]);
  assert.match(await text("/steam 查", { replyTo: { senderUserId: "u1" } }), /Alpha/);
  assert.deepEqual(calls.at(-1), [user1]);
  await harness.command("/steam 状态");
  assert.deepEqual(rendered.at(-1).map(item => [item.userId, item.status, item.gameName]),
    [["u1", "in-game", "酒鬼女神的酒诡"], ["u2", "private", null]]);
  assert.equal(fallback.length, 0);
  mode = "partial";
  await harness.command("/steam 状态");
  assert.deepEqual(fallback, [user1]);
  assert.deepEqual(rendered.at(-1).map(item => item.status), ["offline", "private"]);
  for (mode of ["missing", "fail"]) {
    assert.match(await text(`/steam ${user2}`, one), /未更改绑定/);
    assert.match(await text("/steam 查 甲"), /状态未知/);
    assert.match(await text("/steam 列表"), /s\.team.*❔/);
  }
  assert.equal(fs.readFileSync(paths.dataPath, "utf8"), before);
  assert.equal(fs.existsSync(paths.statePath), false);
});

const TICK = 30_000;
const tickConfig = fetchSummaries => ({ pollIntervalMs: undefined, fetchSummaries, fetchStore: storeFixture });

test("SteamKit2 migrates an enabled timer in place, keeps one roster read per poll, and confirms one STOP", async t => {
  const old = await pollingHarness(t, { count: 2, revision: "old" });
  await old.wake();
  const legacy = old.state();
  delete legacy.poll.intervalMs;
  legacy.snapshots.u1.appId = game.gameid;
  legacy.snapshots.u1.gameId = game.gameid;
  legacy.snapshots.u1.gameName = "Counter-Strike 2";
  legacy.snapshots.u2.gameId = "570";
  legacy.snapshots.u2.appId = "570";
  legacy.snapshots.u2.gameName = "Dota 2";
  fs.writeFileSync(old.paths.statePath, JSON.stringify(legacy));
  await old.fork.dispose();
  let playing = true;
  let rosterCalls = 0;
  const webRequests = [];
  const steam = { call: async method => {
    assert.equal(method, "Friends.List");
    rosterCalls++;
    return [
      live(user1, { game: playing ? liveGame(game.gameid, "中文名") : null }),
      live(user2, { game: liveGame("570", "Dota 2") }),
    ];
  } };
  const config = {
    pollIntervalMs: TICK,
    gameStopConfirmMs: TICK,
    gameStopConfirmSamples: 2,
    renderNotifyCard: async ({ events }) => ({ png: TINY_PNG }),
    fetchSummaries: async url => { webRequests.push(batchIds(url)); return summariesResponse([]); },
  };
  const opts = { paths: old.paths, time: old.time, init: false, revision: "steamkit", steam, config };
  const h = await pollingHarness(t, opts);
  assert.equal(plugin.DEFAULT_POLL_INTERVAL_MS, TICK);
  assert.equal(h.wakes.length, 1);
  assert.equal(h.state().poll.nextAt, h.time.now + TICK);
  assert.equal(h.state().poll.intervalMs, TICK);
  assert.equal(h.state().poll.epoch, legacy.poll.epoch);
  assert.deepEqual(h.state().snapshots, legacy.snapshots);
  assert.equal(h.state().poll.restoreConfirmedAt, h.time.now);
  h.tick(TICK);
  const first = h.wakes[0].payload;
  await Promise.all([h.wake(undefined, first), h.wake(undefined, first)]);
  assert.equal(h.last().webapi, 0);
  assert.equal(h.last().steamkit2, 2);
  assert.equal(h.sent.length, 0);
  for (const id of ["u1", "u2"]) assert.equal(h.state().snapshots[id].gameStartedAt, legacy.snapshots[id].gameStartedAt);
  playing = false;
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().snapshots.u1.unconfirmedStopAt, h.time.now);
  const due = h.state().poll.nextAt;
  await h.cmd("播报 开");
  assert.equal(h.state().poll.nextAt, due);
  const other = await pollingHarness(t, opts);
  assert.equal(Date.parse(other.wakes[0].at), due);
  other.tick(TICK);
  const payload = h.wakes.at(-1).payload;
  await Promise.all([h.wake(undefined, payload), other.wake(undefined, payload)]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameStartedAt, null);
  assert.equal(webRequests.length, 0);
  assert.ok(rosterCalls >= 3);
});

test("SteamKit2 incomplete rosters and outages keep timers and preserve the last snapshot", async t => {
  let available = true;
  let rosterGame = liveGame("730", "Counter-Strike 2");
  const webRequests = [];
  const steam = { call: async method => {
    assert.equal(method, "Friends.List");
    if (!available) throw new Error("SteamKit2 syncing");
    return available && rosterGame ? [live(user1, { game: rosterGame })] : [];
  } };
  const h = await pollingHarness(t, {
    steam,
    config: {
      ...tickConfig(async url => { webRequests.push(batchIds(url)); return summariesResponse([]); }),
      gameStopConfirmMs: TICK,
      gameStopConfirmSamples: 2,
    },
  });
  await h.wake();
  const first = h.state().snapshots.u1;
  assert.equal(h.sent.length, 1);
  h.sent.length = 0;
  for (const mode of ["empty", "syncing", "empty"]) {
    available = mode !== "syncing";
    if (mode === "empty") rosterGame = null;
    h.tick(TICK); await h.wake();
    assert.equal(h.last().webapi, 0);
    assert.deepEqual(h.state().snapshots.u1, first);
    assert.equal(h.state().poll.nextAt, h.time.now + TICK);
    rosterGame = liveGame("730", "Counter-Strike 2");
  }
  available = true;
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 0);
  assert.equal(h.state().snapshots.u1.gameStartedAt, first.gameStartedAt);
  rosterGame = liveGame("2835570", "Buckshot Roulette");
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.appId, "2835570");
  assert.equal(webRequests.length, 0);
});

test("SteamKit2 deduplicates bindings, keeps partial rosters, and resumes after recovery", async t => {
  let roster = [live(user1, { game: liveGame(game.gameid, "Test Game") }), live(user2, { game: liveGame("570", "Dota 2") })];
  let calls = 0;
  const webRequests = [];
  const steam = { call: async method => { assert.equal(method, "Friends.List"); calls++; return roster; } };
  const h = await pollingHarness(t, { count: 3, steam, config: {
    ...tickConfig(async url => { webRequests.push(batchIds(url)); return summariesResponse([]); }),
    gameStopConfirmMs: TICK,
    gameStopConfirmSamples: 2,
  } });
  await h.wake();
  assert.equal(h.last().webapi, 0);
  assert.equal(h.last().steamkit2, 3);
  assert.equal(h.last().events, 3);
  const playing = h.state().snapshots.u2;
  roster = [live(user2, { game: liveGame("570", "Dota 2") })];
  h.tick(TICK); await h.wake();
  assert.equal(h.last().webapi, 0);
  assert.equal(h.state().snapshots.u2.gameStartedAt, playing.gameStartedAt);
  assert.equal(h.state().snapshots.u2.gameName, playing.gameName);
  roster = [live(user1, { game: liveGame(game.gameid, "Test Game") }), live(user2, { game: liveGame("570", "Dota 2") })];
  h.tick(TICK); await h.wake();
  assert.equal(h.state().poll.nextAt, h.time.now + TICK);
  await h.cmd("解绑", "u2");
  h.tick(TICK); await h.wake();
  assert.equal(h.state().snapshots.u2, undefined);
  assert.equal(webRequests.length, 0);
  assert.ok(calls >= 4);
});

test("SteamKit2 duplicate suppression survives a cancelled receipt, an empty roster, and a renamed game", async t => {
  let roster = [live(user1, { game: liveGame(game.gameid, "Test Game") })];
  const webRequests = [];
  const steam = { call: async method => { assert.equal(method, "Friends.List"); return roster; } };
  const h = await pollingHarness(t, { steam, config: {
    ...tickConfig(async url => { webRequests.push(batchIds(url)); return summariesResponse([]); }),
    gameStopConfirmMs: TICK,
    gameStopConfirmSamples: 2,
  } });
  const ac = new AbortController();
  h.onSend = () => { ac.abort(new Error("cancelled")); throw new Error("no receipt"); };
  await assert.rejects(h.wake(ac.signal), /cancelled/);
  const resume = await pollingHarness(t, { steam, config: {
    ...tickConfig(async url => { webRequests.push(batchIds(url)); return summariesResponse([]); }),
    gameStopConfirmMs: TICK,
    gameStopConfirmSamples: 2,
  }, time: h.time, paths: h.paths, init: false });
  roster = [];
  resume.tick(TICK); await resume.wake();
  assert.ok(resume.state().poll.pending?.length === 1);
  roster = [live(user1, { game: liveGame(game.gameid, "Test Game") })];
  resume.tick(TICK); await resume.wake();
  assert.equal(resume.sent.length, 0);
  assert.equal(resume.state().poll.pending, undefined);
  assert.equal(resume.state().snapshots.u1.appId, game.gameid);
  assert.equal(webRequests.length, 0);
});

test("Web API a stalled send cannot consume the next scheduled wake or repeat delivery", async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const h = await pollingHarness(t, { config: tickConfig(async () => summariesResponse([player(user1,game)])) });
  h.onSend = () => { started.resolve(); return release.promise; };
  const running = h.wake(); await started.promise;
  const next = h.wakes.at(-1).payload;
  h.tick(TICK);await h.wake(undefined,next);
  release.resolve({ status:"delivered" });await running;
  assert.equal(h.sent.length,1);
  assert.equal(h.state().poll.nextAt,h.time.now+TICK);
  assert.equal(h.state().poll.history.at(-2).result,"interrupted");
  assert.equal(h.last().result,"ok");
  assert.equal(h.last().scheduled,true);
});

test("poll debounce ignores SteamKit2 outages, restores the same game without duplicate alerts, and confirms a real exit", async t => {
  let phase = "playing";
  const webRequests = [];
  const steam = { call: async method => {
    assert.equal(method, "Friends.List");
    if (phase === "error") throw new Error("SteamKit2 unavailable");
    return phase === "playing" ? [live(user1, { game: liveGame("4150720", "Test Game") })] : [live(user1)];
  } };
  const h = await pollingHarness(t, { steam, config: {
    pollIntervalMs: TICK,
    gameStopConfirmMs: 2 * TICK,
    gameStopConfirmSamples: 2,
    renderNotifyCard: async () => { throw new Error("renderer unavailable"); },
    fetchSummaries: async url => { webRequests.push(batchIds(url)); return summariesResponse([]); },
  } });
  await h.wake();
  const started = h.state().snapshots.u1.gameStartedAt;
  assert.equal(h.sent.length, 1);
  phase = "error";
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameStartedAt, started);
  phase = "missing";
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 1);
  phase = "playing";
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameStartedAt, started);
  assert.equal(h.state().snapshots.u1.unconfirmedStopAt, undefined);
  phase = "missing";
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 1);
  h.tick(2 * TICK); await h.wake();
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1][0].attrs.content, /已退出 酒鬼女神的酒诡/);
  assert.equal(h.state().snapshots.u1.gameStartedAt, null);
  assert.equal(webRequests.length, 0);
});

test("poll debounce keeps a SteamKit2 game through roster outages and handles a later game switch", async t => {
  const webRequests = [];
  let steamAvailable = true;
  let current = liveGame("33554432", "非 Steam osu!");
  const steam = { call: async method => {
    assert.equal(method, "Friends.List");
    if (!steamAvailable) throw new Error("temporary SteamKit2 outage");
    return [live(user1, { game: current })];
  } };
  const h = await pollingHarness(t, {
    steam,
    config: {
      pollIntervalMs: TICK,
      gameStopConfirmMs: 2 * TICK,
      gameStopConfirmSamples: 2,
      renderNotifyCard: async () => { throw new Error("renderer unavailable"); },
      fetchSummaries: async url => {
        webRequests.push(batchIds(url));
        return summariesResponse([player(user1, {
          gameid: current?.gameId || "33554432", gameextrainfo: current?.name || "非 Steam osu!",      })]);
      },
    },
  });
  await h.wake();
  const started = h.state().snapshots.u1.gameStartedAt;
  assert.equal(h.sent.length, 1);
  steamAvailable = false;
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameStartedAt, started);
  assert.equal(h.state().snapshots.u1.gameName, "非 Steam osu!");
  current = liveGame("730", "Counter-Strike 2");
  steamAvailable = true;
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1][0].attrs.content, /切换到 反恐精英2/);
  assert.match(h.sent[1][0].attrs.content, /非 Steam osu!/);
  assert.notEqual(h.state().snapshots.u1.gameStartedAt, started);
  assert.equal(webRequests.length, 0);
});


const { createPresenceReader } = require("./presence.cjs");
const steamProvider = steam => ({ name: "steam_fixture", apply(ctx) { ctx.set("steam", steam); } });
const live = (steamId, extra = {}) => ({
  steamId, name: "Live", avatarHash: "BC".repeat(20), presence: "Online", game: null, ...extra,
});
const liveGame = (gameId = "730", name = "First") => ({ gameId, appId: Number(gameId), name });

test("SteamKit2 joins only requested string IDs, batches missing users, preserves explicit no-game and invisible", async () => {
  const ids = sampleList(12).map(x => x.steamId64);
  let calls = 0;
  const batches = [];
  const read = createPresenceReader({ steam: { call: async method => {
    assert.equal(method, "Friends.List");
    calls++;
    const states = ["Offline", "Online", "Busy", "Away", "Snooze", "LookingToTrade", "LookingToPlay", "Invisible"];
    return [null, live(user2, { name: "SECRET", game: liveGame("570", "UNBOUND") }),
      ...states.map((presence, i) => live(ids[i], { presence, game: [0,7].includes(i) ? liveGame("999", "HIDDEN") : null })),
      live(ids[8], { presence: null, name: null }), live(ids[9], { game: undefined }),
      live(Number(ids[10]), { name: "NUMBER" }), live(ids[11], { game: liveGame(), name: "A\nB", avatarHash: "not-a-hash" })];
  } } }, createSummaryReader({ fetchSummaries: async url => {
    batches.push(batchIds(url));
    return summariesResponse([player(user2), ...ids.map(id => player(id, game))]);
  } }));
  assert.equal((await read([])).size, 0);
  const result = await read([...ids, ids[1]]);
  assert.equal(calls,1);
  assert.deepEqual(batches, [ids.slice(8, 11)]);
  assert.equal(result.size, ids.length);
  assert.ok(!result.has(user2));
  for (let i=0; i<8; i++) {
    const p = result.get(ids[i]);
    assert.equal(p.source, "steamkit2");
    assert.equal(p.status, i % 7 ? "online" : "offline");
    assert.equal(p.personaState, i % 7);
    assert.equal(p.gameName, null);
    assert.equal(p.avatarUrl, `https://avatars.steamstatic.com/${"bc".repeat(20)}_full.jpg`);
  }
  for (const id of ids.slice(8,11)) assert.equal(result.get(id).source, "webapi");
  assert.equal(result.get(ids[11]).steamName,"A B");
  assert.equal(result.get(ids[11]).avatarUrl, null);
  assert.doesNotMatch(JSON.stringify([...result]), /SECRET|UNBOUND|HIDDEN|NUMBER|richPresence/);
});

test("SteamKit2 names require the same complete CGameID, including 64-bit shortcuts, with no title or app leakage", async () => {
  const ids = sampleList(8).map(x => x.steamId64), requests = [];
  const shortcut = String(0xaabbccdd02000001n);
  const games = [liveGame("730",null), liveGame("42", " "), liveGame("570",null),
    { gameId: shortcut, appId: 1, name: null }, { gameId: null, appId: "123", name: "Title" },
    liveGame("2835570",null), liveGame("620", "Exact"), liveGame("11", null)];
  const read = createPresenceReader({ steam: { call: () => games.map((game,i) => live(ids[i], {game})) } },
    createSummaryReader({fetchSummaries: async url => {
      requests.push(batchIds(url));
      return summariesResponse([player(ids[0], { gameid: "730", gameextrainfo: "Web Name" }),
        player(ids[1], {gameid:"43",gameextrainfo:"Wrong ID"}),
        player(ids[2], {gameextrainfo:"No ID"}),
        player(ids[3], {gameid: shortcut,gameextrainfo:"Shortcut"}),
        player(ids[5], {communityvisibilitystate:1,gameid:"2835570",gameextrainfo:"Hidden"}),
        player(ids[7], {gameid:"11",gameextrainfo:"\n"})]);
    } }), { fetchTitle: emptyTitleSearch, fetchStore: async url => url.includes("appids=2835570&") ? storeFixture(url) : "{}" });
  const values = await read(ids);
  assert.deepEqual(requests, [[ids[0], ids[1], ids[2], ids[3], ids[7]]]);
  assert.deepEqual(ids.map(id=>values.get(id).gameName), ["Web Name", "一款 Steam 游戏", "一款 Steam 游戏", "Shortcut", "Title", "恶魔轮盘", "Exact", "一款 Steam 游戏"]);
  assert.ok([...values.values()].every(p => p.source === "steamkit2" && p.status === "in-game"));
  const custom=values.get(ids[3]);
  assert.equal(custom.gameId, shortcut);assert.equal(custom.appId,null);assert.equal(custom.gameImageUrl,null);
  assert.equal(custom.isNonSteam,true);assert.equal(values.get(ids[4]).appId,"123");
  assert.equal(values.get(ids[0]).steamName,"Live");
  assert.doesNotMatch(JSON.stringify([...values]), /Wrong ID|Hidden|No ID/);
});

test("SteamKit2 syncing, errors, stalls, duplicates, partial rows and absent injection preserve state, cancellation is bounded", async () => {
  const ctx = {}, requests = [];
  const read = createPresenceReader(ctx,createSummaryReader({fetchSummaries: async url => {
    requests.push(batchIds(url));return summariesResponse([player(user1,{communityvisibilitystate:1,...game})]);
  }}), { friendsTimeoutMs: 35 });
  const keep = setTimeout(()=>{}, 1000);
  try {
    for (const steam of [undefined,{}, { call: () => {throw new Error("private service error");} },
      {call:async()=>{throw new Error("friends_syncing");}}, {call:()=>new Promise(()=>{})},
      ...[null, {friends:[]}, [], [live(user1), live(user1)], [live(user1,{presence:"Missing"})],
        [live(user1,{game:{}})], [live(user1,{game:{gameId:"18446744073709551616",appId:42}})],
        [live(user1,{game:{gameId:9007199254740992,name:"unsafe"}})], [live(user1,{game:{gameId:"123&x"}})]
      ].map(value=>({call:()=>value}))]) {
      ctx.steam=steam;
      const result=await read([user1,user1]);
      assert.equal(result.get(user1).status,"private");assert.equal(result.get(user1).gameName,null);
      assert.deepEqual(requests.pop(),[user1]);
    }
    let late=0;
    ctx.steam={ call:()=>{late++;return [];} };
    assert.equal((await read([user1],AbortSignal.abort())).get(user1).error,"timeout");
    assert.equal(late,0);assert.equal(requests.length,0);
    ctx.steam={ call:()=>[live(user1,{ game:liveGame("570",null) })] };
    const names = createPresenceReader(ctx,createSummaryReader({fetchSummaries:()=>new Promise(()=>{})}),{nameTimeoutMs:30,fetchTitle:emptyTitleSearch,fetchStore:async()=>"{}"});
    assert.equal((await names([user1])).get(user1).gameName,"一款 Steam 游戏");
  } finally {clearTimeout(keep);}
});

test("SteamKit2 SDK list and buttons, aliases, find by reply or mention, filtered status card, and Web-only binding verification", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext(), rows = sampleList(9);
  t.after(()=>harness.dispose());
  writeList(paths,rows);
  const calls = [], renders = [];
  let rosterCalls = 0, verify = false;
  const extra = live(user1,{ name:"SECRET", game:liveGame("14", "UNBOUND") });
  await harness.load(steamProvider({ call:async()=>{
    rosterCalls++;
    return [extra, ...rows.slice(1).map((row,i)=>live(row.steamId64,{ presence:i===0?"Away":"Online",
      game: i===0 ? null : liveGame("730","Playing") }))];
  } }));
  await harness.load(plugin,{...paths,fetchSummaries:async url=>{
    const ids=batchIds(url);calls.push(ids);
    return summariesResponse(ids.filter(id=>verify||id!==user1).map(id=>player(id,{personastate:0})));
  },fetchStore:storeFixture, fetchImageBuffer:async()=>TINY_PNG,
  renderStatusCard:async({items})=>{renders.push(items);return {png:TINY_PNG};}});
  const cmd = async (input,session) => (await harness.command(input,session)).messages[0];
  const result = await cmd("/好友码");
  assert.match(result.text,/玩家0.+⚪/);assert.match(result.text,/玩家1.+🟡/);assert.match(result.text,/玩家2.+🎮 Playing/);
  assert.equal(rosterCalls,1);assert.deepEqual(calls,[[rows[0].steamId64]]);
  const next = await harness.button(pageButton(harness,result,"下一页"));
  assert.match(next.messages[0].text,/玩家8.+🎮 Playing/);assert.equal(harness.recalled.length,1);
  assert.match((await cmd("/steamid 查 玩家2")).text,/Live · 游戏中 · Playing/);
  assert.match((await cmd("/steam 查", {replyTo:{senderUserId:"u1"}})).text,/Live · 在线/);
  assert.match((await cmd("/steam",{mentions:[{userId:"u3"}]})).text,/Live · 游戏中/);
  await cmd("/steam 视奸 玩家2");
  assert.deepEqual(renders[0].map(p=>[p.groupName,p.status,p.gameName]),[["玩家2","in-game","反恐精英2"]]);
  assert.equal(rosterCalls,6);assert.equal(calls.length,1);
  await cmd("/steam status");
  assert.equal(renders[1].length,9);assert.deepEqual(calls.at(-1),[rows[0].steamId64]);
  assert.match((await cmd(`/steam 查 ${user1}`)).text,/未找到/);
  assert.match((await cmd(`/steam 绑定 ${user1}`)).text,/未更改绑定/);
  assert.equal(rosterCalls,7);
  assert.doesNotMatch(JSON.stringify([harness.sent,renders,fs.readFileSync(paths.dataPath,"utf8")]),/SECRET|UNBOUND/);
  verify=true;
  assert.match((await cmd(`/steam ${user1}`)).text,/已绑定[\s\S]+SECRET · 游戏中 · UNBOUND/);
  assert.equal(rosterCalls,8);assert.deepEqual(calls.slice(2),[[user1],[user1]]);
  assert.match((await cmd("/steam 解绑")).text,/已解绑/);
  assert.match((await cmd(`/steam 查 ${user1}`)).text,/未找到/);
  assert.equal(rosterCalls,8);
});

test("SteamKit2 poll keeps one timer across roster outages, preserves sessions, and deduplicates wake deliveries", async t => {
  const webRequests = [], events = [];
  let rosterCalls = 0, gameNow = liveGame("730", "Start"), online = true;
  const steam = { call: async method => {
    assert.equal(method, "Friends.List");
    rosterCalls++;
    if (!online) throw new Error("syncing");
    return gameNow ? [live(user1, { game: gameNow })] : [live(user1)];
  } };
  const config = {
    ...tickConfig(async url => { webRequests.push(batchIds(url)); return summariesResponse([]); }),
    renderNotifyCard: async ({ events: batch }) => { events.push(...batch); return { png: TINY_PNG }; },
    gameStopConfirmMs: 2 * TICK,
    gameStopConfirmSamples: 2,
  };
  const h = await pollingHarness(t, { steam, count: 2, config });
  const step = async () => { h.tick(TICK); await h.wake(); };
  await Promise.all([h.wake(), h.wake()]);
  const start = h.state().snapshots.u1.gameStartedAt;
  assert.equal(rosterCalls, 1);
  assert.deepEqual(webRequests, []);
  assert.equal(h.last().steamkit2, 1);
  assert.equal(h.last().webapi, 0);
  assert.deepEqual(events.map(e => e.kind), ["start"]);

  gameNow = liveGame("730", "Same ID, new name"); await step();
  assert.equal(h.state().snapshots.u1.gameStartedAt, start);
  assert.equal(h.sent.length, 1);
  online = false; await step();
  assert.equal(h.state().snapshots.u1.gameStartedAt, start);
  online = true; gameNow = liveGame("730", "Same ID, new name"); await step();
  assert.equal(h.state().snapshots.u1.gameStartedAt, start);

  gameNow = null; await step();
  assert.equal(h.sent.length, 1);
  await step();
  await step();
  await step();
  assert.deepEqual(events.map(e => e.kind), ["start", "stop"]);
  assert.equal(h.sent.length, 2);
  assert.equal(h.state().snapshots.u1.gameStartedAt, null);

  online = false; await step();
  online = true; gameNow = liveGame("570", "Dota 2"); await step();
  assert.equal(h.sent.length, 3);
  assert.equal(h.state().poll.nextAt, h.time.now + TICK);
  assert.equal(h.fetches.length, 0);
});

test("SteamKit2 interrupted shortcut delivery and a later title update have one identity, distinct CGameIDs switch", async t => {
  let current = { gameId:String(0xafbbccdd02000001n), appId:1, name:"Shortcut" };
  const steam={call:async()=>[live(user1,{game:current})]};
  const config=tickConfig(async()=>summariesResponse([]));
  const h=await pollingHarness(t,{steam,config});
  const ac=new AbortController();
  h.onSend=()=>{ac.abort(new Error("interrupted"));throw new Error("receipt");};
  await assert.rejects(h.wake(ac.signal),/interrupted/);
  const resume=await pollingHarness(t,{steam,config,paths:h.paths,time:h.time,init:false});
  current={...current,name:"Renamed"};resume.tick(TICK);await resume.wake();
  assert.equal(resume.sent.length,0);
  assert.equal(resume.state().snapshots.u1.gameId,current.gameId);
  assert.equal(resume.state().poll.pending,undefined);
  current={...current,gameId:String(BigInt(current.gameId)+1n)};resume.tick(TICK);await resume.wake();
  assert.equal(resume.sent.length,1);
  assert.equal(resume.state().snapshots.u1.gameId,current.gameId);
  assert.equal(resume.state().snapshots.u1.appId,null);
});

test("SteamKit2 poll timeout, private fallback, fresh baseline and unavailable API cannot fabricate an exit", async t => {
  let value = [live(user1,{game:liveGame()})];
  let visibility = 1;
  const steam={call:async()=>value};
  const config={...tickConfig(async()=>summariesResponse(visibility?
    [player(user1,{communityvisibilitystate:visibility,...game})]:[])),friendsTimeoutMs:20};
  const h=await pollingHarness(t,{steam,config});
  await h.wake();
  const first=h.state().snapshots.u1;
  assert.equal(h.sent.length,1);
  value=new Promise(()=>{});visibility=0;
  const keep=setTimeout(()=>{},500);
  try { h.tick(TICK);await h.wake(); } finally {clearTimeout(keep);}
  assert.deepEqual(h.state().snapshots.u1,first);
  value=[live(user1,{presence:null,game:null})];visibility=1;
  h.tick(TICK);await h.wake();assert.equal(h.state().snapshots.u1.onlineState,"in-game");
  value=[live(user1,{game:liveGame("570","Dota 2")})];
  h.tick(TICK);await h.wake();assert.equal(h.state().snapshots.u1.gameId,"570");
  assert.equal(h.sent.length,2);
  assert.equal(h.last().steamkit2,1);
});

async function scheduledSteam(t, { state, steam, scene = "group", bound = false }) {
  const paths = makeTmpPaths(t);
  const h = await createTestContext({ now: Date.parse("2026-12-20T00:00:00Z"), scene });
  t.after(() => h.dispose());
  if (state) fs.writeFileSync(paths.statePath, JSON.stringify(state));
  if (bound) fs.writeFileSync(paths.dataPath, JSON.stringify({
    version: 1, records: { u1: { userId: "u1", displayName: "Member", steamId64: user1,
      friendCode: "101", updatedAt: new Date(h.now).toISOString() } },
  }));
  await h.load(steamProvider(steam));
  await h.load(steamPlugin, {
    ...paths, fetchStore: storeFixture, fetchTitle: emptyTitleSearch,
    fetchImageBuffer: async () => TINY_PNG, renderNotifyCard: async () => ({ png: TINY_PNG }),
  });
  const read = () => JSON.parse(fs.readFileSync(paths.statePath));
  function due(ms) {
    assert.equal(h.pendingWakes.length, 1);
    const [wake] = h.pendingWakes;
    assert.equal(wake.key, KEY);
    assert.equal(wake.scope, "conversation");
    assert.equal(wake.actorId, null);
    assert.equal(Date.parse(wake.at), h.now + ms);
    return wake;
  }
  async function tick(ms) {
    const results = await h.advance(ms);
    assert.equal(results.length, 1);
    assert.equal(results[0].error, null);
    return results[0];
  }
  return { h, read, due, tick };
}

test("startup restores only existing group invitations, independently of a disabled watch", async t => {
  const previous = "08b1cacc7a226316490c1fd08653a4cc3ca11a8bc744ed64a6c26a7ac8d0c48b";
  let accepts = 0;
  const steam = { async call(method) {
    assert.equal(method, "Friends.AcceptNext");
    return { accepted: ++accepts === 1 };
  } };
  const state = { watchEnabled: false, poll: { initializedRevision: previous },
    snapshots: { keep: { onlineState: "online" } } };
  const { h, read, due, tick } = await scheduledSteam(t, { state, steam });
  await h.message("hello");
  assert.deepEqual(h.wakes, []);
  await h.startup();
  due(TICK);
  await h.startup();
  await h.message("again");
  assert.equal(h.wakes.length, 1);
  assert.equal(accepts, 0);
  assert.equal(read().invitationRevision, "test");
  assert.deepEqual(read().snapshots, state.snapshots);
  await tick(TICK);
  due(3_000);
  await h.restart();
  due(3_000);
  await tick(3_000);
  assert.equal(accepts, 2);
  assert.equal(h.sent.length, 0);
  for (const options of [{ scene: "dm", state }, {}]) {
    const fresh = await scheduledSteam(t, { steam, ...options });
    await fresh.h.startup();
    await fresh.h.wake("steam-invitations");
    await fresh.h.wake(KEY, {}, { scope: "conversation" });
    assert.deepEqual(fresh.h.pendingWakes, []);
  }
  assert.equal(accepts, 2);
});

test("two hosts claim a shared invitation only once, including a lost fast follow-up", async t => {
  const paths = makeTmpPaths(t);
  fs.writeFileSync(paths.statePath, JSON.stringify({ invitationRevision: "old" }));
  let accepts = 0;
  const steam = { async call(method) {
    assert.equal(method, "Friends.AcceptNext");
    // Both bridges lose the attempt to move the already armed 30s timer.
    first.scheduleErrors = second.scheduleErrors = 2;
    return { accepted: ++accepts === 1 };
  } };
  const first = await pollingHarness(t, { paths, init: false, steam });
  const second = await pollingHarness(t, { paths, init: false, steam, time: first.time });
  const payload = first.wakes[0].payload;
  first.tick(TICK);
  await Promise.all([first.wake(undefined, payload), second.wake(undefined, payload)]);
  assert.equal(accepts, 1);
  assert.equal(first.sent.length + second.sent.length, 0);
  const guard = [...first.wakes, ...second.wakes].find(w => w.payload.due === first.time.now + TICK);
  assert.ok(guard);
  first.scheduleErrors = 0;
  first.tick(TICK);
  await first.wake(undefined, guard.payload);
  assert.equal(accepts, 1);
  assert.equal(Date.parse(first.wakes.at(-1).at), first.time.now + 5_000);
  first.tick(5_000);
  await first.wake(undefined, first.wakes.at(-1).payload);
  assert.equal(accepts, 2);
});

test("one conversation wake survives upgrade, restart and different senders without repeating a transition", async t => {
  let invites = 0, lists = 0;
  const steam = { async call(method) {
    if (method === "Friends.AcceptNext") return { accepted: ++invites === 1 };
    assert.equal(method, "Friends.List");
    lists++;
    return [live(user1, { game: lists === 1 ? null : liveGame() })];
  } };
  const { h, due, tick, read } = await scheduledSteam(t, {
    state: { watchEnabled: true, invitationRevision: "old", poll: { initializedRevision: "old" } },
    bound: true, steam,
  });
  await h.startup();
  const first = due(TICK);
  for (const userId of ["u1", "u2"]) await h.command("/steam 播报 开", { userId });
  due(TICK);
  await h.advance(10_000);
  await h.upgrade(steamPlugin);
  due(20_000);
  assert.equal(lists + invites, 0);
  await tick(20_000);
  assert.equal(lists, 1);
  assert.equal(invites, 1);
  due(3_000);
  await h.wake(KEY, first.payload, { scope: "conversation" });
  assert.equal(invites, 1);
  await tick(3_000);
  assert.equal(lists, 1);
  assert.equal(invites, 2);
  due(27_000);
  const second = await tick(27_000);
  assert.equal(second.messages.length, 1);
  const saved = read().snapshots;
  await h.restart();
  await h.upgrade(steamPlugin);
  assert.deepEqual(read().snapshots, saved);
  assert.equal((await tick(TICK)).messages.length, 0);
  assert.equal(lists, 3);
  await h.command("/steam 播报 关", { userId: "u2" });
  await tick(TICK);
  assert.equal(lists, 3);
  assert.equal(invites, 4);
  due(60_000);
  h.stop();
  await h.command("/steam 播报 关");
  await h.restart();
  await h.upgrade(steamPlugin);
  await h.message("hello");
  assert.equal(h.pendingWakes.length, 0);
  await h.command("/steam 播报 开");
  due(TICK);
});

test("an empty watch sleeps between the last unbind and a new binding", async t => {
  const steam = { async call(method) {
    assert.equal(method, "Friends.List");
    return [live(user1)];
  } };
  const { h, read, due, tick } = await scheduledSteam(t, { steam });
  await h.startup();
  await h.command("/steam 播报 开");
  assert.equal(h.pendingWakes.length, 0);
  await h.command("/steam " + user1, { userId: "u1" });
  due(TICK);
  assert.equal((await tick(TICK)).messages.length, 0);
  assert.equal(read().snapshots.u1.steamId64, user1);
  await h.command("/steam 解绑", { userId: "u1" });
  assert.equal(read().watchEnabled, true);
  assert.equal(h.pendingWakes.length, 0);
  await h.restart();
  assert.equal(h.pendingWakes.length, 0);
  await h.command("/steam " + user1, { userId: "u2" });
  due(TICK);
  await tick(TICK);
  assert.deepEqual(Object.keys(read().snapshots), ["u2"]);
});

test("independent bounded outage backoff survives restart, preserves snapshots and resumes at normal cadence", async t => {
  let lists = 0, invites = 0;
  const steam = { async call(method) {
    if (method === "Friends.List") {
      if (++lists > 1 && lists < 5) throw new Error("offline");
      return [live(user1, { game: lists === 1 ? null : liveGame() })];
    }
    assert.equal(method, "Friends.AcceptNext");
    if (++invites > 2 && invites < 7) throw new Error("offline");
    return { accepted: false };
  } };
  const { h, due, tick, read } = await scheduledSteam(t, {
    state: { watchEnabled: true, invitationRevision: "old" }, bound: true, steam,
  });
  await h.startup();
  await tick(TICK);
  const baseline = read().snapshots;
  await tick(TICK);
  await tick(TICK);
  assert.equal(read().poll.nextAt, h.now + 60_000);
  await h.restart();
  due(TICK);
  await tick(TICK);
  assert.deepEqual([lists, invites], [3, 3]);
  await tick(TICK);
  assert.equal(read().poll.nextAt, h.now + 120_000);
  assert.deepEqual(read().snapshots, baseline);
  due(60_000);
  await tick(60_000);
  assert.equal(read().invitations.nextAt, h.now + 120_000);
  assert.equal((await tick(60_000)).messages.length, 1);
  due(TICK);
  assert.equal(read().poll.failures, undefined);
  for (let i = 0; i < 2; i++) assert.equal((await tick(TICK)).messages.length, 0);
  assert.equal(read().invitations.nextAt, h.now + 120_000);
  await h.restart();
  for (let i = 0; i < 4; i++) assert.equal((await tick(TICK)).messages.length, 0);
  assert.equal(invites, 7);
  assert.equal(read().invitations.failures, undefined);
  assert.equal(read().invitations.nextAt, h.now + TICK);
});

test("SteamKit2 detail/list and image or text status delivery recheck a binding removed during I/O", async t => {
  const paths=makeTmpPaths(t), h=await createTestContext(), rows=sampleList(1);
  t.after(()=>h.dispose());
  let atRender=false, fail=false;
  await h.load(steamProvider({call:async()=>{
    if(!atRender) writeList(paths,[]);
    return [live(rows[0].steamId64,{name:"SECRET",game:liveGame("730","UNBOUND")})];
  }}));
  await h.load(plugin,{...paths,fetchStore:storeFixture,fetchImageBuffer:async()=>TINY_PNG,
    fetchSummaries:async()=>summariesResponse([]),renderStatusCard:async()=>{
      writeList(paths,[]);
      if(fail) throw new Error("simulated renderer failure");
      return {png:TINY_PNG};
    }});
  for (const command of ["/steam 查 玩家","/steam","/steam 状态","/steam status"]) {
    writeList(paths,rows);
    atRender=command.startsWith("/steam 状态")||command.endsWith("status");
    fail=command.endsWith("status");
    const {messages}=await h.command(command);
    assert.match(messages[0].text,/绑定信息已更新/);
    assert.doesNotMatch(JSON.stringify(messages),/SECRET|UNBOUND|s\.team|\.png/);
  }
});

const testLocalization = (appid = 5105090) => ({ appid, token_lists: [
  { language: "schinese", tokens: [
    { name: "#Play", value: "{#Mode_%mode%} · %Title% · %steam_player_group_size% 人" },
    { name: "#Mode_1", value: "正在播放" },
    { name: "#Loop", value: "{#Loop}" },
    { name: "#Bad", value: "%connect% %steam_player_group%" },
    { name: "#English", value: "%scene%" },
  ] },
  { language: "english", tokens: [
    { name: "#PLAY", value: "English" }, { name: "#Lobby", value: "In lobby" },
  ] },
] });
const samplePresence = { steam_display: "#PLAY", mode: "1", title: "Sea <A>", steam_player_group_size: "2",
  status: "备用状态", steam_player_group: "PRIVATE-TEAM", connect: "PRIVATE-JOIN" };

test("SteamKit2 blank name uses verified untranslated store data with or without gameId and old RP field", async () => {
  let lookups = 0, web = 0;
  const read = createPresenceReader({ steam: { call: async method => {
    assert.equal(method, "Friends.List");
    return [live(user1, { game: liveGame("5105090", null) }),
      live(user2, { game: { appId: 5105090, name: null }, richPresence: null })];
  } } }, async () => { web++; return new Map(); }, { fetchTitle: emptyTitleSearch, fetchStore: async url => {
    lookups++;
    assert.equal(new URL(url).searchParams.get("appids"), "5105090");
    return storeReply(5105090, "ECHO");
  } });
  for (const profiles of [await read([user1, user2]), await read([user2])]) {
    for (const row of profiles.values()) {
      assert.equal(row.gameName, "ECHO");
      assert.equal(row.richText, undefined);
      assert.equal(row.gameId, "5105090");
    }
  }
  assert.equal(lookups, 1);
  assert.equal(web, 0);
  const lookup = createTitleResolver({ fetchTitle: emptyTitleSearch, fetchStore: async () => storeReply(5105090, "ECHO") });
  const info = await lookup([5105090]);
  assert.equal(displayName(info, "5105090", "AppID 5105090"), "ECHO");
  assert.equal(displayName(info, "5105090", "Existing title"), "Existing title");
  assert.equal(displayName(new Map(), "5105090", "AppID 5105090"), "一款 Steam 游戏");
});

test("Rich Presence uses per-app tables, nested localization, plain status and scoped ephemeral values", async () => {
  const ids = sampleList(9).map(row => row.steamId64);
  let requests = 0, time = 0;
  const data = [samplePresence, { ...samplePresence, title: "Day" }, { steam_display: "#English", scene: "#Lobby" },
    { ...samplePresence, mode: undefined }, { ...samplePresence, steam_display: "#Loop" },
    { ...samplePresence, steam_display: "#Bad" }, {status:"Hello\nworld"}, {steam_display:"#Missing"}, null];
  const read = createPresenceReader({ steam: { call(method, params) {
    if (method === "Friends.List") return [...ids.map((id, i) => live(id, { game: liveGame("5105090", "ECHO"), richPresence: data[i] })),
      live(user1, { game: liveGame("999"), richPresence: { ...samplePresence, status: "UNBOUND" } })];
    requests++;
    assert.equal(method, "Community.GetAppRichPresenceLocalization");
    assert.deepEqual(params, { appid:5105090, language:"schinese" });
    return testLocalization();
  } } }, async () => new Map(), { now: () => time });
  const results = await read(ids);
  assert.deepEqual(ids.map(id => results.get(id).richText), ["正在播放 · Sea <A> · 2 人", "正在播放 · Day · 2 人", "In lobby",
    "备用状态", "备用状态", "备用状态", "Hello world", undefined, undefined]);
  assert.doesNotMatch(JSON.stringify([...results]), /PRIVATE|UNBOUND|richPresence|#Loop/);
  data[0] = { ...samplePresence, title: "New song" };
  assert.equal((await read(ids)).get(ids[0]).richText, "正在播放 · New song · 2 人");
  assert.equal(requests, 1);
  time += 7 * 3600_000;
  await read(ids);
  assert.equal(requests, 2);
});

test("stalled, denied, mismatched or malformed localization never leaks KV or invents status when offline", async () => {
  for (const lookup of [() => { throw Error("not_online"); }, () => testLocalization(42),
      () => new Promise(() => {}), () => ({ appid: 5105090, token_lists: [{}] })]) {
    let calls = 0;
    const read = createPresenceReader({ steam: { call(method) {
      if (method === "Friends.List") return [live(user1, {game: liveGame("5105090", "ECHO"), richPresence: samplePresence}),
        live(user2, {presence: "Offline", game: liveGame("100"), richPresence: samplePresence})];
      calls++;
      return lookup();
    } } }, async () => new Map(), { localizationTimeoutMs: 30 });
    for (let n = 0; n < 2; n++) {
      const profiles = await read([user1,user2]);
      assert.equal(profiles.get(user1).richText, "备用状态");
      assert.equal(profiles.get(user2).richText, undefined);
      assert.doesNotMatch(JSON.stringify([...profiles]), /PRIVATE|richPresence|#PLAY/);
    }
    assert.equal(calls,1);
  }
});

test("/steam 状态 renders verified ECHO and escaped localized Rich Presence, with the same fallback text", async t => {
  const paths = makeTmpPaths(t), harness = await createTestContext(), rows = sampleList(1), cards = [];
  t.after(() => harness.dispose());
  writeList(paths, rows);
  let storeCalls = 0, localizations = 0;
  await harness.load(steamProvider({ call(method) {
    if (method === "Friends.List") return [live(rows[0].steamId64, { game: liveGame("5105090",null), richPresence: samplePresence })];
    localizations++;
    return testLocalization();
  } }));
  await harness.load(plugin, { ...paths, fetchSummaries: async () => summariesResponse([]),
    fetchTitle: emptyTitleSearch, fetchStore: async () => { storeCalls++; return storeReply(5105090, "ECHO"); }, fetchImageBuffer: async () => TINY_PNG,
    renderStatusCard: async data => { cards.push(data); return cards.length === 1 ? { png:TINY_PNG } : null; } });
  assert.equal((await harness.command("/steam 状态")).messages[0].elements[0].type, "image");
  const text = (await harness.command("/steam 状态")).messages[0].text;
  const html = buildStatusCardHtml(cards[0]);
  assert.match(html, /ECHO.*正在播放 · Sea &lt;A&gt; · 2 人/);
  assert.match(text, /正在玩 ECHO · 正在播放 · Sea <A> · 2 人/);
  assert.doesNotMatch(text + html, /PRIVATE|AppID|#PLAY|备用状态/);
  assert.equal(storeCalls, 1);
  assert.equal(localizations, 1);
});

test("wake adds Rich Presence only to start and switch, never stores it or repeats alerts on a detail change", async t => {
  let active = liveGame("5105090", null), richPresence = samplePresence;
  const cards = [];
  const steam = { call(method) {
    if (method === "Friends.List") return [live(user1, { game: active, richPresence })];
    return testLocalization();
  } };
  const h = await pollingHarness(t, { steam, config: {
    ...tickConfig(async () => summariesResponse([])),
    fetchStore: async url => url.includes("appids=5105090") ? storeReply(5105090, "ECHO") : storeFixture(url),
    renderNotifyCard: async data => { cards.push(data); throw Error("text fallback"); },
  } });
  await h.wake();
  const started = h.state().snapshots.u1.gameStartedAt;
  assert.match(h.sent[0][0].attrs.content, /正在玩 ECHO（正在播放　Sea <A>　2 人）/);
  assert.match(buildNotifyCardHtml(cards[0]), /ECHO.*正在播放　Sea &lt;A&gt;　2 人/);
  richPresence = { status: "正在准备" };
  h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameStartedAt, started);
  active = liveGame("730","Counter-Strike 2");
  h.tick(TICK); await h.wake();
  assert.match(h.sent[1][0].attrs.content, /切换到 反恐精英2（正在准备，上一款：ECHO，玩了 \d+ 分钟）/);
  assert.match(buildNotifyCardHtml(cards[1]), /正在准备/);
  active = null;
  h.tick(TICK); await h.wake(); h.tick(TICK); await h.wake();
  assert.equal(h.sent.length, 3);
  assert.doesNotMatch(h.sent[2][0].attrs.content + buildNotifyCardHtml(cards[2]), /正在准备|正在播放/);
  assert.doesNotMatch(JSON.stringify(h.state()), /PRIVATE|richText|richPresence|正在准备|正在播放|Sea <A>/);
});


test("ECHO localized, track and custom templates preserve literal song text and progress fields", async () => {
  const ids = sampleList(4).map(x => x.steamId64);
  const data = [
    { steam_display: "#Status_Localized", echo_zh_cn: "正在听一首歌", echo_en: "Listening" },
    { steam_display: "#Status_PlayingTrackDetails", title: "#1 %artist%", artist: "Artist", details: "2:09 / 4:39" },
    { steam_display: "#Status_Custom", status: "自定义文本" },
    { steam_display: "#Clock", "clock:now": "2:09" },
  ];
  const read = createPresenceReader({ steam: { call(method) {
    if (method === "Friends.List") return ids.map((id, i) => live(id, {game: liveGame("5105090", "ECHO"), richPresence: data[i]}));
    return { appid: 5105090, token_lists: [
      { language: "schinese", tokens: [
        { name: "#Status_Localized", value: "%echo_zh_cn%" },
        { name: "#Status_PlayingTrackDetails", value: "正在听 %title% · %artist% · %details%" },
        { name: "#Status_Custom", value: "%status%" },
        { name: "#Clock", value: "%clock:now%" },
      ] },
      { language: "english", tokens: [{ name: "#Status_Localized", value: "%echo_en%" }] },
    ] };
  } } }, async () => new Map());
  const result = await read(ids);
  assert.deepEqual(ids.map(id => result.get(id).richText), ["正在听一首歌", "正在听 #1 %artist% · Artist · 2:09 / 4:39", "自定义文本", "2:09"]);
});

// Multi-account and valuation fixtures never use a live member, library or service.
const alice = { userId: "alice", username: "阿甲" };
const bob = { userId: "bob", username: "阿乙" };
const sid = code => String(STEAM_ID64_BASE + BigInt(code));
async function accountHarness(t, config = {}, service) {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext({ services: { "steam-client": service } });
  t.after(() => harness.dispose());
  const reports = [];
  await harness.load(steamPlugin, { ...paths, fetchImageBuffer: async () => TINY_PNG,
    fetchItad: async () => ({ ok: false, status: 503 }), fetchSearch: async () => '{}',
    fetchStoreItems: async () => '{}', renderValueCard: async data => { reports.push(data); return { png: TINY_PNG }; },
    fetchStore: storeFixture, priceDelayMs: 0, ...config });
  const command = async (input, session = alice) => (await harness.command(`/steam ${input}`, session)).messages[0];
  const value = async (...args) => {
    const response = await command(...args);
    assert.deepEqual(response.elements.map(e => e.type), ['image']);
    assert.equal(reports.length, 1);
    return reports.pop();
  };
  return { harness, paths, command, value, text: async (...args) => (await command(...args)).text,
    records: () => JSON.parse(fs.readFileSync(paths.dataPath, "utf8")), cache: path.join(paths.dir, "price-cache.json") };
}

async function bindHarness(t, overrides = {}) {
  const paths = makeTmpPaths(t), harness = await createTestContext();
  t.after(() => harness.dispose());
  const calls = [], writes = [];
  const records = () => JSON.parse(fs.readFileSync(paths.dataPath, "utf8"));
  const handlers = {
    "Friends.List": () => [],
    "Account.Status": () => ({ steamId: sid(99), status: "online" }),
    "Player.AddFriend": () => ({ result: 1, invite_sent: true, friend_relationship: 4 }),
    ...overrides,
  };
  await harness.load(steamProvider({ async call(method, params) {
    calls.push(method);
    if (method === "Player.AddFriend") {
      writes.push({ params, locked: fs.existsSync(paths.statePath + ".lock"), saved: records() });
    }
    return handlers[method](params);
  } }));
  await harness.load(plugin, { ...paths, fetchStore: storeFixture, friendRequestTimeoutMs: 100,
    fetchSummaries: async url => summariesResponse(batchIds(url).filter(id => id !== sid(44)).map(id => player(id))) });
  const text = async (cmd, scene = "group") => {
    const { messages } = await harness.command(cmd, { ...alice, scene });
    assert.equal(messages.length, 1);
    return messages[0].text;
  };
  return { text, records, calls, writes, paths };
}

test("group bind, quick replacement and new alt invite only the newly saved SteamID64 outside the lock", async t => {
  const { text, calls, writes, records } = await bindHarness(t);
  assert.match(await text("/steam 绑定 11"), /已绑定[\s\S]*已向你发送 Steam 好友申请/);
  assert.match(await text(`/好友码 ${sid(22)}`), /已更新[\s\S]*已向你发送 Steam 好友申请/);
  assert.match(await text("/steam 绑定小号 33"), /已绑定[\s\S]*小号[\s\S]*已向你发送 Steam 好友申请/);
  assert.deepEqual(calls, Array(3).fill(["Friends.List", "Account.Status", "Player.AddFriend"]).flat());
  assert.deepEqual(writes.map(w => w.params), [11, 22, 33].map(id => ({ steamid: sid(id) })));
  assert.ok(writes.every(w => !w.locked));
  assert.equal(writes[0].saved.records.alice.steamId64, sid(11));
  assert.equal(writes[1].saved.records.alice.steamId64, sid(22));
  assert.equal(writes[2].saved.alts.alice[0].steamId64, sid(33));
  assert.match(await text("/steam bind 22 更新备注"), /已更新/);
  assert.match(await text("/steamid alt 33 修改备注"), /已更新/);
  assert.match(await text("/steam bindalt 22"), /已是你的主号/);
  assert.match(await text("/steam 44"), /未更改绑定/);
  assert.equal(records().records.alice.steamId64, sid(22));
  assert.doesNotMatch(await text("/steam 55", "dm"), /好友申请/);
  assert.equal(writes.length, 3);
});

test("group bind skips existing friends even without presence, and skips the bot itself", async t => {
  const { text, calls, writes } = await bindHarness(t, {
    "Friends.List": () => [live(sid(11)), { steamId: sid(22), presence: null }],
  });
  assert.match(await text("/steam 11"), /Live · 在线/);
  assert.match(await text("/steam alt 22"), /Player · 在线/);
  assert.doesNotMatch(await text("/steam 99"), /好友申请/);
  assert.deepEqual(calls, ["Friends.List", "Friends.List", "Friends.List", "Account.Status"]);
  assert.equal(writes.length, 0);
});

test("group bind distinguishes immediate friendship, pending requests and fresh invitations", async t => {
  const replies = [
    { result: 1, invite_sent: false, friend_relationship: 3 },
    { result: 1, invite_sent: false, friend_relationship: 4 },
    { invite_sent: true },
  ];
  const { text, writes } = await bindHarness(t, { "Player.AddFriend": () => replies.shift() });
  assert.match(await text("/steam 11"), /已经是 Steam 好友了/);
  assert.match(await text("/steam 22"), /正在等待你通过/);
  assert.match(await text("/steam 33"), /已向你发送 Steam 好友申请/);
  assert.equal(writes.length, 3);
});

test("offline, failed or timed-out group invites never undo a binding, retry, or expose an error", async t => {
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const unavailable = () => { throw new Error("fixture-secret"); };
  for (const [method, response] of [
    ["Friends.List", unavailable], ["Account.Status", () => ({ steamId: sid(99), status: "offline" })],
    ["Account.Status", () => ({ status: "online" })], ["Player.AddFriend", unavailable],
    ["Player.AddFriend", () => ({ result: 15, invite_sent: true })], ["Player.AddFriend", () => ({ result: 1 })],
    ["Player.AddFriend", () => new Promise(() => {})],
  ]) {
    const { text, records, writes } = await bindHarness(t, { [method]: response });
    const reply = await text("/steam 11");
    assert.match(reply, /已绑定[\s\S]*未能.*Steam 好友申请.*手动加我/);
    assert.doesNotMatch(reply, /fixture-secret|已向你发送/);
    assert.equal(records().records.alice.steamId64, sid(11));
    assert.match(await text("/steam bind 11 更新"), /已更新/);
    assert.equal(writes.length, method === "Player.AddFriend" ? 1 : 0);
  }
});

test("removing a group binding during the identity check cancels the pending invite", async t => {
  const { text, writes, paths } = await bindHarness(t, { "Account.Status": () => {
    writeList(paths, []); // Simulate an unbind from a second host.
    return { steamId: sid(99), status: "online" };
  } });
  assert.match(await text("/steam 11"), /绑定信息已更新/);
  assert.equal(writes.length, 0);
});

test("legacy bindings survive independent multi-alt add, exact update, de-duplication, and removal", async t => {
  const { text, records, paths } = await accountHarness(t);
  const original = [alice, bob].map(({ userId, username }, i) => ({ userId, displayName: username,
    steamId64: sid(100 + i), friendCode: String(100 + i), note: `旧备注${i}`, updatedAt: "2026-01-01T00:00:00Z" }));
  writeList(paths, original);
  const legacy = records();
  assert.doesNotMatch(await text("列表"), /主号|小号/);
  assert.match(await text("绑定小号 200 旧小号"), /已绑定.*\n群友：【小号】阿甲/);
  assert.match(await text(`bindalt ${sid(200)} 新小号`), /已更新.*\n群友：【小号】阿甲/);
  assert.match(await text("alt 201 另一个"), /【小号2】/);
  assert.match(await text("alt 100"), /已是你的主号/);
  assert.match(await text("bind 200"), /已是你的小号/);
  assert.match(await text("alt 202 "+"字".repeat(41)), /最多 40/);
  assert.match(await text("解绑小号"), /多个小号.*\n.*200.*201/);
  assert.match(await text("unbindalt 203"), /未更改绑定/);
  assert.match(await text("unbindalt invalid"), /解绑小号/);
  assert.match(await text("解绑小号 200", bob), /还没有绑定小号/);
  assert.deepEqual(records().records, legacy.records);
  assert.deepEqual(records().alts.alice.map(r => [r.friendCode, r.note]), [["200", "新小号"], ["201", "另一个"]]);
  const list = await text("列表");
  assert.match(list, /共 4 个账号/);
  assert.match(list, /【主号】阿甲/);
  assert.match(list, /【小号1】阿甲.*新小号/);
  assert.match(list, /【小号2】阿甲.*另一个/);
  assert.doesNotMatch(list, /【主号】阿乙/);
  const mention = await text("查 @阿甲", { ...bob, mentions: [{ userId: "alice" }] });
  assert.match(mention, /共 3 条/);
  assert.match(mention, /好友码：100[\s\S]*好友码：200[\s\S]*好友码：201/);
  assert.match(await text("查", { ...bob, replyTo: { senderUserId: "alice" } }), /【小号2】/);
  assert.match(await text("查 新小号"), /【小号1】阿甲/);
  assert.match(await text(`unbindalt ${sid(201)}`), /已解绑.*201/);
  assert.equal(records().alts.alice.length, 1);
  assert.match(await text("解绑小号"), /已解绑.*200/);
  assert.deepEqual(records(), legacy);
  assert.doesNotMatch(await text("list"), /主号|小号/);
  const help = await text("help");
  assert.equal(help, await text("帮助"));
  assert.ok(help.length <= 700);
  for (const usage of ["绑定小号", "解绑小号", "估价", "bindalt", "alt", "unbindalt", "value", "worth"]) assert.ok(help.includes(usage));
});

test("alt-only registration, primary replacement and primary removal never promote or delete alts", async t => {
  const { text, records } = await accountHarness(t);
  await text("alt 88");
  assert.match(await text("列表"), /【小号】阿甲/);
  assert.match(await text("估价"), /还没有绑定主号/);
  assert.match(await text("绑定 11"), /【主号】阿甲/);
  assert.match(await text("bind 12"), /已更新/);
  assert.equal(records().records.alice.friendCode, "12");
  assert.equal(records().alts.alice[0].friendCode, "88");
  assert.match(await text("解绑"), /已解绑.*主号/);
  assert.equal(records().records.alice, undefined);
  assert.match(await text("查 88"), /【小号】阿甲/);
  assert.match(await text("解绑"), /还没有绑定主号/);
  await text("unbindalt");
  assert.match(await text("列表"), /还没有人登记/);
});

test("SDK verifies new alts, renders both accounts in filtered cards and preserves labels in fallback text", async t => {
  let card, fail = false;
  const { text, command, records } = await accountHarness(t, {
    fetchSummaries: async url => summariesResponse(batchIds(url).filter(id => id !== sid(33)).map(id => player(id))),
    renderStatusCard: async payload => {
      card = payload;
      if (fail) throw new Error("offline");
      return { png: TINY_PNG };
    },
  });
  await text("bind 11");
  await text("绑定小号 22 分号");
  await text("bind 44", bob);
  assert.match(await text("alt 33 失败"), /未更改绑定/);
  assert.equal(records().alts.alice.length, 1);
  const filter = { ...bob, mentions: [{ userId: "alice" }] };
  assert.equal((await command("状态 @阿甲", filter)).elements[0].type, "image");
  assert.deepEqual(card.items.map(item => item.groupName).sort(), ["【主号】阿甲", "【小号】阿甲"].sort());
  const html = buildStatusCardHtml(card);
  assert.match(html, /【主号】阿甲/);
  assert.match(html, /【小号】阿甲/);
  assert.match(html, /共 2 个账号/);
  assert.doesNotMatch(html, /阿乙/);
  fail = true;
  const fallback = await text("status @阿甲", filter);
  assert.match(fallback, /共 2 个账号/);
  assert.match(fallback, /【主号】阿甲/);
  assert.match(fallback, /【小号】阿甲/);
  assert.match(await text("状态 分号"), /【小号】阿甲/);
  assert.match(await text("播报"), /已绑定 3 个账号/);
});

test("poll uses separate main/alt baselines and timers, labels starts, switches and stops in image and text", async t => {
  const games = new Map(), cards = [];
  let fail = false;
  const h = await pollingHarness(t, { config: {
    fetchProfile: async id => ({ steamId64: id, status: games.has(id) ? "in-game" : "online", gameName: games.get(id) }),
    renderNotifyCard: async payload => {
      cards.push(payload);
      if (fail) throw new Error("offline");
      return { png: TINY_PNG };
    },
  } });
  await h.cmd(`绑定小号 ${user2}`);
  await h.wake();
  assert.equal(h.last().total, 2);
  assert.equal(h.sent.length, 0);
  assert.equal(Object.keys(h.state().snapshots).length, 2);
  games.set(user1, "A"); games.set(user2, "B");
  h.tick(); await h.wake();
  assert.equal(h.sent[0][0].type, "image");
  assert.deepEqual(cards[0].events.map(e => [e.kind, e.groupName, e.gameName]), [
    ["start", "【主号】TestMember1", "A"], ["start", "【小号】TestMember1", "B"],
  ]);
  assert.match(buildNotifyCardHtml(cards[0]), /【主号】TestMember1[\s\S]*【小号】TestMember1/);
  const mainStart = h.state().snapshots.u1.gameStartedAt;
  fail = true;
  h.tick(); await h.cmd(`bindalt ${user2} 更新备注`);
  games.set(user2, "C"); await h.wake();
  assert.match(h.sent[1][0].attrs.content, /【小号】.*切换到 C（上一款：B，玩了 3 分钟）/);
  assert.doesNotMatch(h.sent[1][0].attrs.content, /主号/);
  assert.equal(h.state().snapshots.u1.gameStartedAt, mainStart);
  games.delete(user2); games.set(user1, "D");
  h.tick(); await h.wake();
  h.tick(); await h.wake();
  assert.match(h.sent[2][0].attrs.content, /【主号】.*切换到 D（上一款：A，玩了 6 分钟）/);
  assert.match(h.sent[3][0].attrs.content, /【小号】.*已退出 C/);
  const primary = h.state().snapshots.u1;
  await h.cmd("解绑小号");
  assert.deepEqual(h.state().snapshots, { u1: primary });
  h.tick(); await h.wake();
  assert.equal(h.last().total, 1);
  assert.equal(h.sent.length, 4);
});

test("alt removal mid-render discards stale card and keeps the primary transition without stale labels", async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const h = await pollingHarness(t, { config: {
    renderNotifyCard: async () => { started.resolve(); await finish.promise; return { png: TINY_PNG }; },
  } });
  h.status = "online"; h.game = null;
  await h.cmd(`alt ${user2}`); await h.wake();
  h.tick(); h.status = "in-game"; h.game = "Visible";
  const pending = h.wake(); await started.promise;
  await h.cmd("unbindalt"); finish.resolve(); await pending;
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0][0].type, "text");
  assert.match(h.sent[0][0].attrs.content, /TestMember1.*Visible/);
  assert.doesNotMatch(h.sent[0][0].attrs.content, /主号|小号/);
  assert.deepEqual(Object.keys(h.state().snapshots), ["u1"]);
});

function libraryReply(games) {
  return { status: 200, body: JSON.stringify({ game_count: games.length, games }) };
}
const owned = (appid, playtime_forever = 0) => ({ appid, playtime_forever, name: `游戏${appid}` });
const offer = (initial, final = initial, currency = "CNY") => ({ success: true, data: { price_overview: { currency, initial, final } } });
const storeIds = url => new URL(url).searchParams.get("appids").split(",");
const flatPrices = url => JSON.stringify(Object.fromEntries(storeIds(url).map(id => [id, offer(100)])));

test("估价/value/worth route exact SteamID64 strings to Player.GetOwnedGames for self, alt, mention and numeric IDs", async t => {
  const calls = [];
  const { text, value } = await accountHarness(t, { fetchPrices: flatPrices }, async req => {
    calls.push(req);
    return libraryReply([owned(11, 80)]);
  });
  assert.match(await text("估价"), /还没有绑定主号/);
  assert.match(await text("worth alt"), /还没有绑定小号/);
  assert.match(await text("估价 abc"), /请使用/);
  const mention = { ...alice, mentions: [{ userId: "robot", self: true }, { userId: "bob" }] };
  assert.match(await text("估价 @阿乙", mention), /还没有绑定主号/);
  assert.equal(calls.length, 0);
  await text("bind 111"); await text("alt 222"); await text("绑定 333", bob);
  for (const cmd of ["估价", "value", "WORTH", "估价 小号", "value ALT"]) {
    const card = await value(cmd);
    assert.equal(card.accountLabel, /小号|ALT/.test(cmd) ? "小号" : "主号");
    assert.equal(card.groupName, "阿甲");
    assert.match(buildValueCardHtml(card), /已绑定 · [主小]号/);
  }
  assert.equal((await value("估价 @阿乙", mention)).groupName, "阿乙");
  assert.match(buildValueCardHtml(await value("worth 444")), /好友码 444/);
  assert.match(buildValueCardHtml(await value(`估价 ${sid(555)}`)), /好友码 555/);
  await text("alt 666");
  assert.match(await text("估价 小号"), /多个小号[\s\S]*222.*666/);
  assert.match(await text("估价", { ...alice, mentions: [{ userId: "bob" }, { userId: "c" }] }), /只 @ 一位/);
  assert.equal((await value("估价 666")).accountLabel, "小号2");
  const direct = await value("估价 333");
  assert.equal(direct.accountLabel, "");
  assert.doesNotMatch(buildValueCardHtml(direct), /阿乙|已绑定/);
  assert.equal(calls.length, 10);
  for (const [i, code] of [111, 111, 111, 222, 222, 333, 444, 555, 666, 333].entries()) {
    assert.equal(calls[i].method, "POST"); assert.equal(calls[i].path, "/rpc");
    assert.deepEqual(JSON.parse(calls[i].body), { action: "call", method: "Player.GetOwnedGames",
      parameters: { steamid: sid(code), include_appinfo: true, include_played_free_games: true } });
  }
});

const storeItems = (...items) => JSON.stringify({ response: { store_items: items } });
const storeItem = (id, fields = {}) => ({ appid: id, id, success: 1, item_type: 0, ...fields });

test("估价 sums exact CNY fen, distinguishes free games, ranks two independent TOP 5s and shows exclusions", async t => {
  const urls = [];
  const { value } = await accountHarness(t, { fetchStoreItems: async () => storeItems(storeItem(7, { is_free: true })),
    fetchPrices: async url => {
      urls.push(url);
      return JSON.stringify({ 1: offer(10005, 5002), 2: offer(2500), 3: offer(3000), 4: offer(6000, 1500),
        5: offer(4000, 0), 6: offer(5000), 7: { success: true, data: [] }, 999: offer(9999999) });
    } }, () => libraryReply([12, 200, 30, 100, 60, 0, 360].map((min, i) => owned(i + 1, min))));
  const card = await value("估价 42");
  assert.deepEqual(urls, ["https://store.steampowered.com/api/appdetails?appids=1,2,3,4,5,6,7&filters=price_overview&cc=cn"]);
  assert.deepEqual([card.total, card.paid, card.free, card.unpriced], [7, 6, 1, 0]);
  assert.equal(card.duration, "12 小时 42 分钟");
  assert.deepEqual([card.initial, card.final], [30505, 17002]);
  assert.deepEqual(card.expensive.map(g => g.name), ["游戏1", "游戏4", "游戏6", "游戏5", "游戏3"]);
  assert.deepEqual(card.longest.map(g => g.name), ["游戏7", "游戏2", "游戏4", "游戏5", "游戏3"]);
  const html = buildValueCardHtml(card);
  const [expensive, longest] = [...html.matchAll(/<section [^>]+>([\s\S]*?)<\/section>/g)].map(m => m[1]);
  for (const section of [expensive, longest]) {
    assert.deepEqual([...section.matchAll(/class="rank">(\d+)</g)].map(m => m[1]), ['1','2','3','4','5']);
  }
  assert.match(expensive, /原价最贵 TOP 5[\s\S]*游戏1[\s\S]*¥100\.05.*¥50\.02/);
  assert.match(expensive, /−100%/);
  assert.match(longest, /玩最久 TOP 5[\s\S]*游戏7[\s\S]*100\.00%[\s\S]*6 小时.*免费/);
  assert.match(longest, /width:55\.56%/);
  assert.match(html, /<footer>[^]*国区商店本体标价[^]*隐藏游戏、未公开 DLC[^]*停售/);
  assert.doesNotMatch(html, /限流，|稍后再试/);
});

test("估价 uses 35-ID batches and a 24h disk cache shared between callers and plugin reloads, including free games", async t => {
  const urls = [], times = [];
  const games = Array.from({ length: 71 }, (_, i) => owned(i + 1));
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const config = { now: () => clock, priceDelayMs: 15, fetchPrices: async url => {
    urls.push(url); times.push(performance.now());
    return JSON.stringify(Object.fromEntries(storeIds(url).map(id => [id, id === "3" ? { success: true, data: [] } : offer(100)])));
  } };
  const service = () => libraryReply(games);
  const first = await accountHarness(t, config, service);
  assert.equal((await first.value("value 42")).initial, 7000);
  assert.deepEqual(urls.map(u => storeIds(u).length), [35, 35, 1]);
  assert.ok(times[1] - times[0] >= 10 && times[2] - times[1] >= 10);
  const saved = fs.readFileSync(first.cache, "utf8");
  assert.equal(Object.keys(JSON.parse(saved)).length, 71);
  assert.doesNotMatch(saved, /游戏|steamid|playtime|7656119|alice/i);
  const second = await accountHarness(t, { ...config, ...first.paths }, service);
  clock += 86_400_000 - 1;
  assert.equal((await second.value("worth 100", bob)).paid, 70);
  assert.equal(urls.length, 3);
  games.push(owned(72));
  await second.value("value 100");
  assert.deepEqual(storeIds(urls.at(-1)), ["72"]);
  clock++;
  await second.value("value 42");
  assert.deepEqual(urls.slice(4).map(url => storeIds(url).length), [35, 35, 1]);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(first.cache))).length, 72);
});

test("private/empty libraries and AccessDenied give privacy advice, RPC errors stay distinct and never hit store", async t => {
  let response, priceCalls = 0;
  const { text } = await accountHarness(t, { fetchPrices: () => { priceCalls++; } }, () => {
    if (response instanceof Error) throw response;
    return response;
  });
  for (response of [libraryReply([]), { status: 200, body: "{}" }, { status: 502, body: '{"error":"AccessDenied"}' }]) {
    assert.match(await text("估价 1"), /私密.*游戏详情.*公开/);
  }
  for (response of [new Error("secret"), { status: 409, body: '{"error":"not_online"}' }, { status: 200, body: "bad" }]) {
    const result = await text("value 1");
    assert.match(result, /暂时无法读取/);
    assert.doesNotMatch(result, /secret|not_online|私密/);
  }
  response = { status: 429, body: "" };
  assert.match(await text("worth 1"), /限流/);
  assert.equal(priceCalls, 0);
});

test("store 429 keeps completed batches and playtime, cools down and retries only missing IDs after recovery", async t => {
  let clock = 1000, count = 0;
  const { value, cache } = await accountHarness(t, { now: () => clock, fetchPrices: url => {
    if (++count === 2) throw new HttpStatusError(429);
    return flatPrices(url);
  } }, () => libraryReply(Array.from({ length: 71 }, (_, i) => owned(i + 1, 60))));
  const first = await value("worth 1");
  assert.equal(first.paid, 35);
  assert.equal(first.unpriced, 36);
  assert.equal(first.duration, "71 小时");
  assert.equal(first.initial, 3500);
  assert.match(buildValueCardHtml(first), /Steam 商店限流.*仅统计已查到/);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(cache))).length, 35);
  assert.match((await value("worth 2")).notices[0], /限流，/);
  assert.equal(count, 2);
  clock += 60_001;
  assert.equal((await value("worth 2")).paid, 71);
  assert.equal(count, 4);
});

test("store outage, invalid JSON, timeout and wrong-currency rows cannot produce false zero totals or poison cache", async t => {
  let mode = 0;
  const { value, cache } = await accountHarness(t, { priceTimeoutMs: 30, fetchPrices: url => {
    if (mode === 0) throw new Error("private upstream response");
    if (mode === 1) return "invalid";
    if (mode === 2) return new Promise(() => {});
    if (mode === 3) return JSON.stringify({ 1: offer(1080), 2: offer(200, 99, "USD"), 3: offer(-200), 4: { success: false } });
    return flatPrices(url);
  } }, () => libraryReply([owned(1), owned(2), owned(3), owned(4), owned(5, 90)]));
  fs.writeFileSync(cache, "{corrupt");
  const timer = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(timer));
  for (mode of [0, 1, 2]) {
    const result = await value("value 11");
    assert.equal(result.initial, null);
    assert.equal(result.final, null);
    assert.equal(result.unpriced, 5);
    assert.equal(result.longest[0].duration, "1 小时 30 分钟");
    const html = buildValueCardHtml(result);
    assert.match(html, mode === 2 ? /Steam 商店查询超时/ : /Steam 商店网络或接口异常/);
    assert.match(html, /暂无数据/);
    assert.doesNotMatch(html, /private upstream|¥0\.00/);
  }
  mode = 3;
  const partial = await value("value 11");
  assert.equal(partial.initial, 1080);
  assert.match(buildValueCardHtml(partial), /部分游戏未返回有效国区价格/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(cache))), ["1", "4"]);
  mode = 4;
  const recovered = await value("value 11");
  assert.deepEqual([recovered.initial, recovered.unpriced, recovered.notices], [1380, 1, []]);
});

test("估价 rejects missing and malformed Steam batches without caching them as unpriced", async t => {
  let response;
  const { value, cache } = await accountHarness(t, { fetchPrices: () => JSON.stringify(response) },
    () => libraryReply([owned(1, 10), owned(2)]));
  for (response of [null, [], {}, { 99: { success: false } },
    { 1: { success: "false" }, 2: { success: true, data: [1] } },
    { 1: offer(500, 200, "USD"), 2: { success: true } }]) {
    const card = await value("估价 42");
    assert.match(card.notices[0], /Steam 商店返回异常/);
    assert.equal(card.longest[0].price, undefined);
    assert.equal(fs.existsSync(cache), false);
  }
  response = { 2: { success: false } };
  const partial = await value("估价 42");
  assert.match(partial.notices[0], /部分游戏未返回有效国区价格/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(cache))), ["2"]);
});

test("recheck selected alt after slow price I/O and never show a revoked library", async t => {
  const { text, paths } = await accountHarness(t, { fetchPrices: url => {
    writeList(paths, []);
    return flatPrices(url);
  } }, () => libraryReply([owned(1, 20)]));
  await text("alt 123");
  const result = await text("估价 小号");
  assert.match(result, /绑定信息已更新/);
  assert.doesNotMatch(result, /阿甲|游戏1|¥/);
});

test("估价 SDK sends just one high-DPI PNG and leaves binding records untouched", async t => {
  const games = Array.from({ length: 7 }, (_, i) => owned(i + 1, (i + 1) * 60));
  const { harness, paths, text } = await accountHarness(t, {
    fetchPrices: flatPrices, renderValueCard: null,
  }, () => libraryReply(games));
  await text('绑定 42');
  const before = fs.readFileSync(paths.dataPath);
  const { messages } = await harness.command('/steam 估价', alice);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].elements.map(e => e.type), ['image']);
  const { path: file } = messages[0].elements[0].attrs;
  assert.equal(path.dirname(file), paths.rendersDir);
  assert.match(path.basename(file), /^value-.*\.png$/);
  const png = fs.readFileSync(file);
  assert.equal(detectImageMime(png), 'image/png');
  assert.equal(png.readUInt32BE(16), VALUE_CARD_WIDTH * 2);
  assert.ok(png.readUInt32BE(20) > 1800);
  assert.equal(png.toString('ascii', -8 + png.length, png.length - 4), 'IEND');
  assert.deepEqual(fs.readFileSync(paths.dataPath), before);
});

test('估价 batches app-only metadata, validates cover paths and reuses thumbnails and verified free status', async t => {
  const requests = [], images = [], summaryIds = [];
  const avatar = 'https://avatars.steamstatic.com/fixture.jpg';
  const input = [owned(1, 90), { ...owned(2, 60), name: '<script>bad()</script>' }, owned(3, 10), owned(4, 2)];
  const { value } = await accountHarness(t, {
    fetchSummaries: async url => {
      summaryIds.push(batchIds(url));
      return summariesResponse([player(sid(42), { personaname: 'A <B>', avatarfull: avatar })]);
    },
    fetchPrices: async () => JSON.stringify({ 1: offer(123450, 61725), 2: { success: true, data: [] },
      3: { success: true, data: [] }, 4: offer(0) }),
    fetchStoreItems: async url => {
      requests.push(new URL(url));
      return storeItems(
        storeItem(1, { name: '游戏中文版', assets: { small_capsule: 'capsule_231x87_schinese.jpg' } }),
        storeItem(2, { is_free: true, assets: { small_capsule: 'https://bad.invalid/icon.png' } }),
        storeItem(3, { id: 22, is_free: true, name: '错误匹配' }), storeItem(5, { name: '无关游戏' })
      );
    },
    fetchImageBuffer: async url => { images.push(url); return TINY_PNG; },
  }, () => libraryReply(input));
  const data = await value('估价 42');
  assert.deepEqual(summaryIds, [[sid(42)]]);
  assert.equal(data.steamName, 'A <B>');
  assert.match(data.avatarDataUri, /^data:image\/png;/);
  assert.deepEqual([data.paid, data.free, data.unpriced], [1, 2, 1]);
  assert.equal(data.expensive.length, 1);
  assert.equal(data.expensive[0].name, '游戏中文版');
  assert.match(data.expensive[0].gameImageDataUri, /^data:image\/png;/);
  assert.ok(images.includes(avatar));
  assert.ok(images.includes('https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1/capsule_231x87_schinese.jpg'));
  assert.equal(images.length, 5);
  assert.ok(images.every(url => new URL(url).hostname.endsWith('.steamstatic.com')));
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.origin + request.pathname, 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/');
  assert.doesNotMatch(request.href, /alice|steamid|7656119|script/i);
  assert.deepEqual(JSON.parse(request.searchParams.get('input_json')).ids.map(row => row.appid), [1, 2, 3, 4]);
  const html = buildValueCardHtml(data);
  assert.match(html, /A &lt;B&gt;/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /¥1,234\.50/);
  assert.doesNotMatch(html, /<script>|错误匹配|无关游戏|bad.invalid/);
  const cached = await value('worth 42');
  assert.equal(cached.free, 2);
  assert.deepEqual(JSON.parse(requests[1].searchParams.get('input_json')).ids, [{ appid: 3 }, { appid: 4 }]);
  assert.equal(images.length, 5);
});

const snapshotAvatar = 'https://avatars.steamstatic.com/snapshot.jpg';
const liveAvatar = 'https://avatars.steamstatic.com/live.jpg';
const tinyAvatar = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

function writeValueSnapshots(paths) {
  fs.writeFileSync(paths.statePath, JSON.stringify({ snapshots: {
    alice: { steamId64: sid(11), steamName: 'Wrong account', avatarUrl: liveAvatar },
    'alt:alice:42': { steamId64: sid(42), steamName: 'Cached player', avatarUrl: snapshotAvatar },
  } }));
}

test('估价 recovers the exact SteamID snapshot and disk avatar after failed, missing or timed-out summaries', async t => {
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const requests = [];
  let stalledSignal;
  const replies = [() => { throw Error('offline'); }, () => summariesResponse([player(sid(11))]),
    signal => { stalledSignal = signal; return new Promise(() => {}); }];
  const { value, paths } = await accountHarness(t, {
    fetchPrices: flatPrices, valueProfileTimeoutMs: 300,
    fetchSummaries: (_, { signal }) => replies.shift()(signal),
    fetchImageBuffer: async url => { requests.push(url); throw Error('offline'); },
  }, () => libraryReply([owned(1)]));
  writeValueSnapshots(paths);
  const before = fs.readFileSync(paths.statePath);
  const cache = createImageCache({ cacheDir: paths.cacheDir, fetchBuffer: async () => TINY_PNG });
  await cache.getAvatarDataUri(snapshotAvatar);
  for (let i = 0; i < 3; i++) {
    const card = await value('估价 42');
    assert.equal(card.steamName, 'Cached player');
    assert.equal(card.avatarDataUri, tinyAvatar);
    assert.equal(card.groupName, '');
  }
  assert.equal(stalledSignal.aborted, true);
  assert.ok(requests.every(url => !url.startsWith('https://avatars.')));
  assert.deepEqual(fs.readFileSync(paths.statePath), before);
});

test('估价 prefers each usable live field independently and never borrows another SteamID snapshot', async t => {
  const avatars = [];
  const replies = [player(sid(42), { personaname: 'New player' }),
    player(sid(42), { communityvisibilitystate: 1, personaname: '', avatarfull: liveAvatar })];
  const { value, paths } = await accountHarness(t, {
    fetchPrices: flatPrices, fetchSummaries: () => summariesResponse(replies.splice(0, 1)),
    fetchImageBuffer: async url => { if (url.startsWith('https://avatars.')) avatars.push(url); return TINY_PNG; },
  }, () => libraryReply([owned(1)]));
  writeValueSnapshots(paths);
  assert.equal((await value('估价 42')).steamName, 'New player');
  assert.equal((await value('估价 42')).steamName, 'Cached player');
  const unknown = await value('估价 99');
  assert.ok(!unknown.steamName && !unknown.avatarDataUri);
  assert.deepEqual(avatars, [snapshotAvatar, liveAvatar]);
});

test('估价 retains the live name when avatar loading rejects or ignores its deadline', async t => {
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const attempts = [];
  const { value, paths } = await accountHarness(t, {
    fetchPrices: flatPrices, valueProfileTimeoutMs: 100,
    fetchSummaries: () => summariesResponse([player(sid(42), { personaname: 'Live player', avatarfull: liveAvatar })]),
    imageCache: {
      getGameCapsuleDataUri: () => null,
      async getAvatarDataUri(url, { signal }) {
        attempts.push(signal);
        if (attempts.length === 1) throw Error('offline');
        return new Promise(() => {});
      },
    },
  }, () => libraryReply([owned(1)]));
  fs.writeFileSync(paths.statePath, '{broken');
  for (let i = 0; i < 2; i++) {
    const card = await value('估价 42');
    assert.equal(card.steamName, 'Live player');
    assert.ok(!card.avatarDataUri);
  }
  assert.equal(attempts[1].aborted, true);
});

test('估价 tries a distinct snapshot avatar if the live image is unavailable, without replacing the name', async t => {
  const avatars = [];
  const { value, paths } = await accountHarness(t, {
    fetchPrices: flatPrices,
    fetchSummaries: () => summariesResponse([player(sid(42), { personaname: 'Live player', avatarfull: liveAvatar })]),
    fetchImageBuffer: async url => {
      if (url.startsWith('https://avatars.')) avatars.push(url);
      if (url === liveAvatar) throw Error('missing image');
      return TINY_PNG;
    },
  }, () => libraryReply([owned(1)]));
  writeValueSnapshots(paths);
  const card = await value('估价 42');
  assert.equal(card.steamName, 'Live player');
  assert.equal(card.avatarDataUri, tinyAvatar);
  assert.deepEqual(avatars, [liveAvatar, snapshotAvatar]);
});

test('估价 accepts live profiles slower than 2.2 seconds and uses the new avatar and name', async t => {
  const avatars = [];
  const { value, paths } = await accountHarness(t, {
    fetchPrices: flatPrices, fetchSummaries: async () => {
      await new Promise(resolve => setTimeout(resolve, 2300));
      return summariesResponse([player(sid(42), { personaname: 'New player', avatarfull: liveAvatar })]);
    },
    fetchImageBuffer: async url => { if (url.startsWith('https://avatars.')) avatars.push(url); return TINY_PNG; },
  }, () => libraryReply([owned(1)]));
  writeValueSnapshots(paths);
  const card = await value('估价 42');
  assert.equal(card.steamName, 'New player');
  assert.equal(card.avatarDataUri, tinyAvatar);
  assert.deepEqual(avatars, [liveAvatar]);
});

test('估价 handles free-only and no-playtime libraries, partial results, unavailable art and long names', async t => {
  const { value } = await accountHarness(t, {
    fetchImageBuffer: async () => { throw new Error('offline'); },
    fetchStoreItems: async () => storeItems(storeItem(9, { is_free: true })),
    fetchPrices: async () => JSON.stringify({ 9: { success: true, data: [] } }),
  }, () => libraryReply([owned(9), owned(9)]));
  const free = await value('估价 42');
  assert.deepEqual([free.total, free.free, free.unpriced, free.initial, free.final], [1, 1, 0, 0, 0]);
  const empty = buildValueCardHtml(free);
  assert.match(empty, /游戏列表不完整/);
  assert.match(empty, /暂无可用的付费游戏标价/);
  assert.match(empty, /暂无可见的游玩时长/);
  assert.match(empty, /0 分钟/);
  const stalled = await accountHarness(t, {
    fetchPrices: flatPrices, storeItemsTimeoutMs: 15, fetchStoreItems: () => new Promise(() => {}),
    coverTimeoutMs: 15, fetchImageBuffer: () => new Promise(() => {}),
  }, () => libraryReply([{ ...owned(11, 15), name: '游\n戏\u202e' + '超长标题'.repeat(100) }]));
  const timer = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(timer));
  const report = await stalled.value('估价 42');
  assert.equal(report.initial, 100);
  const html = buildValueCardHtml(report);
  assert.doesNotMatch(html, /<img |\u202e/);
  assert.match(html, /游 戏 超长标题.*…/);
  assert.match(html, /过长名称已用省略号标示/);
  assert.match(html, /class="thumb"><svg/);
});

test('估价 timeout, renderer failure and invalid PNG give only a short error, never a text report', async t => {
  let mode = 0;
  const { command, paths } = await accountHarness(t, {
    fetchPrices: flatPrices, valueRenderTimeoutMs: 25,
    renderValueCard: async () => {
      if (mode === 0) throw new Error('internal failure');
      if (mode === 1) return { png: Buffer.from('invalid') };
      return new Promise(() => {});
    },
  }, () => libraryReply([owned(42, 60)]));
  const timer = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(timer));
  for (mode of [0, 1, 2]) {
    const result = await command('估价 42');
    assert.deepEqual(result.elements.map(e => e.type), ['text']);
    assert.equal(result.text, 'Steam 估价图片生成失败，请稍后再试。');
    assert.ok(!fs.existsSync(paths.rendersDir));
  }
});

test('估价 checks the selected binding again after rendering, including when rendering fails', async t => {
  for (const fail of [false, true]) {
    const { paths, text } = await accountHarness(t, {
      fetchPrices: flatPrices,
      renderValueCard: async () => {
        writeList(paths, []);
        if (fail) throw new Error('failed');
        return { png: TINY_PNG };
      },
    }, () => libraryReply([owned(42, 60)]));
    await text('alt 222');
    assert.match(await text('估价 小号'), /绑定信息已更新/);
    assert.ok(!fs.existsSync(paths.rendersDir));
  }
});

// Offline gateway fixtures. Only synthetic product IDs enter the requests.
const itadId = id => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
const itadMap = keys => Object.fromEntries(keys.map(key => [key, itadId(key.slice(4))]));
const cn = amountInt => ({ currency: 'CNY', amountInt });
const quote = (id, initial = 1234, final = 617, low = 500, all = 99) => ({
  id, historyLow: { all: cn(all) },
  deals: [{ shop: { id: 61 }, regular: cn(initial), price: cn(final), storeLow: cn(low) }],
});
const mappingPath = '/g/itad/lookup/id/shop/61/v1';
const pricesPath = '/g/itad/games/prices/v3?country=CN&shops=61';
function gatewayFixture(respond) {
  const requests = [];
  async function fetchItad(url, options) {
    const target = new URL(url);
    const path = target.pathname + target.search;
    const body = options.body && JSON.parse(options.body);
    requests.push({ path, body, url: String(url), options });
    const result = await respond(path, body);
    return result instanceof Response ? result : Response.json(result);
  }
  return { requests, fetchItad };
}

test('ITAD primary maps 401 games in 200-ID batches, prices without Steam fallback and reuses fresh CNY cache', async t => {
  const games = Array.from({ length: 401 }, (_, i) => owned(i + 1, i + 20));
  let fallback = 0, clock = 100_000;
  const { fetchItad, requests } = gatewayFixture((path, ids) => path === mappingPath ? itadMap(ids) :
    ids.map(id => quote(id, 1255, 1001, 355, 22)).reverse());
  const config = { now: () => clock, fetchItad, fetchPrices: () => { fallback++; return '{}'; } };
  const first = await accountHarness(t, config, () => libraryReply(games));
  const card = await first.value('估价 42');
  assert.deepEqual([card.initial, card.final, card.steamLow, card.lowCount, card.paid], [503255, 401401, 142355, 401, 401]);
  assert.equal(fallback, 0);
  assert.deepEqual(card.notices, []);
  for (const target of [mappingPath, pricesPath]) {
    const batches = requests.filter(r => r.path === target).map(r => r.body);
    assert.deepEqual(batches.map(b => b.length), [200, 200, 1]);
    const expected = games.map(g => target === mappingPath ? `app/${g.appid}` : itadId(g.appid));
    assert.deepEqual(batches.flat(), expected);
  }
  for (const { path, url, options } of requests) {
    assert.equal(url, (process.env.LXBOT_SECRET_GATEWAY || 'http://127.0.0.1:1081') + path);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.doesNotMatch(JSON.stringify(options), /key|7656119|游戏|alice|steamid|playtime/i);
  }
  const saved = fs.readFileSync(first.cache, 'utf8');
  assert.doesNotMatch(saved, /7656119|游戏|alice|playtime|steamid|gateway|http:|app\//i);
  assert.deepEqual(JSON.parse(saved)['1'], { source: 'itad', at: clock,
    price: { initial: 1255, final: 1001, steamLow: 355, allLow: 22 } });
  const html = buildValueCardHtml(card);
  assert.match(html, /国区原价合计.*¥5,032<small>\.55.*折后现价合计.*¥4,014<small>\.01.*Steam 史低合计.*¥1,423<small>\.55/);
  assert.match(html, /已计价 401 款.*查到史低 401 款/);
  assert.match(html, /IsThereAnyDeal/);
  const second = await accountHarness(t, { ...config, ...first.paths }, () => libraryReply(games));
  clock += 86_399_999;
  assert.equal((await second.value('worth 55')).steamLow, card.steamLow);
  assert.equal(requests.length, 6);
  clock++;
  assert.equal((await second.value('value 55')).steamLow, card.steamLow);
  assert.equal(requests.length, 12);
  assert.equal(fallback, 0);
});

test('ITAD sparse mapping, invalid currency, wrong shop and absent quotes fall back only for missing apps', async t => {
  const fallback = [];
  const { fetchItad, requests } = gatewayFixture((path, keys) => {
    if (path === mappingPath) return { ...itadMap(keys), 'app/2': null, 'app/3': 'bad', 'app/9': itadId(1) };
    const usd = quote(itadId(4)); usd.deals[0].price.currency = 'USD';
    const gog = quote(itadId(5)); gog.deals[0].shop.id = 35;
    const missingLow = quote(itadId(6), 1500, 900); missingLow.deals[0].storeLow.currency = 'EUR';
    return [missingLow, gog, usd, quote(itadId(8), 0, 0, 2000), quote(itadId(1), 3100, 0, 0), quote(itadId(99))];
  });
  const { value, cache } = await accountHarness(t, { fetchItad, fetchPrices: url => {
    fallback.push(...storeIds(url)); return flatPrices(url);
  } }, () => libraryReply(Array.from({ length: 9 }, (_, i) => owned(i + 1, 30))));
  const data = await value('估价 42');
  assert.deepEqual(fallback, ['2','3','4','5','7']);
  assert.deepEqual(requests[1].body, [1,4,5,6,7,8].map(itadId));
  assert.deepEqual([data.paid, data.free, data.initial, data.final], [8, 1, 8200, 1400]);
  assert.deepEqual([data.steamLow, data.lowCount], [500, 3]);
  const prices = JSON.parse(fs.readFileSync(cache));
  assert.equal(prices['4'].price.steamLow, 500);
  assert.equal(prices['5'].price.steamLow, null);
  assert.equal(prices['6'].price.steamLow, null);
  assert.equal(prices['6'].price.allLow, 99);
  assert.match(buildValueCardHtml(data), /已计价 8 款.*查到史低 3 款/);
});

test('ITAD gateway failure for one price batch preserves successful batches, zero lows and exact fallback IDs', async t => {
  const fallback = [];
  const { fetchItad } = gatewayFixture((path, ids) => {
    if (path === mappingPath) return itadMap(ids);
    if (ids[0] === itadId(201)) return new Response('temporary', { status: 502 });
    return ids.map(id => quote(id, 500, 300, 0));
  });
  const { value } = await accountHarness(t, { fetchItad, fetchPrices: url => {
    fallback.push(storeIds(url)); return flatPrices(url);
  } }, () => libraryReply(Array.from({ length: 237 }, (_, i) => owned(i + 1))));
  const result = await value('估价 123');
  assert.deepEqual(fallback.map(batch => batch.length), [35, 2]);
  assert.deepEqual(fallback.flat(), Array.from({ length: 37 }, (_, i) => String(i + 201)));
  assert.deepEqual([result.initial, result.final, result.steamLow, result.lowCount], [103700, 63700, 0, 200]);
  assert.match(buildValueCardHtml(result), /Steam 史低合计.*¥0<small>\.00/);
});

test('legacy prices survive ITAD timeouts, upgrade in place and never create fictitious lows', async t => {
  let stalled = true;
  const fallback = [], clock = 500_000;
  const { fetchItad, requests } = gatewayFixture((path, keys) => {
    if (stalled) return new Promise(() => {});
    return path === mappingPath ? itadMap(keys) : keys.map(id => quote(id));
  });
  const { value, cache } = await accountHarness(t, { now: () => clock, itadBudgetMs: 35, fetchItad,
    fetchPrices: url => { fallback.push(...storeIds(url)); return flatPrices(url); } },
    () => libraryReply([owned(1), owned(2), owned(3)]));
  fs.writeFileSync(cache, JSON.stringify({ 1: { at: 499_990, price: { initial: 1000, final: 800 } }, 2: { at: 10, price: null } }));
  const timer = setTimeout(() => {}, 1000); t.after(() => clearTimeout(timer));
  const first = await value('估价 1');
  assert.deepEqual([first.initial, first.final, first.steamLow, first.lowCount], [1100, 900, null, 0]);
  assert.deepEqual(fallback, ['3']);
  assert.match(buildValueCardHtml(first), /Steam 史低合计.*暂无数据/);
  assert.ok(requests[0].options.signal.aborted);
  stalled = false;
  const updated = await value('估价 1');
  assert.deepEqual(requests[1].body, ['app/1','app/2']);
  assert.deepEqual([updated.initial, updated.final, updated.lowCount, updated.steamLow], [2568, 1334, 2, 1000]);
  assert.equal(JSON.parse(fs.readFileSync(cache))['2'].price.steamLow, 500);
  await value('估价 1');
  assert.equal(requests.length, 3);
  assert.deepEqual(fallback, ['3']);
});

test('ITAD 查价 and price support AppIDs, localized searches and multiword names, distinguish store and all-time lows', async t => {
  const fallback = [];
  const { fetchItad, requests } = gatewayFixture((path, ids) => {
    if (path.startsWith('/g/itad/games/lookup/v1')) return { found: true, game: { title: 'Test Game', id: itadId(42) } };
    if (path.includes(encodeURIComponent('空洞骑士'))) return [{ id: itadId(51), title: 'Hollow Knight' }];
    if (path.startsWith('/g/itad/games/search/v1')) return [{ id: itadId(23), title: 'Test Game: Extras' }, { id: itadId(42), title: 'Test Game' }];
    if (path === '/g/itad/lookup/shop/61/id/v1' && ids[0] === itadId(51)) return { [itadId(51)]: ['app/367520'] };
    if (path === '/g/itad/lookup/shop/61/id/v1') return { [itadId(42)]: ['sub/100', 'app/42'] };
    if (path === pricesPath) return ids.map(id => quote(id));
  });
  const { text } = await accountHarness(t, { fetchItad, fetchPrices: url => { fallback.push(url); return '{}'; } });
  assert.match(await text('帮助'), /查价.*price/);
  assert.match(await text('查价'), /用法/);
  assert.match(await text('查价 9999999999999'), /用法/);
  assert.equal(requests.length, 0);
  const result = await text('PRICE Test Game');
  assert.match(result, /Test Game · AppID 42\nSteam 国区原价 ¥12\.34 · 现价 ¥6\.17（−50%）\nSteam 史低 ¥5\.00 · 全平台史低 ¥0\.99/);
  assert.equal(requests[0].path, '/g/itad/games/search/v1?title=Test%20Game&results=5');
  assert.equal(requests[0].options.method, 'GET');
  assert.deepEqual(requests[1].body, [itadId(42)]);
  assert.deepEqual(requests[2].body, [itadId(42)]);
  assert.equal(await text('查价 42'), result);
  assert.equal(requests[3].path, '/g/itad/games/lookup/v1?appid=42');
  assert.match(await text('查价 空洞骑士'), /AppID 367520/);
  assert.equal(requests[4].path, `/g/itad/games/search/v1?title=${encodeURIComponent('空洞骑士')}&results=5`);
  assert.deepEqual(fallback, []);
});

test('localized title lookup only uses store search for identification, gateway outages fall back without invented prices', async t => {
  const fallback = [];
  const { fetchItad, requests } = gatewayFixture((path, ids) => {
    if (path.includes('/games/search/')) return [];
    if (path.includes('appid=15')) return new Response('gateway detail', { status: 429 });
    return path === mappingPath ? itadMap(ids) : ids.map(id => quote(id));
  });
  const { text } = await accountHarness(t, { fetchItad, fetchSearch: url => JSON.stringify({
    items: new URL(url).searchParams.get('term') === '测试标题' ? [{ type: 'app', id: 1, name: '测试标题', price: cn(999) }] : [],
  }), fetchPrices: url => { fallback.push(...storeIds(url)); return flatPrices(url); } });
  assert.match(await text('查价 测试标题'), /测试标题.*AppID 1[\s\S]*¥6\.17/);
  assert.deepEqual(requests[1].body, ['app/1']);
  assert.deepEqual(fallback, []);
  assert.match(await text('查价 nonexistent'), /暂未找到/);
  const single = await text('查价 15');
  assert.match(single, /AppID 15[\s\S]*现价 ¥1\.00（无折扣）[\s\S]*Steam 史低 暂无数据 · 全平台史低 暂无数据/);
  assert.doesNotMatch(single, /gateway detail/);
  assert.deepEqual(fallback, ['15']);
});

test('估价 caches a full batch of Steam success:false after empty ITAD quotes and lets StoreBrowse identify free games', async t => {
  const start = 5_000, fallback = [];
  let clock = start;
  const { fetchItad, requests } = gatewayFixture((path, ids) => path === mappingPath ? itadMap(ids) :
    ids.map(id => ({ id, deals: [] })));
  const service = () => libraryReply([owned(1, 60), owned(2)]);
  const config = { now: () => clock, fetchItad,
    fetchPrices: url => {
      fallback.push(storeIds(url));
      return JSON.stringify({ 1: { success: false }, 2: { success: false } });
    },
    fetchStoreItems: () => storeItems(storeItem(2, { is_free: true })),
  };
  const first = await accountHarness(t, config, service);
  const card = await first.value('估价 42');
  assert.deepEqual([card.paid, card.unpriced, card.free, card.initial, card.notices], [0, 1, 1, null, []]);
  assert.equal(card.longest[0].price, null);
  const html = buildValueCardHtml(card);
  assert.match(html, /免费 1.*未定价 1/);
  assert.doesNotMatch(html, /部分游戏未返回有效国区价格|Steam 商店返回异常/);
  const row = { source: 'steam', at: start, price: null };
  assert.deepEqual(JSON.parse(fs.readFileSync(first.cache)), { 1: row, 2: row });
  const second = await accountHarness(t, { ...config, ...first.paths }, service);
  clock += 900_000 - 1;
  assert.deepEqual((await second.value('估价 43')).notices, []);
  assert.deepEqual(requests.map(r => r.path), [mappingPath, pricesPath]);
  clock++;
  assert.equal((await second.value('估价 43')).unpriced, 1);
  assert.equal(requests.length, 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(first.cache))['1'], { ...row, checkedAt: clock });
  assert.deepEqual(fallback, [['1', '2']]);
  clock = start + 86_400_000;
  assert.deepEqual((await second.value('估价 43')).notices, []);
  assert.deepEqual(fallback, [['1', '2'], ['1', '2']]);
});

test('Steam fallback cache retries ITAD after cooldown and retains its original expiry', async t => {
  let clock = 5_000, recovered = false, fallback = 0;
  const { fetchItad, requests } = gatewayFixture((path, ids) => {
    if (!recovered) return new Response('unavailable', { status: 503 });
    return path === mappingPath ? itadMap(ids) : ids.map(id => quote(id));
  });
  const { value, cache } = await accountHarness(t, { now: () => clock, fetchItad,
    fetchPrices: url => { fallback++; return flatPrices(url); } }, () => libraryReply([owned(55)]));
  assert.equal((await value('估价 1')).initial, 100);
  clock += 900_000;
  assert.equal((await value('估价 1')).initial, 100);
  assert.equal(JSON.parse(fs.readFileSync(cache))['55'].at, 5000);
  assert.equal((await value('估价 1')).steamLow, null);
  assert.equal(requests.length, 2);
  recovered = true; clock += 900_000;
  assert.equal((await value('估价 1')).steamLow, 500);
  assert.equal(fallback, 1);
});

test('估价 tries independently hashed Steam headers, then legacy art, without following external paths', async t => {
  const small = 'a'.repeat(40) + '/capsule_231x87_schinese.jpg';
  const header = 'b'.repeat(40) + '/header_schinese.jpg';
  const images = [];
  const { value } = await accountHarness(t, {
    fetchPrices: flatPrices,
    fetchStoreItems: () => storeItems(
      storeItem(1, { assets: { small_capsule: small, header } }),
      storeItem(2, { assets: { small_capsule: '../1/' + small, header: 'https://bad.invalid/header.jpg' } }),
      storeItem(3, { assets: { small_capsule: small, header: header + '?x' } }),
      storeItem(4, { assets: { header } }),
    ),
    fetchImageBuffer: async (url, opts) => {
      images.push([url, opts.followRedirects]);
      if (url.endsWith(small)) return Buffer.from('<html>not a picture</html>');
      return TINY_PNG;
    },
  }, () => libraryReply([owned(1, 5), owned(2), owned(3), owned(4)]));
  const report = await value('估价 42');
  const modern = 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/';
  const legacy = id => `https://cdn.fastly.steamstatic.com/steam/apps/${id}/capsule_231x87.jpg`;
  assert.deepEqual(images.map(([url]) => url).sort(), [modern + '1/' + small, modern + '1/' + header,
    legacy(2), modern + '3/' + small, legacy(3), modern + '4/' + header].sort());
  assert.ok(images.every(([, follow]) => follow === false));
  assert.equal(report.initial, 400);
  for (const g of [...report.expensive, ...report.longest]) assert.match(g.gameImageDataUri, /^data:image\/png;/);
});

test('估价 warms ten ranked games, keeps even queued stale thumbnails on timeout and retries after recovery', async t => {
  const games = Array.from({ length: 10 }, (_, i) => owned(i + 1, i * 30));
  const images = [];
  let now = Date.now(), stall = false;
  const { value } = await accountHarness(t, {
    now: () => now, fetchPrices: flatPrices, coverTimeoutMs: 60,
    fetchStoreItems: () => storeItems(...games.map(({ appid }) => storeItem(appid,
      { assets: { small_capsule: 'c'.repeat(40) + '/capsule_231x87.jpg' } }))),
    fetchImageBuffer: async (url, { signal }) => {
      images.push(url);
      if (stall) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      return TINY_PNG;
    },
  }, () => libraryReply(games));
  const check = async () => {
    const report = await value('估价 42');
    assert.equal(report.initial, 1000);
    assert.equal([...report.expensive, ...report.longest].filter(g => g.gameImageDataUri).length, 10);
  };
  await check();
  await check();
  assert.equal(images.length, 10);
  now += GAME_IMAGE_TTL_MS + 1;
  stall = true;
  const timer = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(timer));
  await check();
  assert.equal(images.length, 15); // Five workers time out; last five never run.
  stall = false;
  await check();
  assert.equal(images.length, 25); // No negative caching or TTL extension on timeout.
});

test('估价 rechecks assets for a newly ranked app after free-only metadata, preserving free count', async t => {
  const all = Array.from({ length: 36 }, (_, i) => owned(i + 1));
  let games = all;
  const requests = [], images = [];
  const { value } = await accountHarness(t, {
    fetchPrices: url => JSON.stringify(Object.fromEntries(storeIds(url).map(id => [id, { success: false }]))),
    fetchStoreItems: url => {
      const { ids, data_request } = JSON.parse(new URL(url).searchParams.get('input_json'));
      requests.push([ids.length, data_request.include_assets]);
      return storeItems(...ids.map(({ appid }) => storeItem(appid, { is_free: true,
        assets: data_request.include_assets ? { small_capsule: 'capsule_231x87_schinese.jpg' } : undefined })));
    },
    fetchImageBuffer: async url => { images.push(url); return TINY_PNG; },
  }, () => libraryReply(games));
  assert.equal((await value('估价 42')).free, 36);
  games = [owned(36, 12)];
  const report = await value('估价 43');
  assert.deepEqual(requests, [[35, true], [1, false], [1, true]]);
  assert.equal(report.free, 1);
  assert.deepEqual(images, ['https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/36/capsule_231x87_schinese.jpg']);
});
