# 排障手册

出问题先看日志，别猜：

```bash
adb shell tail -f /data/local/tmp/petd.log
```

---

## 宠物不出来

按顺序查：

### 1. daemon 活着吗

```bash
adb shell 'p=$(cat /data/local/tmp/petd.pid 2>/dev/null); kill -0 $p && echo alive || echo dead'
```

`dead` → 重跑 `daemon\install.ps1`。重启手机后 `/data/local/tmp` 会被清空，
这是预期行为。

### 2. 背屏是醒着的吗

**后排屏只有物理双击能唤醒**。`cmd power wakeup` 只唤醒主屏。

背屏睡着时 `move-stack` 命令会"成功"但画面不显示——这是最容易被误判成
「脚本坏了」的情况。

### 3. 宠物任务在不在

```bash
adb shell am stack list | grep com.rearpet.pet
```

- 没有任务 → `adb shell sh /data/local/tmp/petd.sh --place`
- 有任务但 `visible=false` → 被官方桌面压住了，看第 4 条

### 4. 是不是被官方背屏桌面挤掉了

```bash
adb shell cat /data/local/tmp/pet.mode
```

`official` 表示 daemon 认为官方界面在台前，此时它**故意不抢**。
切回宠物：背屏上**双指上滑**。

---

## 背屏上双指没反应

### 1. 触摸设备名对不对

```bash
adb shell getevent -pl | grep -B2 -A2 Touch
```

找 `Xiaomi_Touch_Input_1` 这样的名字，和 `petd.sh` 顶部 `TOUCH_NAME` 比对。
**设备名可能因机型/系统版本不同**。

### 2. 手势阈值太严

`petgest.sh` 里的阈值：

```sh
MIN_ONE=6000   # 单指最小位移
MIN_TWO=4000   # 双指最小位移
```

手指划得短就够不到。先跑回归测试确认解析器本身没问题：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\test\run.ps1
```

### 3. 直接测解析器

```bash
adb shell sh /data/local/tmp/petd.sh --probe
```

它会打印当前找到的触摸节点。

---

## 用手机时主屏闪

**最常见的原因：有人又做了 `move-stack 0 → 1` 往返。**

daemon 的自动回收（`raise_pet auto`）会先检查主屏是否亮着，亮着就不抢。
只有**双指上滑**这种手动叫回才会走 `force`，会闪约 0.1 秒。

如果你看到频繁闪屏：

```bash
adb shell tail -f /data/local/tmp/petd.log | grep raise
```

如果 `raise` 反复出现而你没操作，说明回收条件写错了，或者有第二个 daemon
在跑（两次 `install.ps1` 没杀干净）：

```bash
adb shell 'ps -A -o PID,ARGS | grep petd'   # 注意：ps -A 默认没有 ARGS，必须显式要
```

正常应该只有一个。

---

## 重启后没自动恢复（看门狗不动）

看门狗是 PC 侧的 `daemon\autorecover.ps1`。它不动，先看 `daemon\autorecover.log`。

### 症状：日志里只有 `started`，之后什么都没有

两个已知原因，**都不会报错**：

**1. `paused` 标记还在**

```bash
adb shell ls /storage/emulated/0/Android/data/com.rearpet.pet/files/paused
```

有输出就说明还在。看门狗看到它会**每一轮都跳过**，表现成「自动恢复没了」，
但完全没有提示。手动清：

```bash
adb shell rm -f /storage/emulated/0/Android/data/com.rearpet.pet/files/paused
```

`install.ps1` 现在会复核这个删除，失败会打 WARNING。

**2. 看门狗找不到 adb**

日志里会有 `ERROR: adb not found`。它按这个顺序找：

1. `$env:ADB`
2. PATH 里的 `adb`
3. `<repo>\tools\platform-tools\adb.exe`

仓库里**不含 platform-tools**（太大，在 .gitignore 里），所以最稳的是设用户级环境变量：

```powershell
[Environment]::SetEnvironmentVariable("ADB", "E:\rearpet\tools\platform-tools\adb.exe", "User")
```

设完**必须重启看门狗** —— 环境变量对已启动的进程不生效。

### 症状：日志停在 `no device attached, waiting`

手机没连上（或者 USB 调试掉了）。这条只在断开时写一次，不会反复刷。
重新插线、确认 `adb devices` 有设备，它会自己继续。

### 症状：跑起来了，但用的是旧目录的脚本

`%APPDATA%\...\Startup\rearpet-autorecover.vbs` 里是**绝对路径**。
如果之前从 `E:\rearpet\daemon\` 注册过，它就一直跑那份旧脚本，repo 里的修复不生效。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File <仓库>\daemon\autostart.ps1 -Status
```

看 `target:` 是不是你期望的路径；不对就 `-Install` 重装一次（会覆盖旧 .vbs）。

---

## 宠物"闪退"

**先确认是不是真的崩溃。**

```bash
adb shell dumpsys activity exit-info com.rearpet.pet
```

- `reason=5 (CRASH)` 才是崩了
- `FORCE STOP` / `PACKAGE UPDATED` 是你自己重装造成的
- 什么都没记录 → **它不是崩了，是被官方桌面挤下去了**

这个项目开发期间我们花了很久才搞清：所谓"闪退"全是后者。

---

## 官方背屏退不出去

说明有东西在跟官方桌面互抢。检查：

1. `MainActivity` 里有没有残留的 `moveTaskToFront` / 自抢前台代码（不应该有）；
2. `pet.mode` 有没有正确变成 `official`；
3. 有没有跑着电脑端的 `server.js` watchdog——它默认关闭，但如果你设了
   `REARPET_WATCHDOG=1`，它每 1.2 秒抢一次，会打架。

---

## 装完 APK 点图标没反应

**这是设计如此。** 图标（`Launcher`）只写一个"请把我搬到背屏"的请求就退出，
主屏上不会出现任何宠物画面。真正把宠物拉起来的是 `petd.sh`。

---

## 构建失败

### `aapt2 link failed`

用 `build.ps1` 时它自己找 SDK：

```
$env:ANDROID_HOME  ->  $env:ANDROID_SDK_ROOT  ->  .\sdk
```

都没有就报错。装 [Android Studio](https://developer.android.com/studio) 或
单独下 [command-line tools](https://developer.android.com/studio#command-tools)，
设好 `ANDROID_HOME`。

### `javac failed` / `d8 failed`

JDK 找不到。`build.ps1` 找 `$env:JAVA_HOME` 或 `.\toolchain\jdk`。
需要 **JDK 17+**（`-source 8 -target 8` 只是产物兼容性）。

### `missing assets`

`tools/pack_assets.py` 会列出缺哪个文件。检查 `server/pet/img/` 里六个文件齐不齐：

```
front.png  side.png  back.png
walk_sheet24.webp  turn_sheet.webp  idle_sheet.webp
```

---

## 日志速查

| 位置 | 内容 |
|---|---|
| `/data/local/tmp/petd.log` | daemon 主日志（手势、抢占、错误） |
| `/data/local/tmp/pet.mode` | 当前模式 `pet` / `official` |
| `/data/local/tmp/petd.pid` | daemon pid |
| `logcat -b events` | 系统 Activity 生命周期（回收逻辑监听这个） |

---

## 救命：把手机搞坏了怎么办

如果 `am` 命令把任务栈弄乱了（宠物任务消失、`am start` 一直 102）：

**重启手机。** 

开发期间我们用 `am stack move-task 4 13328` 让 system_server 直接 NPE 过一次，
唯一的恢复手段就是重启。**别用 `am stack move-task`，只用 `am display move-stack`。**
