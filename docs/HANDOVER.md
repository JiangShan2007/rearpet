# 交接：小米背屏宠物（rearpet）

> 写于 2026-11-30 22:15。给"新会话里的我"看：读这一份就能接着干，不用翻旧对话。

## 这是什么

给**小米 17 Pro Max 妙享背屏**做的桌面宠物。角色是 Q 版蓝发女仆（鲸尾），会跟着 PC 端
AI 的状态（干活 / 等待 / 完成 / 出错）变表情和动作。

- **仓库（公开）**：https://github.com/JiangShan2007/rearpet
- **开发目录**：`E:\rearpet`（1.2GB，含 SDK、JDK、视频素材）
- **发布目录**：`E:\rearpet-github`（只放要发布的东西）
- **本机 adb**：`E:\rearpet\tools\platform-tools\adb.exe`（环境变量 `ADB` 已指向它）

## 当前状态（重要）

| 项 | 值 |
|---|---|
| 已发布版本 | **v0.5.4**（Latest），https://github.com/JiangShan2007/rearpet/releases/tag/v0.5.4 |
| 代码基线 | `3960e1b` + 一个未验证的 native nudge 改动（见下） |
| APK | `E:\rearpet-github\rearpet.apk`，约 5MB，用 `E:\rearpet\debug.keystore` 签名 |
| 手机 | 交接时**没连**（USB 调试掉了，需重新插线并在通知栏选「传输文件」） |
| 桥接服务 | `node E:\rearpet-github\server\server.js` → 8080 |
| 看门狗 | 交接时**没在跑**，重启用 `daemon\autostart.ps1 -Install` 再 `wscript` 启动 |

## 已经做完的

- **干活场景**（v0.5.4 的核心）：真视频，走过去 → 坐下 → 敲键盘 → 走回来
  - `server/pet/vid/work_intro.mp4`（3.0s，走进来坐下，只播一次）
  - `server/pet/vid/work_loop.mp4`（3.4s，敲键盘，循环）
- **戳反应**：`work_poke.mp4`（2.5s，抬头看你）。**景别比平时近，这是刻意的** ——
  当作「镜头推近」，别去"修"它，理由写在 `CHANGELOG.md` 和 `index.html` 注释里。
- **看门狗**：手机重启 / daemon 被杀后自动恢复（实测 7 秒）
- **发布流程文档**：`docs/RELEASING.md`

## 未完成（新会话从这儿接）

### 1. 页面"卡死"根治（最要紧，做到一半）

**现象**：背屏停在最后一个状态，之后服务端怎么改都不动。一旦发生就是永久的。

**根因（已查清）**：Chrome 的 **intensive throttling**。页面一段时间没交互后，
它的 `setTimeout` 会被压到每分钟一次。而页面所有重试/超时/心跳都建在 `setTimeout` 上 ——
一旦 `fetch` 挂住，连"取消它"的计时器都跑不起来，`polling` 标志永远为 true，
`poll()` 直接 return，形同死机。

**已做的三层**（都在代码里）：
1. `index.html`：`fetch` 加 `AbortController` 6 秒超时 + `polling` 防重入
2. `index.html`：心跳自愈，超过 15 秒无成功往返 → `location.reload()`（限流 3 次/分钟）
3. `MainActivity.java`：**native 每秒 `evaluateJavascript("window.__forcePoll()")`**
   （原生 Handler 不受节流），并把页面回报的 `lastOkAgo` 检查一遍，
   超过 20 秒就 `web.reload()`

**卡在哪**：第 3 层写完、编译通过，但**没验证完**。测试时发现 nudge 只跑了 1~2 次就
不再打日志（怀疑 `evaluateJavascript` 卡住主线程，或 App 被系统限制），
交接时手机还没连上，没法继续。

**下一步**：
- 装到手机上，看 logcat `rearpet` tag 的 `nudge #N` 是否持续（每秒一次，每 5 次打印）
- 若 nudge 停：确认不是主线程阻塞（`dumpsys activity` 看 ANR），
  考虑改成更低频（5 秒）或只在检测到 stale 时才 evaluate
- 最终验收：手动 `kill` 掉桥接 node 进程 → 页面应能自己 reload 恢复，而不是永久冻住

### 2. V1.0 = 状态接入真实 DSH

