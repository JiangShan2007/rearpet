# 原理：为什么背屏宠物必须这么麻烦

这份文档解释 `rearpet` 每一个「诡异设计」背后的原因。如果你想移植到别的机型、
或者想改架构，先读这个，能省掉几十次重启手机。

---

## 1. 核心障碍：MIUI 禁止应用自启动到背屏

妙享背屏在系统里是 **display id = 1**。你可能会想：

```bash
am start -n com.rearpet.pet/.MainActivity --display 1
```

结果是：

```
ActivityStarterImpl: should not allow app = com.rearpet.pet show on rear display
Error: Activity not started, unknown error code 102
```

**这条限制一视同仁**，对任何包名都生效。实测 `com.android.settings`、
`com.tencent.mm` 同样是 102。这不是权限问题，是 `ActivityStarterImpl` 里的硬编码策略。

所以「让 app 自己出现在背屏上」这条路，从系统层面就是死的。

---

## 2. 唯一活路：`am display move-stack`

系统允许把**已经存在的任务**从一块屏幕搬到另一块：

```bash
am display move-stack <taskId> 1
```

于是流程变成：

```
1. am start -n com.rearpet.pet/.MainActivity      # 在主屏(0)把任务拉起来
2. 拿到它的 taskId
3. am display move-stack <taskId> 1               # 整个任务搬到背屏
```

这一步需要 **shell 权限**，普通 app 拿不到 → 所以必须有电脑（adb）或 Shizuku/root。

### 这个接口的几个坑

| 坑 | 表现 | 结论 |
|---|---|---|
| **背屏睡眠时搬不过去** | 命令成功但画面不显示 | 必须先物理双击点亮背屏 |
| **同屏搬运被拒** | `to its current taskDisplayArea` | 只能跨屏 |
| **`am stack move-task` 会炸** | `am stack move-task 4 13328` → system_server NPE，任务图损坏 | **永远别用**，只能用 `am display move-stack` |
| **`move-stack 0→1` 往返会闪主屏** | 宠物在主屏整屏出现约 0.35s | 回收绝不能这么做，见第 4 节 |

---

## 3. 触摸手势：读原始事件，不能注入

背屏的触摸屏是独立的输入设备。想知道用户「双指下滑」，只能读：

```
/dev/input/eventN  →  getevent  →  自己解析
```

### 三个必须知道的限制

1. **`/dev/input/eventN` 的编号每次重启都变**
   写死 `event6` 的代码，重启后 `event6` 会变成 `cs40l26_input`（触感马达），
   手势直接收不到。
   → 必须按设备名 `Xiaomi_Touch_Input_1` 动态解析：

   ```sh
   getevent -pl | awk '/Xiaomi_Touch_Input_1/{...}'
   ```

2. **不能 `sendevent`**（写入需要权限），**`input -d 1 keyevent` 也被拦**
   （`SecurityException: requires INJECT_EVENTS`）。
   → 所以只能「读手势 → 执行命令」，无法模拟点击。

3. **手势解析要容错**
   两指不同步落下、一指先抬起、中途顿一下……都会发生。
   `petgest.sh` 维护每根手指的起始坐标 + 移动阈值，并且有 8 个回归夹具
   （`daemon/test/`），改阈值前先跑 `daemon/test/run.ps1`。

当前阈值：单指 ≥6000、双指 ≥4000（原始坐标单位），且要求主轴方向比副轴
大于 1.5 倍，避免斜划误判。

---

## 4. 回收：为什么不能简单搬运

宠物被官方背屏桌面挤下去时，需要把它抢回来。**最直觉的写法是错的**：

```bash
# ❌ 错误示范：这会让主屏整屏闪 0.35 秒
am display move-stack $TID 0
sleep 0.35
am display move-stack $TID 1
```

宠物在主屏上以整屏大小出现了一瞬——这就是用户抱怨的「用手机时闪屏」。

正确的做法分两种：

- **后台自动回收**：只在 `am start --display 1` 可用时用，**永不碰 0 号屏**；
- **手动叫回（双指上滑）**：确实需要 `move-stack` 往返（任务可能已经不在任务栈里），
  主屏会闪约 0.1 秒。这是 MIUI 限制下的必然代价，不是 bug。

### 自动回收还要看主屏状态

`raise_pet auto` 会先检查 `main_screen_awake()`（读 `dumpsys power`），
主屏亮着时**不主动抢**，避免在用户正在用时闪屏。

### 监听哪些事件

监控 `logcat -b events`：

```
wm_on_top_resumed_gained_called   # 前台任务变了
wm_on_resume_called               # 任务 resume 但没变前台（官方桌面点回来时只有这个）
wm_finish_activity / wm_destroy_activity / am_proc_died
```

只匹配 `com.rearpet.pet/.MainActivity`，别误伤别的 app。

早期版本只监听 `wm_on_top_resumed_gained_called`，导致「背屏刚醒、官方桌面
resume」那一刻没有任何触发，宠物一直不上来。加上 `wm_on_resume_called` 才修好。

