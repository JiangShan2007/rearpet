/**
 * rearpet-dsh-bridge
 *
 * 把 DeepSeek Harness 真实的轮次状态推给「小米背屏宠物」的桥接服务，
 * 让背屏上那只小女仆反映的是 DSH 真正在干什么，而不是等人手动 /set。
 *
 * 状态从会话日志来（session/event 是权威、可回放的既有事件），不自己造事件类型：
 *
 *   turn/start                     → working（正在干活）
 *   turn/end reason.kind=completed → done（完成，闪一下）→ 之后回落 waiting
 *   turn/end reason.kind=error     → error
 *   turn/end 其余（aborted / interrupted / blocked / forked / max-tokens）
 *                                  → waiting
 *
 * 多个会话同时存在时取「最紧」的那个：有任何一个在干活就是 working。
 *
 * 设计约束（来自 DSH 插件规范）：
 *   - 只读 session/event，不往会话里 append 任何东西；
 *   - 所有注册都挂在 ctx 上，插件卸载时自动摘掉；
 *   - 桥接连不上只是没推送，绝不影响 DSH 本身。
 */

import http from 'node:http';

export const name = 'rearpet-dsh-bridge';

const DEFAULTS = {
  bridge: 'http://127.0.0.1:8080',
  /** done 状态保持多久再回落到 waiting（毫秒） */
  doneHoldMs: 6000,
  /** error 状态保持多久（毫秒） */
  errorHoldMs: 20000,
  /** 会话静默超过这么久就从聚合里清掉（毫秒） */
  sessionTtlMs: 30 * 60 * 1000,
  /** 推送去抖（毫秒） */
  debounceMs: 200,
  /** 定期重推当前状态，防止桥接重启后状态漂移（毫秒） */
  resyncMs: 60 * 1000,
  /** 关掉推送（只观察不发送，排障用） */
  dryRun: false,
};

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  /** sessionId -> { state, at } */
  const sessions = new Map();

  let lastPushed = null;      // 上一次成功推给的 state
  let pendingTimer = null;    // 去抖计时器
  let pushInFlight = false;
  let lastErrorLog = 0;

  ctx.on('session/event', (session, event) => {
    try {
      onSessionEvent(session, event);
    } catch (e) {
      // 监听器内部出错绝不能影响会话本身的提交
      console.error('[rearpet] session/event handler failed: ' + (e && e.message));
    }
  });

  function onSessionEvent(session, event) {
    if (!event || typeof event.type !== 'string') return;
    const id = (session && session.id) || 'unknown';
    const now = Date.now();

    if (event.type === 'turn/start') {
      setSession(id, 'working', now);
      return;
    }
    if (event.type === 'turn/end') {
      const kind = turnEndKind(event);
      if (kind === 'error') setSession(id, 'error', now);
      else if (kind === 'completed' || kind === 'max-tokens') setSession(id, 'done', now);
      else setSession(id, 'waiting', now);
      return;
    }
    // 其他事件只用来刷新会话活跃时间，顺便把已经过期的状态收干净
    const cur = sessions.get(id);
    if (cur) cur.at = now;
  }

  /**
   * turn/end 的 reason 是 TurnEndReason 联合类型（{kind:'completed'} 等）。
   * 事件形状在不同版本里可能把 reason 放在顶层或 data 里，这里两种都认。
   */
  function turnEndKind(event) {
    const reason = event.reason || (event.data && event.data.reason) || null;
    if (!reason) return 'completed';           // 老形状没有 reason，按完成算
    if (typeof reason === 'string') return reason;
    return reason.kind || 'completed';
  }

  function setSession(id, state, now) {
    const prev = sessions.get(id);
    // working 反复刷新不该引起重推，只要状态没变就只更新时间
    sessions.set(id, { state, at: now, since: prev && prev.state === state ? prev.since : now });
    if (!prev || prev.state !== state) {
      schedulePush();
      // done / error 是"有时效"的状态：到点要靠自己推一次才能落到 waiting，
      // 否则页面会一直停在完成/出错那一帧，等下一个事件才动。
      if (state === 'done') schedulePushAfter(cfg.doneHoldMs);
      else if (state === 'error') schedulePushAfter(cfg.errorHoldMs);
    }
  }

  /** 到点再推一次（用来让 done / error 自己过期）。 */
  function schedulePushAfter(ms) {
    const t = setTimeout(() => { push(false).catch(() => {}); }, Math.max(50, ms) + 50);
    t.unref?.();
  }

  /** 当前应该显示给宠物的状态。 */
  function aggregate(now) {
    let working = false, error = false, done = false, waiting = false;
    for (const [id, s] of sessions) {
      if (now - s.at > cfg.sessionTtlMs) { sessions.delete(id); continue; }
      if (s.state === 'working') working = true;
      else if (s.state === 'error') { if (now - s.since < cfg.errorHoldMs) error = true; }
      else if (s.state === 'done') { if (now - s.since < cfg.doneHoldMs) done = true; else waiting = true; }
      else if (s.state === 'waiting' || s.state === 'idle') waiting = true;
    }
    if (working) return 'working';
    if (error) return 'error';
    if (done) return 'done';
    if (waiting) return 'waiting';
    return 'idle';
  }

  function schedulePush() {
    if (pendingTimer) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      push();
    }, cfg.debounceMs);
  }

  async function push(force) {
    if (pushInFlight) return;
    pushInFlight = true;
    try {
      const state = aggregate(Date.now());
      if (!force && state === lastPushed) return;
      if (cfg.dryRun) {
        console.log('[rearpet] dryRun state=' + state);
        lastPushed = state;
        return;
      }
      const ok = await post('/set?state=' + encodeURIComponent(state));
      if (ok) {
        lastPushed = state;
      } else {
        // 桥接不在就只是没推，别刷屏
        const now = Date.now();
        if (now - lastErrorLog > 30000) {
          lastErrorLog = now;
          console.warn('[rearpet] bridge unreachable at ' + cfg.bridge + ' (state=' + state + ')');
        }
      }
    } finally {
      pushInFlight = false;
    }
  }

  function post(pathAndQuery) {
    return new Promise((resolve) => {
      let url;
      try {
        url = new URL(pathAndQuery, cfg.bridge.endsWith('/') ? cfg.bridge : cfg.bridge + '/');
      } catch {
        return resolve(false);
      }
      const req = http.get(url, { timeout: 3000 }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
      });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    });
  }

  // 定期重推：桥接进程重启后它自己是 idle，这里能把它拉回真实状态
  // 定时器挂在 ctx.effect 上，插件卸载时由 DSH 负责清掉
  ctx.effect(() => {
    const resync = setInterval(() => { push(true).catch(() => {}); }, cfg.resyncMs);
    resync.unref?.();
    return () => {
      clearInterval(resync);
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    };
  });

  // 装载时立刻推一次：桥接上可能还挂着上次的旧状态（比如 done），
  // 只靠 60 秒一次的重推会让它一直亮着，看着像卡住。
  push(true).catch(() => {});

  console.log('[rearpet] bridge plugin active -> ' + cfg.bridge
    + (cfg.dryRun ? ' (dryRun)' : ''));
}
