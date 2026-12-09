#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createBridgeServer } from '../server/bridge.mjs';
import { QconnClient, QnxGuardianClient, QnxTargetConnector } from '../server/qnxConnector.mjs';
import { encodePcapng } from '../shared/pcapngCodec.mjs';
import { buildGenericKev } from '../shared/kevSynth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_ROOT = path.join(ROOT, '.run');

async function listen(server, port = 0, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server.address().port;
}

async function closeNet(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function within(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition');
}

class WsHarness {
  constructor(socket) {
    this.socket = socket;
    this.queue = [];
    this.pending = [];
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      const index = this.pending.findIndex((entry) => entry.predicate(msg));
      if (index >= 0) {
        const [entry] = this.pending.splice(index, 1);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      } else {
        this.queue.push(msg);
      }
    });
  }

  static async open(url, origin, headers = {}) {
    const requestHeaders = { ...headers };
    if (origin !== undefined) requestHeaders.Origin = origin;
    const socket = new WebSocket(url, { headers: requestHeaders });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return new WsHarness(socket);
  }

  send(value) {
    this.socket.send(JSON.stringify(value));
  }

  next(predicate, timeoutMs = 4000) {
    const index = this.queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const entry = { predicate, resolve, timer: null };
      entry.timer = setTimeout(() => {
        const pendingIndex = this.pending.indexOf(entry);
        if (pendingIndex >= 0) this.pending.splice(pendingIndex, 1);
        reject(new Error(`Timed out waiting for WebSocket message: ${predicate.toString()}; queued=${this.queue.map((m) => m.type).join(',')}`));
      }, timeoutMs);
      this.pending.push(entry);
    });
  }

  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      this.socket.once('close', resolve);
      this.socket.close();
    });
  }
}

