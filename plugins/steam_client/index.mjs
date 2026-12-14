const service = 'steam-client';
const reconnect = 'steam-presence';

export default {
  name: 'steam_client',
  apply(ctx) {
    async function get(path) {
      return read(path, await ctx.service.get(service, path));
    }
    async function forPlayer(path, steamId) {
      if (typeof steamId !== 'string' || !/^\d{17}$/.test(steamId))
        throw new TypeError('Expected a SteamID64 string');
      return read(path, await ctx.service.post(service, path, { steamId }));
    }
    function read(path, response) {
      const data = JSON.parse(response.body);
      if (response.status !== 200)
        throw new Error(`Steam ${path} (${response.status}): ${data.error}`);
      return data;
    }
    async function accountStatus() {
      const { steamId, status } = await get('/status');
      return { steamId, status };
    }
    ctx.set('steam', {
      status: accountStatus,
      friends: () => get('/friends'),
      player: steamId => forPlayer('/player', steamId),
      friendRequests: () => get('/friend-requests'),
      async acceptNextFriendRequest() {
        const path = '/friend-requests/accept-next';
        return read(path, await ctx.service.post(service, path, {})).accepted;
      },
      acceptFriendRequest: steamId => forPlayer('/friend-requests/accept', steamId),
      declineFriendRequest: steamId => forPlayer('/friend-requests/decline', steamId),
    });

    ctx.command('steam-account [action]', 'Steam 登录授权与退出', {
      permission: 'owner',
    }).action(async ({ session }, action) => {
      if (session.scene !== 'dm' || !session.sender.isOwner) return '请在已授权的 Owner 私聊中使用。';
      if (action === 'logout') {
        if ((await ctx.service.post(service, '/logout', {})).status !== 200)
          throw new Error('Steam logout failed');
        await ctx.wake.cancel(reconnect);
        return 'Steam 已退出。';
      }
      if (action !== 'login') return '/steam-account login | logout';
      const result = await ctx.service.request(service, {
        method: 'POST', path: '/login', delivery: 'owner-image',
      });
      if (result.status === 502) return '登录二维码发送未确认，请重新发送 /steam-account login。';
      if (result.status === 410) return '二维码已更新，请重新发送 /steam-account login 获取新码。';
      if (result.status === 500) return '登录二维码生成失败。';
      if (result.status !== 200) {
        const { status } = await accountStatus();
        if (status === 'online') {
          await ctx.wake.in(reconnect, 60_000);
          return 'Steam 已在线。';
        }
        return `暂时没有可用的登录二维码 · ${status}`;
      }
      await ctx.wake.in(reconnect, 3000, { awaitingLogin: true });
      return '请用 Steam 手机客户端扫码，确认设备名为 LxBot SteamKit2。过期后重新发送 /steam-account login。';
    });

    ctx.on('wake', async (event, session) => {
      if (event.key !== reconnect || session.scene !== 'dm' || !session.sender.isOwner) return;
      const pending = event.payload.awaitingLogin === true;
      const { status, steamId } = await accountStatus().catch(async error => {
        await ctx.wake.in(reconnect, pending ? 10_000 : 60_000, event.payload);
        throw error;
      });
      if (status === 'online') {
        await ctx.wake.in(reconnect, 60_000);
        if (pending) return `Steam 登录成功，已在线 · ${steamId}`;
        return;
      }
      if (['connecting', 'signing_in', 'awaiting_scan', 'reconnecting'].includes(status)) {
        await ctx.wake.in(reconnect, pending ? 3000 : 60_000, event.payload);
        return;
      }
      if (!pending) return;
      if (status === 'wrong_account') return '扫码账号与当前绑定不符。请用已绑定账号重新扫码。';
      if (status === 'login_timeout') return 'Steam 登录超时，请重新发送 /steam-account login。';
      return `Steam 需要重新登录 · ${status}。请发送 /steam-account login。`;
    });
  },
};
