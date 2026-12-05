#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CAPTURES_DIR = path.join(ROOT, 'captures');
const DIST_DIR = path.join(ROOT, 'dist');
const SPIKE_LOG_PATH = path.join(ROOT, 'SPIKE_LOG.md');
const QEMU_LIVE_SCRIPT = path.join(ROOT, 'scripts', 'qemu-live.py');

const SCENARIO_META = {
  kill_lidar: {
    id: 'kill_lidar',
    title: 'Sensor Kill (SIGKILL)',
    faultLabel: 'SIGKILL -> aegis-lidar (uid=101) & aegis-mono (uid=104)',
    description: 'Kills LiDAR resource manager mid-hazard. Monolithic loses all control; QNX Brake kernel watchdog locks 100% AEB while Guardian respawns LiDAR with a new PID.',
  },
  segv_planner: {
    id: 'segv_planner',
    title: 'Planner Fault (SIGSEGV)',
    faultLabel: 'SIGSEGV -> aegis-planner (uid=102) & aegis-mono (uid=104)',
    description: 'Triggers a null-pointer dereference in planning. Monolithic aborts on Signal 11; QNX isolates fault to Planner while Brake holds AEB and Guardian respawns.',
  },
  cpu_flood: {
    id: 'cpu_flood',
    title: 'CPU Saturation (Priority & Lock Interference)',
    faultLabel: 'Equal Prio-10 CPU flood in aegis-infotainment & mono worker',
    description: 'Spawns a Prio-10 CPU flood inside infotainment AND inside Monolithic peer thread. Monolithic lock/CPU stalls; QNX real-time priority preemption keeps safety loop responsive.',
  },
  rogue_brake: {
    id: 'rogue_brake',
    title: 'Rogue Brake Release (Kernel Ability EPERM)',
    faultLabel: 'UID-200 unauthorized DCMD_AEGIS_SET_CMD',
    description: 'Untrusted UID-200 module sends DCMD_AEGIS_SET_CMD to drop braking. Monolithic lacks address/privilege isolation; QNX Brake rejects with EPERM via iofunc_client_info_able(aegis/brake_write).',
  },
  chaos_storm: {
    id: 'chaos_storm',
    title: 'Chaos Storm (All 4 Simultaneous Faults)',
    faultLabel: 'CPU flood + UID-200 SET_CMD + SIGKILL LiDAR + SIGSEGV Planner',
    description: 'Combines CPU flood, unauthorized DCMD_AEGIS_SET_CMD, SIGKILL on LiDAR, and SIGSEGV on Planner during a single emergency cut-in. QNX contains every fault, blocks EPERM, holds AEB, respawns both servers, and stops safely.',
  },
};

const VALID_SCENARIOS = new Set(Object.keys(SCENARIO_META));

function parseArgs(argv) {
  const opts = {
    port: 4173,
    qnxPort: 9101,
    serveDist: false,
    bootQemu: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--qnx-port' && i + 1 < argv.length) {
      opts.qnxPort = Number(argv[++i]);
    } else if (arg === '--serve-dist') {
      opts.serveDist = true;
    } else if (arg === '--boot-qemu') {
      opts.bootQemu = true;
    }
  }
  return opts;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readShaMap() {
  const raw = await fsp.readFile(path.join(CAPTURES_DIR, 'SHA256SUMS'), 'utf8');
  const map = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-f0-9]{64})\s+(.+)$/i);
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

