# 交接：小米背屏宠物（rearpet）

> 写于 2026-11-30 22:15，22:40 按最新进展改过。给"新会话里的我"看：读这一份就能接着干，不用翻旧对话。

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
| 代码基线 | `3c0e3d4`（已 push）：轮询根治 + V1.0 状态接入，**未发版；发版前必须先问本人** |
| APK | `E:\rearpet-github\rearpet.apk`，约 5MB，用 `E:\rearpet\debug.keystore` 签名（= 当前 HEAD 构建） |
| 手机 | 2026-11-30 23:00 已连过（`d3d8e1d3`），APK 已装 v0.5.4+本次改动；USB 重插/手机重启后要重跑 `adb reverse` |
| 桥接服务 | `node E:\rearpet-github\server\server.js` → 8080（交接时在跑，pid 会变） |
| DSH 插件 | `dsh-plugin/rearpet-dsh-bridge`，已装进 desktop profile 并 active |
| 看门狗 | **已装进开机启动并在跑**（`daemon\autostart.ps1 -Install`）。它每 5 秒补 `adb reverse`、每分钟写 `tick N` 心跳，日志 `daemon\autorecover.log` |
| 连线方式 | **只有 USB**：Wi-Fi 那条路在这个网络下不通（手机 58.212.138.x / 电脑 180.110.249.45，运营商级 NAT，ICMP 通但 TCP 8080 超时）。别浪费时间试 LAN |

## 已经做完的

- **页面"永久冻住"根因修复**（`f9bb63c`，未发布）：XHR 原生超时 + 页面断路器 +
  回执化 nudge，并顺手修掉「电脑一关机宠物就被反复 reload」。详见下面第 1 条。
- **干活场景**（v0.5.4 的核心）：真视频，走过去 → 坐下 → 敲键盘 → 走回来
  - `server/pet/vid/work_intro.mp4`（3.0s，走进来坐下，只播一次）
  - `server/pet/vid/work_loop.mp4`（3.4s，敲键盘，循环）
- **戳反应**：`work_poke.mp4`（2.5s，抬头看你）。**景别比平时近，这是刻意的** ——
  当作「镜头推近」，别去"修"它，理由写在 `CHANGELOG.md` 和 `index.html` 注释里。
- **看门狗**：手机重启 / daemon 被杀后自动恢复（实测 7 秒）
- **发布流程文档**：`docs/RELEASING.md`

## 未完成（新会话从这儿接）

### 1. 页面"卡死"根治 —— **已完成，真机验收通过**

**现象**：背屏停在最后一个状态，之后服务端怎么改都不动。一旦发生就是永久的。

**根因（已彻底查清，并写成了自动化测试）**：Chrome 的 intensive throttling 把页面
`setTimeout` 压到每分钟一次。旧代码用 `fetch + setTimeout(abort)` 做超时 —— 计时器一冻，
abort 永不触发，请求永远挂着，`polling` 永远 true，`__forcePoll()` 每次都直接 return。

**现在有四层**（`f9bb63c`）：

1. **XHR 原生超时**（5s）替代 fetch：网络栈自己计时，不受节流影响
   —— 实测「计时器全冻住」时它 4.6s 照样把挂住的请求放掉。
2. **`__forcePoll()` 断路器**：在飞超过 8s 就硬解开 `polling` 重发，页面自报 `breaks=`。
3. **native 回执化 nudge**：每脚带回 `__petPoll()` 的 `polling/inflightMs/lastOkAgo/breaks/down`；
   logcat 每 10 秒一行 `nudge #N acked=… streak=…`，连续 3 脚没回话打 `nudge unacked`。
   桥接不通时自动放慢到 3 秒一脚。
4. **reload 判据改了**：只有「请求卡死超过 15 秒」才 reload。
   以前按「15 秒没成功往返」判，**电脑一关机宠物就被每 20 秒 reload 一次**（动作永远从头开始）。

**真机实测（2026-11-30 23:00，小米 17 Pro Max）**，一键脚本：

```powershell
$env:ADB = "E:\rearpet\tools\platform-tools\adb.exe"
powershell -NoProfile -ExecutionPolicy Bypass -File tools\device-check.ps1 -Seconds 40
```

结果全 PASS：

