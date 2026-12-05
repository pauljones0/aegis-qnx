#!/usr/bin/env node
/**
 * Build Broadcast 1080p@30fps Demo Video (<3:00), Highlight GIF, WebVTT Captions, & Synced Teleprompter.
 * Captures real live 1920x1080 headless Chromium frames across 5 narrative beats (124s total).
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const ASSETS_DIR = path.join(ROOT, 'assets');
const FRAMES_DIR = path.join(ROOT, '.run', 'video-frames');
const CHROME_USER_DATA = '/tmp/aegis-chr-video';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export const CHAPTERS = [
  {
    id: 1,
    startSec: 0,
    endSec: 22,
    tag: '01 · LIVE 5-ECU EV HIGHWAY & 3D LIDAR',
    title: 'Continuous 2D Autonomous EV Simulation Over 20 Hz QNX 8.0 IPC',
    sub: '5 isolated C11 ECUs (brake, motor, lidar, planner, infotainment) vs. single-process monolithic binary',
    narration:
      'AegisQNX pairs a live multi-lane autonomous EV simulation directly with a docked Wireshark-grade QNX 8.0 kernel trace debugger. Right now both EVs cruise through highway traffic under identical C11 control math: monolithic single-process on the left, five least-privilege QNX 8.0 microkernel resource managers on the right with a live 180-ray 3D LiDAR point cloud.',
  },
  {
    id: 2,
    startSec: 22,
    endSec: 46,
    tag: '02 · UNINTENDED TORQUE SPOOF BLOCKED (EPERM)',
    title: 'Compromised UID-200 +350 N*m Spoof Halts Safely on QNX at 12.65m',
    sub: 'iofunc_client_info_able() enforces aegis/motor_write & cuts traction torque while Mono surges to 30.50 m/s',
    narration:
      'Suppose compromised UID-200 infotainment fires an unauthorized plus-350 Newton-meter traction torque command during a highway cut-in. Monolithic shared state obeys the rogue torque and surges to 30.5 meters per second into a collision. On QNX 8.0, aegis-motor rejects UID 200 with EPERM via iofunc_client_info_able, clamps 0 Newton-meters, and stops safely at 12.65 meters.',
  },
  {
    id: 3,
    startSec: 46,
    endSec: 74,
    tag: '03 · COMPOUND CHAOS STORM & SCHED_SPORADIC',
    title: '5-ECU Isolation X-Ray, 35ms Watchdogs & Process-Death Respawn',
    sub: 'SIGKILL lidar + SIGSEGV planner + SCHED_SPORADIC (10 -> 2) + SHM hijack ESRCH · Clean 12.76m stop',
    narration:
      'In a compound Chaos Storm — simultaneous LiDAR SIGKILL, Planner SIGSEGV, brake and motor EPERM spoofs, unauthorized shared-memory handle hijack, and CPU flood — 35 millisecond CLOCK_MONOTONIC watchdogs hold 100% braking and zero traction torque while SCHED_SPORADIC demotes infotainment from priority 10 down to 2 and Guardian respawns crashed servers cleanly.',
  },
  {
    id: 4,
    startSec: 74,
    endSec: 102,
    tag: '04 · FUSED WIRESHARK DISSECTOR & AI COPILOT',
    title: '118,415 Raw .kev Events + Correlated C11 Wire Taps & Causal Forensics',
    sub: 'DCMD_AEGIS_GET_LIDAR_SHM + SHM_OPEN_HANDLE_DENY (ESRCH) + deterministic AI #pkt citation jumps',
    narration:
      'Switch to Fused mode to inspect C11 wire structs side-by-side with raw tracelogger kernel events, filter by EPERM or ESRCH with live autocomplete, and dissect clickable hex slices. Then open AI Forensics to review the cited ISO 26262 root-cause chain, copyable secpol patches, and one-click jumps back to exact packet rows.',
  },
  {
    id: 5,
    startSec: 102,
    endSec: 124,
    tag: '05 · IMMUTABLE SECPOL, QCONN CLI & QNX CODELAB',
    title: 'Policy id:e98c034c (immutable), qnxshark CLI, Wireshark Extcap & Codelab',
    sub: 'Dual x86_64 + aarch64le build · 14 SHA256SUMS · Live qconn · MIT Open Source',
    narration:
      'Every trace is backed by an immutable QNX security policy, live qconn inspection, standalone qnxshark CLI, Wireshark extcap and Lua dissector, 14 SHA-256 verified QEMU captures, and our reproducible QNX 8.0 Codelab. That is AegisQNX — Wireshark for QNX 8.0.',
  },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.kev': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.lua': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function startDocsServer() {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    let fsPath = path.join(DOCS_DIR, decodeURIComponent(reqPath === '/' ? '/index.html' : reqPath));
    if (reqPath.endsWith('/') || (fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory())) {
      fsPath = path.join(fsPath, 'index.html');
    }
    if (!fsPath.startsWith(DOCS_DIR) || !fs.existsSync(fsPath) || fs.statSync(fsPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(fsPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(fsPath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function waitForHttp(url, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await delay(150);
  }
  throw new Error(`Timeout waiting for ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false });
    this.nextId = 1;
    this.pending = new Map();
  }
  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout calling ${method}`));
        }
      }, 120000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    this.ws.close();
  }
}

async function openReady(cdp, url) {
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1920,
    height: 1080,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url });
  await delay(450);

  const isCodelab = url.includes('/codelab');
  const parsed = new URL(url);
  const tv = parsed.searchParams.get('traceView') || 'packets';
  const expectedTick = parsed.searchParams.get('tick');

  const end = Date.now() + 25000;
  while (Date.now() < end) {
    const r = await cdp.call('Runtime.evaluate', {
      returnByValue: true,
      expression: isCodelab
        ? `document.readyState === 'complete' && document.body.innerText.includes('secpolcompile')`
        : `(() => {
            if (document.readyState !== 'complete' || !window.__aegisModelsLoaded) return false;
            const tickTxt = (document.querySelector('.timeline-tick')?.textContent || '').trim();
            if (${expectedTick ? JSON.stringify(`T${expectedTick}`) : 'null'} && tickTxt !== ${expectedTick ? JSON.stringify(`T${expectedTick}`) : '""'}) return false;
            const tv = ${JSON.stringify(tv)};
            if (tv === 'flow') return Boolean(document.querySelector('.ws-flow-svg'));
            if (tv === 'sched') return Boolean(document.querySelector('.ws-sched-svg'));
            if (tv === 'copilot') return document.querySelectorAll('.copilot-chain-item').length >= 1;
            if (tv === 'proof') return document.querySelectorAll('.digest-row').length >= 10;
            return document.querySelectorAll('.ws-pkt-row').length >= 1;
          })()`,
    });
    if (r?.result?.value) {
      await delay(320);
      return;
    }
    await delay(200);
  }
  throw new Error(`Timed out opening ${url}`);
}

async function setBroadcastLowerThird(cdp, chapter, placement = 'bottom-right') {
  await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      let box = document.getElementById('aegis-demo-caption');
      if (!box) {
        box = document.createElement('div');
        box.id = 'aegis-demo-caption';
        document.body.appendChild(box);
      }
      const posStyles =
        ${JSON.stringify(placement)} === 'bottom-left'
          ? ['left:22px', 'bottom:18px', 'max-width:620px']
          : ${JSON.stringify(placement)} === 'top-left-asphalt'
            ? ['left:16px', 'top:178px', 'max-width:360px']
            : ['right:22px', 'bottom:18px', 'max-width:660px'];
      box.style.cssText = [
        'position:fixed',
        ...posStyles,
        'z-index:99999',
        'pointer-events:none',
        'padding:11px 16px',
        'border-radius:10px',
        'background:rgba(9,13,22,0.92)',
        'border:1px solid rgba(45,212,191,0.45)',
        'border-left:4px solid #2dd4bf',
        'box-shadow:0 14px 36px rgba(0,0,0,0.6)',
        'color:#eef4fb',
        'font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif',
        'backdrop-filter:blur(10px)'
      ].join(';');
      box.innerHTML =
        '<div style="font:600 10.5px/1.2 JetBrains Mono,ui-monospace,monospace;letter-spacing:0.08em;color:#2dd4bf;text-transform:uppercase;margin-bottom:3px;">' +
        ${JSON.stringify(chapter.tag)} +
        '</div>' +
        '<div style="font:700 14px/1.25 Inter,sans-serif;color:#f8fafc;margin-bottom:2px;">' +
        ${JSON.stringify(chapter.title)} +
        '</div>' +
        '<div style="font:400 11.5px/1.35 Inter,sans-serif;color:#b8c7da;">' +
        ${JSON.stringify(chapter.sub)} +
        '</div>';
    })()`,
  });
  await delay(80);
}

async function scrubTick(cdp, tickIdx) {
  await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const inp = document.querySelector('input.scrubber-range');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, '${tickIdx}');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  });
  await delay(110);
}

async function captureFrame(cdp, filePath) {
  const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await fsp.writeFile(filePath, Buffer.from(data, 'base64'));
}

function fmtVttTime(sec) {
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(3).padStart(6, '0');
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${s}`;
}

function writeVttAndTeleprompter() {
  const vttLines = ['WEBVTT', ''];
  for (const ch of CHAPTERS) {
    vttLines.push(String(ch.id));
    vttLines.push(`${fmtVttTime(ch.startSec)} --> ${fmtVttTime(ch.endSec)}`);
    vttLines.push(ch.narration);
    vttLines.push('');
  }
  fs.writeFileSync(path.join(ASSETS_DIR, 'aegis-qnx-demo.vtt'), vttLines.join('\n'), 'utf8');

  const totalDur = CHAPTERS[CHAPTERS.length - 1].endSec;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AegisQNX — Demo Teleprompter (2:04)</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; background: #090d16; color: #e2e8f0; }
    header { position: sticky; top: 0; display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; background: rgba(9,13,22,0.94); border-bottom: 1px solid rgba(255,255,255,0.12); z-index: 10; }
    .clock { font: 700 22px/1 ui-monospace, monospace; color: #2dd4bf; }
    .controls { display: flex; gap: 10px; align-items: center; }
    button { background: #152236; color: #f8fafc; border: 1px solid rgba(45,212,191,0.4); border-radius: 8px; padding: 7px 14px; font-weight: 600; cursor: pointer; }
    main { max-width: 900px; margin: 28px auto; padding: 0 20px 64px; display: flex; flex-direction: column; gap: 16px; }
    .beat { padding: 18px 22px; border-radius: 12px; background: #101724; border: 1px solid rgba(255,255,255,0.08); transition: border-color 160ms, background 160ms; }
    .beat.active { border-color: #2dd4bf; background: #11222c; box-shadow: 0 0 0 1px rgba(45,212,191,0.35); }
    .beat-meta { font: 600 12px/1.3 ui-monospace, monospace; color: #2dd4bf; margin-bottom: 8px; }
    .beat-text { font-size: 21px; line-height: 1.5; color: #f8fafc; }
  </style>
</head>
<body>
  <header>
    <div><strong>AegisQNX Pitch Teleprompter</strong> · Space = Start/Pause · R = Reset</div>
    <div class="controls">
      <span class="clock" id="clock">00:00.0 / 02:04</span>
      <button onclick="toggle()">Play / Pause</button>
      <button onclick="resetPrompt()">Reset</button>
    </div>
  </header>
  <main>
    ${CHAPTERS.map(
      (c) => `<section class="beat" id="beat-${c.id}" data-start="${c.startSec}" data-end="${c.endSec}">
      <div class="beat-meta">${c.tag} (${String(Math.floor(c.startSec / 60)).padStart(2, '0')}:${String(c.startSec % 60).padStart(2, '0')} -> ${String(Math.floor(c.endSec / 60)).padStart(2, '0')}:${String(c.endSec % 60).padStart(2, '0')})</div>
      <div class="beat-text">${c.narration.replace(/</g, '&lt;')}</div>
    </section>`,
    ).join('\n')}
  </main>
  <script>
    let elapsed = 0, running = false, lastTs = 0;
    const total = ${totalDur};
    function render() {
      const m = String(Math.floor(elapsed / 60)).padStart(2, '0');
      const s = (elapsed % 60).toFixed(1).padStart(4, '0');
      document.getElementById('clock').textContent = m + ':' + s + ' / 02:04';
      document.querySelectorAll('.beat').forEach((el) => {
        const st = Number(el.dataset.start), en = Number(el.dataset.end);
        const on = elapsed >= st && elapsed < en;
        el.classList.toggle('active', on);
      });
    }
    function tick(ts) {
      if (running) {
        if (lastTs) elapsed = Math.min(total, elapsed + (ts - lastTs) / 1000);
        lastTs = ts;
        render();
        if (elapsed >= total) running = false;
      } else { lastTs = 0; }
      requestAnimationFrame(tick);
    }
    function toggle() { running = !running; lastTs = 0; }
    function resetPrompt() { elapsed = 0; running = false; lastTs = 0; render(); }
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space') { e.preventDefault(); toggle(); }
      if (e.key.toLowerCase() === 'r') resetPrompt();
    });
    render();
    requestAnimationFrame(tick);
  </script>
</body>
</html>`;
  fs.writeFileSync(path.join(ASSETS_DIR, 'teleprompter.html'), html, 'utf8');
  console.log('[video] Wrote assets/aegis-qnx-demo.vtt & assets/teleprompter.html');
}

async function main() {
  if (!fs.existsSync(path.join(DOCS_DIR, 'index.html'))) {
    throw new Error('Missing docs/index.html — run "npm run build:pages" first');
  }
  await fsp.mkdir(ASSETS_DIR, { recursive: true });
  await fsp.rm(FRAMES_DIR, { recursive: true, force: true });
  await fsp.mkdir(FRAMES_DIR, { recursive: true });
  await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
  await fsp.mkdir(CHROME_USER_DATA, { recursive: true });

  writeVttAndTeleprompter();

  const { server, port } = await startDocsServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  let chrome = null;
  let cdp = null;

  try {
    const cdpPort = 9236;
    chrome = spawn(
      '/usr/bin/chromium',
      [
        `--user-data-dir=${CHROME_USER_DATA}`,
        `--remote-debugging-port=${cdpPort}`,
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu-sandbox',
        '--enable-webgl',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--window-size=1920,1080',
        'about:blank',
      ],
      {
        env: { ...process.env, TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const targets = await waitForHttp(`http://127.0.0.1:${cdpPort}/json/list`);
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();

    const runInFreshTab = async (fn) => {
      const created = await cdp.call('Target.createTarget', { url: 'about:blank' });
      const tid = created?.targetId;
      const tab = new CdpClient(`ws://127.0.0.1:${cdpPort}/devtools/page/${tid}`);
      try {
        await tab.connect();
        await tab.call('Page.enable');
        await tab.call('Runtime.enable');
        await tab.call('Emulation.setFocusEmulationEnabled', { enabled: true });
        return await fn(tab);
      } finally {
        tab.close();
        await cdp.call('Target.closeTarget', { targetId: tid }).catch(() => {});
        await delay(250);
      }
    };

    const manifest = [];
    const gifFrames = [];
    let frameIdx = 0;
    const addClip = async (tab, sec, tagName) => {
      const f = path.join(FRAMES_DIR, `f-${String(frameIdx++).padStart(4, '0')}-${tagName}.png`);
      await captureFrame(tab, f);
      manifest.push({ file: f, dur: sec });
      return f;
    };

    // === Chapter 1 (00:00 -> 00:22, 22s): Live Continuous EV Highway & Interactive Cloud ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html`);
      await setBroadcastLowerThird(tab, CHAPTERS[0]);
      for (let k = 0; k < 20; k += 1) {
        await delay(180);
        await addClip(tab, k === 19 ? 22 - 19 * 0.65 : 0.65, 'ch1');
      }
    });
    console.log('[video] Captured Chapter 1 (Live EV Highway)');

    // === Chapter 2 (00:22 -> 00:46, 24s): Rogue Motor +350Nm Spoof & EPERM Stop ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=rogue_motor&tick=14&paused=1`);
      await setBroadcastLowerThird(tab, CHAPTERS[1]);
      const ch2Ticks = [13, 16, 18, 20, 21, 22, 24, 27, 30, 34, 38, 42, 48, 56, 65, 73];
      for (let i = 0; i < ch2Ticks.length; i += 1) {
        await scrubTick(tab, ch2Ticks[i]);
        const dur = ch2Ticks[i] === 22 ? 3.5 : ch2Ticks[i] === 73 ? 6.5 : 1.0;
        await addClip(tab, dur, 'ch2');
      }
    });
    console.log('[video] Captured Chapter 2 (rogue_motor EPERM)');

    // === Chapter 3 (00:46 -> 01:14, 28s): Chaos Storm + X-Ray + Flow + Scheduler (also supplies crisp GIF frames) ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=16&paused=1`);
      await setBroadcastLowerThird(tab, CHAPTERS[2]);
      const ch3Ticks = [15, 17, 19, 21, 22, 24, 26, 29, 34, 40, 50, 62, 74];
      for (const idx of ch3Ticks) {
        await scrubTick(tab, idx);
        if (idx === 26) {
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `Array.from(document.querySelectorAll('.utility-cluster button')).find((b) => b.textContent?.includes('X-Ray'))?.click()`,
          });
          await delay(260);
        }
        const dur = idx === 26 ? 3.2 : idx === 74 ? 3.8 : 1.0;
        const fn = await addClip(tab, dur, 'ch3');
        gifFrames.push(fn);
      }
    });
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=26&paused=1&xray=1&traceView=sched&traceLayout=split`);
      await setBroadcastLowerThird(tab, CHAPTERS[2], 'top-left-asphalt');
      await addClip(tab, 5.0, 'ch3sched');
    });
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=26&paused=1&traceView=flow&traceLayout=full`);
      await setBroadcastLowerThird(tab, CHAPTERS[2]);
      await addClip(tab, 5.0, 'ch3flow');
    });
    console.log('[video] Captured Chapter 3 (Chaos Storm + X-Ray + Scheduler + Flow)');

    // === Chapter 4 (01:14 -> 01:42, 28s): Fused Wireshark Dissector + AI Forensics ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=22&paused=1&traceSource=fused&traceLayout=full&traceView=packets`);
      await setBroadcastLowerThird(tab, CHAPTERS[3]);
      await tab.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const inp = document.querySelector('.ws-filter-input');
          if (!inp) return;
          inp.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(inp, 'err == EPERM || err == ESRCH || op contains SHM_OPEN');
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        })()`,
      });
      await delay(100);
      await tab.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const inp = document.querySelector('.ws-filter-input');
          if (!inp) return;
          inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          inp.blur();
        })()`,
      });
      await delay(220);
      await tab.call('Runtime.evaluate', {
        expression: `document.querySelector('tr.ws-pkt-row')?.click()`,
      });
      await delay(140);
      await addClip(tab, 7.0, 'ch4pkt1');
    });

    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=75&paused=1&traceSource=fused&traceLayout=full&traceView=copilot`);
      await setBroadcastLowerThird(tab, CHAPTERS[3]);
      await addClip(tab, 11.0, 'ch4ai');
      await tab.call('Runtime.evaluate', { expression: `document.querySelector('.copilot-chain-item .ws-pkt-cite')?.click()` });
      await delay(300);
      await setBroadcastLowerThird(tab, CHAPTERS[3]);
      await addClip(tab, 10.0, 'ch4jump');
    });
    console.log('[video] Captured Chapter 4 (Fused Dissector & AI Forensics)');

    // === Chapter 5 (01:42 -> 02:04, 22s): Target & Proof, Codelab, End Card ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=22&paused=1&traceLayout=full&traceView=proof`);
      await setBroadcastLowerThird(tab, CHAPTERS[4], 'bottom-left');
      await addClip(tab, 8.0, 'ch5proof');
    });

    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/codelab/index.html`);
      await setBroadcastLowerThird(tab, CHAPTERS[4]);
      await addClip(tab, 7.5, 'ch5codelab');

      // Clean Studio Branded End Card (6.5s)
      await tab.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          document.body.innerHTML = '';
          document.body.style.cssText = 'margin:0;background:radial-gradient(circle at 50% 35%, #122134 0%, #070a11 72%);display:grid;place-items:center;height:100vh;font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif;color:#eef4fb;';
          const card = document.createElement('div');
          card.style.cssText = 'text-align:center;max-width:980px;padding:48px 56px;border-radius:18px;background:rgba(13,20,32,0.88);border:1px solid rgba(45,212,191,0.42);box-shadow:0 24px 72px rgba(0,0,0,0.65);';
          card.innerHTML =
            '<div style="font:700 14px/1.2 JetBrains Mono,ui-monospace,monospace;letter-spacing:0.14em;color:#2dd4bf;text-transform:uppercase;margin-bottom:14px;">AEGISQNX · QNX 8.0 NEUTRINO MICROKERNEL DEBUGGER &amp; 5-ECU EV</div>' +
            '<h1 style="margin:0 0 16px;font-size:46px;letter-spacing:-0.02em;color:#ffffff;">Zero Fake Telemetry. Real C11 Isolation.</h1>' +
            '<p style="margin:0 0 26px;font-size:20px;line-height:1.5;color:#cbd5e1;">Immutable secpol (id:e98c034c) · Zero-Copy 180-Ray SHM (ESRCH) · SCHED_SPORADIC (10 &rarr; 2) · Dual x86_64 + aarch64le · qnxshark CLI · Wireshark extcap &amp; qnx_ipc.lua · AI Forensics · Official QNX Codelab</p>' +
            '<div style="display:inline-flex;gap:14px;font:600 14px/1.2 JetBrains Mono,ui-monospace,monospace;color:#2dd4bf;"><span>14 SHA-256 Artifacts Verified</span><span>·</span><span>Section 4.6(i) Compliant</span><span>·</span><span>MIT Open Source</span></div>';
          document.body.appendChild(card);
        })()`,
      });
      await delay(180);
      await addClip(tab, 6.5, 'ch5end');
    });
    console.log('[video] Captured Chapter 5 (Proof, Codelab, End Card)');

    // Write ffmpeg concat file + repeat last frame cleanly for exact duration
    const concatLines = [];
    for (const item of manifest) {
      concatLines.push(`file '${item.file.replace(/'/g, "'\\''")}'`);
      concatLines.push(`duration ${item.dur.toFixed(3)}`);
    }
    concatLines.push(`file '${manifest[manifest.length - 1].file.replace(/'/g, "'\\''")}'`);
    const concatPath = path.join(FRAMES_DIR, 'frames.txt');
    await fsp.writeFile(concatPath, concatLines.join('\n'), 'utf8');

    const totalDurationSec = manifest.reduce((acc, m) => acc + m.dur, 0);
    const mp4Path = path.join(ASSETS_DIR, 'aegis-qnx-demo.mp4');
    const gifPath = path.join(ASSETS_DIR, 'aegis-qnx-demo.gif');

    // Synthesize clean ambient bed + soft chapter chimes -> encode 1920x1080 @ 30fps H.264 + AAC
    const audioPath = path.join(FRAMES_DIR, 'ambient.wav');
    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `aevalsrc='0.035*sin(2*PI*110*t)+0.025*sin(2*PI*164.81*t)+0.018*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.25*t)):s=48000:d=${totalDurationSec.toFixed(2)}'`,
        '-af',
        `lowpass=f=480,afade=t=in:st=0:d=1.5,afade=t=out:st=${Math.max(1, totalDurationSec - 2).toFixed(2)}:d=2.0,loudnorm=I=-22:TP=-2.0:LRA=9`,
        '-ac',
        '2',
        audioPath,
      ],
      { stdio: 'pipe' },
    );

    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatPath,
        '-i',
        audioPath,
        '-vf',
        'fps=30,scale=1920:1080:flags=lanczos,format=yuv420p',
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '20',
        '-r',
        '30',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-b:a',
        '128k',
        '-shortest',
        '-movflags',
        '+faststart',
        mp4Path,
      ],
      { stdio: 'pipe' },
    );

    // Build crisp 960px Chaos Storm highlight GIF
    const gifListPath = path.join(FRAMES_DIR, 'gif_frames.txt');
    const gifLines = gifFrames.flatMap((f, idx) => [
      `file '${f.replace(/'/g, "'\\''")}'`,
      `duration ${idx === gifFrames.length - 1 ? '1.400' : '0.280'}`,
    ]);
    gifLines.push(`file '${gifFrames[gifFrames.length - 1].replace(/'/g, "'\\''")}'`);
    await fsp.writeFile(gifListPath, gifLines.join('\n'), 'utf8');

    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        gifListPath,
        '-vf',
        'fps=10,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3',
        '-loop',
        '0',
        gifPath,
      ],
      { stdio: 'pipe' },
    );

    const mp4Stat = fs.statSync(mp4Path);
    const gifStat = fs.statSync(gifPath);
    console.log(
      `[video] Built 1080p@30fps ${mp4Path} (${(mp4Stat.size / 1024 / 1024).toFixed(2)} MB, ${totalDurationSec.toFixed(1)}s) & ${gifPath} (${(gifStat.size / 1024).toFixed(0)} KB)`,
    );
  } finally {
    if (cdp) cdp.close();
    if (chrome && !chrome.killed) chrome.kill('SIGTERM');
    await delay(400);
    server.close();
    await fsp.rm(FRAMES_DIR, { recursive: true, force: true });
    await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[video] FAILED:', err);
  process.exit(1);
});
