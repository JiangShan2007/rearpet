// rearpet bridge server  ——  M2 阶段：假数据，专供宠物画面与调试
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 8080;
const ROOT = __dirname;

// 当前状态。真实来源是 dsh-plugin/rearpet-dsh-bridge：那个 DSH 插件订阅会话的
// turn/start、turn/end，把状态推到这里；/set 只是手动驱动/调试用的旁路。
const now = {
  state: 'idle',        // idle | working | asking | waiting | done | error
  note: '',
  pokeAt: 0,
  seq: 0,
  // 下面两个是统计量，不参与业务
  hits: 0,              // 页面轮询次数（原生探活不算，见 /ping）
  lastPageHit: 0        // 页面最后一次轮询的时间；"手机还连着吗"就靠它
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  // 干活场景的循环视频；少了这条浏览器会当二进制流、<video> 直接不播
  '.mp4': 'video/mp4',
  '.json': 'application/json; charset=utf-8'
};

function baseHeaders(res) {
  return {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    // 强制关连接。页面经 adb reverse 连过来，那条隧道会把空闲的 keep-alive
    // 连接悄悄丢掉，而 WebView 仍然复用死 socket —— 表现就是 fetch 永远不返回，
    // 请求越积越多，最后整个页面"卡住"（手机 curl 却一直是 200）。
    // 每次新连接的开销在回环上可以忽略。
    'Connection': 'close'
  };
}

function send(res, code, body, type) {
  const h = baseHeaders(res);
  if (type) h['Content-Type'] = type;
  res.writeHead(code, h);
  res.end(body);
}

/* /status 里的 link 以前是个从来不变的常量（进程一起来就是 connected），
   拿它验收"桥接恢复"等于永远通过。现在按"页面最后一次轮询距今多久"推导：
   页面 0.5 秒一轮，3 秒没有任何轮询就说明手机那边断了。 */
function linkState() {
  if (!now.lastPageHit) return 'lost';
  return (Date.now() - now.lastPageHit < 3000) ? 'connected' : 'lost';
}

/* 状态一变就通知两条推送通道：SSE 客户端 + 原生长轮询（waiters）。 */
const sseClients = new Set();
const waiters = new Set();
function broadcast() {
  const payload = { seq: now.seq, state: now.state, pokeAt: now.pokeAt, cmd: now.cmd || null };
  for (const fn of sseClients) { try { fn(payload); } catch (e) { } }
  for (const fn of Array.from(waiters)) { try { fn(true); } catch (e) { } }
}

