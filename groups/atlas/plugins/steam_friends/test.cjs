"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createTestContext, createPluginContext } = require("@lxbot/plugin-sdk");

const plugin = require("./main.cjs");
// Original Community-only fixtures never make a network request. New tests
// inject a gateway transport and exercise the real Web API dispatch path.
const steamPlugin = { ...plugin, apply: (ctx, config) => plugin.apply(ctx, { fetchSummaries: null, ...config }) };
test("incoming Steam invitations are accepted silently with broadcasts off and rescheduled before failure", async t => {
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  let calls = 0;
  await harness.load({
    name: "invitation_fixture",
    apply(ctx) {
      ctx.set("steam", {
        async call(method) {
          assert.equal(method, "Friends.AcceptNext");
          calls++;
          if (calls === 2) throw new Error("not_online");
          return { accepted: calls === 1 };
        },
      });
    },
  });
  await harness.load(steamPlugin, makeTmpPaths(t));
  const wake = (scene = "group") => harness.wake("steam-invitations", {}, { plugin: "steam_friends", scene });
  await wake("dm");
  assert.equal(calls, 0);
  assert.equal((await wake()).messages.length, 0);
  assert.equal(harness.wakes.length, 2);
  await assert.rejects(wake(), /not_online/);
  assert.equal(harness.wakes.length, 3);
  assert.equal((await wake()).messages.length, 0);
  assert.equal(calls, 3);
  assert.equal(harness.wakes.length, 4);
  assert.ok(harness.wakes.every(item => item.key === "steam-invitations"));
});
const { createTitleResolver, displayName, displayEvent, displayCapsule, localizedCovers } = require("./game_titles.cjs");
const { appIdFromUrl, normalizeAppId } = require("./steam_profile.cjs");

function storeReply(id, name, steam_appid = Number(id)) {
  return JSON.stringify({ [id]: { success: true, data: { steam_appid, name } } });
}

