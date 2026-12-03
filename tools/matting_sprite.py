# -*- coding: utf-8 -*-
"""
从 AI 素材里抠出一个"能跟手走"的角色小图。

问题：这类素材的背景是渐变 + 柔光，colorkey 抠不干净，直接叠上去会看见一块方框。

做法：背景是平滑的，所以对每一帧用画面边缘像素拟合一个二次曲面 B(x,y)
（边缘那块她从不进入），再把 B 减掉、截断到 >=0。得到的图里背景≈纯黑，
用 CSS 的 mix-blend-mode:screen 叠到任何底色上时，纯黑等于全透明 ——
她本人保持原样，背景彻底消失，平移也不会有边。

用法:
  python matting_sprite.py <in.mp4> <out.mp4> --crop x,y,w,h [--scale WxH] [--crf 22]
"""
import subprocess
import sys
import os
import numpy as np

FFMPEG = os.environ.get("FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("FFPROBE", "ffprobe")


def probe_wh(path):
    out = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0",
                          "-show_entries", "stream=width,height,r_frame_rate",
                          "-of", "default=noprint_wrappers=1", path],
                         capture_output=True, text=True, check=True).stdout
    d = {}
    for line in out.strip().splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    num, den = (d.get("r_frame_rate", "24/1").split("/") + ["1"])[:2]
    return int(d["width"]), int(d["height"]), float(num) / float(den or 1)


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    a = sys.argv[3:]

    def val(name, dflt):
        return a[a.index(name) + 1] if name in a else dflt

    crop = val("--crop", None)
    scale = val("--scale", None)
    crf = val("--crf", "22")

    w, h, fps = probe_wh(src)
    raw = subprocess.run([FFMPEG, "-v", "error", "-i", src, "-f", "rawvideo",
                          "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    frames = np.frombuffer(bytearray(raw), dtype=np.uint8).reshape(-1, h, w, 3)
    n = len(frames)
    print(f"源 {w}x{h} {fps}fps {n} 帧")

    # --- 用边缘像素拟合背景曲面（她在中间，边上一定是背景） ---
    m = max(8, int(min(w, h) * 0.06))          # 边带宽度
    ys, xs = np.mgrid[0:h, 0:w]
    edge = (xs < m) | (xs >= w - m) | (ys < m) | (ys >= h - m)
    ex = (xs[edge].astype(np.float32) / w) - 0.5
    ey = (ys[edge].astype(np.float32) / h) - 0.5
    A = np.stack([np.ones_like(ex), ex, ey, ex * ex, ex * ey, ey * ey], axis=1)

    gx = (xs.astype(np.float32) / w) - 0.5
    gy = (ys.astype(np.float32) / h) - 0.5
    G = np.stack([np.ones_like(gx), gx, gy, gx * gx, gx * gy, gy * gy], axis=-1)

    # 背景在整段里基本不动：用所有帧的均值拟合一次就够，省时间也稳
    mean = frames.astype(np.float32).mean(axis=0)
    B = np.zeros((h, w, 3), dtype=np.float32)
    for c in range(3):
        coef, *_ = np.linalg.lstsq(A, mean[:, :, c][edge], rcond=None)
        B[:, :, c] = G @ coef

    # 拟合出来的 B 总会差几个色阶，减完背景还剩一点微亮 —— screen 混合下那点微亮
    # 就是一块跟着她走的淡淡方框。多减一个偏置（bias）把它压成纯黑：
    # 低于 t0 的直接归零，这样叠上去才是真正的"只有她"。
    bias = float(val("--bias", "8"))
    t0 = 4.0
    diff = frames.astype(np.float32) - B[None] - bias
    diff[diff < t0] = 0.0

    # --plate：把拟合出来的背景单独存成一张 PNG，视频本身保留原色。
    # 页面里按 |帧 - 背景| 逐像素算 alpha —— 这样她的颜色一点不掉，
    # 背景又能变成全透明（"把背景减掉"的做法会让她整体发暗）。
    plate_path = val("--plate", None)
    if plate_path:
        out = frames.copy()                        # 原色
    else:
        out = np.clip(diff, 0, 255).astype(np.uint8)
    want_alpha = ("--alpha" in a) and not plate_path
    if want_alpha:
        a_src = np.clip(diff.max(axis=3), 0, 255)          # 每像素最大差值
        alpha = np.clip((a_src - 2.0) * 3.0, 0, 255)       # 软一点的门槛，保留边缘
        # 3x3 最大值再稍微模糊：填掉她内部极暗处可能破的洞
        pad = np.pad(alpha, ((0, 0), (1, 1), (1, 1)), mode="edge")
        grown = np.maximum.reduce([pad[:, 1 + dy:pad.shape[1] - 1 + dy,
                                       1 + dx:pad.shape[2] - 1 + dx]
                                  for dy in (-1, 0, 1) for dx in (-1, 0, 1)])
        alpha = grown

    if crop:
        x, y, cw, ch = [int(t) for t in crop.split(",")]
        cw -= cw % 2
        ch -= ch % 2
        out = out[:, y:y + ch, x:x + cw]
        if want_alpha:
            alpha = alpha[:, y:y + ch, x:x + cw]
        if plate_path:
            plate = np.clip(B[y:y + ch, x:x + cw], 0, 255).astype(np.uint8)
            from PIL import Image as _Im
            pi = _Im.fromarray(plate)
            if scale:
                sw, sh = [int(t) for t in scale.split("x")]
                pi = pi.resize((sw, sh), _Im.LANCZOS)   # 和视频同尺寸，页面直接逐像素比
            pi.save(plate_path)
            print(f"背景图 -> {plate_path} ({pi.size[0]}x{pi.size[1]})")
        print(f"裁 {cw}x{ch} @ ({x},{y})")

    ow, oh = out.shape[2], out.shape[1]
    vf = []
    if scale:
        sw, sh = scale.split("x")
        vf.append(f"scale={int(sw)}:{int(sh)}:flags=lanczos")

    if want_alpha:
        # 一路 rgb、一路灰度 alpha，用 alphamerge 合成，编成 VP9 + yuva420p
        # （Chrome/WebView 都支持带 alpha 的 webm，页面上不需要任何混合模式）
        import tempfile
        rgb_f = tempfile.NamedTemporaryFile(suffix=".rgb", delete=False)
        a_f = tempfile.NamedTemporaryFile(suffix=".a", delete=False)
        rgb_f.write(out.tobytes())
        rgb_f.close()
        a_f.write(np.clip(alpha, 0, 255).astype(np.uint8).tobytes())
        a_f.close()
        cmd = [FFMPEG, "-y", "-v", "error",
               "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{ow}x{oh}", "-r", str(fps),
               "-i", rgb_f.name,
               "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{ow}x{oh}", "-r", str(fps),
               "-i", a_f.name,
               "-filter_complex", "[0:v][1:v]alphamerge,format=yuva420p" + ("," + ",".join(vf) if vf else ""),
               "-c:v", "libvpx", "-pix_fmt", "yuva420p", "-b:v", "2M",
               "-auto-alt-ref", "0",
               "-metadata:s:v:0", "alpha_mode=1", dst]
        p = subprocess.run(cmd, capture_output=True)
        for f in (rgb_f.name, a_f.name):
            try:
                os.unlink(f)
            except OSError:
                pass
        if p.returncode != 0:
            print("编码失败: " + p.stderr.decode("utf-8", "replace")[-600:])
            return 1
        print(f"OK (alpha webm) -> {dst} ({os.path.getsize(dst)//1024} KB)")
        return 0

    cmd = [FFMPEG, "-y", "-v", "error",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{ow}x{oh}", "-r", str(fps),
           "-i", "-", "-an"]
    if vf:
        cmd += ["-vf", ",".join(vf)]
    cmd += ["-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
            "-crf", crf, "-preset", "slow", "-movflags", "+faststart", dst]
    p = subprocess.run(cmd, input=out.tobytes(), capture_output=True)
    if p.returncode != 0:
        print("编码失败: " + p.stderr.decode("utf-8", "replace")[-600:])
        return 1
    print(f"OK -> {dst} ({os.path.getsize(dst)//1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())