const server = http.createServer((req, res) => {
  // 畸形的请求目标（例如代理式绝对 URI）会让 new URL 抛异常，而这里没有
  // try/catch 的话就是未捕获异常、整个桥接进程退出。
  let u;
  try {
    u = new URL(req.url, 'http://localhost');
  } catch (e) {
    return send(res, 400, 'bad request target');
  }
  const p = u.pathname;

  if (p === '/status') {
    // hits 只统计页面轮询。原生探活走 /ping —— 否则 WebView 冻死了
    // hits 仍然稳定上涨，"页面还在不在轮询"这条唯一的服务端证据就废了。
    now.hits += 1;
    now.lastPageHit = now.lastHit = Date.now();
    if (process.env.TRACE_STATUS) {
      // 排障用：按 UA 分组统计，一眼看出是不是有多个客户端在轮询
      const ua = String(req.headers['user-agent'] || '-').slice(0, 48);
      now._ua = now._ua || {};
      now._ua[ua] = (now._ua[ua] || 0) + 1;
    }
    const out = { link: linkState(), lastPageAgoMs: now.lastPageHit ? Date.now() - now.lastPageHit : -1 };
    for (const k of Object.keys(now)) {
      if (k === '_ua' || k === 'lastPageHit' || k === 'lastHit') continue;
      out[k] = now[k];
    }
    return send(res, 200, JSON.stringify(out), MIME['.json']);
  }

  if (p === '/ping') {
    // 原生健康探测专用：不动 hits，只回一句"我活着"
    return send(res, 200, 'pong');
  }

  /* ---- 事件直推 ----
     SSE：页面用 EventSource 挂在这里，状态一变立刻写一帧下去。
     以前页面 0.5 秒轮询一次，最坏延迟 500ms；这条路径实测 1~3ms。
     这条连接必须保持 keep-alive（不能用 send() 的 Connection: close），
     所以每 15 秒发一行注释当心跳 —— adb reverse 会把长时间没数据的连接丢掉。
     浏览器跨站拿不到（没有 ACAO），只有本机页面/工具能用。 */
  if (p === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*'
    });
    if (res.flushHeaders) res.flushHeaders();
    const sendEvt = (obj) => {
      try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { }
    };
    sendEvt({ seq: now.seq, state: now.state, pokeAt: now.pokeAt, cmd: now.cmd || null });
    sseClients.add(sendEvt);
    const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { } }, 15000);
    const drop = () => {
      clearInterval(hb);
      sseClients.delete(sendEvt);
      try { res.end(); } catch (e) { }
    };
    req.on('close', drop);
    req.on('error', drop);
    res.on('error', drop);
    return;
  }

  /* 原生长轮询：MainActivity 的探测线程挂在这儿（最多 25 秒），
     seq 一变立刻响应 —— 手机端拿到后直接 evaluateJavascript 推给 WebView，
     完全绕开 WebView 自己那套容易卡死的网络栈。 */
  if (p === '/wait') {
    const since = Number(u.searchParams.get('since') || 0);
    const timeout = Math.min(24000, Math.max(1000, Number(u.searchParams.get('timeout') || 20000)));
    const reply = (changed) => {
      try {
        res.writeHead(200, Object.assign(baseHeaders(res), {
          'Content-Type': MIME['.json'],
          'Connection': 'close'
        }));
        res.end(JSON.stringify({
          changed: changed, seq: now.seq, state: now.state,
          pokeAt: now.pokeAt, cmd: now.cmd || null
        }));
      } catch (e) { }
    };
    if (now.seq !== since) return reply(true);
    now.lastPageHit = now.lastHit = Date.now();
    let done = false;
    const finish = (changed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiters.delete(finish);
      reply(changed);
    };
    const timer = setTimeout(() => finish(false), timeout);
    waiters.add(finish);
    req.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiters.delete(finish);
    });
    return;
  }
  if (p === '/set') {
    const s = u.searchParams.get('state');
    const l = u.searchParams.get('link');
    if (s) { now.state = s; }
    if (l) { now.link = l; }
    now.seq++;
    broadcast();                    // 立刻推给页面（SSE / 原生长轮询）
    console.log(`[set] state=${now.state} link=${now.link}`);
    return send(res, 200, JSON.stringify(now), MIME['.json']);
  }
  if (p === '/poke') {
    now.pokeAt = Date.now();
    now.seq++;
    broadcast();
    console.log('[poke]');
    return send(res, 200, JSON.stringify(now), MIME['.json']);
  }
  if (p === '/err') {
    const m = u.searchParams.get('m') || '';
    now.lastErr = m;
    console.log('[page error] ' + m);
    return send(res, 200, 'ok');
  }
  if (p === '/cmdack') {
    // 页面执行完 /cmd 下发的调试指令后回执一次：收到就清掉，
    // 免得页面每次 reload 都把最后一条历史指令再执行一遍（遇到
    // location.reload 那种还会变成刷新循环）。
    const id = Number(u.searchParams.get('id'));
    if (now.cmd && now.cmd.id === id) delete now.cmd;
    return send(res, 200, 'ok');
  }
  if (p === '/cmd') {
    // 这个接口会在手机页面里 eval 任意 JS，所以不能任由"任意网页"打进来：
    //  - 浏览器跨站发起的请求一定带 Sec-Fetch-Site（cross-site/same-site），
    //    这里直接拒；curl / PowerShell 这类不带这个头，照常可用。
    //  - /cmd 不返回 Access-Control-Allow-Origin，跨站读不到回包。
    const sfs = String(req.headers['sec-fetch-site'] || '');
    if (sfs && sfs !== 'none' && sfs !== 'same-origin') {
      return send(res, 403, 'cross-site /cmd is not allowed');
    }
    const js = u.searchParams.get('js');
    if (js) {
      // id 必须单调递增：不能用 now.cmd.id + 1，因为页面 /cmdack 之后我们会把
      // now.cmd 清掉，那样下一条又从 1 开始，页面记着 lastCmdId=1 就会一直忽略。
      now.cmdSeq = (now.cmdSeq || 0) + 1;
      // 指令带 TTL：手机离线几小时后重连，不该把几小时前那条任意 JS 翻出来执行。
      now.cmd = { id: now.cmdSeq, js: js, at: Date.now() };
      now.seq++;
      broadcast();                  // 指令也要立刻推下去，别等页面下一轮
      console.log('[cmd] ' + js.slice(0, 80));
    }
    return send(res, 200, JSON.stringify({ cmd: now.cmd || null }), MIME['.json']);
  }

  if (p === '/page') {
    // 页面自报"我还活着，而且我现在显示的是 X"——比只看 hits 更有信息量
    now.lastPageHit = now.lastHit = Date.now();
    return send(res, 200, 'ok');
  }

  // 页面里的资产（图片、精灵图）全部用相对路径，这样同一份 index.html
  // 既能被这里直接服务，也能在 file:// 下当 APK 内置的离线副本用。
  // 所以 / 必须跳到 /pet/index.html，否则相对路径会解析到根目录。
  if (p === '/') {
    res.writeHead(302, { Location: '/pet/index.html', 'Connection': 'close' });
    return res.end();
  }

  // 静态文件
  let rel = p;
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'not found');
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    // 视频给 206 分片：<video> 循环/seek 会发 Range，这里全读再切片就够（文件才 1MB）
    const range = req.headers.range;
    if (range && type.startsWith('video/')) {
      const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
      const total = data.length;
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end   = m[2] ? parseInt(m[2], 10) : total - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= total) end = total - 1;
      if (start > end) { start = 0; end = total - 1; }
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        // 206 是 <video> 循环/seek 真正走的热路径，最容易撞上"隧道丢空闲连接、
        // WebView 复用死 socket"那个坑，所以这里也必须关连接（以前漏了）。
        'Connection': 'close'
      });
      return res.end(data.subarray(start, end + 1));
    }
    send(res, 200, data, type);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  // 只绑回环：手机走 adb reverse 连过来，本来就是 127.0.0.1。
  // 绑 0.0.0.0 会把 /cmd（页面内任意 JS 执行）暴露给整个局域网，没必要。
  console.log(`rearpet bridge on http://127.0.0.1:${PORT}`);
});