async function storeFixture(url) {
  const id = new URL(url).searchParams.get("appids");
  const names = { 570: "Dota 2", 730: "Counter-Strike 2", 367520: "Hollow Knight",
    1245620: "艾尔登法环", 2358720: "黑神话：悟空", 42: "Steam Test Game" };
  return storeReply(id, names[id]);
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
  assert.equal(harness.hasMiddleware(), true);
  const ordinary = await harness.message("正常群聊");
  assert.equal(ordinary.passthrough, true);
  assert.equal(ordinary.messages.length, 0);
  assert.equal(ordinary.backgroundCount, 0);
  assert.equal(harness.wakes.length, 0);

  const emptyRes = await harness.command("/steam");
  assert.equal(emptyRes.matched, true);
  assert.match(emptyRes.messages[0].text, /还没有人登记/);

  const helpRes = await harness.command("/steam 帮助");
  const helpLines = helpRes.messages[0].text.split("\n");
  assert.match(helpRes.messages[0].text, /列表.*好友短链.*s\.team\/p\//);
  assert.match(helpRes.messages[0].text, /查 .*数字好友码/);
  assert.ok(helpLines.length <= 15, `help has too many lines: ${helpLines.length}`);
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

  const harness = await createTestContext();
  t.after(() => harness.dispose());
  await harness.load(steamPlugin, {
    dataPath,
    statePath,
    cacheDir,
    rendersDir,
    now: () => nowMs,
    fetchStore: storeFixture,
    fetchImageBuffer: async () => TINY_PNG,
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
  assert.match(onRes.messages[0].text, /已开启/);
  assert.equal(harness.wakes.length, 1);
  assert.equal(harness.wakes[0].type, "schedule");
  assert.equal(harness.wakes[0].key, "steam-poll");

  // Poll 1 (baseline): silent, stores gameImageUrl in snapshot
  nowMs += 180_000;
  const poll1 = await harness.wake("steam-poll");
  assert.equal(poll1.messages.length, 0);
  const state1 = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(
    state1.snapshots.u3.gameImageUrl,
    "https://shared.fastly.steamstatic.com/apps/367520/capsule_231x87.jpg"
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

  const poll2 = await harness.wake("steam-poll");
  assert.equal(poll2.messages.length, 1);
  assert.equal(poll2.messages[0].elements[0].type, "image");
  const notifyImgPath = poll2.messages[0].elements[0].attrs.path;
  assert.ok(notifyImgPath.startsWith(rendersDir));
  assert.equal(fs.existsSync(notifyImgPath), true);

  assert.equal(notifyCalls.length, 1);
  assert.equal(notifyCalls[0].events.length, 3);
  const byUser = Object.fromEntries(notifyCalls[0].events.map((e) => [e.userId, e]));
  assert.equal(byUser.u1.kind, "switch");
  assert.equal(byUser.u1.prevGame, "刀塔2");
  assert.equal(byUser.u1.gameName, "反恐精英2");
  assert.equal(byUser.u1.duration, "25 分钟");
  assert.equal(byUser.u2.kind, "start");
  assert.equal(byUser.u2.gameName, "艾尔登法环");
  assert.equal(byUser.u3.kind, "stop");
  assert.equal(byUser.u3.prevGame, "空洞骑士");
  assert.equal(byUser.u3.duration, "25 分钟");
  // Stop event preserved previous game cover!
  assert.ok(byUser.u3.gameImageDataUri.startsWith("data:image/png;base64,"));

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
  const poll3 = await harness.wake("steam-poll");
  assert.equal(poll3.messages.length, 1);
  assert.match(poll3.messages[0].text, /💤 群友B（Beta） 不玩 艾尔登法环 了（本次游玩 40 分钟）/);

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

  const runWake = () =>
    runtime.dispatchWake({
      runId: `wake-${Date.now()}-${Math.random()}`,
      plugin: "steam_friends",
      event: { key: "steam-poll", scheduledAt: new Date(nowMs).toISOString(), payload: { poll: true } },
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

  // 2. Partial timeout (u1 fast, u2 hangs) -> poll completes promptly via pollTimeoutMs,
  //    u1 transition is broadcast & saved, u2 snapshot preserved without false stop alert, wake renewed!
  wakes.length = 0;
  nowMs += 180_000;
  mode = "partial-timeout";
  const tStart = Date.now();
  await runWake();
  const elapsed = Date.now() - tStart;
  assert.ok(elapsed < 1000, `poll should finish quickly on pollTimeoutMs, took ${elapsed}ms`);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].type, "schedule");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].elements[0].type, "image");
  const stateAfterPartial = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(stateAfterPartial.snapshots.u1.gameName, "Balatro");
  assert.equal(stateAfterPartial.snapshots.u2.gameName, "Dota 2");

  // 3. Notify renderer hangs -> notifyRenderTimeoutMs triggers fallback to plain text, wake renewed!
  wakes.length = 0;
  sent.length = 0;
  nowMs += 180_000;
  mode = "hang-render";
  const tRenderStart = Date.now();
  await runWake();
  const renderElapsed = Date.now() - tRenderStart;
  assert.ok(renderElapsed < 1000, `render fallback should finish promptly, took ${renderElapsed}ms`);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].type, "schedule");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Slay the Spire/);

  // 4. An exception from session.send has unknown delivery.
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
    paths, time, wakes: [], sent: [], fetches: [], status: "in-game", game: "TestGame",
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
  if (steam) await runtime.loadPlugin({ name: "steam_fixture", scope: "global", revision }, steamProvider(steam));
  h.fork = await runtime.loadPlugin({ name: "steam_friends", scope: "conversation", revision }, steamPlugin, {
    ...paths,
    pollIntervalMs: INTERVAL, // existing three-minute transition fixtures
    now: () => time.now,
    renderStatusCard: async () => ({ png: TINY_PNG }),
    renderNotifyCard: async () => ({ png: TINY_PNG }),
    fetchImageBuffer: async () => TINY_PNG,
    fetchProfile: async (id) => {
      h.fetches.push(id);
      return { steamId64: id, status: h.status, gameName: h.game };
    },
    ...config,
  });
  let serial = 0;
  const data = (userId = "u1") => ({ conversationId: "qq:test:group:poll", scene: "group", sender: { userId, displayName: userId } });
  h.wake = (signal, payload = {}) => runtime.dispatchWake({
    runId: `tick-${++serial}`, plugin: "steam_friends", signal,
    event: { key: KEY, payload, scheduledAt: new Date(time.now).toISOString() }, sessionData: data("system"),
  });
  h.cmd = (rawArgs, userId) => runtime.dispatchCommand({
    runId: `cmd-${++serial}`, plugin: "steam_friends", command: "steam", rawArgs, sessionData: data(userId),
  });
  h.message = () => runtime.dispatchMiddleware({ dispatchId: `msg-${++serial}`, sessionData: data() });
  assert.equal(h.wakes.length, 0, "no unscoped wake on ready");
  const initDispatch = await h.message();
  assert.equal(initDispatch.consumed, false);
  assert.ok(initDispatch.outcomes.every(o => o.sentCount === 0 && !o.error));
  return h;
}

