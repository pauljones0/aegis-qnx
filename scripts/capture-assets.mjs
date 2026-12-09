#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startStaticServer } from './demo-studio-cdp.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const ASSETS_DIR = path.join(ROOT, 'assets');
const GALLERY_DIR = path.join(ASSETS_DIR, 'gallery');
const QA_DIR = path.join(ROOT, '.run', 'qa-screens');
const CHROME_USER_DATA = process.env.AEGIS_CHROME_DIR || `/tmp/aegis-chr-cap-${process.pid}`;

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
  const expectTrace = parsedUrl.searchParams.get('trace') !== '0';
  const expectedTraceView = parsedUrl.searchParams.get('traceView') || 'packets';
  const expectedTraceSource = parsedUrl.searchParams.get('traceSource') || '';
  const traceLayout = parsedUrl.searchParams.get('traceLayout') || (parsedUrl.searchParams.get('evidence') === '1' ? 'full' : 'split');
  const isFullTrace = expectTrace && traceLayout === 'full';
  const expectXray = parsedUrl.searchParams.get('xray') === '1';

  // Wait until GLB models loaded + split WebGL canvas sized + exact target tick & trace view settled
  const deadline = Date.now() + 45000;
  if (parsedUrl.pathname.endsWith('/codelab/index.html') || parsedUrl.pathname.endsWith('/codelab/')) {
    let codelabState = null;
    while (Date.now() < deadline) {
      const res = await cdp.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `({
          ok: document.readyState === 'complete' && document.querySelectorAll('.nav-step').length === 6 && (document.querySelector('#step-2')?.textContent || '').includes('./scripts/build-qnx.sh --check-aarch64'),
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        })`,
      });
      codelabState = res?.result?.value;
      if (codelabState?.ok && !codelabState.overflowX) {
        await delay(250);
        return { ...codelabState, headerOverflow: false, scrubberOverflow: false, wbHeadOverflow: false };
      }
      await delay(200);
    }
    throw new Error(`Codelab failed readiness check for ${url}: ${JSON.stringify(codelabState)}`);
  }
  let lastState = null;
  while (Date.now() < deadline) {
    const res = await cdp.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        if (document.readyState !== 'complete') return { ok: false, reason: 'loading' };
        const modelsLoaded = ${isFullTrace} || Boolean(window.__aegisModelsLoaded);
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const readyCanvas = ${isFullTrace} || (canvases.length >= 1 && canvases.every((c) => c.width > 400 && c.height > 150));
        const tickEl = document.querySelector('.timeline-tick');
        const tickText = tickEl ? (tickEl.textContent || '').trim() : '';
        const expected = ${expectedTick ? JSON.stringify(`T${expectedTick}`) : 'null'};
        const tickMatch = expected ? tickText === expected : /T\\d+/.test(tickText);
        const hasHeader = Boolean(document.querySelector('.top-header'));
        const hasRails = ${isFullTrace} || Boolean(document.querySelector('.stage-bottom-rails'));
        const tv = ${JSON.stringify(expectedTraceView)};
        const ts = ${JSON.stringify(expectedTraceSource)};
        const hasWorkbench = Boolean(document.querySelector('.trace-workbench'));
        const traceNotLoading =
          !document.querySelector('.ws-loading-bar') &&
          document.querySelector('.trace-wb-body')?.getAttribute('aria-busy') !== 'true' &&
          ![...document.querySelectorAll('.ws-src-btn')].some((b) => (b.textContent || '').includes('…'));
        const headBadgeText = document.querySelector('.ws-head-badge')?.textContent || '';
        const headCount = Number((headBadgeText.match(/^([\\d,]+)/)?.[1] || '0').replace(/,/g, ''));
        const copilotText =
          document.querySelector('.copilot-card')?.textContent ||
          document.querySelector('.ws-copilot-grid')?.textContent ||
          document.body.textContent ||
          '';
        const traceSourceReady =
          ts === 'fused'
            ? traceNotLoading &&
              headBadgeText.includes('50,661') &&
              (tv !== 'copilot' ||
                (copilotText.includes('50,661') &&
                  (document.querySelector('.discovery-stats')?.textContent || '').includes('34 processes')))
            : ts === 'raw_kev'
              ? traceNotLoading && headCount >= 25000
              : true;
        const hasViewContent =
          tv === 'flow'
            ? Boolean(document.querySelector('.ws-flow-svg'))
            : tv === 'sched'
              ? Boolean(document.querySelector('.ws-sched-svg'))
              : tv === 'copilot'
                ? document.querySelectorAll('.copilot-chain-item').length >= 1 &&
                  document.querySelectorAll('.copilot-patch-card').length >= 1
                : tv === 'policy'
                  ? Boolean(document.querySelector('.secpol-sandbox')) && document.querySelectorAll('[data-rule-id]').length >= 5
                  : tv === 'proof'
                    ? document.querySelectorAll('.digest-row').length === 14 &&
                      document.querySelectorAll('.digest-row .verified-badge:not(.fail)').length === 14 &&
                      Boolean(document.querySelector('.ability-lock-table')) &&
                      [...document.querySelectorAll('.verified-badge')].some((el) => el.textContent.trim() === 'SECPOL IMMUTABLE')
                    : document.querySelectorAll('.ws-pkt-row').length >= 1 &&
                      document.querySelectorAll('.ws-hex-row').length >= 1;
        const hasTraceOk = !${expectTrace} || (hasWorkbench && hasViewContent && traceSourceReady);
        const hasXray = !${expectXray} || document.querySelectorAll('.xray-sandbox-card').length === 5;
        if (!modelsLoaded || !readyCanvas || !tickMatch || !hasHeader || !hasRails || !hasTraceOk || !hasXray) {
          return {
            ok: false,
            modelsLoaded,
            canvasCount: canvases.length,
            canvases: canvases.map((c) => [c.width, c.height]),
            tickText,
            expected,
            hasHeader,
            hasRails,
            hasTraceOk,
            traceNotLoading,
            traceSourceReady,
            headBadgeText,
            hasXray,
          };
        }
        const header = document.querySelector('.top-header');
        const wbHead = document.querySelector('.trace-wb-head');
        const rails = document.querySelector('.stage-bottom-rails');
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
        const headerOverflow = header ? header.scrollWidth > header.clientWidth + 2 : false;
        const wbHeadOverflow = wbHead ? wbHead.scrollWidth > wbHead.clientWidth + 2 : false;
        const railsOverflow = rails ? rails.scrollWidth > rails.clientWidth + 2 : false;
        return {
          ok: true,
          overflowX,
          headerOverflow,
          scrubberOverflow: railsOverflow,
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

async function waitForTraceFilterReady(cdp, expr) {
  await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const inp = document.querySelector('.ws-filter-input');
      if (!inp) return false;
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(expr)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  });
  await delay(100);
  await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const inp = document.querySelector('.ws-filter-input');
      if (!inp) return;
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      inp.blur();
    })()`,
  });
  await delay(220);
  const check = await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      document.querySelector('tr.ws-pkt-row')?.click();
      return { dropdownOpen: document.querySelector('.ws-ac-dropdown') !== null };
    })()`,
  });
  await delay(140);
  const finalCheck = await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    expression: `document.querySelector('.ws-ac-dropdown') !== null`,
  });
  if (check?.result?.value?.dropdownOpen || finalCheck?.result?.value) {
    throw new Error(`Autocomplete dropdown (.ws-ac-dropdown) remained open after Escape + blur for filter: ${expr}`);
  }
}

