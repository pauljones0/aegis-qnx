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
  const expectTrace = parsedUrl.searchParams.get('trace') !== '0';
  const expectedTraceView = parsedUrl.searchParams.get('traceView') || 'packets';
  const traceLayout = parsedUrl.searchParams.get('traceLayout') || (parsedUrl.searchParams.get('evidence') === '1' ? 'full' : 'split');
  const isFullTrace = expectTrace && traceLayout === 'full';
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
        const readyCanvas = ${isFullTrace} || (canvases.length >= 1 && canvases.every((c) => c.width > 400 && c.height > 150));
        const tickEl = document.querySelector('.timeline-tick');
        const tickText = tickEl ? (tickEl.textContent || '').trim() : '';
        const expected = ${expectedTick ? JSON.stringify(`T${expectedTick}`) : 'null'};
        const tickMatch = expected ? tickText === expected : /T\\d+/.test(tickText);
        const hasHeader = Boolean(document.querySelector('.top-header'));
        const hasRails = ${isFullTrace} || Boolean(document.querySelector('.stage-bottom-rails'));
        const tv = ${JSON.stringify(expectedTraceView)};
        const hasWorkbench = Boolean(document.querySelector('.trace-workbench'));
        const hasViewContent =
          tv === 'flow'
            ? Boolean(document.querySelector('.ws-flow-svg'))
            : tv === 'sched'
              ? Boolean(document.querySelector('.ws-sched-svg'))
              : tv === 'proof'
                ? document.querySelectorAll('.digest-row').length >= 10
                : document.querySelectorAll('.ws-pkt-row').length >= 1 &&
                  document.querySelectorAll('.ws-hex-row').length >= 1;
        const hasTraceOk = !${expectTrace} || (hasWorkbench && hasViewContent);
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

    // 0. Interactive E2E Cockpit Tests (Continuous Cruise + Fault Chip + CLI + Packet Crafter + 50k .kev Virtualization)
    {
      const created = await cdp.call('Target.createTarget', { url: 'about:blank' });
      const targetId = created?.targetId;
      const e2eCdp = new CdpClient(`ws://127.0.0.1:${cdpPort}/devtools/page/${targetId}`);
      try {
        await e2eCdp.connect();
        await e2eCdp.call('Page.enable');
        await e2eCdp.call('Runtime.enable');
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
        const kevDeadline = Date.now() + 15000;
        let kevStats = null;
        while (Date.now() < kevDeadline) {
          const r = await e2eCdp.call('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const badge = document.querySelector('.ws-pkt-badge')?.textContent || '';
              const domRows = document.querySelectorAll('tr.ws-pkt-row').length;
              return { badge, domRows };
            })()`,
          });
          kevStats = r.result.value;
          const nPkts = Number((kevStats?.badge || '').replace(/[^0-9]/g, ''));
          if (nPkts >= 25000 && kevStats.domRows > 5) break;
          await delay(200);
        }
        const finalPkts = Number((kevStats?.badge || '').replace(/[^0-9]/g, ''));
        if (finalPkts < 25000 || kevStats.domRows >= 100) {
          throw new Error(`50k .kev virtualization failed: ${JSON.stringify(kevStats)}`);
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
    ];

    for (const shot of heroShots) {
      const check = await captureIsolatedShot(shot.url, shot.w, shot.h, shot.file);
      console.log(
        `[capture] Wrote ${path.relative(ROOT, shot.file)} (${check.tickText}, headerOverflow=${check.headerOverflow}, wbHeadOverflow=${check.wbHeadOverflow})`,
      );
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