现在宠物读的是桥接服务里的状态，得有人 `/set?state=xxx` 它才动。
V1.0 的定义是：**能真实反映 DeepSeek Harness 在干什么**（干活/等待/完成/出错）。

这条路用户明确说过**等状态能互联再发 V1.0**，所以别提前发。

桥接接口（`server/server.js`）：
- `GET /status` → `{state, link, pokeAt, cmd}`
- `GET /set?state=working|waiting|done|error|idle`
- `GET /poke` → 让宠物反应一下
- `GET /cmd?js=<代码>` → 在页面里执行任意 JS（调试用）

## 硬规则

1. **发版前必须先问本人。** 不明确说「发」就不要 `git tag` / `gh release create`。
   `commit` / `push` 随便做。详见 `docs/RELEASING.md`。
2. **素材许可**：角色美术 CC BY-NC-SA 4.0（上善无形 / ZipZipPipe / 这个刀子真甜），
   必须署名、不得商用、修改后同协议共享。release notes 里不能省这段。
3. **`.ps1` 必须纯 ASCII**：PS 5.1 按 GBK 解码，UTF-8 中文会吃掉换行、吞掉下一条命令。
   （Java / JS / HTML / MD 用 UTF-8 没问题，但要**用编辑工具改**，别用 `Set-Content` ——
   它在 PS 5.1 下会按 ANSI 写盘，把中文变成乱码，已经踩过一次。）
4. **E 盘优先**：所有产物放 E 盘。
5. **工作区已进档案白名单**（`E:\AI个人档案\inbox\signals\_whitelist.md`），
   产生稳定偏好/决定/事实/踩坑时可以写信号。

## 常用命令

```powershell
# 构建（需要 SDK 和 JDK，dev 目录里有）
$env:ANDROID_HOME = "E:\rearpet\sdk"
$env:JAVA_HOME    = "E:\rearpet\toolchain\jdk"
cd E:\rearpet-github
powershell -NoProfile -ExecutionPolicy Bypass -File .\build.ps1

# 装机 + 摆到背屏（清 paused 标记、重启 daemon）
$env:ADB = "E:\rearpet\tools\platform-tools\adb.exe"
adb install -r rearpet.apk
adb reverse tcp:8080 tcp:8080
powershell -NoProfile -ExecutionPolicy Bypass -File .\daemon\install.ps1

# 桥接服务（后台、独立进程，别用 DSH 的 job runner，它会挂）
Start-Process -FilePath "C:\Program Files\nodejs\node.exe" -ArgumentList "server.js" `
  -WorkingDirectory "E:\rearpet-github\server" -WindowStyle Hidden

# 看门狗
powershell -NoProfile -ExecutionPolicy Bypass -File .\daemon\autostart.ps1 -Install
Start-Process wscript.exe "`"$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\rearpet-autorecover.vbs`""

# 截背屏（display id 要用 physical id，-d 1 会报 invalid）
# 先查：adb shell "dumpsys SurfaceFlinger --display-id"
adb shell "screencap -d 4630946457447247252 -p /sdcard/x.png"
adb pull /sdcard/x.png x.png
```

## 设备 / 平台上的坑（都踩过，别重踩）

- **副屏只有物理双击能唤醒**，`cmd power wakeup` 只叫醒主屏
- **MIUI 禁止 App 直接启动到背屏**（result code 102），只能 `am display move-stack`
- **`screencap -d 1` 无效**，要用 `dumpsys SurfaceFlinger --display-id` 里的 physical id
- **手机重启后 `/data/local/tmp` 被清空**，daemon 会消失（靠看门狗恢复）
- **`paused` 标记残留会让看门狗永久失效**，且完全无提示；`install.ps1` 现在会复核
- **启动项 `.vbs` 写的是绝对路径**，从旧目录注册过就一直跑旧脚本，`autostart.ps1 -Status` 可查
- **adb reverse 在 App 重启后仍有效**，但 USB 重插/手机重启要重设

## 素材与视频

- 源素材：`E:\rearpet\video\`（typing、poke、intro2 等子目录，都是临时分析产物，可删）
- 背屏物理尺寸：**976×596**，密度 450（CSS 约 347×212）
- 干活视频角色站位：`cx=279 / feet=168`（976×596 坐标），立绘锚点 `cx=225.9 / feet=164.6`，
  差值 `dx=53.1 / dy=3.4` 是量出来的，走位靠它对齐
