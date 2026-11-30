# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

### 新增：`asking` —— 「她卡在等你」和「她在干活」必须分开

以前 DSH 卡在等你点授权、或者 `ask_user_question` 在等你回答时，状态还是 `working`，
宠物就一直在敲键盘 —— 等于骗你说"还在忙"。现在插件把这几种情况识别成 `asking`：

- 订阅 `approval/asked` / `approval/decided`（等你授权）
- 订阅 `tool/call` / `tool/result` 里 `ask_user_question` 这类"问人"的工具（等你回答）
- 多个授权同时挂着时，只答完一个不算完

背屏上的表现：**琥珀色光 + `？`，跳得比 waiting 慢**，一眼能和在干活的敲键盘区分开。
她还会从工位走回来站到你面前 —— 因为 DSH 真停了。

完整映射（DSH 事件 → 桥接 state → 她演什么 → 戳她的反应）写进了 README 的表。

真机端到端验过：我这边一发问题，桥接连续报 `state=asking`，背屏立刻变琥珀色 `？`；
用户答完，下一秒回 `working` 走回工位。

### 修复：插件读事件字段读错了层级（顺带这一个真 bug）

DSH 的 `SessionEvent` 实际是 `{ type, seq, time, data: {...} }` —— 载荷在 `data` 里。
之前读 `event.name` / `event.callId` / `event.reason` 全是 `undefined`，只有 `turn/end`
因为有个"没读到时按完成算"的兜底才看起来正常。现在统一读 `event.data`（旧的摊平形状也兼容），
冒烟测试也改成按真实形状喂事件，免得再回归。

另外修掉一个卸载泄漏：`done` / `error` 的延后推送定时器没被 `ctx.effect` 收走，
插件卸载后还会再推一次。

### 新增：V1.0 的底座 —— 宠物终于看的是 DSH 真实状态

以前宠物要靠人手动 `GET /set?state=xxx` 才会动，那是演示，不是产品。
现在 `dsh-plugin/rearpet-dsh-bridge/` 里的 DSH 插件订阅会话日志里的既有事件，
把真实状态推给桥接：

| 会话里发生的 | 推出的状态 |
|---|---|
| `turn/start` | `working` |
| `turn/end` + `reason.kind=completed` | `done`（约 6 秒后自己回落 `waiting`） |
| `turn/end` + `reason.kind=error` | `error` |
| `turn/end` 其他原因（aborted / interrupted / blocked / forked / max-tokens） | `waiting` |
| 没有会话 | `idle` |

- **只读会话事件**（`session/event`），不 append 任何东西，不动对话内容
- 多会话（含子代理）一起算：任何一个在干活就是 `working`
- 桥接不在只记一条日志，绝不影响 DSH 本身
- 卸载/禁用时定时器和监听随 ctx 一起摘掉

真机日志里验过状态真的在跳：子会话开始干活 `working`，4~7 秒后 `done`，
再过 6 秒 `waiting`。真机背屏上也看到了：DSH 在干活时她真的坐在工位敲键盘。

### 新增：两个不需要手机就能跑的验证脚本

- `tools/poll-test.mjs`：轮询自愈回归（详见下面那条）
- `tools/state-shots.mjs`：按背屏物理分辨率（976×596）在无头 Chrome 里把
  `idle / working / waiting / done / error` 五种状态各截一张图，
  改完页面直接看有没有画歪，不用插线
- `tools/device-check.ps1`：真机一键验收 —— 放回背屏、看 nudge 有没有断、
  五种状态各截一张、再 `kill` 桥接确认它不会冻住

### 修复：干活时戳她，有时"没反应"

两个独立的原因，都会表现成"戳了没动"：

1. **`pokeBusy` 会永久卡住**。抬头视频放完后靠 `ended` 事件解锁；只要那次 `ended`
   没来（视频被暂停、卡在末尾、状态切换打断），`pokeBusy` 就永远是 `true`，
   之后每一次戳都被 `workPoke()` 静默 return —— 直到页面重载才会好。
   现在：4 秒看门狗强制收尾；`workPoke()` 发现"忙但其实没在播"会自愈重播。