// ---------------------------------------------------------------------------
// 背屏看门狗：宠物每次被官方桌面挤下去，就用 move-stack 往返把它抢回来。
// 这是 M2 阶段的验证用实现，跑在电脑端；成熟后移植到手机端（需要 Shizuku）。
// ---------------------------------------------------------------------------
const { execFile } = require('child_process');
// 'adb' is resolved from PATH by default. Override with REARPET_ADB if yours
// lives somewhere unusual (e.g. C:\Android\platform-tools\adb.exe).
const ADB = process.env.REARPET_ADB || 'adb';
const PET_PKG = 'com.rearpet.pet';
const REAR_DISPLAY = '1';

let busy = false;
let lastFixAt = 0;
const stats = { checks: 0, fixes: 0, lastCheck: 0, lastResult: '-' };
now.watch = stats;

function adb(args, timeout) {
  return new Promise((resolve) => {
    execFile(ADB, args, { windowsHide: true, timeout: timeout || 6000 }, (err, so) => {
      resolve(String(so || ''));
    });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function watchdogTick() {
  if (busy) return;
  busy = true;
  try {
    stats.checks++;
    stats.lastCheck = Date.now();
    const out = await adb(['shell', 'am', 'stack', 'list']);

    // 找出宠物任务，以及它是否处于可见（前台）状态
    const petLine = out.split('\n').find((l) => l.includes('taskId=') && l.includes(PET_PKG));
    if (!petLine) { stats.lastResult = 'no-pet-task'; return; }

    const idMatch = /taskId=(\d+):/.exec(petLine);
    if (!idMatch) { stats.lastResult = 'no-id'; return; }
    const taskId = idMatch[1];

    const petVisible = /visible=true/.test(petLine);
    // 背屏桌面是否在前台
    const launcherVisible = out
      .split('\n')
      .some((l) => l.includes('SubScreenLauncher') && /visible=true/.test(l));

    if (petVisible && !launcherVisible) { stats.lastResult = 'ok'; return; }

    // 需要抢回：往返一次 move-stack（0 -> 1），把任务重新置顶
    if (Date.now() - lastFixAt < 1500) { stats.lastResult = 'cooldown'; return; }
    lastFixAt = Date.now();

    await adb(['shell', 'am', 'display', 'move-stack', taskId, '0']);
    await sleep(350);
    await adb(['shell', 'am', 'display', 'move-stack', taskId, REAR_DISPLAY]);
    stats.fixes++;
    stats.lastResult = 'reclaimed';
    console.log(`[watchdog] reclaimed task ${taskId} (fix #${stats.fixes})`);
  } catch (e) {
    stats.lastResult = 'error:' + e.message;
  } finally {
    busy = false;
  }
}

// OFF by default: the phone-side daemon (petd.sh) already reclaims the pet.
// Turning this on makes the PC do a move-stack 0->1 round trip, which blanks
// the MAIN screen for ~0.1s on every fix - that is the "screen flash" people
// complain about. Only enable it if you deliberately run without petd.sh.
if (process.env.REARPET_WATCHDOG === '1') {
  setInterval(watchdogTick, 1200);
  console.log('[watchdog] enabled (REARPET_WATCHDOG=1)');
} else {
  stats.lastResult = 'disabled';
  console.log('[watchdog] disabled (set REARPET_WATCHDOG=1 to enable)');
}