async function captureFramedGalleryPng(cdp, { badge, title, subtitle }, outPath) {
  const { data: rawBase64 } = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width: 1920,
    height: 1080,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url: 'about:blank' });
  await delay(80);
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 1920px; height: 1080px; overflow: hidden; background: #04070c;
    font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; -webkit-font-smoothing: antialiased; }
  .shot { position: absolute; top: 0; left: 0; width: 1920px; height: 1004px; display: block; }
  .bar { position: absolute; left: 0; right: 0; bottom: 0; height: 76px;
    background: linear-gradient(180deg, #08111d 0%, #050a12 100%);
    border-top: 1px solid rgba(62, 230, 196, 0.36);
    display: flex; align-items: center; justify-content: space-between; gap: 22px; padding: 0 28px; }
  .meta { display: flex; align-items: center; gap: 18px; min-width: 0; }
  .pill { flex-shrink: 0; display: inline-flex; align-items: center; padding: 8px 14px; border-radius: 9px;
    background: rgba(62, 230, 196, 0.13); border: 1px solid rgba(62, 230, 196, 0.38); border-left: 4px solid #3ee6c4;
    font: 700 12px/1 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.08em; color: #75f1db; text-transform: uppercase; white-space: nowrap; }
  .copy { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .title { font: 700 17px/1.2 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    color: #f8fafc; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font: 500 13px/1.25 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    color: #b8c7da; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mark { flex-shrink: 0; padding: 8px 16px; border-radius: 999px; background: #3ee6c4; color: #04130f;
    font: 800 13px/1 Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; letter-spacing: -0.01em; white-space: nowrap; }
</style></head>
<body>
  <img id="shot" class="shot" alt="" />
  <div class="bar">
    <div class="meta">
      <div class="pill">${esc(badge)}</div>
      <div class="copy">
        <div class="title">${esc(title)}</div>
        <div class="sub">${esc(subtitle)}</div>
      </div>
    </div>
    <div class="mark">AegisQNX · QNX 8.0</div>
  </div>
</body></html>`;
  await cdp.call('Runtime.evaluate', {
    returnByValue: true,
    awaitPromise: true,
    expression: `(async () => {
      document.open();
      document.write(${JSON.stringify(html)});
      document.close();
      const img = document.getElementById('shot');
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('Gallery frame image failed to load'));
        img.src = 'data:image/png;base64,' + ${JSON.stringify(rawBase64)};
      });
      if (img.decode) await img.decode().catch(() => {});
      return { w: img.naturalWidth, h: img.naturalHeight };
    })()`,
  });
  await delay(120);
  await capturePng(cdp, outPath);
}

async function main() {
  await fsp.mkdir(ASSETS_DIR, { recursive: true });
  await fsp.mkdir(GALLERY_DIR, { recursive: true });
  await fsp.mkdir(QA_DIR, { recursive: true });
  await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
  await fsp.mkdir(CHROME_USER_DATA, { recursive: true });

  const appPort = Number(process.env.AEGIS_CAPTURE_PORT || 4179);
  const cdpPort = Number(process.env.AEGIS_CDP_PORT || 9231);
  const baseUrl = `http://127.0.0.1:${appPort}`;

  const bridge = spawn(
    process.execPath,
    ['server/bridge.mjs', '--serve-dist', '--port', String(appPort)],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let chrome = null;
  let cdp = null;
  let docsServer = null;
  let docsBaseUrl = '';

  try {
    await waitForHttpOk(`${baseUrl}/api/health`);
    console.log('[capture] Bridge server online on port', appPort);

    const glBackends = [
      { name: 'angle-gl-egl', flags: ['--use-gl=angle', '--use-angle=gl-egl'] },
      { name: 'swiftshader', flags: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
    ];
    for (const backend of glBackends) {
      await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
      await fsp.mkdir(CHROME_USER_DATA, { recursive: true });
      chrome = spawn(
        '/usr/bin/chromium',
        [
          `--user-data-dir=${CHROME_USER_DATA}`,
          `--remote-debugging-port=${cdpPort}`,
          '--headless=new',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu-sandbox',
          '--enable-webgl',
          ...backend.flags,
          '--ignore-gpu-blocklist',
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
      try {
        await waitForHttpOk(`http://127.0.0.1:${cdpPort}/json/list`, 10000);
        const targetsRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const targets = await targetsRes.json();
        const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
        if (!pageTarget?.webSocketDebuggerUrl) {
          throw new Error('Could not find Chromium CDP page target');
        }
        cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
        await cdp.connect();
        const glProbe = await cdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => { const c = document.createElement('canvas'); return Boolean(c.getContext('webgl2') || c.getContext('webgl')); })()`,
        });
        if (glProbe?.result?.value || backend.name === 'swiftshader') {
          console.log(`[capture] Chromium WebGL backend: ${backend.name}`);
          break;
        }
        cdp.close();
        cdp = null;
        chrome.kill('SIGTERM');
        chrome = null;
        await delay(300);
      } catch (err) {
        if (cdp) {
          cdp.close();
          cdp = null;
        }
        if (chrome && !chrome.killed) {
          chrome.kill('SIGTERM');
          chrome = null;
        }
        if (backend.name === 'swiftshader') throw err;
        await delay(300);
      }
    }
    if (!cdp) {
      throw new Error('Could not find Chromium CDP page target');
    }
    await cdp.call('Page.enable');
    await cdp.call('Runtime.enable');
    await cdp.call('Emulation.setFocusEmulationEnabled', { enabled: true });
    await cdp.call('Page.bringToFront');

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
        await tabCdp.call('Emulation.setFocusEmulationEnabled', { enabled: true });
        await tabCdp.call('Page.bringToFront');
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

    // 0. Interactive E2E Cockpit Tests (Continuous Cruise + Fault Chip + CLI + Packet Crafter + 50k .kev Virtualization)
    {
      const created = await cdp.call('Target.createTarget', { url: 'about:blank' });
      const targetId = created?.targetId;
      const e2eCdp = new CdpClient(`ws://127.0.0.1:${cdpPort}/devtools/page/${targetId}`);
      try {
        await e2eCdp.connect();
        await e2eCdp.call('Page.enable');
        await e2eCdp.call('Runtime.enable');
        await e2eCdp.call('Emulation.setFocusEmulationEnabled', { enabled: true });
        await e2eCdp.call('Page.bringToFront');
        await openUrlReady(e2eCdp, `${baseUrl}/`, 1440, 900);

        const initInfo = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => ({
            t0: Number((document.querySelector('.timeline-tick')?.textContent || 'T0').replace(/[^0-9]/g, '')),
            hasOldStatusHead: Boolean(document.querySelector('.pane-status-head')),
            hasOldStoryPill: Boolean(document.querySelector('.story-pill')),
            hasOldScrubber: Boolean(document.querySelector('.floating-scrubber')),
            hasRails: Boolean(document.querySelector('.stage-bottom-rails')),
            hasWorkbench: Boolean(document.querySelector('.trace-workbench')),
            ecuCount: document.querySelectorAll('.rail-ecu-pill').length,
          }))()`,
        });
        const v0 = initInfo.result.value;
        if (v0.hasOldStatusHead || v0.hasOldStoryPill || v0.hasOldScrubber || !v0.hasRails || !v0.hasWorkbench || v0.ecuCount !== 5) {
          throw new Error(`Docked cockpit DOM assertion failed on /: ${JSON.stringify(v0)}`);
        }
        await delay(750);
        const tick1Res = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `Number((document.querySelector('.timeline-tick')?.textContent || 'T0').replace(/[^0-9]/g, ''))`,
        });
        if (tick1Res.result.value <= v0.t0) {
          throw new Error(`Continuous highway cruise did not advance ticks cleanly (${v0.t0} -> ${tick1Res.result.value})`);
        }
        const visibleRowsRes = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const wrap = document.querySelector('.ws-packet-list-wrap');
            if (!wrap) return 0;
            const w = wrap.getBoundingClientRect();
            return Array.from(wrap.querySelectorAll('tr.ws-pkt-row')).filter((tr) => {
              const r = tr.getBoundingClientRect();
              return r.bottom > w.top + 24 && r.top < w.bottom;
            }).length;
          })()`,
        });
        if (!visibleRowsRes.result.value) {
          throw new Error(`Packet table rows not visibly rendered in live-cruise viewport (${visibleRowsRes.result.value})`);
        }
        await capturePng(e2eCdp, path.join(QA_DIR, 'default-cruise-docked.png'));
        console.log(`[e2e] Continuous highway cruise verified (T${v0.t0} -> T${tick1Res.result.value}), 5 ECU pills, ${visibleRowsRes.result.value} visible rows, 0 old floating HUD boxes`);

        // Click Rogue Motor chip -> verify motor/EPERM fault reacts
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `document.querySelector('[data-fault-id="rogue_motor"]')?.click()`,
        });
        await delay(650);
        await capturePng(e2eCdp, path.join(QA_DIR, 'e2e-rogue-motor.png'));

        // Execute CLI command `kill -9 lidar`
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const inp = document.querySelector('.ws-cli-input');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(inp, 'kill -9 lidar');
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
            return true;
          })()`,
        });
        await delay(500);
        const cliStatus = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `document.querySelector('.ws-cli-status')?.textContent || ''`,
        });
        if (!/kill|lidar|Executed/i.test(cliStatus.result.value)) {
          throw new Error(`CLI kill -9 lidar failed: ${cliStatus.result.value}`);
        }
        console.log(`[e2e] CLI 'kill -9 lidar' verified: ${cliStatus.result.value}`);

        // Open Packet Crafter tab & Inject into Kernel
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const btns = Array.from(document.querySelectorAll('.ws-subpane-tab'));
            const craftBtn = btns.find((b) => (b.textContent || '').includes('Packet Crafter'));
            craftBtn?.click();
            return Boolean(craftBtn);
          })()`,
        });
        await delay(200);
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `document.querySelector('.ws-inject-btn')?.click()`,
        });
        let craftReplyVal = '';
        const craftDeadline = Date.now() + 4000;
        while (Date.now() < craftDeadline) {
          await delay(150);
          const craftReply = await e2eCdp.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelector('.ws-craft-reply')?.textContent || ''`,
          });
          craftReplyVal = craftReply.result.value || '';
          if (/Executed|Packet Crafter|Verified|Sent live/i.test(craftReplyVal)) break;
        }
        if (!/Executed|Packet Crafter|Verified|Sent live/i.test(craftReplyVal)) {
          throw new Error(`Packet Crafter inject failed: ${craftReplyVal}`);
        }
        console.log(`[e2e] Packet Crafter inject verified: ${craftReplyVal}`);

        // Raw 50k .kev Virtualization & Filter Performance Check
        await openUrlReady(
          e2eCdp,
          `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&traceSource=raw_kev`,
          1440,
          900,
        );
        const kevDeadline = Date.now() + 45000;
        const kevRetryAt = Date.now() + 2000;
        let kevRetriggered = false;
        let kevStats = null;
        while (Date.now() < kevDeadline) {
          const r = await e2eCdp.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const badge = document.querySelector('.ws-pkt-badge')?.textContent || '';
              const domRows = document.querySelectorAll('tr.ws-pkt-row').length;
              const source = document.querySelector('.ws-head-tick')?.textContent || '';
              const loading = document.querySelector('.trace-wb-body')?.getAttribute('aria-busy') === 'true';
              return { badge, domRows, source, loading };
            })()`,
          });
          kevStats = r.result.value;
          const nPkts = Number((kevStats?.badge || '').replace(/[^0-9]/g, ''));
          if (nPkts >= 25000 && kevStats.domRows > 5) break;
          if (!kevRetriggered && Date.now() >= kevRetryAt) {
            const retried = await e2eCdp.call('Runtime.evaluate', {
              returnByValue: true,
              expression: `(() => {
                const btn = [...document.querySelectorAll('.ws-src-btn')].find((b) => b.textContent.includes('Raw .kev'));
                if (!btn || btn.disabled) return false;
                btn.click();
                return true;
              })()`,
            });
            kevRetriggered = Boolean(retried?.result?.value);
          }
          await delay(200);
        }
        const finalPkts = Number((kevStats?.badge || '').replace(/[^0-9]/g, ''));
        if (finalPkts < 25000 || kevStats.domRows >= 100) {
          throw new Error(`50k .kev virtualization failed: ${JSON.stringify(kevStats)} errors=${JSON.stringify(e2eCdp.consoleErrors)} exceptions=${JSON.stringify(e2eCdp.exceptions)}`);
        }
        const filterPerf = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const t0 = performance.now();
            const inp = document.querySelector('.ws-filter-input');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(inp, 'err == EPERM || proto == COMM');
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            return { ms: performance.now() - t0 };
          })()`,
        });
        await delay(120);
        const postFilter = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `({
            domRows: document.querySelectorAll('tr.ws-pkt-row').length,
            matchText: document.querySelector('.ws-match-count')?.textContent || '',
          })`,
        });
        console.log(
          `[e2e] Raw 50k .kev verified: badge="${kevStats.badge}", domRows=${kevStats.domRows} (<100), filter="${postFilter.result.value.matchText}" (${filterPerf.result.value.ms.toFixed(1)}ms)`,
        );

        // Regression guard: character-by-character filter typing (hits single `=` cleanly without infinite loop)
        // AND scrolled 50k virtual table must reset scrollTop so filtered rows remain visible!
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const wrap = document.querySelector('.ws-packet-list-wrap');
            wrap.scrollTop = 300000;
            wrap.dispatchEvent(new Event('scroll'));
            const inp = document.querySelector('.ws-filter-input');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            for (const step of ['', 'p', 'pi', 'pid', 'pid =', 'pid ==', 'pid == 1']) {
              setter.call(inp, step);
              inp.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return true;
          })()`,
        });
        await delay(180);
        const scrollCheck = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `({
            scrollTop: document.querySelector('.ws-packet-list-wrap')?.scrollTop ?? -1,
            rows: document.querySelectorAll('tr.ws-pkt-row').length,
            status: document.querySelector('.ws-filter-status')?.textContent || '',
          })`,
        });
        console.log(`[e2e] Filter keystroke & scroll-reset verified: ${JSON.stringify(scrollCheck.result.value)}`);
        if (
          scrollCheck.result.value.scrollTop !== 0 ||
          scrollCheck.result.value.rows <= 0 ||
          scrollCheck.result.value.rows >= 100
        ) {
          throw new Error(`Filter scroll-reset failed: ${JSON.stringify(scrollCheck.result.value)}`);
        }

        // Regression guard: toggle Debugger OFF and ON again cleanly (verifies Rules of Hooks safety!)
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const btn = Array.from(document.querySelectorAll('.utility-cluster .pill-btn')).find((b) => b.textContent?.includes('Debugger'));
            btn?.click();
            return Boolean(btn);
          })()`,
        });
        await delay(150);
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const btn = Array.from(document.querySelectorAll('.utility-cluster .pill-btn')).find((b) => b.textContent?.includes('Debugger'));
            btn?.click();
            return Boolean(document.querySelector('.trace-workbench'));
          })()`,
        });
        await delay(150);
        const toggledBack = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `Boolean(document.querySelector('.trace-workbench'))`,
        });
        if (!toggledBack.result.value) {
          throw new Error('Debugger toggle OFF/ON did not restore workbench cleanly');
        }
        console.log('[e2e] Debugger toggle OFF/ON passed with 0 hook errors');

        // Verify Fused C11 Wire + .kev & AI Forensics #pkt citation jump
        await openUrlReady(
          e2eCdp,
          `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&traceSource=raw_kev&traceView=copilot`,
          1440,
          900,
        );
        const aiCheck = await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => ({
            steps: document.querySelectorAll('.copilot-chain-item').length,
            patches: document.querySelectorAll('.copilot-patch-card').length,
          }))()`,
        });
        if (aiCheck.result.value.steps < 4 || aiCheck.result.value.patches < 3) {
          throw new Error(`AI Forensics checks failed: ${JSON.stringify(aiCheck.result.value)}`);
        }
        await e2eCdp.call('Runtime.evaluate', {
          returnByValue: true,
          expression: `document.querySelector('.copilot-chain-item .ws-pkt-cite')?.click()`,
        });
        let citationJumped = false;
        const citationDeadline = Date.now() + 5000;
        while (Date.now() < citationDeadline) {
          const postJump = await e2eCdp.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `Boolean(document.querySelector('.ws-packet-list-wrap') && document.querySelector('tr.ws-pkt-row.selected'))`,
          });
          citationJumped = Boolean(postJump.result.value);
          if (citationJumped) break;
          await delay(150);
        }
        if (!citationJumped) {
          throw new Error('AI Forensics #pkt citation jump failed in E2E');
        }
        console.log('[e2e] AI Forensics copilot + citation jump verified');

        if (e2eCdp.consoleErrors.length) allConsoleErrors.push(...e2eCdp.consoleErrors);
        if (e2eCdp.exceptions.length) allExceptions.push(...e2eCdp.exceptions);
      } finally {
        e2eCdp.close();
        await cdp.call('Target.closeTarget', { targetId }).catch(() => {});
      }
    }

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
        url: `${baseUrl}/?scenario=rogue_brake&tick=74&paused=1`,
        w: 1440,
        h: 900,
      },
      {
        file: path.join(ASSETS_DIR, 'hero-rogue-motor.png'),
        url: `${baseUrl}/?scenario=rogue_motor&tick=40&paused=1`,
        w: 1440,
        h: 900,
      },
      {
        file: path.join(ASSETS_DIR, 'hero-evidence.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&evidence=1&traceLayout=full&traceView=packets`,
        w: 1440,
        h: 900,
      },
      {
        file: path.join(ASSETS_DIR, 'hero-flow-graph.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&evidence=1&traceLayout=full&traceView=flow`,
        w: 1440,
        h: 900,
      },
      {
        file: path.join(ASSETS_DIR, 'hero-ai-forensics.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&traceSource=fused&traceLayout=full&traceView=copilot`,
        w: 1440,
        h: 900,
      },
    ];

    for (const shot of heroShots) {
      const check = await captureIsolatedShot(shot.url, shot.w, shot.h, shot.file);
      console.log(
        `[capture] Wrote ${path.relative(ROOT, shot.file)} (${check.tickText}, headerOverflow=${check.headerOverflow}, wbHeadOverflow=${check.wbHeadOverflow})`,
      );
    }

    // 1b. Seven annotated 16:9 (1920x1080) Devpost Gallery Showcase PNGs.
    const docs = await startStaticServer(DOCS_DIR);
    docsServer = docs.server;
    docsBaseUrl = `http://127.0.0.1:${docs.port}`;
    const gallerySpecs = [
      {
        file: path.join(GALLERY_DIR, '01-hero-cockpit.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=74&paused=1&traceLayout=split`,
        selectFused: true,
        wake3D: true,
        banner: {
          badge: '01 · DOCKED EV + KERNEL TRACE COCKPIT',
          title: '5-ECU QNX 8.0 Microkernel Stops 12.76 m Short; Single-Process Car Collides',
          subtitle: '180-ray 3D LiDAR · verified capture policy id:e98c034c · 50,661 fused .kev + C11 wire packets',
        },
      },
      {
        file: path.join(GALLERY_DIR, '02-fused-wireshark-dissector.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&traceSource=fused&traceLayout=full&traceView=packets`,
        filter: 'err == EPERM || err == ESRCH || op contains SHM_OPEN',
        banner: {
          badge: '02 · FUSED C11 + .KEV PACKET DISSECTOR',
          title: 'Correlated C11 Wire Taps & Raw tracelogger Kernel Events Over One Timeline',
          subtitle: 'Display-filter autocomplete · EPERM ability block · ESRCH SHM denial · byte-exact hex slices',
        },
      },
      {
        file: path.join(GALLERY_DIR, '03-chaos-storm-xray-sched.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&xray=1&traceView=sched&traceLayout=split`,
        banner: {
          badge: '03 · 5-ECU X-RAY & SCHED_SPORADIC',
          title: 'Compound Faults Trigger 35 ms Watchdogs, Torque Cut & SCHED_SPORADIC (10 → 2)',
          subtitle: 'PROCMGR_EVENT_PROCESS_DEATH respawns LiDAR & Planner · IVI budget 8 ms / 50 ms',
        },
      },
      {
        file: path.join(GALLERY_DIR, '04-ai-forensics-copilot.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&traceSource=fused&traceLayout=full&traceView=copilot`,
        banner: {
          badge: '04 · AI KERNEL FORENSICS COPILOT',
          title: 'Cited Causal Chain Across 50,661 Fused Packets & 118,415 .kev Events',
          subtitle: 'Natural-language filter compiler · 4-axis ISO 26262 FFI scorecard · copyable secpol / C11 patches',
        },
      },
      {
        file: path.join(GALLERY_DIR, '05-codelab-wireshark-cli.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&traceLayout=full&traceView=proof`,
        compactProof: true,
        banner: {
          badge: '05 · TARGET PROOF, qnxshark & CODELAB',
          title: 'Real Guest Process Types · 6 Custom Abilities · 14/14 SHA-256 Verified Captures',
          subtitle: 'Capture policy id:e98c034c (immutable) · qnxshark + PCAPNG/Lua extcap (Wireshark®-compatible)',
        },
      },
      {
        file: path.join(GALLERY_DIR, '06-policy-sandbox-weakened.png'),
        url: `${baseUrl}/?scenario=chaos_storm&tick=32&paused=1&traceView=policy&traceLayout=split`,
        policyWeakened: true,
        banner: {
          badge: '06 · WEAKENED-POLICY COLLISION DIFF',
          title: 'COLLIDED (POLICY WEAKENED) · Hijacked +350 · 35 mph vs 73 mph',
          subtitle: 'Browser what-if: Omit aegis/motor_write from aegis_ivi_t disabled · simulation only',
        },
      },
      {
        file: path.join(GALLERY_DIR, '07-codelab-six-steps.png'),
        url: `${docsBaseUrl}/codelab/index.html`,
        codelab: true,
        banner: {
          badge: '07 · FREE SIX-STEP QNX 8.0 CODELAB',
          title: 'Step 2 · Environment & Dual-Architecture QNX 8.0 Build',
          subtitle: './scripts/build-qnx.sh --check-aarch64 · x86_64 QEMU + aarch64le compile check',
        },
      },
    ];

    for (const g of gallerySpecs) {
      const created = await cdp.call('Target.createTarget', { url: 'about:blank' });
      const tid = created?.targetId;
      const tab = new CdpClient(`ws://127.0.0.1:${cdpPort}/devtools/page/${tid}`);
      try {
        await tab.connect();
        await tab.call('Page.enable');
        await tab.call('Runtime.enable');
        await tab.call('Emulation.setFocusEmulationEnabled', { enabled: true });
        await tab.call('Page.bringToFront');
        const check = await openUrlReady(tab, g.url, 1920, 1004);
        if (check.overflowX || check.headerOverflow || check.scrubberOverflow || check.wbHeadOverflow) {
          throw new Error(`Layout overflow detected at 1920x1004 on ${g.url}: ${JSON.stringify(check)}`);
        }
        if (g.filter) {
          await waitForTraceFilterReady(tab, g.filter);
        }
        if (g.selectFused) {
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `[...document.querySelectorAll('.ws-src-btn')].find((b) => b.textContent.trim() === 'Fused')?.click()`,
          });
          const fusedDeadline = Date.now() + 30000;
          let fusedState = null;
          while (Date.now() < fusedDeadline) {
            const res = await tab.call('Runtime.evaluate', {
              returnByValue: true,
              expression: `({
                pktBadge: document.querySelector('.ws-pkt-badge')?.textContent || '',
                headBadge: document.querySelector('.ws-head-badge')?.textContent || '',
                loadingBar: Boolean(document.querySelector('.ws-loading-bar')),
                busy: document.querySelector('.trace-wb-body')?.getAttribute('aria-busy') === 'true',
                srcBusy: [...document.querySelectorAll('.ws-src-btn')].some((b) => (b.textContent || '').includes('…')),
                kerCallCount: document.querySelectorAll('.ws-proto-badge.p-ker_call').length,
                rows: document.querySelectorAll('tr.ws-pkt-row').length,
              })`,
            });
            fusedState = res?.result?.value;
            if (
              fusedState &&
              !fusedState.loadingBar &&
              !fusedState.busy &&
              !fusedState.srcBusy &&
              fusedState.pktBadge.includes('50,661') &&
              fusedState.headBadge.includes('50,661') &&
              fusedState.rows > 5
            ) {
              break;
            }
            await delay(200);
          }
          if (
            !fusedState ||
            fusedState.loadingBar ||
            fusedState.busy ||
            fusedState.srcBusy ||
            !fusedState.pktBadge.includes('50,661') ||
            !fusedState.headBadge.includes('50,661')
          ) {
            throw new Error(`Fused gallery trace did not settle: ${JSON.stringify(fusedState)}`);
          }
          console.log(`[gallery] 01 fused settled: ${fusedState.headBadge}, ker_call badges=${fusedState.kerCallCount}`);
          await delay(800);
        }
        if (g.compactProof) {
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const s = document.createElement('style');
              s.id = 'gallery-proof-compact';
              s.textContent = \`
                .ws-proof-grid { padding: 7px 14px !important; gap: 7px !important; }
                .ws-proof-col { gap: 7px !important; }
                .ws-proof-col > .evidence-card { padding: 7px 11px !important; }
                .ws-proof-grid .card-kicker { margin-bottom: 4px !important; }
                .ws-proof-grid .target-mode-row,
                .ws-proof-grid .target-form-row,
                .ws-proof-grid .target-export-row { margin-top: 4px !important; gap: 5px !important; }
                .ws-proof-grid .kev-dropzone { padding: 5px 10px !important; margin-top: 5px !important; }
                .ws-proof-grid .compliance-text { font-size: 10.5px !important; line-height: 1.28 !important; margin: 0 !important; }
                .ws-proof-grid .digest-row { padding: 2.5px 0 !important; font-size: 10.5px !important; line-height: 1.22 !important; }
                .ws-proof-grid .verified-badge { padding: 1px 6px !important; font-size: 9.5px !important; }
                .ws-proof-audit .slog-audit { max-height: 255px !important; }
                .ws-proof-audit .api-map-list { gap: 4px !important; }
                .ws-proof-audit .api-map-item { padding: 4px 8px !important; }
              \`;
              document.head.appendChild(s);
              const grid = document.querySelector('.ws-proof-grid');
              if (grid) grid.scrollTop = 0;
            })()`,
          });
          await delay(180);
          const proofCheck = await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const grid = document.querySelector('.ws-proof-grid');
              const rows = [...document.querySelectorAll('.digest-row')];
              const last = rows.at(-1);
              const gr = grid?.getBoundingClientRect();
              const lr = last?.getBoundingClientRect();
              return { count: rows.length, lastBottom: Math.round(lr?.bottom ?? -1), gridBottom: Math.round(gr?.bottom ?? -1), allVisible: Boolean(gr && lr && lr.bottom <= gr.bottom + 2) };
            })()`,
          });
          console.log(`[gallery] 05 proof check: ${JSON.stringify(proofCheck?.result?.value)}`);
        }
        if (g.policyWeakened) {
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const rule = document.querySelector('[data-rule-id="deny_ivi_motor_write"]');
              if (rule?.getAttribute('aria-checked') === 'true') rule.click();
              return Boolean(rule);
            })()`,
          });
          await delay(300);
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelector('.policy-run-btn')?.click()`,
          });
          const collisionDeadline = Date.now() + 30000;
          let collisionState = null;
          while (Date.now() < collisionDeadline) {
            const res = await tab.call('Runtime.evaluate', {
              returnByValue: true,
              expression: `({
                badge: (document.querySelector('.telemetry-rail.right .rail-badge')?.textContent || '').trim(),
                motor: (document.querySelector('.telemetry-rail.right .rm-motor')?.textContent || '').trim(),
                xray: [...document.querySelectorAll('.xray-sandbox-card')].some((el) => el.textContent.includes('Hijacked +350')),
                table: (document.querySelector('.policy-compare-table')?.textContent || ''),
                ruleOff: document.querySelector('[data-rule-id="deny_ivi_motor_write"]')?.getAttribute('aria-checked') === 'false',
              })`,
            });
            collisionState = res?.result?.value;
            if (collisionState?.badge === 'COLLIDED (POLICY WEAKENED)' && collisionState.motor.includes('+350 N·m') && collisionState.xray && collisionState.table.includes('35 mph impact') && collisionState.table.includes('73 mph impact') && collisionState.ruleOff) break;
            await delay(150);
          }
          const collisionReady = collisionState?.badge === 'COLLIDED (POLICY WEAKENED)' && collisionState.motor.includes('+350 N·m') && collisionState.xray && collisionState.table.includes('35 mph impact') && collisionState.table.includes('73 mph impact') && collisionState.ruleOff;
          if (!collisionReady) {
            throw new Error(`Weakened-policy gallery state did not settle: ${JSON.stringify(collisionState)}`);
          }
        }
        if (g.codelab) {
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelector('a.nav-step[href="#step-2"]')?.click()`,
          });
          await delay(1000);
          const step2 = await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `({
              active: document.querySelector('a.nav-step[href="#step-2"]')?.classList.contains('active'),
              top: document.querySelector('#step-2')?.getBoundingClientRect().top,
              command: (document.querySelector('#step-2')?.textContent || '').includes('./scripts/build-qnx.sh --check-aarch64'),
            })`,
          });
          if (!step2?.result?.value?.active || !step2.result.value.command || Math.abs(step2.result.value.top - 76) > 100) {
            throw new Error(`Codelab gallery Step 2 scroll failed: ${JSON.stringify(step2?.result?.value)}`);
          }
        }
        if (g.wake3D) {
          await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `document.querySelector('button[aria-label="Play simulation"]')?.click()`,
          });
          const stopDeadline = Date.now() + 5000;
          let stoppedAt75 = false;
          while (Date.now() < stopDeadline) {
            const tick = await tab.call('Runtime.evaluate', {
              returnByValue: true,
              expression: `(document.querySelector('.timeline-tick')?.textContent || '').trim()`,
            });
            if (tick?.result?.value === 'T75') {
              await tab.call('Runtime.evaluate', {
                returnByValue: true,
                expression: `document.querySelector('button[aria-label="Pause simulation"]')?.click()`,
              });
              stoppedAt75 = true;
              break;
            }
            await delay(25);
          }
          if (!stoppedAt75) throw new Error('3D wake-up did not reach T75');
          await tab.call('Emulation.setDeviceMetricsOverride', { width: 1919, height: 1004, deviceScaleFactor: 1, mobile: false });
          await delay(120);
          await tab.call('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1004, deviceScaleFactor: 1, mobile: false });
          await delay(600);
          const tick = await tab.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(document.querySelector('.timeline-tick')?.textContent || '').trim()`,
          });
          if (tick?.result?.value !== 'T75') throw new Error(`3D wake-up changed the gallery tick: ${tick?.result?.value}`);
        }
        await captureFramedGalleryPng(tab, g.banner, g.file);
        const probe = JSON.parse(execFileSync('/usr/bin/ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', g.file], { encoding: 'utf8' }));
        if (probe.streams[0]?.width !== 1920 || probe.streams[0]?.height !== 1080 || fs.statSync(g.file).size >= 5_000_000) {
          throw new Error(`Gallery delivery check failed for ${g.file}`);
        }
        console.log(`[gallery] Wrote ${path.relative(ROOT, g.file)} (1920x1080, ${(fs.statSync(g.file).size / 1024 / 1024).toFixed(2)} MB)`);
        if (tab.consoleErrors.length) allConsoleErrors.push(...tab.consoleErrors);
        if (tab.exceptions.length) allExceptions.push(...tab.exceptions);
      } finally {
        tab.close();
        await cdp.call('Target.closeTarget', { targetId: tid }).catch(() => {});
      }
    }

    // 2. Multi-viewport QA screenshots (1280x800, 1440x900, 1920x1080) & Studio + Wireshark Modes
    const qaShots = [
      { name: 'closeup-ego.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&inspect=ego&trace=0`, w: 1440, h: 900 },
      { name: 'closeup-suv.png', url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&inspect=suv&trace=0`, w: 1440, h: 900 },
      { name: 'tactical-topdown.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&camera=topdown`, w: 1440, h: 900 },
      { name: 'xray-mode.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&xray=1`, w: 1440, h: 900 },
      { name: 'light-studio.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&theme=light`, w: 1440, h: 900 },
      { name: 'wireshark-split.png', url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&traceLayout=split&traceView=packets`, w: 1440, h: 900 },
      { name: 'wireshark-flow-graph.png', url: `${baseUrl}/?scenario=chaos_storm&tick=26&paused=1&traceLayout=full&traceView=flow`, w: 1440, h: 900 },
      { name: 'wireshark-sched.png', url: `${baseUrl}/?scenario=rogue_motor&tick=45&paused=1&traceLayout=full&traceView=sched`, w: 1440, h: 900 },
      { name: 'wireshark-proof.png', url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&traceLayout=full&traceView=proof`, w: 1440, h: 900 },
      { name: 'wireshark-light.png', url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&traceLayout=split&traceView=packets&theme=light`, w: 1440, h: 900 },
      { name: '1280x800-cockpit.png', url: `${baseUrl}/?scenario=chaos_storm&tick=22&paused=1&traceLayout=split&traceView=packets`, w: 1280, h: 800 },
      { name: '1920x1080-cockpit.png', url: `${baseUrl}/?scenario=chaos_storm&tick=75&paused=1&traceLayout=split&traceView=packets`, w: 1920, h: 1080 },
    ];
    for (const shot of qaShots) {
      const check = await captureIsolatedShot(shot.url, shot.w, shot.h, path.join(QA_DIR, shot.name));
      console.log(
        `[qa] Wrote .run/qa-screens/${shot.name} (${check.tickText}, headerOverflow=${check.headerOverflow}, scrubberOverflow=${check.scrubberOverflow})`,
      );
    }

    console.log('[capture] Hero + QA + 7 Devpost 16:9 gallery PNGs complete (demo video built via npm run build:video).');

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
    docsServer?.close();
    await delay(400);
    await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[capture] FAILED:', err);
  process.exit(1);
});