2. **抬头视频不重置进度**。视频停在末尾时再 `play()` 会立刻 `ended`，
   看上去就是闪一下什么都没发生。现在每次戳都先 `currentTime = 0`，
   收尾时也复位。

另外补了排障手段（这次就是靠它们定位的）：

- `[tap]` / `[drag]` / `[poke]` / `[workPoke]` 四类日志进 logcat（tag=rearpet），
  一眼能看出「手指有没有到页面」「到了为什么没触发」
- `window.__petDbg()` 把 `cur/workOn/pokeBusy/loopTime/气泡文字` 全捞出来；
  不用插线，电脑上 `GET /cmd?js=fetch('/err?m='+encodeURIComponent(JSON.stringify(window.__petDbg())))`
  就能读到（结果落在 `/status` 的 `lastErr` 里）

真机验证：连点 4 下，4 次都是 `tap=true → [workPoke] play`，画面每次都推近抬头。

**注意一个不是 bug 的现象**：副屏 10 秒没操作会自动熄屏，再唤醒时前台是官方背屏桌面
（不是宠物）。这时戳屏幕点的是壁纸，当然没反应 —— 双指上滑（或等 petd 抢回来）再戳即可。

### 修复：「背屏永久冻在最后一帧」（根治，有自动化测试）

现象：宠物停在最后一个状态，之后服务端怎么改都不动，而且是**永久**的。

根因链条（这次才真正走完）：

1. Chrome 的 intensive throttling 把页面 `setTimeout` 压到每分钟一次；
2. 旧代码用 `fetch` + `setTimeout(abort)` 做超时 —— 计时器一冻，abort 永远不发，
   请求永远挂着，`.finally` 不执行；
3. `polling` 标志永远是 `true`，之后每次 `__forcePoll()` 都直接 return，形同死机。

四层修法（按重要性排序）：

- **超时换成 XHR 的 `timeout`**（5s）。它是网络栈自己计时的，跟被节流的
  `setTimeout` 无关 —— 实测计时器全冻住时，它照样在 4.6s 把挂住的请求放掉。
- **`__forcePoll()` 自带断路器**：请求在飞超过 8 秒就强行解开 `polling` 并重发，
  页面自报 `breaks=` 计数（`>0` 说明这页面死过又被救回来）。
- **native 每脚都带页面自报状态**（`__petPoll`：`polling` / `inflightMs` / `lastOkAgo` /
  `breaks` / `down`），logcat 每 10 秒一行 `nudge #N acked=… streak=…`。
  连续 3 脚没回话打 `nudge unacked`，连续 15 脚没回话才 reload —— 这次能直接看出
  「是页面冻住」还是「只是 WebView 回调被丢了」，不用再猜。
- **reload 判据改了**：只有「有请求卡死超过 15 秒」才 reload。以前按「15 秒没有成功
  往返」判，结果**电脑一关机宠物就被反复 reload**（每 20 秒一次，动作永远从头开始）。
  桥接断了不是卡死：请求立刻失败、轮询继续，本地宠物该照常玩。
  桥接断了时 native 也把踢脚放慢到 3 秒，省点电。

新增 `tools/poll-test.mjs`：在无头 Chrome 里真的复现这套死锁（掐掉全部计时器 +
让请求像石头一样沉底），像 native 那样每秒踢一脚，断言页面能自己活过来。
4 个场景，`http://` 与 `file://`（APK 内置副本）两种来源都跑通：

```
node tools/poll-test.mjs
node tools/poll-test.mjs --url "file:///E:/rearpet-github/server/pet/index.html"
```

**真机实测（小米 17 Pro Max，2026-11-30 23:00）**，`tools/device-check.ps1` 全 PASS：

- nudge 40 秒里连报 `#10 / #20 / #30 / #40`，`acked` 一路跟涨、`streak=0`
  （旧版在 `#6` 就再没日志了）
- **断路器在真机上真的触发过一次** —— 这个坑不是推测，确实会发生，而且现在能自己出来
- `kill` 掉桥接：画面继续动（两张帧不同），没冻住；重启桥接后自动 `connected`
- 顺带确认 `FLAG_KEEP_SCREEN_ON` 能把副屏撑住常亮（副屏自己的自动熄屏是 10 秒）

