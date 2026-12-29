---
name: handwritten-qr
description: 离线生成手写风格艺术二维码，把短网址与文字、字体或自备黑白字图融合，输出经过解码校验的 PNG 和预览。适合签名字码、书法字码和手绘二维码。
---

# 手写艺术二维码

先确认要编码的**完整网址**和要在画面中展示的**文字或字图**。两者互相独立，扫码只会得到网址。用户有手写稿时优先用 `--image`，没有则用 `--text`，想接近毛笔字可以另传有使用权的书法字体。程序不联网、不访问网址，也不代为缩短网址。

![合成手写 Hi 示例，内容为 https://example.org/](examples/preview.png)

## 安装与运行

建议 Python 3.11 或 3.12。在解压出的 `handwritten-qr` 目录执行；如技能目录只读，在可写工作目录创建环境，并给脚本、依赖表和输入文件使用实际路径。不要把环境或输出写进只读技能目录。

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
```

Windows 可改用 `py -3 -m venv .venv`，在命令提示符执行 `.venv\Scripts\activate.bat`。装好依赖后生成过程可以完全离线；如需离线安装，可事先在相同平台与 Python 版本上用 `python -m pip download -r requirements.txt -d wheels` 备好依赖，再用 `python -m pip install --no-index --find-links wheels -r requirements.txt`。包内没有字体或第三方运行库。

```sh
# 复现示例：程序绘制的合成黑白稿，不依赖系统字体
python handwritten_qr.py --url 'https://example.org/' --image examples/ink.png --ink -0.08 --out hi.png --preview hi-small.png

# 系统字体模式；需本机安装能显示这些字的字体
python handwritten_qr.py --url 'https://example.org/' --text 清风 --out breeze.png --preview breeze-small.png

# 指定自己的字体，把 my-brush.ttf 换成实际路径
python handwritten_qr.py --url 'https://example.org/' --text 春风 --font my-brush.ttf --layout vertical --out spring.png
```

示例按 POSIX shell 书写；Windows 命令提示符请用双引号。处理用户输入时用参数数组调用脚本，不要把网址、文字或路径拼进 shell 命令。

## 参数与交付

- `--url`：HTTP(S) ASCII 网址，最多 **56 字节**，这是本模板为绘图设置的上限。中文域名用 IDNA，路径和查询中的中文先做百分号编码。保留尾斜杠和查询参数，不要自行改写用户网址。
- `--text` 和 `--image` 二选一。文字单行 1～8 字，推荐 1～2 个汉字或几个拉丁字母。`--layout auto` 遇到两个含非 ASCII 的字符用竖排，其他用横排；也可指定 `vertical`、`horizontal`。默认尝试匹配系统字体，失败请用 `--font` 指定 TTF/OTF/TTC；字体集合用 `--font-index` 选择从 0 起算的子字体。系统字体只增加倾斜与墨纹，不会仿写特定人的笔迹。
- 字图接受 PNG、JPEG、BMP、WebP，最多 1600 万像素，白底或透明底、黑色实笔，自动裁掉外部留白。最好先去噪和清理孤点；细线、密集复杂图形或多个字挤在一起会影响辨认。
- `--ink` 在 −0.15～0.4 模块之间调整笔画粗细，默认 0.09；字糊在一起就调小，笔画断裂可调大。`--seed` 非负整数，默认 42，可换种子微调背景点阵和墨迹。
- `--out` 必填，导出灰度 PNG，`--size` 默认 1176，可选 480～3000；`--preview` 可另存 480 像素 PNG。请使用新路径，成功会覆盖同名文件。参数错误、求解或复读失败会报错并非零退出，不要交付旧文件。用 `python handwritten_qr.py --help` 查看选项。
- 只交付成功复读的成品；先查看预览确认字形可辨。保留四边白色静区，优先发送原 PNG，不要裁剪、叠图或重压缩。不能辨认时换简洁字稿、加粗或缩短文字；解码失败则先缩短网址、换种子或简化字图。

## 原理与限制

固定 QR V6-L（41×41）。保留字节模式、长度、网址和完整终止符，用后面的填充位作为变量。按二维码交织顺序建立数据位与 Reed–Solomon 校验位的 GF(2) 线性关系，比较八种掩码及亚格平移，优先满足笔画附近的约束，再重算校验码。按字图的有符号距离调整笔锋，加入飞白、圆点与圆角定位框。不会把一张不透明字图直接盖在二维码上。

**非标准填充**：终止符后不再固定交替使用 `EC 11`（十六进制），艺术化的模块外形和掩码选择也不同于普通生成器。每次对成品和 480 像素版检查全部模块中心，再用 ZXing-C++ 回读 PNG，要求原始字节与输入网址完全相同。该检查不代表所有严格解码器、手机、打印尺寸或压缩渠道都能识别。L 级纠错余量有限，发布前请在目标设备实扫；支付、票证或要求严格合规的场景请改用标准二维码。