function summarizeFrames(frames) {
  if (!frames.length) return null;
  const first = frames[0];
  const last = frames[frames.length - 1];
  const sawWatchdog = frames.some((f) => f.qnx?.watchdog_tripped);
  const maxRogueBlocks = frames.reduce((acc, f) => Math.max(acc, f.qnx?.rogue_blocks ?? 0), 0);
  const maxRespawns = frames.reduce((acc, f) => Math.max(acc, f.qnx?.respawn_count ?? 0), 0);
  const monoCrashFrame = frames.find((f) => f.mono && !f.mono.alive);
  return {
    ticks: frames.length,
    monoCollided: Boolean(last.mono_world?.collided),
    monoFinalDistM: last.mono_world?.obstacle_dist_m ?? 0,
    monoCrashSig: monoCrashFrame?.mono?.last_signal ?? 0,
    qnxCollided: Boolean(last.qnx_world?.collided),
    qnxFinalDistM: last.qnx_world?.obstacle_dist_m ?? 0,
    sawWatchdog,
    maxRogueBlocks,
    maxRespawns,
    initialLidarPid: first.qnx?.procs?.lidar?.pid ?? null,
    finalLidarPid: last.qnx?.procs?.lidar?.pid ?? null,
    initialPlannerPid: first.qnx?.procs?.planner?.pid ?? null,
    finalPlannerPid: last.qnx?.procs?.planner?.pid ?? null,
    brakePrio: last.qnx?.procs?.brake?.prio ?? null,
    infotainmentPrio: last.qnx?.procs?.infotainment?.prio ?? null,
  };
}

async function loadCapture(scenario) {
  if (!VALID_SCENARIOS.has(scenario)) {
    throw new Error(`Invalid scenario: ${scenario}`);
  }
  const filename = `${scenario}.jsonl`;
  const filePath = path.join(CAPTURES_DIR, filename);
  const [buf, shaMap] = await Promise.all([fsp.readFile(filePath), readShaMap()]);
  const actualSha = createHash('sha256').update(buf).digest('hex').toLowerCase();
  const expectedSha = shaMap.get(filename) ?? null;
  const frames = buf
    .toString('utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    scenario,
    filename,
    sha256: actualSha,
    expectedSha256: expectedSha,
    verified: Boolean(expectedSha && actualSha === expectedSha),
    frames,
    summary: summarizeFrames(frames),
  };
}

async function loadEvidence() {
  const [rawMarkdown, shaMap] = await Promise.all([
    fsp.readFile(SPIKE_LOG_PATH, 'utf8'),
    readShaMap(),
  ]);
  const extractFence = (heading) => {
    const idx = rawMarkdown.indexOf(heading);
    if (idx === -1) return '';
    const sub = rawMarkdown.slice(idx);
    const match = sub.match(/```text\r?\n([\s\S]*?)```/);
    return match ? match[1].trim() : '';
  };
  const checksums = await Promise.all(
    Array.from(shaMap.entries()).map(async ([file, expectedSha]) => {
      try {
        const buf = await fsp.readFile(path.join(CAPTURES_DIR, file));
        const actualSha = createHash('sha256').update(buf).digest('hex').toLowerCase();
        return {
          file,
          sha256: expectedSha,
          verified: actualSha === expectedSha,
        };
      } catch {
        return { file, sha256: expectedSha, verified: false };
      }
    }),
  );
  return {
    uname: extractFence('## Guest Environment & Serial Devices'),
    pidin: extractFence('## Real Guest `pidin` Snapshot'),
    abilities: extractFence('## Real Guest Process Abilities'),
    slog2info: extractFence('## Real Guest `slog2info` Tail'),
    checksums,
    rawMarkdown,
  };
}

