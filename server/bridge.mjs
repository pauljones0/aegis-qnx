#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { parseKev } from '../shared/kevParser.mjs';
import { decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';
import {
  createHighwayWorld,
  placeRoadHazard,
  stepHighwayWorld,
  triggerCutInHazard,
} from '../shared/vehiclePhysics.mjs';
import { QconnClient, QnxTargetConnector } from './qnxConnector.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CAPTURES_DIR = path.join(ROOT, 'captures');
const DIST_DIR = path.join(ROOT, 'dist');
const SPIKE_LOG_PATH = path.join(ROOT, 'SPIKE_LOG.md');
const LUA_DISSECTOR_PATH = path.join(ROOT, 'tools', 'wireshark', 'qnx_ipc.lua');

const SCENARIO_META = {
  baseline_cruise: {
    id: 'baseline_cruise',
    title: 'Nominal Highway Cruise (Zero Faults)',
    faultLabel: 'Baseline continuous ACC + EV traction loop (no fault injected)',
    description:
      'Both Monolithic and QNX 8.0 architectures cruise smoothly through multi-lane traffic over 20 Hz IPC.',
  },
  kill_lidar: {
    id: 'kill_lidar',
    title: 'Sensor Kill (SIGKILL)',
    faultLabel: 'SIGKILL -> aegis-lidar (uid=101) & aegis-mono (uid=104)',
    description:
      'Kills LiDAR resource manager mid-hazard. Monolithic loses all control; QNX Brake & Motor watchdogs cut traction torque and lock 100% AEB while Guardian respawns LiDAR.',
  },
  segv_planner: {
    id: 'segv_planner',
    title: 'Planner Fault (SIGSEGV)',
    faultLabel: 'SIGSEGV -> aegis-planner (uid=102) & aegis-mono (uid=104)',
    description:
      'Triggers a null-pointer dereference in planning. Monolithic aborts on Signal 11; QNX isolates fault to Planner while Motor/Brake hold AEB and Guardian respawns.',
  },
  cpu_flood: {
    id: 'cpu_flood',
    title: 'CPU Saturation (Priority & Lock Interference)',
    faultLabel: 'Equal Prio-10 CPU flood in aegis-infotainment & mono worker',
    description:
      'Spawns a Prio-10 CPU flood inside infotainment AND inside Monolithic peer thread. Monolithic lock/CPU stalls; QNX real-time priority preemption keeps safety loop responsive.',
  },
  rogue_brake: {
    id: 'rogue_brake',
    title: 'Rogue Brake Release (Kernel Ability EPERM)',
    faultLabel: 'UID-200 unauthorized DCMD_AEGIS_SET_CMD',
    description:
      'Untrusted UID-200 module sends DCMD_AEGIS_SET_CMD to drop braking. Monolithic lacks address/privilege isolation; QNX Brake rejects with EPERM via iofunc_client_info_able(aegis/brake_write).',
  },
  rogue_motor: {
    id: 'rogue_motor',
    title: 'Rogue Motor Unintended Acceleration (Kernel Ability EPERM)',
    faultLabel: 'UID-200 unauthorized DCMD_AEGIS_SET_TORQUE (+350 N*m)',
    description:
      'Untrusted UID-200 module commands +350 N*m full-throttle motor torque during cut-in. Monolithic accelerates into the lead vehicle; QNX Motor blocks with EPERM via iofunc_client_info_able(aegis/motor_write).',
  },
  chaos_storm: {
    id: 'chaos_storm',
    title: 'Chaos Storm (All Simultaneous Faults)',
    faultLabel: 'CPU flood + UID-200 brake/motor spoofs + SIGKILL LiDAR + SIGSEGV Planner',
    description:
      'Combines CPU flood, unauthorized brake/motor devctl spoofs, SIGKILL on LiDAR, and SIGSEGV on Planner. QNX contains every fault, blocks EPERM, cuts motor torque, holds AEB, respawns servers, and stops safely.',
  },
};

const VALID_SCENARIOS = new Set(Object.keys(SCENARIO_META));
const UPLOAD_LIMIT_BYTES = 25 * 1024 * 1024;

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
  '.kev': 'application/octet-stream',
  '.pcapng': 'application/octet-stream',
  '.lua': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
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
  try {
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
  } catch {
    return new Map();
  }
}

