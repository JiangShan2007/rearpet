#!/usr/bin/env node
/**
 * 把宠物页面的每种状态在真实浏览器里截一张图。
 *
 * 为什么需要：真机背屏要插线才能看，而「这个状态到底长什么样」几乎每次改页面
 * 都要确认一遍。用无头 Chrome 按背屏的物理分辨率（976×596）渲染，驱动桥接切状态，
 * 截图存盘 —— 改完页面跑一遍就能看出有没有画歪。
 *
 *   node tools/state-shots.mjs                       # 存到 E:\rearpet\.tmp\shots
 *   node tools/state-shots.mjs --out <目录>          # 换目录
 *   node tools/state-shots.mjs --url <页面地址>      # 换页面（默认桥接上的那份）
 *   node tools/state-shots.mjs --states working,error
 *
 * 需要桥接在 8080（它负责把状态发给页面）。退出码 0 = 全截到了。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
function arg(name, dflt) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
}
const PAGE_URL = arg('url', 'http://127.0.0.1:8080/pet/index.html');
const OUT = arg('out', 'E:\\rearpet\\.tmp\\shots');
const STATES = (arg('states', 'idle,working,waiting,asking,done,error')).split(',').map((s) => s.trim()).filter(Boolean);
const BRIDGE = 'http://127.0.0.1:8080';

const W = 976;   // 背屏物理分辨率
const H = 596;

const CHROME = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => existsSync(p));
if (!CHROME) { console.error('找不到 Chrome / Edge。'); process.exit(1); }

const TMP_ROOT = 'E:\\rearpet\\.tmp';
mkdirSync(TMP_ROOT, { recursive: true });
mkdirSync(OUT, { recursive: true });
const profile = path.join(TMP_ROOT, 'cdp-shots-' + Date.now());
mkdirSync(profile, { recursive: true });
const PORT = 9700 + Math.floor(Math.random() * 200);

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const api = {
      send(method, params = {}) {
        const i = ++id;
        return new Promise((res, rej) => {
          pending.set(i, { res, rej });
          ws.send(JSON.stringify({ id: i, method, params }));
        });
      },
      close() { try { ws.close(); } catch {} },
    };
    ws.addEventListener('open', () => resolve(api));
    ws.addEventListener('error', (e) => reject(new Error('ws: ' + (e.message || e))));
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) rej(new Error(m.error.message)); else res(m.result);
      }
    });
  });
}

async function waitHttp(url, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await sleep(150);
  }
  throw new Error('等不到 ' + url);
}

let child = null;
let cdp = null;
const failures = [];

try {
  await (await fetch(BRIDGE + '/status')).json();     // 桥接必须先在线
} catch {
  console.error('桥接没起（8080），先跑 node server/server.js');
  process.exit(1);
}

child = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--mute-audio', '--no-first-run',
  '--no-default-browser-check', '--disable-extensions',
  '--autoplay-policy=no-user-gesture-required',
  '--force-device-scale-factor=1',
  `--window-size=${W},${H}`,
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  'about:blank',
], { stdio: 'ignore' });

try {
  await waitHttp(`http://127.0.0.1:${PORT}/json/version`, 15000);
  const target = await (await fetch(
    `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' }
  )).json();
  cdp = await connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: W, height: H, deviceScaleFactor: 1, mobile: true,
  });

  await cdp.send('Page.navigate', { url: PAGE_URL });
  await sleep(2500);      // 让立绘/精灵图先加载完

  for (const state of STATES) {
    await fetch(`${BRIDGE}/set?state=${encodeURIComponent(state)}`);
  // 每种状态的落定时间不一样：
  //   working = 轮询(≤0.8s) + 走过去(1.27s) + work_intro 播完(3.0s) 才进敲键盘循环
  //   其他状态只做交叉淡入，2.6s 足够
  const settle = { working: 6500, idle: 3400 }[state] ?? 2600;
  console.log(`     ${state}: 等 ${settle}ms 落定`);
  await sleep(settle);

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, `state-${state}.png`);
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    console.log(`OK   ${state.padEnd(8)} -> ${file}`);
  }

  // 收尾：把状态还回 waiting（DSH 开着但没干活时的常态）
  await fetch(`${BRIDGE}/set?state=waiting`);
} catch (e) {
  console.error('截图失败: ' + (e && e.stack || e));
  failures.push('shot-error');
} finally {
  try { if (cdp) cdp.close(); } catch {}
  try { if (child) child.kill(); } catch {}
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  console.log(failures.length ? '\n结果: FAIL' : `\n结果: PASS（${STATES.length} 张，${OUT}）`);
  process.exit(failures.length ? 1 : 0);
}
