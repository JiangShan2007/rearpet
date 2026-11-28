# rearpet v0.5.1 — 安全修复版

这是一次**「不干扰手机正常使用」**的修复版。APK 本体只有版本号变化，
真正的修复都在 `daemon/petd.sh` 里，全部在真机（2509FPN0BC / HyperOS 4.0.8.0）验证过。

## 修掉了 4 个会惹麻烦的问题

### 1. `--kill` 会横扫整个系统的调试进程
原来执行的是：

```sh
ps -A | grep '(getevent|logcat)$' | kill -9
```

这会把**系统上所有** `logcat` 和 `getevent` 一起杀掉——包括你自己开的调试会话、
别的工具正在用的采集。而每次部署都会调用它。

现在只清 petd 自己的进程树。

> 实现上还有个坑：先杀父进程会让子进程被 reparent 到 init（PPID 变 1），
> 第二遍再按 PPID 找就找不到了，会漏下三个孤儿。所以改成
> **一次 ps 快照 → 广度优先展开整棵树 → 逆序（叶先根后）杀**。
>
> **验证**：我立了一个诱饵 `logcat`（父进程是 adbd，不属于 petd），跑完 `--kill`
> 后诱饵**完好存活**，己方进程零残留。

### 2. 自动回收会闪你的屏
宠物被官方背屏桌面压住时，`raise_pet auto` 会做 `move-stack 0→1` 往返——
那正是「主屏/背屏闪一下」的根源，而巡检每 15 秒跑一次。

现在 **auto 永不搬同屏任务**。只有你主动双指上滑（force）才会付那约 0.1 秒的代价。

### 3. 抢占事件匹配过宽
从「任何含官方包名的日志行」收紧到只在
`wm_on_resume_called` / `wm_on_top_resumed_gained_called` 时触发。
之前背屏上任何一点动静（包括 `wm_finish_activity`、`am_proc_died`）都会引起一次抢占尝试。

### 4. 每 15 秒完整 dump 一次 Activity 栈
`dumpsys activity activities` 会把所有 App 的栈完整输出一遍。已改为走 `head` 管道，
写满即提前退出。

---

## 真机实测数据

| 项目 | 结果 |
|---|---|
| 整个守护进程树 CPU | **约 0.12%**（60 秒 7 jiffies） |
| `getevent` / `logcat` CPU | **0.00%**（10 秒采样 0 jiffies，纯阻塞读） |
| `--kill` 误杀别人 | **无**（诱饵存活） |
| `--kill` 残留 | **零孤儿** |
| 触摸设备识别 | 正常（`/dev/input/event7`，按名解析） |
| 设备端脚本行尾 | LF（无 `\r`） |

## 另外加了

- **`docs/SAFETY.md`** —— 逐条列出它碰什么、明确不会做什么、已知的轻微代价，
  以及临时停用 / 彻底卸载 / 一键回滚的方法
- **`.gitattributes`** —— 强制全仓库 LF。Windows 默认 `core.autocrlf=true` 会把 `.sh`
  checkout 成 CRLF，推到手机上直接 `syntax error: unexpected '\r'`

## ⚠️ 你需要知道的行为变化

宠物被官方桌面压住后**不再自动回来了**（那正是闪屏的来源），需要**双指上滑**叫出。

这是刻意用「不闪屏」换「不自动」。如果你更想要自动，可以在 `raise_pet` 里放宽条件，
但代价就是每 15 秒可能闪一次。

## 安装

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1
```

或手动：

```powershell
adb install -r rearpet.apk
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\install.ps1
```

装完后**双击背屏唤醒**，再双指上滑。

## 许可（重要）

- **代码** → MIT
- **角色美术** → **CC BY-NC-SA 4.0**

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

## 免责声明

本项目与小米、DeepSeek 均无关联，未获其授权或认可。使用 `move-stack` 等内部接口
属于非官方行为，**你对自己手机上的后果负责**。想停就 `adb shell sh /data/local/tmp/petd.sh --kill`。
