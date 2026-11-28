# rearpet v0.5.3 — 手机重启后自动恢复

## 解决的问题

以前手机一重启，`/data/local/tmp` 被清空，daemon 就没了，得手动再跑一遍
`install.ps1`。忘了跑，宠物就「消失」了。

现在装一次看门狗，以后不用管。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\autostart.ps1 -Install
```

## 它是怎么工作的

看门狗（`daemon/autorecover.ps1`）跑在 Windows 上，每 5 秒查一次：

| 信号 | 含义 |
|---|---|
| `boot_id` 变了 | Linux 每次启动都会生成新的 UUID，所以这是可靠的「手机重启过」 |
| `/data/local/tmp/petd.pid` 的进程不在了 | daemon 挂了（被系统杀、崩溃等） |

任一发生 → 自动跑一遍完整的部署流程。

登录 Windows 时它自己起来（往启动文件夹放了个隐藏窗口的 .vbs，不会弹黑框）。

## 它不会违背你的意愿

`--kill` 现在会写一个 `paused` 标记，放在 App 私有目录
（`/storage/emulated/0/Android/data/com.rearpet.pet/files/paused`，重启不会被清）。

看门狗看到这个标记就不动手。只有重新跑 `install.ps1` 才清除标记。

```
你主动停  → paused 写入 → 看门狗闭嘴
你重新部署 → paused 清除 → 看门狗继续看护
意外挂掉  → 没有 paused → 看门狗拉起
```

## 实测

| 场景 | 结果 |
|---|---|
| 意外 `kill -9` 掉 daemon | **5 秒内自动恢复** |
| 用户主动 `--kill` | 45 秒观察期，看门狗一动不动 ✅ |
| **PC 先重启、手机 daemon 也不在**（看门狗没有历史记忆） | **15 秒内自动恢复** ✅ |
| 重新 `install.ps1` | paused 清除，看门狗恢复看护 ✅ |
| 单独启动第二个看门狗 | 被 lock 挡住，不会重复部署 ✅ |

第三条是特意补的：最早的实现里有个 `firstRun` 判断，导致看门狗第一次启动时
**不会**因为「daemon 不在」而部署——而「PC 和手机都重启过」恰恰是最常见的场景。
这个判断已经去掉。

## 顺手修的两个坑

**1. `install.ps1` 里的中文注释炸掉了后面的命令**

PowerShell 5.1 按 GBK 解码 `.ps1`，UTF-8 的中文字节把换行符吃掉了，
于是紧跟其后的 `rm -f .../paused` 被并进注释、**永远不执行**。

结果就是：部署「成功」了，但 `paused` 标记一直留着，看门狗永远不干活。

已改回纯 ASCII。这个文件头一直写着「must stay ASCII」，是我自己违反了。

**2. 看门狗日志乱码**

部署输出用 `*>>` 重定向，PS 5.1 默认写 UTF-16LE；自己的 `Log()` 写 UTF-8。
两种编码交错在同一文件里，读出来是 `[ 2 / 4 ] o l d ...` 这种带空格的鬼东西。

改为捕获输出、统一经 `Log()` 写 UTF-8。

## 为什么看门狗在 PC 上

没有 root 或 Shizuku，手机端拿不到执行 `am display move-stack` 的 shell 权限。
那份权限只存在于 adb 连接里。所以「重启后恢复」只能由 PC 侧发起。

想要真正的手机端自恢复，需要 Shizuku（你手机装了这个包，但服务没跑）。
那条路我还没做。

## 升级

```powershell
adb install -r rearpet.apk
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File daemon\autostart.ps1 -Install
```

APK 只有版本号变化，修复和新功能都在 `daemon/` 里。

## 许可

**代码 MIT · 角色美术 CC BY-NC-SA 4.0**
（上善无形 / ZipZipPipe / 这个刀子真甜 · 不得商用 · 修改后须同协议共享）