async function expectWsHandshakeRejected(url, headers, label) {
  const socket = new WebSocket(url, { headers });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} rejection timed out`)), 2000);
    socket.once('open', () => {
      clearTimeout(timer);
      socket.close();
      reject(new Error(`${label} was accepted`));
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      try {
        assert.match(err.message, /403/);
        resolve();
      } catch (assertion) {
        reject(assertion);
      }
    });
  });
}

async function expectWsOriginRejected(url, origin) {
  await expectWsHandshakeRejected(url, { Origin: origin }, `Origin ${JSON.stringify(origin)}`);
}

class MockGuardianServer {
  constructor() {
    this.requests = [];
    this.connections = 0;
    this.noiseOnConnect = false;
    this.stepDelayMs = 0;
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.sockets = new Set();
    this.kev = Buffer.from(buildGenericKev({ seed: 53, durationMs: 8 }));
    this.server = net.createServer((socket) => this.onConnection(socket));
  }

  onConnection(socket) {
    this.connections += 1;
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
    if (this.noiseOnConnect) socket.write('{"unsolicited":true}\nnot-json\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\n')) {
        const index = buffer.indexOf('\n');
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        this.requests.push(req);
        if (req.type === 'slow') {
          setTimeout(() => {
            if (!socket.destroyed) socket.write('{"ack":"reset"}\n');
          }, 150);
          continue;
        }
        if (req.type === 'close_me') {
          socket.destroy();
          continue;
        }
        if (req.type === 'big') {
          socket.write('x'.repeat(2 * 1024 * 1024 + 32));
          continue;
        }
        if (req.type === 'step') {
          this.inFlight += 1;
          this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
          const respond = () => {
            this.inFlight -= 1;
            if (!socket.destroyed) socket.write(`${JSON.stringify({
              tick: req.tick,
              mono: { alive: true, motor_torque_nm: 20, brake_pct: 0 },
              qnx: { brake_pct: 0, motor: { torque_nm: 20 }, procs: { motor: { alive: true } } },
            })}\n`);
          };
          if (this.stepDelayMs > 0) setTimeout(respond, this.stepDelayMs);
          else respond();
          continue;
        }
        if (req.type === 'fetch_kev') {
          socket.write(`${JSON.stringify({ ack: 'fetch_kev', offset: req.offset, next_offset: req.offset + this.kev.length, eof: true, bytes: this.kev.length, data: this.kev.toString('base64') })}\n`);
          continue;
        }
        if (['reset', 'chaos', 'inject', 'trace_start', 'trace_stop'].includes(req.type)) {
          socket.write(`${JSON.stringify({ ack: req.type })}\n`);
        }
      }
    });
  }

  async start() {
    this.port = await listen(this.server);
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await closeNet(this.server);
  }
}

function makeConnector(port) {
  const guardian = new QnxGuardianClient('127.0.0.1', port);
  const connector = {
    guardian,
    mode: 'qemu',
    host: '127.0.0.1',
    port,
    configs: [],
    async canReachGuardian() {
      await guardian.connect(800);
      return true;
    },
    status() {
      return { ok: true, mode: this.mode, host: this.host, port: this.port, qemuConnected: guardian.isConnected };
    },
    async ensureQemuBooted() {
      throw new Error('Unexpected QEMU boot in hermetic test');
    },
    async connectTarget(cfg) {
      this.configs.push(cfg);
      this.mode = cfg.mode;
      if (cfg.mode === 'offline') guardian.close();
      return { ok: true, ...this.status() };
    },
    async pullLiveKev() {
      throw new Error('Unexpected live pull in hermetic test');
    },
    shutdown() {
      guardian.close();
    },
  };
  return connector;
}

async function response(pathname, options = {}) {
  const res = await fetch(pathname, options);
  const text = await res.text();
  let body = text;
  if (text && (res.headers.get('content-type') ?? '').includes('application/json')) body = JSON.parse(text);
  return { res, text, body };
}

function httpRequest(port, method, requestPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    let result = null;
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        result = { status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') };
        resolve(result);
      });
    });
    req.on('error', (err) => result ? resolve(result) : reject(err));
    if (body !== null) req.write(body);
    req.end();
  });
}

function rawHttpRequest(port, requestText) {
  return new Promise((resolve, reject) => {
    let output = '';
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.on('connect', () => socket.write(requestText));
    socket.on('data', (chunk) => { output += chunk.toString('utf8'); });
    socket.on('end', () => resolve(output));
    socket.on('error', reject);
  });
}

function chunkedUpload(port, pathname, bytes) {
  return new Promise((resolve, reject) => {
    let received = null;
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST',
      headers: { 'Transfer-Encoding': 'chunked', 'Content-Type': 'application/octet-stream' },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        received = { status: res.statusCode, connection: res.headers.connection, body: Buffer.concat(chunks).toString('utf8') };
        resolve(received);
      });
    });
    req.on('error', (err) => {
      if (received) resolve(received);
      else reject(err);
    });
    let offset = 0;
    const writeNext = () => {
      if (received || req.destroyed || offset >= bytes.length) {
        if (!req.destroyed && offset >= bytes.length) req.end();
        return;
      }
      const end = Math.min(bytes.length, offset + 1024 * 1024);
      req.write(bytes.subarray(offset, end));
      offset = end;
      setImmediate(writeNext);
    };
    writeNext();
  });
}

function slowJsonBody(port) {
  return new Promise((resolve, reject) => {
    let result = null;
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/target/connect', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': 100, Connection: 'close' },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        result = { status: res.statusCode, connection: res.headers.connection, body: Buffer.concat(chunks).toString('utf8') };
        resolve(result);
      });
    });
    req.on('error', (err) => result ? resolve(result) : reject(err));
    req.write('{');
    setTimeout(() => req.destroy(), 2000).unref();
  });
}

async function testHttp(bridge, connector, fixture) {
  const base = `http://127.0.0.1:${bridge.options.port}`;
  assert.equal(bridge.server.headersTimeout, 10000);
  assert.equal(bridge.server.requestTimeout, 30000);
  assert.equal(bridge.server.keepAliveTimeout, 5000);

  for (const route of ['/api/health', '/api/target/status']) {
    const { res, body } = await response(`${base}${route}`);
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    for (const [name, expected] of Object.entries({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
    })) assert.equal(res.headers.get(name), expected);
  }

  let result = await response(`${base}/api/captures`);
  assert.equal(result.res.status, 200);
  assert.equal(result.body.captures[0].id, 'baseline_cruise');
  assert.equal(result.body.captures[0].verified, true);
  result = await response(`${base}/api/captures/baseline_cruise`);
  assert.equal(result.res.status, 200);
  assert.equal(result.body.frames.length, 1);
  result = await response(`${base}/api/captures/not-valid`);
  assert.equal(result.res.status, 404);
  result = await response(`${base}/api/captures/baseline_cruise/kev`);
  assert.equal(result.res.status, 404);

  result = await response(`${base}/api/not-a-real-route`);
  assert.equal(result.res.status, 404);
  assert.deepEqual(result.body, { error: 'Not found' });
  result = await response(`${base}/api/health`, { method: 'POST' });
  assert.equal(result.res.status, 405);
  assert.equal(result.res.headers.get('allow'), 'GET, HEAD');
  result = await response(`${base}/api/captures/baseline_cruise`, { method: 'POST' });
  assert.equal(result.res.status, 405);
  result = await response(`${base}/api/health`, { method: 'HEAD' });
  assert.equal(result.res.status, 200);
  assert.equal(result.text, '');

  result = await response(`${base}/`);
  assert.equal(result.res.status, 200);
  assert.equal(result.text, '<html>fixture</html>');
  result = await response(`${base}/app.js`, { method: 'HEAD' });
  assert.equal(result.res.status, 200);
  assert.equal(result.text, '');
  result = await response(`${base}/missing.js`);
  assert.equal(result.res.status, 404);
  result = await response(`${base}/escape.js`);
  assert.equal(result.res.status, 403);

  for (const [method, requestPath, headers, body] of [
    ['GET', '/api/health', { Host: 'evil.example' }, null],
    ['GET', '/api/evidence', { Host: 'evil.example' }, null],
    ['HEAD', '/', { Host: 'evil.example' }, null],
    ['POST', '/api/target/connect', { Host: 'evil.example', 'Content-Type': 'application/json' }, '{"mode":"offline"}'],
  ]) {
    const forbidden = await httpRequest(bridge.options.port, method, requestPath, headers, body);
    assert.equal(forbidden.status, 403, `${method} ${requestPath} with foreign Host`);
  }
  for (const host of [`127.0.0.1:${bridge.options.port}/`, `127.0.0.1:${bridge.options.port}\\`, `127.0.0.1:${bridge.options.port}@evil.example`]) {
    const forbidden = await httpRequest(bridge.options.port, 'GET', '/api/health', { Host: host });
    assert.equal(forbidden.status, 403, `Malformed Host ${JSON.stringify(host)}`);
  }
  for (const host of [`localhost:${bridge.options.port}`, '127.0.0.1:5173']) {
    const allowedHost = await httpRequest(bridge.options.port, 'GET', '/api/health', { Host: host });
    assert.equal(allowedHost.status, 200, `loopback/Vite Host ${host}`);
  }
  for (const contentType of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
    const wrongType = await httpRequest(bridge.options.port, 'POST', '/api/target/connect', { 'Content-Type': contentType }, 'mode=offline');
    assert.equal(wrongType.status, 415);
  }
  const noTypeChunked = await httpRequest(
    bridge.options.port, 'POST', '/api/target/connect', { 'Transfer-Encoding': 'chunked' }, '{"mode":"offline"}',
  );
  assert.equal(noTypeChunked.status, 415);
  const emptyOrigin = await httpRequest(
    bridge.options.port, 'POST', '/api/target/connect', { 'Content-Type': 'application/json', Origin: '' }, '{"mode":"offline"}',
  );
  assert.equal(emptyOrigin.status, 403);
  const malformedUrl = await rawHttpRequest(
    bridge.options.port,
    `GET //[invalid HTTP/1.1\r\nHost: 127.0.0.1:${bridge.options.port}\r\nConnection: close\r\n\r\n`,
  );
  assert.match(malformedUrl, /^HTTP\/1\.1 400 /);
  const booleanPort = await httpRequest(
    bridge.options.port, 'POST', '/api/target/connect', { 'Content-Type': 'application/json' }, '{"mode":"tcp_guardian","port":true}',
  );
  assert.equal(booleanPort.status, 400);
  const slow = await slowJsonBody(bridge.options.port);
  assert.equal(slow.status, 408);
  assert.equal(slow.connection, 'close');

  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
  });
  assert.equal(result.res.status, 400);
  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"mode":"tcp_guardian","port":0}',
  });
  assert.equal(result.res.status, 400);
  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'tcp_guardian', host: '192.0.2.10', port: 9100 }),
  });
  assert.equal(result.res.status, 403);
  assert.equal(connector.configs.length, 0);
  result = await response(`${base}/api/target/qconn-snapshot?host=192.0.2.10&port=8000`);
  assert.equal(result.res.status, 403);
  result = await response(`${base}/api/target/qconn-snapshot?host=127.0.0.1&port=nope`);
  assert.equal(result.res.status, 400);
  result = await response(`${base}/api/target/pull-kev`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"seconds":-1}',
  });
  assert.equal(result.res.status, 400);
  result = await response(`${base}/api/target/pull-kev`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"seconds":true}',
  });
  assert.equal(result.res.status, 400, 'Boolean seconds must never coerce to one');
  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: `${base}/` }, body: '{"mode":"offline"}',
  });
  assert.equal(result.res.status, 403, 'Origin with a trailing slash must not be canonicalized into acceptance');

  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"mode":"offline"}',
  });
  assert.equal(result.res.status, 415);
  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{"mode":"offline"}',
  });
  assert.equal(result.res.status, 403);
  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{"mode":"offline"}',
  });
  assert.equal(result.res.status, 200);
  result = await response(`${base}/api/target/disconnect`, { method: 'POST' });
  assert.equal(result.res.status, 200, 'Bodyless POST without Content-Type must remain supported');
  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'tcp_guardian', host: '::ffff:169.254.169.254', port: 9100 }),
  });
  assert.equal(result.res.status, 400);
  result = await response(`${base}/api/target/connect`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: '{"__proto__":{"polluted":"yes"},"mode":"offline"}',
  });
  assert.equal(result.res.status, 200);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  for (const body of [
    { mode: 'ssh_tracelogger', host: '-oProxyCommand=bad', user: 'root', port: 22 },
    { mode: 'ssh_tracelogger', host: '127.0.0.1', user: '-oProxyCommand=bad', port: 22 },
  ]) {
    result = await response(`${base}/api/target/connect`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(result.res.status, 400);
  }
  result = await response(`${base}/%2e%2e%2foutside.txt`);
  assert.ok([400, 403].includes(result.res.status));
  result = await response(`${base}/api/captures/rogue_motor`);
  assert.equal(result.res.status, 404);

  for (const invalid of [Buffer.from('bad'), Buffer.from('TRACE_HEADER_BEGIN::bad')]) {
    result = await response(`${base}/api/trace/upload?filename=bad.kev`, { method: 'POST', body: invalid });
    assert.equal(result.res.status, 400);
  }
  const invalidPcap = new Uint8Array(28);
  const invalidDv = new DataView(invalidPcap.buffer);
  invalidDv.setUint32(0, 0x0a0d0d0a, true);
  invalidDv.setUint32(4, 28, true);
  invalidDv.setUint32(24, 28, true);
  result = await response(`${base}/api/trace/upload`, { method: 'POST', body: invalidPcap });
  assert.equal(result.res.status, 400);

  result = await response(`${base}/api/trace/upload?filename=..%2F..%2Fevil.png`, {
    method: 'POST', body: encodePcapng([]),
  });
  assert.equal(result.res.status, 200);
  assert.equal(result.body.format, 'pcapng');
  assert.equal(result.body.summary.sourceFile, 'evil.png');
  result = await response(`${base}/api/trace/upload?filename=generic.kev`, {
    method: 'POST', body: buildGenericKev({ seed: 7, durationMs: 8 }),
  });
  assert.equal(result.res.status, 200);
  assert.equal(result.body.format, 'kev');
  assert.ok(result.body.summary.packetCount > 0);
  result = await response(`${base}/api/trace/upload?filename=magic-first.pcapng`, {
    method: 'POST', body: encodePcapng([], { app: 'TRACE_HEADER_BEGIN:: valid PCAPNG metadata' }),
  });
  assert.equal(result.res.status, 200);
  assert.equal(result.body.format, 'pcapng', 'SHB magic must take precedence over marker text');

  result = await response(`${base}/api/trace/upload`, {
    method: 'POST', body: new Uint8Array(25 * 1024 * 1024 + 1),
  });
  assert.equal(result.res.status, 413);
  assert.equal(result.res.headers.get('connection'), 'close');
  const streamed = await chunkedUpload(bridge.options.port, '/api/trace/upload', new Uint8Array(25 * 1024 * 1024 + 1));
  assert.equal(streamed.status, 413);
  assert.equal(streamed.connection, 'close');
  console.log('[PASS] HTTP Origin/CSRF/Content-Type/SSRF/proto-pollution/SSH/path/404/upload/chunked-413 defenses');

  const allowConnector = {
    configs: [],
    async connectTarget(cfg) { this.configs.push(cfg); return { ok: true, ...cfg }; },
    shutdown() {},
  };
  const allowed = createBridgeServer({ port: 0, connector: allowConnector, allowRemoteTargets: true });
  await allowed.listen();
  try {
    result = await response(`http://127.0.0.1:${allowed.options.port}/api/target/connect`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'tcp_guardian', host: '192.0.2.10', port: 9100 }),
    });
    assert.equal(result.res.status, 200);
    assert.equal(allowConnector.configs[0].host, '192.0.2.10');
    result = await response(`http://127.0.0.1:${allowed.options.port}/api/target/connect`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'tcp_guardian', host: '0:0:0:0:0:ffff:169.254.169.254', port: 9100 }),
    });
    assert.equal(result.res.status, 400, 'Expanded IPv4-mapped IPv6 must be rejected even with remote targets enabled');
  } finally {
    await allowed.close();
  }
  console.log('[PASS] Explicit allow-remote-targets opt-in and expanded mapped-IPv6 rejection');

  const offlineConnector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: 9101 });
  await offlineConnector.connectTarget({ mode: 'offline' });
  let offlineProbes = 0;
  offlineConnector.guardian.connect = async () => {
    offlineProbes += 1;
    throw new Error('Explicit offline must not probe Guardian');
  };
  const offlineBridge = createBridgeServer({ port: 0, connector: offlineConnector });
  await offlineBridge.listen();
  try {
    const offlineHealth = await response(`http://127.0.0.1:${offlineBridge.options.port}/api/health`);
    assert.equal(offlineHealth.res.status, 200);
    assert.equal(offlineHealth.body.mode, 'offline');
    assert.equal(offlineProbes, 0);
  } finally {
    await offlineBridge.close();
  }

  const rootDir = path.dirname(fixture.capturesDir);
  const rooted = createBridgeServer({ rootDir, connector: { shutdown() {} } });
  assert.equal(rooted.capturesDir, path.join(rootDir, 'captures'));
  assert.equal(rooted.distDir, path.join(rootDir, 'dist'));
  await rooted.close();
  const symlink = path.join(rootDir, 'bridge-link.mjs');
  await fsp.symlink(path.join(ROOT, 'server', 'bridge.mjs'), symlink);
  for (const args of [['--unknown'], ['--port', ''], ['--qnx-port', '   '], ['--host', ''], ['--host', '   ']]) {
    const cli = spawnSync(process.execPath, [symlink, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(cli.status, 2, `symlinked bridge ${args.join(' ')}: ${cli.stderr}`);
  }
  console.log('[PASS] rootDir directory defaults and real symlinked CLI usage exit=2');
}

async function testWebSocketOrigins(bridge) {
  const url = `ws://127.0.0.1:${bridge.options.port}/ws`;
  for (const origin of ['https://evil.example', 'null', '', 'http://127.0.0.1:1', 'file://localhost/tmp', `http://127.0.0.1:${bridge.options.port}/`]) {
    await expectWsOriginRejected(url, origin);
  }
  await expectWsHandshakeRejected(url, { Host: 'evil.example' }, 'Foreign WebSocket Host');
  for (const origin of [`http://127.0.0.1:${bridge.options.port}`, 'http://localhost:5173', 'http://[::1]:5173']) {
    const client = await WsHarness.open(url, origin);
    await client.close();
  }
  const viteProxy = await WsHarness.open(url, undefined, { Host: '127.0.0.1:5173' });
  await viteProxy.close();
  const oversize = new WebSocket(url);
  await new Promise((resolve, reject) => {
    oversize.once('open', resolve);
    oversize.once('error', reject);
  });
  const oversizedClose = new Promise((resolve) => oversize.once('close', (code) => resolve(code)));
  oversize.send(Buffer.alloc(64 * 1024 + 1));
  assert.equal(await oversizedClose, 1009);
  assert.equal(bridge.wss.options.maxPayload, 64 * 1024);
  console.log('[PASS] WebSocket Host/Origin 403 matrix + Vite proxy acceptance + live 65 KiB close=1009');
}

async function testWebSockets(bridge, mock) {
  const url = `ws://127.0.0.1:${bridge.options.port}/ws`;
  let connectionId = 0;
  let blockFrames = false;
  bridge.wss.on('connection', (ws) => {
    connectionId += 1;
    if (connectionId === 3) {
      Object.defineProperty(ws, 'bufferedAmount', {
        configurable: true,
        get: () => blockFrames ? 5 * 1024 * 1024 : 0,
      });
    }
  });

  const first = await WsHarness.open(url);
  const second = await WsHarness.open(url);
  first.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  await first.next((m) => m.type === 'status' && m.phase === 'running');
  await first.next((m) => m.type === 'frame');
  const resetCount = mock.requests.filter((r) => r.type === 'reset').length;

  second.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous' });
  await second.next((m) => m.type === 'error' && /Another WebSocket client/.test(m.message));
  assert.equal(mock.requests.filter((r) => r.type === 'reset').length, resetCount);
  second.send({ type: 'inject', payload: { action: 'hog' } });
  await second.next((m) => m.type === 'error' && /No active/.test(m.message));

  first.send({
    type: 'inject',
    payload: {
      action: 'devctl', target: 'motor', uid: 200, torque_nm: 100,
      summary: 'must-not-cross', unexpected: 'must-not-cross', type: 'reset',
    },
  });
  await waitFor(() => mock.requests.some((r) => r.type === 'inject'));
  const injected = mock.requests.find((r) => r.type === 'inject');
  assert.deepEqual(injected, { type: 'inject', action: 'devctl', target: 'motor', uid: 200, torque_nm: 100 });

  const injectRequests = () => mock.requests.filter((r) => r.type === 'inject');
  const expectInjectForwarded = async (message, expected) => {
    const before = injectRequests().length;
    first.send(message);
    await waitFor(() => injectRequests().length === before + 1);
    assert.deepEqual(injectRequests().at(-1), expected);
  };
  const expectInjectRejected = async (payload, expectedMessage) => {
    const before = injectRequests().length;
    first.send({ type: 'inject', payload, autoHazard: false });
    const error = await first.next((m) => m.type === 'error' && m.message === expectedMessage);
    assert.equal(error.message, expectedMessage);
    await delay(30);
    assert.equal(injectRequests().length, before, `${expectedMessage} must not reach Guardian`);
  };

  await expectInjectForwarded({
    type: 'inject',
    payload: { action: 'segv', proc: 'planner', signal: 11, summary: 'CLI: SIGSEGV aegis-planner' },
    autoHazard: true,
  }, { type: 'inject', action: 'segv', proc: 'planner' });
  for (const signal of [2, 9, 15, 16, 17]) {
    await expectInjectForwarded({
      type: 'inject', payload: { action: 'kill', proc: 'planner', signal }, autoHazard: false,
    }, { type: 'inject', action: 'kill', proc: 'planner', signal });
  }
  for (const [action, signal] of [['kill', 10], ['kill', 12], ['kill', 11], ['segv', 9], ['kill', 99]]) {
    await expectInjectRejected({ action, proc: 'planner', signal }, 'Invalid inject signal');
  }

  await expectInjectForwarded({
    type: 'inject', payload: { action: 'devctl', target: 'motor', hex: 'de-ad, be:ef' }, autoHazard: false,
  }, { type: 'inject', action: 'devctl', target: 'motor', hex: 'deadbeef' });
  for (const [hex, expectedMessage] of [
    ['00\n01', 'Invalid inject hex payload'],
    ['00\r01', 'Invalid inject hex payload'],
    ['00\t01', 'Invalid inject hex payload'],
    ['00\x0001', 'Invalid inject hex payload'],
    ['00\x7f01', 'Invalid inject hex payload'],
    ['00g1', 'Invalid inject hex payload'],
    ['de-a', 'Invalid inject hex length'],
    ['00'.repeat(129), 'Invalid inject hex length'],
    [`00${':'.repeat(279)}`, 'Invalid inject hex payload'],
  ]) {
    await expectInjectRejected({ action: 'devctl', target: 'motor', hex }, expectedMessage);
  }

  first.send({ type: 'user_drive', active: true, throttle: null });
  await first.next((m) => m.type === 'error' && /Invalid throttle/.test(m.message));
  first.send({ type: 'inject', payload: { action: 'devctl', target: 'motor', uid: 1.5 } });
  await first.next((m) => m.type === 'error' && /Invalid uid/.test(m.message));
  for (let i = 0; i < 100; i += 1) first.send({ type: 'chaos', fault: 'cpu_flood' });
  await first.next((m) => m.type === 'error' && /64 entries/.test(m.message));

  const serverSocket = Array.from(bridge.wss.clients)[0];
  serverSocket.isAlive = false;
  serverSocket.ping();
  await waitFor(() => serverSocket.isAlive === true);
  await first.close();

  second.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  await second.next((m) => m.type === 'status' && m.phase === 'running');
  await second.next((m) => m.type === 'frame');
  second.send({ type: 'stop' });
  await second.next((m) => m.type === 'status' && m.phase === 'idle');
  await second.close();

  const third = await WsHarness.open(url);
  blockFrames = true;
  let livePulls = 0;
  bridge.connector.pullLiveKev = async () => {
    livePulls += 1;
    return { summary: { packetCount: 1 }, packets: [{ no: 1, rawBytes: new Uint8Array([0x90]) }] };
  };
  third.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  await third.next((m) => m.type === 'status' && m.phase === 'running');
  third.send({ type: 'stream_kev', enabled: true });
  await waitFor(() => livePulls > 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(third.queue.some((m) => m.type === 'live_kev_batch'), false, 'Backpressured live_kev_batch must be shed');
  third.send({ type: 'start', scenario: 'invalid', mode: 'continuous' });
  await third.next((m) => m.type === 'error' && /Invalid scenario/.test(m.message));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(third.queue.some((m) => m.type === 'frame'), false);
  blockFrames = false;
  await third.next((m) => m.type === 'frame');
  third.send({ type: 'stop' });
  await third.next((m) => m.type === 'status' && m.phase === 'idle');
  await third.close();

  mock.stepDelayMs = 25;
  mock.maxInFlight = 0;
  const fourth = await WsHarness.open(url);
  fourth.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  fourth.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  await fourth.next((m) => m.type === 'status' && m.phase === 'running');
  fourth.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  await fourth.next((m) => m.type === 'status' && m.phase === 'running');
  await fourth.next((m) => m.type === 'frame');
  assert.equal(mock.maxInFlight, 1, 'Rapid restart must not overlap Guardian RPCs');
  fourth.send({ type: 'stop' });
  await fourth.next((m) => m.type === 'status' && m.phase === 'idle');
  await fourth.close();
  mock.stepDelayMs = 0;
  bridge.connector.pullLiveKev = async () => ({
    summary: { packetCount: 7n },
    packets: [{ no: 1, rawBytes: new Uint8Array([0x90]) }],
  });
  const fifth = await WsHarness.open(url);
  fifth.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  await fifth.next((m) => m.type === 'status' && m.phase === 'running');
  fifth.send({ type: 'stream_kev', enabled: true });
  const bigIntBatch = await fifth.next((m) => m.type === 'live_kev_batch');
  assert.equal(bigIntBatch.summary.packetCount, '7');
  fifth.send({ type: 'stop' });
  await fifth.next((m) => m.type === 'status' && m.phase === 'idle');
  await fifth.close();
  console.log('[PASS] WS single-writer/schema/queue/heartbeat/backpressure/restart lifecycle + BigInt-safe live frames');
}

async function testCrossWebSocketConcurrency() {
  const mock = new MockGuardianServer();
  await mock.start();
  const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: mock.port });
  connector.mode = 'qemu';
  connector.explicitOffline = false;
  const bridge = createBridgeServer({ port: 0, connector });
  const clients = [];
  const open = async () => {
    const client = await WsHarness.open(`ws://127.0.0.1:${bridge.options.port}/ws`);
    clients.push(client);
    return client;
  };
  try {
    await bridge.listen();
    const first = await open();
    const second = await open();
    first.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
    await first.next((m) => m.type === 'status' && m.phase === 'running');
    await first.next((m) => m.type === 'frame');
    first.send({ type: 'stream_kev', enabled: true });
    await waitFor(() => mock.requests.some((r) => r.type === 'trace_start'));
    await delay(20);
    first.send({ type: 'stop' });
    await delay(20);
    second.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
    await second.next((m) => m.type === 'status' && m.phase === 'running', 6000);
    await waitFor(() => mock.requests.filter((r) => r.type === 'reset').length >= 2, 6000);
    const traceStart = mock.requests.findIndex((r) => r.type === 'trace_start');
    const traceStop = mock.requests.findIndex((r, index) => index > traceStart && r.type === 'trace_stop');
    const fetchKev = mock.requests.findIndex((r, index) => index > traceStart && r.type === 'fetch_kev');
    const resets = mock.requests.map((r, index) => r.type === 'reset' ? index : -1).filter((index) => index >= 0);
    assert.ok(traceStart >= 0 && traceStart < traceStop && traceStop < fetchKev && fetchKev < resets[1], 'First pullLiveKev must drain before second client reset');
    await first.next((m) => m.type === 'status' && m.phase === 'idle');
    await first.close();
    second.send({ type: 'stop' });
    await second.next((m) => m.type === 'status' && m.phase === 'idle');
    await second.close();

    const restarting = await open();
    const competing = await open();
    restarting.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
    await restarting.next((m) => m.type === 'status' && m.phase === 'running');
    await restarting.next((m) => m.type === 'frame');
    mock.stepDelayMs = 25;
    mock.maxInFlight = 0;
    const resetsBefore = mock.requests.filter((r) => r.type === 'reset').length;
    restarting.send({ type: 'stop' });
    restarting.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
    competing.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
    await waitFor(() => [restarting, competing].some((client) => client.queue.some((m) => m.type === 'status' && m.phase === 'running')), 6000);
    await waitFor(() => mock.requests.filter((r) => r.type === 'reset').length >= resetsBefore + 1, 6000);
    await delay(150);
    const runningClients = [restarting, competing].filter((client) => client.queue.some((m) => m.type === 'status' && m.phase === 'running'));
    assert.equal(runningClients.length, 1, 'Exactly one WebSocket may win the stop/restart race');
    assert.equal(mock.requests.filter((r) => r.type === 'reset').length, resetsBefore + 1, 'Only the winning session may reset Guardian');
    assert.equal(mock.maxInFlight, 1, 'Guardian step RPCs must never overlap');
    const winner = runningClients[0];
    const loser = winner === restarting ? competing : restarting;
    await loser.next((m) => m.type === 'error' && /Another WebSocket client/.test(m.message));
    winner.queue = winner.queue.filter((m) => !(m.type === 'status' && m.phase === 'idle'));
    winner.send({ type: 'stop' });
    await winner.next((m) => m.type === 'status' && m.phase === 'idle');
    for (const client of [restarting, competing]) await client.close();
    console.log('[PASS] Cross-WS pullLiveKev drain precedes reset; stop+restart/start race has one owner and zero RPC overlap');
  } finally {
    for (const client of clients) {
      if (client.socket.readyState !== WebSocket.CLOSED) client.socket.terminate();
    }
    await bridge.close();
    await mock.close();
  }
}

