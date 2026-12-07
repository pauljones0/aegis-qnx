#!/usr/bin/env node
/**
 * Build Broadcast 1080p@30fps Demo Video (<3:00), Highlight GIF, WebVTT Captions, & Synced Teleprompter.
 * Records Chromium at 1920x1080 using the timing and narration in assets/demo-chapters.json.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const ASSETS_DIR = path.join(ROOT, 'assets');
const FRAMES_DIR = path.join(ROOT, '.run', 'video-frames');
const CHAPTER_BREATHING_SEC = 1.8;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const CHAPTERS = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, 'demo-chapters.json'), 'utf8'));
const spokenWords = (text) => text.trim().replace(/\bmph\b/g, 'miles per hour').split(/\s+/).length;

function verifyChapters() {
  const runtime = CHAPTERS.at(-1)?.endSec;
  if (runtime < 135 || runtime > 150 || CHAPTERS.length !== 5) {
    throw new Error('Expected five chapters totaling 135 to 150 seconds');
  }
  for (const [index, chapter] of CHAPTERS.entries()) {
    const { id, startSec, endSec, narration } = chapter;
    const words = spokenWords(narration);
    if (id !== index + 1 || startSec !== (CHAPTERS[index - 1]?.endSec ?? 0) ||
        endSec - startSec <= CHAPTER_BREATHING_SEC ||
        words / (endSec - startSec - CHAPTER_BREATHING_SEC) > 2.25) {
      throw new Error(`Chapter ${id} has an invalid timeline or exceeds its narration budget`);
    }
  }
}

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

  const traceHidden = parsed.searchParams.get('trace') === '0';
  const needsStage = traceHidden || parsed.searchParams.get('traceLayout') !== 'full';
  const wantsFused = parsed.searchParams.get('traceSource') === 'fused';
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const r = await cdp.call('Runtime.evaluate', {
      returnByValue: true,
      expression: isCodelab
        ? `document.readyState === 'complete' && document.body.innerText.includes('secpolcompile')`
        : `(() => {
            if (document.readyState !== 'complete') return false;
            if (${needsStage} && (!window.__aegisModelsLoaded || !document.querySelector('.split-canvas'))) return false;
            const tickTxt = (document.querySelector('.timeline-tick')?.textContent || '').trim();
            if (${expectedTick ? JSON.stringify(`T${expectedTick}`) : 'null'} && tickTxt !== ${expectedTick ? JSON.stringify(`T${expectedTick}`) : '""'}) return false;
            if (${traceHidden}) return true;
            if (${wantsFused} && !document.querySelector('.ws-head-badge')?.textContent.includes('50,661')) return false;
            const tv = ${JSON.stringify(tv)};
            if (tv === 'policy') return document.querySelectorAll('[data-rule-id]').length >= 5;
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
  const state = await evaluate(cdp, `({
    ready: document.readyState, models: window.__aegisModelsLoaded,
    canvas: Boolean(document.querySelector('.split-canvas')),
    tick: document.querySelector('.timeline-tick')?.textContent,
    mode: document.querySelector('.target-status-pill')?.textContent,
    selectedView: document.querySelector('.wb-tab[aria-selected="true"]')?.textContent,
    webglError: document.body.innerText.includes('WebGL viewport unavailable')
  })`);
  throw new Error(`Timed out opening ${url}: ${JSON.stringify(state)}`);

}

async function evaluate(cdp, expression) {
  const response = await cdp.call('Runtime.evaluate', { expression, returnByValue: true });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  }
  return response.result?.value;
}

async function expect(cdp, expression, label, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression)) return;
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function click(cdp, selector) {
  const found = await evaluate(cdp, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || element.disabled) return false;
    element.click();
    return true;
  })()`);
  if (!found) throw new Error(`Cannot click ${selector}`);
}

async function showPointer(cdp, selector) {
  const point = await evaluate(cdp, `(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled) return null;
    const rect = button.getBoundingClientRect();
    const x = rect.right - 9;
    const y = rect.bottom - 5;
    if (!button.contains(document.elementFromPoint(x, y))) return null;
    const pointer = document.createElement('span');
    pointer.id = 'aegis-demo-pointer';
    pointer.style.cssText = 'position:fixed;z-index:99999;pointer-events:none;width:20px;height:20px;border:2px solid #d2fff6;border-radius:50%;box-shadow:0 0 0 2px #193750,0 0 16px #74ebd8;background:#74ebd855';
    pointer.style.left = (x - 10) + 'px';
    pointer.style.top = (y - 10) + 'px';
    document.body.appendChild(pointer);
    return { x, y };
  })()`);
  if (!point) throw new Error(`Cannot point to ${selector}`);
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  return point;
}

async function setBroadcastLowerThird(cdp, chapter, message) {
  await evaluate(cdp, `(() => {
    document.body.style.background = '#080f1c';
    const root = document.querySelector('#root');
    if (root) {
      root.style.transformOrigin = 'top left';
      root.style.transform = 'translateX(42px) scale(.95625)';
    }
    let box = document.getElementById('aegis-demo-caption');
    if (!box) {
      box = document.createElement('div');
      box.id = 'aegis-demo-caption';
      document.body.appendChild(box);
    }
    box.style.cssText = 'position:fixed;left:42px;bottom:8px;z-index:99999;pointer-events:none;display:flex;align-items:center;gap:14px;padding:6px 14px;border-radius:999px;background:#142032;border:1px solid #375b64;color:#f3f8ff;font:600 16px/1.2 system-ui,sans-serif';
    const label = document.createElement('b');
    label.style.cssText = 'font:700 12px/1 monospace;letter-spacing:.08em;color:#75f1db';
    label.textContent = ${JSON.stringify(chapter.tag)};
    const detail = document.createElement('span');
    detail.textContent = ${JSON.stringify(message)};
    box.replaceChildren(label, detail);
  })()`);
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

async function launchChromiumWithGpu(profileDir) {
  const backends = [
    { name: 'angle-gl-egl', flags: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-webgl', '--ignore-gpu-blocklist'] },
    { name: 'angle-vulkan', flags: ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-webgl', '--ignore-gpu-blocklist'] },
    { name: 'swiftshader', flags: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] },
  ];

  for (const backend of backends) {
    await fsp.rm(profileDir, { recursive: true, force: true });
    await fsp.mkdir(profileDir, { recursive: true });
    const chrome = spawn(
      '/usr/bin/chromium',
      [
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        '--disable-extensions',
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu-sandbox',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-gpu-vsync',
        '--disable-backgrounding-occluded-windows',
        '--window-size=1920,1080',
        ...backend.flags,
        'about:blank',
      ],
      {
        env: { ...process.env, TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let cdp;
    chrome.stderr.resume();
    chrome.stdout.resume();
    try {
      const portFile = path.join(profileDir, 'DevToolsActivePort');
      const deadline = Date.now() + 12000;
      let port;
      while (!port && Date.now() < deadline) {
        if (fs.existsSync(portFile)) port = Number((await fsp.readFile(portFile, 'utf8')).split('\n')[0]);
        if (!port) await delay(100);
      }
      if (!port) throw new Error('Chromium did not open a DevTools endpoint');
      const targets = await waitForHttp(`http://127.0.0.1:${port}/json/list`);
      const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
      cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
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
      if (renderer !== 'NO_GL') {
        console.log(`[video] Chromium WebGL backend (${backend.name}): ${renderer}`);
        return { chrome, cdp, backend: backend.name };
      }
    } catch (error) {
      console.warn(`[video] Chromium ${backend.name}: ${error.message}`);
    }
    cdp?.close();
    if (!chrome.killed) chrome.kill('SIGTERM');
    await delay(300);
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
    let cursor = ch.startSec;
    const chunks = ch.narration.match(/[^.!?]+[.!?]*/g).map((sentence) => sentence.trim());
    const words = spokenWords(ch.narration);
    const spokenSec = ch.endSec - ch.startSec - CHAPTER_BREATHING_SEC;
    for (const [index, sentence] of chunks.entries()) {
      const end = cursor + spokenSec * spokenWords(sentence) / words;
      const lines = sentence.split(/\s+/).reduce((lines, word) => {
        const line = lines.at(-1);
        if (!line || line.length + 1 + word.length > 66) lines.push(word);
        else lines[lines.length - 1] = `${line} ${word}`;
        return lines;
      }, []);
      vttLines.push(`${ch.id}.${index + 1}`, `${fmtVttTime(cursor)} --> ${fmtVttTime(end)}`, ...lines, '');
      cursor = end;
    }
  }
  fs.writeFileSync(path.join(ASSETS_DIR, 'aegis-qnx-demo.vtt'), vttLines.join('\n'), 'utf8');

  const totalDur = CHAPTERS.at(-1).endSec;
  const totalLabel = fmtVttTime(totalDur).slice(3, 8);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AegisQNX Demo Teleprompter (${totalLabel})</title>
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
      <span class="clock" id="clock">00:00.0 / ${totalLabel}</span>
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
      document.getElementById('clock').textContent = m + ':' + s + ' / ${totalLabel}';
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
    throw new Error('Missing docs/index.html. Run "npm run build:pages" first');
  }
  verifyChapters();
  await fsp.mkdir(ASSETS_DIR, { recursive: true });
  await fsp.rm(FRAMES_DIR, { recursive: true, force: true });
  await fsp.mkdir(FRAMES_DIR, { recursive: true });

  writeVttAndTeleprompter();

  const { server, port } = await startDocsServer();
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aegis-chr-video-'));
  const baseUrl = `http://127.0.0.1:${port}`;
  let chrome = null;
  let cdp = null;

  try {
    const launched = await launchChromiumWithGpu(profileDir);
    chrome = launched.chrome;
    cdp = launched.cdp;

    await cdp.call('Page.enable');
    await cdp.call('Runtime.enable');
    await cdp.call('Page.bringToFront');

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

      const startSec = performance.now() / 1000;
      const endAtMs = Date.now() + durationSec * 1000;
      if (choreo) {
        // A paused WebGL page can skip screencast updates during DOM-only interactions.
        // Explicit screenshots keep the tour, policy switches and packet selection on film.
        const sample = async () => {
          do {
            const file = path.join(FRAMES_DIR, `f-${String(frameIdx++).padStart(5, '0')}-${tagName}.jpg`);
            const ts = performance.now() / 1000;
            await captureJpeg(tab, file);
            captured.push({ file, ts });
            if (Date.now() < endAtMs) await delay(100);
          } while (Date.now() < endAtMs);
        };
        const results = await Promise.allSettled([sample(), choreo()]);
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
      } else {
        tab.on('Page.screencastFrame', onFrame);
        await tab.call('Page.startScreencast', {
          format: 'jpeg',
          quality: 92,
          maxWidth: 1920,
          maxHeight: 1080,
          everyNthFrame: 1,
        });
        try {
          const remaining = endAtMs - Date.now();
          if (remaining > 0) await delay(remaining);
        } finally {
          await tab.call('Page.stopScreencast');
          tab.off('Page.screencastFrame', onFrame);
          await Promise.all(writes);
        }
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

    const cockpit = (params = {}) => `${baseUrl}/index.html?${new URLSearchParams(params)}`;
    const chaos = { scenario: 'chaos_storm', paused: '1' };
    const chapter = async (index, capture) => {
      const spec = CHAPTERS[index];
      const firstFrame = manifest.length;
      await capture(spec);
      const duration = manifest.slice(firstFrame).reduce((sum, item) => sum + item.dur, 0);
      if (Math.abs(duration - (spec.endSec - spec.startSec)) > 0.001) {
        throw new Error(`Chapter ${spec.id} footage totals ${duration}s`);
      }
    };
    const shot = async (url, spec, message, duration, name, options) => {
      const tab = cdp;
      await openReady(tab, url);
      if (message) await setBroadcastLowerThird(tab, spec, message);
      await recordSegment(tab, duration, name, options?.(tab));
    };

    await chapter(0, async (spec) => {
      await shot(cockpit({ trace: '0' }), spec, 'Two C11 architectures · One highway cut-in', 10, 'ch1-highway');
      await shot(cockpit({ ...chaos, tick: '26', trace: '0', camera: 'wheel' }),
        spec, 'Wheel & Brake Detail · Cross-drilled rotors and active emergency braking', 9, 'ch1-wheel');
      await shot(cockpit({ ...chaos, tick: '26', trace: '0' }), spec,
        'Judge Tour · Five guided stops', 5, 'ch1-tour', (tab) => ({
          choreo: async () => {
            await delay(500);
            await click(tab, '.judge-tour-trigger');
            await expect(tab, `document.querySelector('.judge-tour-step')?.textContent.includes('1/5')`, 'tour step one');
            await delay(1800);
            await click(tab, '.judge-tour-next');
            await expect(tab, `document.querySelector('.judge-tour-step')?.textContent.includes('2/5')`, 'tour step two');
          },
        }));
    });

    await chapter(1, async (spec) => {
      const rogue = { scenario: 'rogue_motor', paused: '1', trace: '0' };
      await shot(cockpit({ ...rogue, tick: '74' }), spec,
        'Verified QNX capture · Motor returns EPERM · 12.65 m clearance', 6, 'ch2-verified');
      await shot(cockpit({ ...chaos, tick: '32', trace: '1', traceView: 'policy', traceLayout: 'split' }),
        spec, 'Browser Sandbox · Shipped default-deny allow-list', 16, 'ch2-policy', (tab) => ({
          choreo: async () => {
            await delay(1100);
            await click(tab, '[data-rule-id="deny_ivi_motor_write"]');
            await expect(tab, `document.querySelector('.policy-verdict-label')?.textContent.includes('VIOLATED') &&
              document.querySelector('.policy-vehicle')?.textContent.includes('35 mph') &&
              [...document.querySelectorAll('.pct-mono')].some(cell => cell.textContent.includes('73 mph impact'))`,
              'simulated isolated and monolithic impacts');
            await setBroadcastLowerThird(tab, spec, 'Browser Sandbox · Privilege violated · 35 mph isolated / 73 mph monolithic impact');
            await delay(3300);
            await click(tab, '.policy-run-btn');
            await expect(tab, `document.querySelector('.policy-run-status')?.textContent.includes('Policy experiment running')`, 'sandbox trial');
            await expect(tab, `document.querySelector('.telemetry-rail.right')?.textContent.includes('+350')`,
              'simulated torque reached the motor', 10000);
            await expect(tab, `document.querySelector('.phase-pill')?.textContent.includes('COLLIDED')`,
              'sandbox collision', 10000);
            await delay(1400);
            await click(tab, '.policy-actions button[title^="Restore the shipped"]');
            await expect(tab, `document.querySelector('.policy-verdict-label')?.textContent.includes('4/4')`, 'restored default policy');
            await setBroadcastLowerThird(tab, spec, 'Browser Sandbox · Shipped protections restored');
          },
        }));
      await shot(cockpit({ ...rogue, tick: '74' }), spec,
        'Verified QNX capture · 12.65 m clearance with the immutable policy', 6, 'ch2-restored');
    });

    await chapter(2, async (spec) => {
      await shot(cockpit({ ...chaos, tick: '19', xray: '1', trace: '0' }), spec,
        'Verified Chaos Storm · Five ECU cards above the LiDAR', 13, 'ch3-xray', (tab) => ({
          collectGif: true,
          choreo: async () => {
            await delay(1200);
            await click(tab, 'button[aria-label="Play simulation"]');
            await expect(tab, `document.querySelector('.timeline-tick')?.textContent.trim() === 'T75'`, 'end of Chaos Storm');
            await setBroadcastLowerThird(tab, spec, 'Verified Chaos Storm · Watchdog hold and recovery · 12.76 m clearance');
          },
        }));
      await shot(cockpit({ ...chaos, tick: '7', xray: '1', traceView: 'sched', traceSource: 'fused', traceLayout: 'split' }),
        spec, 'T1 to T75 · 7 demotions (10 → 2) · 7 replenishments (2 → 10)', 15, 'ch3-curves', (tab) => ({
          choreo: async () => {
            for (const tick of [21, 25, 43, 74]) {
              await delay(2400);
              await scrubTick(tab, tick);
              await expect(tab, `document.querySelector('.timeline-tick')?.textContent.trim() === 'T${tick + 1}'`, `curve cursor at T${tick + 1}`);
            }
          },
        }));
    });

    const forensics = cockpit({ ...chaos, tick: '75', traceSource: 'fused', traceLayout: 'full', traceView: 'copilot' });
    await chapter(3, async (spec) => {
      await shot(cockpit({ ...chaos, tick: '22', traceSource: 'fused', traceLayout: 'full' }),
        spec, '50,661 Fused packets · 118,415 raw kernel events', 10, 'ch4-dissector', (tab) => ({
          choreo: async () => {
            await delay(1100);
            await evaluate(tab, `(() => {
              const input = document.querySelector('.ws-filter-input');
              input.focus();
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input,
                'err == EPERM || err == ESRCH || op contains SHM_OPEN');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.blur();
            })()`);
            await expect(tab, `[...document.querySelectorAll('tr.ws-pkt-row')].some(row => /SHM_OPEN_HANDLE_DENY|AEGIS_SHM_HIJACK_DENIED/.test(row.textContent))`, 'filtered SHM denial');
            await evaluate(tab, `[...document.querySelectorAll('tr.ws-pkt-row')]
              .find(row => /SHM_OPEN_HANDLE_DENY|AEGIS_SHM_HIJACK_DENIED/.test(row.textContent)).click()`);
            await delay(2400);
            await evaluate(tab, `[...document.querySelectorAll('tr.ws-pkt-row')]
              .find(row => row.textContent.includes('DCMD_AEGIS_SET_TORQUE') && row.textContent.includes('EPERM')).click()`);
            await expect(tab, `Boolean(document.querySelector('.ws-field-row.clickable'))`, 'decoded motor command');
            await click(tab, '.ws-field-row.clickable');
          },
        }));
      await shot(forensics, spec, '34 discovered processes · #2385 · T7 demotion · #470 · T5 replenishment',
        13, 'ch4-copilot', (tab) => ({
          choreo: async () => {
            await expect(tab, `[...document.querySelectorAll('.copilot-chain-item')].some(item =>
                item.querySelector('.ws-pkt-cite')?.textContent.trim() === '#2385 · T7' &&
                /replenishment restored prio 2 -> 10 at #470, T5/.test(item.textContent)) &&
              document.querySelector('.discovery-stats b')?.textContent === '34'`, 'verified scheduling citations and process discovery');
            await click(tab, '.copilot-prompt-row button:last-child');
            await expect(tab, `document.querySelector('.copilot-answer-text')?.textContent.includes('#470, T5')`,
              'offline scheduling answer with the replenishment citation');
            await delay(8000);
            await evaluate(tab, `[...document.querySelectorAll('.copilot-chain-item .ws-pkt-cite')]
              .find(button => button.textContent.includes('#2385')).click()`);
            await expect(tab, `document.querySelector('.ws-pkt-row.selected .col-no')?.textContent === '2385'`, 'citation jump to packet 2385');
          },
        }));
      await openReady(cdp, forensics);
      await setBroadcastLowerThird(cdp, spec, 'Import a synthetic generic .kev fixture');
      const pointer = await showPointer(cdp, '.discovery-generic-btn');
      await addStill(cdp, 0.9, 'ch4-generic-hover');
      await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...pointer });
      await evaluate(cdp, `document.getElementById('aegis-demo-pointer').style.scale = '0.65'`);
      await addStill(cdp, 0.3, 'ch4-generic-click');
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...pointer });
      await expect(cdp, `(() => {
        const discovery = document.querySelector('.discovery-card');
        const names = ['sensor_hub', 'nav_daemon', 'rogue_app', 'log_sink', 'watchdogd'];
        const edges = discovery?.querySelector('.discovery-grid')?.innerText ?? '';
        const prompts = [...document.querySelectorAll('.copilot-prompt-row button')].map(button => button.innerText);
        return discovery?.querySelector('.verified-badge')?.textContent === 'IMPORTED TRACE' &&
          names.every(name => edges.includes(name)) && prompts.length === 5 &&
          ['sensor_hub', 'nav_daemon', 'rogue_app', 'log_sink'].every(name => prompts.some(prompt => prompt.includes(name)));
      })()`, 'imported .kev topology and five trace-derived prompts', 20000);
      await evaluate(cdp, `document.getElementById('aegis-demo-pointer')?.remove()`);
      await setBroadcastLowerThird(cdp, spec, 'Synthetic generic .kev fixture · Imported topology and trace-derived prompts');
      await addStill(cdp, 6.8, 'ch4-generic-imported');
    });

    await chapter(4, async (spec) => {
      const proof = cockpit({ ...chaos, tick: '22', traceLayout: 'full', traceView: 'proof' });
      await openReady(cdp, proof);
      await expect(cdp, `document.querySelectorAll('.ws-proof-col').length === 3 &&
        getComputedStyle(document.querySelector('.ws-proof-grid')).gridTemplateColumns.split(' ').length === 3`,
        'three-column Target & Proof');
      await setBroadcastLowerThird(cdp, spec, 'Immutable policy e98c034c · 14 verified files · Two build targets');
      await addStill(cdp, process.env.AEGIS_DEMO_LIVE_URL ? 7 : 11, 'ch5-proof');
      if (process.env.AEGIS_DEMO_LIVE_URL) {
        const live = new URL('/?trace=0', process.env.AEGIS_DEMO_LIVE_URL).href;
        await openReady(cdp, live);
        await expect(cdp, `document.querySelector('.target-status-pill')?.textContent.includes('Live QNX 8.0')`,
            'live QNX session (boot the guest before recording)', 20000);
        await setBroadcastLowerThird(cdp, spec, 'Live QNX 8.0.0 guest · Continuous native C11 execution');
        await recordSegment(cdp, 4, 'ch5-native');
      }
      await openReady(cdp, `${baseUrl}/codelab/index.html`);
      await evaluate(cdp, `document.documentElement.style.zoom = '1.2'`);
      for (const [step, command, name] of [
        [2, './scripts/build-qnx.sh --check-aarch64', 'ch5-codelab-build'],
        [3, 'secpol -Q', 'ch5-codelab-policy'],
      ]) {
        const hash = `#step-${step}`;
        await click(cdp, `a.nav-step[href="${hash}"]`);
        await expect(cdp, `(() => {
          const code = document.querySelector('${hash} pre');
          const box = code?.getBoundingClientRect();
          return document.querySelectorAll('.nav-step').length === 6 &&
            document.querySelector('.nav-step.active')?.hash === '${hash}' &&
            code?.textContent.includes(${JSON.stringify(command)}) &&
            box.top >= document.querySelector('header').getBoundingClientRect().bottom && box.bottom <= innerHeight;
        })()`, `visible Codelab step ${step} command`);
        await addStill(cdp, 5, name);
      }
      await evaluate(cdp, `document.documentElement.style.zoom = ''`);

      await evaluate(cdp, `(() => {
        document.body.innerHTML = \`
          <main style="width:1280px;max-width:90vw;margin:0;text-align:center">
            <div style="font:700 20px monospace;letter-spacing:.14em;color:#78efd9">QNX 8.0 · AUTOMOTIVE FAULT ISOLATION</div>
            <h1 style="font:750 114px/1 system-ui;letter-spacing:-.07em;margin:23px 0 25px">AegisQNX</h1>
            <p style="font:400 30px/1.5 system-ui;color:#c8d7e8;margin:0 0 52px">Follow a fault from the road to the packet.</p>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:18px;text-align:left">
              <div style="padding:22px 25px;border-radius:12px;border:1px solid #416a71;background:#102630">
                <strong style="display:block;color:#78efd9;font-size:22px;margin-bottom:6px">OPEN THE COCKPIT</strong>pauljones0.github.io/aegis-qnx/
              </div>
              <div style="padding:22px 25px;border-radius:12px;border:1px solid #416a71;background:#102630">
                <strong style="display:block;color:#78efd9;font-size:22px;margin-bottom:6px">BUILD THE QNX TARGET</strong>pauljones0.github.io/aegis-qnx/codelab/
              </div>
            </div>
            <p style="font:500 19px system-ui;color:#aebdd0;margin:34px 0 0">Paul Jones · @pauljones0</p>
          </main>\`;
        document.body.style.cssText = 'margin:0;display:grid;place-items:center;height:100vh;background:radial-gradient(ellipse at 50% 40%,#1a3851,#080f1c 68%);color:#f2f7fc;font:400 22px system-ui';
        window.scrollTo(0, 0);
      })()`);
      await delay(180);
      await addStill(cdp, 6, 'ch5-end');
    });

    cdp.close();
    cdp = null;
    if (!chrome.killed) chrome.kill('SIGTERM');

    // Write ffmpeg concat file + repeat last frame cleanly for exact duration
    const concatLines = [];
    for (const item of manifest) {
      concatLines.push(`file '${item.file.replace(/'/g, "'\\''")}'`);
      concatLines.push('option framerate 1000', `duration ${item.dur.toFixed(4)}`);
    }
    concatLines.push(`file '${manifest.at(-1).file.replace(/'/g, "'\\''")}'`);
    concatLines.push('option framerate 1000');
    const concatPath = path.join(FRAMES_DIR, 'frames.txt');
    await fsp.writeFile(concatPath, concatLines.join('\n'), 'utf8');

    const totalDurationSec = manifest.reduce((acc, m) => acc + m.dur, 0);
    const mp4Path = path.join(ASSETS_DIR, 'aegis-qnx-demo.mp4');
    const gifPath = path.join(ASSETS_DIR, 'aegis-qnx-demo.gif');

    // Convert the full-range JPEGs to limited-range video and leave an AAC track for the optional voiceover.
    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-y',
        '-loglevel', 'warning',
        '-filter_threads', '2',
        '-threads', '2',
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
        '-i',
        path.join(ASSETS_DIR, 'aegis-qnx-demo.vtt'),
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-map', '2:s:0',
        '-c:s', 'mov_text',
        '-metadata:s:s:0', 'language=eng',
        '-disposition:s:0', '0',
        '-vf',
        'fps=30,scale=1920:1080:flags=lanczos:out_range=tv,format=yuv420p',
        '-color_range',
        'tv',
        '-c:v',
        'libx264',
        '-threads', '4',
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
        '-t',
        totalDurationSec.toFixed(3),
        '-movflags',
        '+faststart',
        mp4Path,
      ],
      { stdio: 'pipe' },
    );

    const pixelFormat = execFileSync('/usr/bin/ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt', '-of', 'csv=p=0', mp4Path,
    ], { encoding: 'utf8' }).trim();
    if (pixelFormat !== 'yuv420p') throw new Error(`Expected yuv420p master, got ${pixelFormat}`);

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
      `[video] Built 1080p@30fps ${path.relative(ROOT, mp4Path)} (${(mp4Stat.size / 1024 / 1024).toFixed(2)} MB, ${totalDurationSec.toFixed(1)}s) & ${path.relative(ROOT, gifPath)} (${(gifStat.size / 1024).toFixed(0)} KB)`,
    );
  } finally {
    if (cdp) cdp.close();
    if (chrome && !chrome.killed) chrome.kill('SIGTERM');
    await delay(400);
    server.close();
    await fsp.rm(FRAMES_DIR, { recursive: true, force: true });
    await fsp.rm(profileDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[video] FAILED:', err);
  process.exit(1);
});
