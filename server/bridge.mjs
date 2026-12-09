#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

function cliUsageError(message) {
  return Object.assign(new Error(message), { exitCode: 2 });
}

function parseArgs(argv) {
  const opts = {
    port: 4173,
    qnxPort: 9101,
    serveDist: false,
    bootQemu: false,
    host: '127.0.0.1',
    allowRemoteTargets: process.env.AEGIS_ALLOW_REMOTE_TARGETS === '1',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) {
      const value = argv[++i];
      if (!/^\d+$/.test(value)) throw cliUsageError('Invalid --port value: expected an integer in 0..65535');
      opts.port = Number(value);
    } else if (arg === '--qnx-port' && i + 1 < argv.length) {
      const value = argv[++i];
      if (!/^\d+$/.test(value)) throw cliUsageError('Invalid --qnx-port value: expected an integer in 1..65535');
      opts.qnxPort = Number(value);
    } else if (arg === '--serve-dist') {
      opts.serveDist = true;
    } else if (arg === '--boot-qemu') {
      opts.bootQemu = true;
    } else if (arg === '--allow-remote-targets') {
      opts.allowRemoteTargets = true;
    } else if (arg === '--host' && i + 1 < argv.length) {
      const value = argv[++i];
      if (!value.trim() || /[\s\x00-\x1f\x7f]/.test(value)) throw cliUsageError('Invalid --host value: expected a non-empty host without whitespace');
      opts.host = value;
    } else {
      throw cliUsageError(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw cliUsageError('Invalid --port value: expected an integer in 0..65535');
  }
  if (!Number.isInteger(opts.qnxPort) || opts.qnxPort < 1 || opts.qnxPort > 65535) {
    throw cliUsageError('Invalid --qnx-port value: expected an integer in 1..65535');
  }
  return opts;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.kev': 'application/octet-stream',
  '.pcapng': 'application/octet-stream',
  '.lua': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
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

async function readShaMap(capturesDir = CAPTURES_DIR) {
  try {
    const raw = await fsp.readFile(path.join(capturesDir, 'SHA256SUMS'), 'utf8');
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

async function listAvailableScenarios(capturesDir = CAPTURES_DIR) {
  const existing = [];
  for (const id of VALID_SCENARIOS) {
    if (fs.existsSync(path.join(capturesDir, `${id}.jsonl`))) {
      existing.push(id);
    }
  }
  return existing;
}

async function loadCapture(scenario, capturesDir = CAPTURES_DIR) {
  if (!VALID_SCENARIOS.has(scenario)) {
    throw new Error(`Invalid scenario: ${scenario}`);
  }
  const filename = `${scenario}.jsonl`;
  const filePath = path.join(capturesDir, filename);
  const kevPath = path.join(capturesDir, `${scenario}.kev`);
  const [buf, shaMap] = await Promise.all([fsp.readFile(filePath), readShaMap(capturesDir)]);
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

async function loadEvidence(capturesDir = CAPTURES_DIR, spikeLogPath = SPIKE_LOG_PATH) {
  const [rawMarkdown, shaMap] = await Promise.all([
    fsp.readFile(spikeLogPath, 'utf8'),
    readShaMap(capturesDir),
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
        const buf = await fsp.readFile(path.join(capturesDir, file));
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

async function buildAuditBundle(capturesDir = CAPTURES_DIR, spikeLogPath = SPIKE_LOG_PATH) {
  const scenarios = await listAvailableScenarios(capturesDir);
  const [evidence, captures] = await Promise.all([
    loadEvidence(capturesDir, spikeLogPath),
    Promise.all(
      scenarios.map(async (id) => {
        const cap = await loadCapture(id, capturesDir);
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

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function normalizedHostname(hostname) {
  return String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase();
}

function isLoopbackHostname(hostname) {
  const normalized = normalizedHostname(hostname);
  return normalized === 'localhost' || normalized === '::1' || (net.isIP(normalized) === 4 && normalized.startsWith('127.'));
}

function isAllowedHost(req, opts, boundPort) {
  const host = req.headers.host;
  if (typeof host !== 'string' || !host || /[/\\@\s]/.test(host)) return false;
  let url;
  try {
    url = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' || !url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return false;
  const hostPort = url.port || '80';
  const boundPortText = String(boundPort);
  const boundLoopback = isLoopbackHostname(opts.host);
  if (boundLoopback) {
    if (!isLoopbackHostname(url.hostname) || (hostPort !== boundPortText && hostPort !== '5173')) return false;
    return true;
  }
  return normalizedHostname(url.hostname) === normalizedHostname(opts.host) && hostPort === boundPortText;
}

function isAllowedOrigin(req, opts, boundPort) {
  if (!('origin' in req.headers)) return true;
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' || url.origin !== origin || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return false;
  if (isLoopbackHostname(opts.host) && ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://[::1]:5173'].includes(url.origin)) return true;
  const originPort = url.port || '80';
  if (originPort !== String(boundPort)) return false;
  return isLoopbackHostname(opts.host)
    ? isLoopbackHostname(url.hostname)
    : normalizedHostname(url.hostname) === normalizedHostname(opts.host);
}

function enforcePostGuards(req, pathname, opts, boundPort) {
  if (!isAllowedOrigin(req, opts, boundPort)) throw httpError(403, 'Forbidden Origin');
  if (pathname === '/api/trace/upload') return;
  const contentType = req.headers['content-type'];
  if (contentType !== undefined) {
    if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      throw httpError(415, 'JSON Content-Type required');
    }
    return;
  }
  const length = req.headers['content-length'];
  const emptyBody = req.headers['transfer-encoding'] === undefined && (length === undefined || Number(length) === 0);
  if (!emptyBody) throw httpError(415, 'JSON Content-Type required');
}

async function readBodyBuffer(req, limitBytes = UPLOAD_LIMIT_BYTES, timeoutMs = 15000) {
  const lengthHeader = req.headers['content-length'];
  if (lengthHeader !== undefined) {
    const declared = Number(lengthHeader);
    if (!Number.isSafeInteger(declared) || declared < 0) throw httpError(400, 'Invalid Content-Length');
    if (declared > limitBytes) {
      const err = httpError(413, `Payload exceeds ${limitBytes} bytes`);
      err.destroySocket = true;
      throw err;
    }
  }
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        const err = httpError(413, `Payload exceeds ${limitBytes} bytes`);
        err.destroySocket = true;
        req.pause();
        fail(err);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err) => fail(err);
    const onAborted = () => {
      const err = httpError(400, 'Request body aborted');
      err.destroySocket = true;
      fail(err);
    };
    const timer = setTimeout(() => {
      const err = httpError(408, 'Request body timeout');
      err.destroySocket = true;
      req.pause();
      fail(err);
    }, timeoutMs);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  });
}

async function readJsonBody(req, timeoutMs = 15000) {
  const buf = await readBodyBuffer(req, 1024 * 1024, timeoutMs);
  if (buf.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) throw httpError(400, 'Malformed JSON');
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'JSON body must be an object');
  return parsed;
}

function serializeJson(payload) {
  return JSON.stringify(payload, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  applySecurityHeaders(res);
  const body = serializeJson(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : body);
}

function sendBuffer(res, buffer, headers = {}) {
  applySecurityHeaders(res);
  res.writeHead(200, { 'Content-Length': buffer.length, ...headers });
  res.end(res.req?.method === 'HEAD' ? undefined : buffer);
}

const STATIC_FILE_EXTENSIONS = new Set([
  '.js', '.mjs', '.css', '.png', '.json', '.jsonl', '.kev', '.pcapng', '.wasm', '.svg', '.html',
  '.ico', '.glb', '.lua', '.md', '.map', '.woff2', '.jpg', '.webp', '.txt',
]);

async function serveStatic(reqPath, res, distDir) {
  applySecurityHeaders(res);
  let safePath;
  try {
    safePath = decodeURIComponent(reqPath.split('?')[0]);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }
  if (safePath.includes('\0')) {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }
  try {
    const rootPath = await fsp.realpath(distDir);
    const relativePath = safePath === '/' ? 'index.html' : safePath.replace(/^\/+/, '');
    let candidate = path.resolve(rootPath, relativePath);
    if (candidate !== rootPath && !candidate.startsWith(rootPath + path.sep)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    let st = await fsp.stat(candidate);
    if (st.isDirectory()) candidate = path.join(candidate, 'index.html');
    const realPath = await fsp.realpath(candidate);
    if (realPath !== rootPath && !realPath.startsWith(rootPath + path.sep)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    st = await fsp.stat(realPath);
    if (!st.isFile()) throw new Error('Not a regular file');
    const content = await fsp.readFile(realPath);
    const ext = path.extname(realPath).toLowerCase();
    sendBuffer(res, content, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
  } catch {
    const ext = path.extname(safePath).toLowerCase();
    if (STATIC_FILE_EXTENSIONS.has(ext)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    try {
      const rootPath = await fsp.realpath(distDir);
      const indexPath = await fsp.realpath(path.join(rootPath, 'index.html'));
      if (indexPath !== rootPath && !indexPath.startsWith(rootPath + path.sep)) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      sendBuffer(res, await fsp.readFile(indexPath), { 'Content-Type': 'text/html; charset=utf-8' });
    } catch {
      sendJson(res, 404, { error: 'Not built yet. Run npm run build.' });
    }
  }
}

function validateTargetAddress(hostValue, portValue, allowRemoteTargets) {
  if (typeof hostValue !== 'string') throw httpError(400, 'Target host must be a string');
  let host = hostValue.trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || host.length > 253 || /[\s\x00-\x1f\x7f]/.test(host) || host.startsWith('-')) {
    throw httpError(400, 'Invalid target host');
  }
  let ipVersion = net.isIP(host);
  if (ipVersion === 6) {
    try {
      host = normalizedHostname(new URL(`http://[${host}]`).hostname);
    } catch {
      throw httpError(400, 'Invalid target host');
    }
    ipVersion = net.isIP(host);
    if (host.toLowerCase().startsWith('::ffff:')) {
      throw httpError(400, 'IPv4-mapped IPv6 target addresses are not accepted');
    }
  }
  if (ipVersion === 0 && !/^[A-Za-z0-9.-]+$/.test(host)) throw httpError(400, 'Invalid target host');
  let port;
  if (typeof portValue === 'number') port = portValue;
  else if (typeof portValue === 'string' && /^\d+$/.test(portValue)) port = Number(portValue);
  else throw httpError(400, 'Port must be an integer in 1..65535');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'Port must be an integer in 1..65535');
  const lower = host.toLowerCase();
  const loopback = lower === 'localhost' || (ipVersion === 4 && host.startsWith('127.')) || (ipVersion === 6 && host === '::1');
  if (!loopback && !allowRemoteTargets) throw httpError(403, 'Remote targets are disabled');
  return { host, port };
}

function validateConnectBody(body, allowRemoteTargets) {
  const mode = body.mode ?? 'qemu';
  if (!['qemu', 'tcp_guardian', 'qconn', 'ssh_tracelogger', 'offline'].includes(mode)) {
    throw httpError(400, 'Unsupported target mode');
  }
  if (mode === 'offline' || mode === 'qemu') return { mode };
  const defaults = { tcp_guardian: 9100, qconn: 8000, ssh_tracelogger: 22 };
  const { host, port } = validateTargetAddress(body.host ?? '127.0.0.1', body.port ?? defaults[mode], allowRemoteTargets);
  const user = body.user ?? 'root';
  if (typeof user !== 'string' || !/^[A-Za-z0-9._-]+$/.test(user) || user.startsWith('-')) {
    throw httpError(400, 'Invalid SSH username');
  }
  return { mode, host, port, user };
}

function sanitizeUploadFilename(value) {
  const base = path.basename(String(value || 'upload.trace'));
  const clean = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
  return clean && clean !== '.' && clean !== '..' ? clean : 'upload.trace';
}

function apiAllowedMethods(pathname) {
  const exact = {
    '/api/health': ['GET'],
    '/api/target/status': ['GET'],
    '/api/target/connect': ['POST'],
    '/api/target/disconnect': ['POST'],
    '/api/target/pull-kev': ['POST'],
    '/api/qemu/boot': ['POST'],
    '/api/target/qconn-snapshot': ['GET'],
    '/api/trace/upload': ['POST'],
    '/api/tools/qnx_ipc.lua': ['GET'],
    '/api/captures': ['GET'],
    '/api/evidence': ['GET'],
    '/api/audit-bundle': ['GET'],
  };
  if (exact[pathname]) return exact[pathname];
  if (/^\/api\/captures\/[^/]+(?:\/(?:kev|pcapng))?$/.test(pathname)) return ['GET'];
  return null;
}

function allowHeader(methods) {
  return methods.includes('GET') ? 'GET, HEAD' : methods.join(', ');
}

function finiteField(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function booleanField(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`Invalid ${name}`);
  return value;
}

function sanitizeInjectPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid inject payload');
  const action = payload.action;
  if (!['kill', 'segv', 'hog', 'devctl', 'storm'].includes(action)) throw new Error('Invalid inject action');
  const clean = { action };
  if (payload.proc !== undefined) {
    if (!['brake', 'motor', 'lidar', 'planner', 'infotainment', 'mono'].includes(payload.proc)) throw new Error('Invalid inject process');
    clean.proc = payload.proc;
  }
  if (action === 'kill' && !clean.proc) throw new Error('Kill requires a process');
  if (payload.target !== undefined) {
    if (!['brake', 'motor'].includes(payload.target)) throw new Error('Invalid inject target');
    clean.target = payload.target;
  }
  if (action === 'devctl' && !clean.target) throw new Error('Devctl requires a target');
  if (payload.signal !== undefined) {
    const allowedSignals = action === 'segv' ? [11] : [2, 9, 15, 16, 17];
    if (!Number.isInteger(payload.signal) || !allowedSignals.includes(payload.signal)) {
      throw new Error('Invalid inject signal');
    }
    if (action !== 'segv') clean.signal = payload.signal;
  }
  if (payload.uid !== undefined) {
    if (!Number.isInteger(payload.uid) || payload.uid < 0 || payload.uid > 2147483647) throw new Error('Invalid uid');
    clean.uid = payload.uid;
  }
  for (const [key, min, max] of [['brake_pct', 0, 100], ['torque_nm', -600, 600]]) {
    if (payload[key] !== undefined) clean[key] = finiteField(payload[key], undefined, min, max, key);
  }
  if (payload.aeb_active !== undefined) {
    if (!Number.isInteger(payload.aeb_active) || ![0, 1].includes(payload.aeb_active)) throw new Error('Invalid aeb_active');
    clean.aeb_active = payload.aeb_active;
  }
  if (payload.hex !== undefined) {
    if (typeof payload.hex !== 'string' || payload.hex.length > 280 || !/^[0-9A-Fa-f :,-]*$/.test(payload.hex)) {
      throw new Error('Invalid inject hex payload');
    }
    const digits = payload.hex.replace(/[ :,-]/g, '');
    if (digits.length % 2 !== 0 || digits.length > 256) throw new Error('Invalid inject hex length');
    clean.hex = digits;
  }
  return clean;
}

export function createBridgeServer(options = {}) {
  const opts = {
    port: 4173,
    qnxPort: 9101,
    serveDist: false,
    bootQemu: false,
    host: '127.0.0.1',
    allowRemoteTargets: process.env.AEGIS_ALLOW_REMOTE_TARGETS === '1',
    bodyTimeoutMs: 15000,
    ...options,
  };
  if (!Number.isFinite(opts.bodyTimeoutMs) || opts.bodyTimeoutMs <= 0) throw new Error('Invalid body timeout');
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new Error('Invalid bridge port');
  if (!Number.isInteger(opts.qnxPort) || opts.qnxPort < 1 || opts.qnxPort > 65535) throw new Error('Invalid QNX port');
  if (typeof opts.host !== 'string' || !opts.host || /[\s\x00-\x1f\x7f]/.test(opts.host)) throw new Error('Invalid bridge host');
  const rootDir = path.resolve(options.rootDir ?? ROOT);
  const capturesDir = path.resolve(options.capturesDir ?? path.join(rootDir, 'captures'));
  const distDir = path.resolve(options.distDir ?? path.join(rootDir, 'dist'));
  const spikeLogPath = path.join(rootDir, 'SPIKE_LOG.md');
  const luaDissectorPath = path.join(rootDir, 'tools', 'wireshark', 'qnx_ipc.lua');
  const connector = options.connector ?? new QnxTargetConnector({ rootDir, qnxPort: opts.qnxPort });

  let sharedRpcChain = Promise.resolve();
  let sessionTransitionChain = Promise.resolve();
  let activeSession = null;
  const gateRpc = (operation) => {
    const pending = sharedRpcChain.then(operation, operation);
    sharedRpcChain = pending.catch(() => {});
    return pending;
  };
  const gateSessionTransition = (operation) => {
    const pending = sessionTransitionChain.then(operation, operation);
    sessionTransitionChain = pending.catch(() => {});
    return pending;
  };

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);
    try {
      const boundPort = server.address()?.port ?? opts.port;
      if (!isAllowedHost(req, opts, boundPort)) throw httpError(403, 'Forbidden Host');
      const declaredLength = Number(req.headers['content-length'] ?? 0);
      if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) throw httpError(400, 'Invalid Content-Length');
      if (declaredLength > UPLOAD_LIMIT_BYTES) {
        const err = httpError(413, `Payload exceeds ${UPLOAD_LIMIT_BYTES} bytes`);
        err.destroySocket = true;
        throw err;
      }
      let reqUrl;
      try {
        reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        throw httpError(400, 'Bad request URL');
      }
      const pathname = reqUrl.pathname;
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      if (method === 'POST' && pathname.startsWith('/api/')) enforcePostGuards(req, pathname, opts, boundPort);
      if (method === 'GET' && pathname === '/api/health') {
        await connector.canReachGuardian();
        sendJson(res, 200, connector.status());
        return;
      }

      if (method === 'GET' && pathname === '/api/target/status') {
        await connector.canReachGuardian();
        sendJson(res, 200, connector.status());
        return;
      }

      if (method === 'POST' && pathname === '/api/target/connect') {
        const body = validateConnectBody(await readJsonBody(req, opts.bodyTimeoutMs), opts.allowRemoteTargets);
        const status = await connector.connectTarget(body);
        sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/target/disconnect') {
        const status = await connector.connectTarget({ mode: 'offline' });
        sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/target/pull-kev') {
        const body = await readJsonBody(req, opts.bodyTimeoutMs);
        const rawSeconds = body.seconds;
        const seconds = rawSeconds === undefined
          ? 2
          : typeof rawSeconds === 'number'
            ? rawSeconds
            : typeof rawSeconds === 'string' && /^\d+(?:\.\d+)?$/.test(rawSeconds) ? Number(rawSeconds) : NaN;
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 30) throw httpError(400, 'Invalid capture seconds');
        const parsed = await gateRpc(() => connector.pullLiveKev(seconds));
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

      if (method === 'POST' && pathname === '/api/qemu/boot') {
        const status = await connector.ensureQemuBooted();
        sendJson(res, 200, status);
        return;
      }

      if (method === 'GET' && pathname === '/api/target/qconn-snapshot') {
        const qHost = reqUrl.searchParams.get('host') || connector.host || '127.0.0.1';
        const qPort = reqUrl.searchParams.get('port') || (connector.mode === 'qconn' ? connector.port : 8000);
        const target = validateTargetAddress(qHost, qPort, opts.allowRemoteTargets);
        const qc = new QconnClient(target.host, target.port);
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

      if (method === 'POST' && pathname === '/api/trace/upload') {
        const raw = await readBodyBuffer(req, UPLOAD_LIMIT_BYTES, opts.bodyTimeoutMs);
        const fname = sanitizeUploadFilename(reqUrl.searchParams.get('filename'));
        if (raw.length === 0) throw httpError(400, 'Empty trace upload');
        try {
          const hasPcapngMagic = raw.length >= 4 && raw.readUInt32LE(0) === 0x0a0d0d0a;
          const isKev = !hasPcapngMagic && raw.subarray(0, Math.min(raw.length, 64 * 1024)).includes(Buffer.from('TRACE_HEADER_BEGIN::'));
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
          const decoded = decodePcapng(raw, { maxPackets: 500000 });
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
        } catch (err) {
          if (err && typeof err === 'object' && 'statusCode' in err) throw err;
          throw httpError(400, `Invalid trace upload: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (method === 'GET' && pathname === '/api/tools/qnx_ipc.lua') {
        const lua = await fsp.readFile(luaDissectorPath, 'utf8');
        sendBuffer(res, Buffer.from(lua, 'utf8'), {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="qnx_ipc.lua"',
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/captures') {
        const scenarios = await listAvailableScenarios(capturesDir);
        const list = await Promise.all(
          scenarios.map(async (id) => {
            const cap = await loadCapture(id, capturesDir);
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

      if (method === 'GET' && pathname.startsWith('/api/captures/') && pathname.endsWith('/kev')) {
        const scenario = pathname.slice('/api/captures/'.length, -'/kev'.length);
        if (!VALID_SCENARIOS.has(scenario)) {
          sendJson(res, 404, { error: 'Unknown scenario' });
          return;
        }
        const kevPath = path.join(capturesDir, `${scenario}.kev`);
        if (!fs.existsSync(kevPath)) {
          sendJson(res, 404, { error: `Real .kev trace not captured yet for ${scenario}` });
          return;
        }
        const kevBuf = await fsp.readFile(kevPath);
        sendBuffer(res, kevBuf, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="aegis-qnx-${scenario}.kev"`,
        });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/captures/') && pathname.endsWith('/pcapng')) {
        const scenario = pathname.slice('/api/captures/'.length, -'/pcapng'.length);
        if (!VALID_SCENARIOS.has(scenario)) {
          sendJson(res, 404, { error: 'Unknown scenario' });
          return;
        }
        const kevPath = path.join(capturesDir, `${scenario}.kev`);
        let packets;
        if (fs.existsSync(kevPath)) {
          const parsed = parseKev(await fsp.readFile(kevPath), { sourceFile: `${scenario}.kev`, maxEvents: 500000 });
          packets = parsed.packets;
        } else {
          const cap = await loadCapture(scenario, capturesDir);
          packets = buildQuickPacketsFromFrames(cap.frames);
        }
        const pcapBuf = encodePcapng(packets, {
          os: 'QNX 8.0.0 x86_64',
          app: `AegisQNX (${scenario})`,
        });
        sendBuffer(res, Buffer.from(pcapBuf), {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="aegis-qnx-${scenario}.pcapng"`,
        });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/captures/')) {
        const scenario = pathname.slice('/api/captures/'.length);
        if (!VALID_SCENARIOS.has(scenario)) {
          sendJson(res, 404, { error: 'Unknown scenario' });
          return;
        }
        const cap = await loadCapture(scenario, capturesDir);
        sendJson(res, 200, cap);
        return;
      }

      if (method === 'GET' && pathname === '/api/evidence') {
        const evidence = await loadEvidence(capturesDir, spikeLogPath);
        sendJson(res, 200, evidence);
        return;
      }

      if (method === 'GET' && pathname === '/api/audit-bundle') {
        const bundle = await buildAuditBundle(capturesDir, spikeLogPath);
        sendBuffer(res, Buffer.from(JSON.stringify(bundle, null, 2), 'utf8'), {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="aegis-qnx-iso26262-audit-bundle.json"',
          'Cache-Control': 'no-store',
        });
        return;
      }

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const allowed = apiAllowedMethods(pathname);
        if (allowed && !allowed.includes(method)) {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: allowHeader(allowed) });
          return;
        }
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      if (opts.serveDist && fs.existsSync(distDir)) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD' });
          return;
        }
        await serveStatic(pathname, res, distDir);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const destroySocket = Boolean(err && typeof err === 'object' && err.destroySocket);
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        const missingCapture = err && typeof err === 'object' && err.code === 'ENOENT' && String(req.url ?? '').startsWith('/api/captures/');
        const candidate = missingCapture ? 404 : err && typeof err === 'object' && 'statusCode' in err ? Number(err.statusCode) : 500;
        const statusCode = Number.isInteger(candidate) && candidate >= 400 && candidate <= 499 ? candidate : 500;
        const extraHeaders = statusCode === 413 || statusCode === 408 ? { Connection: 'close' } : {};
        if (statusCode === 413 || statusCode === 408) res.shouldKeepAlive = false;
        sendJson(res, statusCode, { error: err instanceof Error ? err.message : String(err) }, extraHeaders);
      }
      if (destroySocket) {
        if (req.socket && !req.socket.destroyed && res.writableEnded) req.socket.destroySoon();
        else req.destroy();
      }
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.timeout = 30000;

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 64 * 1024,
    verifyClient: ({ req }, done) => {
      const boundPort = server.address()?.port ?? opts.port;
      if (isAllowedHost(req, opts, boundPort) && isAllowedOrigin(req, opts, boundPort)) done(true);
      else done(false, 403, 'Forbidden');
    },
  });
  wss.on('connection', (ws) => {
    let activeRun = null;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const sendWs = (obj) => {
      if (ws.readyState !== ws.OPEN) return false;
      if ((obj.type === 'frame' || obj.type === 'live_kev_batch') && ws.bufferedAmount > 1024 * 1024) return false;
      ws.send(serializeJson(obj), () => {});
      return true;
    };

    let liveSessionChain = Promise.resolve();
    let sessionGeneration = 0;
    const guardianRequest = (...args) => gateRpc(() => connector.guardian.request(...args));
    const gatedPullLiveKev = (...args) => gateRpc(() => connector.pullLiveKev(...args));

    const stopActiveRun = async () => {
      const token = activeRun;
      if (token) {
        token.cancelled = true;
        activeRun = null;
      }
      const session = activeSession;
      if (session && (session.token === token || session.token.cancelled)) {
        await session.settledPromise;
      }
    };

    const enqueueAction = (token, action) => {
      if (!token || token.cancelled) return;
      if (token.actionQueue.length >= 64) {
        sendWs({ type: 'error', message: 'Action queue is full (64 entries)' });
        return;
      }
      token.actionQueue.push(action);
    };

    const runLiveSession = async ({ scenario = 'chaos_storm', mode = 'continuous', autoFault = false, generation }) => {
      if (generation !== sessionGeneration) return;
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
      let started = false;
      let settleSession;
      const settledPromise = new Promise((resolve) => { settleSession = resolve; });

      try {
        await gateSessionTransition(async () => {
          if (generation !== sessionGeneration || ws.readyState !== ws.OPEN) return;
          if (activeSession && activeSession.ws !== ws && !activeSession.token.cancelled) {
            sendWs({ type: 'error', message: 'Another WebSocket client owns the active QNX session' });
            return;
          }
          await stopActiveRun();
          if (generation !== sessionGeneration || runToken.cancelled || ws.readyState !== ws.OPEN) return;
          activeRun = runToken;
          activeSession = { ws, token: runToken, settledPromise };
          started = true;
        });
        if (!started) return;
        if (!(await connector.canReachGuardian())) {
          sendWs({ type: 'status', phase: 'booting', message: 'Booting disposable QNX 8.0 QEMU guest...' });
          await connector.ensureQemuBooted();
        }
        if (runToken.cancelled) return;

        sendWs({ type: 'status', phase: 'running', scenario, mode: continuous ? 'continuous' : 'scripted', source: 'live_qnx' });
        await guardianRequest({ type: 'reset' }, (m) => m.ack === 'reset', 8000);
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
              enqueueAction(runToken, { kind: 'chaos', fault: scenario });
              world.faultInjected = true;
            }
            if (scenario === 'chaos_storm' && tick === 26) {
              enqueueAction(runToken, { kind: 'chaos', fault: 'segv_planner' });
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
              await guardianRequest({ type: 'chaos', fault: act.fault }, (m) => m.ack === 'chaos', 8000);
              world.faultInjected = true;
              faultsRun += 1;
            } else if (act.kind === 'inject') {
              if (!world.hazard && act.autoHazard !== false) {
                triggerCutInHazard(world, 38.0, 4.0);
              }
              await guardianRequest(Object.assign({ type: 'inject' }, act.payload), (m) => m.ack === 'inject', 8000);
              world.faultInjected = true;
              faultsRun += 1;
            }
            if (runToken.cancelled) break;
          }
          if (runToken.cancelled) break;

          const laneOff = round3(Math.sin(tick * 0.14) * 0.06);
          const leadRel = world.hazard ? world.cutInLeadSpeedMps : 25.6 + Math.sin(tick * 0.08) * 1.4;

          const resp = await guardianRequest(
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
            void gatedPullLiveKev(0.6)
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
        if (started) {
          try {
            await sharedRpcChain;
          } finally {
            if (activeRun === runToken) activeRun = null;
            if (activeSession?.token === runToken) activeSession = null;
            settleSession();
          }
        }
      }
    };

    const queueLiveSession = (args) => {
      const generation = ++sessionGeneration;
      void stopActiveRun();
      const start = () => generation === sessionGeneration ? runLiveSession({ ...args, generation }) : undefined;
      const pending = liveSessionChain.then(start, start);
      liveSessionChain = pending.catch(() => {});
      return pending;
    };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        sendWs({ type: 'error', message: 'Malformed WebSocket JSON' });
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
        sendWs({ type: 'error', message: 'Invalid WebSocket message' });
        return;
      }
      try {
        if (msg.type === 'start') {
          const scenario = msg.scenario ?? 'chaos_storm';
          const autoFault = booleanField(msg.autoFault, true, 'autoFault');
          const mode = msg.mode ?? (autoFault ? 'scripted' : 'continuous');
          if (!VALID_SCENARIOS.has(scenario)) throw new Error('Invalid scenario');
          if (!['continuous', 'scripted'].includes(mode)) throw new Error('Invalid mode');
          void queueLiveSession({ scenario, mode, autoFault });
          return;
        }
        if (msg.type === 'stop' || msg.type === 'reset') {
          sessionGeneration += 1;
          void gateSessionTransition(stopActiveRun).then(() => {
            sendWs({ type: 'status', phase: 'idle' });
          });
          return;
        }
        if (!activeRun) throw new Error('No active QNX session on this WebSocket');
        if (msg.type === 'chaos') {
          if (!VALID_SCENARIOS.has(msg.fault) && !['kill_motor', 'shm_hijack'].includes(msg.fault)) throw new Error('Invalid hazard fault');
          enqueueAction(activeRun, {
            kind: 'chaos',
            fault: msg.fault,
            autoHazard: booleanField(msg.autoHazard, true, 'autoHazard'),
          });
        } else if (msg.type === 'inject') {
          enqueueAction(activeRun, {
            kind: 'inject',
            payload: sanitizeInjectPayload(msg.payload ?? msg),
            autoHazard: booleanField(msg.autoHazard, true, 'autoHazard'),
          });
        } else if (msg.type === 'hazard') {
          enqueueAction(activeRun, {
            kind: 'hazard',
            distM: finiteField(msg.distM, 38.0, 0, 10000, 'distM'),
            leadSpeedMps: finiteField(msg.leadSpeedMps, 4.0, 0, 100, 'leadSpeedMps'),
          });
        } else if (msg.type === 'road_hazard') {
          const hazardKind = msg.kind ?? 'cone';
          if (typeof hazardKind !== 'string' || !/^[a-z][a-z0-9_-]{0,23}$/.test(hazardKind)) throw new Error('Invalid road hazard kind');
          enqueueAction(activeRun, {
            kind: 'road_hazard',
            laneX: finiteField(msg.laneX, 0, -20, 20, 'laneX'),
            distM: finiteField(msg.distM, 42.0, 0, 10000, 'distM'),
            hazardKind,
          });
        } else if (msg.type === 'user_drive') {
          const active = booleanField(msg.active, false, 'active');
          activeRun.manualDrive = active
            ? {
                active: true,
                throttle: finiteField(msg.throttle, 0, 0, 1, 'throttle'),
                brake: finiteField(msg.brake, 0, 0, 1, 'brake'),
                steer: finiteField(msg.steer, 0, -1, 1, 'steer'),
              }
            : null;
        } else if (msg.type === 'stream_kev') {
          activeRun.kevStreaming = booleanField(msg.enabled, false, 'enabled');
        } else if (msg.type === 'set_evasive') {
          activeRun.evasiveEnabled = booleanField(msg.enabled, false, 'enabled');
        } else if (msg.type === 'pause') {
          activeRun.paused = booleanField(msg.paused, false, 'paused');
        } else {
          throw new Error('Unknown WebSocket message type');
        }
      } catch (err) {
        sendWs({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    });

    const handleSocketEnd = () => {
      sessionGeneration += 1;
      void gateSessionTransition(stopActiveRun);
    };
    ws.on('error', handleSocketEnd);
    ws.on('close', handleSocketEnd);
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      if (ws.readyState === ws.OPEN) ws.ping();
    }
  }, 30000);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  let closePromise = null;
  const close = () => {
    if (closePromise) return closePromise;
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    connector.shutdown();
    closePromise = (async () => {
      await new Promise((resolve, reject) => {
        wss.close((err) => {
          if (err && err.message !== 'The server is not running') reject(err);
          else resolve();
        });
      });
      if (server.listening) {
        const closed = new Promise((resolve, reject) => {
          server.close((err) => err ? reject(err) : resolve());
        });
        server.closeAllConnections();
        await closed;
      }
    })();
    return closePromise;
  };

  const listen = async () => {
    if (server.listening) return server.address();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, opts.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address && typeof address === 'object') opts.port = address.port;
    return address;
  };

  return { server, wss, connector, options: opts, capturesDir, distDir, listen, close };
}

async function main() {
  const bridge = createBridgeServer(parseArgs(process.argv.slice(2)));
  const { connector, options: opts } = bridge;
  if (opts.bootQemu) {
    console.log('[aegis-bridge] Booting disposable QNX 8.0 QEMU guest...');
    await connector.ensureQemuBooted();
    console.log(`[aegis-bridge] QNX 8.0 guest online via serial 127.0.0.1:${opts.qnxPort}`);
  }
  await bridge.listen();
  console.log(`[aegis-bridge] Listening on http://${opts.host}:${opts.port} (serveDist=${opts.serveDist})`);

  let cleaning = false;
  const cleanup = () => {
    if (cleaning) return;
    cleaning = true;
    void bridge.close().then(() => process.exit(0), () => process.exit(1));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

let directEntry = false;
if (process.argv[1]) {
  try {
    directEntry = import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    directEntry = false;
  }
}
if (directEntry) {
  main().catch((err) => {
    console.error('[aegis-bridge] Fatal:', err);
    process.exit(err?.exitCode === 2 ? 2 : 1);
  });
}