const QNX_API_INVENTORY = [
  { api: 'procmgr_ability_create / procmgr_ability', role: 'Registers custom kernel abilities (aegis/brake_write, lidar_read/write, actuator_status) & locks per-UID prio caps (1-18/16/14/10)', file: 'qnx/aegis_guardian.c' },
  { api: 'iofunc_client_info_able + iofunc_client_info_ext_free', role: 'Kernel-verified client ability inspection enforcing EPERM on DCMD_AEGIS_SET_CMD, WAIT_STATUS, & /dev/aegis/lidar', file: 'qnx/aegis_brake.c & aegis_lidar.c' },
  { api: 'ChannelCreate(_NTO_CHF_FIXED_PRIORITY) + dispatch_create_channel', role: 'Pins safety servers at fixed priorities (18 > 16 > 14 > 10) immune to client-driven priority inversion', file: 'qnx/aegis_brake.c & aegis_lidar.c' },
  { api: '_RESMGR_NOREPLY + MsgReply + unblock/close_ocb', role: 'Event-driven blocking IPC without polling loops across LiDAR & Brake resource managers', file: 'qnx/aegis_lidar.c & aegis_brake.c' },
  { api: 'pulse_attach + message_connect + timer_create(CLOCK_MONOTONIC)', role: 'Deterministic 35ms CLOCK_MONOTONIC kernel pulse Watchdog driving 100% AEB hold on upstream stall', file: 'qnx/aegis_brake.c' },
  { api: 'MsgRegisterEvent(&ev, SYSMGR_COID) + procmgr_event_notify_add', role: 'Updateable PROCMGR_EVENT_PROCESS_DEATH pulse trigger with dead PID payload for Guardian respawn', file: 'qnx/aegis_guardian.c' },
  { api: 'DCMD_PROC_TIDSTATUS (/proc/<pid>/as)', role: 'Live Neutrino thread priority & scheduling state introspection (READY/RECEIVE/REPLY/SLEEP/MUTEX)', file: 'qnx/aegis_guardian.c' },
  { api: 'slog2_register + slog2f + secpol_resmgr_attach', role: 'Kernel-backed structured safety/EPERM audit logs and security-policy resmgr attachment on /dev/aegis/actuator', file: 'qnx/aegis_brake.c & aegis_guardian.c' },
];

async function buildAuditBundle() {
  const [evidence, captures] = await Promise.all([
    loadEvidence(),
    Promise.all(
      Array.from(VALID_SCENARIOS).map(async (id) => {
        const cap = await loadCapture(id);
        return {
          id,
          title: SCENARIO_META[id].title,
          faultLabel: SCENARIO_META[id].faultLabel,
          sha256: cap.sha256,
          expectedSha256: cap.expectedSha256,
          verified: cap.verified,
          summary: cap.summary,
        };
      }),
    ),
  ]);
  return {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
    framework: 'ISO 26262 Freedom From Interference (Spatial, Temporal, Privilege, Fault)',
    section46iComplianceNotice: 'Architectural isolation comparison only (Monolithic single-process vs. QNX 8.0 Microkernel-isolated architectures, both executing C11 on QNX 8.0). Zero Linux/other-OS comparisons or raw OS performance benchmarks.',
    captures,
    qnxApiInventory: QNX_API_INVENTORY,
    evidence: {
      uname: evidence.uname,
      pidin: evidence.pidin,
      abilities: evidence.abilities,
      slog2info: evidence.slog2info,
    },
  };
}

