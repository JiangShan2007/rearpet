# 这玩意会对你的手机做什么

一份诚实的影响清单。每一条都对应代码里实际存在的行为，不是「理论上应该没问题」。

---

## 一、它会碰的东西（全部列出）

### 1. 在 `/data/local/tmp/` 下写 4 个文件

| 文件 | 内容 | 大小 |
|---|---|---|
| `petd.sh` | 守护进程本体 | 13 KB |
| `petgest.sh` | 手势解析器 | 5 KB |
| `petd.log` | 运行日志（256KB 自动轮转） | 可变 |
| `pet.mode` / `petd.pid` / `petd.kids` / `petd.last` / `petd.fights` | 几个状态标记 | 几十字节 |

`/data/local/tmp` 是 Android 给 shell 用的临时目录，**不占系统的 /system、/data 分区**，重启会被清空（这也是为什么重启后要重跑 install.ps1）。

### 2. 常驻 3 个进程（约）

```
petd.sh       主进程
├─ gesture_loop   → getevent（读背屏触摸）
├─ reclaim_loop   → logcat（读 Activity 生命周期事件）
├─ verify_loop    → 每 15 秒一次 am stack 检查
└─ request_loop   → 每秒看一次 App 有没有写「搬家请求」
```

它们都是 **sleep / 阻塞读** 状态，不是忙等。CPU 占用接近 0。

### 3. 读背屏触摸设备

```sh
getevent -q -l /dev/input/eventN
```

**只读旁路**。Linux evdev 是广播式的，多个进程同时读，**不会消费事件**，
所以系统照常收到你的触摸。它只用来识别「双指上滑 / 下滑」这一个手势。

### 4. 读 logcat 的 events 缓冲区

```sh
logcat -b events -s wm_on_top_resumed_gained_called wm_on_resume_called ...
```

只读，且静音掉一切无关 tag。用来知道「官方背屏有没有回到前台」。

### 5. 搬自己的任务

```sh
am display move-stack <自己taskId> 1
```

**只搬 `com.rearpet.pet` 自己的任务**，不碰任何别的应用。

### 6. 只杀自己的进程

`--kill` 现在只清 `petd.sh` 自己 + 它登记在 `petd.kids` 里的循环 pid，
以及这些 pid 的**直接子进程**（那几个 getevent / logcat）。

> 早期版本这里是 `ps -A | grep '(getevent|logcat)$' | kill -9`——那是横扫，
> 你自己开的 logcat、别的调试工具会被一起杀掉。**已修**。

### 7. App 有一个常驻通知

`PetService` 是前台服务，状态栏会有一条「背屏宠物在运行」。

- 通道重要性 `IMPORTANCE_MIN`（最低）
- 不响、不震、不亮屏
- 锁屏不显示（`VISIBILITY_SECRET`）
- 不能划掉（`setOngoing(true)`）

它的作用是**阻止系统冻结宠物进程**，否则背屏一亮没人把宠物叫回来。

---

## 二、它明确**不会**做的事

| 不会 | 为什么 |
|---|---|
| ❌ 不 root、不越权 | 全程 shell 权限，不碰 su |
| ❌ 不改系统设置 | 没有 settings put / 没有写 /system |
| ❌ 不装系统组件 | 只有普通 APK + 一个 shell 脚本 |
| ❌ 不杀别人的进程 | 见上面第 6 条 |
| ❌ 不碰别的应用的数据 | 只读自己包的私有目录和公共 logcat 事件 |
| ❌ 不联网 | WebView 只连 `127.0.0.1`，没有外网请求 |
| ❌ 不读位置/相机/麦克风/通讯录 | Manifest 里就没有这些权限 |
| ❌ 不阻止你正常触摸 | evdev 是广播读取，见第 3 条 |

Manifest 里的权限一共 5 个，全部是必需的：