async function testHttpWebSocketRpcSerialization() {
  const mock = new MockGuardianServer();
  await mock.start();
  const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: mock.port });
  let bridge;
  let client;
  const postPull = () => response(`http://127.0.0.1:${bridge.options.port}/api/target/pull-kev`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seconds: '0.01' }),
  });
  try {
    await connector.connectTarget({ mode: 'tcp_guardian', host: '127.0.0.1', port: mock.port });
    assert.ok(connector.guardian instanceof QnxGuardianClient);
    bridge = createBridgeServer({ port: 0, connector });
    await bridge.listen();

    const [firstPull, secondPull] = await Promise.all([postPull(), postPull()]);
    assert.equal(firstPull.res.status, 200, firstPull.text);
    assert.equal(secondPull.res.status, 200, secondPull.text);
    assert.deepEqual(
      mock.requests.map((request) => request.type),
      ['trace_start', 'trace_stop', 'fetch_kev', 'trace_start', 'trace_stop', 'fetch_kev'],
      'Concurrent HTTP captures must each drain completely before the next begins',
    );

    mock.requests.length = 0;
    client = await WsHarness.open(`ws://127.0.0.1:${bridge.options.port}/ws`);
    client.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
    await client.next((message) => message.type === 'status' && message.phase === 'running');
    await client.next((message) => message.type === 'frame');
    const beforePull = mock.requests.length;
    const pendingPull = postPull();
    await waitFor(() => mock.requests.slice(beforePull).some((request) => request.type === 'trace_start'));
    client.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
    const restartedPull = await pendingPull;
    assert.equal(restartedPull.res.status, 200, restartedPull.text);
    await client.next((message) => message.type === 'status' && message.phase === 'running');
    await waitFor(() => mock.requests.filter((request) => request.type === 'reset').length >= 2);

    const raced = mock.requests.slice(beforePull);
    const traceStart = raced.findIndex((request) => request.type === 'trace_start');
    const traceStop = raced.findIndex((request) => request.type === 'trace_stop');
    const fetchKev = raced.findIndex((request) => request.type === 'fetch_kev');
    const reset = raced.findIndex((request) => request.type === 'reset');
    assert.ok(traceStart >= 0 && traceStart < traceStop && traceStop < fetchKev, 'HTTP capture must remain contiguous');
    assert.ok(reset > fetchKev, 'WebSocket restart reset must wait for the HTTP capture to drain');
    assert.equal(
      raced.slice(traceStart, fetchKev + 1).some((request) => request.type === 'step' || request.type === 'reset'),
      false,
      'No WebSocket step or reset may interleave with an HTTP capture',
    );
    client.send({ type: 'stop' });
    await client.next((message) => message.type === 'status' && message.phase === 'idle');
    await client.close();
    client = null;
    console.log('[PASS] Real connector/Guardian HTTP+HTTP and HTTP+WS start/reset/step RPC serialization');
  } finally {
    if (client && client.socket.readyState !== WebSocket.CLOSED) client.socket.terminate();
    if (bridge) await bridge.close();
    else connector.shutdown();
    await mock.close();
  }
}