| 检查 | 实测 |
|---|---|
| 宠物在背屏前台、副屏有画面 | taskId 可见，截图 332KB（非黑屏） |
| native nudge 持续 | `#10 / #20 / #30 / #40`，40 秒内稳定每 10 秒一行（旧版在 #6 就停了） |
| WebView 回执 | `acked=9/19/29/…`、`streak=0`，一脚不落 |
| 断路器 | 40 秒里**真的触发过一次**（`broke free`）—— 说明这个坑在真机上确实会发生，而且现在能自己出来 |
| 四种状态渲染 | `working / waiting / done / error` 各截一张，见 `E:\rearpet\.tmp\device-shots\` |
| kill 桥接 | 画面继续动（两张帧不同），**没有冻住**；重启桥接后 `link=connected` |

顺带确认：宠物在前台时 `FLAG_KEEP_SCREEN_ON` **能撑住副屏常亮**（35 秒连跑没熄屏）。
副屏自己的自动熄屏是 `subscreen_display_time=10000`（10 秒），adb 改不了（`settings put` 被拦），
而且 `am force-stop` 之后要重新 `install.ps1` 才会回到背屏 —— 这些都不影响宠物，别去改。

### 2. V1.0 = 状态接入真实 DSH —— **已接通并真机验证**

`server/server.js` 原来那行注释（"M3 会由 DSH 插件推送真实状态"）已经落地了：

- 插件在 **`E:\rearpet-github\dsh-plugin\rearpet-dsh-bridge\`**（仓库里，单一来源）
- **必须同时做两件事才算装上**（踩过：只做第一件时宠物完全没状态）：
  1. 装成依赖：`~/.dsh/profiles/desktop/package.json` 的 `dependencies` 里有
     `"rearpet-dsh-bridge": "link:E:/rearpet-github/dsh-plugin/rearpet-dsh-bridge"`
  2. **把它加进同一个文件的 `dsh.profile.bundles` 数组**。只装依赖、不进 bundles，
     DSH 根本不会加载它 —— 表现是宠物永远不动、状态全是旧的（bridge 的 /status
     被人手动 set 过什么就一直是什么）。加进 bundles 后 DSH 会热加载（plugin
     manager 列表里会多出 `include:rearpet-dsh-bridge`，`fiberPhase: active`），
     不用重启。
- 怎么确认它活着：`curl /set?state=idle` 手动改掉，等 15 秒内的 resync 或下一次
  会话事件，状态应该被顶回真实值（实测 9 秒）。一直是 idle 就是插件没加载。
- 改这个插件后要 **停用再启用**一次（`plugin_manager set_plugin`）才会加载新代码；
  换路径要 `remove_bundle` + `install_bundle`
- 它订阅 `session/event`（只读）。**事件形状是 `{type, seq, time, data:{...}}`，载荷在 `data` 里**
  —— 踩过：读顶层字段全是 `undefined`，只有 `turn/end` 靠兜底看着正常
- 映射（完整表在 README「状态从哪来」）：`turn/start→working`、
  `approval/asked` 或 `ask_user_question` 在等回答 `→asking`、
  `turn/end completed→done(6s)→waiting`、`turn/end error→error`、其余→`waiting`；
  优先级 `asking > working > error > done > waiting > idle`
- 已验证（本机、真事件）：子会话开始 → `working`，结束 → `done`，6 秒后 → `waiting`；
  我发一条 `ask_user_question` → 桥接连续报 `asking`、背屏变琥珀色 `？`，答完立刻回 `working`
- 插件自己的状态机有冒烟测试：`node dsh-plugin\rearpet-dsh-bridge\test\smoke.mjs`（16 项，
  按真实 `{type,data}` 形状喂事件）
- 已知但没做：`approval/asked` 只在"等授权"时出现，钩子类的其它决策点不细分

**还没验的**：整轮结束后的 done→waiting 在背屏上的观感（电脑这边看得到状态跳，手机上没盯着看那 6 秒）。

知道但没做的（V1.0 之后可做）：

- 权限询问那一步现在也归到 `waiting`，不区分「等你授权」
- 插件只按轮次判断，不细分「在跑工具」vs「在等模型」
- `driven by session.id` 的会话用完不清理（30 分钟 TTL 兜底）

桥接接口（`server/server.js`）：
- `GET /status` → `{state, link, pokeAt, cmd, seq, hits, lastPageAgoMs}`（轮询兜底用）
- `GET /events` → **SSE 事件流**：状态一变就写一帧，页面订阅这条 ≈3~5ms 拿到
- `GET /wait?since=<seq>&timeout=20000` → **原生长轮询**：seq 变了立刻返回，
  否则最多压 20 秒。MainActivity 用它把状态用 `evaluateJavascript` 推进 WebView，
  完全绕开 WebView 那套会卡死的网络栈
- `GET /ping` → `pong`（健康探测，**不计入 hits**：hits 只统计页面轮询）
- `GET /set?state=working|asking|waiting|done|error|idle`（现在是手动旁路，正常由插件推）
- `GET /poke` → 让宠物反应一下
- `GET /cmd?js=<代码>` → 在页面里执行任意 JS（调试用；跨站请求 403，指令带 120 秒 TTL）

### 状态怎么送到背屏（2025-12 之后的链路）

三条路并存，互相兜底，页面里统一由 `consumeServer()` 处理：

| 通道 | 延迟 | 什么时候用 |
|---|---|---|
| SSE `/events`（页面 `EventSource`） | **实测 3~5ms** | 首选；断了自动重连，期间退回轮询 |
| 原生长轮询 `/wait`（Java 线程 → `window.__push`） | **实测 <10ms** | 手机端首选；不经过 WebView 网络栈，最稳 |
| 轮询 `/status` | 0.5s（推送在跑时降到 3s 当心跳） | 兜底；桌面浏览器预览 / 推送不可用时 |

以前只有 0.5 秒轮询一条路，端到端 400~600ms；现在常走前两条，量到中位 3.6ms。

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

# 轮询自愈的回归测试（不需要手机，只要桥接在 8080）
node tools\poll-test.mjs
node tools\poll-test.mjs --url "file:///E:/rearpet-github/server/pet/index.html"

# 五种状态各截一张图（不需要手机；无头 Chrome 按 976×596 渲染）
node tools\state-shots.mjs
node tools\state-shots.mjs --states working,error

# DSH 插件的状态机冒烟测试
node dsh-plugin\rearpet-dsh-bridge\test\smoke.mjs

# 真机一键验收（要插手机；约 90 秒，会 kill 一次桥接再拉起来）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\device-check.ps1 -Seconds 40
```

