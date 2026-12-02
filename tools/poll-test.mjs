#!/usr/bin/env node
/**
 * 轮询自愈回归测试。
 *
 * 为什么要有这个文件：真机上出现过「背屏冻在最后一帧、服务端怎么改都不动」，
 * 根因是 Chrome 的 intensive throttling 把页面所有 setTimeout 压到每分钟一次。
 * 一旦某个 fetch 挂住，连"取消它"的计时器都跑不起来，polling 标志永远是 true，
 * __forcePoll() 每次都直接 return —— 形同死机。
 *
 * 这个脚本在无头 Chrome 里**真的复现**这个状态，然后像 native 那样每秒踢一脚
 * __forcePoll()，断言页面能被救活。
 *
 *   node tools/poll-test.mjs                      # 默认测 http://127.0.0.1:8080/pet/index.html
 *   node tools/poll-test.mjs --url <page-url>     # 换地址（比如 file:// 内置副本）
 *   node tools/poll-test.mjs --keep               # 不删临时 profile，方便人工看
 *
 * 需要桥接服务已经起在 8080。退出码 0 = 通过，1 = 失败。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
function arg(name, dflt) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
}
const PAGE_URL = arg('url', 'http://127.0.0.1:8080/pet/index.html');
const KEEP = args.includes('--keep');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!CHROME) {
  console.error('找不到 Chrome / Edge。');
  process.exit(1);
}

// 临时 profile 放 E 盘，别往 C 盘系统盘堆
const TMP_ROOT = 'E:\\rearpet\\.tmp';
mkdirSync(TMP_ROOT, { recursive: true });
const profile = path.join(TMP_ROOT, 'cdp-' + Date.now());
mkdirSync(profile, { recursive: true });

const PORT = 9333 + Math.floor(Math.random() * 300);

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures.push(name + (detail ? ' — ' + detail : ''));
}

/* ---------------------------------------------------------------- CDP 客户端 */

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const handlers = new Map();
    const api = {
      send(method, params = {}) {
        const i = ++id;
        return new Promise((res, rej) => {
          pending.set(i, { res, rej });
          ws.send(JSON.stringify({ id: i, method, params }));
        });
      },
      on(method, fn) {
        if (!handlers.has(method)) handlers.set(method, []);
        handlers.get(method).push(fn);
      },
      close() {
        try { ws.close(); } catch {}
      },
    };
    ws.addEventListener('open', () => resolve(api));
    ws.addEventListener('error', (e) => reject(new Error('ws error: ' + (e.message || e))));
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method) {
        for (const fn of handlers.get(msg.method) || []) fn(msg.params);
      }
    });
  });
}

async function waitForHttp(url, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(150);
  }
  throw new Error('超时等不到 ' + url);
}

/* -------------------------------------------------------------------- 跑测试 */

let child = null;
let cdp = null;

