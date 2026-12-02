#!/usr/bin/env node
// Take README screenshots in light and dark mode from a throwaway board instance.
// Never points at the live database or port 8787. Usage (from the repo root):
//   AGENT_BOARD_DB=/tmp/ab-readme-screenshots/board.db PORT=8799 \
//     node scripts/seed-readme-screenshots.mjs && \
//     node scripts/capture-readme-screenshots.mjs
// Writes docs/screenshots/*-{light,dark}.png and stops the temp server and Chrome.

import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { open } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { loadPlannerGlanceConfig } from '../src/config.ts';

const LIVE = '/workspace/agent-board-data/board.db';
const root = fileURLToPath(new URL('..', import.meta.url));
const dbPath = resolve(process.env.AGENT_BOARD_DB || '');
const port = Number(process.env.PORT || '8799');
const cdpPort = Number(process.env.CDP_PORT || '9229');
const outDir = resolve(process.env.SCREENSHOT_DIR || resolve(root, 'docs/screenshots'));
const width = 1280;
const height = 1400;
const scale = 2;

if (!dbPath) {
  console.error('Set AGENT_BOARD_DB to the throwaway DB this script should serve');
  process.exit(2);
}
if (dbPath === LIVE || dbPath.startsWith('/workspace/agent-board-data/')) {
  console.error('Refusing to serve the live board database');
  process.exit(2);
}
if (port === 8787) {
  console.error('Refusing to bind the live board port 8787');
  process.exit(2);
}

mkdirSync(outDir, { recursive: true });
const chromeDir = '/tmp/ab-readme-chrome';
mkdirSync(chromeDir, { recursive: true });

const dir = dirname(dbPath);
const db = open(dbPath);
const app = createApp(db, { now: () => new Date() }, {
  ui: {
    dbPath,
    planner: loadPlannerGlanceConfig({
      AB_PLANNER_ROUTED_FILE: process.env.AB_PLANNER_ROUTED_FILE || `${dir}/planner-routed.txt`,
      AB_OPEN_TICKETS_FILE: process.env.AB_OPEN_TICKETS_FILE || `${dir}/open-tickets.json`,
      AB_PLANS_DIR: process.env.AB_PLANS_DIR || `${dir}/plans`,
    }, dbPath),
    timeZone: 'America/New_York',
  },
});

const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, (i) => {
  console.log(`readme screenshots board on :${i.port}`);
});

let chrome;
let ws;
const pending = new Map();
let nextId = 1;

const cleanup = async () => {
  try { ws?.close(); } catch { /* already closed */ }
  try { chrome?.kill('SIGTERM'); } catch { /* already stopped */ }
  try { server.close(); } catch { /* already stopped */ }
  try { db.close(); } catch { /* already closed */ }
};

process.on('exit', () => { try { chrome?.kill('SIGKILL'); } catch { /* ignore */ } });

const send = (method, params = {}, sessionId) => new Promise((resolveP, rejectP) => {
  const id = nextId++;
  pending.set(id, { resolve: resolveP, reject: rejectP });
  const msg = { id, method, params };
  if (sessionId) msg.sessionId = sessionId;
  ws.send(JSON.stringify(msg));
});

async function connectCdp() {
  let ver;
  for (let i = 0; i < 40; i++) {
    try {
      ver = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.json());
      break;
    } catch {
      await delay(150);
    }
  }
  if (!ver?.webSocketDebuggerUrl) throw new Error('Chrome DevTools never came up');
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((resolveP, rejectP) => {
    ws.addEventListener('open', resolveP);
    ws.addEventListener('error', rejectP);
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
      else res(msg.result);
    }
  });
}

async function session() {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params = {}) => send(method, params, sessionId);
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false, screenWidth: width, screenHeight: height });
  return s;
}

const evalJs = async (s, expression) => {
  const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate failed');
  return r.result?.value;
};

async function ready(s) {
  for (let i = 0; i < 50; i++) {
    const ok = await evalJs(s, `Boolean(document.querySelector('.layout') && (document.querySelector('.inflight, .live, .card, .ghpr') || document.querySelector('h1')))`);
    if (ok) break;
    await delay(200);
  }
  await evalJs(s, `document.fonts ? document.fonts.ready.then(() => true) : true`);
  await evalJs(s, `(async () => {
    if (!document.getElementById('ab-readme-pos')) {
      const st = document.createElement('style');
      st.id = 'ab-readme-pos';
      st.textContent = '.inflight{position:relative!important}';
      document.documentElement.appendChild(st);
    }
    const btn = document.querySelector('.task-key-ok');
    if (btn) btn.click();
    const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : [];
    for (const r of regs) await r.unregister();
    return true;
  })()`);
  await delay(250);
  await evalJs(s, `(async () => {
    const imgs = [...document.images];
    await Promise.all(imgs.map((img) => img.complete ? Promise.resolve() : new Promise((res) => { img.addEventListener('load', res, { once: true }); img.addEventListener('error', res, { once: true }); })));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  })()`);
  await delay(400);
}


async function ensureBand(s) {
  const visible = () => evalJs(s, `(() => {
    const scroll = document.querySelector('.tasks-scroll');
    const rows = document.querySelectorAll('.inflight table tbody tr');
    return Boolean(scroll && scroll.offsetHeight >= 200 && rows.length >= 5);
  })()`);
  for (let i = 0; i < 8; i++) {
    if (await visible()) return;
    await delay(200);
  }
  const theme = await evalJs(s, `document.documentElement.dataset.theme || 'light'`);
  await evalJs(s, `try{localStorage.setItem('action-board:inflight-height', JSON.stringify({height: 314, last: 314}));}catch(e){} true`);
  await s('Page.reload', { ignoreCache: true });
  await delay(600);
  await ready(s);
  await evalJs(s, 'document.documentElement.dataset.theme=' + JSON.stringify(theme) + '; true');
}