test("two hosts, duplicate wakes and reload preserve the same deadline and fetch only once", async (t) => {
  const a = await pollingHarness(t);
  assert.equal(a.wakes.length, 1);
  const first = a.wakes[0].payload;
  const b = await pollingHarness(t, { paths: a.paths, time: a.time, init: false });
  assert.equal(b.wakes.length, 0);
  assert.ok(a.wakes[0].dispatchId && a.wakes[0].bgId);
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
  assert.equal(a.state().poll.skipped, 2);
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
  assert.equal(h.wakes.length, count);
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
    assert.equal(h.last().rateLimited, profile.error ? 1 : 0);
    assert.deepEqual(h.state().snapshots.u1, old);
  }
  profile = { status: "private" };
  h.tick();
  await h.wake();
  assert.equal(h.state().snapshots.u1.onlineState, "private");
  profile = { status: "in-game", gameName: "AnotherGame" };
  h.tick();
  await h.wake();
  assert.equal(h.sent.length, 1);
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

test("a cancelled or lost timer cannot be resurrected by ordinary messages or same-version host reloads", async (t) => {
  const h = await pollingHarness(t);
  h.tick(3 * INTERVAL);
  const before = h.state();
  assert.equal((await h.message()).outcomes.length, 0);
  assert.equal(h.wakes.length, 1);
  const same = await pollingHarness(t, { time: h.time, paths: h.paths, init: false });
  assert.equal(same.wakes.length, 0);
  assert.deepEqual(same.state(), before);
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
  assert.match(notify, /正在玩[\s\S]+切换为[\s\S]+已退出/);
  assert.match(notify, /&lt;Old &amp; New&gt;/);
  assert.match(notify, /class="elapsed">· 玩了 1 小时 8 分钟/);
  assert.match(notify, /本次游玩 &lt;10 分钟/);
  assert.match(notify, /· 离线/);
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
  assert.match(html, /switch in-game[\s\S]+切换为.+雪原.+海岸.+玩了 5 分钟/);
  assert.match(html, /stop online[\s\S]+已退出.+在线.+港口.+本次游玩 1 小时/);
  assert.match(html, /stop offline[\s\S]+已退出.+离线.+草原/);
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

test("offline SDK delivers real PNGs for a status command and a merged wake without consuming transitions", async (t) => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  let now = Date.parse("2026-12-10T10:30:00Z");
  let changed = false;
  const storeImage = "https://shared.fastly.steamstatic.com/apps/42/capsule_231x87.jpg";
  await harness.load(steamPlugin, {
    ...paths, now: () => now,
    fetchStore: storeFixture,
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
    assert.ok(png.readUInt32BE(20) > 350);
  };
  await harness.command("/steam 76561198000000011", { userId: "demo-a", username: "甲" });
  await harness.command("/steam 76561198000000012", { userId: "demo-b", username: "乙" });
  await harness.command("/steam 播报 开");
  now += 180_000;
  assert.equal((await harness.wake("steam-poll")).messages.length, 0);
  const baseline = fs.readFileSync(paths.statePath, "utf8");
  changed = true;
  checkCard(await harness.command("/steam 状态"), "status-", STATUS_CARD_WIDTH);
  assert.equal(fs.readFileSync(paths.statePath, "utf8"), baseline);
  now += 180_000;
  checkCard(await harness.wake("steam-poll"), "notify-", NOTIFY_CARD_WIDTH);
  now += 180_000;
  assert.equal((await harness.wake("steam-poll")).messages.length, 0);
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

test("verified CN titles cover the supplied switch, legacy stop and non-Steam boundaries without a request", async () => {
  const calls = [];
  const titles = await createTitleResolver({ fetchStore: async url => calls.push(url) })([4150720, 2835570, null]);
  assert.deepEqual(calls, []);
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
  assert.equal(changed.messages[0], "🎮 Demo 玩了 6 分钟 恶魔轮盘 后，开始玩 酒鬼女神的酒诡 了");
  const event = displayEvent(changed.events[0], titles);
  const html = buildNotifyCardHtml({ events: [event] });
  assert.match(html, /酒鬼女神的酒诡/);
  assert.match(html, /刚退出 <bdi>恶魔轮盘<\/bdi>/);
  assert.match(html, /玩了 6 分钟/);
  assert.doesNotMatch(html, /Buckshot Roulette|Drunken Goddess Reflux/);
  assert.match(step({ status: "offline" }, changed.nextSnapshots.a).messages[0], /不玩 酒鬼女神的酒诡/);
  assert.match(step({ status: "online" }, { ...previous, gameImageUrl: null }).messages[0], /不玩 恶魔轮盘/);
  assert.equal(displayName(titles, "999", "Buckshot Roulette", false), "Buckshot Roulette");
  assert.equal(displayName(titles, "2835570", "Anything", false), "恶魔轮盘");
  assert.equal(displayName(titles, null, "Buckshot Roulette Demo", false), "Buckshot Roulette Demo");
  assert.match(step({ ...raw, isNonSteam: true }, previous).messages[0], /恶魔轮盘 后，开始玩 Drunken Goddess Reflux/);
  assert.match(step(raw, { ...previous, isNonSteam: true }).messages[0], /Buckshot Roulette 后，开始玩 酒鬼女神的酒诡/);
  assert.match(step({ status: "online" }, { ...previous, isNonSteam: true }).messages[0], /不玩 Buckshot Roulette/);
});

test("localized lookup checks IDs, prioritizes Steam, caches hits and misses and limits combined concurrency", async () => {
  let now = 10, active = 0, peak = 0;
  const calls = [];
  const resolve = createTitleResolver({ now: () => now, fetchStore: async url => {
    calls.push(url);
    peak = Math.max(peak, ++active);
    await new Promise(done => setTimeout(done, 5));
    active--;
    const id = new URL(url).searchParams.get("appids");
    const replies = {
      730: storeReply(730, "商店中文优先"), 367520: storeReply(367520, "Hollow Knight"),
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
  assert.deepEqual(names(a), { 730: "商店中文优先", 367520: "空洞骑士" });
  assert.deepEqual(names(b), { 730: "商店中文优先", 6: "原样保留：A & B" });
  assert.equal(displayName(a, "1", "Original A"), "Original A");
  assert.equal(displayName(b, "1", "Original B"), "Original B");
  await resolve([1, 2, 3, 4, 5, 6, 7, 730, 367520]);
  assert.equal(calls.length, 9);
  now += 60_001;
  await resolve([1, 2, 730]);
  assert.equal(calls.length, 10);
  now += 86_400_000;
  await resolve([1, 730]);
  assert.equal(calls.length, 12);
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
  const limited = createTitleResolver({ now: () => now, fetchStore: async () => { attempts++; throw new HttpStatusError(429); } });
  await limited([367520]);
  await limited([1, 2, 3]);
  assert.equal(attempts, 1);
  now += 60_001;
  await limited([1]);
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
  assert.equal(calls.length, 1);
  assert.match(calls[0], /appids=2358720&/);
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
    fetchProfile: async () => profile,
    fetchStore: async url => { requests.push(url); return storeFixture(url); },
    renderNotifyCard: async ({ events }) => { seen.push(events[0]); throw new Error("offline renderer"); },
  } });
  await h.wake();
  const startAt = h.time.now;
  assert.match(h.sent[0][0].attrs.content, /开始玩 黑神话：悟空/);
  assert.equal(h.state().snapshots.u1.gameName, profile.gameName);
  assert.equal(h.state().snapshots.u1.appId, "2358720");
  profile = { status: "in-game", gameName: "Black Myth: Wukong" };
  h.tick(); await h.wake();
  assert.equal(h.sent.length, 1);
  assert.equal(h.state().snapshots.u1.gameStartedAt, startAt);
  assert.equal(h.state().snapshots.u1.appId, "2358720");
  profile = { status: "in-game", appId: 1245620, gameName: "Elden Ring" };
  h.tick(); await h.wake();
  assert.match(h.sent[1][0].attrs.content, /玩了 6 分钟 黑神话：悟空 后，开始玩 艾尔登法环/);
  assert.equal(seen[1].prevGame, "黑神话：悟空");
  assert.equal(seen[1].gameName, "艾尔登法环");
  assert.equal(h.state().snapshots.u1.gameName, "Elden Ring");
  profile = { status: "offline" };
  h.tick(); await h.wake();
  assert.equal(seen[2].prevGame, "艾尔登法环");
  assert.match(h.sent[2][0].attrs.content, /不玩 艾尔登法环 了（本次游玩 3 分钟）/);
  assert.equal(requests.length, 2);
  assert.equal(h.state().snapshots.u1.appId, null);
  assert.equal(h.state().poll.nextAt, h.time.now + INTERVAL);
  assert.doesNotMatch(JSON.stringify(h.state().poll.history), /黑神话|艾尔登|2358720|1245620/);
});

test("slow title service cannot postpone the next wake or taint the next transition", async t => {
  let profile = { status: "in-game", appId: 730, gameName: "Counter-Strike 2" };
  const h = await pollingHarness(t, { config: {
    fetchProfile: async () => profile, titleTimeoutMs: 40, fetchStore: () => new Promise(() => {}),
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
  assert.match(h.sent[1][0].attrs.content, /玩了 6 分钟 Counter-Strike 2 后，开始玩 恶魔轮盘/);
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
  const resolver = createTitleResolver({ fetchStore: async url => {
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
  assert.match(displayCapsule(info, null, 'Buckshot Roulette', false), /\/2835570\/capsule_231x87_schinese\.jpg/);
});

test("old English disk cache cannot shadow localized switch, status and stop capsules; snapshots keep raw URLs", async t => {
  const paths = makeTmpPaths(t);
  const harness = await createTestContext();
  t.after(() => harness.dispose());
  let now = Date.parse('2026-12-13T11:46:00Z');
  const old = id => `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${id}/capsule_231x87.jpg`;
  const oldCache = createImageCache({ cacheDir: paths.cacheDir, now: () => now, fetchBuffer: async () => TINY_PNG });
  for (const id of [4150720, 2835570]) await oldCache.getGameCapsuleDataUri(old(id));
  const calls = [], cards = [], status = [];
  const pngFor = id => Buffer.concat([TINY_PNG, Buffer.from(`-localized-${id}`)]);
  const uri = id => `data:image/png;base64,${pngFor(id).toString('base64')}`;
  let app = 2835570;
  await harness.load(steamPlugin, { ...paths, now: () => now,
    fetchProfile: async id => {
      const current = id.endsWith('1') ? app : 2835570;
      return { status: current ? 'in-game' : 'online', gameName: current === 4150720 ? 'Drunken Goddess Reflux' : 'Buckshot Roulette',
        gameImageUrl: current ? old(current) : null };
    },
    fetchStore: async () => { throw new Error('offline'); },
    fetchImageBuffer: async url => { calls.push(url); return pngFor(appIdFromUrl(url)); },
    renderStatusCard: async args => { status.push(args.items); return { png: TINY_PNG }; },
    renderNotifyCard: async args => { cards.push(args.events); return { png: TINY_PNG }; },
  });
  for (let i = 1; i <= 2; i++) await harness.command(`/steam 7656119800000001${i}`, { userId: `u${i}`, username: `Demo${i}` });
  await harness.command('/steam 播报 开');
  now += INTERVAL;
  await harness.wake(KEY);
  assert.deepEqual(calls, []);
  const baseline = JSON.parse(fs.readFileSync(paths.statePath));
  delete baseline.snapshots.u1.appId; // old snapshot
  fs.writeFileSync(paths.statePath, JSON.stringify(baseline));
  app = 4150720;
  now += 2 * INTERVAL;
  await harness.wake(KEY);
  const switched = cards[0][0];
  assert.equal(switched.gameName, '酒鬼女神的酒诡');
  assert.equal(switched.prevGame, '恶魔轮盘');
  assert.equal(switched.gameImageDataUri, uri(4150720));
  assert.equal(switched.duration, '6 分钟');
  assert.equal(JSON.parse(fs.readFileSync(paths.statePath)).snapshots.u1.gameImageUrl, old(app));
  await harness.command('/steam 状态');
  assert.deepEqual(status[0].map(x => x.gameImageDataUri), [uri(4150720), uri(2835570)]);
  app = null;
  now += INTERVAL;
  await harness.wake(KEY);
  assert.equal(cards[1][0].kind, 'stop');
  assert.equal(cards[1][0].gameImageDataUri, uri(4150720));
  assert.equal(cards[1][0].prevGame, '酒鬼女神的酒诡');
  assert.equal(calls.length, 2);
  assert.match(calls[0], /apps\/4150720\/[a-f0-9]{40}\/capsule_231x87_schinese\.jpg\?t=/);
  assert.match(calls[1], /apps\/2835570\/capsule_231x87_schinese\.jpg\?t=/);
});

test("localized artwork shares a deadline and falls back to the original on timeouts and invalid images", async t => {
  const calls = [], events = [];
  let current = 4150720;
  const old = id => `https://shared.fastly.steamstatic.com/steam/apps/${id}/capsule_231x87.jpg`;
  const h = await pollingHarness(t, { config: {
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
  assert.deepEqual(calls.filter(url => !url.includes('_schinese')), [old(4150720), old(2835570)]);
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
  const config = { ...paths,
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

test("Web API migrates an enabled three-minute timer in place, one batch per 30 seconds, no duplicate STOP", async t => {
  const old = await pollingHarness(t, { count: 2, revision: "old" });
  await old.wake();
  const legacy = old.state();
  delete legacy.poll.intervalMs;
  legacy.snapshots.u1.appId = game.gameid;
  legacy.snapshots.u1.gameName = "中文名";
  legacy.snapshots.u2.gameName = "Other language";
  fs.writeFileSync(old.paths.statePath, JSON.stringify(legacy));
  await old.fork.dispose();
  const calls = [], notifications = [];
  let playing = true;
  const config = { ...tickConfig(async url => {
    calls.push(batchIds(url));
    return summariesResponse([player(user2, game), player(user1, playing ? game : {})]);
  }), renderNotifyCard: async ({events}) => { notifications.push(events); return { png: TINY_PNG }; } };
  const opts = { paths: old.paths, time: old.time, init: false, revision: "webapi", config };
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
  await Promise.all([h.wake(undefined, first),h.wake(undefined, first)]);
  assert.equal(h.last().webapi, 2);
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
  assert.equal(other.wakes.length, 0);
  other.tick(TICK);
  const payload = h.wakes.at(-1).payload;
  await Promise.all([h.wake(undefined, payload), other.wake(undefined, payload)]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0][0].kind, "stop");
  assert.equal(notifications[0][0].duration, "1 分钟");
  assert.equal(h.state().snapshots.u1.gameStartedAt, null);
  h.tick(TICK); await h.wake();
  assert.equal(notifications.length, 1);
  assert.equal(calls.length,4);
  assert.ok(calls.every(batch => batch.length===2 && batch.includes(user1) && batch.includes(user2)));
  assert.equal(h.state().poll.nextAt, h.time.now + TICK);
  assert.ok(!JSON.stringify(h.state().poll).includes(user1));
});

test("Web API poll: incomplete accounts, outages and one missing game sample keep timers, privacy re-baselines", async t => {
  let next = [player(user1, game)];
  const h = await pollingHarness(t, { config: tickConfig(async () => next instanceof Response ? next : summariesResponse(next)) });
  await h.wake(); const first = h.state().snapshots.u1;
  assert.equal(h.sent.length, 1);
  for (next of [[], [player(user2)], [player(user1,{gameid:"730"})], [player(user1,{communityvisibilitystate:null})],
    new Response("not JSON"), new Response("gateway failure", { status: 403 })]) {
    h.tick(TICK); await h.wake();
    assert.equal(h.last().failed, 1);
    assert.deepEqual(h.state().snapshots.u1, first);
    assert.equal(h.state().poll.nextAt, h.time.now + TICK);
  }
  next = [player(user1)];h.tick(TICK);await h.wake();
  assert.equal(h.state().snapshots.u1.gameStartedAt,first.gameStartedAt);
  next = [player(user1,{...game,gameextrainfo:"Translated"})];h.tick(TICK);await h.wake();
  assert.equal(h.sent.length,1);
  assert.equal(h.state().snapshots.u1.gameStartedAt,first.gameStartedAt);
  assert.equal(h.state().snapshots.u1.unconfirmedStopAt,undefined);
  next = [player(user1,{ ...game, communityvisibilitystate: 1 })];h.tick(TICK);await h.wake();
  assert.equal(h.state().snapshots.u1.onlineState,"private");
  assert.equal(h.state().snapshots.u1.gameName,null);
  next = [player(user1,game)];h.tick(TICK);await h.wake();
  assert.equal(h.sent.length,1);
  next = [player(user1,{...game, gameid:"2835570"})];h.tick(TICK);await h.wake();
  assert.equal(h.sent.length,2);
  assert.equal(h.state().snapshots.u1.appId,"2835570");
  assert.equal(h.fetches.length,0);
});

test("Web API poll: dedupe bindings, partial results, rate limiting, resume, and unbind mid-confirmation", async t => {
  let calls = 0;
  const h = await pollingHarness(t, { count: 3, config: tickConfig(async url => {
    calls++;
    assert.equal(batchIds(url).length,2);
    if (calls === 1) return summariesResponse([player(user2, game)]);
    if (calls === 2) return new Response("", { status: 429 });
    return summariesResponse([player(user2),player(user1)]);
  }) });
  await h.wake();
  assert.equal(h.last().result,"partial");assert.equal(h.last().ok,2);
  assert.equal(h.last().events,2);
  const playing = h.state().snapshots.u2;
  for (let i=0;i<2;i++) {
    h.tick(TICK);await h.wake();
    assert.equal(h.last().rateLimited,3);
    assert.deepEqual(h.state().snapshots.u2, playing);
    assert.equal(h.state().poll.nextAt,h.time.now+TICK);
  }
  assert.equal(calls,2);
  h.tick(TICK);await h.wake();
  assert.equal(h.last().events,0);
  await h.cmd("解绑","u2");
  h.tick(TICK);await h.wake();
  assert.equal(h.state().snapshots.u2,undefined);
  assert.equal(h.last().events,1);
  assert.equal(h.state().snapshots.u3.gameName,null);
  assert.equal(h.sent.length,2);
});

test("Web API duplicate suppression survives a cancelled receipt, an empty batch, and a renamed game", async t => {
  let response = [player(user1,game)];
  const config = tickConfig(async () => summariesResponse(response));
  const h = await pollingHarness(t, { config });
  const ac = new AbortController();
  h.onSend = () => { ac.abort(new Error("cancelled")); throw new Error("no receipt"); };
  await assert.rejects(h.wake(ac.signal), /cancelled/);
  const resume = await pollingHarness(t, { config, time:h.time, paths:h.paths, init:false });
  response = [];resume.tick(TICK);await resume.wake();
  assert.equal(resume.state().poll.pending.length,1);
  response = [player(user1,{ ...game, gameextrainfo:"Translated" })];
  resume.tick(TICK);await resume.wake();
  assert.equal(resume.sent.length,0);
  assert.equal(resume.state().poll.pending,undefined);
  assert.equal(resume.state().snapshots.u1.appId,game.gameid);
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
    } }), {}, createTitleResolver({fetchStore:storeFixture}).cachedName);
  const values = await read(ids);
  assert.deepEqual(requests, [[ids[0], ids[1], ids[2], ids[3], ids[7]]]);
  assert.deepEqual(ids.map(id=>values.get(id).gameName), ["Web Name", "AppID 42", "AppID 570", "Shortcut", "Title", "恶魔轮盘", "Exact", "AppID 11"]);
  assert.ok([...values.values()].every(p => p.source === "steamkit2" && p.status === "in-game"));
  const custom=values.get(ids[3]);
  assert.equal(custom.gameId, shortcut);assert.equal(custom.appId,null);assert.equal(custom.gameImageUrl,null);
  assert.equal(custom.isNonSteam,true);assert.equal(values.get(ids[4]).appId,"123");
  assert.equal(values.get(ids[0]).steamName,"Live");
  assert.doesNotMatch(JSON.stringify([...values]), /Wrong ID|Hidden|No ID/);
});

test("SteamKit2 syncing, errors, stalls, duplicates, partial rows and absent injection fall back, cancellation is bounded", async () => {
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
    const names = createPresenceReader(ctx,createSummaryReader({fetchSummaries:()=>new Promise(()=>{})}),{nameTimeoutMs:30});
    assert.equal((await names([user1])).get(user1).gameName,"AppID 570");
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

test("SteamKit2 poll keeps one timer across renames and transient Web conflicts, confirms exits and deduplicates wake deliveries", async t => {
  const webRequests = [], events = [];
  let rosterCalls = 0, gameNow = liveGame("730","Start"), online = true, api = null;
  const steam = {call:async()=>{
    rosterCalls++;
    if (!online) throw new Error("syncing");
    return [live(user1, {game:gameNow}), live(sampleList(1)[0].steamId64,{ name:"SECRET",game:liveGame("123","UNBOUND") })];
  }};
  const config = { ...tickConfig(async url=>{
    const ids=batchIds(url);webRequests.push(ids);
    if (api===null) throw new Error("network");
    return summariesResponse(ids.map(id=>player(id,id===user1?api:{})));
  }), renderNotifyCard:async ({events:batch})=>{events.push(...batch);return {png:TINY_PNG};} };
  const h=await pollingHarness(t,{steam,count:2,config});
  const step = async()=>{ h.tick(TICK);await h.wake(); };
  await Promise.all([h.wake(),h.wake()]);
  const start=h.state().snapshots.u1.gameStartedAt;
  assert.equal(rosterCalls,1);assert.deepEqual(webRequests,[[user2]]);
  assert.equal(h.last().steamkit2,1);assert.equal(h.last().webapi,0);assert.equal(h.last().result,"partial");
  assert.deepEqual(events.map(e=>e.kind),["start"]);
  api = {gameid:"570",gameextrainfo:"Dota 2"};
  gameNow = liveGame("730",null);await step();
  assert.deepEqual(webRequests.at(-1),[user2]); // cached title
  assert.equal(h.state().snapshots.u1.gameName,"反恐精英2");
  assert.equal(h.state().snapshots.u1.gameStartedAt,start);
  assert.equal(h.last().steamkit2,1);assert.equal(h.last().webapi,1);
  online=false;await step(); // stale Web API game during a service outage
  assert.equal(h.state().snapshots.u1.unconfirmedGame.at,h.time.now);
  online=true;gameNow=liveGame("730","Same ID, new name");await step();
  assert.equal(h.state().snapshots.u1.unconfirmedGame,undefined);
  assert.equal(h.state().snapshots.u1.gameStartedAt,start);
  gameNow = null;await step();
  assert.equal(h.state().snapshots.u1.unconfirmedStopAt,h.time.now);
  gameNow=liveGame("730","Another language");await step();
  assert.equal(h.state().snapshots.u1.unconfirmedStopAt,undefined);
  assert.equal(h.state().snapshots.u1.gameStartedAt,start);
  assert.equal(h.sent.length,1);
  gameNow=liveGame("570","Dota 2");await step();
  assert.deepEqual(webRequests.at(-1),[user2]);
  const switched=h.state().snapshots.u1.gameStartedAt;
  assert.deepEqual(events.map(e=>e.kind),["start","switch"]);
  assert.equal(events.at(-1).duration,"3 分钟");
  online=false;await step();online=true;await step();
  assert.equal(h.state().snapshots.u1.gameStartedAt,switched);
  assert.equal(h.sent.length,2);
  gameNow=null;await step();await step();await step();
  assert.deepEqual(events.map(e=>e.kind),["start","switch","stop"]);
  assert.equal(events.at(-1).duration,"1 分钟");
  assert.equal(h.sent.length,3);
  online=false;await step();online=true;await step(); // no stale restart
  assert.equal(h.sent.length,3);
  online=false;await step();const fallbackStart=h.time.now;await step();await step();
  assert.equal(h.state().snapshots.u1.gameStartedAt,fallbackStart);
  assert.deepEqual(events.map(e=>e.kind),["start","switch","stop","start"]);
  assert.equal(rosterCalls,webRequests.length);
  assert.equal(h.state().poll.nextAt,h.time.now+TICK);
  assert.equal(h.fetches.length,0);
  assert.doesNotMatch(JSON.stringify([h.state(),h.sent,events]),/SECRET|UNBOUND/);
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
  h.tick(TICK);await h.wake();assert.equal(h.state().snapshots.u1.onlineState,"private");
  value=[live(user1,{game:liveGame("570","Dota 2")})];
  h.tick(TICK);await h.wake();assert.equal(h.state().snapshots.u1.gameId,"570");
  assert.equal(h.sent.length,1);
  assert.equal(h.last().steamkit2,1);
});

test("SteamKit2 invitation migration restores the existing group wake once per release across hosts, independent of watch", async t => {
  const paths=makeTmpPaths(t);
  let accepts=0;
  const steam={call:async method=>{assert.equal(method,"Friends.AcceptNext");accepts++;return {accepted:true};}};
  const previous="08b1cacc7a226316490c1fd08653a4cc3ca11a8bc744ed64a6c26a7ac8d0c48b";
  fs.writeFileSync(paths.statePath,JSON.stringify({watchEnabled:false,snapshots:{keep:{onlineState:"online"}},
    poll:{ initializedRevision:previous }}));
  const start=async()=>{
    const h=await createTestContext();t.after(()=>h.dispose());
    await h.load(steamProvider(steam));await h.load(plugin,paths);
    return h;
  };
  const [one,two]=await Promise.all([start(),start()]);
  await one.message("hello",{scene:"dm"});assert.deepEqual(one.wakes,[]);
  const a=Date.now();
  await Promise.all([one.message("test"),two.message("hello")]);
  await one.message("again");await two.message("again");
  const reload=await start();await reload.message("hello");
  const all=[...one.wakes,...two.wakes,...reload.wakes];
  assert.equal(all.length,1);assert.equal(all[0].key,"steam-invitations");
  assert.ok(Date.parse(all[0].at)>=a+30000&&Date.parse(all[0].at)<=Date.now()+30000);
  assert.equal(accepts,0);assert.equal(one.sent.length+two.sent.length+reload.sent.length,0);
  const state=JSON.parse(fs.readFileSync(paths.statePath));
  assert.equal(state.invitationRevision,"test");assert.equal(state.watchEnabled,false);
  assert.equal(state.snapshots.keep.onlineState,"online");
  await reload.wake("steam-invitations",{},{plugin:"steam_friends"});
  assert.equal(accepts,1);assert.equal(reload.sent.length,0);
  assert.equal(reload.wakes.length,2);assert.ok(Date.parse(reload.wakes[1].at)<=Date.now()+3000);
  const fresh=await createTestContext();t.after(()=>fresh.dispose());
  await fresh.load(steamProvider(steam));await fresh.load(plugin,makeTmpPaths(t));
  await fresh.message("hello");assert.deepEqual(fresh.wakes,[]);
});

test("SteamKit2 invitation migration and enabled poll both re-arm, then survive watch changes and another host",async t=>{
  const paths=makeTmpPaths(t);
  let accepts=0;
  const steam={call:async method=>{if(method==="Friends.List")return [];accepts++;return {accepted:false};}};
  const opts={paths,steam,config:tickConfig(async()=>summariesResponse([])),init:false,revision:"new"};
  fs.writeFileSync(paths.statePath,JSON.stringify({watchEnabled:true,poll:{initializedRevision:"old"},invitationRevision:"old"}));
  const h=await pollingHarness(t,opts);
  assert.deepEqual(h.wakes.map(w=>w.key).sort(),["steam-invitations","steam-poll"]);
  assert.equal(h.state().poll.initializedRevision,"new");assert.equal(h.state().invitationRevision,"new");
  await h.cmd("播报 关");await h.cmd("播报 开");
  assert.equal(h.wakes.filter(w=>w.key==="steam-invitations").length,1);
  const other=await pollingHarness(t,opts);
  assert.equal(other.wakes.length,0);assert.equal(accepts,0);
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
