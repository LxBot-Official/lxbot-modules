const accountBase = 76561197960265728n;
const pageSize = 100;
const states = ['离线或隐身', '在线', '忙碌', '离开', '打盹', '想交易', '想玩游戏'];

function playerId(input) {
  if (typeof input !== 'string' || !/^(?:[1-9]\d{0,9}|\d{17})$/.test(input)) {
    throw new Error('需要数字好友码或 SteamID64');
  }
  const value = BigInt(input);
  const account = input.length === 17 ? value - accountBase : value;
  if (account < 1n || account > 4294967295n) throw new Error('无效的 Steam 个人账号 ID');
  return String(accountBase + account);
}

async function get(method, params) {
  const gateway = process.env.LXBOT_SECRET_GATEWAY ?? 'http://127.0.0.1:1081';
  const url = new URL(`/g/steam-webapi/${method}/`, gateway);
  url.search = new URLSearchParams(params);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    if (response.status === 403) {
      const body = await response.text();
      if (body.includes('secret_grant_not_authorized')) throw new Error('secret_grant_not_authorized');
    }
    if (response.status === 401 && method === 'GetFriendList/v1') {
      throw new Error('Steam 拒绝读取好友列表（HTTP 401），请检查好友列表隐私设置和授权');
    }
    throw new Error(`Steam ${method} HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Steam ${method} 返回了无效的 JSON`);
    throw error;
  }
}

async function summaries(ids) {
  const data = await get('GetPlayerSummaries/v2', { steamids: ids.join(',') });
  const players = data?.response?.players;
  if (!Array.isArray(players) || players.some(player => !ids.includes(player?.steamid))) {
    throw new Error('Steam 玩家资料响应格式异常');
  }
  const byId = new Map(players.map(player => [player.steamid, player]));
  return ids.map(steamid => {
    const player = byId.get(steamid);
    if (!player) return { steamid, unavailable: true };
    return {
      steamid,
      name: player.personaname,
      visibility: player.communityvisibilitystate,
      status: states[player.personastate] ?? '未知',
      game: player.gameextrainfo,
      gameId: player.gameid,
    };
  });
}

async function friendsPage(self, page) {
  const data = await get('GetFriendList/v1', { steamid: self, relationship: 'friend' });
  const friends = data?.friendslist?.friends;
  if (!Array.isArray(friends)) throw new Error('Steam 好友列表响应格式异常');
  const pages = Math.ceil(friends.length / pageSize);
  if (page > Math.max(1, pages)) throw new Error(`好友列表共 ${pages} 页`);
  const ids = friends
    .slice((page - 1) * pageSize, page * pageSize)
    .map(friend => playerId(friend?.steamid));
  return { total: friends.length, page, pages, players: ids.length ? await summaries(ids) : [] };
}

async function run(args) {
  const [command, argument, page] = args;
  if (command === 'identity' && args.length === 2) {
    const steamId = playerId(argument);
    return { steamId, friendCode: String(BigInt(steamId) - accountBase), profile: `https://steamcommunity.com/profiles/${steamId}/` };
  }
  if (command === 'player' && args.length === 2) return (await summaries([playerId(argument)]))[0];
  if (command === 'friends' && args.length >= 2 && args.length <= 3 && /^[1-9]\d*$/.test(page ?? '1')) {
    return friendsPage(playerId(argument), Number(page ?? '1'));
  }
  throw new Error('用法：identity <SteamID64> | player <好友码或 SteamID64> | friends <当前绑定的 SteamID64> [页码]');
}

try {
  console.log(JSON.stringify(await run(process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
