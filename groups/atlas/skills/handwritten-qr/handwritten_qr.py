"""离线艺术 QR：用可变填充码字拟合墨迹，重算纠错码，并复读 PNG。"""
import argparse
from io import BytesIO
from pathlib import Path
import shutil
import subprocess
import sys
from urllib.parse import urlsplit

import cv2
from fontTools.ttLib import TTFont, TTLibError
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
import qrcode as qr
import zxingcpp as zx

VERSION, EC = 6, qr.constants.ERROR_CORRECT_L
N = 4 * VERSION + 17
BLOCKS = qr.base.rs_blocks(VERSION, EC)
K, D, T = len(BLOCKS), BLOCKS[0].data_count, BLOCKS[0].total_count
S = 32  # 内部采样：像素/模块
SIDE = S * N
Y, X = np.mgrid[:N, :N]
CENTER = np.s_[S // 2::S, S // 2::S]


def payload(url):
    parts = urlsplit(url)
    if (not url.isascii() or not url.isprintable() or ' ' in url or
            parts.scheme not in ('http', 'https') or not parts.hostname):
        raise ValueError('请用完整的 HTTP(S) ASCII 网址，中文域名用 IDNA，中文路径先百分号编码')
    if len(url) > 56:
        raise ValueError(f'网址过长：{len(url)} 字节；本艺术模板上限 56，请缩短后再试')
    b = qr.util.BitBuffer()
    b.put(4, 4)  # byte mode
    b.put(len(url), 8)
    for byte in url.encode('ascii'):
        b.put(byte, 8)
    b.put(0, 4)  # 完整终止符；至此已字节对齐，前缀不可变
    fixed = len(b.buffer)
    for i in range(K * D - fixed):
        b.put((236, 17)[i % 2], 8)
    return b, fixed


class Grid(qr.QRCode):
    def map_data(self, data, mask_pattern):
        # 功能格已写入，剩余位置按 QR 蛇形顺序依次接收交织码字。
        positions = []
        for j, col in enumerate(range(N - 1, 0, -2)):
            col -= int(col <= 6)
            for y in (range(N) if j % 2 else reversed(range(N))):
                for x in (col, col - 1):
                    if self.modules[y][x] is None:
                        positions.append(y * N + x)
        self.pos = np.array(positions[:T * K * 8]).reshape(T, K, 8)
        super().map_data(data, mask_pattern)


def grid(b, mask):
    code = Grid(version=VERSION, error_correction=EC, border=0, mask_pattern=mask)
    code.data_cache = qr.util.create_bytes(b, BLOCKS)
    code.make(fit=False)
    return np.array(code.modules, np.uint8), code.pos


def influence():
    # 单独翻转一位，得到数据及 RS 校验位的线性响应；两个块规格相同。
    b = qr.util.BitBuffer()
    basis = []
    for i in range(D * 8):
        b.buffer = [0] * D
        b.buffer[i // 8] = 128 >> (i % 8)
        basis.append(qr.util.create_bytes(b, BLOCKS[:1]))
    return np.unpackbits(np.array(basis, np.uint8), axis=1).T.copy()


def solve(b, fixed, base, pos, a, target, priority, mask):
    out = qr.util.BitBuffer()
    out.buffer = b.buffer.copy()
    for block in range(K):
        skip = max(0, fixed - block * D)
        p = pos[:, block].ravel()
        delta = (base ^ target).ravel()[p]
        # 整数的低位是右端项，其余位是填充位系数。优先收下笔画约束，
        # 遇到矛盾跳过低优先级行；数据位本身保证满秩。
        packed = np.packbits(np.column_stack((delta, a[:, skip * 8:])), axis=1, bitorder='little')
        pivots = {}
        for i in np.argsort(-priority.ravel()[p]):
            row = int.from_bytes(packed[i].tobytes(), 'little')
            while row > 1:
                bit = row.bit_length() - 1
                if bit not in pivots:
                    pivots[bit] = row
                    break
                row ^= pivots[bit]
        if len(pivots) != 8 * (D - skip):
            raise ValueError('填充位求解失败，请核对 qrcode 依赖版本')
        v = 1
        for bit, row in sorted(pivots.items()):
            if (row & v).bit_count() % 2:
                v |= 1 << bit
        bits = np.unpackbits(np.frombuffer((v >> 1).to_bytes(D - skip, 'little'), np.uint8), bitorder='little')
        for i, byte in enumerate(np.packbits(bits), block * D + skip):
            out.buffer[i] ^= int(byte)
    return grid(out, mask)[0]


def get_font(args, text):
    if args.font:
        candidates = [(args.font, args.font_index)]
    else:
        candidates = []
        if shutil.which('fc-match'):
            for family in ['Noto Serif CJK SC:style=Bold', 'serif:lang=zh', 'serif:style=Bold']:
                s = subprocess.run(['fc-match', '-f', '%{file}|%{index}', family],
                                   capture_output=True, text=True, timeout=5).stdout
                if '|' in s:
                    name, idx = s.rsplit('|', 1)
                    candidates.append((name, int(idx or 0)))
        candidates += [(name, 0) for name in ('simkai.ttf', 'msyh.ttc', 'PingFang.ttc',
                                               'DejaVuSerif-Bold.ttf', 'arial.ttf')]
    for path, index in candidates:
        try:
            f = ImageFont.truetype(path, 384, index=index)
            with TTFont(f.path, fontNumber=index, lazy=True) as tt:
                cmap = tt.getBestCmap() or {}
                if all(ord(c) in cmap for c in text if not c.isspace()):
                    return f
        except (OSError, TTLibError, ValueError):
            continue
    raise ValueError('找不到能显示全部文字的字体，请指定 --font 和正确的 --font-index')


def source(args):
    if args.image:
        with Image.open(args.image, formats=['PNG', 'JPEG', 'BMP', 'WEBP']) as im:
            if im.width * im.height > 16000000:
                raise ValueError('字图过大，请缩至 1600 万像素以内')
            im = ImageOps.exif_transpose(im).convert('RGBA')
            paper = Image.new('L', im.size, 255)
            paper.paste(im.convert('L'), mask=im.getchannel('A'))
            ink = np.uint8(np.array(paper) < 128)
    else:
        text = args.text.strip()
        if not text or len(text) > 8 or not text.isprintable():
            raise ValueError('文字请用单行 1～8 个可打印字符')
        f = get_font(args, text)
        vertical = args.layout == 'vertical' or (args.layout == 'auto' and len(text) == 2 and not text.isascii())
        lines = list(text) if vertical else [text]
        art = Image.new('L', (4352 if not vertical else 1024, 448 * len(lines) + 256))
        pen = ImageDraw.Draw(art)
        for i, line in enumerate(lines):
            cx = art.width // 2
            if vertical and len(lines) == 2:
                cx += (2 * i - 1) * 22
            pen.text((cx, 320 + i * 400), line, anchor='mm', font=f, fill=255)
        ink = np.uint8(np.array(art) >= 128)
    x, y, w, h = cv2.boundingRect(ink)
    if min(w, h) == 0:
        raise ValueError('没有检测到黑色笔画；请用白底或透明底黑字')
    ink = ink[y:y+h, x:x+w]
    if ink.mean() > .74 or ink.mean() < .012 or max(w, h) > 9 * min(w, h):
        raise ValueError('笔画过密、过稀或长宽比过大，请换简洁的白底黑字图或缩短文字')
    return ink


def distance(ink, args):
    h, w = ink.shape
    # 长条作品横穿或纵穿；方形作品避让三个定位角。
    scale = max(min(bw / w, bh / h) for bw, bh in [(38, 22), (22, 38), (24, 24)])
    w, h = round(w * scale * S), round(h * scale * S)
    raw = np.zeros((SIDE, SIDE), np.uint8)
    top, left = (SIDE - h) // 2, (SIDE - w) // 2
    raw[top:top+h, left:left+w] = cv2.resize(ink * 255, (w, h), interpolation=cv2.INTER_AREA)
    if args.text:
        # 轻微行笔倾斜，长竖排按局部高度起伏，避免整行偏出画布。
        y, x = np.mgrid[:SIDE, :SIDE].astype(np.float32) / S
        dx = .65 * np.sin((y - 20) * .24) + .14 * np.sin(x * .65 + y * .53)
        dy = .085 * (x - 20) + .18 * np.sin((x + y) * .55)
        raw = cv2.remap(raw, (x + dx) * S, (y + dy) * S, cv2.INTER_LINEAR)
    binary = np.uint8(raw >= 128)
    if binary.sum() < 9 * S * S:
        raise ValueError('缩放后有效笔画太少，请改用粗笔画或更短的文字')
    def dt(im):
        return cv2.distanceTransform(im, cv2.DIST_L2, 5)
    return (dt(binary) - dt(1 - binary)) / S + args.ink


def placements(dist, bases, locked):
    # 比较八种掩码与亚格偏移，尽量让笔画绕开固定白格和功能区。
    y, x = np.where(locked)
    weights = np.where((x == 6) | (y == 6), 2.0, 1.0)
    options = []
    for dy in range(-32, 33, 4):
        for dx in range(-32, 33, 4):
            d = dist[(y*S + S//2 - dy).clip(0, SIDE-1), (x*S + S//2 - dx).clip(0, SIDE-1)]
            cost = np.where(bases[:, y, x], .23 * (d < 0) * (d + 1.15).clip(0, 1),
                            3 * (d + .38).clip(0, 1.7))
            for m, c in enumerate(cost @ weights):
                options.append((c + .00036 * (dx**2 + dy**2), m, dx, dy))
    used = set()
    for _, mask, dx, dy in sorted(options):
        if mask not in used:
            used.add(mask)
            yield mask, cv2.warpAffine(dist, np.float32([[1, 0, dx], [0, 1, dy]]),
                                       (SIDE, SIDE), borderValue=-9)


def render(mat, dist, rng, strong):
    d = dist[CENTER]
    def noise(rows, cols):
        return cv2.resize(rng.standard_normal((rows, cols), dtype=np.float32),
                          (SIDE, SIDE), interpolation=cv2.INTER_CUBIC)
    # 在边缘附近插值修正笔画；背景独立画点，飞白沿横向与纵向叠加。
    safe = .36 if strong else .31
    shift = np.where(mat == 0, -np.maximum(d + safe, 0),
                     np.where((d > -.28) & (d < safe), safe - d, 0))
    field = dist + cv2.resize(shift, (SIDE, SIDE), interpolation=cv2.INTER_CUBIC)
    field += .045 * noise(100, 100) + .02 * noise(520, 520)
    brush = (noise(800, 14) + .66 * noise(18, 800) + .6 * noise(60, 60) - .9).clip(0, 3)
    ink = np.uint8((field * S + .5).clip(0, 1) * (255 - brush * 24))
    for y, x in zip(*np.where((mat == 1) & (d <= -.28))):
        cx, cy = x*S + S//2, y*S + S//2
        jitter = rng.integers(-1, 2, 2)
        tone = int(rng.integers(213, 238) if strong else rng.integers(186, 224))
        cv2.circle(ink, (cx + int(jitter[0]), cy + int(jitter[1])), 15 if strong else 14, tone, -1, cv2.LINE_AA)
    # 强制采样核心与求出的码完全一致；不借用纠错额度涂改模块。
    for y, x in np.ndindex(mat.shape):
        cy, cx = y*S + S//2, x*S + S//2
        r = 9 if strong else 7
        core = ink[cy-r:cy+r, cx-r:cx+r]
        if mat[y, x]:
            np.maximum(core, 180, out=core)
        else:
            core.fill(0)
    alignment = qr.util.pattern_position(VERSION)[-1] - 2
    for x, y, width in [(0, 0, 7), (N-7, 0, 7), (0, N-7, 7), (alignment, alignment, 5)]:
        for ring in range(3):
            a, b = (x+ring)*S, (y+ring)*S
            u, v = (x+width-ring)*S-1, (y+width-ring)*S-1
            color, r = (0 if ring == 1 else 242), 5
            cv2.rectangle(ink, (a+r, b), (u-r, v), color, -1)
            cv2.rectangle(ink, (a, b+r), (u, v-r), color, -1)
            for cx in (a+r, u-r):
                for cy in (b+r, v-r):
                    cv2.circle(ink, (cx, cy), r, color, -1)
    return np.pad(255 - ink, S*4, constant_values=255)


def checked(image, width, mat, url):
    img = Image.fromarray(image).resize((width, width), Image.Resampling.LANCZOS)
    stream = BytesIO()
    img.save(stream, 'PNG')
    px = np.array(Image.open(BytesIO(stream.getvalue())))
    idx = ((np.arange(N) + 4.5) * width / (N+8)).astype(int)
    if not np.array_equal(px[idx[:, None], idx] < 128, mat):
        return None
    scan = zx.read_barcode(px, formats=zx.BarcodeFormat.QRCode)
    if scan is not None and scan.bytes == url.encode('ascii'):
        return stream.getvalue()
    return None


def generate(args):
    b, fixed = payload(args.url)
    dist = distance(source(args), args)
    bases, positions = zip(*(grid(b, m) for m in range(8)))
    pos = positions[0]
    locked = np.ones(N*N, bool)
    locked[pos.ravel()] = False
    locked[pos[:fixed, 0].ravel()] = True  # 56 字节限制使前缀始终在第一块内
    a = influence()
    for mask, placed in placements(dist, np.stack(bases), locked.reshape(N, N)):
        rng = np.random.default_rng(args.seed + mask)
        d = placed[CENTER]
        target = np.uint8(d > 0)
        far = d < -1.55
        target[far] = rng.random(far.sum()) < .34
        priority = 2 * np.exp(np.minimum(1.4 * d, 0)) + .8 * target * ~far + rng.random(d.shape) * .25
        mat = solve(b, fixed, bases[mask], pos, a, target, priority, mask)
        for strong in (False, True):
            art = render(mat, placed, rng, strong)
            full = checked(art, args.size, mat, args.url)
            preview = checked(art, 480, mat, args.url)
            if full and preview:
                return full, preview, mask
    raise ValueError('八种掩码均未通过成品回读；请缩短网址、简化字图或换 --seed，未写入图片')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--url', required=True, help='HTTP(S) ASCII 网址，最多 56 字节')
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument('--text', help='1～8 字，推荐 1～2 字')
    group.add_argument('--image', type=Path, help='黑字白底或透明底 PNG/JPEG/BMP/WebP')
    p.add_argument('--font', help='TTF/OTF/TTC 字体路径')
    p.add_argument('--font-index', type=int, default=0, help='TTC 子字体序号，默认 0')
    p.add_argument('--layout', choices=('auto', 'horizontal', 'vertical'), default='auto')
    p.add_argument('--ink', type=float, default=.09, help='笔画增厚量（模块），-0.15 到 0.4')
    p.add_argument('--seed', type=int, default=42, help='非负随机种子')
    p.add_argument('--size', type=int, default=1176, help='主图宽高 480～3000')
    p.add_argument('--out', type=Path, required=True, help='输出 PNG 路径')
    p.add_argument('--preview', type=Path, help='另存 480 像素 PNG 预览')
    args = p.parse_args()
    if args.font_index and not args.font:
        p.error('--font-index 须与 --font 一起传入')
    if not (-.15 <= args.ink <= .4 and 480 <= args.size <= 3000 and args.seed >= 0 and args.font_index >= 0):
        p.error('请检查 --ink、--size、--seed、--font-index 的范围')
    if args.image and (args.font or args.font_index or args.layout != 'auto'):
        p.error('字图模式不接受字体或排版选项')
    try:
        paths = [f for f in (args.out, args.preview) if f]
        inputs = [Path(i).resolve() for i in (args.image, args.font) if i]
        if len(set(f.resolve() for f in paths)) != len(paths) or any(
                f.suffix.lower() != '.png' or f.resolve() in inputs for f in paths):
            p.error('输出必须为不同的 PNG 路径且不能覆盖输入')
        cv2.setNumThreads(1)
        full, preview, mask = generate(args)
        for path, png in zip(paths, (full, preview)):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(png)
        print(f'成功：V6-L mask={mask}；ZXing 原图与 480px 逐字节一致，模块中心零差异。非标准填充，请实机试扫。')
    except (ValueError, OSError, cv2.error, Image.DecompressionBombError, subprocess.SubprocessError) as exc:
        p.error(str(exc))


if __name__ == '__main__':
    main()