function summarizeFrames(frames) {
  if (!frames.length) return null;
  const first = frames[0];
  const last = frames[frames.length - 1];
  const sawWatchdog = frames.some((f) => f.qnx?.watchdog_tripped || f.qnx?.motor?.watchdog_tripped);
  const maxRogueBlocks = frames.reduce(
    (acc, f) => Math.max(acc, (f.qnx?.rogue_blocks ?? 0) + (f.qnx?.motor?.rogue_blocks ?? 0)),
    0,
  );
  const maxRespawns = frames.reduce((acc, f) => Math.max(acc, f.qnx?.respawn_count ?? 0), 0);
  const monoCrashFrame = frames.find((f) => f.mono && !f.mono.alive && (f.mono.last_signal ?? 0) > 0) ?? frames.find((f) => f.mono && !f.mono.alive);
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
    motorPrio: last.qnx?.procs?.motor?.prio ?? null,
    infotainmentPrio: last.qnx?.procs?.infotainment?.prio ?? null,
  };
}

async function listAvailableScenarios() {
  const existing = [];
  for (const id of VALID_SCENARIOS) {
    if (fs.existsSync(path.join(CAPTURES_DIR, `${id}.jsonl`))) {
      existing.push(id);
    }
  }
  return existing;
}

async function loadCapture(scenario) {
  if (!VALID_SCENARIOS.has(scenario)) {
    throw new Error(`Invalid scenario: ${scenario}`);
  }
  const filename = `${scenario}.jsonl`;
  const filePath = path.join(CAPTURES_DIR, filename);
  const kevPath = path.join(CAPTURES_DIR, `${scenario}.kev`);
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
    hasKev: fs.existsSync(kevPath),
    kevFilename: fs.existsSync(kevPath) ? `${scenario}.kev` : null,
    sha256: actualSha,
    expectedSha256: expectedSha,
    verified: Boolean(expectedSha && actualSha === expectedSha),
    frames,
    summary: summarizeFrames(frames),
  };
}