function connectorWithKevChunks(chunks, nextOffsetOverride = null) {
  const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: 9101 });
  connector.mode = 'qemu';
  let fetchCount = 0;
  connector.guardian = {
    isConnected: true,
    async request(payload) {
      if (payload.type === 'trace_start' || payload.type === 'trace_stop') return { ack: payload.type };
      if (payload.type !== 'fetch_kev') throw new Error(`Unexpected ${payload.type}`);
      const index = fetchCount++;
      const chunk = chunks[index];
      if (!chunk) throw new Error('Unexpected extra fetch');
      return {
        ack: 'fetch_kev',
        offset: payload.offset,
        next_offset: nextOffsetOverride ?? payload.offset + chunk.length,
        bytes: chunk.length,
        data: Buffer.from(chunk).toString('base64'),
        eof: index === chunks.length - 1,
      };
    },
  };
  return { connector, fetchCount: () => fetchCount };
}

async function testPullLiveKevBounds() {
  const kev = Buffer.from(buildGenericKev({ seed: 0x41, durationMs: 12 }));
  const paddedChunks = [kev.subarray(0, 1), kev.subarray(1, 3)];
  for (let offset = 3; offset < kev.length; offset += 3072) paddedChunks.push(kev.subarray(offset, Math.min(kev.length, offset + 3072)));
  const padded = connectorWithKevChunks(paddedChunks);
  const paddedResult = await padded.connector.pullLiveKev('0.01');
  assert.ok(paddedResult.packets.length > 0);
  assert.equal(paddedResult.summary.sourceFile, 'live-qnx:/dev/shmem/aegis_live.kev');

  const exactBytes = Buffer.alloc(Math.ceil(kev.length / 3072) * 3072);
  kev.copy(exactBytes);
  const exactChunks = [];
  for (let offset = 0; offset < exactBytes.length; offset += 3072) exactChunks.push(exactBytes.subarray(offset, offset + 3072));
  const exact = connectorWithKevChunks(exactChunks);
  const exactResult = await exact.connector.pullLiveKev(0.01);
  assert.ok(exactResult.packets.length > 0);
  assert.equal(exact.fetchCount(), exactChunks.length);
  assert.equal(exactChunks[exactChunks.length - 1].toString('base64').includes('='), false);

  const hostile = connectorWithKevChunks([Buffer.alloc(25 * 1024 * 1024 + 1, 0x41)], 1);
  await assert.rejects(hostile.connector.pullLiveKev(0.01), /25 MiB/);
  assert.equal(hostile.fetchCount(), 1, 'Oversized hostile chunk must stop on the first loop iteration');

  const invalidBase64 = new QnxTargetConnector({ rootDir: ROOT, qnxPort: 9101 });
  invalidBase64.mode = 'qemu';
  invalidBase64.guardian = {
    isConnected: true,
    async request(payload) {
      if (payload.type === 'trace_start' || payload.type === 'trace_stop') return { ack: payload.type };
      return { ack: 'fetch_kev', next_offset: 5, bytes: 5, data: 'ABCDE', eof: true };
    },
  };
  await assert.rejects(invalidBase64.pullLiveKev(0.01), /invalid base64/);

  for (const seconds of [true, false, null, '', ' 1', '1e0', '.5', '1.', {}, []]) {
    const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: 9101 });
    await assert.rejects(connector.pullLiveKev(seconds), /Capture seconds/, `Invalid seconds ${JSON.stringify(seconds)}`);
  }

  for (const failureType of ['trace_start', 'trace_stop', 'fetch_kev']) {
    const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: 9101 });
    connector.mode = 'qemu';
    connector.explicitOffline = false;
    connector.guardian = {
      isConnected: true,
      async request(payload, predicate) {
        const reply = payload.type === failureType ? { error: `hostile_${failureType}` } : { ack: payload.type };
        assert.ok(predicate(reply), `${failureType} predicate must accept Guardian errors`);
        return reply;
      },
    };
    const startedAt = Date.now();
    await assert.rejects(connector.pullLiveKev(0.01), new RegExp(`hostile_${failureType}`));
    assert.ok(Date.now() - startedAt < 2000, `${failureType} error must not wait for the 6-8s request timeout`);
  }
  console.log('[PASS] pullLiveKev strict seconds/base64/EOF/25 MiB bounds + immediate trace_start/trace_stop/fetch_kev error propagation');
}

