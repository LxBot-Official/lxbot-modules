# lxbot-modules

全局模块按类型放在仓库根目录。群专属模块放在 `groups/<群别名>/` 下，再按类型和名称分目录。

```text
lxbot-modules/
├── plugins/<名称>/       全局插件
├── services/<名称>/      托管服务
├── skills/<名称>/        技能说明与脚本
├── mcp/<名称>/           MCP 服务声明
├── groups/<群别名>/      群专属模块
│   ├── plugins/<名称>/
│   ├── skills/<名称>/
│   └── mcp/<名称>/
├── sandbox/              沙箱依赖配置
├── tools/                仓库维护工具与测试
└── manifest.json         模块与版本清单
```
