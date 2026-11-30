# 背屏宠物：状态推送

把 DeepSeek Harness **真实的**轮次状态推给本机桥接服务，让小米 17 Pro Max 妙享背屏上的宠物
跟着「DSH 在干什么」走，而不是等人手动 `/set`。

## 它做了什么

监听会话日志里的既有事件（只读，不写任何东西），聚合成一个状态，`GET` 给桥接：

| 会话里发生的事 | 推给宠物的状态 |
|---|---|
| `turn/start` | `working`（走过去坐下敲键盘） |
| `turn/end` 且 `reason.kind = completed` | `done`（完成），约 6 秒后回落 `waiting` |
| `turn/end` 且 `reason.kind = error` | `error` |
| `turn/end` 其他原因（aborted / interrupted / blocked / forked / max-tokens） | `waiting` |
| 一段时间没有任何会话 | `idle` |
| 桥接不在 | 什么都不做，只记一条日志 |

多个会话同时存在时取「最紧」的那个：任何一个在干活就是 `working`；否则优先显示
尚未过期的 `error`，再是刚完成的 `done`，再是 `waiting`。

## 配置

在 `cordis.patch.yml` 里改：

| 键 | 默认 | 说明 |
|---|---|---|
| `bridge` | `http://127.0.0.1:8080` | 桥接服务地址（`server/server.js`） |
| `doneHoldMs` | `6000` | 「完成」亮多久再回落到等待 |
| `errorHoldMs` | `20000` | 「出错」保持多久 |
| `sessionTtlMs` | `1800000` | 会话静默多久后从聚合里清掉 |
| `resyncMs` | `60000` | 定期重推间隔（桥接重启后能自己恢复） |
| `dryRun` | `false` | 只打日志不推送，排障用 |

## 限制

- 桥接服务得先起来（`node E:\rearpet-github\server\server.js`），手机侧还要
  `adb reverse tcp:8080 tcp:8080`，否则背屏上的页面连不到电脑。
- 它只反映**轮次**状态。子代理（subagent）在独立会话里跑，同样会被算进来
  （任一子会话在干活 → `working`）。
- 权限询问 / 用户提问那些「等人操作」的时刻，在当前实现里表现为 `turn/end` 的
  `blocked`，也就是 `waiting`，不会细分成「在等授权」。
- 状态是推给桥接后由页面轮询取的，最坏延迟约 1 秒（页面 0.8 秒一轮）。
