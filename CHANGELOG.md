# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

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