class QnxGuardianClient {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = '';
    this.waiter = null;
    this.mutex = Promise.resolve();
  }

  get isConnected() {
    return Boolean(this.socket && !this.socket.destroyed && this.socket.writable);
  }

  async connect(timeoutMs = 5000) {
    if (this.isConnected) return;
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      sock.setNoDelay(true);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out connecting to QNX guardian at ${this.host}:${this.port}`));
      }, timeoutMs);

      sock.once('connect', () => {
        clearTimeout(timer);
        this.socket = sock;
        this.buffer = '';
        sock.on('data', (chunk) => {
          this.buffer += chunk.toString('utf8');
          this.flushLines();
        });
        sock.on('error', (err) => {
          if (this.waiter) {
            const w = this.waiter;
            this.waiter = null;
            w.reject(err);
          }
          this.socket = null;
        });
        sock.on('close', () => {
          if (this.waiter) {
            const w = this.waiter;
            this.waiter = null;
            w.reject(new Error('QNX guardian socket closed'));
          }
          this.socket = null;
        });
        resolve();
      });

      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  flushLines() {
    while (this.waiter && this.buffer.includes('\n')) {
      const nl = this.buffer.indexOf('\n');
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (this.waiter.predicate && !this.waiter.predicate(parsed)) {
        continue;
      }
      const w = this.waiter;
      this.waiter = null;
      w.resolve(parsed);
    }
  }

  close() {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  request(payload, predicate = null, timeoutMs = 8000) {
    const run = async () => {
      await this.connect();
      return await new Promise((resolve, reject) => {
        if (!this.socket || !this.socket.writable) {
          reject(new Error('QNX guardian socket unavailable'));
          return;
        }
        const timer = setTimeout(() => {
          if (this.waiter) {
            this.waiter = null;
          }
          reject(new Error(`QNX request timeout (${payload.type})`));
        }, timeoutMs);

        this.waiter = {
          predicate,
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        this.socket.write(`${JSON.stringify(payload)}\n`);
        this.flushLines();
      });
    };
    const next = this.mutex.then(run, run);
    this.mutex = next.catch(() => {});
    return next;
  }
}

class QemuManager {
  constructor(qnxPort) {
    this.qnxPort = qnxPort;
    this.child = null;
    this.ready = false;
    this.bootPromise = null;
    this.lastError = null;
    this.guardian = new QnxGuardianClient('127.0.0.1', qnxPort);
  }

  async canReachPort() {
    if (this.guardian.isConnected) return true;
    try {
      await this.guardian.connect(800);
      this.ready = true;
      return true;
    } catch {
      return false;
    }
  }

  status() {
    return {
      ok: true,
      qemuConnected: this.ready || this.guardian.isConnected,
      qemuBooting: Boolean(this.bootPromise),
      transport: 'serial',
      port: this.qnxPort,
      qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
      error: this.lastError,
    };
  }

  async ensureBooted() {
    if (await this.canReachPort()) {
      return this.status();
    }
    if (this.bootPromise) {
      await this.bootPromise;
      return this.status();
    }

    this.lastError = null;
    this.bootPromise = new Promise((resolve, reject) => {
      const pyBin = resolvePythonBin();
      const child = spawn(pyBin, [QEMU_LIVE_SCRIPT, '--port', String(this.qnxPort)], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = child;
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.lastError = 'Timed out booting QNX 8.0 QEMU guest';
          reject(new Error(this.lastError));
        }
      }, 180000);

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stdoutBuf += text;
        if (stdoutBuf.includes('AEGIS_QEMU_LIVE') && !settled) {
          settled = true;
          clearTimeout(timer);
          this.ready = true;
          resolve();
        }
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('exit', (code, sig) => {
        clearTimeout(timer);
        this.ready = false;
        this.child = null;
        this.guardian.close();
        if (!settled) {
          settled = true;
          this.lastError = stderrBuf.trim() || `qemu-live.py exited (code=${code}, sig=${sig})`;
          reject(new Error(this.lastError));
        }
      });
    }).finally(() => {
      this.bootPromise = null;
    });

    await this.bootPromise;
    await this.guardian.connect(5000);
    return this.status();
  }

  shutdown() {
    this.guardian.close();
    if (this.child && !this.child.killed) {
      this.child.kill('SIGTERM');
    }
    this.ready = false;
  }
}

function resolvePythonBin() {
  if (process.env.PYTHON) return process.env.PYTHON;
  for (const candidate of ['/usr/bin/python3', '/usr/local/bin/python3']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'python3';
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveStatic(reqPath, res) {
  const safePath = decodeURIComponent(reqPath.split('?')[0]);
  let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);
  if (!filePath.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const st = await fsp.stat(filePath);
    if (st.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
    }
    const content = await fsp.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'text/plain; charset=utf-8' });
    res.end(content);
  } catch {
    try {
      const indexHtml = await fsp.readFile(path.join(DIST_DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
    } catch {
      res.writeHead(404);
      res.end('Not built yet. Run npm run build.');
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const qemu = new QemuManager(opts.qnxPort);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${opts.port}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        await qemu.canReachPort();
        sendJson(res, 200, qemu.status());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/qemu/boot') {
        const status = await qemu.ensureBooted();
        sendJson(res, 200, status);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/captures') {
        const list = await Promise.all(
          Array.from(VALID_SCENARIOS).map(async (id) => {
            const cap = await loadCapture(id);
            return {
              ...SCENARIO_META[id],
              sha256: cap.sha256,
              expectedSha256: cap.expectedSha256,
              verified: cap.verified,
              summary: cap.summary,
            };
          }),
        );
        sendJson(res, 200, { captures: list });
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/api/captures/')) {
        const scenario = pathname.slice('/api/captures/'.length);
        if (!VALID_SCENARIOS.has(scenario)) {
          sendJson(res, 404, { error: 'Unknown scenario' });
          return;
        }
        const cap = await loadCapture(scenario);
        sendJson(res, 200, cap);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/evidence') {
        const evidence = await loadEvidence();
        sendJson(res, 200, evidence);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/audit-bundle') {
        const bundle = await buildAuditBundle();
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="aegis-qnx-iso26262-audit-bundle.json"',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(bundle, null, 2));
        return;
      }

      if (opts.serveDist && fs.existsSync(DIST_DIR)) {
        await serveStatic(pathname, res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    let activeRun = null;

    const sendWs = (obj) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(obj));
      }
    };

    const stopActiveRun = () => {
      if (activeRun) {
        activeRun.cancelled = true;
        activeRun = null;
      }
    };

    const runLiveScenario = async (scenario, autoFault) => {
      stopActiveRun();
      if (!VALID_SCENARIOS.has(scenario)) {
        sendWs({ type: 'error', message: `Unsupported scenario: ${scenario}` });
        return;
      }

      const runToken = { cancelled: false, manualFaultQueue: [] };
      activeRun = runToken;

      try {
        if (!(await qemu.canReachPort())) {
          sendWs({ type: 'status', phase: 'booting', message: 'Booting disposable QNX 8.0 QEMU guest...' });
          await qemu.ensureBooted();
        }
        if (runToken.cancelled) return;

        sendWs({ type: 'status', phase: 'running', scenario, source: 'live_qnx' });
        await qemu.guardian.request({ type: 'reset' }, (m) => m.ack === 'reset', 8000);
        if (runToken.cancelled) return;

        const dt = 0.05;
        let monoSpeed = 26.0;
        let monoDist = 85.0;
        let monoX = 0.0;
        let qnxSpeed = 26.0;
        let qnxDist = 85.0;
        let qnxX = 0.0;
        let monoCollided = false;
        let qnxCollided = false;
        let faultInjected = false;
        const faultTick = 18;
        const chaosTick = 22;

        for (let tick = 1; tick <= 105; tick += 1) {
          if (runToken.cancelled) break;
          const t0 = Date.now();
          const hazard = tick >= faultTick;
          if (tick === faultTick) {
            monoDist = 38.0;
            qnxDist = 38.0;
          }
          const obsRel = hazard ? 4.0 : 26.0;

          if (autoFault && tick === chaosTick && !faultInjected) {
            await qemu.guardian.request({ type: 'chaos', fault: scenario }, (m) => m.ack === 'chaos', 8000);
            faultInjected = true;
            if (runToken.cancelled) break;
          } else if (autoFault && scenario === 'chaos_storm' && tick === 26) {
            await qemu.guardian.request({ type: 'chaos', fault: 'segv_planner' }, (m) => m.ack === 'chaos', 8000);
            if (runToken.cancelled) break;
          }

          while (runToken.manualFaultQueue.length > 0) {
            const faultName = runToken.manualFaultQueue.shift();
            await qemu.guardian.request({ type: 'chaos', fault: faultName }, (m) => m.ack === 'chaos', 8000);
            faultInjected = true;
            if (runToken.cancelled) break;
          }
          if (runToken.cancelled) break;

          const resp = await qemu.guardian.request(
            {
              type: 'step',
              tick,
              ego_speed: round3(qnxSpeed),
              obstacle_dist: round3(Math.max(0.0, qnxDist)),
              mono_speed: round3(monoSpeed),
              mono_dist: round3(Math.max(0.0, monoDist)),
              obstacle_rel: round3(obsRel),
              lane_offset: tick % 20 < 10 ? 0.08 : -0.06,
              hazard,
            },
            (m) => typeof m.tick === 'number' && m.tick === tick,
            8000,
          );
          if (runToken.cancelled) break;

          const monoState = resp.mono;
          const qnxState = resp.qnx;

          if (!monoCollided) {
            const monoDecel = monoState.alive ? (monoState.brake_pct / 100.0) * 9.2 : 0.0;
            monoSpeed = Math.max(0.0, monoSpeed - monoDecel * dt);
            monoX += monoSpeed * dt;
            if (hazard) {
              monoDist -= (monoSpeed - obsRel) * dt;
              if (monoDist <= 0.0) {
                monoDist = 0.0;
                monoCollided = true;
              }
            }
          }

          if (!qnxCollided) {
            const qnxDecel = (qnxState.brake_pct / 100.0) * 9.2;
            qnxSpeed = Math.max(0.0, qnxSpeed - qnxDecel * dt);
            qnxX += qnxSpeed * dt;
            if (hazard) {
              qnxDist -= (qnxSpeed - obsRel) * dt;
              if (qnxDist <= 0.0) {
                qnxDist = 0.0;
                qnxCollided = true;
              }
            }
          }

          const frame = {
            scenario,
            tick,
            t_sec: round2(tick * dt),
            hazard,
            fault_injected: faultInjected,
            mono_world: {
              speed_mps: round3(monoSpeed),
              obstacle_dist_m: round3(monoDist),
              pos_m: round3(monoX),
              collided: monoCollided,
            },
            qnx_world: {
              speed_mps: round3(qnxSpeed),
              obstacle_dist_m: round3(qnxDist),
              pos_m: round3(qnxX),
              collided: qnxCollided,
            },
            ...resp,
          };

          sendWs({ type: 'frame', source: 'live_qnx', frame });

          if (qnxSpeed <= 0.05 && (monoCollided || monoSpeed <= 0.05) && tick >= 75) {
            sendWs({ type: 'complete', source: 'live_qnx', scenario, ticks: tick });
            break;
          }
          if (tick === 105) {
            sendWs({ type: 'complete', source: 'live_qnx', scenario, ticks: tick });
          }

          const elapsed = Date.now() - t0;
          if (elapsed < 45) {
            await delay(45 - elapsed);
          }
        }
      } catch (err) {
        if (!runToken.cancelled) {
          sendWs({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (activeRun === runToken) {
          activeRun = null;
        }
      }
    };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (msg.type === 'start') {
        void runLiveScenario(msg.scenario ?? 'kill_lidar', msg.autoFault !== false);
      } else if (msg.type === 'chaos') {
        const fault = msg.fault;
        if (VALID_SCENARIOS.has(fault) && activeRun) {
          activeRun.manualFaultQueue.push(fault);
        }
      } else if (msg.type === 'stop' || msg.type === 'reset') {
        stopActiveRun();
        sendWs({ type: 'status', phase: 'idle' });
      }
    });

    ws.on('close', stopActiveRun);
  });

  if (opts.bootQemu) {
    console.log('[aegis-bridge] Booting disposable QNX 8.0 QEMU guest...');
    await qemu.ensureBooted();
    console.log(`[aegis-bridge] QNX 8.0 guest online via serial 127.0.0.1:${opts.qnxPort}`);
  }

  await new Promise((resolve) => {
    server.listen(opts.port, '127.0.0.1', resolve);
  });
  console.log(`[aegis-bridge] Listening on http://127.0.0.1:${opts.port} (serveDist=${opts.serveDist})`);

  const cleanup = () => {
    qemu.shutdown();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

main().catch((err) => {
  console.error('[aegis-bridge] Fatal:', err);
  process.exit(1);
});
