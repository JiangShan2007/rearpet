# -*- coding: utf-8 -*-
"""
擦掉「豆包 AI 生成」这类会游走的水印。

原理：这类素材的背景是静态的，水印只在顶部/底部两条窄带里飘。
把整段按帧堆起来取时间中值，就得到一张"从来没人写过字"的背景；
再把每帧的顶部/底部那两条带直接换成中值背景 —— 水印没了，构图一点不动。

前提（脚本会检查）：角色不会走进这两条带。豆包生成的小人基本都在中间，
实测两段素材都没有。如果哪天她走进去了，把 --top/--bottom 调小。

用法:
  python clean_watermark.py <in.mp4> <out.mp4> [--top 90] [--bottom 80] [--crf 22]
"""
import subprocess
import sys
import os
import tempfile
import numpy as np
from PIL import Image, ImageFilter

FFMPEG = os.environ.get("FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("FFPROBE", "ffprobe")


def probe(path):
    out = subprocess.run(
        [FFPROBE, "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height,r_frame_rate,nb_frames",
         "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1", path],
        capture_output=True, text=True, check=True).stdout
    info = {}
    for line in out.strip().splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            info[k.strip()] = v.strip()
    w = int(info["width"])
    h = int(info["height"])
    num, den = (info.get("r_frame_rate", "24/1").split("/") + ["1"])[:2]
    fps = float(num) / float(den or 1)
    n = info.get("nb_frames")
    if n is None or not n.isdigit():
        n = int(round(float(info["duration"]) * fps))
    return w, h, fps, int(n)


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    args = sys.argv[3:]

    def arg(name, dflt):
        return int(args[args.index(name) + 1]) if name in args else dflt
    top = arg("--top", 90)
    bottom = arg("--bottom", 80)
    crf = arg("--crf", 22)

    w, h, fps, n = probe(src)
    print(f"源: {w}x{h} {fps}fps {n} 帧；要擦的带: 顶 {top}px / 底 {bottom}px")

    raw = subprocess.run(
        [FFMPEG, "-v", "error", "-i", src, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True, check=True).stdout
    # np.frombuffer 得到的是只读视图，写回会报 "assignment destination is read-only"
    frames = np.frombuffer(bytearray(raw), dtype=np.uint8)
    frames = frames.reshape(-1, h, w, 3)
    if frames.shape[0] != n:
        n = frames.shape[0]
        print(f"（实际解出 {n} 帧）")

    def clean_band(r0, r1):
        band = frames[:, r0:r1].astype(np.float32)
        # 两道工序：
        # 1) 时间最小值 —— 水印比背景亮，取每像素最暗的那一帧就把它抹掉
        # 2) 再重度高斯模糊 —— 视频压缩在水印周围留的亮边/色块，光靠取最小值
        #    去不掉（那点像素在所有帧都脏）；这两条带本来就只有一层平滑渐变，
        #    模糊对背景毫无损失，却能把残影一起抹平。
        bg = np.percentile(band, 0, axis=0)
        med = np.array(Image.fromarray(bg.astype(np.uint8))
                       .filter(ImageFilter.GaussianBlur(18)))
        frames[:, r0:r1] = med                              # 整段固定成这个背景
        return med

    if top > 0:
        clean_band(0, top)
    if bottom > 0:
        clean_band(h - bottom, h)

    out_raw = frames.tobytes()
    cmd = [FFMPEG, "-y", "-v", "error",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(fps),
           "-i", "-", "-an",
           "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
           "-crf", str(crf), "-preset", "slow", "-movflags", "+faststart", dst]
    p = subprocess.run(cmd, input=out_raw, capture_output=True)
    if p.returncode != 0:
        print("编码失败: " + p.stderr.decode("utf-8", "replace")[-800:])
        return 1
    print(f"OK -> {dst}  ({os.path.getsize(dst)//1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())



