/**
 * Demo studio plumbing: static docs server, headless Chromium (GPU WebGL first), a tiny CDP
 * client, and a virtual clock so the real cockpit can be filmed frame-by-frame at an exact 30 fps.
 *
 * The virtual clock replaces performance.now / Date.now / requestAnimationFrame / timers and
 * steps every CSS animation through the Web Animations API. While "live" it follows wall time so
 * the app loads normally; once "stepped", time only moves when the recorder calls
 * window.__studio.advance(ms), so capture speed never changes what is on screen.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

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
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.lua': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export function startStaticServer(rootDir, routes = {}) {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const route = routes[reqPath];
    if (route) {
      if (route.file && !fs.existsSync(route.file)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': route.type || 'application/octet-stream', 'Cache-Control': 'no-store' });
      if (route.file) fs.createReadStream(route.file).pipe(res);
      else res.end(route.body);
      return;
    }
    let fsPath = path.join(rootDir, decodeURIComponent(reqPath === '/' ? '/index.html' : reqPath));
    if (reqPath.endsWith('/') || (fs.existsSync(fsPath) && fs.statSync(fsPath).isDirectory())) {
      fsPath = path.join(fsPath, 'index.html');
    }
    if (!fsPath.startsWith(rootDir) || !fs.existsSync(fsPath) || fs.statSync(fsPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fsPath).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(fsPath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function waitForJson(url, timeoutMs = 15000) {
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

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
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
        if (this.pending.delete(id)) reject(new Error(`CDP timeout calling ${method}`));
      }, 120000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const response = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    }
    return response.result?.value;
  }
  async waitFor(expression, label, timeoutMs = 20000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await this.evaluate(expression)) return;
      await delay(120);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }
  close() {
    this.ws.close();
  }
}

export async function launchChromium(profileDir, { width = 1920, height = 1080 } = {}) {
  const backends = [
    { name: 'angle-gl-egl', flags: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-webgl', '--ignore-gpu-blocklist'] },
    { name: 'angle-vulkan', flags: ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--enable-webgl', '--ignore-gpu-blocklist'] },
    { name: 'swiftshader', flags: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] },
  ];
  for (const backend of backends) {
    await fsp.rm(profileDir, { recursive: true, force: true });
    await fsp.mkdir(profileDir, { recursive: true });
    const chrome = spawn('/usr/bin/chromium', [
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      '--disable-extensions',
      '--headless=new',
      '--workers=1',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--hide-scrollbars',
      '--force-color-profile=srgb',
      '--font-render-hinting=none',
      `--window-size=${width},${height}`,
      ...backend.flags,
      'about:blank',
    ], { env: { ...process.env, TMPDIR: '/tmp' }, stdio: ['ignore', 'pipe', 'pipe'] });
    chrome.stderr.resume();
    chrome.stdout.resume();
    let cdp;
    try {
      const portFile = path.join(profileDir, 'DevToolsActivePort');
      const deadline = Date.now() + 15000;
      let port;
      while (!port && Date.now() < deadline) {
        if (fs.existsSync(portFile)) port = Number((await fsp.readFile(portFile, 'utf8')).split('\n')[0]);
        if (!port) await delay(100);
      }
      if (!port) throw new Error('Chromium did not open a DevTools endpoint');
      const targets = await waitForJson(`http://127.0.0.1:${port}/json/list`);
      const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
      cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
      await cdp.connect();
      const renderer = String(await cdp.evaluate(`(() => {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        if (!gl) return 'NO_GL';
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      })()`) || 'NO_GL');
      if (renderer !== 'NO_GL') {
        console.log(`[studio] Chromium WebGL backend (${backend.name}): ${renderer}`);
        await cdp.call('Page.enable');
        await cdp.call('Runtime.enable');
        await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true });
        await cdp.call('Page.bringToFront');
        await cdp.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        return { chrome, cdp, backend: backend.name, renderer };
      }
    } catch (error) {
      console.warn(`[studio] Chromium ${backend.name}: ${error.message}`);
    }
    cdp?.close();
    if (!chrome.killed) chrome.kill('SIGTERM');
    await delay(300);
  }
  throw new Error('Failed to launch headless Chromium with WebGL');
}

/** Injected before any page script runs. */
export const VIRTUAL_CLOCK_SHIM = String.raw`(() => {
  if (window.__studio) return;
  const realNow = performance.now.bind(performance);
  const realDateNow = Date.now.bind(Date);
  const realST = window.setTimeout.bind(window);
  // Fixed wall clock (2026-12-01T00:00Z) so seeds derived from Date.now() replay identically.
  const epochOffset = 1796083200000 - realNow();
  let vnow = realNow();
  let stepped = false;
  let seq = 1;
  const timers = new Map();
  let rafQueue = new Map();
  const studio = {
    get now() { return vnow; },
    get stepped() { return stepped; },
    frames: 0,
  };
  performance.now = () => vnow;
  Date.now = () => Math.floor(epochOffset + vnow);
  const OrigDate = Date;
  window.setTimeout = (fn, ms = 0, ...args) => {
    const id = seq++;
    timers.set(id, { due: vnow + Math.max(0, Number(ms) || 0), fn, args, every: 0, order: id });
    return id;
  };
  window.setInterval = (fn, ms = 0, ...args) => {
    const id = seq++;
    const every = Math.max(4, Number(ms) || 0);
    timers.set(id, { due: vnow + every, fn, args, every, order: id });
    return id;
  };
  window.clearTimeout = window.clearInterval = (id) => { timers.delete(id); };
  window.requestAnimationFrame = (fn) => { const id = seq++; rafQueue.set(id, fn); return id; };
  window.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  const runTimersUntil = (target) => {
    for (let guard = 0; guard < 5000; guard += 1) {
      let next = null;
      for (const [id, t] of timers) {
        if (t.due <= target && (!next || t.due < next[1].due || (t.due === next[1].due && t.order < next[1].order))) next = [id, t];
      }
      if (!next) break;
      const [id, t] = next;
      vnow = Math.max(vnow, t.due);
      if (t.every) { t.due += t.every; t.order = seq++; } else timers.delete(id);
      try { typeof t.fn === 'function' ? t.fn(...t.args) : (0, eval)(String(t.fn)); } catch (e) { console.error(e); }
    }
    vnow = Math.max(vnow, target);
  };
  const runRaf = () => {
    const q = rafQueue;
    rafQueue = new Map();
    for (const fn of q.values()) {
      try { fn(vnow); } catch (e) { console.error(e); }
    }
  };
  const stepAnimations = (ms) => {
    if (!document.getAnimations) return;
    for (const a of document.getAnimations()) {
      try {
        if (a.playState !== 'paused') a.pause();
        a.currentTime = (Number(a.currentTime) || 0) + ms;
      } catch {}
    }
  };
  studio.advance = (ms) => {
    runTimersUntil(vnow + ms);
    stepAnimations(ms);
    runRaf();
    studio.frames += 1;
    return vnow;
  };
  studio.setStepped = (on) => {
    stepped = Boolean(on);
    if (stepped && document.getAnimations) for (const a of document.getAnimations()) { try { a.pause(); } catch {} }
    if (!stepped && document.getAnimations) for (const a of document.getAnimations()) { try { a.play(); } catch {} }
  };
  const pump = () => {
    if (!stepped) {
      const target = realNow();
      if (target > vnow) {
        runTimersUntil(target);
        runRaf();
      }
    }
    realST(pump, 16);
  };
  realST(pump, 0);
  window.__studio = studio;
})();`;

export async function installVirtualClock(cdp) {
  await cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: VIRTUAL_CLOCK_SHIM });
}

export async function navigate(cdp, url) {
  const loaded = new Promise((resolve) => {
    const fn = () => { cdp.listeners.get('Page.loadEventFired')?.delete(fn); resolve(); };
    cdp.on('Page.loadEventFired', fn);
  });
  await cdp.call('Page.navigate', { url });
  await Promise.race([loaded, delay(20000)]);
}

export async function captureJpeg(cdp, quality = 90) {
  const { data } = await cdp.call('Page.captureScreenshot', { format: 'jpeg', quality, optimizeForSpeed: true });
  return Buffer.from(data, 'base64');
}
