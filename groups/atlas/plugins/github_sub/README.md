# GitHub 公开仓库订阅

同一会话里的成员共享订阅，均可用 `/订阅`、`/ghsub` 或 `/gh` 管理。已接入 GitHub App 的仓库通过 Webhook 接收提交和发布。其余事件默认每 10 分钟检查一次。

| 用法 | 子命令别名 | 作用 |
| --- | --- | --- |
| `/订阅 添加 owner/repo [事件]` | `add` | 也接受 GitHub 仓库网址。首次添加从当前记录开始，重复添加时替换事件列表。 |
| `/订阅 取消 owner/repo` | `删除`、`rm`、`remove` | 移除该仓库。清空列表后取消定时检查。 |
| `/订阅 列表` | `list`、`ls` | 查看各仓库的推送方式、定时检查间隔和最近检查时间。省略子命令也可查看。 |
| `/订阅 授权 [owner/repo]` | `install` | 按账号预选已订阅且允许接入的仓库，并显示 GitHub 安装按钮。 |
| `/订阅 检查 [owner/repo]` | `check` | 立即检查指定仓库或全部仓库。 |
| `/订阅 间隔 5` | `interval` | 设置 5 到 120 分钟的整数间隔。 |
| `/订阅 帮助` | `help` | 查看简要说明。 |

默认事件 `release,commit` 涵盖公开发布（含预发布）和默认分支提交。`pr` 和 `issue` 关注新建记录，包括两次检查之间已关闭的记录。多项用逗号分隔，`all` 选择全部四项。同一轮同一仓库合成一条通知，每类最多列出 5 项并附链接。若检查时间不足以统计全部记录，会明确标注数量下限。

## 由机器人账号持有的 GitHub App

`LxBot Agent`（`lxbot-agent`，App ID `6428574`）是 `LxBot-Official` 持有的 GitHub App。跨账号安装需要选择 Any account，其他账号也能安装并向公网入口投递。插件只为部署清单中仍在订阅的公开仓库处理默认分支提交和发布通知，消息正文取自公开 API。已核验且未暂停的仓库只定时检查订阅的 PR 和 Issue。定时检查、手动检查与回调共用游标。平台仅在验证 `X-Hub-Signature-256` 与原始请求体的 HMAC-SHA256 一致后才分发事件，并对相同正文去重。单次 JSON 请求上限为 32 KiB。若 GitHub 投递失败或超限，使用 `/gh check owner/repo` 主动补查。

1. Agent 读取本会话的 `/workspace/github-sub/state.json` 核对订阅目标，并从公开仓库元数据取得仓库和所有者 ID。部署草稿的 `plugin.json` 用小写仓库名声明范围，格式为 `"appTargets":{"example/widget":{"id":71,"ownerId":9}}`。新增普通订阅只启用定时检查。
2. 用 `secure_input` 请 Owner 在 QQ 私聊收录专用 Webhook 密钥。将收录编号写入部署草稿的 `http.github`，格式为 `{"mode":"async","method":"POST","signature":{"header":"x-hub-signature-256","prefix":"sha256=","secretId":"收录编号"}}`。公开仓库保留基础清单，发布记录用 `separate` 标注 `plugin.json`。
3. 在目标会话测试并发布，主线用 `send_confirmation` 请 Owner 确认公网授权。生效后核对订阅方式和回调状态。后台可直接读取订阅状态并用 `plugins runs` 查运行记录。`/gh check` 仅用于主动刷新。
4. Agent 从 `plugins list` 取得生效的 revision，在会话沙箱执行 `node /agent/current/conversation/.plugin-releases/<revision>/app.mjs`，标准输入传入 `plugins(action: "callbacks", scope: "conversation", target: "plugin", name: "github_sub")` 返回的 JSON。入口核对当前版本的长期签名回调和机器人账号。
5. 在 `LxBot-Official` 的 Developer settings 中核对 `LxBot Agent`。仅在该 App 中启用 Webhook，填入第 3 步生效的回调地址，不把该地址发到群聊或提交到仓库。核对 Any account、只读 Contents 和 Metadata、Push 和 Release，启用 SSL 验证。Webhook secret 填私聊收录的同一个值。接收通知无需生成 App 私钥或用户令牌。
6. 再次执行第 4 步，校验 App 所有者、权限和事件。将 `installations` 里对应的仓库清单与链接交给有安装权限的人。链接按仓库所有者分组，每组最多 100 个，预选当前清单内已订阅提交或发布且未收到有效安装事件的仓库。无匹配时返回空列表。管理员在 GitHub 确认实际范围。已有安装可在 Configure 中调整。安装事件到达后插件自动核对仓库与权限。

`/gh list` 根据签名安装事件显示状态。待核验的安装会在下次轮询或 `/gh check` 时继续核验。未收到安装事件时，在 GitHub 检查投递结果、签名和仓库选择。若平台已接收同一正文，重投会被去重。暂停、移除或卸载后，公开动态恢复定时检查。

## 运行与验证

使用平台内置的 `@lxbot/plugin-sdk` 和 Node.js 标准库。可选注入 `github_client` 提供的 `github`。仓库验证和动态正文始终通过匿名公开接口读取。对于已验证的仓库，若账号客户端可用，先做带认证的 `HEAD` 条件请求，单独保存响应头中的 ETag。返回 304 时跳过正文请求，不消耗 GitHub 主请求额度。匿名条件请求仍可能计入额度。

状态通过同目录临时文件原子替换，保存在会话的 `/workspace/github-sub/state.json`。发送前先保存本批次的游标和待确认标记。明确失败时恢复游标，下一轮重试。投递结果未知或进程在发送期间中断时，保留已推进的游标以免重复发送。中断期间可能漏掉本次通知，列表会提示送达情况未知。

只有需要定时检查或补查的事件才使用 SDK 的 `poll` 唤醒。回调处理失败或 GitHub 公开接口暂未显示新提交时，仅对相应事件安排补查，连续失败最多补查两次。HTTP 回调不能直接修改唤醒，已有预约到期或下一条普通消息到来时会重新核对。所有订阅都由 Webhook 覆盖且没有待补查事件时，旧预约失效，升级、调整间隔和 `/gh check` 都不会恢复轮询。

在带有该 SDK 的环境中执行 `node --test test.mjs`。隔离测试使用临时目录、合成 GitHub 数据和模拟消息投递接口，无需访问外网。