function buildQuickPacketsFromFrames(frames) {
  const packets = [];
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    const procs = f.qnx?.procs ?? {};
    const tUs = Math.round((f.t_sec ?? f.tick * 0.05) * 1_000_000);
    for (const ev of f.events ?? []) {
      const m = ev.msg ?? '';
      packets.push({
        no: packets.length + 1,
        frameIndex: i,
        tick: f.tick,
        tSec: f.t_sec,
        tUs,
        deltaUs: packets.length === 0 ? 0 : 120,
        arch: m.includes('mono') ? 'mono' : 'qnx',
        proto: m.includes('EPERM') ? 'ABILITY' : m.includes('WATCHDOG') ? 'PULSE' : m.includes('FAULT') ? 'SIGNAL' : 'PROCMGR',
        severity: m.includes('EPERM') || m.includes('FAULT') || m.includes('CRASH') ? 'crit' : m.includes('WATCHDOG') ? 'warn' : 'nominal',
        src: 'aegis-guardian',
        srcPid: 0,
        srcUid: 0,
        srcPrio: 20,
        dst: 'qnx-pipeline',
        op: m.slice(0, 48),
        errCode: m.includes('EPERM') ? 'EPERM' : 'EOK',
        sigNum: m.includes('signal=9') ? 9 : m.includes('signal=11') ? 11 : 0,
        abilityName: f.qnx?.ability ?? 'aegis/brake_write',
        info: m,
        rawBytes: Buffer.from(m, 'utf8'),
      });
    }
    if (procs.lidar?.pid) {
      const scanBytes = Buffer.alloc(72);
      scanBytes.writeUInt32LE(f.tick >>> 0, 0);
      scanBytes.writeUInt32LE(f.hazard ? 1 : 0, 4);
      scanBytes.writeUInt32LE(4, 8);
      scanBytes.writeUInt32LE(0, 12);
      scanBytes.writeDoubleLE(f.qnx_world?.speed_mps ?? 0, 16);
      scanBytes.writeDoubleLE(f.qnx_world?.obstacle_dist_m ?? 0, 24);
      scanBytes.writeDoubleLE(f.lead_speed_mps ?? 4.0, 32);
      scanBytes.writeDoubleLE(0.0, 40);
      scanBytes.writeDoubleLE(25.8, 48);
      scanBytes.writeDoubleLE(42.0, 56);
      scanBytes.writeDoubleLE(58.0, 64);
      packets.push({
        no: packets.length + 1,
        frameIndex: i,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: tUs + 450,
        deltaUs: 450,
        arch: 'qnx',
        proto: 'RESMGR',
        severity: f.hazard ? 'warn' : 'nominal',
        src: 'aegis-planner',
        srcPid: procs.planner?.pid ?? 0,
        srcUid: procs.planner?.uid ?? 102,
        srcPrio: procs.planner?.prio ?? 14,
        dst: '/dev/aegis/lidar',
        dstPid: procs.lidar?.pid ?? 0,
        op: 'DCMD_AEGIS_WAIT_SCAN',
        errCode: procs.lidar?.alive ? 'EOK' : 'EBADF',
        sigNum: 0,
        abilityName: 'aegis/lidar_read',
        info: `v=${(f.qnx_world?.speed_mps ?? 0).toFixed(2)} m/s gap=${(f.qnx_world?.obstacle_dist_m ?? 0).toFixed(2)} m`,
        rawBytes: scanBytes,
        abiLabel: 'aegis_scan_t',
      });
    }
  }
  return packets;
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
    uname:
      extractFence('## Guest Environment, Immutable Security Policy & Serial Devices') ||
      extractFence('## Guest Environment & Serial Devices'),
    pidin: extractFence('## Real Guest `pidin` Snapshot'),
    secpolTypes: extractFence('## Real Guest Compiled Security Types (`pidin -f antw_ | grep aegis`)'),
    abilities: extractFence('## Real Guest Process Abilities'),
    slog2info: extractFence('## Real Guest `slog2info` Tail'),
    checksums,
    rawMarkdown,
  };
}