```
INTERNET                 WebView 加载 127.0.0.1 的页面
REORDER_TASKS            任务前后台调整
FOREGROUND_SERVICE       前台服务（就是那条通知）
FOREGROUND_SERVICE_SPECIAL_USE   同上，Android 14+ 要求
POST_NOTIFICATIONS       显示那条通知
```

**没有一个是敏感的。**

---

## 三、已知的轻微影响（诚实说明）

### 1. 状态栏多一条通知
可以接受的话就留着；不能接受就别用这个项目——**它是刚需**，去掉通知进程会被系统冻结。

### 2. 背屏亮着时会更耗电
宠物在动 = WebView 一直在跑 CSS 动画。背屏熄灭后页面会被 Chromium 节流，功耗自然掉下来。

### 3. 双指上滑叫回时会闪一下（约 0.1 秒）
这是 MIUI 限制下的**必然代价**：任务被官方桌面压住时，同屏 `move-stack` 会被拒，
只能搬出去再搬回来。只有你**主动**双指上滑才会发生。

> 自动回收（auto）**绝不会**做这件事——宁可让宠物暂时被盖住，也不闪你的屏。

### 4. 默认会「占着」背屏
`pet.mode` 默认是 `pet`，意思是官方背屏一回到前台就想把宠物拉回来。
不想这样时，**双指下滑**切到官方，mode 变成 `official`，之后就不抢了。

---

## 四、怎么彻底停掉 / 删干净

### 临时停用（保留安装）

```bash
# 停守护进程
adb shell sh /data/local/tmp/petd.sh --kill

# 以后想恢复
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\install.ps1
```

或者干脆**双指下滑**切到官方背屏，宠物就不再抢前台。

### 彻底卸载

```bash
adb shell sh /data/local/tmp/petd.sh --kill
adb uninstall com.rearpet.pet
adb shell "rm -f /data/local/tmp/petd.* /data/local/tmp/petgest.sh /data/local/tmp/pet.mode"
adb shell "rm -rf /storage/emulated/0/Android/data/com.rearpet.pet"
```

`/data/local/tmp` 本身不用管，重启就空。

### 验证真的删干净了

```bash
adb shell 'ps -A -o PID,ARGS | grep -E "petd|rearpet"'   # 应该什么都没有
adb shell 'ls /data/local/tmp/pet*'                       # 应该 No such file
adb shell 'pm list packages | grep rearpet'               # 应该没有输出
```

---

## 五、翻车过、已经修掉的坑

这些是开发过程中真实发生过、并且会直接影响手机正常使用的问题：

| 坑 | 后果 | 现状 |
|---|---|---|
| `am stack move-task 4 13328` | **system_server 直接 NPE**，任务图损坏，只能重启手机 | 已废弃，只用 `am display move-stack` |
| `move-stack 0→1` 往返回收 | 宠物在主屏整屏出现约 0.35 秒 = **正常用手机时闪屏** | 改为 auto 绝不搬同屏 |
| `--kill` 横扫 logcat/getevent | **杀掉用户自己的调试进程** | 改为只清自己登记的 pid |
| `reclaim` 匹配过宽 | 背屏任何动静都触发抢占尝试 | 只认 `wm_on_resume*` 两个事件 |
| 每 15 秒全量 `dumpsys activity` | 手机功耗/卡顿 | 加 `head`，管道满了就提前退出 |
| `am start --display 1` | MIUI 一律拒绝（102），日志狂刷 | 不再尝试这一条 |

---

## 六、出问题时的「一键回滚」

如果哪天它真的影响了你的正常使用：

```powershell
# 1. 停守护进程（手机上）
adb shell sh /data/local/tmp/petd.sh --kill

# 2. 保险起见，把背包里的宠物任务挪回主屏
adb shell "am stack list | grep com.rearpet.pet"
# 拿到 taskId 后：
adb shell "am display move-stack <taskId> 0"

# 3. 不放心就卸载
adb uninstall com.rearpet.pet
```

**第 1 步就能让所有后台行为停下来**，剩下的都是清理。