async function testFragmentedGuardianAndMidConnectClose() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', () => {
      const bytes = Buffer.from('{"ack":"reset","fragmented":true}\n');
      let index = 0;
      const writeByte = () => {
        if (socket.destroyed || index >= bytes.length) return;
        socket.write(bytes.subarray(index, index + 1));
        index += 1;
        setImmediate(writeByte);
      };
      writeByte();
    });
  });
  const port = await listen(server);
  try {
    const client = new QnxGuardianClient('127.0.0.1', port);
    const reply = await client.request({ type: 'reset' }, (m) => m.ack === 'reset', 2000);
    assert.equal(reply.fragmented, true);
    client.close();

    const pending = client.connect(1000);
    client.close();
    await assert.rejects(pending, /closed/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(client.isConnected, false);
    assert.equal(client.socket, null);
    assert.equal(client.pendingSocket, null);
  } finally {
    for (const socket of sockets) socket.destroy();
    await closeNet(server);
  }
  console.log('[PASS] Guardian byte-fragmented JSON framing + mid-connect close destroys pending socket');
}

async function testGuardianRecovery(mock) {
  mock.noiseOnConnect = true;
  const client = new QnxGuardianClient('127.0.0.1', mock.port);
  const before = mock.connections;
  await Promise.all([client.connect(), client.connect(), client.connect()]);
  assert.equal(mock.connections, before + 1);
  const reset = await client.request({ type: 'reset' }, (m) => m.ack === 'reset', 500);
  assert.equal(reset.ack, 'reset');
  await assert.rejects(client.request({ type: 'slow' }, null, 60), /timeout/);
  assert.equal(client.isConnected, false);
  const recovered = await client.request({ type: 'reset' }, (m) => m.ack === 'reset', 500);
  assert.equal(recovered.ack, 'reset');
  await assert.rejects(client.request({ type: 'close_me' }, null, 500), /closed/);
  assert.equal((await client.request({ type: 'reset' }, (m) => m.ack === 'reset', 500)).ack, 'reset');
  await assert.rejects(client.request({ type: 'big' }, null, 500), /2 MiB/);
  assert.equal((await client.request({ type: 'reset' }, (m) => m.ack === 'reset', 500)).ack, 'reset');
  client.close();
  console.log('[PASS] Guardian concurrent connect/unsolicited lines/timeout/close/line-cap recovery');
}

function makeQconnServer(invalid = false) {
  return net.createServer((socket) => {
    let stage = 'info';
    socket.on('error', () => {});
    socket.write(invalid ? 'NOT_QCONN\r\n' : 'QCONN 1.0\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (stage === 'info' && text.includes('Info')) {
        socket.write('OS=QNX VERSION=8.0.0\r\n');
        stage = 'sinfo';
      } else if (stage === 'sinfo' && text.includes('service sinfo')) {
        socket.write('OK\r\n');
        stage = 'pids';
      } else if (stage === 'pids' && text.includes('get pids')) {
        socket.end('header\0/proc/boot/aegis-guardian');
        stage = 'done';
      }
    });
  });
}

async function testQconn(bridge) {
  const validServer = makeQconnServer();
  const port = await listen(validServer);
  try {
    const client = new QconnClient('127.0.0.1', port);
    const snap = await client.inspectTarget(2000);
    assert.equal(snap.banner, 'QCONN');
    assert.ok(snap.processes.includes('/proc/boot/aegis-guardian'));
    const result = await response(`http://127.0.0.1:${bridge.options.port}/api/target/qconn-snapshot?host=127.0.0.1&port=${port}`);
    assert.equal(result.res.status, 200);
    assert.equal(result.body.ok, true);
    const transitioning = new QnxTargetConnector({ rootDir: ROOT, qnxPort: 9101 });
    await transitioning.connectTarget({ mode: 'tcp_guardian', host: '127.0.0.1', port: bridge.connector.port });
    const previousGuardian = transitioning.guardian;
    assert.equal(previousGuardian.isConnected, true);
    await transitioning.connectTarget({ mode: 'qconn', host: '127.0.0.1', port });
    assert.equal(previousGuardian.isConnected, false, 'tcp_guardian -> qconn must close the old Guardian socket');
    assert.equal(transitioning.mode, 'qconn');
    assert.equal(await transitioning.canReachGuardian(), false, 'qconn health must not reconnect the stale Guardian');
    transitioning.shutdown();
  } finally {
    await closeNet(validServer);
  }
  const invalidServer = makeQconnServer(true);
  const invalidPort = await listen(invalidServer);
  try {
    await assert.rejects(new QconnClient('127.0.0.1', invalidPort).inspectTarget(2000), /Invalid QCONN banner/);
  } finally {
    await closeNet(invalidServer);
  }
  assert.throws(() => new QconnClient('127.0.0.1', 0), /Invalid port/);
  assert.throws(() => new QconnClient('127.0.0.1', true), /Invalid port/);
  console.log('[PASS] qconn banner/loopback/EOF + strict port types + tcp_guardian -> qconn cleanup');
}