---

## 5. 让出背屏：不能「启动官方桌面」

双指下滑要让出背屏给人看官方界面。直觉是启动官方 launcher，但：

```bash
am start ... SubScreenLauncher
# -> its current task has been brought to the front   （画面根本不变）
```

因为官方桌面已经是背屏的 home，`am start` 只是把它"提到前台"而已。

正确做法：**app 自己退到后台**，露出来的自然就是 home：

```java
moveTaskToBack(false);   // 通过广播 com.rearpet.pet.BACK 触发
```

另外，**别在 app 里写「自己抢回前台」**（`AppTask.moveToFront` 之类）：
后台启动会被 BAL 拦截，而且会和官方桌面互抢，导致官方背屏永远退不出去。

---

## 6. 页面加载：为什么不只用 `file://`

早期把页面打进 APK，用 `file:///android_asset/pet/index.html` 加载，踩了三个坑：

1. **`aapt2 -A` 在 Windows 上把资源名写成反斜杠**
   （`AssetManager.list("")` 里是 `pet\index.html`），导致 not-found。
   → 改用 `tools/pack_assets.py`，用 `zipfile` 以标准 `/` 名字写 assets。
2. **`file://` 在新版 WebView 上不可靠**（fetch 跨源、资源加载都容易踩）。
   → 干脆不用，改在 app 内起一个只监听 `127.0.0.1` 的 http 服务（`LocalAssets.java`，端口 8090+）。
3. **404 响应漏了 `no-store`，被 WebView 缓存 24 小时**
   → 服务端明明修好了，客户端还在用缓存的 404。

现在的加载顺序：

```
1. http://127.0.0.1:8080/pet/index.html   （电脑上的桥接服务，插着 USB 时有）
   ↓ 2.5s 超时或连不上
2. http://127.0.0.1:809x/index.html       （APK 内置副本）
```

页面里 `BRIDGE = (location.port === '8080') ? '' : 'http://127.0.0.1:8080'`，
所以内置副本在插着 USB 时也会自动连上电脑的桥接服务；连不上就退化成
纯本地宠物（自己漫游、眨眼、被戳有反应），每 4 秒重试一次。

**这意味着：不跑 `node server.js` 也能用**，只是改页面要重新打包 APK。

---

## 7. 动画：精灵图，不是逐帧视频

背屏只有 **976×596 物理像素 / 约 347×212 CSS 像素**（density 450），
但刷新率不低，逐帧播放视频很浪费。

用的是**横向精灵图 + CSS `steps()`**：

| 动画 | 帧数 | 尺寸 | 文件 |
|---|---|---|---|
| 待机循环 | 31 | 12400×340 | `idle_sheet.webp` 1.45MB |
| 走路 | 24 | 8160×340 | `walk_sheet24.webp` 988KB |
| 转身 | 21 | 8400×340 | `turn_sheet.webp` 748KB |

角色画布 400×340，脚踩在 y=339，显示时 `width:143.5px; height:122px`。

**为什么用 WebP 而不是 PNG**：q90 实测 PSNR 39dB、alpha 完全无损，
在 122px 显示尺寸下看不出差别，体积只有 1/3（APK 从 6.0MB 降到 3.6MB）。

素材怎么来的、怎么重新生成，见 [ASSETS.md](ASSETS.md)。

---

## 8. 免电脑路线（未实现，留给后来人）

现在的架构依赖电脑跑 `daemon/install.ps1`。想彻底摆脱电脑，方向是 **Shizuku**：

1. 用户在手机上装 [Shizuku](https://shizuku.rikka.app/)，用无线调试激活；
2. app 通过 Shizuku 的 `IActivityManager` / `IPackageManager` 代理执行 shell 命令；
3. 把 `petd.sh` 的逻辑移植成 Java（或用 Shizuku 起一个 shell 子进程）。

难点：
- Shizuku 每次重启都要重新激活（除非有 root）
- `move-stack` 这类 `am` 子命令，Shizuku 的 API 不一定都有对应方法，
  可能需要通过 `Shizuku.newProcess()` 直接起 `sh -c`
- 后台常驻 + 保活策略要重做

如果有人做出来了，欢迎 PR。

---

## 9. 如果你想移植到别的机型

需要重新确认这几件事（都写在 `petd.sh` 顶部）：

```sh
DISP_REAR=1                      # 背屏的 display id，可能是别的数字
PKG=com.rearpet.pet
ACT=$PKG/.MainActivity
TOUCH_NAME=Xiaomi_Touch_Input_1  # getevent -pl 里背屏触摸设备的名字
```

排查命令：

```bash
adb shell dumpsys display | grep -i "display id"     # 找背屏 id
adb shell getevent -pl | grep -i touch               # 找触摸设备名
adb shell am stack list | grep -i subscreen          # 找官方背屏 launcher 包名
```

**注意**：不同 MIUI 版本的 `move-stack` 行为可能不同，甚至可能被彻底移除。
