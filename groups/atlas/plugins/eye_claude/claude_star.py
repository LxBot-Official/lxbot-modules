#!/usr/bin/env python3
"""
Claude-logo (Anthropic spark) kaleidoscope star generator.

Traces the exact official Claude SVG path (12 asymmetric radial arms) and fills
each arm with a compressed strip of the entire input image, clipped to the
exact arm contour and meeting cleanly at the center.
"""

import argparse
import math
import os
import re

from PIL import Image, ImageChops, ImageDraw

# Official Anthropic Claude SVG path (Simple Icons, viewBox="0 0 24 24")
CLAUDE_SVG_PATH = (
    "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486"
    "-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522"
    ".4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886"
    "l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714"
    "-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686"
    " 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733"
    "-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674"
    "-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282"
    " 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947"
    ".2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433"
    "-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053"
    " 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657"
    "-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183"
    " 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857"
    "-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621"
    "l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107"
    "-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768"
    "-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496"
    " 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246"
    "L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793"
    "-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314"
    "-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164"
    "-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868"
    "-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467"
    ".2307-.2429 1.9064-1.3114Z"
)

# Indices of the 12 inner valleys separating the 12 radial arms
VALLEY_INDICES = [2, 19, 35, 61, 75, 89, 101, 114, 125, 135, 147, 159]



def parse_svg_path(d: str, bezier_steps: int = 12) -> list[tuple[float, float]]:
    """Parse the Claude SVG path string into a closed list of (x, y) vertices."""
    tokens = re.findall(r"[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)", d)
    pts: list[tuple[float, float]] = []
    x, y = 0.0, 0.0
    i = 0
    cmd = None
    while i < len(tokens):
        t = tokens[i]
        if t.isalpha():
            cmd = t
            i += 1
            if cmd in ("Z", "z"):
                continue
        if cmd == "m":
            x += float(tokens[i])
            y += float(tokens[i + 1])
            pts.append((x, y))
            i += 2
            cmd = "l"
        elif cmd == "l":
            x += float(tokens[i])
            y += float(tokens[i + 1])
            pts.append((x, y))
            i += 2
        elif cmd == "L":
            x = float(tokens[i])
            y = float(tokens[i + 1])
            pts.append((x, y))
            i += 2
        elif cmd == "h":
            x += float(tokens[i])
            pts.append((x, y))
            i += 1
        elif cmd == "v":
            y += float(tokens[i])
            pts.append((x, y))
            i += 1
        elif cmd == "c":
            x1, y1 = x + float(tokens[i]), y + float(tokens[i + 1])
            x2, y2 = x + float(tokens[i + 2]), y + float(tokens[i + 3])
            x3, y3 = x + float(tokens[i + 4]), y + float(tokens[i + 5])
            for s in range(1, bezier_steps + 1):
                u = s / bezier_steps
                px = (
                    (1 - u) ** 3 * x
                    + 3 * (1 - u) ** 2 * u * x1
                    + 3 * (1 - u) * u ** 2 * x2
                    + u ** 3 * x3
                )
                py = (
                    (1 - u) ** 3 * y
                    + 3 * (1 - u) ** 2 * u * y1
                    + 3 * (1 - u) * u ** 2 * y2
                    + u ** 3 * y3
                )
                pts.append((px, py))
            x, y = x3, y3
            i += 6
        else:
            raise ValueError(f"Unsupported SVG path command: {cmd!r}")
    return pts


