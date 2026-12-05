/**
 * rearpet-dsh-bridge
 *
 * 把 DeepSeek Harness 真实的轮次状态推给「小米背屏宠物」的桥接服务，
 * 让背屏上那只小女仆反映的是 DSH 真正在干什么，而不是等人手动 /set。
 *
 * 状态从会话日志来（session/event 是权威、可回放的既有事件），不自己造事件类型：
 *
 *   approval/asked                 → asking（DSH 卡住等你点授权，她不能假装还在干活）
 *   approval/decided               → 回到 working（那一轮还没结束）
 *   tool/call(ask-user 类)         → asking（等你回答问题）
 *   tool/result(对应 callId)       → 回到 working
 *   turn/start                     → working（正在干活）
 *   turn/end reason.kind=completed → done（完成，闪一下）→ 之后回落 waiting
 *   turn/end reason.kind=error     → error
 *   turn/end 其余（aborted / interrupted / blocked / forked / max-tokens）
 *                                  → waiting
 *
 * 多个会话同时存在时取「最紧」的那个：有人在等你 > 有人在干活 > 出过错 > 刚完成 > 待命。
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
  /** done 状态保持多久再进"等你来问"（毫秒）—— 这段是闪烁 + 欢呼 */
  doneHoldMs: 6000,
  /** "等你来问"再保持多久（毫秒）—— 这段是跳动；连同 doneHoldMs ≈ 45 秒后回待机 */
  celebrateHoldMs: 39 * 1000,
  /** error 状态保持多久（毫秒） */
  errorHoldMs: 20000,
  /** 会话静默超过这么久就从聚合里清掉（毫秒） */
  sessionTtlMs: 30 * 60 * 1000,
  /** 推送去抖（毫秒） */
  debounceMs: 200,
  /** 定期重推当前状态，防止桥接重启后状态漂移（毫秒）。15 秒是为了把盲窗压短 */
  resyncMs: 15 * 1000,
  /** 关掉推送（只观察不发送，排障用） */
  dryRun: false,
  /** 排障：把每个 tool/call 的工具名回显到桥接的 /err（正常开着也无害，一次一行） */
  debugToolNames: false,
};

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  /** sessionId -> { state, at, since } */
  const sessions = new Map();
  /** sessionId -> 还没答复的授权 id 集合（approval/asked 计数） */
  const approvals = new Map();
  /** sessionId -> 正在等人回答的 callId 集合 */
  const asks = new Map();

  let lastPushed = null;      // 上一次成功推给的 state
  let pendingTimer = null;    // 去抖计时器
  let pushInFlight = false;