async function main() {
  // 桥接没起就别装了 —— 测试靠 /status 挂起来制造死锁
  try {
    const st = await (await fetch('http://127.0.0.1:8080/status')).json();
    console.log(`桥接在线: state=${st.state}`);
  } catch (e) {
    throw new Error('8080 上的桥接没起，先跑 node server/server.js');
  }

  child = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: 'ignore' });

  await waitForHttp(`http://127.0.0.1:${PORT}/json/version`, 15000);

  const target = await (await fetch(
    `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' }
  )).json();

  cdp = await connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  // /status 的挂起控制：held 里的请求故意不回应，模拟"fetch 挂住"
  const held = [];
  let failed = 0;                    // mode=fail 时真正打过几次 503
  let mode = 'pass';                 // pass | hold | fail
  cdp.on('Fetch.requestPaused', (p) => {
    if (mode === 'hold') { held.push(p.requestId); return; }
    if (mode === 'fail') {
      failed++;
      cdp.send('Fetch.fulfillRequest', {
        requestId: p.requestId, responseCode: 503,
        responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }],
        body: Buffer.from('down').toString('base64'),
      }).catch(() => {});
      return;
    }
    cdp.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
  });

  async function js(expr) {
    const r = await cdp.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: false, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error('页面 JS 抛异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }

  async function goto(url) {
    held.length = 0;
    mode = 'pass';
    await cdp.send('Page.navigate', { url });
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      try {
        if (await js('typeof window.__forcePoll === "function"')) return;
      } catch {}
      await sleep(200);
    }
    throw new Error('页面没有暴露 window.__forcePoll，加载失败？');
  }

  // 等页面自己回到 polling=false（请求在飞的时候探针读到的是 true，得等）
  async function waitIdle(timeoutMs = 8000) {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < timeoutMs) {
      try {
        last = await js('window.__petPoll && window.__petPoll()');
        if (last && last.polling === false) return { ok: true, last };
      } catch (e) { last = 'err:' + e.message; }
      await sleep(120);
    }
    return { ok: false, last: JSON.stringify(last) };
  }

  /* 把页面里所有计时器连根拔掉 —— 这是 intensive throttling 的等效状态。
     只覆盖 window.setTimeout 是不够的：已经排上的 setTimeout / setInterval 还会照样跑，
     页面那只 5 秒心跳就会在最关键的时候把页面 reload 掉。浏览器计时器 id 是自增整数，
     所以 1..20000 挨个 clear 一遍就能全清干净。 */
  async function killTimers() {
    await js(`
      (function(){
        for (var i = 1; i <= 20000; i++) { try { clearTimeout(i); clearInterval(i); } catch(e){} }
        window.setTimeout = function(){ return 0; };
        window.setInterval = function(){ return 0; };
        return 'timers-dead';
      })()
    `);
  }

  function lastOkAgo(s) {
    const m = /lastOkAgo=(\d+)s/.exec(String(s));
    return m ? Number(m[1]) : NaN;
  }

  /* ================================================= 场景 1：真挂死（断路器） */
  console.log(`\n页面: ${PAGE_URL}`);
  console.log('\n—— 场景 1：请求像石头一样沉底（连 XHR 原生超时都不响）+ 计时器全冻住 ——\n');

  await goto(PAGE_URL);
  await sleep(1200);
  const warm = await waitIdle();
  check('预热：页面正常轮询中', warm.ok, JSON.stringify(warm.last));

  // 掐掉所有新计时器 —— 这就是 intensive throttling 的效果，不是近似
  await killTimers();

  // 换掉 XHR：send 记个账，回调一个都不给 —— 比"网络挂住"更狠，没有任何超时会响
  await js(`
    window.__sent = 0;
    window.XMLHttpRequest = function(){
      this.open = function(){};
      this.send = function(){ window.__sent++; };
      this.abort = function(){};
    };
    'xhr-stubbed'
  `);

  const first = String(await js('window.__forcePoll()'));
  await sleep(600);
  const dead = await js('window.__petPoll()');
  check('挂死成立：polling 卡在 true', dead.polling === true && (await js('window.__sent')) === 1,
    `inflight=${dead.inflightMs}ms sent=${await js('window.__sent')}, ${first}`);

  const samples = [];
  let sawBreaker = false;
  for (let i = 0; i < 18; i++) {
    await sleep(1000);                       // 和 MainActivity 的 1s Handler 一致
    const s = String(await js('window.__forcePoll()'));
    samples.push(s);
    if (/breaks=[1-9]/.test(s)) sawBreaker = true;
  }
  const sent = await js('window.__sent');
  const probed = await js('window.__petPoll()');
  console.log(`\n18 秒内新发出的 /status: ${sent} 次`);
  console.log(`最后一次回执: ${samples[samples.length - 1]}`);
  console.log(`探针: ${JSON.stringify(probed)}\n`);

  check('原生踢脚能打破 polling 死锁', sent >= 2,
    `18 秒里只发了 ${sent} 次 —— polling 标志自始至终没被解开`);
  check('页面自报劫后重生计数（breaks>0）', sawBreaker, '没有这个计数就没法从 logcat 判断死锁发生过');

  /* ====================================== 场景 2：请求挂住，但 XHR 超时有效 */
  console.log('\n—— 场景 2：请求挂住、但网络栈的超时还活着（应当自己解开）——\n');

  await goto(PAGE_URL);
  await sleep(1200);
  await waitIdle();
  await killTimers();
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/status*', requestStage: 'Request' }] });
  mode = 'hold';
  await sleep(200);
  await js('window.__forcePoll()');

  let maxInflight = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 13000) {
    await sleep(500);
    await js('window.__forcePoll()');
    const p = await js('window.__petPoll()');
    if (p.inflightMs > maxInflight) maxInflight = p.inflightMs;
  }
  const heldNow = held.length;
  console.log(`\n13 秒内发出 ${heldNow} 次（每次都被扣住，一次都没回复），最长在飞 ${maxInflight}ms\n`);
  check('XHR 原生超时把挂住的请求放掉（在飞时长不超过 7s）', maxInflight < 7000,
    `最长在飞 ${maxInflight}ms —— 超时没生效`);
  check('挂住期间页面仍在换新的请求', heldNow >= 2, `只发了 ${heldNow} 次`);

  mode = 'pass';
  await cdp.send('Fetch.disable');
  await sleep(2500);
  const after = String(await js('window.__forcePoll()'));
  const ago = lastOkAgo(after);
  check('解除挂起后恢复成功往返', Number.isFinite(ago) && ago <= 6, `lastOkAgo=${ago}s, ${after}`);

  /* ============================================ 场景 3：桥接失联又回来 */
  console.log('\n—— 场景 3：桥接失联（全部 503）再恢复 ——\n');

  await goto(PAGE_URL);
  await sleep(1200);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/status*', requestStage: 'Request' }] });
  mode = 'fail';
  for (let i = 0; i < 8; i++) {
    await sleep(700);
    await js('window.__forcePoll()');
  }
  const down = String(await js('window.__forcePoll()'));
  check('失联时页面仍在重试（没有僵死）', failed >= 2, `${failed} 次 503, ${down}`);

  mode = 'pass';
  // 失联后 pollGap 会退到 4000ms，恢复至少要等下一轮，别只等 2.5 秒
  await sleep(6500);
  const back = String(await js('window.__forcePoll()'));
  const ago2 = lastOkAgo(back);
  check('恢复后重新拿到状态', Number.isFinite(ago2) && ago2 <= 6, `lastOkAgo=${ago2}s, ${back}`);

  /* ================================ 场景 4：电脑关机，页面不许被自己 reload */
  console.log('\n—— 场景 4：桥接断 22 秒（电脑关机），页面不许自我 reload ——\n');

  await goto(PAGE_URL);
  await sleep(1200);
  const warm4 = await waitIdle();
  check('预热：页面正常轮询中', warm4.ok, JSON.stringify(warm4.last));

  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/status*', requestStage: 'Request' }] });
  mode = 'fail';
  failed = 0;                 // 每个场景自己数，否则会继承上一个场景的计数导致断言恒真
  await js('window.__mark = "alive"');

  const t4 = Date.now();
  while (Date.now() - t4 < 22000) {
    await sleep(1000);
    await js('window.__forcePoll()');       // 页面自己的计时器还在跑，这里只是顺手踢
  }
  const mark = await js('window.__mark || "gone"');
  const p4 = await js('window.__petPoll()');
  check('断线 22 秒，页面没被 reload 掉', mark === 'alive', `mark=${mark}`);
  check('断线不被误判成"卡死"', p4.inflightMs < 3000,
    `inflight=${p4.inflightMs}ms down=${p4.down}`);
  check('断线期间仍然在重试', failed >= 3, `${failed} 次失败`);
}

main()
  .catch((e) => {
    console.error('\n测试脚本本身出错: ' + (e && e.stack || e));
    failures.push('script-error');
  })
  .finally(async () => {
    try { if (cdp) cdp.close(); } catch {}
    try { if (child) child.kill(); } catch {}
    await sleep(400);
    if (!KEEP) { try { rmSync(profile, { recursive: true, force: true }); } catch {} }
    console.log(failures.length ? `\n结果: FAIL (${failures.length} 项)` : '\n结果: PASS');
    process.exit(failures.length ? 1 : 0);
  });
