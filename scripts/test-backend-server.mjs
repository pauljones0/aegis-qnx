#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createBridgeServer } from '../server/bridge.mjs';
import { QconnClient, QnxGuardianClient } from '../server/qnxConnector.mjs';
import { encodePcapng } from '../shared/pcapngCodec.mjs';
import { buildGenericKev } from '../shared/kevSynth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_ROOT = path.join(ROOT, '.run');

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeNet(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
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

  static async open(url) {
    const socket = new WebSocket(url);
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
        reject(new Error('Timed out waiting for WebSocket message'));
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

class MockGuardianServer {
  constructor() {
    this.requests = [];
    this.connections = 0;
    this.noiseOnConnect = false;
    this.sockets = new Set();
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
          socket.write(`${JSON.stringify({
            tick: req.tick,
            mono: { alive: true, motor_torque_nm: 20, brake_pct: 0 },
            qnx: { brake_pct: 0, motor: { torque_nm: 20 }, procs: { motor: { alive: true } } },
          })}\n`);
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

  result = await response(`${base}/api/trace/upload`, {
    method: 'POST', body: new Uint8Array(25 * 1024 * 1024 + 1),
  });
  assert.equal(result.res.status, 413);
  console.log('[PASS] HTTP health/captures/API routing/methods/HEAD/uploads/413/SSRF/security/static containment');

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
  } finally {
    await allowed.close();
  }
  console.log('[PASS] Explicit allow-remote-targets opt-in');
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

  first.send({ type: 'user_drive', active: true, throttle: null });
  await first.next((m) => m.type === 'error' && /Invalid throttle/.test(m.message));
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
  third.send({ type: 'start', scenario: 'baseline_cruise', mode: 'continuous', autoFault: false });
  await third.next((m) => m.type === 'status' && m.phase === 'running');
  third.send({ type: 'start', scenario: 'invalid', mode: 'continuous' });
  await third.next((m) => m.type === 'error' && /Invalid scenario/.test(m.message));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(third.queue.some((m) => m.type === 'frame'), false);
  blockFrames = false;
  await third.next((m) => m.type === 'frame');
  third.send({ type: 'stop' });
  await third.next((m) => m.type === 'status' && m.phase === 'idle');
  await third.close();
  console.log('[PASS] WS single-writer arbitration/schema allowlist/queue bound/heartbeat/backpressure/lifecycle');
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
  console.log('[PASS] qconn banner validation/loopback snapshot/final EOF process token');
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
    bridge = createBridgeServer({ port: 0, serveDist: true, connector, capturesDir, distDir });
    await bridge.listen();
    await testHttp(bridge, connector, { capturesDir, distDir });
    await testQconn(bridge);
    await testWebSockets(bridge, mock);
    await testGuardianRecovery(mock);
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
