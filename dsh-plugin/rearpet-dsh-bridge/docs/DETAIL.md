# 背屏宠物：状态推送

把 DeepSeek Harness **真实的**轮次状态推给本机桥接服务，让小米 17 Pro Max 妙享背屏上的宠物
跟着「DSH 在干什么」走，而不是等人手动 `/set`。

## 它做了什么

监听会话日志里的既有事件（只读，不写任何东西），聚合成一个状态，`GET` 给桥接：

| 会话里发生的事 | 推给宠物的状态 |
|---|---|
| `turn/start` | `working`（走过去坐下敲键盘） |
| 卡在等授权：`approval/asked` 或 `ask_user_question` 在等你回答 | `asking`（琥珀色 `？`，跳得慢） |
| `turn/end` 且 `reason.kind = completed` | `done`（闪烁+欢呼 6 秒）→ `waiting`（跳动 39 秒）→ `idle` |
| `turn/end` 且 `reason.kind = error` | `error`（保持 20 秒） |
| `turn/end` 其他原因（aborted / interrupted / blocked / forked） | `waiting`（跳动 39 秒后回 `idle`） |
| `turn/end` 且 `reason.kind = max-tokens`（被截断） | 同其他原因：`waiting`，不当作"完成" |
| 一段时间没有任何会话 | `idle` |
| 桥接不在 | 什么都不做，只记一条日志 |

多个会话同时存在时按优先级取：
**`asking` > `working` > `error` > `done` > `waiting` > `idle`**。

## 配置

在 `cordis.patch.yml` 里改：

| 键 | 默认 | 说明 |
|---|---|---|
| `bridge` | `http://127.0.0.1:8080` | 桥接服务地址（`server/server.js`） |
| `doneHoldMs` | `6000` | 「完成」那档亮多久（闪烁 + 欢呼） |
| `celebrateHoldMs` | `39000` | 接着「等你来问」那档（跳动）多久；两档合计约 45 秒后回 `idle` |
| `errorHoldMs` | `20000` | 「出错」保持多久 |
| `sessionTtlMs` | `1800000` | 会话静默多久后从聚合里清掉 |
| `debounceMs` | `200` | 状态变化后推迟多久再推（合并连续事件） |
| `resyncMs` | `15000` | 定期重推间隔（桥接重启后能自己恢复；60 秒会让盲窗太长） |
| `dryRun` | `false` | 只打日志不推送，排障用 |

## 限制

- 桥接服务得先起来（`node E:\rearpet-github\server\server.js`），手机侧还要
  `adb reverse tcp:8080 tcp:8080`，否则背屏上的页面连不到电脑。
- 它只反映**轮次**状态。子代理（subagent）在独立会话里跑，同样会被算进来
  （任一子会话在干活 → `working`）。
- 权限询问 / 用户提问这些「等人操作」的时刻**已经能单独识别**了：
  `approval/asked`（等你点授权）和 `ask_user_question`（等你回答问题）都映射成
  `asking`，和"还在干活"区分开。
- 状态是推给桥接后由页面轮询取的，最坏延迟约 0.5~1 秒（页面 0.5 秒一轮）。
