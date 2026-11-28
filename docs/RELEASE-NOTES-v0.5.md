# rearpet v0.5 — 小米 17 Pro Max 背屏宠物

第一个公开版本。

> **⚠️ 关于守护进程的重要修复（2026-11-28）**
>
> 仓库里的 `daemon/petd.sh` 已经修掉了几个**会影响手机正常使用**的问题，并且
> 在真机（2509FPN0BC / HyperOS 4.0.8.0）上逐项验证过：
>
> 1. `--kill` 原来会 `ps | grep '(getevent|logcat)$' | kill -9`，**横扫系统上所有**
>    `logcat` / `getevent` 进程，包括你自己的调试会话。现在只清 petd 自己的进程树。
> 2. `raise_pet auto` 原来可能在宠物被盖住时做 `move-stack` 往返 —— 那正是「主屏/背屏
>    闪一下」的根源，而巡检每 15 秒跑一次。现在 **auto 永不搬同屏任务**，只有你主动
>    双指上滑才会。
> 3. 抢占事件匹配从「任何带官方包名的日志行」收紧到只在
>    `wm_on_resume_called` / `wm_on_top_resumed_gained_called` 时触发。
> 4. 每 15 秒的巡检不再完整 dump Activity 栈（加了 `head`，管道满了就提前退出）。
>
> 实测：整个守护进程树约 **0.12% CPU**，`getevent`/`logcat` 采样 10 秒 **0.00%**
> （纯阻塞读）。详见 [SAFETY.md](SAFETY.md)。
>
> **这个修复在仓库的 `daemon/` 里，APK 本身没有变化**（daemon 不打包进 APK）。
> 用 `setup.ps1` 或 `daemon/install.ps1` 部署就会用上修复后的版本。
> ↓ 下面是原始发布说明。


## 这是什么

在小米 17 Pro Max 的妙享背屏上养一只会动的宠物，能跟着电脑上的 AI 助手一起「上班」。
双指下滑让出背屏给官方界面，双指上滑把宠物叫回来。

## ⚠️ 先读：需要一台电脑

MIUI 禁止任何应用自己启动到背屏（`result code=102`），唯一的路是用 `am display move-stack`
把任务从主屏搬过去，而这需要 shell 权限。

**所以它的形态是：电脑 USB 连着手机，电脑跑一个 adb 守护进程。**

不想开电脑？需要 Shizuku 或 root，目前未实现，见文档。

## 安装

1. 下载下面的 `rearpet.apk`，和 `setup.ps1`、`daemon/` 放在一起（或直接 clone 仓库）
2. 手机开启 USB 调试，连上电脑
3. 运行：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1
   ```
4. **双击背屏唤醒**，然后双指上滑

## 内容

- 待机循环 31 帧 / 12fps（呼吸 + 眨眼，眨眼 0.25s）
- 走路 24 帧、转身 21 帧
- 手势切换官方背屏 / 宠物
- 后台自动回收（只在主屏休眠时抢，不闪主屏）
- APK 内置离线页面，不依赖电脑的网页服务也能跑
- 手势解析器 8 个回归夹具

APK 3.6MB（WebP 精灵图，比 PNG 省 40%）。

## 兼容性

**只在小 米 17 Pro Max 上实测过。** 其他带妙享背屏的机型，display id、官方 launcher 包名、
触摸设备名都可能不同，需要改 `daemon/petd.sh` 顶部的常量（文档里有排查命令）。

MIUI/HyperOS 大版本更新后可能失效——`move-stack` 是内部接口。

---

## 许可（重要）

**代码：MIT**

**角色美术：CC BY-NC-SA 4.0**

| 内容 | 作者 |
|---|---|
| 角色原案「溟月」 | **上善无形** |
| 女仆版形象 | **ZipZipPipe** |
| Q 版形象 | **这个刀子真甜** |

转载、修改、再分发必须遵守三条：

1. **必须署名** —— 保留上述作者信息（APK 内已内置 `assets/pet/CREDITS.txt`）
2. **不得商用** —— 不可用于商业目的
3. **相同方式共享** —— 修改后必须以相同的 CC BY-NC-SA 4.0 协议分发

完整文本：<https://creativecommons.org/licenses/by-nc-sa/4.0/>

素材权利不在项目作者手上，所以代码可以 MIT，素材不能。想商用请替换
`server/pet/img/` 下的图。

## 免责声明

本项目与小米、DeepSeek 均无关联，未获其授权或认可，不代表任何官方形象。
使用 `move-stack` 等内部接口属于非官方行为，**你对自己手机上的后果负责**。