let pushAgain = false;      // 推的过程中又变了状态，推完要补一次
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
    // 真实的事件形状是 { type, seq, time, data: {...} }（DSH 0.2.x 实测）。
    // 字段都在 data 里，别读顶层；同时兼容把载荷摊平在顶层的旧/新形状。
    const d = (event.data && typeof event.data === 'object') ? event.data : event;

    switch (event.type) {
      // ---- 等你点授权：这一轮没结束，但她不该再"敲键盘" ----
      case 'approval/asked': {
        const set = approvals.get(id) || new Set();
        set.add(d.id);
        approvals.set(id, set);
        setSession(id, 'asking', now);
        return;
      }
      case 'approval/decided': {
        const set = approvals.get(id);
        if (set) set.delete(d.id);
        if (!set || set.size === 0) backToWork(id, now);
        return;
      }

      // ---- 等你回答问题（ask_user_question 这类工具）----
      case 'tool/call': {
        if (cfg.debugToolNames) {
          // 排障用：把事件形状回显到桥接的 /err，电脑上 /status 的 lastErr 就能读到
          let raw = '';
          try { raw = JSON.stringify(event).slice(0, 240); } catch {}
          post('/err?m=' + encodeURIComponent('toolcall ' + raw)).catch(() => {});
        }
        if (isAskTool(d.name)) {
          const set = asks.get(id) || new Set();
          set.add(d.callId);
          asks.set(id, set);
          setSession(id, 'asking', now);
        } else {
          touch(id, now);            // 有工具在跑 = 确实在干活
        }
        return;
      }
      case 'tool/result': {
        const set = asks.get(id);
        const callId = (d.message && d.message.callId) || d.callId;
        if (set && callId && set.delete(callId)) {
          if (set.size === 0) backToWork(id, now);
        } else if (set && set.size > 0 && !callId) {
          set.clear();
          backToWork(id, now);
        } else {
          touch(id, now);
        }
        return;
      }

      case 'turn/start':
        setSession(id, 'working', now);
        return;

      case 'turn/end': {
        // 一轮结束，之前挂着的"等你回答"自然作废
        approvals.delete(id);
        asks.delete(id);
        const kind = turnEndKind(d);
        if (kind === 'error') setSession(id, 'error', now);
        // 只有真正跑完才"欢呼完成"；max-tokens 是被截断，按"等你来问"处理
        // （以前文档写的是 waiting、代码归 done，两边对不上）。
        else if (kind === 'completed') setSession(id, 'done', now);
        else setSession(id, 'waiting', now);
        return;
      }
    }
    // 其他事件只用来刷新会话活跃时间，顺便把已经过期的状态收干净
    touch(id, now);
  }

  /**
   * 会话有动静了：已知就刷新活跃时间；未知就按"在干活"算。
   *
   * 为什么未知不能当成 idle：插件是在某一轮进行到一半时被装载/重载的，
   * 它没见过那一轮的 turn/start，会话在它眼里就是"未知"，聚合会一直是 idle ——
   * 表现就是「DSH 明明在干活，背屏上她却闲着」。一轮之内的事件（tool/call、
   * assistant/message、step/*…）都说明有活在跑；这一轮真结束时有 turn/end 纠正。
   */
  function touch(id, now) {
    const cur = sessions.get(id);
    if (cur) { cur.at = now; return; }
    setSession(id, 'working', now);
  }

  /** 等你答复的那件事解决了：整体状态回到 working（那一轮还没结束）。 */
  function backToWork(id, now) {
    const pend = (approvals.get(id)?.size || 0) + (asks.get(id)?.size || 0);
    if (pend === 0) setSession(id, 'working', now);
  }

  /** ask_user_question 这类"问人"的工具名。 */
  function isAskTool(name) {
    return typeof name === 'string' && /ask.?user|user.?question|ask.?question/i.test(name);
  }

  /**
   * turn/end 的 reason 是 TurnEndReason 联合类型（{kind:'completed'} 等），
   * 位置在 event.data.reason（实测）；摊平在顶层的形状也认。
   */
  function turnEndKind(d) {
    const reason = d.reason || null;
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
      // done / error 是"有时效"的状态：到点要靠自己推一次才能落到下一档，
      // 否则页面会一直停在完成/出错那一帧，等下一个事件才动。
      // done 有两档：先庆祝 doneHoldMs（闪烁+欢呼），再"等人来问" celebrateHoldMs，
      // 然后彻底回 idle（待机站立）。两档各推一次。
      if (state === 'done') {
        schedulePushAfter(cfg.doneHoldMs);
        schedulePushAfter(cfg.doneHoldMs + cfg.celebrateHoldMs);
      } else if (state === 'error') {
        schedulePushAfter(cfg.errorHoldMs);
      }
    }
  }

  /** 到点再推一次（用来让 done / error 自己过期）。定时器要能被卸载清掉。 */
  const lateTimers = new Set();
  function schedulePushAfter(ms) {
    const t = setTimeout(() => {
      lateTimers.delete(t);
      push(false).catch(() => {});
    }, Math.max(50, ms) + 50);
    t.unref?.();
    lateTimers.add(t);
  }

  /** 当前应该显示给宠物的状态。 */
  function aggregate(now) {
    let asking = false, working = false, error = false, done = false, waiting = false;
    for (const [id, s] of sessions) {
      if (now - s.at > cfg.sessionTtlMs) { sessions.delete(id); continue; }
      if (s.state === 'asking') asking = true;
      else if (s.state === 'working') working = true;
      else if (s.state === 'error') { if (now - s.since < cfg.errorHoldMs) error = true; }
      else if (s.state === 'done') {
        // 完成后的两段："庆祝" doneHoldMs（闪烁 + 欢呼），然后"等你来问"
        // celebrateHoldMs（跳动）。加起来约 45 秒，之后彻底安静回到待机，
        // 不然那套闪烁+跳动会一直挂着，看起来像她永远在等你。
        const age = now - s.since;
        if (age < cfg.doneHoldMs) done = true;
        else if (age < cfg.doneHoldMs + cfg.celebrateHoldMs) waiting = true;
        // 超过就不再计数 —— 会话留着，但不再影响宠物画面
      }
      else if (s.state === 'waiting' || s.state === 'idle') {
        // 同理：别的收尾（中断/异常结束）走的是 waiting 直接那一档，
        // 也只让它打扰 celebrateHoldMs 这么久，之后回待机。
        if (now - s.since < cfg.celebrateHoldMs) waiting = true;
      }
    }
    // 有人在等你 > 有人在干活 > 出错了 > 刚完成 > 待命
    if (asking) return 'asking';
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
    // 正在推的那一瞬间又来了新状态：不能静默丢掉，记一笔，等这次推完再补一次。
    if (pushInFlight) { pushAgain = true; return; }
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
        // 推失败就忘掉"上次推过什么"：桥接（重新）起来之后它自己是 idle，
        // 如果我们还记着旧状态、又因为"状态没变"去重，就会一直不推 ——
        // 表现为桥接重启后最多 60 秒的静默失联。
        lastPushed = null;
        // 桥接不在就只是没推，别刷屏
        const now = Date.now();
        if (now - lastErrorLog > 30000) {
          lastErrorLog = now;
          console.warn('[rearpet] bridge unreachable at ' + cfg.bridge + ' (state=' + state + ')');
        }
      }
    } finally {
      pushInFlight = false;
      if (pushAgain) {
        pushAgain = false;
        // 下一拍补推，别在同一个微任务里递归
        setTimeout(() => { push().catch(() => {}); }, 0).unref?.();
      }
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
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardStop);
        resolve(ok);
      };
      // 硬超时：req 的 timeout / error / res 的 end 任何一条没来，都不能让这个 Promise
      // 永远挂着 —— 它一挂住，pushInFlight 就永远是 true，插件对桥接的输出会彻底死掉
      // 而且没有任何日志（只能靠 15s resync，可 resync 也会被同一个 flag 挡住）。
      const hardStop = setTimeout(() => { try { req.destroy(); } catch {} done(false); }, 5000);
      hardStop.unref?.();
      const req = http.get(url, { timeout: 3000 }, (res) => {
        // 响应流自身出错 / 被对端半关掉，也必须 settle
        res.on('error', () => done(false));
        res.on('aborted', () => done(false));
        res.on('end', () => done(res.statusCode >= 200 && res.statusCode < 300));
        res.resume();
      });
      req.on('timeout', () => { req.destroy(); done(false); });
      req.on('error', () => done(false));
      req.on('close', () => { /* 正常关闭时 res 的 end 已经 settle 了 */ });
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
      for (const t of lateTimers) clearTimeout(t);
      lateTimers.clear();
    };
  });

  // 装载时立刻推一次：桥接上可能还挂着上次的旧状态（比如 done），
  // 只靠 60 秒一次的重推会让它一直亮着，看着像卡住。
  push(true).catch(() => {});

  console.log('[rearpet] bridge plugin active -> ' + cfg.bridge
    + (cfg.dryRun ? ' (dryRun)' : ''));
}
