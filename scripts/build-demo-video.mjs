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
    this.listeners = new Map();
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }
  off(method, fn) {
    this.listeners.get(method)?.delete(fn);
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
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) {
          try {
            fn(msg.params);
          } catch {
            // ignore listener errors
          }
        }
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
  await delay(350);

  const isCodelab = url.includes('/codelab');
  const parsed = new URL(url);
  const tv = parsed.searchParams.get('traceView') || 'packets';
  const expectedTick = parsed.searchParams.get('paused') === '1' ? parsed.searchParams.get('tick') : null;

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
      await delay(260);
      return;
    }
    await delay(150);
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

async function captureJpeg(cdp, filePath) {
  const { data } = await cdp.call('Page.captureScreenshot', { format: 'jpeg', quality: 92 });
  await fsp.writeFile(filePath, Buffer.from(data, 'base64'));
}

async function smoothScroll(cdp, selector, targetTop, durationMs) {
  await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    awaitPromise: true,
    expression: `new Promise((resolve) => {
      const el = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.scrollingElement || document.documentElement'};
      if (!el) { resolve(false); return; }
      const startTop = el.scrollTop || 0;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const endTop = Math.min(maxTop, Math.max(0, ${Math.round(targetTop)}));
      const t0 = performance.now();
      const step = (now) => {
        const u = Math.min(1, (now - t0) / ${Math.max(100, durationMs)});
        const eased = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        el.scrollTop = startTop + (endTop - startTop) * eased;
        if (u < 1) requestAnimationFrame(step);
        else resolve(true);
      };
      requestAnimationFrame(step);
    })`,
  });
}

