---
name: steamkit
description: 通过 SteamKit2 常驻连接直接调用 SDK 读写方法和通知，涵盖主动加好友、好友邀请链接、游戏、资料、社区、聊天和创意工坊等。开发 Steam 插件或使用 services 操作 Steam 时使用。
---

在 Cordis 插件中注入 `steam`，用 `await ctx.steam.list('Friends.')` 搜索方法、`await ctx.steam.describe('Friends.GetPlayer')` 查看参数和授权范围。执行前确认当前会话有权使用结果。SteamID64 和 gameId 用十进制字符串。查询失败不能当作空结果。

```js
const { steamId, status } = await ctx.steam.call('Account.Status')
const friends = await ctx.steam.call('Friends.List')
const profile = await ctx.steam.call('Friends.GetPlayer', { steamId })
```

群聊和私聊都可用 `Friends.ListRequests` 查询申请，向 `Friends.Accept` 或 `Friends.Decline` 传 `{ steamId }` 处理指定申请。`Friends.AcceptNext` 由已授权会话的定时任务调用，每次自动同意一条入站申请，返回 `{ accepted }`。扫码和退出用 Owner 私聊 `/steam-account login` 和 `/steam-account logout`。

用 `services` 工具查询 `steam-client` 时，GET `/status` 取得当前账号和连接状态，GET `/friends` 查好友，POST `/player` 按 `steamId` 查玩家。请求的 `body` 是 JSON 字符串。

## SDK 透传

先通过 `list` 搜索目标，再用 `describe` 查看 SDK 请求字段、`path` 和 `access`。两者离线可用。读写都用 `call`，由服务根据当前 SDK 自动分发，无需为新方法编写包装或提交新服务。以当前目录为准，Steam 端仍会检查账号权限、地区和参数。

```json
{"action":"request","name":"steam-client","request":{"method":"POST","path":"/rpc","body":"{\"action\":\"list\",\"filter\":\"Achievement\"}"}}
```

将请求体换成 `{"action":"describe","method":"Player.GetUserAchievements"}` 查看参数。实际请求使用 `{"action":"call","method":"Player.GetUserAchievements","parameters":{"steamid":"76561197960265851","appid":730}}` 的 JSON 字符串，示例 ID 需替换为实际目标。SteamID64 和其他 uint64 传十进制字符串。字段名区分大小写。枚举按列出的数字传入。

使用 `services` 时，`list` 和 `describe` 走 `/rpc`，`call` 使用描述里的 `path`。插件注入 `steam` 后由客户端选择路径。SDK 方法默认共享，包括好友管理、发送 Steam 消息、通知和社区操作。涉及聊天记录、家庭组、私密游戏与笔记、云文件、设备绑定、账号授权或资金与物品消耗等操作时，按 `describe` 返回的 `owner-dm` 标记在 Owner 私聊使用 `/rpc/owner`。登录材料与会话密钥留在服务内。

```js
const methods = await ctx.steam.list('Player')
const schema = await ctx.steam.describe('Player.GetOwnedGames')
const games = await ctx.steam.call('Player.GetOwnedGames', {
  steamid, include_appinfo: true, appids_filter: [730]
})
```

主动申请好友时，将对方的个人 SteamID64 字符串传给 `Player.AddFriend`。SDK 参数用小写 `steamid`。看 `result`、`invite_sent` 和 `friend_relationship`，已发出申请和已成为好友是两个状态。用 `FriendsList.GetFriendsList` 查询关系，`Player.RemoveFriend` 可撤销发出的申请或移除好友。生成可分享的好友邀请可用 `UserAccount.CreateFriendInviteToken`，按需要给 `invite_limit` 和 `invite_duration`（秒）。

```js
const result = await ctx.steam.call('Player.AddFriend', { steamid: targetSteamId })
```

`notification: true` 的方法只返回 `{ dispatched: true }`，仅说明已交给 SDK。其他方法返回 Steam 的响应体。`unknown_method` 表示目录没有该方法，`invalid_parameters` 需对照字段，`not_online` 先核对连接。写入遇到超时、断线或 `session_changed` 时结果未知，先查询实际状态再决定是否重试。

