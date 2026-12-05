# rearpet · 小米 17 Pro Max 背屏宠物

在小米 17 Pro Max 的**妙享背屏**上养一只会动的宠物，它会跟着你电脑上的 AI 助手一起「上班」。

<p align="center">
  <img src="server/pet/img/front.png" width="180" alt="大肥鱼">
</p>

> ### 许可（务必先看）
>
> - **代码** → MIT（[LICENSE](LICENSE)）
> - **角色美术** → **CC BY-NC-SA 4.0**（[LICENSE-ASSETS](LICENSE-ASSETS)）
>
> 角色美术的作者：**上善无形**（角色原案「溟月」）、**ZipZipPipe**（女仆版）、**这个刀子真甜**（Q 版）。
>
> 三条硬性要求，转载/修改/再分发都必须遵守：
> **① 必须署名**（保留作者信息）· **② 不得商用** · **③ 修改后必须以相同的 CC BY-NC-SA 4.0 协议共享**
>
> 素材权利不在项目作者手上，所以**代码可以 MIT、素材不能**。想商用请自行替换
> `server/pet/img/` 下的图（见 [docs/ASSETS.md](docs/ASSETS.md)）。
>
> 署名**跟着安装包走**：APK 内嵌 `assets/pet/CREDITS.txt`，页面 `<head>` 里也带完整署名，
> 所以别人把 APK 转手发给第三人时，署名不会丢。


> ⚠️ **这是一个逆向/折腾类项目，不是官方功能。** 它靠 `adb shell` 和 MIUI 的后台任务接口工作，小米随时可能在后续系统更新里堵掉。刷机有风险，本仓库不做任何保证。
>
> 📋 **它会对你手机做什么、明确不会做什么，全部列在 [docs/SAFETY.md](docs/SAFETY.md)**，包括怎么临时停用、怎么删干净、以及一键回滚。装之前请先读那篇。

---

## 先读这一段：它必须外接一台电脑

这不是一个「装上就能用」的 APK。原因在系统层面：

MIUI **禁止任何应用自己启动到背屏**。你会在 logcat 里看到：

```
ActivityStarterImpl: should not allow app = com.rearpet.pet show on rear display
result code=102
```

这条限制对**所有** app 生效（官方设置、微信、我们自己写的，一视同仁）。唯一能绕过去的路是：先在**主屏**把任务拉起，再用 `am display move-stack <taskId> 1` 把整个任务搬到 1 号屏。

而 `am` 需要 **shell 权限**，手机上没有 root 就拿不到。所以：

```
     ┌─────────┐   USB / adb    ┌──────────────┐
     │  电脑   │ ─────────────> │ 小米 17 ProMax│
     │         │  推 shell 脚本 │  背屏 = 1 号屏 │
     └─────────┘                └──────────────┘
```

**现状：使用时需要在旁边开一台电脑，USB 连着手机。**
（进阶的免电脑方案见 [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) 结尾，需要 Shizuku，尚未实现。）

---

## 交互

| 动作 | 结果 |
|---|---|
| **双指下滑**（背屏上） | 让出背屏，显示官方背屏 |
| **双指上滑**（背屏上，或主屏滑到背屏） | 把宠物叫回来 |
| **单指轻点**宠物 | 它有反应：扭头看你、眨眼、跳一下 |
| 宠物被官方桌面挤掉 | 自动抢回来（不会闪主屏） |

宠物空闲时会待机呼吸、偶尔眨眼；有活干的时候会低头忙、偶尔抬头瞥你一眼。

---

## 安装

### ⬇️ 直接下载

