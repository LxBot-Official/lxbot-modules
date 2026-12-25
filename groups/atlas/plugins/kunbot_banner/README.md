# kunbot_banner

监听 `https://ant.kunbot.org/api/banner`，在通知横幅新增、变更或撤下时自动推送到当前群聊。

## 指令

- `/kunbot` 或 `/kunbot banner`：立即拉取并展示当前通知横幅（别名：`/ant公告`、`/kunbot公告`）
- `/kunbot on`：开启本群自动推送
- `/kunbot off`：暂停本群自动推送
- `/kunbot status`：查看自动推送开关、轮询间隔与上次检查时间
- `/kunbot help`：查看帮助

## 轮询与容错

- 使用 `ctx.wake` 持久定时轮询，周期为 3 分钟，请求超时 10 秒。
- 首次初始化静默记录当前快照，不重复推送已有公告。
- 后台轮询遇到网络波动、非 2xx 响应或无效 JSON 时静默跳过，不向群聊发送报错。
- 持久化状态保存在 `/workspace/kunbot-banner/state.json`。
- 自动转义正文中的半角美元符号，避免在 QQ 聊天端被误渲染为 LaTeX。