const QNX_API_INVENTORY = [
  { api: 'procmgr_ability_create / procmgr_ability', role: 'Registers custom kernel abilities (aegis/brake_write, motor_write, lidar_read/write, actuator_status, motor_status) & locks per-UID prio caps', file: 'qnx/aegis_guardian.c' },
  { api: 'iofunc_client_info_able + iofunc_client_info_ext_free', role: 'Kernel-verified client ability inspection enforcing EPERM on DCMD_AEGIS_SET_CMD, DCMD_AEGIS_SET_TORQUE, & /dev/aegis/lidar', file: 'qnx/aegis_brake.c, aegis_motor.c, aegis_lidar.c' },
  { api: 'ChannelCreate(_NTO_CHF_FIXED_PRIORITY) + dispatch_create_channel', role: 'Pins safety servers at fixed priorities (18 > 17 > 16 > 14 > 10) immune to client-driven priority inversion', file: 'qnx/aegis_brake.c, aegis_motor.c, aegis_lidar.c' },
  { api: '_RESMGR_NOREPLY + MsgReply + unblock/close_ocb', role: 'Event-driven blocking IPC without polling loops across LiDAR, Motor & Brake resource managers', file: 'qnx/aegis_lidar.c, aegis_motor.c, aegis_brake.c' },
  { api: 'pulse_attach + message_connect + timer_create(CLOCK_MONOTONIC)', role: 'Deterministic 35ms CLOCK_MONOTONIC kernel pulse Watchdogs driving torque-cut and 100% AEB hold on upstream stall', file: 'qnx/aegis_brake.c & aegis_motor.c' },
  { api: 'tracelogger + TraceEvent(_NTO_TRACE_INSERTCUSEREVENT)', role: 'Standard QNX 8.0 instrumented microkernel .kev ring/linear kernel event recording + custom ECU IPC markers', file: 'qnx/aegis_brake.c, aegis_motor.c, aegis_guardian.c' },
  { api: 'MsgRegisterEvent(&ev, SYSMGR_COID) + procmgr_event_notify_add', role: 'Updateable PROCMGR_EVENT_PROCESS_DEATH pulse trigger with dead PID payload for Guardian respawn', file: 'qnx/aegis_guardian.c' },
  { api: 'DCMD_PROC_TIDSTATUS + slog2_register + secpol_resmgr_attach', role: 'Live Neutrino thread scheduling introspection, kernel-backed safety logs & security-policy resource manager attachment', file: 'qnx/aegis_guardian.c, aegis_brake.c, aegis_motor.c' },
  { api: 'secpolcompile (--secpol=secure) + secpol_posix_spawnattr_settypeid', role: 'Compiled immutable secpol.bin confining 7 ECU security types (aegis_brake_t..aegis_ivi_t) across procmgr', file: 'qnx/aegis.secpol, aegis_guardian.c' },
  { api: 'SCHED_SPORADIC (sched_setscheduler 10 -> 2, 8ms/50ms)', role: 'QNX 8.0 sporadic replenishment budget demoting aegis-infotainment cpu_flood without touching 18f/17f/16f/14f ECU priorities', file: 'qnx/aegis_infotainment.c, aegis_guardian.c' },
  { api: 'shm_create_handle + shm_open_handle (O_RDONLY, PID-scoped)', role: 'Zero-copy 180-ray SHM_ANON point cloud shared only with aegis-planner; UID-200 hijack denied by QNX kernel (ESRCH)', file: 'qnx/aegis_lidar.c, aegis_planner.c, aegis_infotainment.c' },
];

async function buildAuditBundle() {
  const scenarios = await listAvailableScenarios();
  const [evidence, captures] = await Promise.all([
    loadEvidence(),
    Promise.all(
      scenarios.map(async (id) => {
        const cap = await loadCapture(id);
        return {
          id,
          title: SCENARIO_META[id].title,
          faultLabel: SCENARIO_META[id].faultLabel,
          sha256: cap.sha256,
          expectedSha256: cap.expectedSha256,
          verified: cap.verified,
          hasKev: cap.hasKev,
          summary: cap.summary,
        };
      }),
    ),
  ]);
  return {
    schemaVersion: '2.0.0',
    generatedAt: new Date().toISOString(),
    qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
    framework: 'ISO 26262 Freedom From Interference (Spatial, Temporal, Privilege, Fault)',
    section46iComplianceNotice:
      'Architectural isolation comparison only (Monolithic single-process vs. QNX 8.0 Microkernel-isolated architectures, both executing C11 on QNX 8.0). Zero Linux/other-OS comparisons or raw OS performance benchmarks.',
    captures,
    qnxApiInventory: QNX_API_INVENTORY,
    evidence: {
      uname: evidence.uname,
      pidin: evidence.pidin,
      secpolTypes: evidence.secpolTypes,
      abilities: evidence.abilities,
      slog2info: evidence.slog2info,
    },
  };
}

