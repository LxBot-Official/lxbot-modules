# Steam 好友与估价

使用 `/steam 帮助` 查看绑定、好友状态、播报和价格指令。`/steam 估价` 默认查询自己绑定的主号，也可指定小号、群友、好友码或 SteamID64。`/steam 查价 <游戏名或AppID>` 和 `/steam price <游戏名或AppID>` 可直接查询单款游戏。

## 绑定与好友申请

群内首次绑定主号、换绑新主号或新增小号后，插件先保存绑定，再通过 `ctx.steam` 查询好友列表和机器人身份，向尚未成为好友的账号调用 `Player.AddFriend`。已有好友、机器人自己、同一账号的备注更新和未通过核验的绑定都不会触发申请。好友资料尚未同步完整时也按好友列表里的 SteamID64 判断。

申请结果随绑定回复一起发送。若 Steam 离线或申请失败，绑定仍保留。超时后不会自动重试，请先查看 Steam 通知，必要时手动加好友。原有的入站申请处理和游戏播报不受影响。

## 国区价格

- 运行环境需要 LxBot 插件 SDK、已有的 Steam 账号服务和卡片用 Chromium、Patchright Core。价格通过 `LXBOT_SECRET_GATEWAY` 下的 `itad` 授权访问 IsThereAnyDeal。密钥由网关注入。测试可在插件配置中提供 `fetchItad` 替代网络请求。
- 游戏库只向价格接口发送产品编号。每批至多 200 个 Steam AppID，按 `app/<id>` 映射后查询 `country=CN&shops=61`。单款游戏使用名称搜索或 AppID 查找。ITAD 找不到本地化名称时，Steam 搜索只用来确认游戏身份。
- 只接受 Steam 的人民币报价，按整数分计算。`regular` 和 `price` 分别表示原价和现价。`storeLow` 表示 Steam 史低，`historyLow.all` 是 ITAD 覆盖的各商店国区史低。卡片仅累计有相应记录的付费游戏，全部史低缺失时显示暂无数据。各游戏史低可能出现在不同日期，合计不代表某天的购物车价格或真实花费。
- 仅对缺失有效报价且没有可用缓存的游戏向 Steam 补查价格。Steam 对某个 AppID 明确返回 `success: false` 或空价格时，按无国区标价缓存，由 StoreBrowse 区分免费和未定价。漏回、币种异常和请求失败会提示，相关条目留待重试。
- 价格和明确无标价的结果均缓存 24 小时。Steam 补查 15 分钟后可再次尝试 ITAD，旧记录按需补查史低。缓存只按 AppID 记录价格结果、来源和时间。

在具备插件运行依赖的环境执行 `node --test test.cjs`。测试使用合成数据、模拟网络与离线 Chromium 渲染，不需要外部凭据。
