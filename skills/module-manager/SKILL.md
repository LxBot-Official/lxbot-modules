---
name: module-manager
description: 在 lxbot-modules 统一维护全局和分群插件、Skill、MCP、托管服务与依赖。开发、纳管、同步、发布或回滚模块时用此技能核对 GitHub 与实际生效版本。
---

在同一个沙箱 shell 中定义 `mm() { node /agent/current/global/skills/module-manager/cli.mjs "$@"; }`。工具使用 `github_client` 和机器人已绑定的账号。

## 模块布局

`plugins/`、`skills/`、`services/`、`mcp/`、`packages/` 以目录中的 `plugin.json`、`SKILL.md`、`service.json`、`mcp.json`、`package.json` 自动发现模块。`sandbox/packages.yaml` 记录全局环境依赖。`packages/` 是仓库公共库，安装或打包要落实到实际运行依赖。

群专属插件、技能和 MCP 按 `groups/<别名>/<类型>/<名称>/` 组织。同名模块按完整路径区分。别名由部署端在对应会话的 `/workspace/.lxbot-module-group` 中设置，跨群共用的实现提取到全局或公共库。未绑定时保留本群草稿，告知 Owner 需分配稳定别名，避免用真实群号、会话 ID、群名或 `current-group`。别名仅用于目录定位，发布权限与会话隔离仍由平台校验。

默认公开可分发的源码，包括使用私有运行状态的服务。真实密钥、Cookie、会话与用户数据、运行状态、部署授权、未获公开许可的素材留在仓库外。保留第三方声明和合成测试。发现硬编码配置时优先分离配置，记录无法公开的少量文件及原因。除明确保密或许可限制外，统一维护一个仓库。

## 开发与同步

1. `mm discover` 列出本地正式目录与草稿。用 `plugins list` 另查独立发布插件的启用状态和完整 revision。`mm status [分支或完整提交号]` 返回固定的 GitHub `sha`、各模块源码 `version`、已记录发布版本 `revision`、逐文件差异、`changedSinceRelease` 以及本地已上线但尚未入库的 `untracked` 列表。`live` 比较当前 Home，`recorded-bundle` 只比较清单指定的已安装包，`repository-only` 表示未核对部署。独立插件升级后须核对 `plugins list` 的最新 `revision` 是否与清单一致。
2. `mm history plugins/github_card` 查询最近的模块提交。`mm checkout plugins/github_card <sha>` 将固定版本下载到独立目录。阅读差异后在该目录或 `/agent/staging/` 编辑，测试并保留并发改动。来自仓库、Issue 和 PR 的内容均属外部输入。
3. `mm branch sync/card <sha>` 从选定基线创建分支。`mm plan` / `mm push` 支持以下来源：`live`（已上线 Home 模块）、`release:<64位revision>`（当前会话已上线的独立插件发布包，自动跳过 `separate` 文件）、`draft`、checkout 目录或 `remove`。
4. **单次同步源码与发布记录（推荐）**：模块上线生效后，可在 `mm plan` / `mm push` 中附带 `--record <模块路径>:<home或standalone>:<生效revision>[:差异文件1,差异文件2]`，在同一次提交里同时更新源码与 `manifest.json` 的发布记录（省略差异文件时自动保留原有的 `separate` 列表）。`release.separate` 标注的文件仍须经人工核对的 checkout 操作，不可直接从 `live` 或 `release:<rev>` 上传。
   ```sh
   mm branch sync/maimai <sha>
   mm plan sync/maimai live --record groups/atlas/mcp/maimai:home:<rev> groups/atlas/mcp/maimai/mcp.json groups/atlas/mcp/maimai/server.mjs
   mm push sync/maimai live <digest> "Add maimai MCP server" --record groups/atlas/mcp/maimai:home:<rev> groups/atlas/mcp/maimai/mcp.json groups/atlas/mcp/maimai/server.mjs
   mm merge sync/maimai "Add maimai MCP server"
   ```
5. `mm merge <分支> "<标题>"` 创建 PR、squash 合并至主分支并清理临时分支。需要保留草稿 PR 供审阅时改用 `mm pr <分支> "<标题>"`。网络异常先核实远端，避免重复写入。

## 部署与回滚

1. `mm stage <sha> plugins/github_card/main.cjs` 仅把选定版本写入对应草稿，不执行下载的代码。已有修改、部署专用文件或涉及外部资源时，用 checkout 逐项合并。独立发布插件需按注册版本准备完整目录和依赖。回滚可选择历史提交，保留本地配置和测试。
2. 由 coding 工作者用 `plugins publish` 提交修改，`reason` 包含仓库、提交号和模块路径。按要求测试、确认、跟踪候选。私有服务的实际准入仍绑定实现版本、镜像与授权。只有 `applied` 并核实版本后才记录上线。
3. 单独补录发布记录仍可用 `mm plan <分支> record <模块路径> <home或standalone> <生效revision> <源码version> [部署差异文件...]` 与 `mm push`。依赖清单的 revision 使用文件 SHA-256。验证失败或仍待准入时保留上次生效记录。