async function go(s, hash, theme) {
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false, screenWidth: width, screenHeight: height });
  await s('Page.addScriptToEvaluateOnNewDocument', {
    source: `try{
      localStorage.setItem('ab-theme','${theme}');
      localStorage.setItem('action-board:inflight-height', JSON.stringify({height: 314, last: 314}));
    }catch(e){}
    document.addEventListener('DOMContentLoaded', () => {
      const st = document.createElement('style');
      st.textContent = '.inflight{position:relative!important}';
      document.documentElement.appendChild(st);
    });`,
  });
  const url = `http://127.0.0.1:${port}/${hash}`;
  await s('Page.navigate', { url });
  await s('Page.waitForLifecycleEvent', { event: 'networkIdle' }).catch(() => {});
  await delay(400);
  await ready(s);
  await evalJs(s, `document.documentElement.dataset.theme='${theme}'; try{localStorage.setItem('ab-theme','${theme}');}catch(e){} true`);
  await ensureBand(s);
}

async function shot(s, name, clip) {
  const opts = { format: 'png', fromSurface: true, captureBeyondViewport: false };
  if (clip) opts.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: clip.scale ?? scale };
  const { data } = await s('Page.captureScreenshot', opts);
  const file = resolve(outDir, name);
  writeFileSync(file, Buffer.from(data, 'base64'));
  console.log('wrote', file);
  return file;
}

async function cardClip(s, id) {
  const box = await evalJs(s, `(() => {
    const el = document.querySelector('article[data-decision-id="${id}"]') || document.querySelector('[data-decision-id="${id}"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const pad = 12;
    const x = Math.max(0, r.x - pad);
    const y = Math.max(0, r.y - pad);
    const right = Math.min(window.innerWidth, r.right + pad);
    const bottom = Math.min(window.innerHeight, r.bottom + pad);
    return { x, y, width: right - x, height: bottom - y };
  })()`);
  if (!box || box.width < 40 || box.height < 40) throw new Error(`card ${id} not found or off screen`);
  return box;
}

async function typeAnswer(s, id, text) {
  await evalJs(s, `(() => {
    const root = document.querySelector('[data-decision-id="${id}"]') || document.getElementById('${id}');
    const el = root && root.querySelector('textarea.custom-input, .custom-input');
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

try {
  // Health check the fixture server before opening Chrome.
  let ok = false;
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/__ab/board`);
      if (r.ok) { ok = true; break; }
    } catch { /* not up yet */ }
    await delay(100);
  }
  if (!ok) throw new Error('fixture board never answered /__ab/board');

  chrome = spawn('google-chrome', [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    `--force-device-scale-factor=${scale}`,
    `--window-size=${width},${height}`,
    `--remote-debugging-port=${cdpPort}`,
    `--remote-debugging-address=127.0.0.1`,
    `--user-data-dir=${chromeDir}`,
    '--lang=en-US',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chromeLog = createWriteStream('/tmp/ab-readme-chrome.log');
  chrome.stdout.pipe(chromeLog);
  chrome.stderr.pipe(chromeLog);

  await connectCdp();
  const s = await session();

  for (const theme of ['light', 'dark']) {
    await go(s, '#home', theme);
    await shot(s, `home-${theme}.png`);

    // Send-button close-up: hide the In flight band, collapse the thread, type an answer,
    // then crop the outer card (the nested article is only the inner body).
    await s('Emulation.setDeviceMetricsOverride', { width, height: 1800, deviceScaleFactor: scale, mobile: false, screenWidth: width, screenHeight: 1800 });
    await evalJs(s, `(() => {
      const band = document.querySelector('.inflight');
      if (band) band.style.display = 'none';
      window.scrollTo(0, 0);
      const hide = [...document.querySelectorAll('button, a, summary')].find((b) => /hide the thread/i.test(b.textContent || ''));
      if (hide) hide.click();
      return true;
    })()`);
    await typeAnswer(s, 'planner-checkout-images', 'Hold this until the next release.');
    await delay(300);
    const box = await evalJs(s, `(() => {
      const nested = document.querySelector('article[data-decision-id="planner-checkout-images"]');
      const el = nested && (nested.closest('article.card-shell:not(.is-nested)') || nested.closest('.card-shell') || nested);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { className: el.className, x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
    console.log('send box', theme, box);
    if (!box) throw new Error('send card not found');
    await shot(s, `send-${theme}-full.png`);
    writeFileSync(resolve(outDir, `send-${theme}-box.json`), JSON.stringify(box));

    await go(s, '#prs', theme);
    // Default toggle may be "mine" or whatever was last stored in this profile.
    await evalJs(s, `document.querySelector('[data-prs-side="mine"]')?.click(); true`);
    await delay(200);
    await ready(s);
    await shot(s, `prs-mine-${theme}.png`);

    await evalJs(s, `document.querySelector('[data-prs-side="others"]')?.click(); true`);
    await delay(200);
    await ready(s);
    await shot(s, `prs-others-${theme}.png`);

    await go(s, '#planner', theme);
    await shot(s, `planner-${theme}.png`);
  }

  const fin = spawn(process.execPath.replace(/node$/, 'python3') === process.execPath ? 'python3' : 'python3', [resolve(root, 'scripts/finish-readme-screenshots.py')], { stdio: 'inherit' });
  await new Promise((res, rej) => { fin.on('exit', (c) => c === 0 ? res() : rej(new Error('finish-readme-screenshots.py exited ' + c))); });
  await cleanup();
  console.log(JSON.stringify({ ok: true, dir: outDir }));
  process.exit(0);
} catch (e) {
  console.error(e);
  await cleanup();
  process.exit(1);
}
