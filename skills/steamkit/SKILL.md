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