async function testFragmentedQconn() {
  const writeBytes = (socket, bytes, done = null) => {
    let index = 0;
    const next = () => {
      if (socket.destroyed) return;
      if (index >= bytes.length) {
        if (done) done();
        return;
      }
      socket.write(bytes.subarray(index, index + 1));
      index += 1;
      setImmediate(next);
    };
    next();
  };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    let stage = 'info';
    let input = '';
    writeBytes(socket, Buffer.concat([Buffer.from([0xff, 0xfb, 0x01]), Buffer.from('QCONN \t\r\n')]));
    socket.on('data', (chunk) => {
      input += chunk.toString('utf8');
      if (stage === 'info' && input.includes('Info')) {
        input = '';
        stage = 'sinfo';
        writeBytes(socket, Buffer.concat([
          Buffer.from([0xff, 0xfa, 0x01, 0x02, 0x03, 0xff, 0xf0]),
          Buffer.from('OS=QNX VERSION=8.0.0\r\n'),
          Buffer.from([0xff, 0xfd, 0x03]),
        ]));
      } else if (stage === 'sinfo' && input.includes('service sinfo')) {
        input = '';
        stage = 'pids';
        writeBytes(socket, Buffer.from('NOT_OK\r\nOK\r\n'));
      } else if (stage === 'pids' && input.includes('get pids')) {
        input = '';
        stage = 'done';
        writeBytes(socket, Buffer.from('header\0/proc/boot/aegis-guardian'), () => socket.end());
      }
    });
  });
  const port = await listen(server);
  try {
    const snapshot = await new QconnClient('127.0.0.1', port).inspectTarget(3000);
    assert.equal(snapshot.banner, 'QCONN');
    assert.equal(snapshot.info.VERSION, '8.0.0');
    assert.ok(snapshot.processes.includes('/proc/boot/aegis-guardian'));
  } finally {
    await closeNet(server);
  }
  console.log('[PASS] qconn byte-at-a-time IAC WILL/DO + SB/SE + trailing-space banner + line-anchored OK');
}

async function testQconnRawFlood() {
  const sockets = new Set();
  const floods = new Map();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      clearInterval(floods.get(socket));
      floods.delete(socket);
      sockets.delete(socket);
    });
    socket.write('QCONN 1.0\r\n');
    socket.on('data', (chunk) => {
      if (!chunk.toString('utf8').includes('Info') || floods.has(socket)) return;
      const chunkOut = Buffer.alloc(16 * 1024, 0x41);
      chunkOut[0] = 0xff;
      chunkOut[1] = 0xfa;
      socket.write(chunkOut);
      floods.set(socket, setInterval(() => {
        if (!socket.destroyed) socket.write(chunkOut);
      }, 1));
    });
  });
  const port = await listen(server);
  try {
    const startedAt = Date.now();
    await assert.rejects(new QconnClient('127.0.0.1', port).inspectTarget(5000), /64 KiB/);
    assert.ok(Date.now() - startedAt < 1000, 'Raw IAC SB flood must abort immediately, not at the overall timeout');
    await waitFor(() => sockets.size === 0);
  } finally {
    for (const timer of floods.values()) clearInterval(timer);
    for (const socket of sockets) socket.destroy();
    await closeNet(server);
  }
  console.log('[PASS] qconn unterminated IAC SB raw-byte flood aborts and closes the socket immediately');
}

async function testAtomicConnectAndIpv6() {
  const reservation = net.createServer();
  const failedPort = await listen(reservation);
  await closeNet(reservation);
  const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: 9101 });
  const originalGuardian = connector.guardian;
  let offlineBridge;
  try {
    await assert.rejects(
      connector.connectTarget({ mode: 'tcp_guardian', host: '127.0.0.1', port: failedPort }),
      /connect|closed|timed out/i,
    );
    assert.equal(connector.mode, 'offline');
    assert.equal(connector.explicitOffline, true);
    assert.equal(connector.guardian, originalGuardian);
    assert.equal(connector.guardian.port, connector.qnxPort);
    assert.equal(connector.port, connector.qnxPort);
    offlineBridge = createBridgeServer({ port: 0, connector });
    await offlineBridge.listen();
    const health = await response(`http://127.0.0.1:${offlineBridge.options.port}/api/health`);
    assert.equal(health.res.status, 200);
    assert.equal(health.body.mode, 'offline');
    assert.equal(health.body.qemuConnected, false);
  } finally {
    if (offlineBridge) await offlineBridge.close();
    else connector.shutdown();
  }

  const qconnServer = makeQconnServer();
  const qconnPort = await listen(qconnServer, 0, '::1');
  const ipv6Bridge = createBridgeServer({ port: 0, host: '::1' });
  try {
    await ipv6Bridge.listen();
    const base = `http://[::1]:${ipv6Bridge.options.port}`;
    const health = await response(`${base}/api/health`);
    assert.equal(health.res.status, 200, health.text);
    const query = new URLSearchParams({ host: '::1', port: String(qconnPort) });
    const snapshot = await response(`${base}/api/target/qconn-snapshot?${query}`);
    assert.equal(snapshot.res.status, 200, snapshot.text);
    assert.equal(snapshot.body.ok, true);
    assert.equal(snapshot.body.banner, 'QCONN');
  } finally {
    await ipv6Bridge.close();
    await closeNet(qconnServer);
  }
  console.log('[PASS] Failed TCP connect preserves explicit-offline state + live IPv6 HTTP/qconn snapshot');
}

