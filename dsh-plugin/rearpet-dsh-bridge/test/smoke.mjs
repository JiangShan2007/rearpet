/**
 * 冒烟测试：不起 DSH，直接喂假事件，验证状态机推给桥接的那串 state。
 *   node test/smoke.mjs
 *
 * 为什么要这么测：这些状态只有在真会话里跑一轮才看得到，而"done 过期没回落"
 * 这类时序问题在真会话里要等半天才发现。这里用假 ctx + 本地 echo 服务秒验。
 */

import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { apply } from '../index.js';

const PORT = 18080 + Math.floor(Math.random() * 500);
const pushed = [];

const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/set') pushed.push(u.searchParams.get('state'));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{"ok":true}');
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const handlers = [];
const disposers = [];
const offs = [];                    // ctx.on 返回的取消函数（真 Cordis 里由 ctx 自动摘）
const ctx = {
  on(ev, fn) {
    if (ev !== 'session/event') return () => {};
    handlers.push(fn);
    const off = () => { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1); };
    offs.push(off);
    return off;
  },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
};

/** 模拟插件卸载：监听和 effect 全部摘掉。 */
function disposeAll() {
  for (const off of offs.splice(0)) off();
  for (const d of disposers.splice(0)) d();
}

apply(ctx, {
  bridge: `http://127.0.0.1:${PORT}`,
  debounceMs: 20,
  resyncMs: 600000,       // 测试期间不要自动重推
  doneHoldMs: 400,
  errorHoldMs: 400,
  sessionTtlMs: 600000,
});

// 真实形状：{ type, seq, time, data: {...} }（DSH 0.2.x 实测）
const emit = (type, payload = {}, sid = 's1') => {
  for (const h of handlers) h({ id: sid }, { type, seq: 1, time: Date.now(), data: payload });
};
// 兼容形状：载荷直接摊在顶层
const emitFlat = (type, payload = {}, sid = 's1') => { for (const h of handlers) h({ id: sid }, { type, ...payload }); };

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures.push(name + (detail ? ' — ' + detail : ''));
}
const last = () => pushed[pushed.length - 1];

// 1) 干活
emit('turn/start');
await sleep(120);
check('turn/start -> working', last() === 'working', `pushed=${pushed.join(',')}`);

// 2) 完成，然后自己回落到 waiting
emit('turn/end', { reason: { kind: 'completed' } });
await sleep(120);
check('turn/end completed -> done', last() === 'done', `pushed=${pushed.join(',')}`);

await sleep(600);
check('done 过期后自己回落 waiting（不需要新事件）', last() === 'waiting', `pushed=${pushed.join(',')}`);

// 3) 出错
emit('turn/start', {}, 's2');
await sleep(120);
emit('turn/end', { reason: { kind: 'error', error: { message: 'boom' } } }, 's2');
await sleep(150);
check('turn/end error -> error', last() === 'error', `pushed=${pushed.join(',')}`);

await sleep(600);
check('error 过期后回落到 waiting', last() === 'waiting', `pushed=${pushed.join(',')}`);

// 4) 多会话：一个在干活就是 working
emit('turn/start', {}, 's1');
emit('turn/end', { reason: { kind: 'completed' } }, 's2');
await sleep(150);
check('多会话里有一个在干活 -> working', last() === 'working', `pushed=${pushed.join(',')}`);

// 5) 老形状（没有 reason）当完成处理 —— 单独起一套，别被前面那些会话的状态干扰
disposeAll();
apply(ctx, {
  bridge: `http://127.0.0.1:${PORT}`,
  debounceMs: 20,
  resyncMs: 600000,
  doneHoldMs: 400,
  errorHoldMs: 400,
  sessionTtlMs: 600000,
});
pushed.length = 0;
emit('turn/start', {}, 's3');
await sleep(120);
pushed.length = 0;
emit('turn/end', {}, 's3');
await sleep(150);
check('turn/end 没有 reason 也当完成', last() === 'done', `pushed=${pushed.join(',')}`);

// 6) 等你授权 / 等你回答 —— 这一轮没结束，但不能继续假装在干活
disposeAll();
apply(ctx, {
  bridge: `http://127.0.0.1:${PORT}`,
  debounceMs: 20,
  resyncMs: 600000,
  doneHoldMs: 400,
  errorHoldMs: 400,
  sessionTtlMs: 600000,
});
pushed.length = 0;
emit('turn/start', {}, 's4');
await sleep(120);
check('turn/start -> working', last() === 'working', `pushed=${pushed.join(',')}`);

emit('approval/asked', { id: 'ap1', toolName: 'pwsh' }, 's4');
await sleep(120);
check('approval/asked -> asking（别装还在干活）', last() === 'asking', `pushed=${pushed.join(',')}`);

emit('approval/decided', { id: 'ap1', outcome: 'allow' }, 's4');
await sleep(120);
check('approval/decided -> 回到 working', last() === 'working', `pushed=${pushed.join(',')}`);

emit('tool/call', { callId: 'c1', name: 'ask_user_question' }, 's4');
await sleep(120);
check('ask_user_question 在等回答 -> asking', last() === 'asking', `pushed=${pushed.join(',')}`);

emit('tool/result', { message: { callId: 'c1' } }, 's4');
await sleep(120);
check('回答完 -> 回到 working', last() === 'working', `pushed=${pushed.join(',')}`);

