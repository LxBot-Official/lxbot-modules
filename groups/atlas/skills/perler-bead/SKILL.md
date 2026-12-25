---
name: perler-bead
description: 将图片转换为可直接按图实拼的高清 Mard（漫豆）标准色卡拼豆图纸 PNG 与用豆清单。内置开源核验的 291 色全套色表与常用套盒预设（24/48/72/96/120/144/221/291），采用 CIEDE2000 感知色差匹配、智能控色与去背裁剪，输出带四边坐标轴、1/5/10 格三级参考线、高对比 Mard 色号、原比例像素预览图及 2.6mm/5mm 成品尺寸换算的清晰图纸。当用户要求把角色、头像、表情包或插画做成拼豆图纸、像素拼豆模板或统计 Mard 豆数时使用。
---

# Mard 拼豆图纸生成 Skill (`perler-bead`)

本 Skill 基于沙箱内置的 `node` 与 `sharp` 运行（无需安装额外依赖），可将任意 PNG/JPG/WebP 图片转换为适合手机放大或打印实拼的 **Mard（漫豆）标准色卡拼豆图纸**。

## 脚本与数据路径

- 主生成脚本：`/agent/current/conversation/skills/perler-bead/scripts/generate_pattern.mjs`
- 色差与色卡库：`/agent/current/conversation/skills/perler-bead/scripts/color.mjs`
- 标准 Mard 色卡数据：`/agent/current/conversation/skills/perler-bead/scripts/mard_palette.json`
- 单元测试：`/agent/current/conversation/skills/perler-bead/scripts/test.mjs`

## 内置 Mard 色卡与套盒预设

`scripts/mard_palette.json` 收录开源交叉核验的 **291 色 Mard 全套色表**（覆盖 `A/B/C/D/E/F/G/H/M/P/Q/R/T/Y/ZG` 共 15 个系列）：

- 默认预设 `221`：国内拼豆圈最通用的标准 221 色（`A–H`、`M` 系列；自动匹配时默认排除透明豆 `H1`/`T1`，确保每个色块实体可拼，如需包含透明豆可加 `--include-transparent`）。
- 支持预设：`24`、`48`、`72`、`96`、`120`、`144`、`221`（默认）、`291` / `all`（全套含珠光/夜光/温变/透明扩展系列）。
- 支持 `--codes H2,H7,C3,A6,...` 指定手头现有色号自定义匹配。

## 快速使用

```bash
node /agent/current/conversation/skills/perler-bead/scripts/generate_pattern.mjs \
  <输入图片路径> \
  -o /workspace/out/pattern.png \
  --size 34 \
  --palette 221 \
  --max-colors 16 \
  --title "角色拼豆图纸"
```

命令会在 stdout 输出 JSON 汇总（网格宽高、总豆数、2.6mm/5mm 成品厘米尺寸、各 Mard 色号与用豆颗数）。

## 常用参数说明

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `-o, --output <path>` | 必填 | 输出高清拼豆图纸 PNG 路径 |
| `--size <W\|WxH>` | `32` | 目标宽度豆数（按主体比例自适应高度），或直接写 `WxH` |
| `--width <W>` / `--height <H>` | 自动 | 单独指定宽度或高度豆数 |
| `--palette <preset>` | `221` | Mard 套盒预设：`24\|48\|72\|96\|120\|144\|221\|291\|all` |
| `--codes <list>` | 无 | 逗号分隔的自定义 Mard 色号白名单 |
| `--include-transparent` | 关 | 允许匹配透明色号 `H1` / `T1` |
| `--max-colors <N>` | `16` | 最大颜色数上限（小挂件建议 `12–18`；`0` 表示不限制） |
| `--merge-delta <dE>` | `0` | 先合并 CIEDE2000 色差小于 `dE` 的极近色号（推荐 `6–10` 去除相近杂灰） |
| `--min-beads <K>` | `0` | 将少于 `K` 颗且非高对比重点色的碎色合并到最近色 |
| `--sample <mode>` | `smart` | 栅格采样：`smart`（默认平衡）、`dominant`（二次元/线稿最干净，避免描边混灰）、`avg`（柔和渐变）、`nearest`（像素画原图） |
| `--sharpen` | 关 | 栅格化前轻度锐化，适合略糊的截图或软边插画 |
| `--saturation <num>` | `1` | 饱和度倍率（如 `1.15` 让偏灰截图色彩更明快） |
| `--contrast <num>` | `1` | 线性对比度倍率（如 `1.1`） |
| `--remove-bg <mode>` | `auto` | 去背模式：`auto`（无透明通道且边缘纯色时自动 flood-fill）、`flood`（强制边缘去背）、`none`（不去背） |
| `--bg-tolerance <dE>` | `18` | `flood` 去背的 CIEDE2000 容差 |
| `--bg-color <#RRGGBB>` | 自动采样 | 手动指定背景色 |
| `--erode <px>` | `0` | 收缩透明边缘像素以去除背景杂边 |
| `--crop <x,y,w,h>` | 无 | 预处理前裁剪原图区域 |
| `--no-trim` | 自动裁剪 | 关闭自动裁剪透明留白 |
| `--pad <cells>` | `0` | 在裁剪后的主体四周额外保留的空格数 |
| `--alpha-threshold <0..1>` | `0.45` | 单格内前景覆盖率阈值，越高边缘越收紧 |
| `--remove-orphans <N>` | `2` | 移除面积 ≤ `N` 颗的独立悬空碎豆（`0` 关闭） |
| `--no-denoise` | 开启 | 关闭单颗相近噪点平滑 |
| `--cell-size <px>` | `34` | 输出图纸单格像素大小（建议 `28–36`，保证手机放大清晰） |
| `--title <text>` | 文件名 | 图纸顶部标题 |
| `--sort-legend <mode>` | `count` | 色号清单排序：`count`（按用豆数降序）或 `code`（按系列顺序） |
| `--preview-out <path>` | 无 | 额外导出独立原比例像素预览图 PNG |
| `--cutout-out <path>` | 无 | 额外导出预处理/去背后的 RGBA PNG 用于核查 |
| `--json <path>` | 无 | 导出包含二维色号矩阵的完整 JSON 数据 |

## 实拼出图最佳实践

1. **复杂背景先抠图再生成**：
   - 透明背景 PNG 直接传入即可；
   - 纯色或简单单色背景可直接用 `--remove-bg flood --bg-tolerance 18`；
   - 复杂场景背景（照片、游戏截图、有光影渐变的动漫帧）应先针对主体完成干净抠图（保存为透明背景 PNG）并用视觉核查无残留杂边后，再传给本脚本生成图纸。
2. **二次元/卡通角色推荐参数**：
   - 挂件尺寸推荐 `--size 32` 到 `36`（2.6mm 迷你豆约 8–10 cm）；
   - 推荐配合 `--sample dominant --sharpen --merge-delta 8 --max-colors 14`：可显著减少抗锯齿边缘造成的灰边碎色，同时保留眼睛高光、领结与配饰等高对比小色块。
3. **成品核验**：
   - 生成后建议用 `read` 工具直接查看输出 PNG，检查：轮廓是否干净无背景杂豆、关键五官/装饰是否清晰、格子内 Mard 色号文字无重叠、底部用豆清单与总豆数一致。

## 运行自测

```bash
node --test /agent/current/conversation/skills/perler-bead/scripts/test.mjs
```
