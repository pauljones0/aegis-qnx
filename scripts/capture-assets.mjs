#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'assets');
const QA_DIR = path.join(ROOT, '.run', 'qa-screens');
const FRAMES_DIR = path.join(ROOT, '.run', 'demo-frames');
const CHROME_USER_DATA = '/tmp/aegis-chr-cap';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttpOk(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Wait for server startup
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false });
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.exceptions = [];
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
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        if (msg.params?.type === 'error') {
          const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
          this.consoleErrors.push(text);
        }
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          'Unknown exception';
        this.exceptions.push(desc);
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
      }, 30000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

async function openUrlReady(cdp, url, width, height) {
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url });
  await delay(500);

  const expectedTick = new URL(url).searchParams.get('tick');

  // Wait until frames loaded + split WebGL canvas sized + exact target tick settled
  const deadline = Date.now() + 20000;
  let lastState = null;
  while (Date.now() < deadline) {
    const res = await cdp.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        if (document.readyState !== 'complete') return { ok: false, reason: 'loading' };
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const readyCanvas = canvases.length >= 1 && canvases.every((c) => c.width > 400 && c.height > 200);
        const tickEl = document.querySelector('.scrubber-row .mono');
        const tickText = tickEl ? (tickEl.textContent || '').trim() : '';
        const expected = ${expectedTick ? JSON.stringify(`T${expectedTick}`) : 'null'};
        const tickMatch = expected ? tickText === expected : /T\\d+/.test(tickText);
        const hasProcs = document.querySelectorAll('table.proc-table tbody tr').length >= 5;
        if (!readyCanvas || !tickMatch || !hasProcs) {
          return {
            ok: false,
            canvasCount: canvases.length,
            canvases: canvases.map((c) => [c.width, c.height]),
            tickText,
            expected,
            hasProcs,
          };
        }
        const header = document.querySelector('.top-bar');
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
        const headerOverflow = header ? header.scrollWidth > header.clientWidth + 2 : false;
        const ipcStrip = document.querySelector('.ipc-strip');
        const ipcOverflow = ipcStrip ? ipcStrip.scrollWidth > ipcStrip.clientWidth + 2 : false;
        const paneHeaderOverflow = Array.from(document.querySelectorAll('.pane-header-row')).some(
          (el) => el.scrollWidth > el.clientWidth + 2,
        );
        return {
          ok: true,
          overflowX,
          headerOverflow,
          ipcOverflow,
          paneHeaderOverflow,
          tickText,
          canvases: canvases.map((c) => [c.width, c.height]),
        };
      })()`,
    });
    lastState = res?.result?.value;
    if (lastState?.ok) {
      await delay(350);
      return lastState;
    }
    await delay(200);
  }
  throw new Error(
    `Page failed readiness check for ${url}: state=${JSON.stringify(lastState)} errors=${JSON.stringify(cdp.consoleErrors)} exceptions=${JSON.stringify(cdp.exceptions)}`,
  );
}

async function capturePng(cdp, outPath) {
  const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await fsp.writeFile(outPath, Buffer.from(data, 'base64'));
}

async function scrubToIndex(cdp, idx) {
  await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const input = document.querySelector('input.scrubber-range');
      if (!input) throw new Error('Missing input.scrubber-range');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '${idx}');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  });
  await delay(95);
}

async function main() {
  await fsp.mkdir(ASSETS_DIR, { recursive: true });
  await fsp.mkdir(QA_DIR, { recursive: true });
  await fsp.rm(FRAMES_DIR, { recursive: true, force: true });
  await fsp.mkdir(FRAMES_DIR, { recursive: true });
  await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
  await fsp.mkdir(CHROME_USER_DATA, { recursive: true });

  const appPort = 4179;
  const cdpPort = 9231;
  const baseUrl = `http://127.0.0.1:${appPort}`;

  const bridge = spawn(
    process.execPath,
    ['server/bridge.mjs', '--serve-dist', '--port', String(appPort)],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let chrome = null;
  let cdp = null;

  try {
    await waitForHttpOk(`${baseUrl}/api/health`);
    console.log('[capture] Bridge server online on port', appPort);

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
        '--window-size=1440,900',
        'about:blank',
      ],
      {
        env: { ...process.env, TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    await waitForHttpOk(`http://127.0.0.1:${cdpPort}/json/list`);
    const targetsRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Could not find Chromium CDP page target');
    }

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.call('Page.enable');
    await cdp.call('Runtime.enable');

    // 1. Hero 1440x900 PNGs for README & Devpost
    const heroShots = [
      {
        file: path.join(ASSETS_DIR, 'hero-chaos-storm.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1`,
        w: 1440,
        h: 900,
      },
      {
        file: path.join(ASSETS_DIR, 'hero-watchdog-hold.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1`,
        w: 1440,
        h: 900,
      },
      {
        file: path.join(ASSETS_DIR, 'hero-eperm-block.png'),
        url: `${baseUrl}/?scenario=rogue_brake&tick=75&paused=1`,
        w: 1440,
        h: 900,
      },
      {
        file: path.join(ASSETS_DIR, 'hero-evidence.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&evidence=1`,
        w: 1440,
        h: 900,
      },
    ];

    for (const shot of heroShots) {
      const check = await openUrlReady(cdp, shot.url, shot.w, shot.h);
      if (check.overflowX || check.headerOverflow || check.ipcOverflow || check.paneHeaderOverflow) {
        throw new Error(
          `Layout overflow detected at ${shot.w}x${shot.h} on ${shot.url}: ${JSON.stringify(check)}`,
        );
      }
      await capturePng(cdp, shot.file);
      console.log(
        `[capture] Wrote ${path.relative(ROOT, shot.file)} (${check.tickText}, headerOverflow=${check.headerOverflow}, ipcOverflow=${check.ipcOverflow}, paneHeaderOverflow=${check.paneHeaderOverflow})`,
      );
    }

    // 2. Multi-viewport QA screenshots (1280x800, 1440x900, 1920x1080) & Studio Close-Ups
    const qaShots = [
      { name: 'closeup-ego.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&inspect=ego`, w: 1440, h: 900 },
      { name: 'closeup-suv.png', url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&inspect=suv`, w: 1440, h: 900 },
      { name: '1280x800-chaos-storm.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1`, w: 1280, h: 800 },
      { name: '1280x800-rogue-brake.png', url: `${baseUrl}/?scenario=rogue_brake&tick=75&paused=1`, w: 1280, h: 800 },
      { name: '1280x800-evidence.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&evidence=1`, w: 1280, h: 800 },
      { name: '1920x1080-chaos-storm.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1`, w: 1920, h: 1080 },
      { name: '1920x1080-rogue-brake.png', url: `${baseUrl}/?scenario=rogue_brake&tick=75&paused=1`, w: 1920, h: 1080 },
    ];
    for (const shot of qaShots) {
      const check = await openUrlReady(cdp, shot.url, shot.w, shot.h);
      if (check.overflowX || check.headerOverflow || check.ipcOverflow || check.paneHeaderOverflow) {
        throw new Error(
          `Layout overflow detected at ${shot.w}x${shot.h} on ${shot.url}: ${JSON.stringify(check)}`,
        );
      }
      await capturePng(cdp, path.join(QA_DIR, shot.name));
      console.log(
        `[qa] Wrote .run/qa-screens/${shot.name} (${check.tickText}, headerOverflow=${check.headerOverflow}, ipcOverflow=${check.ipcOverflow}, paneHeaderOverflow=${check.paneHeaderOverflow})`,
      );
    }

    // 3. Animated Chaos Storm MP4 + GIF (1280x720)
    await openUrlReady(cdp, `${baseUrl}/?scenario=chaos_storm&tick=1&paused=1`, 1280, 720);
    let frameNum = 0;
    const indices = [];
    for (let i = 0; i <= 74; i += 2) indices.push(i);
    // Hold key moments & end state briefly for readability
    for (const idx of indices) {
      await scrubToIndex(cdp, idx);
      const fname = path.join(FRAMES_DIR, `frame-${String(frameNum++).padStart(3, '0')}.png`);
      await capturePng(cdp, fname);
    }
    const lastFrame = path.join(FRAMES_DIR, `frame-${String(frameNum - 1).padStart(3, '0')}.png`);
    for (let k = 0; k < 10; k += 1) {
      const fname = path.join(FRAMES_DIR, `frame-${String(frameNum++).padStart(3, '0')}.png`);
      await fsp.copyFile(lastFrame, fname);
    }

    const mp4Path = path.join(ASSETS_DIR, 'aegis-qnx-demo.mp4');
    const gifPath = path.join(ASSETS_DIR, 'aegis-qnx-demo.gif');

    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-y',
        '-framerate',
        '10',
        '-i',
        path.join(FRAMES_DIR, 'frame-%03d.png'),
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        mp4Path,
      ],
      { stdio: 'pipe' },
    );

    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-y',
        '-framerate',
        '10',
        '-i',
        path.join(FRAMES_DIR, 'frame-%03d.png'),
        '-vf',
        'fps=10,scale=960:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer',
        '-loop',
        '0',
        gifPath,
      ],
      { stdio: 'pipe' },
    );

    const mp4Stat = fs.statSync(mp4Path);
    const gifStat = fs.statSync(gifPath);
    console.log(
      `[capture] Built demo MP4 (${(mp4Stat.size / 1024).toFixed(1)} KB) & GIF (${(gifStat.size / 1024 / 1024).toFixed(2)} MB)`,
    );

    if (cdp.consoleErrors.length > 0 || cdp.exceptions.length > 0) {
      throw new Error(
        `Browser runtime errors detected!\nConsole errors: ${JSON.stringify(cdp.consoleErrors)}\nExceptions: ${JSON.stringify(cdp.exceptions)}`,
      );
    }
    console.log('[capture] 0 console errors, 0 uncaught exceptions across all viewports.');
  } finally {
    if (cdp) cdp.close();
    if (chrome && !chrome.killed) chrome.kill('SIGTERM');
    if (bridge && !bridge.killed) bridge.kill('SIGTERM');
    await delay(400);
    await fsp.rm(FRAMES_DIR, { recursive: true, force: true });
    await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[capture] FAILED:', err);
  process.exit(1);
});