async function readBodyBuffer(req, limitBytes = UPLOAD_LIMIT_BYTES) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        const err = new Error(`Payload exceeds ${limitBytes} bytes`);
        err.statusCode = 413;
        reject(err);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req, 1024 * 1024);
  if (buf.length === 0) return {};
  return JSON.parse(buf.toString('utf8'));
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
  let safePath;
  try {
    safePath = decodeURIComponent(reqPath.split('?')[0]);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);
  if (!filePath.startsWith(DIST_DIR + path.sep) && filePath !== DIST_DIR) {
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
  const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: opts.qnxPort });

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${opts.port}`);
      const pathname = reqUrl.pathname;
      if (req.method === 'GET' && pathname === '/api/health') {
        await connector.canReachGuardian();
        sendJson(res, 200, connector.status());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/target/status') {
        await connector.canReachGuardian();
        sendJson(res, 200, connector.status());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/target/connect') {
        const body = await readJsonBody(req);
        const status = await connector.connectTarget(body);
        sendJson(res, 200, status);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/target/disconnect') {
        const status = await connector.connectTarget({ mode: 'offline' });
        sendJson(res, 200, status);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/target/pull-kev') {
        const body = await readJsonBody(req);
        const parsed = await connector.pullLiveKev(Number(body.seconds ?? 2));
        sendJson(res, 200, {
          ok: true,
          header: parsed.header,
          summary: parsed.summary,
          processMap: parsed.processMap,
          abilityMap: parsed.abilityMap,
          packets: parsed.packets.map((p) => ({ ...p, rawBytes: Array.from(p.rawBytes) })),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/qemu/boot') {
        const status = await connector.ensureQemuBooted();
        sendJson(res, 200, status);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/target/qconn-snapshot') {
        const qHost = reqUrl.searchParams.get('host') || connector.host || '127.0.0.1';
        const qPort = Number(reqUrl.searchParams.get('port') || (connector.mode === 'qconn' ? connector.port : 8000));
        const qc = new QconnClient(qHost, qPort);
        let snap;
        try {
          snap = await qc.pollSnapshot(12000);
        } catch {
          await delay(1500);
          snap = await qc.pollSnapshot(12000);
        }
        sendJson(res, 200, { ok: true, ...snap });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/trace/upload') {
        const raw = await readBodyBuffer(req);
        const fname = reqUrl.searchParams.get('filename') ?? 'upload.trace';
        const isKev = raw.includes(Buffer.from('TRACE_HEADER_BEGIN::'));
        if (isKev) {
          const parsed = parseKev(raw, { sourceFile: fname, maxEvents: 500000 });
          sendJson(res, 200, {
            format: 'kev',
            header: parsed.header,
            summary: parsed.summary,
            processMap: parsed.processMap,
            abilityMap: parsed.abilityMap,
            packets: parsed.packets.map((p) => ({ ...p, rawBytes: Array.from(p.rawBytes) })),
          });
          return;
        }
        const decoded = decodePcapng(raw);
        sendJson(res, 200, {
          format: 'pcapng',
          interfaces: decoded.interfaces,
          summary: {
            sourceFile: fname,
            rawRecordCount: decoded.packets.length,
            packetCount: decoded.packets.length,
            processCount: 0,
            classCounts: {},
          },
          packets: decoded.packets.map((p) => ({ ...p, rawBytes: Array.from(p.rawBytes) })),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/tools/qnx_ipc.lua') {
        const lua = await fsp.readFile(LUA_DISSECTOR_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="qnx_ipc.lua"',
        });
        res.end(lua);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/captures') {
        const scenarios = await listAvailableScenarios();
        const list = await Promise.all(
          scenarios.map(async (id) => {
            const cap = await loadCapture(id);
            return {
              ...SCENARIO_META[id],
              sha256: cap.sha256,
              expectedSha256: cap.expectedSha256,
              verified: cap.verified,
              hasKev: cap.hasKev,
              summary: cap.summary,
            };
          }),
        );
        sendJson(res, 200, { captures: list });
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/api/captures/') && pathname.endsWith('/kev')) {
        const scenario = pathname.slice('/api/captures/'.length, -'/kev'.length);
        if (!VALID_SCENARIOS.has(scenario)) {
          sendJson(res, 404, { error: 'Unknown scenario' });
          return;
        }
        const kevPath = path.join(CAPTURES_DIR, `${scenario}.kev`);
        if (!fs.existsSync(kevPath)) {
          sendJson(res, 404, { error: `Real .kev trace not captured yet for ${scenario}` });
          return;
        }
        const kevBuf = await fsp.readFile(kevPath);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="aegis-qnx-${scenario}.kev"`,
        });
        res.end(kevBuf);
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/api/captures/') && pathname.endsWith('/pcapng')) {
        const scenario = pathname.slice('/api/captures/'.length, -'/pcapng'.length);
        if (!VALID_SCENARIOS.has(scenario)) {
          sendJson(res, 404, { error: 'Unknown scenario' });
          return;
        }
        const kevPath = path.join(CAPTURES_DIR, `${scenario}.kev`);
        let packets;
        if (fs.existsSync(kevPath)) {
          const parsed = parseKev(await fsp.readFile(kevPath), { sourceFile: `${scenario}.kev`, maxEvents: 500000 });
          packets = parsed.packets;
        } else {
          const cap = await loadCapture(scenario);
          packets = buildQuickPacketsFromFrames(cap.frames);
        }
        const pcapBuf = encodePcapng(packets, {
          os: 'QNX 8.0.0 x86_64',
          app: `AegisQNX (${scenario})`,
        });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="aegis-qnx-${scenario}.pcapng"`,
        });
        res.end(Buffer.from(pcapBuf));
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
      if (!res.headersSent && !res.writableEnded) {
        const statusCode =
          err && typeof err === 'object' && 'statusCode' in err ? Number(err.statusCode) || 500 : 500;
        sendJson(res, statusCode, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2 * 1024 * 1024 });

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

    const runLiveSession = async ({ scenario = 'chaos_storm', mode = 'continuous', autoFault = false }) => {
      stopActiveRun();
      const continuous = mode === 'continuous' || !autoFault;

    const runToken = {
      cancelled: false,
      actionQueue: [],
      paused: false,
      kevStreaming: false,
      lastKevPullAt: 0,
      kevStreamInFlight: false,
      manualDrive: null,
      evasiveEnabled: false,
    };
      activeRun = runToken;

      try {
        if (!(await connector.canReachGuardian())) {
          sendWs({ type: 'status', phase: 'booting', message: 'Booting disposable QNX 8.0 QEMU guest...' });
          await connector.ensureQemuBooted();
        }
        if (runToken.cancelled) return;

        sendWs({ type: 'status', phase: 'running', scenario, mode: continuous ? 'continuous' : 'scripted', source: 'live_qnx' });
        await connector.guardian.request({ type: 'reset' }, (m) => m.ack === 'reset', 8000);
        if (runToken.cancelled) return;

        const world = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
        let faultsRun = 0;

        for (let tick = 1; tick <= 60000; tick += 1) {
          if (runToken.cancelled) break;
          if (runToken.paused) {
            await delay(60);
            tick -= 1;
            continue;
          }
          const t0 = Date.now();

          // Optional scripted demo sequence when requested explicitly
          if (!continuous) {
            if (tick === 18) triggerCutInHazard(world, 38.0, 4.0);
            if (tick === 22) {
              runToken.actionQueue.push({ kind: 'chaos', fault: scenario });
              world.faultInjected = true;
            }
            if (scenario === 'chaos_storm' && tick === 26) {
              runToken.actionQueue.push({ kind: 'chaos', fault: 'segv_planner' });
            }
          }

          // Drain user-triggered debugger actions (clicks, drag-drops, CLI, crafted hex devctls)
          while (runToken.actionQueue.length > 0) {
            const act = runToken.actionQueue.shift();
            if (act.kind === 'hazard') {
              triggerCutInHazard(world, act.distM ?? 38.0, act.leadSpeedMps ?? 4.0);
            } else if (act.kind === 'road_hazard') {
              placeRoadHazard(world, {
                laneX: act.laneX ?? 0,
                distM: act.distM ?? 42,
                kind: act.hazardKind ?? 'cone',
              });
            } else if (act.kind === 'chaos') {
              if (!world.hazard && act.autoHazard !== false) {
                triggerCutInHazard(world, 38.0, 4.0);
              }
              await connector.guardian.request({ type: 'chaos', fault: act.fault }, (m) => m.ack === 'chaos', 8000);
              world.faultInjected = true;
              faultsRun += 1;
            } else if (act.kind === 'inject') {
              if (!world.hazard && act.autoHazard !== false) {
                triggerCutInHazard(world, 38.0, 4.0);
              }
              await connector.guardian.request({ ...act.payload, type: 'inject' }, (m) => m.ack === 'inject', 8000);
              world.faultInjected = true;
              faultsRun += 1;
            }
            if (runToken.cancelled) break;
          }
          if (runToken.cancelled) break;

          const laneOff = round3(Math.sin(tick * 0.14) * 0.06);
          const leadRel = world.hazard ? world.cutInLeadSpeedMps : 25.6 + Math.sin(tick * 0.08) * 1.4;

          const resp = await connector.guardian.request(
            {
              type: 'step',
              tick,
              ego_speed: world.qnx.speedMps,
              obstacle_dist: Math.max(0, world.qnx.obstacleDistM),
              mono_speed: world.mono.speedMps,
              mono_dist: Math.max(0, world.mono.obstacleDistM),
              obstacle_rel: round3(leadRel),
              lane_offset: round3(world.qnx.laneX ?? laneOff),
              adj_left: world.adjLeftDistM ?? 95.0,
              adj_right: world.adjRightDistM ?? 95.0,
              target_lane: (world.qnx.targetLaneX ?? 0) < -1.5 ? 1 : (world.qnx.targetLaneX ?? 0) > 1.5 ? 3 : 0,
              hazard: world.hazard || (world.roadHazards?.length ?? 0) > 0,
            },
            (m) => typeof m.tick === 'number' && m.tick === tick,
            8000,
          );
          if (runToken.cancelled) break;

          const qnxState = resp.qnx ?? {};
          const monoState = resp.mono ?? {};
          const qnxTorque = qnxState.motor?.torque_nm ?? (qnxState.aeb_active ? 0 : 40);
          const monoTorque = monoState.motor_torque_nm ?? 40;

          const envInfo = stepHighwayWorld(
            world,
            {
              torqueNm: qnxTorque,
              brakePct: qnxState.brake_pct ?? 0,
              alive: true,
            },
            {
              torqueNm: monoTorque,
              brakePct: monoState.brake_pct ?? 0,
              alive: Boolean(monoState.alive),
            },
            0.05,
            {
              evasiveEnabled: runToken.evasiveEnabled,
              manualInput: runToken.manualDrive,
              qnxMotorAlive: qnxState.procs?.motor?.alive !== false,
              qnxWatchdogTripped: Boolean(qnxState.watchdog_tripped || qnxState.motor?.watchdog_tripped),
            },
          );
          world.adjLeftDistM = envInfo.adjLeftDistM;
          world.adjRightDistM = envInfo.adjRightDistM;

          if (runToken.kevStreaming && !runToken.kevStreamInFlight && Date.now() - runToken.lastKevPullAt > 2500) {
            runToken.kevStreamInFlight = true;
            runToken.lastKevPullAt = Date.now();
            void connector
              .pullLiveKev(0.6)
              .then((parsed) => {
                if (!runToken.cancelled) {
                  sendWs({
                    type: 'live_kev_batch',
                    summary: parsed.summary,
                    packets: parsed.packets.slice(0, 350).map((p) => ({ ...p, rawBytes: Array.from(p.rawBytes) })),
                  });
                }
              })
              .catch(() => {})
              .finally(() => {
                runToken.kevStreamInFlight = false;
              });
          }

          const frame = {
            scenario: faultsRun > 0 ? scenario : 'baseline_cruise',
            tick,
            t_sec: round2(tick * 0.05),
            hazard: world.hazard,
            fault_injected: world.faultInjected,
            lead_speed_mps: envInfo.leadSpeedMps,
            traffic: world.vehicles.map((v) => ({
              id: v.id,
              kind: v.kind,
              laneX: round2(v.laneX),
              relZ: round2(v.relZ),
              speedMps: round2(v.speedMps),
              hazardSignaled: v.hazardSignaled,
            })),
            road_hazards: (world.roadHazards ?? []).map((h) => ({
              id: h.id,
              laneX: round2(h.laneX),
              relZ: round2(h.relZ),
              monoRelZ: round2(h.monoRelZ ?? h.relZ),
              kind: h.kind,
            })),
            mono_world: {
              speed_mps: world.mono.speedMps,
              obstacle_dist_m: world.mono.obstacleDistM,
              pos_m: world.mono.posM,
              collided: world.mono.collided,
              lane_x: world.mono.laneX ?? 0,
              rpm: world.mono.rpm,
              power_kw: world.mono.powerKw,
            },
            qnx_world: {
              speed_mps: world.qnx.speedMps,
              obstacle_dist_m: world.qnx.obstacleDistM,
              pos_m: world.qnx.posM,
              collided: world.qnx.collided,
              lane_x: world.qnx.laneX ?? 0,
              rpm: world.qnx.rpm,
              power_kw: world.qnx.powerKw,
            },
            ...resp,
          };

          sendWs({ type: 'frame', source: 'live_qnx', frame });

          if (!continuous && world.qnx.speedMps <= 0.05 && (world.mono.collided || world.mono.speedMps <= 0.05) && tick >= 75) {
            sendWs({ type: 'complete', source: 'live_qnx', scenario, ticks: tick });
            break;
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
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'start') {
        void runLiveSession({
          scenario: msg.scenario ?? 'chaos_storm',
          mode: msg.mode ?? (msg.autoFault === false ? 'continuous' : 'scripted'),
          autoFault: msg.autoFault !== false,
        });
      } else if (msg.type === 'chaos' && activeRun) {
        if (VALID_SCENARIOS.has(msg.fault) || msg.fault === 'kill_motor' || msg.fault === 'shm_hijack') {
          activeRun.actionQueue.push({
            kind: 'chaos',
            fault: msg.fault,
            autoHazard: msg.autoHazard !== false,
          });
        }
      } else if (msg.type === 'inject' && activeRun) {
        activeRun.actionQueue.push({
          kind: 'inject',
          payload: msg.payload ?? msg,
          autoHazard: msg.autoHazard !== false,
        });
      } else if (msg.type === 'hazard' && activeRun) {
        activeRun.actionQueue.push({
          kind: 'hazard',
          distM: Number(msg.distM ?? 38.0),
          leadSpeedMps: Number(msg.leadSpeedMps ?? 4.0),
        });
      } else if (msg.type === 'road_hazard' && activeRun) {
        activeRun.actionQueue.push({
          kind: 'road_hazard',
          laneX: Number(msg.laneX ?? 0),
          distM: Number(msg.distM ?? 42.0),
          hazardKind: msg.kind ?? 'cone',
        });
      } else if (msg.type === 'user_drive' && activeRun) {
        activeRun.manualDrive = msg.active
          ? {
              active: true,
              throttle: Number(msg.throttle ?? 0),
              brake: Number(msg.brake ?? 0),
              steer: Number(msg.steer ?? 0),
            }
          : null;
      } else if (msg.type === 'stream_kev' && activeRun) {
        activeRun.kevStreaming = Boolean(msg.enabled);
      } else if (msg.type === 'set_evasive' && activeRun) {
        activeRun.evasiveEnabled = Boolean(msg.enabled);
      } else if (msg.type === 'pause' && activeRun) {
        activeRun.paused = Boolean(msg.paused);
      } else if (msg.type === 'stop' || msg.type === 'reset') {
        stopActiveRun();
        sendWs({ type: 'status', phase: 'idle' });
      }
    });

    ws.on('error', stopActiveRun);
    ws.on('close', stopActiveRun);
  });

  if (opts.bootQemu) {
    console.log('[aegis-bridge] Booting disposable QNX 8.0 QEMU guest...');
    await connector.ensureQemuBooted();
    console.log(`[aegis-bridge] QNX 8.0 guest online via serial 127.0.0.1:${opts.qnxPort}`);
  }

  await new Promise((resolve) => {
    server.listen(opts.port, '127.0.0.1', resolve);
  });
  console.log(`[aegis-bridge] Listening on http://127.0.0.1:${opts.port} (serveDist=${opts.serveDist})`);

  const cleanup = () => {
    connector.shutdown();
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
