---
name: steamkit
description: 通过 SteamKit2 常驻连接查询账号、玩家、好友和游戏状态，处理入站申请。开发 Steam 插件或探索可用方法时使用。
---

在 Cordis 插件中注入 `steam`，用 `await ctx.steam.list('Friends.')` 搜索方法、`await ctx.steam.describe('Friends.GetPlayer')` 查看参数和授权范围。执行前确认当前会话有权使用结果。SteamID64 和 gameId 用十进制字符串。查询失败不能当作空结果。

```js
const { steamId, status } = await ctx.steam.call('Account.Status')
const friends = await ctx.steam.call('Friends.List')
const profile = await ctx.steam.call('Friends.GetPlayer', { steamId })
```

授权会话可用 `Friends.AcceptNext` 自动同意一条入站申请，返回 `{ accepted }`。Owner 私聊可用 `Friends.ListRequests` 查询申请、`Friends.Accept` 或 `Friends.Decline` 传 `{ steamId }` 处理。写操作结果不确定时先查状态。扫码和退出用 Owner 私聊 `/steam-account login` 和 `/steam-account logout`。

用 `services` 工具查询 `steam-client` 时，GET `/status` 取得当前账号和连接状态，GET `/friends` 查好友，POST `/player` 按 `steamId` 查玩家。请求的 `body` 是 JSON 字符串。

## SDK 查询

`list` 支持按名称过滤，`describe` 给出 SDK 的请求字段，离线也可用。只有已在线的连接可以执行 SDK 查询。

```json
{"action":"request","name":"steam-client","request":{"method":"POST","path":"/rpc","body":"{\"action\":\"list\",\"filter\":\"Achievement\"}"}}
```

将请求体换成 `{"action":"describe","method":"Player.GetUserAchievements"}` 查看参数。实际请求使用 `{"action":"call","method":"Player.GetUserAchievements","parameters":{"steamid":"76561197960265851","appid":730}}` 的 JSON 字符串，示例 ID 需替换为实际目标。SteamID64 和其他 uint64 传十进制字符串。字段名区分大小写。枚举按列出的数字传入。

插件通过 Cordis 注入 `steam`，直接调用同一服务。

```js
const methods = await ctx.steam.list('Player')
const schema = await ctx.steam.describe('Player.GetOwnedGames')
const games = await ctx.steam.call('Player.GetOwnedGames', {
  steamid, include_appinfo: true, appids_filter: [730]
})
```

优先查看现有方法。`unknown_method` 表示当前 RPC 未开放该方法，`invalid_parameters` 需要对照参数定义，`not_online` 先核对连接状态。查询失败不能当作空结果。可按应用 ID 筛选大型游戏库。仅在授权会话使用结果，注意用户资料的可见范围。