## 设备 / 平台上的坑（都踩过，别重踩）

- **副屏只有物理双击能唤醒**，`cmd power wakeup` 只叫醒主屏
- **MIUI 禁止 App 直接启动到背屏**（result code 102），只能 `am display move-stack`
- **`screencap -d 1` 无效**，要用 `dumpsys SurfaceFlinger --display-id` 里的 physical id
- **手机重启后 `/data/local/tmp` 被清空**，daemon 会消失（靠看门狗恢复）
- **`paused` 标记残留会让看门狗永久失效**，且**完全无提示**；`install.ps1` 现在会复核。
  2026-12-02 又踩了一次，修法见下：隧道恢复已经挪到 paused 检查之前，paused 期间也会每分钟打一行日志
- **`adb reverse` 会在 USB 重插/手机重启后消失**，页面于是连不上桥接。
  现在看门狗每 5 秒补一次；页面连不上时进 `offline`（灰掉 + 气泡写「断线」），
  不再伪装成 `idle` —— 「没连上」和「没事干」必须一眼分得开
- **断线时不要拿「画面没变化」当证据**：先看 `daemon\autorecover.log` 有没有 `tick N`，
  再看 `adb reverse --list`，最后才怀疑页面
- **启动项 `.vbs` 写的是绝对路径**，从旧目录注册过就一直跑旧脚本，`autostart.ps1 -Status` 可查
- **adb reverse 在 App 重启后仍有效**，但 USB 重插/手机重启要重设

## 素材与视频

- 源素材：`E:\rearpet\video\`（typing、poke、intro2 等子目录，都是临时分析产物，可删）
- 背屏物理尺寸：**976×596**，密度 450（CSS 约 347×212）
- 干活视频角色站位：`cx=279 / feet=168`（976×596 坐标），立绘锚点 `cx=225.9 / feet=164.6`，
  差值 `dx=53.1 / dy=3.4` 是量出来的，走位靠它对齐