def extract_arms(
    pts: list[tuple[float, float]],
    valley_indices: list[int],
    cx: float = 12.0,
    cy: float = 12.0,
):
    """Split the Claude polygon at the 12 valleys into 12 arm segments."""
    arms = []
    num_valleys = len(valley_indices)
    for k in range(num_valleys):
        i0 = valley_indices[k]
        i1 = valley_indices[(k + 1) % num_valleys]
        if i1 > i0:
            seg = pts[i0 : i1 + 1]
        else:
            seg = pts[i0:] + pts[: i1 + 1]

        # Furthest point from center defines the arm tip & primary radial direction
        tip = max(seg, key=lambda p: math.hypot(p[0] - cx, p[1] - cy))
        dx, dy = tip[0] - cx, tip[1] - cy
        length = math.hypot(dx, dy)
        angle = math.atan2(dy, dx)
        ux, uy = math.cos(angle), math.sin(angle)
        vx, vy = -uy, ux  # unit vector perpendicular to arm axis

        # Measure width and lateral center in the outer 75% of the arm
        # so the compressed image spans the full arm width without clipping to black
        outer_perps = [
            (p[0] - cx) * vx + (p[1] - cy) * vy
            for p in seg
            if (p[0] - cx) * ux + (p[1] - cy) * uy > 0.25 * length
        ]
        if outer_perps:
            p_min, p_max = min(outer_perps), max(outer_perps)
        else:
            all_perps = [(p[0] - cx) * vx + (p[1] - cy) * vy for p in seg]
            p_min, p_max = min(all_perps), max(all_perps)

        width = max(p_max - p_min, 0.5) * 1.02
        perp_offset = (p_min + p_max) / 2.0

        arms.append(
            {
                "index": k,
                "polygon": [(cx, cy)] + seg,
                "angle": angle,
                "length": length,
                "width": width,
                "perp_offset": perp_offset,
            }
        )
    return arms


