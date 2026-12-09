#!/usr/bin/env node
/**
 * Exhaustive Headless Chromium E2E Interactive QA Suite (`npm run test:ui`).
 * Drives every button, hotkeys, right-click menu, drag-and-drop, WASD/hazard controls,
 * Wireshark filters/sorts/modals/hex/crafter, Flow/Scheduler/Copilot/Proof tabs,
 * .pcapng/.kev round-trip import & export, dark & light themes, and both Live Server & Static docs/.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { encodePcapng } from '../shared/pcapngCodec.mjs';
import { evaluatePolicy } from '../shared/policySandbox.mjs';
import { renderInline, sanitizeHref } from './build-pages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const QA_DIR = path.join(ROOT, '.run', 'qa-screens');
const CHAMPIONSHIP_SCREENS = path.join(ROOT, '.run', 'kaggle-screens');
const CAPTURE_ONLY = process.argv.includes('--championship-screens');
const CHROME_USER_DATA = path.join(ROOT, '.run', CAPTURE_ONLY ? 'chrome-championship' : 'chrome-ui-e2e');
const TMP_PCAPNG = path.join(QA_DIR, CAPTURE_ONLY ? 'championship-roundtrip.pcapng' : 'ui-roundtrip.pcapng');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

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

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function waitForHttpOk(url, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startStaticDocsServer(port) {
  const srv = http.createServer((req, res) => {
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
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl, { perMessageDeflate: false });
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.exceptions = [];
    this.httpErrors = [];
    this.externalUrls = [];
  }
  async connect() {
    await new Promise((res, rej) => {
      this.ws.once('open', res);
      this.ws.once('error', rej);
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
        const d =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          'Unknown exception';
        this.exceptions.push(d);
      } else if (msg.method === 'Network.requestWillBeSent') {
        const u = String(msg.params?.request?.url || '');
        if (
          u &&
          !u.startsWith('http://127.0.0.1:') &&
          !u.startsWith('ws://127.0.0.1:') &&
          !u.startsWith('data:') &&
          !u.startsWith('blob:') &&
          u !== 'about:blank'
        ) {
          this.externalUrls.push(u);
        }
      } else if (msg.method === 'Network.responseReceived') {
        const st = Number(msg.params?.response?.status ?? 200);
        const u = String(msg.params?.response?.url || '');
        if (st >= 400) {
          this.httpErrors.push(`${st} ${u}`);
        }
      }
    });
  }
  call(method, params = {}) {
    const id = this.nextId++;
    const stackHolder = new Error(`CDP call ${method}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout calling ${method}`));
        }
      }, 60000);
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
      this.stackMap = this.stackMap || new Map();
      this.stackMap.set(id, stackHolder);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  clearTelemetry() {
    this.consoleErrors.length = 0;
    this.exceptions.length = 0;
    this.httpErrors.length = 0;
    this.externalUrls.length = 0;
  }
  assertClean(label) {
    assert(this.consoleErrors.length === 0, `${label}: console errors: ${JSON.stringify(this.consoleErrors)}`);
    assert(this.exceptions.length === 0, `${label}: exceptions: ${JSON.stringify(this.exceptions)}`);
    assert(this.httpErrors.length === 0, `${label}: HTTP errors: ${JSON.stringify(this.httpErrors)}`);
    assert(this.externalUrls.length === 0, `${label}: external requests: ${JSON.stringify(this.externalUrls)}`);
  }
  close() {
    this.ws.close();
  }
}

async function launchChromium(cdpPort) {
  const backends = [
    { name: 'angle-gl-egl', flags: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-webgl', '--ignore-gpu-blocklist'] },
    { name: 'swiftshader', flags: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] },
  ];
  for (const b of backends) {
    await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
    await fsp.mkdir(CHROME_USER_DATA, { recursive: true });
    const chr = spawn(
      '/usr/bin/chromium',
      [
        `--user-data-dir=${CHROME_USER_DATA}`,
        `--remote-debugging-port=${cdpPort}`,
        '--headless=new',
        '--workers=1',
        '--disable-dev-shm-usage',
        '--no-sandbox',
        '--disable-gpu-sandbox',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-gpu-vsync',
        '--window-size=1920,1080',
        ...b.flags,
        'about:blank',
      ],
      { env: { ...process.env, TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp' }, stdio: 'ignore' },
    );
    try {
      await waitForHttpOk(`http://127.0.0.1:${cdpPort}/json/list`, 10000);
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const targets = await res.json();
      const t = targets.find((x) => x.type === 'page') || targets[0];
      const cdp = new CdpClient(t.webSocketDebuggerUrl);
      await cdp.connect();
      const gl = await cdp.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => { const c = document.createElement('canvas'); return Boolean(c.getContext('webgl2') || c.getContext('webgl')); })()`,
      });
      if (gl?.result?.value || b.name === 'swiftshader') {
        console.log(`[ui-e2e] Chromium WebGL backend: ${b.name}`);
        return { chr, cdp };
      }
      cdp.close();
      chr.kill('SIGTERM');
      await delay(300);
    } catch {
      if (!chr.killed) chr.kill('SIGTERM');
      await delay(300);
    }
  }
  throw new Error('Could not start Chromium');
}

async function evalJs(cdp, expression) {
  const r = await cdp.call('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression });
  if (r?.exceptionDetails) {
    throw new Error(`Eval error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
  }
  return r?.result?.value;
}

async function hasEl(cdp, selector) {
  return Boolean(await evalJs(cdp, `Boolean(document.querySelector(${JSON.stringify(selector)}))`));
}

async function waitUntil(cdp, predicateExpr, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await evalJs(cdp, predicateExpr);
    if (val) return val;
    await delay(100);
  }
  const snap = await evalJs(
    cdp,
    `(() => ({
      phase: document.querySelector('.phase-pill')?.textContent?.trim(),
      preset: document.querySelector('select.preset-select')?.value,
      statusPill: document.querySelector('.target-status-pill')?.textContent?.trim(),
      tick: document.querySelector('.timeline-tick')?.textContent?.trim(),
      active: document.activeElement?.tagName + '.' + (document.activeElement?.className || ''),
      match: document.querySelector('.ws-match-count')?.textContent?.trim(),
      modelsLoaded: Boolean(window.__aegisModelsLoaded),
      canvases: document.querySelectorAll('canvas').length,
      webglUnavailable: document.body.innerText.includes('WebGL viewport unavailable'),
    }))()`,
  ).catch(() => null);
  throw new Error(
    `Timed out waiting for: ${label} (state=${JSON.stringify(snap)}, console=${JSON.stringify(cdp.consoleErrors)}, exc=${JSON.stringify(cdp.exceptions)}, http=${JSON.stringify(cdp.httpErrors)})`,
  );
}

const KEY_INFO = {
  ' ': { code: 'Space', vk: 32, text: ' ' },
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Escape: { code: 'Escape', vk: 27 },
  Tab: { code: 'Tab', vk: 9 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  Backspace: { code: 'Backspace', vk: 8 },
};

function resolveKeySpec(key) {
  if (KEY_INFO[key]) return { key, ...KEY_INFO[key] };
  const lower = key.toLowerCase();
  if (lower.length === 1 && lower >= 'a' && lower <= 'z') {
    const vk = lower.charCodeAt(0) - 32;
    return { key, code: `Key${lower.toUpperCase()}`, vk, text: key };
  }
  if (lower.length === 1) {
    return { key, code: '', vk: key.charCodeAt(0), text: key };
  }
  return { key, code: key, vk: 0 };
}

async function cdpKeyDown(cdp, key, modifiers = 0) {
  const spec = resolveKeySpec(key);
  await cdp.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    modifiers,
  });
  if (spec.text && (modifiers & 2) === 0 && (modifiers & 1) === 0 && (modifiers & 4) === 0) {
    await cdp.call('Input.dispatchKeyEvent', {
      type: 'char',
      text: spec.text,
      unmodifiedText: spec.text,
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      modifiers,
    });
  }
}

async function cdpKeyUp(cdp, key, modifiers = 0) {
  const spec = resolveKeySpec(key);
  await cdp.call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    modifiers,
  });
}

async function cdpKey(cdp, key, modifiers = 0) {
  await cdpKeyDown(cdp, key, modifiers);
  await delay(30);
  await cdpKeyUp(cdp, key, modifiers);
}

async function cdpType(cdp, text) {
  for (const ch of text) {
    await cdpKey(cdp, ch);
  }
}

async function cdpMouseMove(cdp, x, y, buttons = 0) {
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons });
}

async function cdpClickPoint(cdp, x, y, button = 'left', clickCount = 1) {
  const buttons = button === 'right' ? 2 : 1;
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount });
  await delay(25);
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount });
}

async function getVisibleRowPoint(cdp, idxOrLast = 0, edgeRight = false) {
  return waitUntil(
    cdp,
    `(() => {
      const wrap = document.querySelector('.ws-packet-list-wrap')?.getBoundingClientRect();
      if (!wrap || wrap.height < 40) return null;
      const vis = Array.from(document.querySelectorAll('tr.ws-pkt-row')).filter((r) => {
        const rr = r.getBoundingClientRect();
        return rr.top >= wrap.top + 28 && rr.bottom <= wrap.bottom - 2;
      });
      if (vis.length === 0) return null;
      const pick = ${idxOrLast === 'last' ? 'vis[vis.length - 1]' : `vis[Math.min(vis.length - 1, ${Number(idxOrLast) || 0})]`};
      const rr = pick.getBoundingClientRect();
      return {
        x: ${edgeRight ? 'Math.min(window.innerWidth - 20, rr.right - 25)' : 'Math.min(window.innerWidth - 40, rr.left + 140)'},
        y: rr.top + rr.height / 2,
      };
    })()`,
    'visible table row',
    5000,
  ).catch(() => null);
}

async function cdpDrag(cdp, x1, y1, x2, y2, steps = 10) {
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1 });
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
  for (let i = 1; i <= steps; i += 1) {
    const x = x1 + ((x2 - x1) * i) / steps;
    const y = y1 + ((y2 - y1) * i) / steps;
    await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 1 });
    await delay(18);
  }
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
}

async function html5DragDrop(cdp, srcExpr, dstExpr) {
  const ok = await evalJs(
    cdp,
    `(() => {
      const src = ${srcExpr};
      if (!src) return false;
      const dt = new DataTransfer();
      const faultId = src.querySelector('[data-fault-id]')?.getAttribute('data-fault-id') || src.getAttribute('data-fault-id') || '';
      if (faultId) dt.setData('text/aegis-fault', faultId);
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return true;
    })()`,
  );
  assert(ok, 'html5DragDrop: dragstart source missing');
  await waitUntil(cdp, `Boolean(${dstExpr})`, `dragover target to mount (${dstExpr})`);
  const dropped = await evalJs(
    cdp,
    `(() => {
      const src = ${srcExpr};
      const dst = ${dstExpr};
      if (!src || !dst) return false;
      const dt = new DataTransfer();
      const faultId = src.querySelector('[data-fault-id]')?.getAttribute('data-fault-id') || src.getAttribute('data-fault-id') || '';
      if (faultId) dt.setData('text/aegis-fault', faultId);
      dst.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return true;
    })()`,
  );
  assert(dropped, 'html5DragDrop: drop target missing');
  await delay(120);
}

async function assertNoOverflow(cdp, label) {
  const info = await evalJs(
    cdp,
    `({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      hdr: (() => { const h = document.querySelector('.top-header'); return h ? [h.scrollWidth, h.clientWidth] : [0,0]; })(),
    })`,
  );
  assert(
    info.scrollW <= info.innerW + 2,
    `${label}: horizontal overflow scrollW=${info.scrollW} > innerW=${info.innerW}`,
  );
  assert(
    info.hdr[0] <= info.hdr[1] + 2,
    `${label}: header overflow ${info.hdr[0]} > ${info.hdr[1]}`,
  );
}

/**
 * Cockpit ergonomics gate: dense Wireshark-grade dissector + zero clipped toolbar controls.
 * Every visible button/input/select in the header, workbench tabs, command deck and filter bar must sit
 * fully inside the viewport AND inside its nearest clipping ancestor.
 */
async function assertCockpitLayout(cdp, label, minRows) {
  const info = await evalJs(
    cdp,
    `(() => {
      const wrap = document.querySelector('.ws-packet-list-wrap')?.getBoundingClientRect();
      const rows = wrap
        ? Array.from(document.querySelectorAll('tr.ws-pkt-row')).filter((r) => {
            const rr = r.getBoundingClientRect();
            return rr.height > 0 && rr.top >= wrap.top + 18 && rr.bottom <= wrap.bottom + 1;
          }).length
        : -1;
      const clipped = [];
      const scopes = ['.top-header', '.trace-wb-head', '.ws-command-deck', '.ws-filter-bar'];
      for (const scope of scopes) {
        const root = document.querySelector(scope);
        if (!root) { clipped.push('missing ' + scope); continue; }
        for (const el of root.querySelectorAll('button, input, select')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (el.closest('.ws-cli-hints, .ws-fault-overflow-menu, .camera-menu, .ws-ac-dropdown')) continue;
          const tag = scope + ' ' + (el.getAttribute('aria-label') || el.textContent.trim().slice(0, 24) || el.className);
          if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) {
            clipped.push('viewport:' + tag);
            continue;
          }
          let p = el.parentElement;
          while (p && p !== document.body) {
            const cs = getComputedStyle(p);
            if (/(hidden|clip|auto|scroll)/.test(cs.overflowX + cs.overflowY)) {
              const pr = p.getBoundingClientRect();
              if (r.left < pr.left - 0.5 || r.right > pr.right + 0.5 || r.top < pr.top - 0.5 || r.bottom > pr.bottom + 0.5) {
                clipped.push('parent:' + tag);
              }
              break;
            }
            p = p.parentElement;
          }
          if (el.tagName === 'BUTTON' && el.scrollWidth > el.clientWidth + 2) clipped.push('text:' + tag);
        }
      }
      return { rows, clipped, w: innerWidth, h: innerHeight };
    })()`,
  );
  assert(info.clipped.length === 0, `${label}: clipped controls at ${info.w}x${info.h}: ${JSON.stringify(info.clipped)}`);
  if (minRows > 0) {
    assert(info.rows >= minRows, `${label}: expected >= ${minRows} fully visible packet rows at ${info.w}x${info.h}, got ${info.rows}`);
  }
  return info;
}

async function setViewport(cdp, width, height) {
  await cdp.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await delay(450);
}

async function screenshotPng(cdp, outPath) {
  const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
  await fsp.writeFile(outPath, Buffer.from(data, 'base64'));
}

async function installDownloadHook(cdp) {
  await evalJs(
    cdp,
    `(() => {
      window.__aegisDownloads = [];
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.hasAttribute('download')) {
          window.__aegisDownloads.push({ download: this.download, href: this.href });
        }
        return origClick.apply(this, arguments);
      };
    })()`,
  );
}

async function openReady(cdp, url, width = 1920, height = 1080) {
  await cdp.call('Page.bringToFront');
  await cdp.call('Page.navigate', { url: 'about:blank' });
  await delay(150);
  await cdp.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.call('Page.navigate', { url });
  await waitUntil(
    cdp,
    `document.readyState === 'complete' && window.__aegisModelsLoaded && document.querySelectorAll('.ws-pkt-row').length >= 1`,
    `cockpit ready at ${url}`,
    25000,
  );
  await delay(250);
  await installDownloadHook(cdp);
}