**[rearpet.apk v0.5.4](https://github.com/JiangShan2007/rearpet/releases/latest)** — 5.6 MB

### 前置条件

- 小米 17 Pro Max，MIUI 版本能在背屏上用「妙享背屏」
- Windows 电脑（脚本是 PowerShell 写的）
- 手机开启 **开发者选项 → USB 调试**，并同意电脑的 RSA 授权
- 电脑有 **adb**（[platform-tools](https://developer.android.com/studio/releases/platform-tools)）和 [Node.js](https://nodejs.org/)（仅当你需要热更新页面时）

### 三步

```powershell
# 1. 装 APK（上面那个链接下载下来的）
adb install rearpet.apk


# 2. 部署手机端守护进程
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\install.ps1

# 3.（可选）起电脑端网页服务，方便改页面不重新打包
cd server; node server.js
```

**双击背屏唤醒**，然后双指上滑——宠物就出来了。

> 为什么要双击？背屏休眠时 `move-stack` 不生效，必须先把它点亮。

### 手机重启之后：自动恢复

`/data/local/tmp` 会被清空，daemon 就没了。**装一次看门狗，以后不用手动管**：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\autostart.ps1 -Install
```

它会往 Windows 启动文件夹放一个隐藏窗口的启动器，登录时自动拉起 `autorecover.ps1`。
看门狗盯两件事：

- 手机的 `boot_id` 变了（Linux 每次启动都会换这个 UUID）= 手机重启过
- `/data/local/tmp/petd.pid` 里的进程不在了

任一发生就自动重新部署。**实测意外 `kill -9` 后 5 秒内恢复。**

**它不会违背你的意愿**：`--kill` 会写一个 `paused` 标记（放在 App 私有目录，重启不会被清），
看门狗看到就闭嘴；只有重新跑 `install.ps1` 才会清掉标记。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\autostart.ps1 -Status   # 看状态
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\autostart.ps1 -Remove   # 卸载自启
```

> **为什么看门狗在 PC 上而不是手机上？**
> 没有 root 或 Shizuku 的话，手机端拿不到执行 `am display move-stack` 的 shell 权限。
> 那份权限只存在于 adb 连接里，所以「重启后恢复」的逻辑只能放在 PC 侧。

---

## 它是怎么做到的

完整原理、踩过的坑、每个诡异现象的解释都在 **[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**，这里给个摘要：

1. **`am start --display 1` 必被拒**（`result code=102`），只能 `move-stack` 搬运
2. **背屏休眠时搬不动**，得先点亮
3. **不能反复 `move-stack 0→1`**：那会让**主屏闪一下**，这是很多背屏脚本的观感杀手
4. 触摸事件从 `/dev/input/eventN` 读，**eventN 每次重启都会变**，必须按设备名 `Xiaomi_Touch_Input_1` 动态解析
5. `sendevent` 写不进去（无权限），所以只能「读手势 → 执行命令」，不能模拟点击
6. 动画是**精灵图 + WebP**：31 帧待机循环、24 帧走路、21 帧转身，连同几段真视频一起塞进 5.6MB 的 APK

### 状态从哪来（V1.0）

宠物不是靠手点才动。`dsh-plugin/` 里有个 DeepSeek Harness 插件，它订阅会话日志里的
既有事件（只读，不改任何东西），把当前状态推给电脑上的桥接服务。

**每个状态对应什么动作**（这就是全部映射，没有隐藏规则）：

| DSH 里发生的事 | 桥接 `state` | 背屏上她 | 戳她一下 |
|---|---|---|---|
| 一轮开始干活 | `working` | 走到工位 → 坐下 → 敲键盘（真视频循环） | 播「抬头看你」，镜头推近 2.5 秒 |
| **卡在等你点授权**，或 `ask_user_question` 在等你回答 | `asking` | 琥珀色光 + `？`，跳得慢，一眼看出在问你 | 蹭一下 |
| 授权/回答给了，那一轮继续 | `working` | 走回工位接着敲 | 同上 |
| 这一轮干完 | `done`（亮 6 秒） | 回到原位、整体发光、冒 `✓` + 星星 | 蹭一下 |
| 完成后再过一会（合计约 45 秒） | `waiting`（跳动 39 秒） | 白色 `！`，跳得快 | 蹭一下 |
| 完成后超过约 45 秒，或压根没活 | `idle` | 整帧站立循环（呼吸/眨眼/头发飘），会自己遛达 | 戳一下有反应；拖动时换成"手脚扑腾"且跟着手走 |
| 这一轮报错 | `error`（保持 20 秒） | 灰化 + 红晕 + `×`，发抖 | 缩一下 |
| 桥接断了（电脑关机/拔线） | — | **画面不变**，继续当前状态 | 照常能戳能拖 |

多个会话（含子代理）同时存在时按这个优先级取：**有人在等你 > 有人在干活 > 出过错
> 刚完成 > 待命 > 空闲**。装法见
[`dsh-plugin/rearpet-dsh-bridge/README.md`](dsh-plugin/rearpet-dsh-bridge/README.md)。

---

## 兼容性

| 项 | 状态 |
|---|---|
| 小米 17 Pro Max | ✅ 实测可用 |
| 其他带妙享背屏的小米机型 | ⚠️ **未测试**。背屏的 display id、`SubScreenLauncher` 包名、触摸设备名都可能不同 |
| 其他 Android | ❌ 不适用 |
| MIUI / HyperOS 大版本更新后 | ⚠️ 可能失效，`move-stack` 是内部接口 |

**别指望它是通用的。** 遇到问题看 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)。

---

## 常见问题

**Q：装完 APK，点桌面图标没反应？**
A：这是设计如此。图标只写一个「请把我搬到背屏」的请求就退出，主屏上不出现宠物。真正拉起来的是 `petd.sh`。

**Q：宠物一出来就被背屏桌面挤下去？**
A：daemon 里的 `reclaim_loop` 会抢回来。如果一直抢不回来，看 `adb shell tail -f /data/local/tmp/petd.log`。

**Q：为什么叫不出宠物，还闪了一下主屏？**
A：双指上滑走的是 `raise_pet force`，它必须做一次 `move-stack` 往返，主屏会闪约 0.1 秒。这是 MIUI 限制下的代价，不是 bug。

**Q：能换成我自己的角色吗？**
A：可以。把 `server/pet/img/` 里的精灵图换成你的，改 `index.html` 里对应的尺寸和帧数，重新 `build.ps1`。详见 [docs/ASSETS.md](docs/ASSETS.md)。

**Q：为什么不直接在手机上跑 daemon？**
A：Android app 没有权限执行 `am display move-stack`。要么 root，要么 Shizuku。

---

## 目录结构

```
rearpet/
├── app/                 # Android 源码（WebView 宠物壳）
│   ├── AndroidManifest.xml
│   └── src/com/rearpet/pet/
├── daemon/              # 手机端 shell 守护进程
│   ├── petd.sh          # 主守护：手势、抢占、保活
│   ├── petgest.sh       # getevent 手势解析
│   ├── install.ps1      # 一键部署
│   └── test/            # 手势解析的回归夹具
├── server/              # 电脑端：网页 + 调试桥
│   ├── server.js
│   └── pet/             # index.html + 精灵图
├── dsh-plugin/          # DeepSeek Harness 插件：把真实状态推给桥接
│   └── rearpet-dsh-bridge/
├── tools/               # 构建辅助 + 无头浏览器回归/截图脚本
├── docs/                # 原理 / 排障 / 素材制作 / 安全影响
└── build.ps1            # 从源码构建 APK
```

---

## 许可

**代码：MIT** —— 见 [LICENSE](LICENSE)。

**角色素材：CC BY-NC-SA 4.0** —— 见 [LICENSE-ASSETS](LICENSE-ASSETS)。

素材的署名为：

- 角色原案「溟月」— **上善无形**
- 女仆版 — **ZipZipPipe**
- Q 版 — **这个刀子真甜**

这意味着：**素材不能商用**，转发/修改必须署名并以相同协议共享；**也不得宣称这是 DeepSeek 官方形象**。

---

## 免责声明

本项目与小米、DeepSeek 均无关联。使用 `move-stack` 等内部接口属于非官方行为，可能导致系统异常（本项目开发期间就因为误用 `am stack move-task` 让 system_server 崩溃过一次，需要重启手机恢复）。

**你对自己手机上发生的一切负责。**