async function testQemuDoubleSignal(fixture, scriptCopy) {
  const pidFile = path.join(fixture, 'fake-qemu-double.pid');
  const fakeQemu = path.join(fixture, 'fake-qemu-double.py');
  const grandchildCode = 'import signal, time\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nwhile True:\n    time.sleep(60)\n';
  await fsp.writeFile(fakeQemu, `#!/usr/bin/python3
import os
import signal
import subprocess
import time
signal.signal(signal.SIGINT, signal.SIG_IGN)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
grandchild = subprocess.Popen(["/usr/bin/python3", "-c", ${JSON.stringify(grandchildCode)}])
with open(${JSON.stringify(pidFile)}, "w") as f:
    f.write(f"{os.getpid()} {grandchild.pid}")
print("FAKE_QEMU_DOUBLE_READY", flush=True)
while True:
    time.sleep(60)
`);
  await fsp.chmod(fakeQemu, 0o755);
  let wrapper;
  let wrapperExit;
  let childPid;
  let grandchildPid;
  try {
    let stderr = '';
    wrapper = spawn('/usr/bin/python3', [scriptCopy], {
      cwd: fixture,
      env: { ...process.env, AEGIS_QEMU_BIN: fakeQemu },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    wrapper.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    wrapperExit = new Promise((resolve, reject) => {
      wrapper.once('error', reject);
      wrapper.once('exit', (code, signal) => resolve({ code, signal }));
    });
    await waitFor(() => {
      if (!fs.existsSync(pidFile)) return false;
      const logPath = path.join(fixture, '.run', 'live-qemu.console');
      return fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('FAKE_QEMU_DOUBLE_READY');
    });
    [childPid, grandchildPid] = (await fsp.readFile(pidFile, 'utf8')).trim().split(/\s+/).map(Number);
    assert.ok(childPid > 0 && grandchildPid > 0);
    wrapper.kill('SIGTERM');
    await delay(35);
    wrapper.kill('SIGTERM');
    const exited = await within(wrapperExit, 2000, 'Double-SIGTERM cleanup did not exit');
    assert.deepEqual(exited, { code: 0, signal: null }, stderr);
    await waitFor(() => [childPid, grandchildPid].every((pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        if (err?.code === 'ESRCH') return true;
        throw err;
      }
    }));
    const runEntries = await fsp.readdir(path.join(fixture, '.run'));
    assert.equal(runEntries.filter((name) => name.startsWith('live-boot-')).length, 0);
    console.log('[PASS] qemu-live.py second SIGTERM during cleanup preserves exit=0 and reaps child+grandchild');
  } finally {
    if (wrapper && wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
    for (const pid of [childPid, grandchildPid]) {
      if (!pid) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
    if (wrapperExit) await Promise.race([wrapperExit, delay(500)]);
  }
}

async function testMidBootModeSwitch() {
  const fixture = await fsp.mkdtemp(path.join(RUN_ROOT, 'mid-boot-switch-'));
  const scriptsDir = path.join(fixture, 'scripts');
  await fsp.mkdir(scriptsDir, { recursive: true });
  const readyFile = path.join(fixture, 'guardian.ready');
  const launchFile = path.join(fixture, 'qemu-launches');
  await fsp.writeFile(
    path.join(scriptsDir, 'qemu-live.py'),
    `#!/usr/bin/python3\nimport os\nimport time\nwith open(${JSON.stringify(launchFile)}, "a") as f:\n    f.write(f"{os.getpid()}\\n")\nwhile not os.path.exists(${JSON.stringify(readyFile)}):\n    time.sleep(0.01)\nprint("AEGIS_QEMU_LIVE port=9101", flush=True)\nwhile True:\n    time.sleep(60)\n`,
  );
  const sockets = new Set();
  const guardianServer = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  const guardianPort = await listen(guardianServer);
  await closeNet(guardianServer);
  const connector = new QnxTargetConnector({ rootDir: fixture, qnxPort: guardianPort });
  const children = [];
  try {
    const singleConnector = new QnxTargetConnector({ rootDir: fixture, qnxPort: guardianPort });
    let releaseProbe;
    let releaseFreshProbe;
    let singleProbeCalls = 0;
    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    singleConnector.canReachGuardian = () => {
      singleProbeCalls += 1;
      return new Promise((resolve) => {
        if (singleProbeCalls === 1) releaseProbe = resolve;
        else releaseFreshProbe = resolve;
      });
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const singleProbeBoot = singleConnector.ensureQemuBooted();
      assert.equal(singleProbeCalls, 1);
      const offStatus = await singleConnector.connectTarget({ mode: 'offline' });
      assert.equal(offStatus.qemuBooting, false);
      assert.equal(offStatus.mode, 'offline');
      await assert.rejects(within(singleProbeBoot, 200, 'single-caller probe cancel must reject immediately'), /QEMU boot cancelled/);
      assert.equal(unhandled, 0);

      const freshBoot = singleConnector.ensureQemuBooted();
      assert.equal(singleProbeCalls, 2);
      releaseFreshProbe(true);
      await within(freshBoot, 200, 'Fresh boot after single-caller probe cancellation did not succeed');
      assert.equal(singleConnector.status().qemuBooting, false);
      const freshOffline = await singleConnector.connectTarget({ mode: 'offline' });
      assert.equal(freshOffline.qemuBooting, false);
      releaseProbe(false);
      await delay(20);
      assert.equal(unhandled, 0);
      assert.equal(singleConnector.child, null);
      assert.equal(fs.existsSync(launchFile), false);
    } finally {
      releaseProbe?.(false);
      releaseFreshProbe?.(false);
      singleConnector.shutdown();
      process.off('unhandledRejection', onUnhandled);
    }
    console.log('[PASS] Single-caller probe cancellation rejects in <200 ms with zero unhandled rejections and immediate recovery');

    const originalCanReachGuardian = connector.canReachGuardian.bind(connector);
    let releaseFirstProbe;
    let releaseReplacementProbe;
    let probeCalls = 0;
    connector.canReachGuardian = () => {
      probeCalls += 1;
      return new Promise((resolve) => {
        if (probeCalls === 1) releaseFirstProbe = resolve;
        else releaseReplacementProbe = resolve;
      });
    };
    const probeBoot = connector.ensureQemuBooted();
    const concurrentProbeBoot = connector.ensureQemuBooted();
    const probeRejected = assert.rejects(within(probeBoot, 1000, 'Probe-phase boot did not reject promptly'), /QEMU boot cancelled/);
    const concurrentRejected = assert.rejects(within(concurrentProbeBoot, 1000, 'Concurrent probe-phase boot did not reject promptly'), /QEMU boot cancelled/);
    assert.equal(probeCalls, 1, 'Concurrent boot attempts must share the in-flight Guardian probe');
    assert.equal(connector.child, null);
    assert.equal(connector.status().qemuBooting, true);
    const probeOfflineStatus = await connector.connectTarget({ mode: 'offline' });
    assert.equal(probeOfflineStatus.qemuBooting, false, 'Offline status must clear synchronously during the Guardian probe');
    const firstBoot = connector.ensureQemuBooted();
    assert.equal(probeCalls, 2);
    releaseFirstProbe(false);
    await Promise.all([probeRejected, concurrentRejected]);
    await delay(20);
    assert.equal(connector.status().qemuBooting, true, 'Stale probe completion must not clear the replacement boot');
    assert.equal(connector.child, null, 'A cancelled probe must not spawn QEMU after it resolves');
    assert.equal(fs.existsSync(launchFile), false);

    connector.canReachGuardian = originalCanReachGuardian;
    releaseReplacementProbe(false);
    await waitFor(() => connector.child !== null);
    children.push(connector.child);
    await waitFor(() => fs.existsSync(launchFile) && fs.readFileSync(launchFile, 'utf8').trim().split('\n').length === 1);
    const firstRejected = assert.rejects(within(firstBoot, 1000, 'Cancelled boot did not reject promptly'), /QEMU boot cancelled/);
    const offlineStatus = await connector.connectTarget({ mode: 'offline' });
    assert.equal(offlineStatus.qemuBooting, false, 'Offline return value must clear qemuBooting before the boot finally handler');
    await firstRejected;
    assert.equal(connector.status().mode, 'offline');

    const secondBoot = connector.ensureQemuBooted();
    await waitFor(() => connector.child !== null && connector.child !== children[0]);
    children.push(connector.child);
    await listen(guardianServer, guardianPort);
    await fsp.writeFile(readyFile, 'ready');
    await within(secondBoot, 5000, 'Follow-up QEMU boot did not succeed');
    assert.equal(connector.child, children[1]);
    assert.equal(connector.status().qemuBooting, false);
    assert.equal(connector.status().mode, 'qemu');
    const launches = (await fsp.readFile(launchFile, 'utf8')).trim().split('\n');
    assert.equal(launches.length, 2, 'Cancelled and concurrent probes must not spawn duplicate QEMU children');
    console.log('[PASS] Probe/mid-boot offline cancellation is synchronous; concurrent and immediate follow-up boots deduplicate QEMU');
  } finally {
    connector.shutdown();
    for (const child of children) {
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) continue;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
    for (const socket of sockets) socket.destroy();
    await closeNet(guardianServer);
    await fsp.rm(fixture, { recursive: true, force: true });
  }
}

async function testLiveBridgeBootCancellation() {
  const bridgeReservation = net.createServer();
  const bridgePort = await listen(bridgeReservation);
  await closeNet(bridgeReservation);
  const qnxReservation = net.createServer();
  const qnxPort = await listen(qnxReservation);
  await closeNet(qnxReservation);

  const bridgeProcess = spawn(process.execPath, [
    path.join(ROOT, 'server', 'bridge.mjs'),
    '--port', String(bridgePort),
    '--qnx-port', String(qnxPort),
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  bridgeProcess.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  bridgeProcess.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const exited = new Promise((resolve, reject) => {
    bridgeProcess.once('error', reject);
    bridgeProcess.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const base = `http://127.0.0.1:${bridgePort}`;
  const post = (pathname, body) => response(`${base}${pathname}`, {
    method: 'POST',
    headers: body === undefined ? { origin: base } : { 'content-type': 'application/json', origin: base },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    await within(waitFor(() => stdout.includes('[aegis-bridge] Listening on')), 4000, `Live bridge did not listen: ${stderr}`);

    const bootRequest = post('/api/qemu/boot');
    await delay(5);
    const disconnected = await post('/api/target/disconnect');
    assert.equal(disconnected.res.status, 200, disconnected.text);
    assert.equal(disconnected.body.qemuBooting, false);
    assert.equal(disconnected.body.mode, 'offline');
    const bootResult = await within(bootRequest, 2000, 'Cancelled /api/qemu/boot request did not settle');
    assert.equal(bootResult.res.status, 500, bootResult.text);
    assert.equal(bridgeProcess.exitCode, null, `Bridge crashed after /api/qemu/boot cancellation: ${stderr}`);
    assert.equal(bridgeProcess.signalCode, null);
    const firstHealth = await response(`${base}/api/health`);
    assert.equal(firstHealth.res.status, 200, firstHealth.text);

    const qemuConnect = post('/api/target/connect', { mode: 'qemu' });
    await delay(5);
    const offline = await post('/api/target/connect', { mode: 'offline' });
    assert.equal(offline.res.status, 200, offline.text);
    assert.equal(offline.body.qemuBooting, false);
    assert.equal(offline.body.mode, 'offline');
    const connectResult = await within(qemuConnect, 2000, 'Cancelled qemu connect request did not settle');
    assert.equal(connectResult.res.status, 500, connectResult.text);
    assert.equal(bridgeProcess.exitCode, null, `Bridge crashed after qemu connect cancellation: ${stderr}`);
    assert.equal(bridgeProcess.signalCode, null);
    const secondHealth = await response(`${base}/api/health`);
    assert.equal(secondHealth.res.status, 200, secondHealth.text);
    assert.doesNotMatch(stderr, /UnhandledPromiseRejection/);
    console.log('[PASS] Zero-mock live bridge survives boot/disconnect and qemu/offline cancellation with healthy HTTP 200 responses');
  } finally {
    if (bridgeProcess.exitCode === null && bridgeProcess.signalCode === null) {
      bridgeProcess.kill('SIGTERM');
      const result = await within(exited, 4000, `Live bridge did not terminate cleanly: ${stderr}`);
      assert.equal(result.code, 0, stderr);
      assert.equal(result.signal, null, stderr);
    }
  }
}

async function testQemuLifecycle() {
  const fixture = await fsp.mkdtemp(path.join(RUN_ROOT, 'qemu-lifecycle-'));
  let wrapper;
  let wrapperExit;
  let fakePid = null;
  let replacementConnector;
  let bootGuardian;
  const bootSockets = new Set();
  const replacementChildren = [];
  try {
    const imageOut = path.join(fixture, '.run', 'image', 'output');
    const scriptsDir = path.join(fixture, 'scripts');
    await fsp.mkdir(imageOut, { recursive: true });
    await fsp.mkdir(scriptsDir, { recursive: true });
    for (const name of ['ifs.bin', 'disk-qemu', 'disk-qemu.vmdk']) await fsp.writeFile(path.join(imageOut, name), name);
    const scriptCopy = path.join(scriptsDir, 'qemu-live.py');
    await fsp.copyFile(path.join(ROOT, 'scripts', 'qemu-live.py'), scriptCopy);
    const pidFile = path.join(fixture, 'fake-qemu.pid');
    const fakeQemu = path.join(fixture, 'fake-qemu.py');
    await fsp.writeFile(fakeQemu, `#!/usr/bin/python3\nimport os\nimport time\nwith open(${JSON.stringify(pidFile)}, "w") as f:\n    f.write(str(os.getpid()))\nprint("FAKE_QEMU_READY", flush=True)\nwhile True:\n    time.sleep(60)\n`);
    await fsp.chmod(fakeQemu, 0o755);
    let wrapperStderr = '';
    wrapper = spawn('/usr/bin/python3', [scriptCopy], {
      cwd: fixture,
      env: { ...process.env, AEGIS_QEMU_BIN: fakeQemu, FAKE_QEMU_PID_FILE: pidFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    wrapper.stderr.on('data', (chunk) => { wrapperStderr += chunk.toString('utf8'); });
    wrapperExit = new Promise((resolve, reject) => {
      wrapper.once('error', reject);
      wrapper.once('exit', (code, signal) => resolve({ code, signal }));
    });
    await waitFor(() => {
      if (!fs.existsSync(pidFile)) return false;
      const logPath = path.join(fixture, '.run', 'live-qemu.console');
      return fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('FAKE_QEMU_READY');
    });
    fakePid = Number(await fsp.readFile(pidFile, 'utf8'));
    const startedAt = Date.now();
    wrapper.kill('SIGTERM');
    const exited = await wrapperExit;
    const elapsed = Date.now() - startedAt;
    assert.deepEqual(exited, { code: 0, signal: null }, wrapperStderr);
    assert.ok(elapsed < 200, `SIGTERM cleanup took ${elapsed} ms`);
    assert.throws(() => process.kill(fakePid, 0), (err) => err?.code === 'ESRCH');
    const runEntries = await fsp.readdir(path.join(fixture, '.run'));
    assert.equal(runEntries.filter((name) => name.startsWith('live-boot-')).length, 0);
    fakePid = null;
    console.log(`[PASS] qemu-live.py SIGTERM interrupted wait_for, reaped fake child, removed boot dir in ${elapsed} ms`);
    await testQemuDoubleSignal(fixture, scriptCopy);

    const bootRoot = path.join(fixture, 'replacement');
    await fsp.mkdir(path.join(bootRoot, 'scripts'), { recursive: true });
    const readyFile = path.join(fixture, 'guardian.ready');
    await fsp.writeFile(
      path.join(bootRoot, 'scripts', 'qemu-live.py'),
      `#!/usr/bin/python3\nimport os\nimport signal\nimport time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nwhile not os.path.exists(${JSON.stringify(readyFile)}):\n    time.sleep(0.01)\nprint("AEGIS_QEMU_LIVE port=9101", flush=True)\nwhile True:\n    time.sleep(60)\n`,
    );
    bootGuardian = net.createServer((socket) => {
      bootSockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => bootSockets.delete(socket));
    });
    const guardianPort = await listen(bootGuardian);
    await closeNet(bootGuardian);
    replacementConnector = new QnxTargetConnector({ rootDir: bootRoot, qnxPort: guardianPort });
    const firstBoot = replacementConnector.ensureQemuBooted();
    await waitFor(() => replacementConnector.child !== null);
    await listen(bootGuardian, guardianPort);
    await fsp.writeFile(readyFile, 'ready');
    await firstBoot;
    const firstChild = replacementConnector.child;
    replacementChildren.push(firstChild);
    assert.ok(firstChild?.pid);
    for (const socket of bootSockets) socket.destroy();
    await closeNet(bootGuardian);
    bootGuardian = null;
    await waitFor(() => !replacementConnector.guardian.isConnected);
    await fsp.rm(readyFile);
    const secondBoot = replacementConnector.ensureQemuBooted();
    await waitFor(() => replacementConnector.child && replacementConnector.child !== firstChild);
    const secondChild = replacementConnector.child;
    replacementChildren.push(secondChild);
    bootGuardian = net.createServer((socket) => {
      bootSockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => bootSockets.delete(socket));
    });
    await listen(bootGuardian, guardianPort);
    await fsp.writeFile(readyFile, 'ready');
    await secondBoot;
    assert.equal(replacementConnector.child, secondChild);
    assert.ok(secondChild.exitCode === null && secondChild.signalCode === null);
    assert.notEqual(firstChild, secondChild);
    assert.ok(firstChild.exitCode === null && firstChild.signalCode === null, 'First child must still be alive until its stale exit is triggered');
    firstChild.kill('SIGKILL');
    await waitFor(() => firstChild.exitCode !== null || firstChild.signalCode !== null);
    assert.equal(firstChild.signalCode, 'SIGKILL');
    assert.equal(replacementConnector.child, secondChild, 'Stale child exit must not clear its running replacement');
    assert.ok(secondChild.exitCode === null && secondChild.signalCode === null);
    console.log('[PASS] ensureQemuBooted replacement succeeds and stale first-child exit preserves secondChild');
  } finally {
    if (replacementConnector) replacementConnector.shutdown();
    for (const child of replacementChildren) {
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) continue;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
    for (const socket of bootSockets) socket.destroy();
    if (bootGuardian) await closeNet(bootGuardian);
    if (wrapper && wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
    if (fakePid) {
      try {
        process.kill(-fakePid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
    }
    if (wrapperExit) await Promise.race([wrapperExit, delay(1000)]);
    await fsp.rm(fixture, { recursive: true, force: true });
  }
}

async function main() {
  await fsp.mkdir(RUN_ROOT, { recursive: true });
  const fixture = await fsp.mkdtemp(path.join(RUN_ROOT, 'backend-fixture-'));
  const mock = new MockGuardianServer();
  let bridge;
  try {
    const capturesDir = path.join(fixture, 'captures');
    const distDir = path.join(fixture, 'dist');
    await fsp.mkdir(capturesDir, { recursive: true });
    await fsp.mkdir(distDir, { recursive: true });
    const frame = {
      tick: 1, t_sec: 0.05, hazard: false, events: [], qnx: { procs: {} },
      mono: { alive: true }, mono_world: { collided: false }, qnx_world: { collided: false },
    };
    const capture = Buffer.from(`${JSON.stringify(frame)}\n`, 'utf8');
    await fsp.writeFile(path.join(capturesDir, 'baseline_cruise.jsonl'), capture);
    const sha = createHash('sha256').update(capture).digest('hex');
    await fsp.writeFile(path.join(capturesDir, 'SHA256SUMS'), `${sha}  baseline_cruise.jsonl\n`);
    await fsp.writeFile(path.join(distDir, 'index.html'), '<html>fixture</html>');
    await fsp.writeFile(path.join(distDir, 'app.js'), 'console.log("fixture");\n');
    await fsp.writeFile(path.join(fixture, 'outside.txt'), 'dummy-outside-content');
    await fsp.symlink(path.join(fixture, 'outside.txt'), path.join(distDir, 'escape.js'));

    await mock.start();
    const connector = makeConnector(mock.port);
    bridge = createBridgeServer({ port: 0, serveDist: true, connector, capturesDir, distDir, bodyTimeoutMs: 100 });
    await bridge.listen();
    await testHttp(bridge, connector, { capturesDir, distDir });
    await testQconn(bridge);
    await testWebSocketOrigins(bridge);
    await testWebSockets(bridge, mock);
    await testCrossWebSocketConcurrency();
    await testHttpWebSocketRpcSerialization();
    await testFragmentedGuardianAndMidConnectClose();
    await testGuardianRecovery(mock);
    await testFragmentedQconn();
    await testQconnRawFlood();
    await testAtomicConnectAndIpv6();
    await testPullLiveKevBounds();
    await testQemuLifecycle();
    await testMidBootModeSwitch();
    await testLiveBridgeBootCancellation();
    console.log('ALL BACKEND HTTP/WS/CONNECTOR SECURITY TESTS PASSED!');
  } finally {
    if (bridge) await bridge.close();
    await mock.close();
    await fsp.rm(fixture, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Backend test FAILED:', err);
  process.exitCode = 1;
});