### 新增：干活时戳一下，她真的抬头看你

- 新素材 `vid/work_poke.mp4`（2.46s / 976×596 / 392KB）：抬头看你，播完回到打字循环
- `working` 时戳不再切侧面立绘 —— 那个 `glance` 只有 420ms，太敷衍
- 循环进度会记住：戳的时候不从头开始，回来接着原来那一帧

### 关于「构图会跳」——这是刻意的

戳下去的瞬间，桌子会变大、她也更近。**不要"修"它。**

那段素材是单独生成的，镜头比平时近，桌子的透视尺寸没法改成一样。
但正好能用：

> **戳一下 = 镜头推近看她抬头，2.5 秒后拉回远景继续干活。**

这是剪辑里很常规的语言。角色横向位置已经用裁剪对齐过（79.8% vs 平时的 80.7%，
差 9px，肉眼看不出来），所以"跳"主要体现在景别上，不是位置上的错位。

真要改成完全一致，只能重新生成一段**同机位、同桌子大小**的戳反应素材。

---

## [0.5.4] - 2026-11-29

### 新增：干活时真的坐到工位前敲键盘

`working` 状态不再只是原地低头忙活，而是播放一段真视频：**她走到工位 → 转身坐下 → 开始敲键盘**。

- 两段视频，衔接在 3.0s 那一帧：
  - `vid/work_intro.mp4`（3.0s）走进来坐下，只播一次
  - `vid/work_loop.mp4`（3.4s）敲键盘，`loop` 循环
  - 两段都是 976×596（背屏物理分辨率），24fps，H.264，共约 1.0MB
  - 循环点选在坐稳之后：实测 2.9s 往后帧间差稳定在 7.5/255（压缩噪声级），接缝看不出来
- **衔接不是硬切**，是让她自己走过去：
  - 视频 t=0 那一帧里她的包围盒实测在 `cx=279 / feet=168`（347×212 坐标），
    而立绘锚点在 `cx=225.9 / feet=164.6` —— 正好差 `dx=53.1 / dy=3.4`
  - 进 working：**切走路帧、按漫游的速度（1px/24ms）真走过去**（约 1.27s），
    站定后再和视频交叉淡入
  - 出 working：视频淡出，她显形在工位那一点，然后迈步走回原位
  - 走位用走路精灵图而不是单纯平移 —— 第一版只做位移，看着像被拖走的，很假
- 实测（CDP 强制视口 347×212 逐帧抓）：立绘最终落在 `pr.left=279.4`，与视频里那个点重合，无重影、无空窗。

### 修复
- **内置服务没有 `.mp4` 的 MIME**：会退到 `application/octet-stream`，`<video>` 直接不播。
  `LocalAssets.java` 和 `server.js` 都补了 `video/mp4`（顺便补了缺失的 `image/webp`）。
- **内置服务不支持 Range 请求**：MediaPlayer 拉 http 视频通常要 206 分片才能 seek/循环。
  `LocalAssets.java` 加了 `Range: bytes=a-b` 处理（整个文件本来就读在内存里，切片即可）。
- **`install.ps1` 清 `paused` 标记可能静默失败**（严重，会让看门狗永久失效）：
  外部存储上 `rm` 偶尔不生效，而残留的标记不会让任何东西报错 ——
  看门狗只是每轮都跳过，表现为「重启自动恢复没了」但完全看不出来。
  现在 `rm` 之后会 `ls` 复核，还在就重试一次，仍失败则明确打 WARNING 并给出处理命令。

### 踩坑记录（都写进代码注释了）
- 走位不能用 CSS 类设 `transform`：漫游 `walkTo` 和拖拽 `applyPos` 都写 inline style，
  优先级更高，会把类整条盖掉。表现是"立绘根本没动、和视频里的她并排站着"。改用 inline。
- 视频淡入必须等走位走完（0.34s）：否则立绘还在路上、视频已经在终点，会错开成双影。
- 退出时不能等走完再显形：那样会留约 0.25s 的纯空画面。改成走回途中就淡入，两段交叉。

---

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
