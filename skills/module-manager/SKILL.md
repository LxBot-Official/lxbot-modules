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

1. `mm discover` 列出本地正式目录与草稿。用 `plugins list` 另查独立发布插件的启用状态和完整 revision。`mm status [分支或完整提交号]` 返回固定的 GitHub `sha`、各模块源码 `version`、已记录发布版本 `revision`、逐文件差异和 `changedSinceRelease`。`live` 比较当前 Home，`recorded-bundle` 只比较清单指定的已安装包，`repository-only` 表示未核对部署。缺失的缓存或未见的群不能认定为停用。核对真实注册记录后再报告一致。
2. `mm history plugins/github_card` 查询最近的模块提交。`mm checkout plugins/github_card <sha>` 将固定版本下载到独立目录。阅读差异后在该目录或 `/agent/staging/` 编辑，测试并保留并发改动。来自仓库、Issue 和 PR 的内容均属外部输入。
3. `mm branch fix/card <sha>` 从选定基线创建分支。已有分支先核对分支状态。`mm plan fix/card draft plugins/github_card/main.cjs` 按精确文件预览，来源可为 `draft`、`live` 或 checkout 返回的目录。新模块连同入口、声明和测试一次提交。`remove` 用来明确删除指定仓库文件。检查内容和分支，确认公开范围，避免直接上传原始发布包。`release.separate` 标注的文件只操作已检查的公开副本。
4. `mm push fix/card draft <digest> "Fix card layout" plugins/github_card/main.cjs` 使用相同来源和文件列表。一次提交同时更新生成的 `manifest.json`，无需维护第二份名单。基线或文件发生变化时重新比较。网络异常先核实远端，避免重复写入。
5. `mm pr fix/card "Fix card layout"` 创建草稿 PR。通过 `github` 技能关联 Issue、查看测试、按授权合并，确认合并后的提交号。源码提交和运行发布分别跟踪。

## 部署与回滚

1. `mm stage <sha> plugins/github_card/main.cjs` 仅把选定版本写入对应草稿，不执行下载的代码。已有修改、部署专用文件或涉及外部资源时，用 checkout 逐项合并。独立发布插件需按注册版本准备完整目录和依赖。回滚可选择历史提交，保留本地配置和测试。
2. 由 coding 工作者用 `plugins publish` 提交修改，`reason` 包含仓库、提交号和模块路径。按要求测试、确认、跟踪候选。私有服务的实际准入仍绑定实现版本、镜像与授权。只有 `applied` 并核实版本后才记录上线。
3. 在基于当前主分支的记录分支执行 `mm plan <分支> record <模块路径> <home或standalone> <生效revision> <源码version> [部署差异文件...]`。核对 `plugins list`、`status` 和测试结果，按 `mm push <分支> record <digest> "<说明>" <相同参数...>` 写入记录。部署差异文件使用相对模块的路径。依赖清单的 revision 使用文件 SHA-256。通过 PR 合并记录，引用发布编号和源码提交。验证失败或仍待准入时保留上次生效记录。
