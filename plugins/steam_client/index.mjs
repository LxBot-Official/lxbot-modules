const service = 'steam-client';
const reconnect = 'steam-presence';
const routes = {
  'Account.Status': { path: '/status' },
  'Friends.List': { path: '/friends' },
  'Friends.GetPlayer': { path: '/player', player: true },
  'Friends.ListRequests': { path: '/friend-requests', access: 'owner-dm' },
  'Friends.AcceptNext': { path: '/friend-requests/accept-next', access: 'authorized-conversation' },
  'Friends.Accept': { path: '/friend-requests/accept', player: true, access: 'owner-dm' },
  'Friends.Decline': { path: '/friend-requests/decline', player: true, access: 'owner-dm' },
};

export default {
  name: 'steam_client',
  apply(ctx) {
    async function get(path) {
      return read(path, await ctx.service.get(service, path));
    }
    function read(path, response) {
      const data = JSON.parse(response.body);
      if (response.status !== 200)
        throw new Error(`Steam ${path} (${response.status}): ${data.error}`);
      return data;
    }
    async function accountStatus() {
      const { steamId, status } = await get(routes['Account.Status'].path);
      return { steamId, status };
    }
    async function rpc(action, args) {
      const body = { action, ...args };
      const response = await ctx.service.post(service, '/rpc', body);
      if (action === 'call' && response.status === 403 &&
          JSON.parse(response.body).error === 'owner_scope_required')
        return read('/rpc/owner', await ctx.service.post(service, '/rpc/owner', body));
      return read('/rpc', response);
    }
    ctx.set('steam', {
      async list(filter = '') {
        const local = Object.keys(routes).filter(name => name.toLowerCase().includes(filter.toLowerCase()));
        return [...local, ...await rpc('list', { filter })].sort();
      },
      async describe(method) {
        if (typeof method !== 'string') throw Error('unknown_method');
        if (!Object.hasOwn(routes, method)) return rpc('describe', { method });
        const { player, access } = routes[method];
        return { method, parameters: player ? { steamId: 'uint64-string' } : {}, ...(access && { access }) };
      },
      async call(method, parameters = {}) {
        if (typeof method !== 'string') throw Error('unknown_method');
        if (!Object.hasOwn(routes, method)) return rpc('call', { method, parameters });
        const { path, player } = routes[method];
        if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
            Object.keys(parameters).some(key => !player || key !== 'steamId'))
          throw new TypeError('invalid_parameters');
        if (player) {
          const { steamId } = parameters;
          if (typeof steamId !== 'string' || !/^\d{17}$/.test(steamId))
            throw new TypeError('Expected a SteamID64 string');
          return read(path, await ctx.service.post(service, path, { steamId }));
        }
        if (method === 'Account.Status') return accountStatus();
        if (method === 'Friends.AcceptNext') return read(path, await ctx.service.post(service, path, {}));
        return get(path);
      },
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
