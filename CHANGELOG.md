# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.5.3] - 2026-11-29

### 新增：手机重启后自动恢复

不用每次重启手机都手动跑 `install.ps1` 了。

- `daemon/autorecover.ps1` —— PC 端看门狗。盯两件事：
  - 手机的 `boot_id`（Linux 每次启动都换的 UUID）变了 = 手机重启过
  - `/data/local/tmp/petd.pid` 里的进程不在了
  任一发生就自动重新部署。
- `daemon/autostart.ps1` —— 把看门狗注册成 Windows 登录自启（隐藏窗口，不弹黑框）。
  `-Install` / `-Remove` / `-Status`。
- `--kill` 现在会写一个 `paused` 标记（放在 App 私有目录，重启不会被清）。
  看门狗看到这个标记就不自动拉起，`install.ps1` 部署后清除它。
  这样「用户主动停」和「意外挂掉」能区分开。

实测：
- 意外 `kill -9` 掉 daemon → **5 秒内自动恢复**
- 用户主动 `--kill` → 45 秒观察期看门狗一动不动
- 重新 `install.ps1` → 标记清除，看门狗恢复看护

### 修复
- **`install.ps1` 里的中文注释炸掉了后面的命令**：PowerShell 5.1 按 GBK 解码 .ps1，
  UTF-8 中文字节把换行符吃掉了，导致紧跟其后的 `rm -f .../paused` 被并进注释、
  永远不执行。已改回纯 ASCII（文件头一直写着这条规则，是我自己违反了）。
- **看门狗日志乱码**：部署输出原来用 `*>>` 重定向（PS 5.1 默认写 UTF-16），
  和自己的 UTF-8 日志交错成乱码。改为捕获后经 `Log()` 统一写 UTF-8。

---

## [0.5.2] - 2026-11-29

**紧急修复：宠物会无限「切换 / 退出」。**

### 修复
- **`place_pet` 每次都 `am force-stop` 造成死循环**（严重）
  - 现象：App 被反复杀死重建，每 2 秒一轮，任务号一路涨（13842、13843、13844…）
  - 链路：App 认为自己不在背屏 → 写搬家请求 → daemon `place_pet` → `force-stop` 杀掉 App →
    App 重启落在主屏 → 又写请求 → 无限循环
  - 修复：`place_pet` 增加 `hard` / `soft` 两种模式
    - `hard` 只在安装时用（`--place`），保留"重装后重建空壳"的能力
    - `soft` 运行期用（App 请求、自动回收），**只做 move-stack，绝不 force-stop**
- **`request_loop` 没有闸门**：App 反复写请求文件时会连环触发。现在 3 秒内只处理一次。
- **宠物已经在前台时，双指上滑仍会搬一次**：白闪 0.1 秒。
  现在先检查背屏前台是不是宠物，是就直接返回。

### 实测
- 修复后观察 25 秒：`req:` 0 次、`place` 0 次，App 不再写请求文件
- 宠物稳定停在背屏前台（`visible=true`）

---

## [0.5.1] - 2026-11-28

这是一次**安全修复版**，目标是「不干扰手机正常使用」。APK 本体只有版本号变化，
真正的修复都在 `daemon/petd.sh` 里，全部在真机上（2509FPN0BC / HyperOS 4.0.8.0）验证过。

### 修复（会影响手机正常使用的问题）
- **`--kill` 会横扫系统进程**：原来执行
  `ps -A | grep '(getevent|logcat)$' | kill -9`，会连带杀掉用户自己的 `logcat`
  调试会话和其他工具的 `getevent`。现在只清 petd 自己的进程树。
  - 实现上有个坑：先杀父进程会让子进程 reparent 到 init（PPID 变 1），
    第二遍就找不到了。所以改为**一次快照 → 广度优先展开整棵树 → 逆序（叶先根后）杀**。
  - 验证：立一个诱饵 `logcat`（父进程为 adbd），跑 `--kill` 后诱饵存活，己方零孤儿。
- **自动回收会闪屏**：`raise_pet auto` 会在宠物被官方桌面压住时做 `move-stack`
  往返，而巡检每 15 秒一次。现在 **auto 永不搬同屏任务**，只有用户双指上滑（force）
  才付那约 0.1 秒的代价。
- **抢占触发条件过宽**：从「任何含官方包名的日志行」收紧到只在
  `wm_on_resume_called` / `wm_on_top_resumed_gained_called` 时触发。
- **每 15 秒全量 dump Activity 栈**：`dumpsys` 改为走 `head` 管道，写满即提前退出。

### 新增
- `docs/SAFETY.md`：逐条列出守护进程会碰什么、明确不会做什么、已知的轻微代价，
  以及临时停用 / 彻底卸载 / 一键回滚的方法。
- `.gitattributes`：强制全仓库 LF。Windows 默认 `core.autocrlf=true` 会把 `.sh`
  checkout 成 CRLF，推到手机上直接 `syntax error: unexpected '\r'`。

### 实测数据（真机）
- 守护进程树：约 **0.12% CPU**（60 秒 7 jiffies）
- `getevent` / `logcat`：10 秒采样 **0.00%**（纯阻塞读）
- `--kill`：诱饵进程存活、己方零孤儿、状态文件清理干净

### 已知变化
宠物被官方桌面压住后**不再自动回来**（那是闪屏的来源），需要双指上滑叫出。
这是刻意用「不闪屏」换「不自动」，见 SAFETY.md。

---

## [0.5] - 2026-11-28

第一个公开版本。整理成可发布仓库。

### 新增
- 待机循环动画：31 帧 / 12fps / 2.583s，WebP 1.45MB
- 双击背屏后的手势切换：双指下滑出官方背屏，双指上滑叫回宠物
- 后台自动回收：只在主屏休眠时抢占，避免主屏闪烁
- APK 内置离线页面（`LocalAssets`），不依赖电脑的网页服务也能跑
- 手势解析器 8 个回归夹具（`daemon/test/`）

### 修复
- **「点一下就消失」**：`#vTurn` 元素被同时注册在两个 `views` key 下，
  切换视图时把它关掉了。改成单一 key + `turnHeld` 状态位。
- **「转回来闪一下」**：三个原因
  1. `turnTo` 在 `turnBusy` 的早退分支里没拦截，动画被打断；
  2. 反向最后一帧是视频里的闭眼前脸，和 `front.png` 不一致 → 改为
     `STATIC_FIRST`，帧 0 直接用 front.png（像素级比对差值 0）；
  3. rAF 在背屏休眠时会长时间停摆，导致进度直接跳到 1 → 间隔 >200ms 时重设基准。
- **眨眼太慢**（0.67s → 0.25s）：删掉闭眼区间里的冗余帧，只留
  「合上 → 全闭 → 睁开」三帧。插帧只能让画面更顺，不能更快。
- **闪退的误判**：`dumpsys activity exit-info` 从来只有 FORCE STOP /
  PACKAGE UPDATED，没有 CRASH。所谓"闪退"是被官方背屏桌面挤下去了。
- **闪屏**：旧回收逻辑做 `move-stack 0→1` 往返，宠物在主屏整屏出现 0.35s。
  改为只用 `am start --display 1`，永不碰主屏。

### 已知限制
- 必须外接电脑（adb + shell 权限），除非用 Shizuku/root
- 只在小 米17 Pro Max 上实测
- 手机重启后 `/data/local/tmp` 被清空，需要重跑 `daemon/install.ps1`

---

## 更早的内部版本

0.1 ~ 0.4 是开发期的内部迭代（走路动画补帧与防抖、WebP 转换把 APK 从 6.0MB
降到 3.6MB、抠像管线等），没有单独发版。
