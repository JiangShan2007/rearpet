# -*- coding: utf-8 -*-
"""
把宠物页面作为 assets 打进已生成的 APK。

为什么不用 aapt2 的 -A：在 Windows 上 aapt2 会把资源名写成反斜杠分隔
（实测 AssetManager.list("") 里是 "pet\\index.html"、"pet\\img\\front.png"），
于是 file:///android_asset/pet/index.html 和 am.open("pet/index.html")
全都报找不到。用 zipfile 以标准的 "/" 名字写进去就没这个问题。

用法：python pack_assets.py <apk> <pet 目录>
"""
import os
import sys
import zipfile

# 只打页面真正用到的东西，别把开发期的测试页和旧精灵图塞进去
# CREDITS.txt 必须打进去：素材是 CC BY-NC-SA 4.0，署名义务跟着分发物走，
# 别人把 APK 转手发给第三人时，对方要能在 APK 里看到作者信息。
FILES = [
    "index.html",
    "CREDITS.txt",
    "img/front.png",
    "img/side.png",
    "img/back.png",
    "img/walk_sheet24.webp",
    "img/turn_sheet.webp",
    "img/idle_sheet.webp",
    # 干活场景的三段真视频：intro（她走进工位坐下）只播一次，
    # loop（敲键盘）循环，poke（被戳抬头看你）插播
    "vid/work_intro.mp4",
    "vid/work_loop.mp4",
    "vid/work_poke.mp4",
    # 拖动时的"手脚扑腾"：原色视频 + 一张拟合背景图（页面里 canvas 逐像素键控）
    "vid/lift.mp4",
    "vid/lift-bg.png",
    # 待机时的整帧站立循环
    "vid/idle.mp4",
]


def main():
    if len(sys.argv) < 3:
        print("usage: pack_assets.py <apk> <pet-dir>")
        return 2
    apk, srcdir = sys.argv[1], sys.argv[2]
    tmp = apk + ".tmp"

    missing = [f for f in FILES
               if not os.path.isfile(os.path.join(srcdir, f.replace("/", os.sep)))]
    if missing:
        print("missing assets: " + ", ".join(missing))
        return 1

    total = 0
    with zipfile.ZipFile(apk, "r") as zin, \
            zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            # 已经存在的 assets/ 一律丢掉，避免和旧的反斜杠条目并存
            if item.filename.startswith("assets/"):
                continue
            zout.writestr(item, zin.read(item.filename))
        for name in FILES:
            path = os.path.join(srcdir, name.replace("/", os.sep))
            with open(path, "rb") as f:
                data = f.read()
            total += len(data)
            # PNG / WebP / MP4 已经压缩过，直接 store；html 用 deflate
            comp = (zipfile.ZIP_STORED
                    if name.lower().endswith((".png", ".webp", ".mp4"))
                    else zipfile.ZIP_DEFLATED)
            zout.writestr("assets/pet/" + name, data, compress_type=comp)

    os.replace(tmp, apk)
    print(f"packed {len(FILES)} asset files, {total / 1024:.0f} KB -> {apk}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
