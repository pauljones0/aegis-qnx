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
      }, 60000);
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

  const parsedUrl = new URL(url);
  const expectedTick = parsedUrl.searchParams.get('tick');
  const expectEvidence = parsedUrl.searchParams.get('evidence') === '1' || parsedUrl.searchParams.get('trace') === '1';
  const expectedTraceView = parsedUrl.searchParams.get('traceView') || 'packets';
  const expectXray = parsedUrl.searchParams.get('xray') === '1';

  // Wait until GLB models loaded + split WebGL canvas sized + exact target tick & trace view settled
  const deadline = Date.now() + 25000;
  let lastState = null;
  while (Date.now() < deadline) {
    const res = await cdp.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        if (document.readyState !== 'complete') return { ok: false, reason: 'loading' };
        const modelsLoaded = Boolean(window.__aegisModelsLoaded);
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const readyCanvas = canvases.length >= 1 && canvases.every((c) => c.width > 400 && c.height > 200);
        const tickEl = document.querySelector('.timeline-tick');
        const tickText = tickEl ? (tickEl.textContent || '').trim() : '';
        const expected = ${expectedTick ? JSON.stringify(`T${expectedTick}`) : 'null'};
        const tickMatch = expected ? tickText === expected : /T\\d+/.test(tickText);
        const hasScrubber = Boolean(document.querySelector('.floating-scrubber'));
        const tv = ${JSON.stringify(expectedTraceView)};
        const hasWorkbench = Boolean(document.querySelector('.trace-workbench'));
        const hasViewContent =
          tv === 'flow'
            ? Boolean(document.querySelector('.ws-flow-svg'))
            : tv === 'sched'
              ? Boolean(document.querySelector('.ws-sched-svg'))
              : tv === 'proof'
                ? document.querySelectorAll('.digest-row').length >= 5
                : document.querySelectorAll('.ws-pkt-row').length >= 1 &&
                  document.querySelectorAll('.ws-hex-row').length >= 1;
        const hasEvidence = !${expectEvidence} || (hasWorkbench && hasViewContent);
        const hasXray = !${expectXray} || document.querySelectorAll('.xray-sandbox-card').length === 4;
        if (!modelsLoaded || !readyCanvas || !tickMatch || !hasScrubber || !hasEvidence || !hasXray) {
          return {
            ok: false,
            modelsLoaded,
            canvasCount: canvases.length,
            canvases: canvases.map((c) => [c.width, c.height]),
            tickText,
            expected,
            hasScrubber,
            hasEvidence,
            hasXray,
          };
        }
        const header = document.querySelector('.top-header');
        const scrubber = document.querySelector('.floating-scrubber');
        const wbHead = document.querySelector('.trace-wb-head');
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
        const headerOverflow = header ? header.scrollWidth > header.clientWidth + 2 : false;
        const scrubberOverflow = scrubber ? scrubber.scrollWidth > scrubber.clientWidth + 2 : false;
        const wbHeadOverflow = wbHead ? wbHead.scrollWidth > wbHead.clientWidth + 2 : false;
        return {
          ok: true,
          overflowX,
          headerOverflow,
          scrubberOverflow,
          wbHeadOverflow,
          tickText,
          canvases: canvases.map((c) => [c.width, c.height]),
        };
      })()`,
    });
    lastState = res?.result?.value;
    if (lastState?.ok) {
      await delay(380);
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
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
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

    const allConsoleErrors = [];
    const allExceptions = [];

    const captureIsolatedShot = async (url, width, height, outPath) => {
      const created = await cdp.call('Target.createTarget', { url: 'about:blank' });
      const targetId = created?.targetId;
      if (!targetId) throw new Error(`Failed to create CDP tab for ${url}`);
      const tabCdp = new CdpClient(`ws://127.0.0.1:${cdpPort}/devtools/page/${targetId}`);
      try {
        await tabCdp.connect();
        await tabCdp.call('Page.enable');
        await tabCdp.call('Runtime.enable');
        const check = await openUrlReady(tabCdp, url, width, height);
        if (check.overflowX || check.headerOverflow || check.scrubberOverflow || check.wbHeadOverflow) {
          throw new Error(
            `Layout overflow detected at ${width}x${height} on ${url}: ${JSON.stringify(check)}`,
          );
        }
        await capturePng(tabCdp, outPath);
        if (tabCdp.consoleErrors.length) allConsoleErrors.push(...tabCdp.consoleErrors);
        if (tabCdp.exceptions.length) allExceptions.push(...tabCdp.exceptions);
        return check;
      } finally {
        tabCdp.close();
        await cdp.call('Target.closeTarget', { targetId }).catch(() => {});
      }
    };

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
        url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&xray=1`,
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
        url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&evidence=1&traceLayout=full&traceView=packets`,
        w: 1440,
        h: 900,
      },
    ];

    for (const shot of heroShots) {
      const check = await captureIsolatedShot(shot.url, shot.w, shot.h, shot.file);
      console.log(
        `[capture] Wrote ${path.relative(ROOT, shot.file)} (${check.tickText}, headerOverflow=${check.headerOverflow}, scrubberOverflow=${check.scrubberOverflow})`,
      );
    }

    // 2. Multi-viewport QA screenshots (1280x800, 1440x900, 1920x1080) & Studio + Wireshark Modes
    const qaShots = [
      { name: 'closeup-ego.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&inspect=ego`, w: 1440, h: 900 },
      { name: 'closeup-suv.png', url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&inspect=suv`, w: 1440, h: 900 },
      { name: 'tactical-topdown.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&camera=topdown`, w: 1440, h: 900 },
      { name: 'xray-mode.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&xray=1`, w: 1440, h: 900 },
      { name: 'light-studio.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&theme=light`, w: 1440, h: 900 },
      { name: 'wireshark-split.png', url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&trace=1&traceLayout=split&traceView=packets`, w: 1440, h: 900 },
      { name: 'wireshark-flow-graph.png', url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&trace=1&traceLayout=full&traceView=flow`, w: 1440, h: 900 },
      { name: 'wireshark-sched.png', url: `${baseUrl}/?scenario=cpu_flood&tick=45&paused=1&trace=1&traceLayout=full&traceView=sched`, w: 1440, h: 900 },
      { name: 'wireshark-light.png', url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&trace=1&traceLayout=full&traceView=packets&theme=light`, w: 1440, h: 900 },
      { name: '1280x800-wireshark.png', url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&trace=1&traceLayout=full&traceView=packets`, w: 1280, h: 800 },
      { name: '1280x800-chaos-storm.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1`, w: 1280, h: 800 },
      { name: '1920x1080-chaos-storm.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1`, w: 1920, h: 1080 },
    ];
    for (const shot of qaShots) {
      const check = await captureIsolatedShot(shot.url, shot.w, shot.h, path.join(QA_DIR, shot.name));
      console.log(
        `[qa] Wrote .run/qa-screens/${shot.name} (${check.tickText}, headerOverflow=${check.headerOverflow}, scrubberOverflow=${check.scrubberOverflow})`,
      );
    }

    // 3. Animated Chaos Storm MP4 + GIF (1280x720) inside an active fresh tab
    const animCreated = await cdp.call('Target.createTarget', { url: 'about:blank' });
    const animTargetId = animCreated?.targetId;
    if (!animTargetId) throw new Error('Failed to create CDP tab for animation');
    const animCdp = new CdpClient(`ws://127.0.0.1:${cdpPort}/devtools/page/${animTargetId}`);
    let frameNum = 0;
    try {
      await animCdp.connect();
      await animCdp.call('Page.enable');
      await animCdp.call('Runtime.enable');
      await openUrlReady(animCdp, `${baseUrl}/?scenario=chaos_storm&tick=1&paused=1`, 1280, 720);
      const indices = [];
      for (let i = 0; i <= 74; i += 3) indices.push(i);
      for (const idx of indices) {
        await scrubToIndex(animCdp, idx);
        const fname = path.join(FRAMES_DIR, `frame-${String(frameNum++).padStart(3, '0')}.png`);
        await capturePng(animCdp, fname);
      }
      const lastFrame = path.join(FRAMES_DIR, `frame-${String(frameNum - 1).padStart(3, '0')}.png`);
      for (let k = 0; k < 8; k += 1) {
        const fname = path.join(FRAMES_DIR, `frame-${String(frameNum++).padStart(3, '0')}.png`);
        await fsp.copyFile(lastFrame, fname);
      }
      if (animCdp.consoleErrors.length) allConsoleErrors.push(...animCdp.consoleErrors);
      if (animCdp.exceptions.length) allExceptions.push(...animCdp.exceptions);
    } finally {
      animCdp.close();
      await cdp.call('Target.closeTarget', { targetId: animTargetId }).catch(() => {});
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

    if (allConsoleErrors.length || cdp.consoleErrors.length || allExceptions.length || cdp.exceptions.length) {
      throw new Error(
        `Browser runtime errors detected!\nConsole errors: ${JSON.stringify([...allConsoleErrors, ...cdp.consoleErrors])}\nExceptions: ${JSON.stringify([...allExceptions, ...cdp.exceptions])}`,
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