async function launchChromiumWithGpu(cdpPort) {
  const backends = [
    { name: 'angle-gl-egl', flags: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-webgl', '--ignore-gpu-blocklist'] },
    { name: 'angle-vulkan', flags: ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-webgl', '--ignore-gpu-blocklist'] },
    { name: 'swiftshader', flags: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] },
  ];

  for (const backend of backends) {
    await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
    await fsp.mkdir(CHROME_USER_DATA, { recursive: true });
    const chrome = spawn(
      '/usr/bin/chromium',
      [
        `--user-data-dir=${CHROME_USER_DATA}`,
        `--remote-debugging-port=${cdpPort}`,
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu-sandbox',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--window-size=1920,1080',
        ...backend.flags,
        'about:blank',
      ],
      {
        env: { ...process.env, TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    try {
      const targets = await waitForHttp(`http://127.0.0.1:${cdpPort}/json/list`, 12000);
      const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
      const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
      await cdp.connect();
      const probe = await cdp.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const c = document.createElement('canvas');
          const gl = c.getContext('webgl2') || c.getContext('webgl');
          if (!gl) return 'NO_GL';
          const ext = gl.getExtension('WEBGL_debug_renderer_info');
          return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        })()`,
      });
      const renderer = String(probe?.result?.value || 'NO_GL');
      if (renderer !== 'NO_GL' || backend.name === 'swiftshader') {
        console.log(`[video] Chromium WebGL backend (${backend.name}): ${renderer}`);
        return { chrome, cdp, backend: backend.name };
      }
      cdp.close();
      if (!chrome.killed) chrome.kill('SIGTERM');
      await delay(300);
    } catch {
      if (!chrome.killed) chrome.kill('SIGTERM');
      await delay(300);
    }
  }
  throw new Error('Failed to launch headless Chromium with WebGL');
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

  writeVttAndTeleprompter();

  const { server, port } = await startDocsServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  let chrome = null;
  let cdp = null;

  try {
    const cdpPort = 9236;
    const launched = await launchChromiumWithGpu(cdpPort);
    chrome = launched.chrome;
    cdp = launched.cdp;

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
        await delay(200);
      }
    };

    const manifest = [];
    const gifFrames = [];
    let frameIdx = 0;

    const addStill = async (tab, sec, tagName) => {
      const f = path.join(FRAMES_DIR, `f-${String(frameIdx++).padStart(5, '0')}-${tagName}.jpg`);
      await captureJpeg(tab, f);
      manifest.push({ file: f, dur: sec });
      return f;
    };

    const recordSegment = async (tab, durationSec, tagName, { choreo, collectGif } = {}) => {
      const baselineFile = path.join(FRAMES_DIR, `f-${String(frameIdx++).padStart(5, '0')}-${tagName}-base.jpg`);
      await captureJpeg(tab, baselineFile);

      const captured = [];
      const writes = [];
      const onFrame = (params) => {
        tab.call('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
        const file = path.join(FRAMES_DIR, `f-${String(frameIdx++).padStart(5, '0')}-${tagName}.jpg`);
        const ts = performance.now() / 1000;
        captured.push({ file, ts });
        writes.push(fsp.writeFile(file, Buffer.from(params.data, 'base64')));
      };

      tab.on('Page.screencastFrame', onFrame);
      const startSec = performance.now() / 1000;
      const startMs = Date.now();
      await tab.call('Page.startScreencast', {
        format: 'jpeg',
        quality: 92,
        maxWidth: 1920,
        maxHeight: 1080,
        everyNthFrame: 1,
      });

      try {
        if (choreo) await choreo();
        const rem = startMs + durationSec * 1000 - Date.now();
        if (rem > 0) await delay(rem);
      } finally {
        await tab.call('Page.stopScreencast').catch(() => {});
        tab.off('Page.screencastFrame', onFrame);
        await Promise.all(writes);
      }

      const endSec = performance.now() / 1000;
      const pts = [...captured];
      if (pts.length === 0) {
        manifest.push({ file: baselineFile, dur: durationSec });
      } else {
        if (pts[0].ts - startSec > 0.12) {
          pts.unshift({ file: baselineFile, ts: startSec });
        }
        if (pts.length === 1) {
          manifest.push({ file: pts[0].file, dur: durationSec });
        } else {
          const dts = [];
          for (let i = 0; i < pts.length - 1; i += 1) {
            dts.push(Math.max(0.016, pts[i + 1].ts - pts[i].ts));
          }
          dts.push(Math.max(0.016, endSec - pts[pts.length - 1].ts));
          const rawSum = dts.reduce((a, b) => a + b, 0);
          const scale = rawSum > 0 ? durationSec / rawSum : 1;
          for (let i = 0; i < pts.length; i += 1) {
            manifest.push({ file: pts[i].file, dur: dts[i] * scale });
          }
        }
      }

      const fpsStr = (captured.length / durationSec).toFixed(1);
      console.log(`[video] Segment ${tagName}: ${captured.length} frames / ${durationSec.toFixed(1)}s (${fpsStr} real fps)`);

      if (collectGif && captured.length > 0) {
        const want = Math.min(36, captured.length);
        for (let k = 0; k < want; k += 1) {
          const pickIdx = Math.min(captured.length - 1, Math.floor((k * captured.length) / want));
          gifFrames.push(captured[pickIdx].file);
        }
      }
    };

    const sendKey = async (tab, key) => {
      await tab.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }))`,
      });
    };

    const ensurePlayingFrom = async (tab, tickIdx) => {
      await scrubTick(tab, tickIdx);
      await tab.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const btn = document.querySelector('button.scrubber-play-btn');
          if (btn && btn.getAttribute('aria-label') === 'Play simulation') {
            btn.click();
          }
        })()`,
      });
    };

    // === Chapter 1 (00:00 -> 00:22, 22s): Live Continuous EV Highway & Camera Cycling ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html`);
      await setBroadcastLowerThird(tab, CHAPTERS[0]);
      await recordSegment(tab, 22.0, 'ch1', {
        choreo: async () => {
          await delay(9500);
          await sendKey(tab, 'c'); // Overhead
          await delay(4500);
          await sendKey(tab, 'c'); // Side Profile
          await delay(4000);
          await sendKey(tab, 'c'); // Studio Orbit
          await delay(2000);
          await sendKey(tab, 'c'); // Back to Vector Chase
        },
      });
    });

    // === Chapter 2 (00:22 -> 00:46, 24s): Rogue Motor +350Nm Spoof & EPERM Stop ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=rogue_motor&tick=1&paused=0`);
      await setBroadcastLowerThird(tab, CHAPTERS[1]);
      await recordSegment(tab, 24.0, 'ch2', {
        choreo: async () => {
          await ensurePlayingFrom(tab, 0);
          // 0.0s -> 7.2s: Live 60fps playback runs T1 -> T75 cleanly
          await delay(7200);
          // Scrub to T22 (EPERM spoof) & dissect C11 struct bytes
          await scrubTick(tab, 21);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const rows = Array.from(document.querySelectorAll('tr.ws-pkt-row'));
              const hit = rows.find((r) => r.textContent?.includes('EPERM')) || rows[0];
              hit?.click();
            })()`,
          });
          await delay(250);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const fields = Array.from(document.querySelectorAll('.ws-field-row.clickable'));
              const tq = fields.find((f) => f.textContent?.includes('torque')) || fields[0];
              tq?.click();
            })()`,
          });
          // Hold T22 dissection cleanly until 12.0s
          await delay(4550);
          // Hit Play to replay live from T22 -> T75 smoothly
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const btn = document.querySelector('button.scrubber-play-btn');
              if (btn && btn.getAttribute('aria-label') === 'Play simulation') btn.click();
            })()`,
          });
        },
      });
    });

    // === Chapter 3 (00:46 -> 01:14, 28s): Chaos Storm + X-Ray + Scheduler + Flow ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=1&paused=0`);
      await setBroadcastLowerThird(tab, CHAPTERS[2]);
      await recordSegment(tab, 11.0, 'ch3', {
        collectGif: true,
        choreo: async () => {
          await ensurePlayingFrom(tab, 0);
          await delay(2000);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `Array.from(document.querySelectorAll('.utility-cluster button')).find((b) => b.textContent?.includes('X-Ray'))?.click()`,
          });
        },
      });
    });

    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=10&paused=0&xray=1&traceView=sched&traceLayout=split`);
      await setBroadcastLowerThird(tab, CHAPTERS[2], 'top-left-asphalt');
      await recordSegment(tab, 9.0, 'ch3sched', {
        choreo: async () => {
          await ensurePlayingFrom(tab, 9);
        },
      });
    });

    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=26&paused=1&traceView=flow&traceLayout=full`);
      await setBroadcastLowerThird(tab, CHAPTERS[2]);
      await recordSegment(tab, 8.0, 'ch3flow', {
        choreo: async () => {
          await delay(2500);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const rows = Array.from(document.querySelectorAll('.ws-flow-svg .flow-row-group'));
              rows[Math.min(rows.length - 1, 2)]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            })()`,
          });
        },
      });
    });

    // === Chapter 4 (01:14 -> 01:42, 28s): Fused Wireshark Dissector + AI Forensics ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=22&paused=1&traceSource=fused&traceLayout=full&traceView=packets`);
      await setBroadcastLowerThird(tab, CHAPTERS[3]);
      await recordSegment(tab, 10.0, 'ch4pkt', {
        choreo: async () => {
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const inp = document.querySelector('.ws-filter-input');
              if (!inp) return;
              inp.focus();
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              setter.call(inp, 'err == EPERM || err == ESRCH || op contains SHM_OPEN');
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              inp.blur();
            })()`,
          });
          await delay(300);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelectorAll('tr.ws-pkt-row')[0]?.click()`,
          });
          await delay(3000);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelectorAll('tr.ws-pkt-row')[2]?.click()`,
          });
          await delay(3000);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelector('.ws-field-row.clickable')?.click()`,
          });
        },
      });
    });

    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=75&paused=1&traceSource=fused&traceLayout=full&traceView=copilot`);
      await setBroadcastLowerThird(tab, CHAPTERS[3]);
      await recordSegment(tab, 18.0, 'ch4ai', {
        choreo: async () => {
          const needsScroll = await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const el = document.querySelector('.ws-copilot-grid');
              return Boolean(el && el.scrollHeight > el.clientHeight + 20);
            })()`,
          });
          if (needsScroll?.result?.value) {
            await delay(2500);
            await smoothScroll(tab, '.ws-copilot-grid', 380, 2600);
            await smoothScroll(tab, '.ws-copilot-grid', 0, 1400);
            await delay(1500);
          } else {
            await delay(8000);
          }
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelector('.copilot-chain-item .ws-pkt-cite')?.click()`,
          });
          await delay(120);
          await setBroadcastLowerThird(tab, CHAPTERS[3]);
        },
      });
    });

    // === Chapter 5 (01:42 -> 02:04, 22s): Target & Proof, Codelab, End Card ===
    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/index.html?scenario=chaos_storm&tick=22&paused=1&traceLayout=full&traceView=proof`);
      await setBroadcastLowerThird(tab, CHAPTERS[4], 'bottom-left');
      await recordSegment(tab, 8.0, 'ch5proof', {
        choreo: async () => {
          await delay(2000);
          await smoothScroll(tab, '.ws-proof-grid', 420, 4200);
        },
      });
    });

    await runInFreshTab(async (tab) => {
      await openReady(tab, `${baseUrl}/codelab/index.html`);
      await setBroadcastLowerThird(tab, CHAPTERS[4]);
      await recordSegment(tab, 7.5, 'ch5codelab', {
        choreo: async () => {
          await delay(1800);
          await smoothScroll(tab, null, 920, 4000);
        },
      });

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
      await addStill(tab, 6.5, 'ch5end');
    });

    // Write ffmpeg concat file + repeat last frame cleanly for exact duration
    const concatLines = [];
    for (const item of manifest) {
      concatLines.push(`file '${item.file.replace(/'/g, "'\\''")}'`);
      concatLines.push(`duration ${item.dur.toFixed(4)}`);
    }
    concatLines.push(`file '${manifest[manifest.length - 1].file.replace(/'/g, "'\\''")}'`);
    const concatPath = path.join(FRAMES_DIR, 'frames.txt');
    await fsp.writeFile(concatPath, concatLines.join('\n'), 'utf8');

    const totalDurationSec = manifest.reduce((acc, m) => acc + m.dur, 0);
    const mp4Path = path.join(ASSETS_DIR, 'aegis-qnx-demo.mp4');
    const gifPath = path.join(ASSETS_DIR, 'aegis-qnx-demo.gif');

    // Encode true 1920x1080 @ 30fps H.264 with clean digital silence (anullsrc; voiceover added optionally via scripts/mux-voiceover.sh)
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
        '-f',
        'lavfi',
        '-t',
        totalDurationSec.toFixed(3),
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=48000',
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

    // Build smooth 960px Chaos Storm highlight GIF
    if (gifFrames.length > 0) {
      const gifListPath = path.join(FRAMES_DIR, 'gif_frames.txt');
      const gifLines = gifFrames.flatMap((f, idx) => [
        `file '${f.replace(/'/g, "'\\''")}'`,
        `duration ${idx === gifFrames.length - 1 ? '1.200' : '0.100'}`,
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
          'fps=12,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3',
          '-loop',
          '0',
          gifPath,
        ],
        { stdio: 'pipe' },
      );
    }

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