async function setSelectValue(cdp, selector, val) {
  await evalJs(
    cdp,
    `(() => {
      const sel = document.querySelector(${JSON.stringify(selector)});
      if (!sel) throw new Error('Missing select: ' + ${JSON.stringify(selector)});
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, ${JSON.stringify(val)});
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  );
}

async function setInputValue(cdp, selector, val) {
  await evalJs(
    cdp,
    `(() => {
      const inp = document.querySelector(${JSON.stringify(selector)});
      if (!inp) throw new Error('Missing input: ' + ${JSON.stringify(selector)});
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(val)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  );
}

async function assertTourDock(cdp, showHex = false) {
  const clipped = await evalJs(cdp, `(() => {
    const card = document.querySelector('.judge-tour-card').getBoundingClientRect();
    const selectors = ['.split-stage', '.trace-wb-body'${showHex ? ", '.ws-hex-scroll'" : ''}];
    return selectors.filter((selector) => {
      const region = document.querySelector(selector)?.getBoundingClientRect();
      return !region || (card.bottom > region.top + 1 && card.top < region.bottom - 1 &&
        card.right > region.left + 1 && card.left < region.right - 1);
    });
  })()`);
  assert(clipped.length === 0, `Judge Tour must sit outside the 3D stage and packet details: ${clipped}`);
}

async function assertPolicyLayout(cdp, motorOff, allOff = false) {
  const actual = await evalJs(cdp, `(() => {
    const content = (selector) => Array.from(document.querySelectorAll(selector), (el) => el.textContent.trim());
    const main = document.querySelector('.secpol-sandbox');
    const pane = main.getBoundingClientRect();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.top >= pane.top - 1 && r.bottom <= Math.min(pane.bottom, innerHeight) + 1;
    };
    const required = ['.policy-rule', '.policy-actions button', '.policy-compare-table tr', '.policy-diff', '.policy-verdict', '.policy-axis-card', '.policy-outcome'];
    const clipped = required.flatMap((selector) => Array.from(main.querySelectorAll(selector))
      .filter((el) => !visible(el)).map((el) => ({ selector, text: el.textContent.trim().slice(0, 60), bottom: el.getBoundingClientRect().bottom })));
    const voids = Array.from(main.querySelectorAll('.policy-col'), (col) => {
      const cards = [...col.children];
      return [pane.bottom - cards.at(-1).getBoundingClientRect().bottom,
        ...cards.slice(1).map((card, i) => card.getBoundingClientRect().top - cards[i].getBoundingClientRect().bottom)];
    }).flat();
    const stage = document.querySelector('.split-stage');
    const split = !!document.querySelector('.trace-workbench.layout-split') && stage?.getBoundingClientRect().height > 0;
    const cards = Array.from(document.querySelectorAll('.policy-outcome'), (el) => el.getBoundingClientRect());
    const aboveFold = cards.filter((r) => r.top >= pane.top && r.bottom <= Math.min(pane.bottom, innerHeight) + 1).length;
    const diffGap = Array.from(document.querySelectorAll('.policy-diff-body'), (body) => {
      const rows = body.querySelectorAll('.policy-diff-row');
      return body.getBoundingClientRect().bottom - rows[rows.length - 1].getBoundingClientRect().bottom;
    });
    return { aboveFold, paneBottom: pane.bottom, cardBottoms: cards.map((r) => r.bottom), diffGap, clipped, voids, split,
      scrollOverflow: main.scrollHeight - main.clientHeight, telemetryRows: main.querySelectorAll('.policy-compare-table tbody tr').length, labels: content('.policy-rule-label'), telemetry: content('.pct-mono').slice(0, 2) };
  })()`);
  const state = allOff
    ? { deny_ivi_motor_write: false, deny_ivi_brake_write: false, shm_handle_pid_scope: false, sched_sporadic_budget: false, watchdog_35ms: false }
    : { deny_ivi_motor_write: !motorOff };
  const { mono } = evaluatePolicy(state).simulation;
  const mph = (mps) => `${(mps * 2.23694).toFixed(0)} mph`;
  assert(actual.labels[0] === 'Omit aegis/motor_write from aegis_ivi_t' &&
    actual.labels[1] === 'Omit aegis/brake_write from aegis_ivi_t', `QNX allow-list switch labels: ${actual.labels}`);
  assert(actual.telemetry[0] === `COLLISION · ${mono.stopMarginM.toFixed(2)} m` &&
    actual.telemetry[1] === `${mph(mono.peakSpeedMps)} peak · ${mph(mono.impactSpeedMps)} impact`,
    `Comparison shows live simulated Monolithic outcome: ${actual.telemetry}`);
  assert(actual.aboveFold === 5, `All five attack outcomes above the fold, saw ${actual.aboveFold} (pane ends at ${actual.paneBottom}, cards end at ${actual.cardBottoms})`);
  assert(actual.diffGap.every((gap) => gap <= 10), `Diff heights follow content: ${actual.diffGap}`);
  if (allOff) {
    assert(actual.split, 'All-weakened policy evidence must be captured in Split with 3D visible');
    assert(actual.telemetryRows === 6 && actual.clipped.length === 0, `All policy evidence above the fold: ${JSON.stringify(actual)}`);
    assert(actual.scrollOverflow === 0, `Policy sandbox scroll overflow: ${actual.scrollOverflow}px`);
    assert(actual.voids.every((gap) => gap <= 120), `Policy column gaps: ${actual.voids}`);
  }
}

async function assertForensicsSplitLayout(cdp) {
  const layout = await evalJs(cdp, `(() => {
    const grid = document.querySelector('.ws-copilot-grid');
    const boundary = grid.getBoundingClientRect();
    const fits = (el) => {
      const r = el?.getBoundingClientRect();
      return r && r.height > 0 && r.top >= boundary.top && r.bottom <= Math.min(boundary.bottom, innerHeight) + 1;
    };
    const discovery = grid.querySelector('.discovery-card');
    return {
      split: !!document.querySelector('.trace-workbench.layout-split') && document.querySelector('.split-stage').clientHeight > 0,
      processCount: Number(discovery.querySelector('.discovery-stats b')?.textContent),
      discoveryFits: fits(discovery) && fits(discovery.querySelector('#discovery-starvation')),
      causalSteps: [...grid.querySelectorAll('.copilot-chain-item')].filter(fits).length,
      verdict: grid.querySelector('.compliance-text')?.textContent || '',
      sporadic: [...grid.querySelectorAll('.copilot-chain-item')]
        .find((step) => step.textContent.includes('SCHED_SPORADIC'))?.textContent || '',
      priorityDevice: [...discovery.querySelectorAll('.discovery-band')].some((band) => (band.title || band.textContent).includes('/dev/')),
    };
  })()`);
  assert(layout.split && layout.discoveryFits && layout.causalSteps >= 6, `Forensics evidence above the fold in Split: ${JSON.stringify(layout)}`);
  assert(layout.processCount === 34 && !layout.priorityDevice, `Fused topology excludes device nodes from processes and bands: ${JSON.stringify(layout)}`);
  assert(layout.verdict.includes(', 7 SCHED_SPORADIC demotion(s), 7 SCHED_SPORADIC replenishment(s),'), layout.verdict);
  assert(/demoted aegis-infotainment.*#2385, T7.*replenishment restored prio 2 -> 10 at #470, T5/.test(layout.sporadic), layout.sporadic);
}

async function captureChampionshipScreens(cdp, baseUrl) {
  await fsp.mkdir(CHAMPIONSHIP_SCREENS, { recursive: true });
  const capture = async (name) => {
    await delay(350);
    await screenshotPng(cdp, path.join(CHAMPIONSHIP_SCREENS, name));
    cdp.assertClean(name);
    console.log(`[capture] ${name}`);
  };
  const tab = (label) => evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent.includes(${JSON.stringify(label)}))?.click()`);
  const assertXraySkyDock = async () => {
    const dock = await evalJs(cdp, `(() => {
      const stage = document.querySelector('.split-stage').getBoundingClientRect();
      const mono = document.querySelector('.xray-monolith-box').getBoundingClientRect();
      const qnx = document.querySelector('.xray-qnx-wrap').getBoundingClientRect();
      const cards = [...document.querySelectorAll('.xray-sandbox-card')];
      const rows = new Set(cards.map((card) => card.getBoundingClientRect().top));
      return {
        top: mono.top - stage.top,
        height: Math.max(mono.height, qnx.height),
        bottom: Math.max(mono.bottom, qnx.bottom),
        dividerClear: mono.right < stage.width / 2 && qnx.left > stage.width / 2,
        chips: cards.length,
        rows: rows.size,
      };
    })()`);
    assert(dock.top === 26 && dock.height <= 62 && dock.bottom < 205 && dock.dividerClear &&
      dock.chips === 5 && dock.rows === 1, `X-Ray dock extends outside the sky strip: ${JSON.stringify(dock)}`);
  };
  const scenario = `${baseUrl}/?scenario=chaos_storm&tick=24&paused=1`;
  await openReady(cdp, scenario);
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('SHA-256')`, 'Verified chaos_storm preset');
  await assertCockpitLayout(cdp, 'Dark capture', 13);
  await capture('01-cockpit-1080p-dark.png');

  await openReady(cdp, `${scenario}&theme=light`, 1280, 800);
  await assertCockpitLayout(cdp, 'Light capture', 3);
  const cliWidth = await evalJs(cdp, `document.querySelector('.ws-cli-form').getBoundingClientRect().width`);
  assert(cliWidth > 400, `Expected a >400px Light-mode CLI, got ${cliWidth}px`);
  await capture('02-cockpit-1280x800-light.png');

  await openReady(cdp, `${scenario}&xray=1`);
  await tab('Scheduler');
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-sched-svg'))`, 'Scheduler rendered');
  const axes = await evalJs(cdp, `[...document.querySelectorAll('.ws-chart-frame')].map((chart) => ({
    labels: [...chart.querySelectorAll('.ws-chart-xaxis span')].map((tick) => tick.textContent),
    size: parseFloat(getComputedStyle(chart.querySelector('.ws-chart-xaxis')).fontSize),
    gridlines: chart.querySelectorAll('.curve-time-gridline').length,
  }))`);
  assert(axes.length === 2, `Expected both EV charts, got ${axes.length}`);
  for (const axis of axes) {
    assert(axis.labels.join(' ') === 'T1 T15 T30 T45 T60 T75', `Incorrect chart ticks: ${axis.labels}`);
    assert(axis.size >= 11 && axis.size <= 11.5 && axis.gridlines === axis.labels.length, JSON.stringify(axis));
  }
  await assertXraySkyDock();
  await capture('03-scheduler-xray.png');

  await openReady(cdp, scenario);
  await evalJs(cdp, `document.querySelector('.judge-tour-trigger')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.judge-tour-spotlight')) && document.querySelector('.judge-tour-step')?.textContent.trim() === '1/5'`, 'Judge Tour dock rendered');
  await assertTourDock(cdp);
  await assertXraySkyDock();
  await capture('04-judge-tour.png');
  await openReady(cdp, scenario);
  await tab('Policy Sandbox');
  await waitUntil(cdp, `document.querySelectorAll('[data-rule-id]').length === 5`, 'Policy Sandbox rendered');
  await evalJs(cdp, `document.querySelectorAll('[data-rule-id]').forEach((rule) => rule.click())`);
  await waitUntil(cdp, `document.querySelectorAll('[data-rule-id][aria-checked="false"]').length === 5`, 'All five protections disabled');
  await assertPolicyLayout(cdp, true, true);
  await capture('05-secpol-sandbox.png');

  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent.includes('Fused'))?.click()`);
  await tab('AI Forensics');
  await waitUntil(cdp, `(document.querySelector('.ws-head-badge')?.textContent || '').includes('50,661')`, 'Fused evidence loaded');
  await waitUntil(cdp, `Boolean(document.querySelector('.discovery-band.unrecorded')) && Boolean(document.querySelector('.discovery-generic-btn'))`, 'AI discloses fast-mode priorities and generic import');
  await assertForensicsSplitLayout(cdp);
  await capture('06-ai-forensics.png');

  await openReady(cdp, `${scenario}&traceLayout=full&traceSource=fused`);
  await tab('Target & Proof');
  await waitUntil(cdp, `document.querySelector('.wb-tab[aria-selected="true"]')?.textContent.includes('Target & Proof') &&
    document.querySelectorAll('.slog-line').length >= 8`, 'Target evidence and system logs rendered');
  const proofAtTop = await evalJs(cdp, `document.querySelector('.ws-proof-grid').scrollTop === 0 &&
    [...document.querySelectorAll('.slog-process')].some((name) =>
      name.textContent === 'aegis_infotainment' && name.clientWidth >= 140 && name.scrollWidth <= name.clientWidth)`);
  assert(proofAtTop, 'Target & Proof starts at the top with full infotainment process name');
  const proofColumns = await evalJs(cdp, `[...document.querySelectorAll('.ws-proof-col')].map((column) => {
    const card = column.lastElementChild;
    const bottom = card.getBoundingClientRect().bottom;
    return { bottom, voidPx: bottom - card.lastElementChild.getBoundingClientRect().bottom };
  })`);
  assert(proofColumns.length === 3 && proofColumns.every(({ bottom, voidPx }) =>
    bottom >= 1060 && bottom <= 1070 && voidPx <= 40), `Target & Proof columns do not fit: ${JSON.stringify(proofColumns)}`);
  await capture('07-target-proof.png');

  await openReady(cdp, scenario.replace('tick=24', 'tick=22'));
  await waitUntil(cdp, `document.querySelector('.telemetry-rail.right')?.textContent.includes('AEB 100%')`, 'Captured QNX AEB at 100%');
  await evalJs(cdp, `document.querySelector('button[aria-label="Camera preset"]')?.click()`);
  await evalJs(cdp, `[...document.querySelectorAll('.camera-menu-item')].find((item) => item.textContent.includes('Wheel & Brake Detail'))?.click()`);
  await waitUntil(cdp, `document.querySelector('button[aria-label="Camera preset"]')?.textContent.includes('Wheel & Brake Detail')`, 'Wheel & Brake camera selected');
  await evalJs(cdp, `document.querySelector('button[title^="Toggle Docked Kernel & IPC Packet Inspector"]')?.click()`);
  await waitUntil(cdp, `!document.querySelector('.trace-workbench') && document.querySelector('.split-stage').clientHeight > 800`, 'Expanded live 3D view');
  await capture('08-ev-studio-closeup.png');
}

async function runCockpitSuite(cdp, baseUrl, isStatic) {
  const tag = isStatic ? 'STATIC_DOCS' : 'LIVE_BRIDGE';
  console.log(`\n[ui-e2e] === Running Full Interactive Suite (${tag}) ===`);
  cdp.clearTelemetry();

  await openReady(cdp, `${baseUrl}/index.html`);
  await assertNoOverflow(cdp, `${tag} initial`);

  // ---- SECTION 0: DECLUTTERED COCKPIT LAYOUT (>=13 rows @1080p, zero clipping @1080p & 1280x800, dark & light) ----
  console.log(`[ui-e2e] [${tag}] 0. Cockpit ergonomics: >=13 dissector rows @1920x1080 split, zero clipped controls (dark+light, 1080p+800p)`);
  await setSelectValue(cdp, 'select.preset-select', 'chaos_storm');
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('SHA-256') && document.querySelectorAll('tr.ws-pkt-row').length >= 14`, 'chaos_storm loaded for layout gate');
  assert(await hasEl(cdp, '.ws-command-deck .ws-cli-input'), 'qnx> CLI lives inside the unified Command Deck');
  assert(await hasEl(cdp, '.ws-command-deck .ws-fault-chip-btn'), 'Fault palette lives inside the unified Command Deck');
  assert(await hasEl(cdp, '.ws-filter-bar .ws-quick-chips'), 'Quick filter chips share the display-filter toolbar');
  assert(!(await hasEl(cdp, '.trace-workbench > .ws-cli-bar')) && !(await hasEl(cdp, '.trace-workbench > .ws-injector-bar')), 'No stacked standalone CLI/injector strips');
  const deckH = await evalJs(cdp, `Math.round(document.querySelector('.ws-command-deck').getBoundingClientRect().height)`);
  assert(deckH <= 40, `Command Deck is a single compact strip at 1920px (h=${deckH})`);
  const dark1080 = await assertCockpitLayout(cdp, `${tag} dark 1920x1080`, 13);
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  await delay(200);
  await assertCockpitLayout(cdp, `${tag} light 1920x1080`, 13);
  await setViewport(cdp, 1280, 800);
  await assertNoOverflow(cdp, `${tag} light 1280x800`);
  await assertCockpitLayout(cdp, `${tag} light 1280x800`, 3);
  const cliWidth1280 = await evalJs(cdp, `Math.round(document.querySelector('.ws-cli-input')?.getBoundingClientRect().width || 0)`);
  assert(cliWidth1280 >= 240, `${tag} 1280x800 qnx> CLI input must be >= 240px wide, got ${cliWidth1280}px`);
  await evalJs(cdp, `document.querySelector('.ws-overflow-btn')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-fault-overflow-menu'))`, '1280px fault overflow menu opened');
  await evalJs(cdp, `document.querySelector('.ws-overflow-btn')?.click()`);
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  await delay(200);
  await assertNoOverflow(cdp, `${tag} dark 1280x800`);
  await assertCockpitLayout(cdp, `${tag} dark 1280x800`, 3);
  await setViewport(cdp, 1920, 1080);
  console.log(`[ui-e2e] [${tag}] Layout gate: ${dark1080.rows} visible packet rows @1920x1080, 0 clipped controls in 4 viewport/theme combos`);

  // ---- SECTION 1: TOP HEADER & PLAYBACK CONTROLS ----
  console.log(`[ui-e2e] [${tag}] 1. Top Header Bar, Scenarios, Playback, Camera, X-Ray, Theme, Splitter`);

  // Scenario dropdown: switch all 8 presets
  const presets = [
    ['baseline_cruise', 'SHA-256'],
    ['kill_lidar', 'SHA-256'],
    ['segv_planner', 'SHA-256'],
    ['cpu_flood', 'SHA-256'],
    ['rogue_brake', 'SHA-256'],
    ['rogue_motor', 'SHA-256'],
    ['chaos_storm', 'SHA-256'],
    ['', 'Interactive Sandbox'],
  ];
  for (const [val, expectBadge] of presets) {
    await setSelectValue(cdp, 'select.preset-select', val);
    await waitUntil(
      cdp,
      `(() => {
        const sel = document.querySelector('select.preset-select')?.value;
        const badge = document.querySelector('.target-status-pill')?.textContent || '';
        return sel === ${JSON.stringify(val)} && badge.includes(${JSON.stringify(expectBadge)});
      })()`,
      `preset ${val || 'sandbox'}`,
    );
  }

  // Verify Play from end wraps to T1 cleanly via Space & Play button
  await setSelectValue(cdp, 'select.preset-select', 'rogue_motor');
  await waitUntil(
    cdp,
    `document.querySelector('select.preset-select')?.value === 'rogue_motor' &&
     (document.querySelector('.target-status-pill')?.textContent || '').includes('SHA-256') &&
     Number(document.querySelector('input.scrubber-range')?.max || 0) >= 70`,
    'rogue_motor replay loaded',
  );
  // Scrub to end (T74) and pause (real click on right edge + input/change sync)
  const scrubRight = await evalJs(cdp, `(() => { const r = document.querySelector('input.scrubber-range').getBoundingClientRect(); return { x: r.right - 2, y: r.top + r.height / 2 }; })()`);
  await cdpClickPoint(cdp, scrubRight.x, scrubRight.y);
  await evalJs(
    cdp,
    `(() => {
      const inp = document.querySelector('input.scrubber-range');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, inp.max);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    })()`,
  );
  await waitUntil(
    cdp,
    `document.querySelector('input.scrubber-range')?.value === document.querySelector('input.scrubber-range')?.max &&
     document.querySelector('button.scrubber-play-btn')?.getAttribute('aria-label') === 'Play simulation'`,
    'scrub to final tick',
  );
  // Press Space -> must wrap to T1..T5 and play!
  await evalJs(cdp, `document.body.focus()`);
  await cdpKey(cdp, ' ');
  await waitUntil(
    cdp,
    `(() => {
      const t = Number((document.querySelector('.timeline-tick')?.textContent || '').replace('T', ''));
      return t >= 1 && t < 40;
    })()`,
    'Space wraps end -> T1 and plays',
  );
  // Pause button stops advance
  await evalJs(cdp, `document.querySelector('button.scrubber-play-btn')?.click()`);
  const tPause1 = await evalJs(cdp, `document.querySelector('.timeline-tick')?.textContent`);
  await delay(250);
  const tPause2 = await evalJs(cdp, `document.querySelector('.timeline-tick')?.textContent`);
  assert(tPause1 === tPause2, `Pause button stopped advancing (${tPause1} vs ${tPause2})`);

  // Scrub backward to T22 and verify Follow 3D updates selected row tick to T22
  await setInputValue(cdp, 'input.scrubber-range', '21');
  await waitUntil(
    cdp,
    `document.querySelector('.timeline-tick')?.textContent?.trim() === 'T22' &&
     document.querySelector('tr.ws-pkt-row.selected .col-tick')?.textContent?.trim() === 'T22'`,
    'scrubber T22 synced Follow 3D row',
  );
  // Scrub back to T5 and verify header phase badge tracks T5 -> CRUISING cleanly
  await setInputValue(cdp, 'input.scrubber-range', '4');
  await waitUntil(
    cdp,
    `document.querySelector('.timeline-tick')?.textContent?.trim() === 'T5' &&
     (document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING')`,
    'scrubber T5 updated phase pill back to CRUISING',
  );

  // Test Reset button & R hotkey
  await evalJs(cdp, `document.querySelector('button[aria-label="Reset continuous cruise"]')?.click()`);
  await waitUntil(
    cdp,
    `(document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING') &&
     (document.querySelector('.target-status-pill')?.textContent || '').includes('Interactive Sandbox')`,
    'Restart button resets to Interactive Sandbox',
  );

  // Trigger Chaos Storm in Interactive Sandbox -> verify SIGNAL & PULSE packets appear + R hotkey resets
  await evalJs(cdp, `document.querySelector('[data-fault-id="chaos_storm"]')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.rail-status')?.textContent || '').includes('KILLED')`, 'Chaos Storm triggered');
  await setInputValue(cdp, '.ws-filter-input', 'proto == SIGNAL || proto == PULSE');
  await waitUntil(
    cdp,
    `(() => {
      const m = document.querySelector('.ws-match-count')?.textContent || '';
      const n = Number(m.split('/')[0].replace(/[^0-9]/g, ''));
      const txt = document.querySelector('.ws-packet-table')?.innerText || '';
      return n >= 2 && (txt.includes('SIGKILL') || txt.includes('PULSE') || txt.includes('WATCHDOG'));
    })()`,
    'Interactive Sandbox emitted SIGNAL & PULSE watchdog packets',
  );
  await evalJs(cdp, `document.querySelector('.ws-filter-clear')?.click()`);
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'r');
  await waitUntil(
    cdp,
    `(document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING') &&
     !(document.querySelector('.rail-status')?.textContent || '').includes('KILLED')`,
    'R hotkey resets Chaos Storm cleanly',
  );

  // LiDAR & Swerve toggles
  const lidarBefore = await evalJs(cdp, `document.querySelector('button[title*="180-ray"]')?.getAttribute('aria-pressed')`);
  await cdpKey(cdp, 'l');
  const lidarAfter = await evalJs(cdp, `document.querySelector('button[title*="180-ray"]')?.getAttribute('aria-pressed')`);
  assert(lidarBefore === 'true' && lidarAfter === 'false', 'L hotkey toggled LiDAR');
  await evalJs(cdp, `document.querySelector('button[title*="180-ray"]')?.click()`);
  assert((await evalJs(cdp, `document.querySelector('button[title*="180-ray"]')?.getAttribute('aria-pressed')`)) === 'true', 'LiDAR re-enabled');

  // Verify Swerve toggle actually enables/disables lane change
  await evalJs(cdp, `document.querySelector('button[title*="evasive lane change"]')?.click()`);
  assert((await evalJs(cdp, `document.querySelector('button[title*="evasive lane change"]')?.getAttribute('aria-pressed')`)) === 'false', 'Swerve OFF');
  await evalJs(cdp, `document.querySelector('button[data-fault-id="cutin_hazard"]')?.click()`);
  await delay(500);
  await evalJs(cdp, `document.querySelector('button[title*="evasive lane change"]')?.click()`);
  assert((await evalJs(cdp, `document.querySelector('button[title*="evasive lane change"]')?.getAttribute('aria-pressed')`)) === 'true', 'Swerve ON');
  await cdpKey(cdp, 'r');

  // Camera dropdown + all 5 presets + outside click + C hotkey + 3D orbit/dblclick
  const camBtnBox = await evalJs(
    cdp,
    `(() => { const r = document.querySelector('button[aria-label="Camera preset"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  await cdpClickPoint(cdp, camBtnBox.x, camBtnBox.y);
  await waitUntil(cdp, `document.querySelectorAll('.camera-menu-item').length === 5`, '5 camera presets visible');
  for (const idx of [1, 2, 3, 4, 0]) {
    if (idx !== 1) await cdpClickPoint(cdp, camBtnBox.x, camBtnBox.y);
    await evalJs(cdp, `document.querySelectorAll('.camera-menu-item')[${idx}]?.click()`);
    await delay(80);
  }
  await cdpClickPoint(cdp, camBtnBox.x, camBtnBox.y);
  assert(await hasEl(cdp, '.camera-menu'), 'camera menu open');
  await cdpClickPoint(cdp, 20, 80);
  await waitUntil(cdp, `!document.querySelector('.camera-menu')`, 'camera menu dismissed on outside click');
  const camBeforeC = await evalJs(cdp, `document.querySelector('button[aria-label="Camera preset"]')?.textContent`);
  await cdpKey(cdp, 'c');
  const camAfterC = await evalJs(cdp, `document.querySelector('button[aria-label="Camera preset"]')?.textContent`);
  assert(camBeforeC !== camAfterC, `C hotkey cycled camera (${camBeforeC} -> ${camAfterC})`);
  // Orbit drag + double-click on 3D canvas
  const canvasBox = await evalJs(cdp, `(() => { const r = document.querySelector('canvas.split-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.72, y: r.top + r.height * 0.45 }; })()`);
  await cdpDrag(cdp, canvasBox.x, canvasBox.y, canvasBox.x + 80, canvasBox.y - 25, 6);
  await cdpClickPoint(cdp, canvasBox.x, canvasBox.y, 'left', 2);

  // Modifier hotkey guard: Ctrl+C, Ctrl+T, Ctrl+L must NOT change camera/theme/LiDAR
  const guardBefore = await evalJs(
    cdp,
    `({
      cam: document.querySelector('button[aria-label="Camera preset"]')?.textContent,
      theme: document.documentElement.dataset.theme,
      lidar: document.querySelector('button[title*="180-ray"]')?.getAttribute('aria-pressed'),
    })`,
  );
  await cdpKey(cdp, 'c', 2);
  await cdpKey(cdp, 't', 2);
  await cdpKey(cdp, 'l', 2);
  const guardAfter = await evalJs(
    cdp,
    `({
      cam: document.querySelector('button[aria-label="Camera preset"]')?.textContent,
      theme: document.documentElement.dataset.theme,
      lidar: document.querySelector('button[title*="180-ray"]')?.getAttribute('aria-pressed'),
    })`,
  );
  assert(JSON.stringify(guardBefore) === JSON.stringify(guardAfter), 'Ctrl modifier combos ignored by single-key shortcuts');

  // X-Ray overlay + ECU popover trigger + drag-drop onto X-Ray card
  await cdpKey(cdp, 'x');
  await waitUntil(cdp, `document.querySelectorAll('.xray-sandbox-card').length === 5`, 'X hotkey opens 5 X-Ray cards');
  await evalJs(cdp, `document.querySelectorAll('.xray-sandbox-card')[0]?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.xray-popover button.trigger'))`, 'X-Ray ECU popover opened');
  await waitUntil(cdp, `Boolean(document.activeElement?.classList.contains('icon-close-btn'))`, 'X-Ray ECU popover focused close button');
  await evalJs(cdp, `document.querySelector('.xray-popover button.trigger')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.xray-overlay')?.textContent || '').includes('Killed')`, 'X-Ray popover trigger injected fault');
  await html5DragDrop(cdp, `document.querySelector('[data-fault-id="rogue_motor"]')?.closest('.ws-fault-chip-wrap')`, `document.querySelectorAll('.xray-sandbox-card')[2]`);
  await delay(150);
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.querySelector('.xray-popover') && document.activeElement === document.querySelectorAll('.xray-sandbox-card')[0]`, 'Escape closed X-Ray popover and returned focus to ECU card');
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'x');
  await waitUntil(cdp, `!document.querySelector('.xray-overlay')`, 'X hotkey closed X-Ray');
  await cdpKey(cdp, 'r');

  // Theme toggle (Dark -> Light -> Dark) + overflow checks
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  assert((await evalJs(cdp, `document.documentElement.dataset.theme`)) === 'light', 'Light theme activated');
  await assertNoOverflow(cdp, `${tag} light`);
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  assert((await evalJs(cdp, `document.documentElement.dataset.theme`)) === 'dark', 'Dark theme restored');

  // Horizontal splitter drag + Debugger collapse/reopen
  const splitBefore = await evalJs(cdp, `document.querySelector('.split-stage')?.getBoundingClientRect().height`);
  const gripBox = await evalJs(cdp, `(() => { const r = document.querySelector('.wb-splitter-handle').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdpDrag(cdp, gripBox.x, gripBox.y, gripBox.x, gripBox.y - 85, 8);
  const splitAfter = await evalJs(cdp, `document.querySelector('.split-stage')?.getBoundingClientRect().height`);
  assert(splitAfter < splitBefore - 30, `Splitter dragged up cleanly (${splitBefore} -> ${splitAfter})`);
  await cdpDrag(cdp, gripBox.x, gripBox.y - 85, gripBox.x, gripBox.y, 8);
  await cdpKey(cdp, 'e');
  await waitUntil(cdp, `!document.querySelector('.trace-workbench')`, 'E hotkey collapsed Debugger');
  await cdpKey(cdp, 'e');
  await waitUntil(cdp, `Boolean(document.querySelector('.trace-workbench'))`, 'E hotkey reopened Debugger');

  // ---- SECTION 2: DRIVING THE CAR, ROAD HAZARDS & DROP TARGETS ----
  console.log(`[ui-e2e] [${tag}] 2. WASD/Arrow Driving, Replay->Sandbox Auto-Exit, Input Isolation, Road Hazard & Drops`);

  // Place road hazard via Hazard button + 3D click
  await evalJs(cdp, `document.querySelector('button[title*="road hazard"]')?.click()`);
  const rightRoadPt = await evalJs(cdp, `(() => { const r = document.querySelector('canvas.split-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.75, y: r.top + r.height * 0.56 }; })()`);
  await cdpClickPoint(cdp, rightRoadPt.x, rightRoadPt.y);
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('HAZARD')`, 'Placed road hazard via 3D click');
  await cdpKey(cdp, 'r');
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING')`, 'Reset cleared road hazard');

  // Drive manually: S brakes down to 0 mph and holds on release; W+D accelerates & steers
  await evalJs(cdp, `document.body.focus()`);
  await cdpKeyDown(cdp, 's');
  await waitUntil(
    cdp,
    `(() => {
      const m = (document.querySelector('.telemetry-rail.right .rm-speed')?.textContent || '').match(/(\\d+)\\s*mph/);
      return m && Number(m[1]) === 0;
    })()`,
    'S key braked QNX EV to 0 mph',
    12000,
  );
  await cdpKeyUp(cdp, 's');
  await delay(500);
  const stoppedHold = await evalJs(cdp, `document.querySelector('.telemetry-rail.right .rm-speed')?.textContent`);
  assert(stoppedHold?.startsWith('0 '), `Releasing S held 0 mph without unintended bounce (got ${stoppedHold})`);
  await cdpKeyDown(cdp, 'w');
  await cdpKeyDown(cdp, 'd');
  await waitUntil(
    cdp,
    `(() => {
      const m = (document.querySelector('.telemetry-rail.right .rm-speed')?.textContent || '').match(/(\\d+)\\s*mph/);
      return m && Number(m[1]) >= 12;
    })()`,
    'W+D accelerated EV cleanly from 0 mph',
    8000,
  );
  await cdpKeyUp(cdp, 'w');
  await cdpKeyUp(cdp, 'd');
  await cdpKey(cdp, 'r');

  // WASD from Verified Replay auto-switches into Interactive Sandbox
  await setSelectValue(cdp, 'select.preset-select', 'rogue_motor');
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('SHA-256')`, 'entered Replay');
  await cdpKey(cdp, 'w');
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('Interactive Sandbox')`, 'W in Replay switched to Interactive Sandbox');
  await cdpKey(cdp, 'r');

  // Typing wasdrcxl inside inputs MUST NOT trigger hotkeys
  const inputTestBefore = await evalJs(cdp, `({ theme: document.documentElement.dataset.theme, cam: document.querySelector('button[aria-label="Camera preset"]')?.textContent })`);
  await evalJs(cdp, `document.querySelector('.ws-filter-input')?.focus()`);
  await cdpType(cdp, 'wasdrcxl');
  await delay(80);
  await evalJs(cdp, `document.querySelector('.ws-cli-input')?.focus()`);
  await cdpType(cdp, 'wasdrcxl');
  await delay(80);
  const inputTestAfter = await evalJs(cdp, `({ theme: document.documentElement.dataset.theme, cam: document.querySelector('button[aria-label="Camera preset"]')?.textContent, xray: Boolean(document.querySelector('.xray-overlay')) })`);
  assert(
    inputTestBefore.theme === inputTestAfter.theme && inputTestBefore.cam === inputTestAfter.cam && !inputTestAfter.xray,
    'Typing inside inputs did NOT trigger global hotkeys',
  );
  await evalJs(cdp, `document.querySelector('button.ws-filter-clear')?.click()`);
  await evalJs(
    cdp,
    `(() => {
      const c = document.querySelector('.ws-cli-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(c, '');
      c.dispatchEvent(new Event('input', { bubbles: true }));
      c.blur();
    })()`,
  );
  await cdpKey(cdp, 'r');

  // HUD ECU pill click + Drag fault onto 3D drop zone + onto ECU pill
  await evalJs(cdp, `document.querySelectorAll('.rail-ecu-pill')[2]?.click()`);
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('PANIC')`, 'HUD Motor pill click injected fault');
  await cdpKey(cdp, 'r');
  await html5DragDrop(cdp, `document.querySelector('[data-fault-id="segv_planner"]')?.closest('.ws-fault-chip-wrap')`, `document.querySelector('[data-drop-target="planner"]')`);
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('PANIC')`, 'Drag chip onto 3D drop target injected fault');
  await cdpKey(cdp, 'r');
  await html5DragDrop(cdp, `document.querySelector('[data-fault-id="cpu_flood"]')?.closest('.ws-fault-chip-wrap')`, `document.querySelectorAll('.rail-ecu-pill')[4]`);
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('PANIC')`, 'Drag chip onto HUD ECU pill injected fault');
  await cdpKey(cdp, 'r');

  // ---- SECTION 3: FAULT INJECTOR BAR & QNX> CLI ----
  console.log(`[ui-e2e] [${tag}] 3. Fault Chips, Stage Storm Tray, Source Pills & qnx> CLI`);
  await evalJs(cdp, `document.querySelector('.ws-fault-stage-btn')?.click()`);
  await evalJs(cdp, `document.querySelectorAll('.ws-fault-stage-btn')[2]?.click()`);
  await waitUntil(cdp, `document.querySelectorAll('.ws-tray-badge').length === 2`, 'Staged 2 faults in tray');
  await html5DragDrop(cdp, `document.querySelector('[data-fault-id="cpu_flood"]')?.closest('.ws-fault-chip-wrap')`, `document.querySelector('.ws-storm-tray')`);
  await waitUntil(cdp, `document.querySelectorAll('.ws-tray-badge').length === 3`, 'Dragged 3rd fault into tray');
  await evalJs(cdp, `document.querySelector('.ws-tray-badge')?.click()`);
  assert((await evalJs(cdp, `document.querySelectorAll('.ws-tray-badge').length`)) === 2, 'Clicked badge unstaged 1 fault');
  await evalJs(cdp, `document.querySelector('.ws-tray-ignite')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('PANIC')`, 'Ignite fired compound faults');
  await evalJs(cdp, `document.querySelector('.ws-fault-stage-btn')?.click()`);
  await evalJs(cdp, `document.querySelector('.ws-tray-clear')?.click()`);
  assert((await evalJs(cdp, `document.querySelectorAll('.ws-tray-badge').length`)) === 0, 'Clear emptied tray');
  await evalJs(cdp, `document.querySelector('.ws-action-btn.reset')?.click()`);

  // CLI commands & history
  const cliCmds = [
    ['help', 'Commands:'],
    ['kill -9 mono', 'aegis-mono'],
    ['segv planner', 'SIGSEGV'],
    ['devctl /dev/aegis/motor +350Nm uid 200', 'EPERM'],
    ['devctl /dev/aegis/actuator 0% uid 200', 'EPERM'],
    ['hog 450ms', 'CPU'],
    ['hazard', 'hazard'],
    ['storm', 'Chaos Storm'],
    ['filter err == EPERM', 'display filter'],
    ['filter', 'cleared'],
    ['unknowncmd99', 'Unknown command'],
    ['reset', 'cruising'],
  ];
  for (const [cmd, expectSub] of cliCmds) {
    await evalJs(
      cdp,
      `(() => {
        const inp = document.querySelector('.ws-cli-input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(inp, ${JSON.stringify(cmd)});
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      })()`,
    );
    await evalJs(cdp, `document.querySelector('.ws-cli-run')?.click()`);
    await waitUntil(
      cdp,
      `(document.querySelector('.ws-cli-status')?.textContent || '').includes(${JSON.stringify(expectSub)})`,
      `CLI "${cmd}" -> contains "${expectSub}"`,
    );
  }
  await evalJs(cdp, `document.querySelector('.ws-cli-input')?.focus()`);
  await cdpKey(cdp, 'ArrowUp');
  assert((await evalJs(cdp, `document.querySelector('.ws-cli-input')?.value`)) === 'reset', 'CLI ArrowUp recalled reset');
  await evalJs(cdp, `document.querySelector('.ws-cli-hints-toggle')?.click()`);
  await waitUntil(cdp, `document.querySelectorAll('.ws-cli-hint').length === 7`, 'qnx> quick-command popover opened with 7 hints');
  await evalJs(cdp, `document.querySelector('.ws-cli-hint')?.click()`);
  await waitUntil(cdp, `!document.querySelector('.ws-cli-hint') && (document.querySelector('.ws-cli-status')?.textContent || '').length > 5`, 'Quick hint executed & popover closed');
  await waitUntil(cdp, `document.querySelector('.ws-cli-status')?.classList.contains('fresh')`, 'CLI reply toast visible');
  await evalJs(cdp, `document.querySelector('.ws-action-btn.reset')?.click()`);

  // ---- SECTION 4: WIRESHARK PACKET DISSECTOR ----
  console.log(`[ui-e2e] [${tag}] 4. Wireshark Dissector, Filters, Sorts, Right-Click Context Menu Edge Clamping, Modals, Hex & Crafter`);

  // Global Ctrl+F from canvas
  await evalJs(cdp, `document.querySelector('canvas.split-canvas')?.focus(); document.body.focus(); true;`);
  await cdpKey(cdp, 'f', 2);
  assert((await evalJs(cdp, `Boolean(document.activeElement?.classList.contains('ws-filter-input'))`)), 'Ctrl+F focused filter input');

  // Autocomplete ArrowDown + Tab + Enter without hijack
  await evalJs(
    cdp,
    `(() => {
      const inp = document.querySelector('.ws-filter-input');
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'err');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-ac-dropdown'))`, 'autocomplete opened');
  await cdpKey(cdp, 'ArrowDown');
  await cdpKey(cdp, 'Tab');
  assert((await evalJs(cdp, `document.querySelector('.ws-filter-input')?.value`)).length > 3, 'Tab inserted completion');
  await evalJs(
    cdp,
    `(() => {
      const inp = document.querySelector('.ws-filter-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'proto == RESMGR');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await cdpKey(cdp, 'Enter');
  assert((await evalJs(cdp, `document.querySelector('.ws-filter-input')?.value`)) === 'proto == RESMGR', 'Enter without ArrowDown preserved typed filter');
  await evalJs(
    cdp,
    `(() => {
      const inp = document.querySelector('.ws-filter-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'err =');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  assert(await hasEl(cdp, '.ws-filter-input-wrap.invalid'), 'Invalid filter shows error state');
  await evalJs(cdp, `document.querySelector('.ws-filter-clear')?.click()`);

  // All 8 quick filter chips + Follow 3D & Live Tail
  await evalJs(cdp, `document.querySelector('.ws-action-btn.storm')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-head-badge')?.textContent || '').includes('alerts')`, 'Chaos storm trace populated');
  for (let i = 0; i < 8; i += 1) {
    await evalJs(cdp, `document.querySelectorAll('.ws-qchip')[${i}]?.click()`);
    await delay(50);
  }
  await evalJs(cdp, `document.querySelectorAll('.ws-qchip')[0]?.click()`);
  await evalJs(cdp, `document.querySelector('button[title*="Auto-select top kernel event"]')?.click()`);
  await evalJs(cdp, `document.querySelector('button[title*="Auto-scroll virtualized stream"]')?.click()`);
  await evalJs(cdp, `document.querySelector('button[title*="Auto-select top kernel event"]')?.click()`);

  // Column sorting + large Fused & Raw .kev virtual scroll
  for (const colCls of ['.col-no', '.col-delta', '.col-time', '.col-src', '.col-proto', '.col-err']) {
    await evalJs(cdp, `document.querySelector('th${colCls}')?.click()`);
    await evalJs(cdp, `document.querySelector('th${colCls}')?.click()`);
  }
  await evalJs(cdp, `document.querySelector('button[title="Reset packet capture order"]')?.click()`);

  // Switch to Chaos Storm + Raw .kev (118,415 rows) and Fused
  await setSelectValue(cdp, 'select.preset-select', 'chaos_storm');
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('SHA-256')`, 'chaos_storm preset');
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent?.includes('Raw .kev'))?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-match-count')?.textContent || '').includes('118,415')`, 'Loaded 118,415 Raw .kev packets', 20000);
  await evalJs(cdp, `(() => { const w = document.querySelector('.ws-packet-list-wrap'); w.scrollTop = 250000; w.dispatchEvent(new Event('scroll')); })()`);
  await delay(100);
  assert((await evalJs(cdp, `document.querySelectorAll('tr.ws-pkt-row').length`)) >= 5, 'Virtualized 118k rows rendered after mid-scroll');
  await evalJs(cdp, `(() => { const w = document.querySelector('.ws-packet-list-wrap'); w.scrollTop = 0; w.dispatchEvent(new Event('scroll')); })()`);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent?.includes('Fused'))?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-match-count')?.textContent || '').includes('50,661')`, 'Loaded 50,661 Fused packets', 20000);

  // Switch to Interactive Sandbox (Live Playing) & test Right-Click Context Menu edge clamping + Follow IPC Stream stability!
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'r');
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING')`, 'Interactive Sandbox cruising');
  // Test bottom-right edge right-click on last visible row in Dark & Light themes
  const rightClickEdge = async (savePath) => {
    const pt = await getVisibleRowPoint(cdp, 'last', true);
    if (!pt) {
      const dbg = await evalJs(cdp, `(() => {
        const w = document.querySelector('.ws-packet-list-wrap');
        const wr = w?.getBoundingClientRect();
        const rows = Array.from(document.querySelectorAll('tr.ws-pkt-row')).map(r => {
          const rr = r.getBoundingClientRect();
          return { no: r.children[0]?.textContent, top: Math.round(rr.top), bot: Math.round(rr.bottom) };
        });
        return { match: document.querySelector('.ws-match-count')?.textContent, scrollTop: w?.scrollTop, wr: wr ? { top: Math.round(wr.top), bot: Math.round(wr.bottom), h: Math.round(wr.height) } : null, sample: rows.slice(0, 4), tail: rows.slice(-4), totalDomRows: rows.length };
      })()`);
      assert(false, `visible bottom row exists for right-click (dbg=${JSON.stringify(dbg)})`);
    }
    await cdpClickPoint(cdp, pt.x, pt.y, 'right', 1);
    await waitUntil(cdp, `Boolean(document.querySelector('.ws-context-menu'))`, 'Right-click context menu opened');
    const bounds = await evalJs(
      cdp,
      `(() => {
        const m = document.querySelector('.ws-context-menu').getBoundingClientRect();
        return { left: m.left, top: m.top, right: m.right, bottom: m.bottom, w: window.innerWidth, h: window.innerHeight };
      })()`,
    );
    assert(
      bounds.left >= 0 && bounds.top >= 0 && bounds.right <= bounds.w && bounds.bottom <= bounds.h,
      `Context menu clipped offscreen! ${JSON.stringify(bounds)}`,
    );
    if (savePath) await screenshotPng(cdp, savePath);
  };

  await rightClickEdge(isStatic ? null : path.join(QA_DIR, 'ui-ctx-menu-dark.png'));
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.querySelector('.ws-context-menu')`, 'Escape closed context menu');

  // Also test bottom-right context menu in Light theme
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  await delay(120);
  await rightClickEdge(isStatic ? null : path.join(QA_DIR, 'ui-ctx-menu-light.png'));
  await evalJs(cdp, `document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  await waitUntil(cdp, `!document.querySelector('.ws-context-menu')`, 'Outside mousedown dismissed context menu');
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);

  // Context menu action sweep on live cruising Sandbox + verified Chaos Storm
  // First click Full mode so we verify Escape in modals/menus does NOT shrink Full layout!
  await evalJs(cdp, `Array.from(document.querySelectorAll('.trace-wb-actions button')).find((b) => b.textContent?.includes('Full'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.trace-workbench.layout-full'))`, 'Entered Full layout');

  // Test Follow IPC Stream modal stays open cleanly during live cruising sandbox!
  const rowMidPt = await getVisibleRowPoint(cdp, 1, false);
  assert(rowMidPt, 'visible row 1 exists');
  await cdpClickPoint(cdp, rowMidPt.x, rowMidPt.y, 'right', 1);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-ctx-item')).find((b) => b.textContent?.includes('Follow IPC Stream'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('[aria-label="Follow QNX IPC Stream"]'))`, 'Follow IPC Stream modal opened');
  await delay(500);
  assert(await hasEl(cdp, '[aria-label="Follow QNX IPC Stream"]'), 'Follow IPC Stream modal stayed open >500ms in live Sandbox');
  if (!isStatic) await screenshotPng(cdp, path.join(QA_DIR, 'ui-ipc-stream-modal.png'));
  await evalJs(cdp, `Array.from(document.querySelectorAll('[aria-label="Follow QNX IPC Stream"] button')).find((b) => b.textContent?.includes('Copy'))?.click()`);
  await waitUntil(cdp, `document.querySelector('[aria-label="Follow QNX IPC Stream"]')?.textContent?.includes('Copied!')`, 'Copy Stream button worked');
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.querySelector('[aria-label="Follow QNX IPC Stream"]')`, 'Escape closed IPC Stream modal');
  assert(await hasEl(cdp, '.trace-workbench.layout-full'), 'Escape on modal did NOT collapse Full layout');

  // Diff Base A vs B modal
  await cdpClickPoint(cdp, rowMidPt.x, rowMidPt.y, 'right', 1);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-ctx-item')).find((b) => b.textContent?.includes('Diff Base'))?.click()`);
  const rowMid2Pt = await getVisibleRowPoint(cdp, 2, false);
  assert(rowMid2Pt, 'visible row 2 exists');
  await cdpClickPoint(cdp, rowMid2Pt.x, rowMid2Pt.y, 'right', 1);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-ctx-item')).find((b) => b.textContent?.includes('Compare'))?.click()`);
  await waitUntil(cdp, `document.querySelectorAll('.ws-diff-table tbody tr').length >= 3`, 'Packet Diff modal populated');
  if (!isStatic) await screenshotPng(cdp, path.join(QA_DIR, 'ui-packet-diff-modal.png'));
  await cdpKey(cdp, 'Escape');
  await evalJs(cdp, `document.querySelector('button[aria-label="Clear Diff Base"]')?.click()`);

  // Context menu filter actions & Copy Hex
  for (const label of ['Follow PID', 'Follow Channel', 'Apply Status Filter', 'Apply Op Filter']) {
    const r0 = await getVisibleRowPoint(cdp, 0, false);
    assert(r0, 'visible row 0 exists');
    await cdpClickPoint(cdp, r0.x, r0.y, 'right', 1);
    await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-ctx-item')).find((b) => b.textContent?.includes(${JSON.stringify(label)}))?.click()`);
    assert((await evalJs(cdp, `document.querySelector('.ws-filter-input')?.value?.length`)) > 0, `Context menu ${label} applied filter`);
    await evalJs(cdp, `document.querySelector('.ws-filter-clear')?.click()`);
  }
  const rCopy = await getVisibleRowPoint(cdp, 1, false);
  await cdpClickPoint(cdp, rCopy.x, rCopy.y, 'right', 1);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-ctx-item')).find((b) => b.textContent?.includes('Copy Packet Hex'))?.click()`);

  // Return to Split 3D layout
  await evalJs(cdp, `Array.from(document.querySelectorAll('.trace-wb-actions button')).find((b) => b.textContent?.includes('Split 3D'))?.click()`);
  await waitUntil(cdp, `!document.querySelector('.trace-workbench.layout-full')`, 'Returned to Split 3D');

  // Dissection tree expand/collapse + clicking field + CLICKING .ws-byte & .ws-ascii-ch
  await evalJs(cdp, `document.querySelector('.ws-layer-toggle')?.click()`);
  await evalJs(cdp, `document.querySelector('.ws-layer-toggle')?.click()`);
  await evalJs(cdp, `document.querySelector('.ws-field-row.clickable')?.click()`);
  await evalJs(cdp, `document.querySelector('.ws-byte:not(.pad)')?.click()`);
  assert(await hasEl(cdp, '.ws-slice-badge'), 'Clicking .ws-byte updated slice badge');
  await evalJs(cdp, `document.querySelector('.ws-ascii-ch')?.click()`);
  assert(await hasEl(cdp, '.ws-slice-badge'), 'Clicking .ws-ascii-ch updated slice badge');

  // Packet Crafter validation + EPERM & EOK injection
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-subpane-tab')).find((b) => b.textContent?.includes('Packet Crafter'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-crafter-pane'))`, 'Packet Crafter opened');
  await evalJs(
    cdp,
    `(() => {
      const hex = document.querySelector('textarea.ws-craft-hex');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(hex, 'zz invalid hex');
      hex.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  assert(await hasEl(cdp, '.ws-crafter-footer .err-text'), 'Invalid hex showed validation error');
  // Odd 81-char hex must fail validation (cannot silently drop trailing nibble)
  await evalJs(
    cdp,
    `(() => {
      const hex = document.querySelector('textarea.ws-craft-hex');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(hex, '${'0'.repeat(81)}');
      hex.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  assert(await hasEl(cdp, '.ws-crafter-footer .err-text'), 'Odd 81-char hex showed validation error');
  // Switch target to brake and back to motor to rebuild valid 40B hex
  await setSelectValue(cdp, '.ws-craft-field select', 'brake');
  await setSelectValue(cdp, '.ws-craft-field select', 'motor');
  // Inject EPERM UID 200
  await setInputValue(cdp, '.ws-craft-field input[type="number"]', '200');
  await evalJs(cdp, `document.querySelector('.ws-inject-btn')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-craft-reply')?.textContent || '').includes('EPERM')`, 'Crafter injected EPERM');
  // Switch UID -> 102 and Inject EOK
  await setInputValue(cdp, '.ws-craft-field input[type="number"]', '102');
  await evalJs(cdp, `document.querySelector('.ws-inject-btn')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-craft-reply')?.textContent || '').includes('EOK')`, 'Crafter injected EOK');
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'r');

  // ---- SECTION 5: EXPORT, FLOW GRAPH, SCHEDULER BRUSH, AI COPILOT, PROOF IMPORT/EXPORT ----
  console.log(`[ui-e2e] [${tag}] 5. Exports, Flow Graph, Scheduler Brush, AI Forensics & Round-Trip Import`);

  await evalJs(cdp, `window.__aegisDownloads = []`);
  for (const label of ['.pcapng', 'qnx_ipc.lua', 'CSV']) {
    await evalJs(cdp, `Array.from(document.querySelectorAll('.trace-wb-actions button')).find((b) => b.textContent?.includes(${JSON.stringify(label)}))?.click()`);
  }
  await waitUntil(cdp, `(window.__aegisDownloads || []).length >= 3`, 'Expected >=3 workbench downloads', 15000);
  const dlList = await evalJs(cdp, `window.__aegisDownloads`);
  assert(dlList.length >= 3, `Expected >=3 workbench downloads, got ${dlList.length}`);

  // Flow Graph
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('IPC Flow Graph'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-flow-svg'))`, 'Flow Graph opened');
  assert((await evalJs(cdp, `document.querySelectorAll('.ws-flow-svg title').length`)) >= 7, 'Flow Graph tooltips present');
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-flow-tabs button'))[1]?.click()`);
  await evalJs(cdp, `document.querySelector('.ws-flow-svg .flow-row-group')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await evalJs(cdp, `document.querySelector('.ws-flow-footer button')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-packet-table'))`, 'Inspect Struct Bytes jumped back to Dissector');

  // Scheduler & EV Curves drag-brush + direct click seek
  await setSelectValue(cdp, 'select.preset-select', 'chaos_storm');
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('SHA-256')`, 'chaos_storm for scheduler');
  // Verify Raw .kev in IPC Flow Graph preserves crit/EPERM red paths at T22
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent?.includes('Raw .kev'))?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-head-badge')?.textContent || '').includes('118,415')`, 'Raw .kev loaded for Flow Graph', 20000);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('IPC Flow Graph'))?.click()`);
  await waitUntil(
    cdp,
    `document.querySelectorAll('.ws-flow-svg .flow-label-bg.crit').length >= 1`,
    'Raw .kev Flow Graph rendered critical/EPERM arrows',
  );
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent?.includes('C11 Wire'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-flow-svg'))`, 'Returned Flow Graph to C11 Wire');
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('Scheduler'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-sched-svg'))`, 'Scheduler view opened');
  const schedLayout = await evalJs(
    cdp,
    `(() => ({
      labels: Array.from(document.querySelectorAll('.sched-label-row .sched-proc-name')).map((e) => e.textContent.trim()),
      labelPx: parseFloat(getComputedStyle(document.querySelector('.sched-label-row .sched-proc-name')).fontSize),
      charts: Array.from(document.querySelectorAll('.chart-svg')).map((c) => { const r = c.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, h: r.height }; }),
      vh: innerHeight,
      matrixCardBottom: document.querySelector('.sched-matrix-card').getBoundingClientRect().bottom,
      matrixBottom: document.querySelector('.ws-sched-svg').getBoundingClientRect().bottom,
    }))()`,
  );
  assert(schedLayout.labels.length === 6 && schedLayout.labels.includes('aegis-infotainment'), `Scheduler HTML gutter lists 6 ECU tracks (${schedLayout.labels})`);
  assert(schedLayout.labelPx >= 12 && schedLayout.labelPx <= 13, `Scheduler labels crisp fixed-size text (${schedLayout.labelPx}px)`);
  assert(schedLayout.charts.length === 2 && schedLayout.charts.every((c) => c.h >= 70 && c.bottom <= schedLayout.vh), `Velocity/AEB + Torque curves above the fold: ${JSON.stringify(schedLayout.charts)}`);
  assert(schedLayout.matrixBottom <= schedLayout.vh, 'Thread state matrix above the fold');
  assert(
    schedLayout.charts[0].top >= schedLayout.matrixCardBottom - 2 &&
      Math.abs(schedLayout.charts[0].top - schedLayout.charts[1].top) <= 8 &&
      schedLayout.charts[1].left >= schedLayout.charts[0].right - 2,
    `Scheduler full-width matrix must span above side-by-side EV curves: ${JSON.stringify(schedLayout.charts)}`,
  );
  const schedPt = await evalJs(cdp, `(() => { const r = document.querySelector('.ws-sched-svg').getBoundingClientRect(); return { x1: r.left + r.width * 0.35, x2: r.left + r.width * 0.55, y: r.top + r.height * 0.4 }; })()`);
  await cdpDrag(cdp, schedPt.x1, schedPt.y, schedPt.x2, schedPt.y, 6);
  await waitUntil(
    cdp,
    `Boolean(document.querySelector('.ws-packet-table')) && /tick >= \\d+ && tick <= \\d+/.test(document.querySelector('.ws-filter-input')?.value || '')`,
    'Scheduler brush filtered Packet Dissector',
  );
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('Scheduler'))?.click()`);
  await evalJs(cdp, `Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('Brushed T'))?.click()`);
  // Click EV chart directly to seek
  const evPt = await evalJs(cdp, `(() => { const r = document.querySelector('.chart-svg').getBoundingClientRect(); return { x: r.left + r.width * 0.7, y: r.top + r.height * 0.5 }; })()`);
  await cdpClickPoint(cdp, evPt.x, evPt.y);

  await evalJs(cdp, `[...document.querySelectorAll('.wb-tab')].find((b) => b.textContent.includes('Packet Dissector'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-filter-input'))`, 'Dissector filters scheduler transitions');
  await setInputValue(cdp, '.ws-filter-input', 'op contains SCHED_SPORADIC');
  await waitUntil(cdp, `[...document.querySelectorAll('tr.ws-pkt-row')].some((r) => r.textContent.includes('2->10'))`, 'Sporadic replenishment packet visible');
  const sporadicSeverity = await evalJs(cdp, `[...document.querySelectorAll('tr.ws-pkt-row')].map((r) => ({
    replenished: r.textContent.includes('2->10'), demoted: r.textContent.includes('10->2'),
    nominal: r.classList.contains('sev-nominal'), allow: r.classList.contains('sev-allow'),
  }))`);
  assert(sporadicSeverity.filter((r) => r.replenished).every((r) => r.nominal && !r.allow), 'Sporadic replenishments are nominal');
  assert(sporadicSeverity.some((r) => r.demoted && r.allow), 'Sporadic budget demotions keep their allow severity');
  await setInputValue(cdp, '.ws-filter-input', '');

  // AI Forensics Copilot
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent?.includes('Fused'))?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-head-badge')?.textContent || '').includes('50,661')`, 'Fused trace loaded for Copilot', 20000);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('AI Forensics'))?.click()`);
  await waitUntil(cdp, `document.querySelectorAll('.copilot-chain-item').length >= 5`, 'AI Forensics loaded');
  const sporadicStep = await evalJs(cdp, `Array.from(document.querySelectorAll('.copilot-chain-item')).map((e) => e.textContent).find((t) => t.includes('SCHED_SPORADIC')) || ''`);
  assert(/Budget Exhausted.*demoted aegis-infotainment.*prio 10 -> 2.*T7/.test(sporadicStep), `SCHED_SPORADIC causal step cites T7 IVI demotion: ${sporadicStep}`);
  assert(/replenishment restored prio 2 -> 10.*T5/.test(sporadicStep), `SCHED_SPORADIC distinguishes T5 replenishment: ${sporadicStep}`);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent?.includes('Raw .kev'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.discovery-band.unrecorded')) && (document.querySelector('.ws-head-badge')?.textContent || '').includes('118,415')`, 'Raw fast-mode capture shows unrecorded priorities');
  assert((await evalJs(cdp, `document.querySelectorAll('.discovery-band:not(.unrecorded)').length`)) === 0, 'Raw fast-mode capture has no fake p10 band');
  await evalJs(cdp, `Array.from(document.querySelectorAll('.ws-src-btn')).find((b) => b.textContent?.includes('Fused'))?.click()`);
  await waitUntil(cdp, `(document.querySelector('.ws-head-badge')?.textContent || '').includes('50,661')`, 'Fused trace restored');
  assert(!/(enforced|armed)[^.]*on aegis-guardian/.test(sporadicStep), 'SCHED_SPORADIC never attributed to aegis-guardian');
  await waitUntil(cdp, `Boolean(document.querySelector('.discovery-card')) && document.querySelectorAll('.discovery-edge').length >= 3`, 'Zero-config Trace Auto-Discovery card rendered');
  await assertForensicsSplitLayout(cdp);
  const discText = await evalJs(cdp, `document.querySelector('.discovery-card')?.textContent || ''`);
  assert(!/HIGH\s+aegis-brake|MEDIUM\s+aegis-brake/.test(discText), `AI Forensics must not show false starvation on aegis-brake: ${discText}`);
  const secpolPreText = await evalJs(cdp, `document.querySelector('.copilot-patch-pre')?.textContent || ''`);
  assert(secpolPreText.includes('allow aegis_ivi_t self:ability') && !secpolPreText.includes('deny aegis_ivi_t'), `Valid QNX allow-list secpol syntax required: ${secpolPreText}`);
  await evalJs(cdp, `document.querySelector('.copilot-prompt-row button')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.copilot-answer-box'))`, 'AI Copilot answered sample prompt');
  const patchCopyPt = await evalJs(
    cdp,
    `(() => {
      const btn = document.querySelector('.copilot-patch-card button');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  assert(patchCopyPt, 'Copy secpol patch button visible');
  await cdpClickPoint(cdp, patchCopyPt.x, patchCopyPt.y);
  await waitUntil(cdp, `document.querySelector('.copilot-patch-card button')?.textContent?.includes('Copied')`, 'Secpol patch copied');
  await evalJs(cdp, `document.querySelector('.copilot-chain-item .ws-pkt-cite')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-packet-table')) && Boolean(document.querySelector('tr.ws-pkt-row.selected'))`, '#pkt citation jumped to Packet Dissector');

  // Target & Proof: exports, live/static attach UI, PCAPNG file input upload & .kev DnD upload
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('Target & Proof'))?.click()`);
  await waitUntil(cdp, `document.querySelectorAll('.digest-row').length === 14`, '14 SHA256SUMS rows rendered');
  await waitUntil(cdp, `document.querySelectorAll('.ability-annotated').length >= 2 && document.querySelectorAll('.slog-line').length >= 8`, 'Ability-lock annotations & wrapped slog2info rendered');
  const proofInfo = await evalJs(
    cdp,
    `(() => {
      const brakeRow = Array.from(document.querySelectorAll('.ability-lock-table tr')).find((tr) => tr.textContent.includes('aegis-brake'));
      const iviRow = Array.from(document.querySelectorAll('.ability-lock-table tr')).find((tr) => tr.textContent.includes('aegis-infotainment'));
      const slog = document.querySelector('.slog-audit');
      return {
        brakeTitle: brakeRow?.querySelector('.ability-annotated')?.getAttribute('title') || '',
        iviText: iviRow?.textContent || '',
        notes: Array.from(document.querySelectorAll('.ability-note')).map((n) => n.textContent).join(' | '),
        slogOverflow: slog ? slog.scrollWidth - slog.clientWidth : 999,
        slogNoWrap: slog ? Array.from(slog.querySelectorAll('.slog-msg')).some((m) => getComputedStyle(m).whiteSpace === 'nowrap') : true,
      };
    })()`,
  );
  assert(proofInfo.brakeTitle.includes('TORQUE_CUT') && proofInfo.brakeTitle.includes('aegis.secpol'), `aegis-brake motor_write least-privilege tooltip: ${proofInfo.brakeTitle}`);
  assert(proofInfo.iviText.includes('DENY') && proofInfo.iviText.includes('--LI'), `aegis-infotainment row annotated DENY / --LI: ${proofInfo.iviText}`);
  assert(proofInfo.notes.includes('RNLI') && proofInfo.notes.includes('EPERM'), 'Ability legend explains RNLI interlock & UID-200 EPERM');
  assert(proofInfo.slogOverflow <= 1 && !proofInfo.slogNoWrap, `slog2info wraps without horizontal clipping (overflow=${proofInfo.slogOverflow})`);

  const disabledCount = await evalJs(cdp, `document.querySelectorAll('.target-mode-row button[disabled]').length`);
  if (isStatic) {
    assert(disabledCount === 4, `Static docs/ should disable 4 live attach buttons (got ${disabledCount})`);
    assert((await evalJs(cdp, `document.body.innerText`)).includes('Static GitHub Pages Mode'), 'Static mode banner visible');
  } else {
    assert(disabledCount === 0, `Live bridge should enable all attach buttons (got disabled=${disabledCount})`);
  }

  for (const label of ['Download Raw .kev', 'ISO 26262 JSON']) {
    await evalJs(cdp, `Array.from(document.querySelectorAll('.target-export-row button')).find((b) => b.textContent?.includes(${JSON.stringify(label)}))?.click()`);
  }

  // Round-trip PCAPNG upload via DOM.setFileInputFiles
  await cdp.call('DOM.enable');
  const doc = await cdp.call('DOM.getDocument', { depth: 1 });
  const qRes = await cdp.call('DOM.querySelector', {
    nodeId: doc.root.nodeId,
    selector: '.kev-dropzone input[type="file"]',
  });
  await cdp.call('DOM.setFileInputFiles', { nodeId: qRes.nodeId, files: [TMP_PCAPNG] });
  await waitUntil(
    cdp,
    `(document.querySelector('.target-feedback')?.textContent || '').includes('PCAPNG')`,
    'Uploaded .pcapng via file input',
  );

  // Drag-and-drop real captures/chaos_storm.kev onto .kev-dropzone
  const kevB64 = (await fsp.readFile(path.join(ROOT, 'captures', 'chaos_storm.kev'))).toString('base64');
  await evalJs(
    cdp,
    `(() => {
      const bin = atob(${JSON.stringify(kevB64)});
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const file = new File([arr], 'chaos_storm.kev', { type: 'application/octet-stream' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const dz = document.querySelector('.kev-dropzone');
      dz.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      dz.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`,
  );
  await waitUntil(
    cdp,
    `(document.querySelector('.target-feedback')?.textContent || '').includes('118,415')`,
    'Uploaded chaos_storm.kev via DnD (118,415 events)',
    20000,
  );

  // Return cleanly via Offline Sandbox Interactive reset
  await evalJs(cdp, `document.querySelector('.target-mode-row button')?.click()`);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.target-form-row button')).find((b) => b.textContent?.includes('Interactive Sandbox'))?.click()`);
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('Interactive Sandbox')`, 'Offline Sandbox attach restored');

  // ---- SECTION 6: INTERACTIVE .SECPOL POLICY SANDBOX (WHAT-IF) ----
  console.log(`[ui-e2e] [${tag}] 6. Policy Sandbox: toggle protections, live secpol/C11 diff, FFI verdict flip, Test in Live Sandbox`);
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('Policy Sandbox'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.secpol-sandbox')) && document.querySelectorAll('[data-rule-id]').length === 5`, 'Policy Sandbox with 5 protections');
  await assertPolicyLayout(cdp, false);
  assert((await evalJs(cdp, `document.querySelector('.policy-verdict-label')?.textContent || ''`)).includes('4/4'), 'Shipped policy defends 4/4 FFI axes');
  assert((await evalJs(cdp, `document.querySelectorAll('.policy-diff-row.add, .policy-diff-row.del').length`)) === 0, 'Shipped policy shows an empty diff');
  await evalJs(cdp, `document.querySelector('[data-rule-id="deny_ivi_motor_write"]')?.click()`);
  await waitUntil(
    cdp,
    `Array.from(document.querySelectorAll('.policy-diff-row.add')).some((r) => r.textContent.trim().endsWith('aegis/motor_write')) &&
     (document.querySelector('.policy-verdict-label')?.textContent || '').includes('VIOLATED') &&
     (document.querySelector('.policy-vehicle')?.textContent || '').includes('COLLISION')`,
    'Granting aegis/motor_write adds secpol line + flips FFI verdict to VIOLATED + COLLISION',
  );
  await assertPolicyLayout(cdp, true);
  const motorFlip = await evalJs(cdp, `document.querySelector('.policy-outcome.sev-crit .policy-flip')?.textContent || ''`);
  assert(motorFlip.includes('EPERM') && motorFlip.includes('EOK'), `Predicted IPC outcome flips EPERM -> EOK (${motorFlip})`);
  await evalJs(cdp, `document.querySelector('[data-rule-id="watchdog_35ms"]')?.click()`);
  await waitUntil(cdp, `Array.from(document.querySelectorAll('.policy-diff-row.del')).some((r) => r.textContent.includes('arm_watchdog_timer_ms(35)'))`, 'C11 diff removes the 35ms watchdog arm');
  await evalJs(cdp, `document.querySelector('[data-rule-id="watchdog_35ms"]')?.click()`);
  await evalJs(cdp, `document.querySelector('.policy-run-btn')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.policy-run-status')?.textContent || '').includes('Policy experiment running')`, 'Test Policy in Live Sandbox armed experiment');
  await waitUntil(cdp, `(document.querySelector('.target-status-pill')?.textContent || '').includes('Interactive Sandbox') && Boolean(document.querySelector('.xray-overlay'))`, 'Experiment runs in Interactive Sandbox with X-Ray');
  await waitUntil(
    cdp,
    `(document.querySelector('.telemetry-rail.right')?.textContent || '').includes('+350')`,
    'Live sandbox: EOK +350 N·m reaches the QNX motor under the weakened policy',
    15000,
  );
  assert(!(await evalJs(cdp, `(document.querySelector('.xray-overlay')?.textContent || '').includes('Motor EPERM')`)), 'Weakened policy: motor no longer reports EPERM');
  assert(await hasEl(cdp, '.policy-compare-table'), 'Policy Sandbox renders Monolithic vs QNX telemetry comparison table');
  await evalJs(cdp, `document.querySelector('[data-rule-id="deny_ivi_motor_write"]')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.policy-verdict-label')?.textContent || '').includes('4/4')`, 'Restored secure policy verdict');
  // Verify simulated EOK spoof probe from the live trial is attributed to aegis-infotainment (u200) & stamped [Simulated Policy Trial]
  await evalJs(cdp, `Array.from(document.querySelectorAll('.policy-actions button')).find((b) => b.textContent?.includes('Inspect UID-200 IPC'))?.click()`);
  await waitUntil(
    cdp,
    `(() => {
      const rows = Array.from(document.querySelectorAll('tr.ws-pkt-row'));
      const hit = rows.find((r) => (r.textContent || '').includes('DCMD_AEGIS_SET_TORQUE') && (r.textContent || '').includes('aegis-infotainment') && (r.textContent || '').includes('EOK'));
      if (!hit) return false;
      hit.click();
      return true;
    })()`,
    'Simulated EOK +350 N·m probe attributed to aegis-infotainment (u200)',
    15000,
  );
  await waitUntil(
    cdp,
    `(document.querySelector('.ws-proto-scroll')?.textContent || '').includes('[Simulated Policy Trial]')`,
    'Simulated EOK probe stamped [Simulated Policy Trial]',
  );
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'r');
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING')`, 'R restores immutable secure policy & cruise');
  await evalJs(cdp, `document.querySelector('button[title*="evasive lane change"]')?.getAttribute('aria-pressed') === 'false' && document.querySelector('button[title*="evasive lane change"]')?.click()`);

  // ---- SECTION 7: 60-SECOND GUIDED JUDGE TOUR ----
  console.log(`[ui-e2e] [${tag}] 7. Judge Tour: 5 steps drive the live cockpit, Prev/Next/Exit + Escape`);
  await evalJs(cdp, `document.querySelector('.judge-tour-trigger')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.judge-tour-step')?.textContent || '').trim() === '1/5' && Boolean(document.querySelector('.xray-overlay')) && Boolean(document.querySelector('.judge-tour-spotlight'))`, 'Tour step 1/5: architecture + X-Ray + spotlight');
  await assertTourDock(cdp);
  assert((await evalJs(cdp, `document.querySelector('.judge-tour-prev')?.disabled`)) === true, 'Prev disabled on step 1');
  await evalJs(cdp, `document.querySelector('.judge-tour-next')?.click()`);
  await waitUntil(
    cdp,
    `(document.querySelector('.judge-tour-step')?.textContent || '').trim() === '2/5' &&
     document.querySelector('select.preset-select')?.value === 'chaos_storm' &&
     (document.querySelector('.phase-pill')?.textContent || '').includes('SAFE STOP')`,
    'Tour step 2/5: chaos_storm seeks to QNX SAFE STOP',
    20000,
  );
  assert((await evalJs(cdp, `document.querySelector('.judge-tour-card')?.textContent || ''`)).includes('12.76'), 'Step 2 cites the 12.76 m safe stop');
  await evalJs(cdp, `document.querySelector('.judge-tour-next')?.click()`);
  await waitUntil(
    cdp,
    `(document.querySelector('.judge-tour-step')?.textContent || '').trim() === '3/5' &&
     document.querySelector('.ws-filter-input')?.value === 'err == EPERM || err == ESRCH' &&
     ['EPERM', 'ESRCH'].includes(document.querySelector('tr.ws-pkt-row.selected .col-err')?.textContent?.trim())`,
    'Tour step 3/5: EPERM/ESRCH filter + selected fault packet',
    15000,
  );
  assert(await hasEl(cdp, '.ws-field-row'), 'Step 3 shows decoded C11 struct fields');
  await assertTourDock(cdp, true);
  await evalJs(cdp, `document.querySelector('.judge-tour-next')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.judge-tour-step')?.textContent || '').trim() === '4/5' && Boolean(document.querySelector('.ws-sched-svg')) && document.querySelectorAll('.sched-respawn-dot').length >= 1`, 'Tour step 4/5: Scheduler + Guardian respawn markers');
  await evalJs(cdp, `document.querySelector('.judge-tour-next')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.judge-tour-step')?.textContent || '').trim() === '5/5' && Boolean(document.querySelector('.secpol-sandbox'))`, 'Tour step 5/5: Policy Sandbox');
  await evalJs(cdp, `document.querySelector('.judge-tour-prev')?.click()`);
  await waitUntil(cdp, `(document.querySelector('.judge-tour-step')?.textContent || '').trim() === '4/5'`, 'Tour Prev returns to 4/5');
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.querySelector('.judge-tour-card') && !document.querySelector('.judge-tour-spotlight')`, 'Escape exits the Judge Tour');
  assert(await hasEl(cdp, '.trace-workbench.layout-split'), 'Escape on tour did not alter cockpit layout');
  await evalJs(cdp, `document.querySelector('.judge-tour-trigger')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.judge-tour-card'))`, 'Tour reopens');
  await evalJs(cdp, `document.querySelector('.judge-tour-exit')?.click()`);
  await waitUntil(cdp, `!document.querySelector('.judge-tour-card')`, 'Exit button closes tour');

  // Generic non-Aegis .kev auto-discovery end-to-end (in-browser .kev synthesis -> parseKev -> discovery)
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('AI Forensics'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.discovery-generic-btn'))`, 'AI Forensics generic trace button');
  await evalJs(cdp, `document.querySelector('.discovery-generic-btn')?.click()`);
  await waitUntil(
    cdp,
    `(() => { const t = document.querySelector('.discovery-card')?.textContent || ''; return t.includes('sensor_hub') && t.includes('nav_daemon') && t.includes('log_sink') && t.includes('rogue_app'); })()`,
    'Generic .kev auto-discovered sensor_hub -> nav_daemon topology, rogue_app burst & log_sink starvation',
    20000,
  );
  const genericPrompts = await evalJs(cdp, `Array.from(document.querySelectorAll('.copilot-prompt-row button'), (b) => b.textContent.trim())`);
  assert(genericPrompts.length === 5, `Expected five trace-derived prompts, got ${genericPrompts}`);
  assert(!/aegis|uid[- ]200|stop safely/i.test(genericPrompts.join(' ')), `Generic prompts leaked scenario context: ${genericPrompts}`);
  assert((await evalJs(cdp, `document.querySelector('.discovery-band:not(.unrecorded)')?.textContent || ''`)).includes('p24'), 'Wide-mode fixture displays a measured p24');
  for (const [index, label] of genericPrompts.entries()) {
    await evalJs(cdp, `document.querySelectorAll('.copilot-prompt-row button')[${index}]?.click()`);
    await waitUntil(cdp, `document.querySelector('.copilot-ask-form input')?.value === ${JSON.stringify(label)} &&
      document.querySelector('.copilot-answer-head')?.textContent.includes('offline-deterministic') &&
      Boolean(document.querySelector('.copilot-cite-row .ws-pkt-cite'))`, `Offline generic answer with citations for ${label}`);
    const answer = await evalJs(cdp, `document.querySelector('.copilot-answer-text')?.textContent || ''`);
    assert(/#\d+/.test(answer) && !/aegis|uid[- ]200|stop safely/i.test(answer), `Generic answer evidence: ${answer}`);
  }
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'r');
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING')`, 'Reset after generic trace');

  cdp.assertClean(tag);
  console.log(`[ui-e2e] [PASS] ${tag}: All Sections 0-7 passed with 0 errors and 0 overflows!`);
}

async function runCodelabSuite(cdp, staticBaseUrl) {
  console.log('\n[ui-e2e] === Running Codelab Suite (docs/codelab/index.html) ===');
  cdp.clearTelemetry();
  await cdp.call('Page.bringToFront');
  await setViewport(cdp, 1440, 900);
  await cdp.call('Page.navigate', { url: `${staticBaseUrl}/codelab/index.html` });
  await waitUntil(cdp, `document.readyState === 'complete' && document.body.innerText.includes('secpolcompile')`, 'codelab loaded');
  const rawFence = await evalJs(cdp, `document.body.innerText.includes('\`\`\`')`);
  assert(!rawFence, 'Codelab must contain zero raw triple-backtick fences');
  await assertNoOverflow(cdp, 'CODELAB_1440');

  // Theme toggle Dark <-> Light + Light WCAG AA contrast check on Launch pill
  const initialTheme = await evalJs(cdp, `document.documentElement.dataset.theme`);
  await evalJs(cdp, `document.getElementById('themeToggle')?.click()`);
  await waitUntil(cdp, `document.documentElement.dataset.theme !== ${JSON.stringify(initialTheme)}`, 'Codelab theme toggled');
  const lightPillCr = await evalJs(
    cdp,
    `(() => {
      document.documentElement.dataset.theme = 'light';
      const pill = document.querySelector('header a.pill');
      if (!pill) return 0;
      const parseRgba = (s) => {
        const m = String(s || '').match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/i);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0, 0, 0, 0];
      };
      const blend = (fg, bg) => {
        const a = fg[3];
        return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
      };
      const chain = [];
      for (let n = pill; n; n = n.parentElement) chain.unshift(parseRgba(getComputedStyle(n).backgroundColor));
      let bg = [238, 242, 246];
      for (const layer of chain) if (layer[3] > 0) bg = blend(layer, bg);
      const fg = parseRgba(getComputedStyle(pill).color).slice(0, 3);
      const lum = ([r, g, b]) => {
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const la = lum(fg), lb = lum(bg);
      return Number(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)).toFixed(2));
    })()`,
  );
  assert(lightPillCr >= 4.5, `Codelab Light .pill WCAG contrast failed (< 4.5): ${lightPillCr}`);
  if (initialTheme === 'dark') {
    await evalJs(cdp, `document.getElementById('themeToggle')?.click()`);
    await waitUntil(cdp, `document.documentElement.dataset.theme === 'dark'`, 'Codelab theme restored');
  }

  // Click sidebar links 1..6 & verify aria-current="step"
  const navCount = await evalJs(cdp, `document.querySelectorAll('.nav-step').length`);
  assert(navCount === 6, `Expected 6 codelab steps, got ${navCount}`);
  for (let i = 0; i < navCount; i += 1) {
    await evalJs(cdp, `document.querySelectorAll('.nav-step')[${i}]?.click()`);
    await delay(50);
    const activeOk = await evalJs(
      cdp,
      `document.querySelectorAll('.nav-step')[${i}]?.classList.contains('active') && document.querySelectorAll('.nav-step')[${i}]?.getAttribute('aria-current') === 'step'`,
    );
    assert(activeOk, `Codelab sidebar step ${i + 1} active + aria-current failed`);
  }

  // Click copy button
  await evalJs(cdp, `document.querySelector('.copy-btn')?.click()`);
  await waitUntil(cdp, `document.querySelector('.copy-btn')?.textContent === 'Copied!'`, 'Codelab Copy button');

  // Mobile 390x844 Codelab zero horizontal overflow & drawer interaction
  await setViewport(cdp, 390, 844);
  const mobileOv = await evalJs(cdp, `({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`);
  assert(mobileOv.sw <= mobileOv.iw + 1, `Codelab 390x844 horizontal overflow: scrollWidth=${mobileOv.sw} > innerWidth=${mobileOv.iw}`);
  await evalJs(cdp, `document.getElementById('drawerToggle')?.click()`);
  await waitUntil(cdp, `document.getElementById('codelab-sidebar')?.classList.contains('open')`, 'Codelab mobile drawer opens');
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.getElementById('codelab-sidebar')?.classList.contains('open')`, 'Codelab mobile drawer closes on Escape');
  await setViewport(cdp, 1440, 900);

  // Launch Live 3D Cockpit link works cleanly
  await evalJs(cdp, `document.querySelector('header a.pill')?.click()`);
  await waitUntil(cdp, `window.__aegisModelsLoaded && document.querySelectorAll('.ws-pkt-row').length >= 1`, 'Codelab -> Live Cockpit transition');

  cdp.assertClean('CODELAB');
  console.log(`[ui-e2e] [PASS] Codelab Suite: navCount=${navCount}, Dark/Light, 390px zero-overflow, 0 errors!`);
}

async function runSeason6GateChecks(cdp, liveUrl) {
  console.log('\n[ui-e2e] === Running Season 6 Frontend Architecture, Responsive & WebGL Gate ===');
  const distAssetsDir = path.join(ROOT, 'dist', 'assets');
  const assetFiles = await fsp.readdir(distAssetsDir);
  const entryFile = assetFiles.find((f) => /^index-.*\.js$/.test(f));
  const traceWorkerFile = assetFiles.find((f) => /^traceWorker-.*\.js$/.test(f));
  assert(entryFile, `Missing split entry bundle index-*.js in ${distAssetsDir}`);
  assert(traceWorkerFile, `Missing split traceWorker-*.js bundle in ${distAssetsDir}`);
  const entryStat = await fsp.stat(path.join(distAssetsDir, entryFile));
  assert(entryStat.size < 380_000, `Entry chunk ${entryFile} exceeded 380 kB budget: ${entryStat.size} bytes`);
  assert(assetFiles.some((f) => /^vendor-three-.*\.js$/.test(f)), 'Expected vendor-three split chunk');

  // 0. Codelab sanitizeHref & external rel="noopener noreferrer" checks
  assert(sanitizeHref('javascript:alert(1)') === '#', 'sanitizeHref must block javascript: URLs');
  assert(sanitizeHref('data:text/html,<svg>') === '#', 'sanitizeHref must block data: URLs');
  assert(sanitizeHref('//evil.example/x') === '#', 'sanitizeHref must block protocol-relative // URLs');
  assert(sanitizeHref('///evil.example') === '#', 'sanitizeHref must block protocol-relative /// URLs');
  assert(sanitizeHref('/\\evil.example/x') === '#', 'sanitizeHref must block protocol-relative /\\ URLs');
  assert(sanitizeHref('/local/path') === '/local/path', 'sanitizeHref must keep local root-relative paths');
  assert(sanitizeHref('#step-1') === '#step-1', 'sanitizeHref must keep fragment anchors');
  assert(renderInline('[ext](https://example.com)').includes('rel="noopener noreferrer"'), 'renderInline must add rel=noopener noreferrer on external links');
  assert(!renderInline('[proto](//evil.example/p)').includes('evil.example'), 'renderInline must neutralize protocol-relative // links');
  assert(!renderInline('[bs](/\\evil.example/p)').includes('evil.example'), 'renderInline must neutralize protocol-relative /\\ links');

  cdp.clearTelemetry();
  await openReady(cdp, liveUrl, 1440, 900);

  // 1. Landmarks, resolved skip links (including closed debugger), document-wide aria-controls & role="menu" children, Spacebar guard, secondary tablist keys & JudgeTour Escape
  const assertAriaHealthyExpr = `(() => {
    const dangling = Array.from(document.querySelectorAll('[aria-controls]')).filter((el) => {
      const ids = (el.getAttribute('aria-controls') || '').trim().split(/\\s+/).filter(Boolean);
      return ids.length === 0 || ids.some((id) => !document.getElementById(id));
    }).map((el) => el.id || el.className || el.tagName);
    const validMenuRoles = new Set(['menuitem', 'menuitemradio', 'menuitemcheckbox', 'separator', 'group']);
    const invalidMenuChildren = [];
    for (const menu of document.querySelectorAll('[role="menu"]')) {
      for (const ch of menu.children) {
        const r = ch.getAttribute('role') || '';
        if (!validMenuRoles.has(r)) invalidMenuChildren.push(ch.className || ch.tagName);
      }
    }
    return { dangling, invalidMenuChildren };
  })()`;

  const a11yDom = await evalJs(
    cdp,
    `(() => {
      const h1 = Boolean(document.querySelector('h1'));
      const main = Boolean(document.querySelector('main'));
      const skipLinks = Array.from(document.querySelectorAll('a.skip-link')).map((a) => {
        const href = a.getAttribute('href') || '';
        return { href, targetExists: href.startsWith('#') && Boolean(document.querySelector(href)) };
      });
      return { h1, main, skipLinks, ...${assertAriaHealthyExpr} };
    })()`,
  );
  assert(
    a11yDom.h1 &&
      a11yDom.main &&
      a11yDom.skipLinks.length >= 2 &&
      a11yDom.skipLinks.every((s) => s.targetExists) &&
      a11yDom.dangling.length === 0 &&
      a11yDom.invalidMenuChildren.length === 0,
    `Semantic landmarks/skip-link/ARIA check failed: ${JSON.stringify(a11yDom)}`,
  );

  // Check Camera menu, CLI hints menu, Context menu, and closed Debugger skip-link focus
  await evalJs(cdp, `document.querySelector('.camera-picker > button')?.click()`);
  await waitUntil(cdp, `Boolean(document.getElementById('camera-preset-menu'))`, 'Camera menu opens');
  const camMenuAria = await evalJs(cdp, assertAriaHealthyExpr);
  assert(camMenuAria.dangling.length === 0 && camMenuAria.invalidMenuChildren.length === 0, `Camera menu ARIA failed: ${JSON.stringify(camMenuAria)}`);
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.getElementById('camera-preset-menu')`, 'Camera menu closes');

  await evalJs(cdp, `document.querySelector('.ws-cli-hints-toggle')?.click()`);
  await waitUntil(cdp, `Boolean(document.getElementById('ws-cli-hints-menu'))`, 'CLI hints menu opens');
  const cliMenuAria = await evalJs(cdp, assertAriaHealthyExpr);
  assert(cliMenuAria.dangling.length === 0 && cliMenuAria.invalidMenuChildren.length === 0, `CLI menu ARIA failed: ${JSON.stringify(cliMenuAria)}`);
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.getElementById('ws-cli-hints-menu')`, 'CLI hints menu closes');

  // Filter autocomplete open/close aria-controls check
  await evalJs(cdp, `document.querySelector('.ws-filter-input')?.focus(); document.querySelector('.ws-filter-input')?.click();`);
  await waitUntil(cdp, `Boolean(document.getElementById('ws-filter-completions'))`, 'Filter autocomplete opens');
  const acAria = await evalJs(cdp, assertAriaHealthyExpr);
  assert(acAria.dangling.length === 0, `Filter autocomplete aria-controls failed: ${JSON.stringify(acAria)}`);
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.getElementById('ws-filter-completions')`, 'Filter autocomplete closes');
  const acClosedAria = await evalJs(cdp, assertAriaHealthyExpr);
  assert(acClosedAria.dangling.length === 0, `Closed filter autocomplete dangling aria-controls: ${JSON.stringify(acClosedAria)}`);
  await evalJs(cdp, `document.activeElement?.blur()`);

  const rowPt = await getVisibleRowPoint(cdp, 0);
  assert(rowPt, 'Expected visible row for context menu check');
  await cdpClickPoint(cdp, rowPt.x, rowPt.y, 'right');
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-context-menu'))`, 'Context menu opens');
  const ctxMenuAria = await evalJs(cdp, assertAriaHealthyExpr);
  assert(ctxMenuAria.dangling.length === 0 && ctxMenuAria.invalidMenuChildren.length === 0, `Context menu ARIA failed: ${JSON.stringify(ctxMenuAria)}`);
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.querySelector('.ws-context-menu')`, 'Context menu closes');

  // Skip link opens closed debugger and focuses #trace-workbench-panel
  await evalJs(cdp, `document.querySelector('button[title*="Packet Inspector"]')?.click()`);
  await waitUntil(cdp, `!document.getElementById('trace-workbench-panel')`, 'Debugger closes');
  await evalJs(cdp, `document.querySelector('a.skip-link[href="#trace-workbench-panel"]')?.click()`);
  await waitUntil(cdp, `document.activeElement?.id === 'trace-workbench-panel'`, 'Skip link opens closed debugger and focuses workbench');

  // Test Packet Dissector scrollTop & expanded-layer state preserved across tab switches
  await setSelectValue(cdp, 'select.preset-select', 'chaos_storm');
  await waitUntil(cdp, `(document.querySelector('.ws-match-count')?.textContent || '').includes('429') && document.querySelectorAll('.ws-pkt-row').length > 10 && Boolean(document.querySelector('.ws-layer-toggle'))`, 'Packet Dissector ready for tab-switch preservation test');
  await evalJs(
    cdp,
    `(() => {
      const playBtn = document.querySelector('.scrubber-play-btn');
      if (playBtn?.getAttribute('aria-label') === 'Pause simulation') playBtn.click();
      document.querySelector('.ws-pkt-row')?.click();
    })()`,
  );
  await delay(80);
  const beforeExpanded = await evalJs(cdp, `document.querySelector('.ws-layer-toggle')?.getAttribute('aria-expanded')`);
  const expectedExpanded = beforeExpanded === 'true' ? 'false' : 'true';
  await evalJs(
    cdp,
    `(() => {
      document.querySelector('.ws-layer-toggle')?.click();
      const wrap = document.querySelector('.ws-packet-list-wrap');
      wrap.scrollTop = 360;
      wrap.dispatchEvent(new Event('scroll', { bubbles: true }));
    })()`,
  );
  await waitUntil(cdp, `document.querySelector('.ws-layer-toggle')?.getAttribute('aria-expanded') === ${JSON.stringify(expectedExpanded)}`, 'Layer toggle flipped before switching tabs');
  await delay(100);
  await evalJs(cdp, `document.getElementById('wb-tab-sched')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-sched-svg'))`, 'Switch to Scheduler tab');
  await delay(150);
  await evalJs(cdp, `document.getElementById('wb-tab-packets')?.click()`);
  await waitUntil(cdp, `document.querySelectorAll('.ws-pkt-row').length > 0`, 'Switch back to Packet Dissector');
  await delay(150);
  const preservedState = await evalJs(
    cdp,
    `({
      scrollTop: document.querySelector('.ws-packet-list-wrap')?.scrollTop ?? 0,
      rowCount: document.querySelectorAll('.ws-pkt-row').length,
      firstLayerExpanded: document.querySelector('.ws-layer-toggle')?.getAttribute('aria-expanded'),
    })`,
  );
  assert(
    preservedState.scrollTop >= 300 &&
      preservedState.rowCount > 0 &&
      preservedState.firstLayerExpanded === expectedExpanded,
    `Packet Dissector lost scroll/layer state across tab switch: ${JSON.stringify({ preservedState, beforeExpanded, expectedExpanded })}`,
  );
  await evalJs(cdp, `document.querySelector('.ws-layer-toggle')?.click(); document.querySelector('.ws-packet-list-wrap').scrollTop = 0;`);

  // Test secondary Dissection Tree / Packet Crafter tablist keyboard navigation
  await evalJs(cdp, `document.getElementById('ws-subtab-tree')?.focus()`);
  await cdpKey(cdp, 'ArrowRight');
  await waitUntil(cdp, `document.activeElement?.id === 'ws-subtab-crafter' && Boolean(document.getElementById('ws-subpanel-crafter'))`, 'ArrowRight switches to Packet Crafter tabpanel');
  await cdpKey(cdp, 'ArrowLeft');
  await waitUntil(cdp, `document.activeElement?.id === 'ws-subtab-tree' && Boolean(document.getElementById('ws-subpanel-tree'))`, 'ArrowLeft returns to Dissection Tree tabpanel');

  // Test compiled Web Worker CSV formula neutralization
  const csvResult = await evalJs(
    cdp,
    `new Promise((resolve, reject) => {
      const w = new Worker('./assets/${traceWorkerFile}', { type: 'module' });
      w.onmessage = (ev) => { w.terminate(); resolve(ev.data); };
      w.onerror = (err) => { w.terminate(); reject(new Error(err.message || 'worker err')); };
      w.postMessage({
        kind: 'csv',
        packets: [
          { no: 1, tick: 1, tSec: 0.05, tUs: 50000, deltaUs: 0, arch: 'qnx', proto: 'RESMGR', severity: 'nominal', src: '=CMD()', srcPid: 1, srcUid: 0, srcPrio: 10, dst: ' =HYPERLINK("http://x")', op: '|calc', errCode: '\\n=1+1', sigNum: 0, abilityName: '=ABIL', abilityMask: 'R', len: 4, info: '-2 @SUM(A1)', rawBytes: new Uint8Array(4), abiLabel: 'test' },
          { no: 2, tick: 2, tSec: 0.1, tUs: 100000, deltaUs: 50000, arch: 'qnx', proto: 'RESMGR', severity: 'nominal', src: '@SUM(B2)', srcPid: 2, srcUid: 0, srcPrio: 10, dst: '\\t123', op: '+2', errCode: '\\r=SUM(1,2)', sigNum: 0, abilityName: 'ab', abilityMask: 'R', len: 4, info: 'ok', rawBytes: new Uint8Array(4), abiLabel: 'test' }
        ]
      });
    })`,
  );
  assert(csvResult?.ok && typeof csvResult.data === 'string', `Worker CSV check failed: ${JSON.stringify(csvResult)}`);
  for (const expectedCell of [`"'=CMD()"`, `"' =HYPERLINK("`, `"'|calc"`, `"'\n=1+1"`, `"'\t123"`, `"'+2"`, `"'\r=SUM(1,2)"`, `"'=ABIL R"`, `"'@SUM(B2)"`, `"'-2 @SUM(A1)"`]) {
    assert(csvResult.data.includes(expectedCell), `CSV formula neutralization missing ${expectedCell} in: ${csvResult.data}`);
  }

  await evalJs(cdp, `document.querySelector('button[title*="Kernel X-Ray"]')?.focus()`);
  const beforePlayLabel = await evalJs(cdp, `document.querySelector('.scrubber-play-btn')?.getAttribute('aria-label')`);
  await cdpKey(cdp, ' ');
  await delay(120);
  const afterPlayLabel = await evalJs(cdp, `document.querySelector('.scrubber-play-btn')?.getAttribute('aria-label')`);
  assert(beforePlayLabel === afterPlayLabel, 'Spacebar on focused utility button must not toggle simulation playback');
  // Verify X-Ray overlay clears .pane-corner-tag on both panes without vertical overlap
  await evalJs(cdp, `if (document.querySelector('button[title*="Kernel X-Ray"]')?.getAttribute('aria-pressed') !== 'true') document.querySelector('button[title*="Kernel X-Ray"]')?.click();`);
  await waitUntil(cdp, `Boolean(document.querySelector('.xray-overlay'))`, 'X-Ray overlay opens');
  const xrayClearance = await evalJs(
    cdp,
    `(() => {
      const xo = document.querySelector('.xray-overlay')?.getBoundingClientRect();
      const tags = Array.from(document.querySelectorAll('.pane-corner-tag'), (el) => el.getBoundingClientRect());
      if (!xo || tags.length < 2) return { ok: false };
      return { ok: xo.top >= Math.max(tags[0].bottom, tags[1].bottom) + 1, xoTop: xo.top, tagBottom: Math.max(tags[0].bottom, tags[1].bottom) };
    })()`,
  );
  assert(xrayClearance.ok, `X-Ray overlaps .pane-corner-tag: ${JSON.stringify(xrayClearance)}`);
  await evalJs(cdp, `if (document.querySelector('button[title*="Kernel X-Ray"]')?.getAttribute('aria-pressed') === 'true') document.querySelector('button[title*="Kernel X-Ray"]')?.click(); document.activeElement?.blur();`);

  // 2. DPR=2 Retina split canvas pixel variance on BOTH left & right panes
  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  await delay(500);
  const { data: dpr2B64 } = await cdp.call('Page.captureScreenshot', { format: 'png' });
  const dpr2Check = await evalJs(
    cdp,
    `(async () => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + ${JSON.stringify(dpr2B64)};
      await img.decode();
      const cv = document.createElement('canvas');
      cv.width = img.width;
      cv.height = img.height;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const stats = (x0, y0, x1, y1) => {
        const d = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
        let sum = 0; let sumSq = 0; let n = 0;
        for (let i = 0; i < d.length; i += 16) {
          const lum = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          sum += lum; sumSq += lum * lum; n += 1;
        }
        const mean = sum / Math.max(1, n);
        return Math.sqrt(Math.max(0, sumSq / Math.max(1, n) - mean * mean));
      };
      const halfX = Math.floor(img.width / 2);
      const y0 = Math.floor(img.height * 0.14);
      const y1 = Math.floor(img.height * 0.34);
      return {
        w: img.width,
        h: img.height,
        leftStd: stats(80, y0, halfX - 40, y1),
        rightStd: stats(halfX + 40, y0, img.width - 80, y1),
      };
    })()`,
  );
  assert(dpr2Check.w === 2880 && dpr2Check.leftStd > 5 && dpr2Check.rightStd > 5, `DPR=2 split render invalid: ${JSON.stringify(dpr2Check)}`);
  await setViewport(cdp, 1440, 900);

  // 3. Full mode pauses 3D draw calls while preserving <main> + JudgeTour Escape preserves Full layout
  await evalJs(
    cdp,
    `(() => {
      window.__s6DrawCalls = 0;
      const p = WebGL2RenderingContext?.prototype;
      if (p && !p.__s6Hooked) {
        p.__s6Hooked = true;
        const origE = p.drawElements;
        p.drawElements = function () { window.__s6DrawCalls++; return origE.apply(this, arguments); };
        const origA = p.drawArrays;
        p.drawArrays = function () { window.__s6DrawCalls++; return origA.apply(this, arguments); };
      }
      document.querySelector('button[aria-label*="Expand debugger to full"]')?.click();
    })()`,
  );
  await delay(150);
  await evalJs(cdp, `window.__s6DrawCalls = 0`);
  await delay(350);
  const fullState = await evalJs(
    cdp,
    `({ calls: window.__s6DrawCalls, mainDisplay: getComputedStyle(document.querySelector('main')).display })`,
  );
  assert(fullState.calls === 0 && fullState.mainDisplay !== 'none', `Full mode check failed: ${JSON.stringify(fullState)}`);
  await evalJs(cdp, `document.querySelector('.judge-tour-trigger')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.judge-tour-card'))`, 'Judge Tour opens');
  await evalJs(cdp, `document.querySelector('button[aria-label*="Expand debugger to full"]')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.trace-workbench.layout-full'))`, 'Debugger expands to Full while Judge Tour is open');
  await cdpKey(cdp, 'Escape');
  await waitUntil(cdp, `!document.querySelector('.judge-tour-card')`, 'Judge Tour closes on Escape');
  const fullPreserved = await evalJs(cdp, `Boolean(document.querySelector('.trace-workbench.layout-full'))`);
  assert(fullPreserved, 'Closing Judge Tour with Escape must not collapse Full debugger layout');
  await evalJs(cdp, `document.querySelector('button[aria-label*="Restore split 3D"]')?.click()`);
  await delay(250);

  // 4. Policy Sandbox weakened-crash narrative truth on right pane + zero rail clipping + accurate alert count
  await evalJs(cdp, `Array.from(document.querySelectorAll('.wb-tab')).find((b) => b.textContent?.includes('Policy Sandbox'))?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('[data-rule-id="deny_ivi_motor_write"]'))`, 'Policy Sandbox loaded');
  await evalJs(cdp, `document.querySelector('[data-rule-id="deny_ivi_motor_write"]')?.click()`);
  await evalJs(cdp, `document.querySelector('.policy-run-btn')?.click()`);
  await waitUntil(
    cdp,
    `(() => {
      const badge = document.querySelector('.telemetry-rail.right .rail-badge')?.textContent || '';
      const strip = document.querySelector('.stage-narrative-strip')?.textContent || '';
      return /COLLIDED.*WEAKENED/i.test(badge) && /POLICY WEAKENED/i.test(strip);
    })()`,
    'Weakened policy experiment reaches COLLIDED (POLICY WEAKENED) without false SAFE STOP',
    15000,
  );
  // Open X-Ray first so compromised .down .sb-status renders before measuring Dark & Light contrast
  await evalJs(cdp, `if (document.querySelector('button[title*="Kernel X-Ray"]')?.getAttribute('aria-pressed') !== 'true') document.querySelector('button[title*="Kernel X-Ray"]')?.click();`);
  await waitUntil(cdp, `Boolean(document.querySelector('.xray-sandbox-card.down .sb-status'))`, 'Compromised X-Ray card rendered');
  const measureContrastFnSrc = `(el) => {
    if (!el) return 0;
    const parseRgba = (s) => {
      const m = String(s || '').match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/i);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0, 0, 0, 0];
    };
    const blend = (fg, bg) => {
      const a = fg[3];
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
    };
    const chain = [];
    for (let n = el; n; n = n.parentElement) chain.unshift(parseRgba(getComputedStyle(n).backgroundColor));
    let bg = document.documentElement.dataset.theme === 'light' ? [220, 226, 234] : [13, 16, 21];
    for (const layer of chain) if (layer[3] > 0) bg = blend(layer, bg);
    const fg = parseRgba(getComputedStyle(el).color).slice(0, 3);
    const lum = ([r, g, b]) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const la = lum(fg), lb = lum(bg);
    return Number(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)).toFixed(2));
  }`;
  const weakenedHud = await evalJs(
    cdp,
    `(() => {
      const cr = ${measureContrastFnSrc};
      const rm = document.querySelector('.telemetry-rail.right .rail-metrics');
      const motorPill = document.querySelector('button[aria-label="Inject fault on Motor ECU"]');
      const headBadge = document.querySelector('.ws-head-badge')?.textContent || '';
      const alertMatch = headBadge.match(/(\\d[\\d,]*)\\s+alerts/);
      return {
        badge: document.querySelector('.telemetry-rail.right .rail-badge')?.textContent || '',
        strip: document.querySelector('.stage-narrative-strip')?.textContent || '',
        railMetricsClip: rm ? rm.scrollWidth - rm.clientWidth : 999,
        motorCrit: Boolean(motorPill?.classList.contains('tone-crit')),
        headBadge,
        alertCount: alertMatch ? Number(alertMatch[1].replace(/,/g, '')) : 999,
        xrayDownCrDark: cr(document.querySelector('.xray-sandbox-card.down .sb-status')),
      };
    })()`,
  );
  // Check Light theme contrast on X-Ray down badge & policy diff + Dissector Dark/Light badge contrast + 1024px weakened rail clip
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  await delay(180);
  const lightWeakContrast = await evalJs(
    cdp,
    `(() => {
      const cr = ${measureContrastFnSrc};
      return {
        xrayDownCrLight: cr(document.querySelector('.xray-sandbox-card.down .sb-status')),
        diffStatAddLight: cr(document.querySelector('.policy-diff-stat .add')),
        diffRowAddLight: cr(document.querySelector('.policy-diff-row.add')),
      };
    })()`,
  );
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  await evalJs(cdp, `if (document.querySelector('button[title*="Kernel X-Ray"]')?.getAttribute('aria-pressed') === 'true') document.querySelector('button[title*="Kernel X-Ray"]')?.click();`);
  // Switch to Packet Dissector, select a sev-crit row, verify Dark + Light badge contrast (including .ws-src-tag if present)
  await evalJs(cdp, `document.getElementById('wb-tab-packets')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-pkt-row.sev-crit'))`, 'Dissector shows sev-crit rows');
  await evalJs(cdp, `document.querySelector('.ws-pkt-row.sev-crit')?.click()`);
  await waitUntil(cdp, `Boolean(document.querySelector('.ws-pkt-row.sev-crit.selected'))`, 'sev-crit row selected');
  const darkBadgeCr = await evalJs(
    cdp,
    `(() => {
      const cr = ${measureContrastFnSrc};
      return cr(document.querySelector('.ws-pkt-row.sev-crit.selected .ws-proto-badge'));
    })()`,
  );
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  await delay(180);
  const lightBadgeCr = await evalJs(
    cdp,
    `(() => {
      const cr = ${measureContrastFnSrc};
      const tag = document.querySelector('.ws-pkt-row.selected .ws-src-tag') || document.querySelector('.ws-pkt-row .ws-src-tag');
      return {
        critSel: cr(document.querySelector('.ws-pkt-row.sev-crit.selected .ws-proto-badge')),
        critAny: cr(document.querySelector('.ws-pkt-row.sev-crit:not(.selected) .ws-proto-badge') || document.querySelector('.ws-pkt-row.sev-crit .ws-proto-badge')),
        srcTag: tag ? cr(tag) : 5.0,
      };
    })()`,
  );
  await evalJs(cdp, `document.querySelector('button[title*="Studio lighting"]')?.click()`);
  await setViewport(cdp, 1024, 768);
  const weak1024Clip = await evalJs(
    cdp,
    `(() => {
      const rail = document.querySelector('.telemetry-rail.right');
      const rm = rail?.querySelector('.rail-metrics');
      if (!rail || !rm) return 999;
      return Math.max(rm.scrollWidth - rm.clientWidth, rm.getBoundingClientRect().right - rail.getBoundingClientRect().right);
    })()`,
  );
  await setViewport(cdp, 1440, 900);
  assert(
    !weakenedHud.badge.includes('SAFE STOP') &&
      /COLLIDED.*WEAKENED/i.test(weakenedHud.badge) &&
      /POLICY WEAKENED/i.test(weakenedHud.strip) &&
      weakenedHud.railMetricsClip <= 1 &&
      weak1024Clip <= 1 &&
      weakenedHud.motorCrit &&
      weakenedHud.alertCount > 0 &&
      weakenedHud.alertCount <= 75 &&
      weakenedHud.xrayDownCrDark >= 4.5 &&
      lightWeakContrast.xrayDownCrLight >= 4.5 &&
      lightWeakContrast.diffStatAddLight >= 4.5 &&
      lightWeakContrast.diffRowAddLight >= 4.5 &&
      darkBadgeCr >= 4.5 &&
      lightBadgeCr.critSel >= 4.5 &&
      lightBadgeCr.critAny >= 4.5 &&
      lightBadgeCr.srcTag >= 4.5,
    `Weakened policy / contrast check failed: ${JSON.stringify({ weakenedHud, lightWeakContrast, darkBadgeCr, lightBadgeCr, weak1024Clip })}`,
  );
  await evalJs(cdp, `document.activeElement?.blur()`);
  await cdpKey(cdp, 'r');
  await waitUntil(cdp, `(document.querySelector('.phase-pill')?.textContent || '').includes('CRUISING')`, 'Reset after Policy Sandbox truth check');

  // 5. Responsive 1280x800, 1024x768, 768x900, 390x844 zero overflow, zero rail-metrics clipping & zero header collisions
  for (const [rw, rh] of [[1280, 800], [1024, 768], [768, 900], [390, 844]]) {
    await setViewport(cdp, rw, rh);
    const resp = await evalJs(
      cdp,
      `(() => {
        const sw = document.documentElement.scrollWidth;
        const iw = window.innerWidth;
        const clipped = [];
        for (const el of document.querySelectorAll('.top-header button, .top-header select')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > iw + 2 || r.left < -2) clipped.push(el.getAttribute('aria-label') || el.textContent?.trim());
        }
        for (const railSel of ['.telemetry-rail.left', '.telemetry-rail.right']) {
          const rail = document.querySelector(railSel);
          const rm = rail?.querySelector('.rail-metrics');
          if (rail && rm) {
            const rr = rail.getBoundingClientRect();
            const mr = rm.getBoundingClientRect();
            if (rm.scrollWidth - rm.clientWidth > 1 || mr.right > rr.right + 1) {
              clipped.push(railSel + '.rail-metrics:' + rm.scrollWidth + '/' + rm.clientWidth);
            }
          }
        }
        const tickR = document.querySelector('.timeline-tick')?.getBoundingClientRect();
        const tourR = document.querySelector('.judge-tour-trigger')?.getBoundingClientRect();
        const overlap = Boolean(tickR && tourR && !(tickR.right <= tourR.left + 1 || tourR.right <= tickR.left + 1 || tickR.bottom <= tourR.top + 1 || tourR.bottom <= tickR.top + 1));
        return { sw, iw, clipped, overlap };
      })()`,
    );
    assert(resp.sw <= resp.iw + 1 && resp.clipped.length === 0 && !resp.overlap, `Responsive failure at ${rw}x${rh}: ${JSON.stringify(resp)}`);
  }
  await setViewport(cdp, 1440, 900);

  // 6. Real WEBGL_lose_context overlay visibility, real mouse Retry click & non-blank pixel verification after restore
  const usedRealExt = await evalJs(
    cdp,
    `(() => {
      const c = document.querySelector('.split-canvas');
      const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
      const ext = gl?.getExtension('WEBGL_lose_context');
      if (ext) {
        window.__s6LostExt = ext;
        ext.loseContext();
        return true;
      }
      c?.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
      return false;
    })()`,
  );
  await waitUntil(cdp, `Boolean(document.querySelector('.webgl-recovery button'))`, 'WebGL recovery overlay renders with Retry button');
  const retryBox = await evalJs(
    cdp,
    `(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const cont = box(document.querySelector('.split-canvas-container'));
      const ov = box(document.querySelector('.webgl-recovery'));
      const btn = box(document.querySelector('.webgl-recovery button'));
      if (!cont || !ov || !btn) return null;
      return { cont, ov, btn };
    })()`,
  );
  assert(
    retryBox &&
      retryBox.btn.width > 80 &&
      retryBox.btn.height > 20 &&
      retryBox.btn.top >= retryBox.cont.top - 1 &&
      retryBox.btn.bottom <= retryBox.cont.bottom + 1 &&
      retryBox.btn.left >= retryBox.cont.left - 1 &&
      retryBox.btn.right <= retryBox.cont.right + 1,
    `WebGL recovery overlay/Retry button clipped outside viewport: ${JSON.stringify(retryBox)}`,
  );
  cdp.consoleErrors = cdp.consoleErrors.filter((m) => !/Context Lost|WebGL context lost/i.test(m));
  await cdpClickPoint(cdp, retryBox.btn.left + retryBox.btn.width / 2, retryBox.btn.top + retryBox.btn.height / 2);
  if (!usedRealExt) {
    await evalJs(cdp, `document.querySelector('.split-canvas')?.dispatchEvent(new Event('webglcontextrestored'))`);
  }
  await waitUntil(cdp, `!document.querySelector('.webgl-recovery') && window.__aegisModelsLoaded`, 'WebGL recovery overlay dismisses and models reload after Retry', 25000);
  await delay(800);
  const { data: restoredB64 } = await cdp.call('Page.captureScreenshot', { format: 'png' });
  const restoredCheck = await evalJs(
    cdp,
    `(async () => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + ${JSON.stringify(restoredB64)};
      await img.decode();
      const cv = document.createElement('canvas');
      cv.width = img.width;
      cv.height = img.height;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const stats = (x0, y0, x1, y1) => {
        const d = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
        let sum = 0; let sumSq = 0; let n = 0;
        for (let i = 0; i < d.length; i += 16) {
          const lum = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          sum += lum; sumSq += lum * lum; n += 1;
        }
        const mean = sum / Math.max(1, n);
        return Math.sqrt(Math.max(0, sumSq / Math.max(1, n) - mean * mean));
      };
      const halfX = Math.floor(img.width / 2);
      const y0 = Math.floor(img.height * 0.14);
      const y1 = Math.floor(img.height * 0.34);
      return { leftStd: stats(80, y0, halfX - 40, y1), rightStd: stats(halfX + 40, y0, img.width - 80, y1) };
    })()`,
  );
  assert(restoredCheck.leftStd > 5 && restoredCheck.rightStd > 5, `WebGL restore left blank pixels: ${JSON.stringify(restoredCheck)}`);

  cdp.assertClean('SEASON6_GATES');
  console.log(`[ui-e2e] [PASS] Season 6 Gates: split bundle=${(entryStat.size / 1024).toFixed(1)}kB, DPR=2, Full pause, Policy truth, 1024/768/390 responsive & WebGL recovery OK!`);
}

async function main() {
  await fsp.mkdir(QA_DIR, { recursive: true });
  await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });

  // Build valid deterministic .pcapng test fixture via shared/pcapngCodec.mjs
  const pcapBytes = encodePcapng(
    [
      {
        no: 1,
        tick: 22,
        tUs: 1100000,
        arch: 'qnx',
        proto: 'ABILITY',
        severity: 'crit',
        sourceTag: 'wire',
        src: 'aegis-infotainment',
        srcPid: 1036311,
        srcUid: 200,
        srcPrio: 10,
        dst: '/dev/aegis/motor',
        dstPid: 1036309,
        op: 'DCMD_AEGIS_SET_TORQUE',
        dcmd: 0x400405,
        errCode: 'EPERM',
        sigNum: 0,
        abilityName: 'aegis/motor_write',
        abilityMask: 'R-LI',
        corrId: 229,
        info: 'EPERM denied +350Nm from u200',
        rawBytes: new Uint8Array(40),
      },
    ],
    { os: 'QNX 8.0.0 x86_64', app: 'AegisQNX E2E Roundtrip' },
  );
  await fsp.writeFile(TMP_PCAPNG, pcapBytes);

  const livePort = CAPTURE_ONLY ? 4283 : 4183;
  const staticPort = CAPTURE_ONLY ? 4284 : 4184;
  const cdpPort = CAPTURE_ONLY ? 9249 : 9239;
  const bridge = spawn(process.execPath, ['server/bridge.mjs', '--serve-dist', '--port', String(livePort)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const staticSrv = await startStaticDocsServer(staticPort);
  let chr = null;
  let cdp = null;

  try {
    await waitForHttpOk(`http://127.0.0.1:${livePort}/api/health`);
    const launched = await launchChromium(cdpPort);
    chr = launched.chr;
    cdp = launched.cdp;
    await cdp.call('Page.enable');
    await cdp.call('Runtime.enable');
    await cdp.call('Network.enable');
    await cdp.call('Page.addScriptToEvaluateOnNewDocument', {
      source: "addEventListener('webglcontextlost', () => console.error('WebGL context lost'), true);",
    });

    if (CAPTURE_ONLY) {
      await captureChampionshipScreens(cdp, `http://127.0.0.1:${livePort}`);
    } else {
      await runCockpitSuite(cdp, `http://127.0.0.1:${livePort}`, false);
      await runCockpitSuite(cdp, `http://127.0.0.1:${staticPort}`, true);
      await runCodelabSuite(cdp, `http://127.0.0.1:${staticPort}`);
      await runSeason6GateChecks(cdp, `http://127.0.0.1:${livePort}`);
      console.log('\n[PASS] ALL UI & WIRESHARK EXHAUSTIVE E2E SUITES PASSED WITH 0 ERRORS!');
    }
  } finally {
    if (cdp) cdp.close();
    if (chr && !chr.killed) chr.kill('SIGTERM');
    if (bridge && !bridge.killed) bridge.kill('SIGTERM');
    staticSrv.close();
    await delay(250);
    await fsp.rm(CHROME_USER_DATA, { recursive: true, force: true });
    await fsp.rm(TMP_PCAPNG, { force: true });
  }
}

main().catch((err) => {
  console.error('[ui-e2e] FAILED:', err);
  process.exit(1);
});