def render_claude_kaleidoscope(
    input_path: str,
    output_path: str,
    size: int = 1000,
    background: str = "transparent",
    margin_ratio: float = 0.04,
    supersample: int = 2,
    overlay_alpha: float = 0.3,
) -> None:
    src = Image.open(input_path).convert("RGBA")
    src_w, src_h = src.size

    # Parse with bezier_steps=1 so valley indices match exactly, then we still get
    # smooth contours because the path has only one short cubic curve at idx 52.
    # Actually let's compute valley indices dynamically or keep bezier_steps=10
    # and match valley indices by finding local minima.
    pts = parse_svg_path(CLAUDE_SVG_PATH, bezier_steps=10)
    cx, cy = 12.0, 12.0

    # Find the 12 valleys dynamically (local minima of radius < 7.0)
    radii = [math.hypot(p[0] - cx, p[1] - cy) for p in pts]
    n = len(pts)
    valleys = [
        i
        for i in range(n)
        if radii[i] < radii[(i - 1) % n]
        and radii[i] <= radii[(i + 1) % n]
        and radii[i] < 7.0
    ]
    if len(valleys) != 12:
        raise RuntimeError(f"Expected 12 valleys in Claude SVG, found {len(valleys)}")

    arms = extract_arms(pts, valleys, cx=cx, cy=cy)

    work_size = size * supersample
    margin = work_size * margin_ratio
    scale = (work_size - 2.0 * margin) / 24.0
    offset_x = margin
    offset_y = margin

    canvas = Image.new("RGBA", (work_size, work_size), (0, 0, 0, 0))
    orange_bg = Image.new("RGBA", (work_size, work_size), (217, 119, 87, 255))
    canvas_cx = cx * scale + offset_x
    canvas_cy = cy * scale + offset_y

    for arm in arms:
        # Scale arm polygon to working canvas coordinates
        poly_px = [(px * scale + offset_x, py * scale + offset_y) for px, py in arm["polygon"]]

        # Create clip mask for this arm
        mask = Image.new("L", (work_size, work_size), 0)
        ImageDraw.Draw(mask).polygon(poly_px, fill=255)

        # Map each destination pixel (X, Y) inside the arm back to source (sx, sy)
        # Arm local basis in canvas pixels:
        #   u_dir = (cos(angle), sin(angle))  -> along arm from center (0) to tip (L_px)
        #   v_dir = (-sin(angle), cos(angle)) -> across arm width
        ang = arm["angle"]
        ux, uy = math.cos(ang), math.sin(ang)
        vx, vy = -uy, ux

        L_px = arm["length"] * scale
        W_px = arm["width"] * scale
        perp_off_px = arm["perp_offset"] * scale

        # Forward mapping (src -> dst):
        #   sx in [0, src_w] -> across arm: v_local = (sx / src_w - 0.5) * W_px + perp_off_px
        #   sy in [0, src_h] -> along arm:  u_local = (1.0 - sy / src_h) * L_px
        #   dst = (canvas_cx + u_local * ux + v_local * vx,
        #          canvas_cy + u_local * uy + v_local * vy)
        #
        # Inverse mapping (dst (X, Y) -> src (sx, sy)):
        #   dx = X - canvas_cx, dy = Y - canvas_cy
        #   u_local = dx * ux + dy * uy
        #   v_local = dx * vx + dy * vy
        #   sx = ((v_local - perp_off_px) / W_px + 0.5) * src_w
        #   sy = (1.0 - u_local / L_px) * src_h
        a = (src_w / W_px) * vx
        b = (src_w / W_px) * vy
        c = (src_w / W_px) * (-(canvas_cx * vx + canvas_cy * vy) - perp_off_px) + 0.5 * src_w

        d_coef = -(src_h / L_px) * ux
        e_coef = -(src_h / L_px) * uy
        f_coef = (src_h / L_px) * (canvas_cx * ux + canvas_cy * uy) + src_h

        transformed = src.transform(
            (work_size, work_size),
            Image.Transform.AFFINE,
            (a, b, c, d_coef, e_coef, f_coef),
            resample=Image.Resampling.BICUBIC,
        )

        # Lay Claude terracotta orange (#D97757) underneath the transformed arm,
        # alpha-composite the transformed image on top so transparent regions show orange,
        # then clip to this arm's exact polygon mask.
        arm_filled = Image.alpha_composite(orange_bg, transformed)
        arm_layer = Image.new("RGBA", (work_size, work_size), (0, 0, 0, 0))
        arm_layer.paste(arm_filled, (0, 0), mask=mask)
        canvas = Image.alpha_composite(canvas, arm_layer)

    # Apply translucent Claude terracotta orange (#D97757) overlay across the star
    clamped_alpha = max(0.0, min(1.0, overlay_alpha))
    if clamped_alpha > 0.0:
        alpha_byte = round(clamped_alpha * 255)
        orange_overlay = Image.new("RGBA", (work_size, work_size), (217, 119, 87, alpha_byte))
        canvas = Image.alpha_composite(canvas, orange_overlay)

    # Also apply a master outer mask of the full Claude silhouette to guarantee
    # crisp anti-aliased outer edges without any sub-pixel seam artifacts
    full_poly_px = [(px * scale + offset_x, py * scale + offset_y) for px, py in pts]
    master_mask = Image.new("L", (work_size, work_size), 0)
    ImageDraw.Draw(master_mask).polygon(full_poly_px, fill=255)
    canvas.putalpha(ImageChops.multiply(canvas.getchannel("A"), master_mask))

    # Downsample to target size
    if supersample > 1:
        canvas = canvas.resize((size, size), Image.Resampling.LANCZOS)

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    if background.lower() == "transparent":
        canvas.save(output_path, "PNG")
    else:
        bg_img = Image.new("RGBA", (size, size), background)
        out = Image.alpha_composite(bg_img, canvas).convert("RGB")
        out.save(output_path, "PNG")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Claude-star kaleidoscope image.")
    parser.add_argument("--input", "-i", required=True, help="Input image path")
    parser.add_argument("--output", "-o", required=True, help="Output PNG path")
    parser.add_argument("--size", "-s", type=int, default=1000, help="Output square size in px")
    parser.add_argument(
        "--bg",
        default="transparent",
        help="Background color (e.g. 'transparent', 'white', '#ffffff')",
    )
    parser.add_argument(
        "--overlay-alpha",
        type=float,
        default=0.3,
        help="Alpha opacity (0.0-1.0) of the Claude terracotta orange (#D97757) overlay",
    )
    args = parser.parse_args()

    render_claude_kaleidoscope(
        input_path=args.input,
        output_path=args.output,
        size=args.size,
        background=args.bg,
        overlay_alpha=args.overlay_alpha,
    )
    print(
        f"Generated {args.output} ({args.size}x{args.size}, bg={args.bg}, "
        f"overlay_alpha={args.overlay_alpha})"
    )


if __name__ == "__main__":
    main()
