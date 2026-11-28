#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
把一组透明 PNG 帧拼成背屏宠物用的横向精灵图（sprite sheet）。

这是给「想换成自己的角色」的人用的通用工具，不依赖任何原始素材。

规格（和 index.html 里的 CSS 对应，别改）：
    单帧画布     400 x 340 px，RGBA
    角色高度     340 px，脚踩在 y=339（底边）
    角色水平居中  躯干质心落在 x=200
    sheet 布局   横向排列，N 帧就是 400*N x 340

用法：
    # 帧按文件名排序：frame_000.png, frame_001.png, ...
    python make_sheet.py frames/ -o ../server/pet/img/idle_sheet.webp

    # 也可以指定帧数、fps 和质量
    python make_sheet.py frames/ -o sheet.webp --fps 12 --quality 90

    # 只想先看看拼出来的长条对不对
    python make_sheet.py frames/ -o preview.png

输出 WebP 时默认 q90 + 保留 alpha：实测 PSNR ~39dB，肉眼和 PNG 没差别，
体积只有 1/3。WebView 原生支持 WebP。

拼好之后，改 server/pet/index.html 里对应的两处：
    1. background-size  = (400 * 帧数) px  340px  ->  实际显示宽度 px  340*比例
    2. animation        的 steps(帧数) 和总时长 (帧数 / fps)
"""
import argparse
import glob
import os
import sys

try:
    from PIL import Image
except ImportError:
    sys.exit("需要 Pillow：pip install pillow")

CANVAS_W, CANVAS_H = 400, 340


def collect(paths):
    files = []
    for p in paths:
        if os.path.isdir(p):
            files.extend(glob.glob(os.path.join(p, "*.png")))
        else:
            files.append(p)
    files = [f for f in files if os.path.isfile(f)]
    files.sort()
    return files


def check_frame(im, name):
    if im.mode != "RGBA":
        im = im.convert("RGBA")
    if im.size != (CANVAS_W, CANVAS_H):
        raise SystemExit(
            "帧尺寸不对：%s 是 %dx%d，要求 %dx%d\n"
            "先用绘图软件把每一帧画成 %dx%d 的透明画布，"
            "角色脚底贴着最后一行像素。"
            % (name, im.size[0], im.size[1], CANVAS_W, CANVAS_H, CANVAS_W, CANVAS_H)
        )
    return im


def main():
    ap = argparse.ArgumentParser(
        description="把透明 PNG 帧拼成横向精灵图（400x340 每帧）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("inputs", nargs="+", help="帧文件或目录（可给多个）")
    ap.add_argument("-o", "--out", required=True, help="输出文件（.webp 或 .png）")
    ap.add_argument("--fps", type=float, default=12.0, help="播放帧率，默认 12")
    ap.add_argument("--quality", type=int, default=90, help="WebP 质量，默认 90")
    ap.add_argument("--lossless", action="store_true", help="WebP 无损（体积会大很多）")
    ap.add_argument("--check", action="store_true", help="只校验帧，不输出")
    args = ap.parse_args()

    files = collect(args.inputs)
    if not files:
        raise SystemExit("没找到任何 PNG 帧")

    frames = []
    for f in files:
        with Image.open(f) as im:
            frames.append(check_frame(im, os.path.basename(f)))

    n = len(frames)
    print("读到 %d 帧" % n)

    # 画布是 400x340，角色脚踩 y=339。输出前顺手报一下质心，
    # 免得画歪了还以为是代码问题。
    cx = []
    for im in frames:
        a = im.split()[-1]
        w, h = a.size
        total = 0
        sx = 0
        px = a.load()
        for y in range(0, h, 2):
            for x in range(0, w, 2):
                v = px[x, y]
                if v:
                    total += v
                    sx += x * v
        cx.append(round(sx / total, 1) if total else 0.0)
    print("水平质心（越小越靠左，目标 200）: min=%.1f max=%.1f" % (min(cx), max(cx)))
    if max(cx) - min(cx) > 12:
        print("  ⚠ 抖动超过 12px，循环播放会左右晃。建议逐帧对齐躯干质心。")

    if args.check:
        print("--check：只校验，不输出")
        return 0

    sheet = Image.new("RGBA", (CANVAS_W * n, CANVAS_H), (0, 0, 0, 0))
    for i, im in enumerate(frames):
        sheet.paste(im, (i * CANVAS_W, 0))

    out = args.out
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    if out.lower().endswith(".webp"):
        sheet.save(out, "WEBP", quality=args.quality, lossless=args.lossless, method=6)
    else:
        sheet.save(out)

    size_kb = os.path.getsize(out) / 1024.0
    dur = n / args.fps
    print("")
    print("输出 : %s" % out)
    print("尺寸 : %d x %d  (%d 帧)" % (CANVAS_W * n, CANVAS_H, n))
    print("体积 : %.0f KB" % size_kb)
    print("时长 : %.3f 秒  (%g fps)" % (dur, args.fps))
    print("")
    print("index.html 里要改成：")
    print("  background-size: %.1fpx 122px;        /* 143.5 = 400/340*122 */"
          % (143.5 * n))
    print("  animation: xxx %.3fs steps(%d) infinite;"
          % (dur, n))
    return 0


if __name__ == "__main__":
    sys.exit(main())