// 两个授权同时挂着，答复一个还不能回到 working
emit('approval/asked', { id: 'a1' }, 's4');
emit('approval/asked', { id: 'a2' }, 's4');
await sleep(120);
emit('approval/decided', { id: 'a1' }, 's4');
await sleep(150);
check('还有另一个授权没答完，仍是 asking', last() === 'asking', `pushed=${pushed.join(',')}`);
emit('approval/decided', { id: 'a2' }, 's4');
await sleep(150);
check('都答完了才回 working', last() === 'working', `pushed=${pushed.join(',')}`);

// 有人在等 > 有人在干活
emit('turn/start', {}, 's5');
emit('approval/asked', { id: 'x1' }, 's4');
await sleep(150);
check('多会话：有人等着时 asking 压过 working', last() === 'asking', `pushed=${pushed.join(',')}`);
emit('turn/end', { reason: { kind: 'completed' } }, 's4');
await sleep(150);
check('那一轮结束了，asking 作废', last() === 'working', `pushed=${pushed.join(',')}`);

// 7) 不认识的类型不该炸
let threw = false;
try { emit('some/unknown-event', { x: 1 }, 's1'); } catch { threw = true; }
check('未知事件类型不抛异常', !threw);

// 7b) 中途装载：没见过 turn/start 的会话，收到轮内事件也必须算"在干活"
{
  disposeAll();
  apply(ctx, {
    bridge: `http://127.0.0.1:${PORT}`,
    debounceMs: 20, resyncMs: 600000, doneHoldMs: 400, errorHoldMs: 400, sessionTtlMs: 600000,
  });
  pushed.length = 0;
  emit('tool/call', { callId: 'z1', name: 'pwsh' }, 'fresh');
  await sleep(200);
  check('中途装载：未知会话的 tool/call 也算 working', last() === 'working', `pushed=${pushed.join(',')}`);
  emit('turn/end', { reason: { kind: 'completed' } }, 'fresh');
  await sleep(200);
  check('那一轮结束时能正常收尾成 done', last() === 'done', `pushed=${pushed.join(',')}`);
  disposeAll();
}

// 7c) 桥接重启后不能静默失联
//     真实时序：桥接活着并收到过 working -> 桥接被重启（插件不知道）-> 期间状态变过、
//     推送失败 -> 桥接新的实例是 idle。此时如果插件还记着"我推过 working 了"，
//     下一次变成 working 就会被去重掉，桥接就一直停在 idle（最长 60 秒）。
{
  disposeAll();
  const port2 = PORT + 137;
  const got2 = [];
  const server2 = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/set') got2.push(u.searchParams.get('state'));
    res.writeHead(200); res.end('ok');
  });
  await new Promise((r) => server2.listen(port2, '127.0.0.1', r));

  apply(ctx, {
    bridge: `http://127.0.0.1:${port2}`,
    debounceMs: 20, resyncMs: 600000, doneHoldMs: 400, errorHoldMs: 400, sessionTtlMs: 600000,
  });
  emit('turn/start', {}, 's8');
  await sleep(300);
  check('桥接活着时收到 working', got2.includes('working'), `got=${got2.join(',')}`);

  // 桥接被重启（老实例关掉；插件对此一无所知）
  await new Promise((r) => server2.close(r));
  emit('turn/end', { reason: { kind: 'completed' } }, 's8');   // -> done，推失败
  await sleep(300);

  // 新实例起来，默认 idle
  const got3 = [];
  const server3 = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/set') got3.push(u.searchParams.get('state'));
    res.writeHead(200); res.end('ok');
  });
  await new Promise((r) => server3.listen(port2, '127.0.0.1', r));

  emit('turn/start', {}, 's8');          // 回到 working —— 状态值等于重启前推过的那个
  await sleep(400);
  check('桥接重启后同样的状态也会重推（不静默失联）', got3.includes('working'), `got=${got3.join(',')}`);
  server3.close();
  disposeAll();
}

// 8) 卸载后不再推
disposeAll();
pushed.length = 0;
emit('turn/start', {}, 's9');
await sleep(200);
check('卸载后不再推送', pushed.length === 0, `pushed=${pushed.join(',')}`);

// 9) 完成后的两档时效：done（闪烁+欢呼）-> waiting（跳动）-> 彻底 idle（回待机）
//    线上真值是 6s + 39s ≈ 45 秒，这里按比例缩成 300ms + 300ms。
{
  disposeAll();
  apply(ctx, {
    bridge: `http://127.0.0.1:${PORT}`,
    debounceMs: 20,
    resyncMs: 600000,
    doneHoldMs: 300,
    celebrateHoldMs: 300,
    errorHoldMs: 300,
    sessionTtlMs: 600000,
  });
  pushed.length = 0;
  emit('turn/start', {}, 's10');
  await sleep(150);
  emit('turn/end', { reason: { kind: 'completed' } }, 's10');
  await sleep(150);
  check('完成后先 done（闪烁+欢呼）', last() === 'done', `pushed=${pushed.join(',')}`);
  await sleep(350);
  check('done 过期后进 waiting（跳动那档）', last() === 'waiting', `pushed=${pushed.join(',')}`);
  await sleep(500);
  check('两档都过期后回 idle（不再一直跳）', last() === 'idle', `pushed=${pushed.join(',')}`);
  disposeAll();
}

server.close();
console.log(failures.length ? `\n结果: FAIL (${failures.length} 项)` : '\n结果: PASS');
process.exit(failures.length ? 1 : 0);
