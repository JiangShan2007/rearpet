# rearpet v0.5.2 — 紧急修复「不停切换 / 退出」

## 症状

宠物每 2 秒被杀一次、重启一次，背屏一直在闪，App 反复退出。日志里是这样的：

```
00:39:39 req: App 请求上背屏
00:39:40 place: 先在 0 号屏建任务 13842，再 move-stack 到 1
00:39:41 req: App 请求上背屏
00:39:41 place: 先在 0 号屏建任务 13843，...
00:39:43 req: App 请求上背屏
00:39:45 place: 先在 0 号屏建任务 13844，...
...（任务号一路涨）
```

## 根因

`place_pet` **每一次都先 `am force-stop` 再重建**。于是形成闭环：

```
App 认为自己不在背屏
   ↓ 写搬家请求文件
daemon request_loop 看到文件
   ↓ place_pet: am force-stop 杀掉 App
App 重启，落在主屏
   ↓ 又认为自己不在背屏
写搬家请求文件 …… 回到第一步
```

每一轮大约 2 秒，永远不会停下来。

## 修复

### 1. `place_pet` 拆成 hard / soft 两种模式

| 模式 | 谁用 | 行为 |
|---|---|---|
| `hard` | `--place`（安装时） | force-stop 重建。保留"重装 APK 后清掉背屏空壳"的能力 |
| `soft` | App 请求、自动回收 | **只做 move-stack，绝不 force-stop** |

`soft` 模式下任务已经存在就直接搬过去，不会杀 App，循环自然断开。

### 2. `request_loop` 加闸门

App 在"自己认为还没到背屏"时会反复写请求文件。现在 **3 秒内只处理一次**，
其余直接忽略并记日志。

### 3. 宠物已在前台时，双指上滑不再搬

原来不管宠物是不是已经在最前面，双指上滑都会做一次 `move-stack` 往返 ——
白闪 0.1 秒。现在先检查背屏前台是不是宠物，是就直接返回。

## 实测

修复后连续观察 25 秒：

```
11-29 00:41:57 === petd 启动 pid=28701 ===
11-29 00:41:57 启动时 1 号屏前台：Task{... com.rearpet.pet ... visible=true}
11-29 00:41:57 gest: 开始监听 /dev/input/event7
11-29 00:41:58 gest: 双指下滑 -> 官方背屏
```

- `req:` 出现 **0 次**
- `place` 出现 **0 次**
- 搬家请求文件**不存在**（App 不再请求）
- 宠物稳定在背屏前台（`visible=true`）

## 升级

```powershell
adb install -r rearpet.apk                      # 0.5.2
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\install.ps1
```

**只更新 daemon 也行**（真正的修复在 `petd.sh` 里）：

```powershell
adb push daemon\petd.sh /data/local/tmp/petd.sh
adb shell "chmod 755 /data/local/tmp/petd.sh"
adb shell "sh /data/local/tmp/petd.sh --kill"
adb shell "nohup sh /data/local/tmp/petd.sh >/dev/null 2>&1 &"
```

## 如果又出问题

```bash
adb shell sh /data/local/tmp/petd.sh --kill
```

这一条能立刻停掉所有后台行为。

## 许可

**代码 MIT · 角色美术 CC BY-NC-SA 4.0**
（上善无形 / ZipZipPipe / 这个刀子真甜，不得商用，修改后须同协议共享）
详见仓库 [LICENSE-ASSETS](https://github.com/JiangShan2007/rearpet/blob/main/LICENSE-ASSETS)。
