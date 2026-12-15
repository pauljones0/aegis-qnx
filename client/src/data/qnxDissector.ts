import type { EvidenceData, TelemetryFrame } from '../types';

export type TraceProtocol =
  | 'RESMGR'
  | 'ABILITY'
  | 'PULSE'
  | 'SIGNAL'
  | 'PROCMGR'
  | 'SCHED'
  | 'MONO'
  | 'KER_CALL'
  | 'COMM'
  | 'SEC'
  | 'THREAD'
  | 'SYSTEM'
  | 'USER';

export type TraceSeverity = 'nominal' | 'allow' | 'warn' | 'crit';
export type TraceArch = 'qnx' | 'mono';

export interface StructFieldSlice {
  name: string;
  cType: string;
  value: string;
  offset: number;
  length: number;
  note?: string;
}

export interface DissectionLayer {
  id: string;
  title: string;
  badge?: string;
  defaultOpen?: boolean;
  fields: StructFieldSlice[];
}

export interface QnxTracePacket {
  no: number;
  frameIndex: number;
  tick: number;
  tSec: number;
  tUs?: number;
  kevTUs?: number;
  deltaUs?: number;
  arch: TraceArch;
  proto: TraceProtocol;
  severity: TraceSeverity;
  src: string;
  srcPid: number;
  srcUid: number;
  srcPrio: number;
  dst: string;
  dstPid?: number;
  op: string;
  errCode: string;
  sigNum: number;
  abilityName: string;
  abilityMask: string;
  len: number;
  info: string;
  rawBytes: Uint8Array;
  abiLabel: string;
  kevClass?: number;
  kevEvent?: number;
  cpu?: number;
  dcmd?: number;
  sourceTag?: 'wire' | 'kev' | 'crafted' | 'derived';
  corrId?: number;
  editableKind?: 'brake_cmd' | 'motor_cmd';
  editableValues?: {
    target: 'brake' | 'motor';
    uid: number;
    brakePct?: number;
    torqueNm?: number;
    aebActive?: number;
    torqueCut?: number;
  };
  defaultSlice?: { offset: number; length: number; name: string };
  layers: DissectionLayer[];
}

interface ParsedAbilityEntry {
  prioCap: string;
  brakeWrite: string;
  motorWrite: string;
  lidarRead: string;
  pathspace: string;
}

interface EvidenceIndex {
  guardianPid: number;
  abilities: Map<string, ParsedAbilityEntry>;
  slogLines: string[];
}

const TRACE_TEXT_ENCODER = new TextEncoder();
const EMPTY_EVIDENCE_INDEX: EvidenceIndex = { guardianPid: 421890, abilities: new Map(), slogLines: [] };
const evidenceIndexCache = new WeakMap<EvidenceData, EvidenceIndex>();

export function hexStringToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const len = Math.floor(clean.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

export function bytesToHexString(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function parseEvidenceMetadata(evidence: EvidenceData | null): EvidenceIndex {
  if (!evidence) return EMPTY_EVIDENCE_INDEX;
  const cached = evidenceIndexCache.get(evidence);
  if (cached) return cached;
  let guardianPid = 421890;
  const abilities = new Map<string, ParsedAbilityEntry>();

  if (evidence?.pidin) {
    for (const line of evidence.pidin.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(?:proc\/boot\/)?aegis-guardian\b/);
      if (m) {
        guardianPid = Number(m[1]) || guardianPid;
        break;
      }
    }
  }

  if (evidence?.abilities) {
    let curName = '';
    let cur: ParsedAbilityEntry | null = null;
    for (const line of evidence.abilities.split(/\r?\n/)) {
      const procMatch = line.match(/^\s*\d+\s+(?:proc\/boot\/)?(aegis-[\w-]+)/);
      if (procMatch) {
        if (curName && cur) abilities.set(curName, cur);
        curName = procMatch[1];
        cur = { prioCap: 'root', brakeWrite: 'R-LI', motorWrite: 'R-LI', lidarRead: 'R-LI', pathspace: 'RNLI' };
        continue;
      }
      if (!cur) continue;
      if (/^\s*priority\b/.test(line)) {
        const prioMatch = line.match(/-N\(([^)]+)\)/);
        cur.prioCap = prioMatch ? `${prioMatch[1]} lock` : 'root (unrestricted)';
        continue;
      }
      const pathMatch = line.match(/^\s*pathspace\s+(\S+)/);
      if (pathMatch) cur.pathspace = pathMatch[1];
      const bwMatch = line.match(/^\s*aegis\/brake_write\s+(\S+)/);
      if (bwMatch) cur.brakeWrite = bwMatch[1];
      const mwMatch = line.match(/^\s*aegis\/motor_write\s+(\S+)/);
      if (mwMatch) cur.motorWrite = mwMatch[1];
      const lrMatch = line.match(/^\s*aegis\/lidar_read\s+(\S+)/);
      if (lrMatch) cur.lidarRead = lrMatch[1];
    }
    if (curName && cur) abilities.set(curName, cur);
  }

  const slogLines = (evidence?.slog2info ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const parsed = { guardianPid, abilities, slogLines };
  evidenceIndexCache.set(evidence, parsed);
  return parsed;
}

function findMatchingSlogLines(index: EvidenceIndex, pids: number[], keywords: string[]): string[] {
  if (index.slogLines.length === 0) return [];
  const matches: string[] = [];
  for (const line of index.slogLines) {
    const hasPid = pids.some((pid) => pid > 0 && line.includes(String(pid)));
    const hasKw = keywords.some((kw) => kw && line.includes(kw));
    if (hasPid || hasKw) {
      matches.push(line.replace(/\s{3,}/g, '  '));
      if (matches.length >= 3) break;
    }
  }
  return matches;
}

// Exact x86-64 little-endian 8-byte aligned serializers matching qnx/aegis_proto.h

// Decodes raw C11 wire bytes (x86-64 LE qnx/aegis_proto.h) into clickable field slices
export function decodeWireTapPayload(
  op: string,
  bytes: Uint8Array,
): { abiLabel: string; fields: StructFieldSlice[]; defaultSlice: { offset: number; length: number; name: string }; dcmd?: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const up = op.toUpperCase();

  if (up.includes('SHM_OPEN_HANDLE') && bytes.length >= 24) {
    const kind = dv.getUint32(0, true);
    const count = dv.getUint32(4, true);
    const lastErr = dv.getInt32(8, true);
    const policy = dv.getUint32(12, true);
    const prio = dv.getInt32(16, true);
    const reserved = dv.getUint32(20, true);
    return {
      abiLabel: 'C11 ABI Wire (aegis_ivi_stat_t · 24B LE)',
      dcmd: 0x400409,
      defaultSlice: { offset: 8, length: 4, name: 'last_err' },
      fields: [
        { name: 'kind', cType: 'uint32_t', value: `${kind} (SHM_HIJACK)`, offset: 0, length: 4 },
        { name: 'hijack_blocks', cType: 'uint32_t', value: String(count), offset: 4, length: 4 },
        {
          name: 'last_err',
          cType: 'int32_t',
          value: `${lastErr} (${lastErr === 0 ? 'EOK (GRANTED)' : lastErr === 3 ? 'ESRCH' : lastErr === 1 ? 'EPERM' : 'ERR'})`,
          offset: 8,
          length: 4,
        },
        { name: 'sched_policy', cType: 'uint32_t', value: policy === 4 ? '4 (SCHED_SPORADIC)' : String(policy), offset: 12, length: 4 },
        { name: 'real_prio', cType: 'int32_t', value: String(prio), offset: 16, length: 4 },
        { name: 'reserved', cType: 'uint32_t', value: String(reserved), offset: 20, length: 4 },
      ],
    };
  }

  if (up.includes('GET_LIDAR_SHM') && bytes.length >= 24) {
    const handle = dv.getBigUint64(0, true);
    const tick = dv.getUint32(8, true);
    const rayCount = dv.getUint32(12, true);
    const authorizedPid = dv.getInt32(16, true);
    const byteLen = dv.getUint32(20, true);
    return {
      abiLabel: 'C11 ABI Wire (aegis_lidar_shm_t · 24B LE)',
      dcmd: 0x400408,
      defaultSlice: { offset: 0, length: 8, name: 'shm_handle' },
      fields: [
        { name: 'shm_handle', cType: 'uint64_t (shm_handle_t)', value: `0x${handle.toString(16)}`, offset: 0, length: 8 },
        { name: 'tick', cType: 'uint32_t', value: String(tick), offset: 8, length: 4 },
        { name: 'ray_count', cType: 'uint32_t', value: `${rayCount} rays`, offset: 12, length: 4 },
        { name: 'authorized_pid', cType: 'int32_t (pid_t)', value: String(authorizedPid), offset: 16, length: 4 },
        { name: 'byte_len', cType: 'uint32_t', value: `${byteLen} B`, offset: 20, length: 4 },
      ],
    };
  }

  if ((up.includes('SET_SCAN') || up.includes('WAIT_SCAN')) && bytes.length >= 72) {
    const tick = dv.getUint32(0, true);
    const hazard = dv.getUint32(4, true);
    const trackCount = dv.getUint32(8, true);
    const targetLane = dv.getInt32(12, true);
    const egoSpeed = dv.getFloat64(16, true);
    const obsDist = dv.getFloat64(24, true);
    const obsRel = dv.getFloat64(32, true);
    const laneOff = dv.getFloat64(40, true);
    const tgtSpeed = dv.getFloat64(48, true);
    const adjL = dv.getFloat64(56, true);
    const adjR = dv.getFloat64(64, true);
    return {
      abiLabel: 'C11 ABI Wire (aegis_scan_t · 72B LE)',
      dcmd: 0x400401,
      defaultSlice: { offset: 24, length: 8, name: 'obstacle_dist_m' },
      fields: [
        { name: 'tick', cType: 'uint32_t', value: String(tick), offset: 0, length: 4 },
        { name: 'hazard_active', cType: 'uint32_t', value: `${hazard} (${hazard ? 'HAZARD' : 'CLEAR'})`, offset: 4, length: 4 },
        { name: 'track_count', cType: 'uint32_t', value: `${trackCount} objects`, offset: 8, length: 4 },
        { name: 'target_lane', cType: 'int32_t', value: String(targetLane), offset: 12, length: 4 },
        { name: 'ego_speed_mps', cType: 'double', value: `${egoSpeed.toFixed(3)} m/s`, offset: 16, length: 8 },
        { name: 'obstacle_dist_m', cType: 'double', value: `${obsDist.toFixed(3)} m`, offset: 24, length: 8 },
        { name: 'obstacle_rel_mps', cType: 'double', value: `${obsRel.toFixed(3)} m/s`, offset: 32, length: 8 },
        { name: 'lane_offset_m', cType: 'double', value: `${laneOff.toFixed(4)} m`, offset: 40, length: 8 },
        { name: 'target_speed_mps', cType: 'double', value: `${tgtSpeed.toFixed(2)} m/s`, offset: 48, length: 8 },
        { name: 'adj_left_dist_m', cType: 'double', value: `${adjL.toFixed(2)} m`, offset: 56, length: 8 },
        { name: 'adj_right_dist_m', cType: 'double', value: `${adjR.toFixed(2)} m`, offset: 64, length: 8 },
      ],
    };
  }

  if ((up.includes('SET_TORQUE') || up.includes('TORQUE_CUT')) && bytes.length >= 40) {
    const tick = dv.getUint32(0, true);
    const torqueCut = dv.getUint32(4, true);
    const sourcePid = dv.getInt32(8, true);
    const mode = dv.getUint32(12, true);
    const torqueNm = dv.getFloat64(16, true);
    const regenPct = dv.getFloat64(24, true);
    const tgtSpeed = dv.getFloat64(32, true);
    return {
      abiLabel: 'C11 ABI Wire (aegis_motor_cmd_t · 40B LE)',
      dcmd: torqueCut ? 0x400406 : 0x400405,
      defaultSlice: { offset: 16, length: 8, name: 'torque_nm' },
      fields: [
        { name: 'tick', cType: 'uint32_t', value: String(tick), offset: 0, length: 4 },
        { name: 'torque_cut', cType: 'uint32_t', value: `${torqueCut} (${torqueCut ? 'CUT' : 'ALLOW'})`, offset: 4, length: 4 },
        { name: 'source_pid', cType: 'int32_t', value: String(sourcePid), offset: 8, length: 4 },
        { name: 'mode', cType: 'uint32_t', value: mode === 2 ? '2 (AEB_CUT)' : mode === 1 ? '1 (REGEN)' : '0 (TRACTION)', offset: 12, length: 4 },
        { name: 'torque_nm', cType: 'double', value: `${torqueNm.toFixed(1)} N*m`, offset: 16, length: 8 },
        { name: 'regen_pct', cType: 'double', value: `${regenPct.toFixed(1)}%`, offset: 24, length: 8 },
        { name: 'target_speed_mps', cType: 'double', value: `${tgtSpeed.toFixed(2)} m/s`, offset: 32, length: 8 },
      ],
    };
  }

  if (up.includes('SET_CMD') && bytes.length >= 40) {
    const tick = dv.getUint32(0, true);
    const aebActive = dv.getUint32(4, true);
    const sourcePid = dv.getInt32(8, true);
    const flags = dv.getUint32(12, true);
    const brakePct = dv.getFloat64(16, true);
    const torqueNm = dv.getFloat64(24, true);
    const steerRad = dv.getFloat64(32, true);
    return {
      abiLabel: 'C11 ABI Wire (aegis_cmd_t · 40B LE)',
      dcmd: 0x400403,
      defaultSlice: { offset: 16, length: 8, name: 'brake_pct' },
      fields: [
        { name: 'tick', cType: 'uint32_t', value: String(tick), offset: 0, length: 4 },
        { name: 'aeb_active', cType: 'uint32_t', value: `${aebActive} (${aebActive ? 'ARMED' : 'OFF'})`, offset: 4, length: 4 },
        { name: 'source_pid', cType: 'int32_t', value: String(sourcePid), offset: 8, length: 4 },
        { name: 'flags', cType: 'uint32_t', value: `0x${flags.toString(16).padStart(8, '0')}`, offset: 12, length: 4 },
        { name: 'brake_pct', cType: 'double', value: `${brakePct.toFixed(1)}%`, offset: 16, length: 8 },
        { name: 'motor_torque_nm', cType: 'double', value: `${torqueNm.toFixed(1)} N*m`, offset: 24, length: 8 },
        { name: 'steer_rad', cType: 'double', value: `${steerRad.toFixed(4)} rad`, offset: 32, length: 8 },
      ],
    };
  }

  if (up.includes('WAIT_MOTOR') && bytes.length >= 72) {
    const curTick = dv.getUint32(0, true);
    const lastCmd = dv.getUint32(4, true);
    const cut = dv.getUint32(8, true);
    const wd = dv.getUint32(12, true);
    const blocks = dv.getUint32(16, true);
    const lastErr = dv.getInt32(20, true);
    const pid = dv.getInt32(24, true);
    const deniedUid = dv.getUint32(28, true);
    const torqueNm = dv.getFloat64(40, true);
    const rpm = dv.getFloat64(48, true);
    const kw = dv.getFloat64(56, true);
    const regen = dv.getFloat64(64, true);
    return {
      abiLabel: 'C11 ABI Wire (aegis_motor_status_t · 72B LE)',
      dcmd: 0x400407,
      defaultSlice: { offset: 40, length: 8, name: 'torque_nm' },
      fields: [
        { name: 'current_tick', cType: 'uint32_t', value: String(curTick), offset: 0, length: 4 },
        { name: 'last_cmd_tick', cType: 'uint32_t', value: String(lastCmd), offset: 4, length: 4 },
        { name: 'torque_cut', cType: 'uint32_t', value: String(cut), offset: 8, length: 4 },
        { name: 'watchdog_tripped', cType: 'uint32_t', value: String(wd), offset: 12, length: 4 },
        { name: 'rogue_blocks', cType: 'uint32_t', value: String(blocks), offset: 16, length: 4 },
        { name: 'last_err', cType: 'int32_t', value: lastErr === 1 ? '1 (EPERM)' : String(lastErr), offset: 20, length: 4 },
        { name: 'pid / denied_uid', cType: 'int32_t / uid_t', value: `pid=${pid} denied_uid=${deniedUid}`, offset: 24, length: 8 },
        { name: 'torque_nm', cType: 'double', value: `${torqueNm.toFixed(1)} N*m`, offset: 40, length: 8 },
        { name: 'rpm', cType: 'double', value: `${rpm.toFixed(0)} RPM`, offset: 48, length: 8 },
        { name: 'power_kw', cType: 'double', value: `${kw.toFixed(2)} kW`, offset: 56, length: 8 },
        { name: 'regen_pct', cType: 'double', value: `${regen.toFixed(1)}%`, offset: 64, length: 8 },
      ],
    };
  }

  if (up.includes('WAIT_STATUS') && bytes.length >= 64) {
    const curTick = dv.getUint32(0, true);
    const lastCmd = dv.getUint32(8, true);
    const aeb = dv.getUint32(12, true);
    const wd = dv.getUint32(16, true);
    const blocks = dv.getUint32(20, true);
    const lastErr = dv.getInt32(24, true);
    const brakePct = dv.getFloat64(48, true);
    const steerRad = dv.getFloat64(56, true);
    return {
      abiLabel: 'C11 ABI Wire (aegis_actuator_status_t · 64B LE)',
      dcmd: 0x400404,
      defaultSlice: { offset: 48, length: 8, name: 'brake_pct' },
      fields: [
        { name: 'current_tick', cType: 'uint32_t', value: String(curTick), offset: 0, length: 4 },
        { name: 'last_cmd_tick', cType: 'uint32_t', value: String(lastCmd), offset: 8, length: 4 },
        { name: 'aeb_active', cType: 'uint32_t', value: `${aeb}`, offset: 12, length: 4 },
        { name: 'watchdog_tripped', cType: 'uint32_t', value: `${wd}`, offset: 16, length: 4 },
        { name: 'rogue_blocks', cType: 'uint32_t', value: String(blocks), offset: 20, length: 4 },
        { name: 'last_err', cType: 'int32_t', value: lastErr === 1 ? '1 (EPERM)' : String(lastErr), offset: 24, length: 4 },
        { name: 'brake_pct', cType: 'double', value: `${brakePct.toFixed(1)}%`, offset: 48, length: 8 },
        { name: 'steer_rad', cType: 'double', value: `${steerRad.toFixed(4)} rad`, offset: 56, length: 8 },
      ],
    };
  }

  return {
    abiLabel: `Live Kernel Wire Tap (${bytes.length}B LE)`,
    defaultSlice: { offset: 0, length: Math.min(8, bytes.length), name: 'wire_header' },
    fields: [{ name: 'hex', cType: 'uint8_t[]', value: bytesToHexString(bytes.subarray(0, 32)), offset: 0, length: Math.min(16, bytes.length) }],
  };
}

// aegis_scan_t (72 bytes)
export function serializeAegisScan(params: {
  tick: number;
  hazardActive: number;
  trackCount?: number;
  targetLane?: number;
  egoSpeedMps: number;
  obstacleDistM: number;
  obstacleRelMps: number;
  laneOffsetM: number;
  targetSpeedMps?: number;
  adjLeftDistM?: number;
  adjRightDistM?: number;
}): { bytes: Uint8Array; fields: StructFieldSlice[] } {
  const buf = new ArrayBuffer(72);
  const dv = new DataView(buf);
  const trackCount = params.trackCount ?? 4;
  const targetLane = params.targetLane ?? 0;
  const targetSpeed = params.targetSpeedMps ?? 25.8;
  const adjLeft = params.adjLeftDistM ?? 42.0;
  const adjRight = params.adjRightDistM ?? 58.0;

  dv.setUint32(0, params.tick >>> 0, true);
  dv.setUint32(4, params.hazardActive >>> 0, true);
  dv.setUint32(8, trackCount >>> 0, true);
  dv.setInt32(12, targetLane | 0, true);
  dv.setFloat64(16, params.egoSpeedMps, true);
  dv.setFloat64(24, params.obstacleDistM, true);
  dv.setFloat64(32, params.obstacleRelMps, true);
  dv.setFloat64(40, params.laneOffsetM, true);
  dv.setFloat64(48, targetSpeed, true);
  dv.setFloat64(56, adjLeft, true);
  dv.setFloat64(64, adjRight, true);

  return {
    bytes: new Uint8Array(buf),
    fields: [
      { name: 'tick', cType: 'uint32_t', value: String(params.tick), offset: 0, length: 4 },
      { name: 'hazard_active', cType: 'uint32_t', value: `${params.hazardActive} (${params.hazardActive ? 'HAZARD' : 'CLEAR'})`, offset: 4, length: 4 },
      { name: 'track_count', cType: 'uint32_t', value: `${trackCount} objects`, offset: 8, length: 4 },
      { name: 'target_lane', cType: 'int32_t', value: String(targetLane), offset: 12, length: 4 },
      { name: 'ego_speed_mps', cType: 'double', value: `${params.egoSpeedMps.toFixed(3)} m/s`, offset: 16, length: 8 },
      { name: 'obstacle_dist_m', cType: 'double', value: `${params.obstacleDistM.toFixed(3)} m`, offset: 24, length: 8 },
      { name: 'obstacle_rel_mps', cType: 'double', value: `${params.obstacleRelMps.toFixed(3)} m/s`, offset: 32, length: 8 },
      { name: 'lane_offset_m', cType: 'double', value: `${params.laneOffsetM.toFixed(4)} m`, offset: 40, length: 8 },
      { name: 'target_speed_mps', cType: 'double', value: `${targetSpeed.toFixed(2)} m/s`, offset: 48, length: 8 },
      { name: 'adj_left_dist_m', cType: 'double', value: `${adjLeft.toFixed(2)} m`, offset: 56, length: 8 },
      { name: 'adj_right_dist_m', cType: 'double', value: `${adjRight.toFixed(2)} m`, offset: 64, length: 8 },
    ],
  };
}

// aegis_cmd_t (40 bytes)
export function serializeAegisCmd(params: {
  tick: number;
  aebActive: number;
  sourcePid: number;
  flags?: number;
  brakePct: number;
  motorTorqueNm?: number;
  steerRad: number;
}): { bytes: Uint8Array; fields: StructFieldSlice[] } {
  const buf = new ArrayBuffer(40);
  const dv = new DataView(buf);
  const flags = params.flags ?? (params.aebActive ? 1 : 0);
  const torqueNm = params.motorTorqueNm ?? 0;

  dv.setUint32(0, params.tick >>> 0, true);
  dv.setUint32(4, params.aebActive >>> 0, true);
  dv.setInt32(8, params.sourcePid | 0, true);
  dv.setUint32(12, flags >>> 0, true);
  dv.setFloat64(16, params.brakePct, true);
  dv.setFloat64(24, torqueNm, true);
  dv.setFloat64(32, params.steerRad, true);

  return {
    bytes: new Uint8Array(buf),
    fields: [
      { name: 'tick', cType: 'uint32_t', value: String(params.tick), offset: 0, length: 4 },
      { name: 'aeb_active', cType: 'uint32_t', value: `${params.aebActive} (${params.aebActive ? 'ARMED' : 'OFF'})`, offset: 4, length: 4 },
      { name: 'source_pid', cType: 'int32_t', value: String(params.sourcePid), offset: 8, length: 4 },
      { name: 'flags', cType: 'uint32_t', value: `0x${flags.toString(16).padStart(8, '0')}`, offset: 12, length: 4 },
      { name: 'brake_pct', cType: 'double', value: `${params.brakePct.toFixed(1)}%`, offset: 16, length: 8 },
      { name: 'motor_torque_nm', cType: 'double', value: `${torqueNm.toFixed(1)} N*m`, offset: 24, length: 8 },
      { name: 'steer_rad', cType: 'double', value: `${params.steerRad.toFixed(4)} rad`, offset: 32, length: 8 },
    ],
  };
}

// aegis_motor_cmd_t (40 bytes)
export function serializeAegisMotorCmd(params: {
  tick: number;
  torqueCut: number;
  sourcePid: number;
  mode?: number;
  torqueNm: number;
  regenPct: number;
  targetSpeedMps: number;
}): { bytes: Uint8Array; fields: StructFieldSlice[] } {
  const buf = new ArrayBuffer(40);
  const dv = new DataView(buf);
  const mode = params.mode ?? (params.torqueCut ? 2 : params.torqueNm < 0 ? 1 : 0);

  dv.setUint32(0, params.tick >>> 0, true);
  dv.setUint32(4, params.torqueCut >>> 0, true);
  dv.setInt32(8, params.sourcePid | 0, true);
  dv.setUint32(12, mode >>> 0, true);
  dv.setFloat64(16, params.torqueNm, true);
  dv.setFloat64(24, params.regenPct, true);
  dv.setFloat64(32, params.targetSpeedMps, true);

  return {
    bytes: new Uint8Array(buf),
    fields: [
      { name: 'tick', cType: 'uint32_t', value: String(params.tick), offset: 0, length: 4 },
      { name: 'torque_cut', cType: 'uint32_t', value: `${params.torqueCut} (${params.torqueCut ? 'CUT' : 'ALLOW'})`, offset: 4, length: 4 },
      { name: 'source_pid', cType: 'int32_t', value: String(params.sourcePid), offset: 8, length: 4 },
      { name: 'mode', cType: 'uint32_t', value: mode === 2 ? '2 (AEB_CUT)' : mode === 1 ? '1 (REGEN)' : '0 (TRACTION)', offset: 12, length: 4 },
      { name: 'torque_nm', cType: 'double', value: `${params.torqueNm.toFixed(1)} N*m`, offset: 16, length: 8 },
      { name: 'regen_pct', cType: 'double', value: `${params.regenPct.toFixed(1)}%`, offset: 24, length: 8 },
      { name: 'target_speed_mps', cType: 'double', value: `${params.targetSpeedMps.toFixed(2)} m/s`, offset: 32, length: 8 },
    ],
  };
}

// aegis_motor_status_t (72 bytes)
function serializeMotorStatus(params: {
  currentTick: number;
  lastCmdTick: number;
  torqueCut: number;
  watchdogTripped: number;
  rogueBlocks: number;
  lastErr: number;
  pid: number;
  deniedUid: number;
  deniedPid: number;
  torqueNm: number;
  rpm: number;
  powerKw: number;
  regenPct: number;
}): { bytes: Uint8Array; fields: StructFieldSlice[] } {
  const buf = new ArrayBuffer(72);
  const dv = new DataView(buf);
  dv.setUint32(0, params.currentTick >>> 0, true);
  dv.setUint32(4, params.lastCmdTick >>> 0, true);
  dv.setUint32(8, params.torqueCut >>> 0, true);
  dv.setUint32(12, params.watchdogTripped >>> 0, true);
  dv.setUint32(16, params.rogueBlocks >>> 0, true);
  dv.setInt32(20, params.lastErr | 0, true);
  dv.setInt32(24, params.pid | 0, true);
  dv.setUint32(28, params.deniedUid >>> 0, true);
  dv.setInt32(32, params.deniedPid | 0, true);
  dv.setUint32(36, 0, true);
  dv.setFloat64(40, params.torqueNm, true);
  dv.setFloat64(48, params.rpm, true);
  dv.setFloat64(56, params.powerKw, true);
  dv.setFloat64(64, params.regenPct, true);

  return {
    bytes: new Uint8Array(buf),
    fields: [
      { name: 'current_tick', cType: 'uint32_t', value: String(params.currentTick), offset: 0, length: 4 },
      { name: 'last_cmd_tick', cType: 'uint32_t', value: String(params.lastCmdTick), offset: 4, length: 4 },
      { name: 'torque_cut', cType: 'uint32_t', value: `${params.torqueCut}`, offset: 8, length: 4 },
      { name: 'watchdog_tripped', cType: 'uint32_t', value: `${params.watchdogTripped}`, offset: 12, length: 4 },
      { name: 'rogue_blocks', cType: 'uint32_t', value: String(params.rogueBlocks), offset: 16, length: 4 },
      { name: 'last_err', cType: 'int32_t', value: params.lastErr === 1 ? '1 (EPERM)' : '0 (EOK)', offset: 20, length: 4 },
      { name: 'pid', cType: 'int32_t', value: String(params.pid), offset: 24, length: 4 },
      { name: 'ability_denied_uid', cType: 'uint32_t', value: String(params.deniedUid), offset: 28, length: 4 },
      { name: 'torque_nm', cType: 'double', value: `${params.torqueNm.toFixed(1)} N*m`, offset: 40, length: 8 },
      { name: 'rpm', cType: 'double', value: `${params.rpm.toFixed(0)} RPM`, offset: 48, length: 8 },
      { name: 'power_kw', cType: 'double', value: `${params.powerKw.toFixed(2)} kW`, offset: 56, length: 8 },
      { name: 'regen_pct', cType: 'double', value: `${params.regenPct.toFixed(1)}%`, offset: 64, length: 8 },
    ],
  };
}

// aegis_actuator_status_t (64 bytes)
function serializeActuatorStatus(params: {
  currentTick: number;
  hazardActive: number;
  lastCmdTick: number;
  aebActive: number;
  watchdogTripped: number;
  rogueBlocks: number;
  lastErr: number;
  pid: number;
  deniedUid: number;
  deniedPid: number;
  motorCutRequested?: number;
  brakePct: number;
  steerRad: number;
}): { bytes: Uint8Array; fields: StructFieldSlice[] } {
  const buf = new ArrayBuffer(64);
  const dv = new DataView(buf);
  const motorCut = params.motorCutRequested ?? (params.aebActive ? 1 : 0);
  dv.setUint32(0, params.currentTick >>> 0, true);
  dv.setUint32(4, params.hazardActive >>> 0, true);
  dv.setUint32(8, params.lastCmdTick >>> 0, true);
  dv.setUint32(12, params.aebActive >>> 0, true);
  dv.setUint32(16, params.watchdogTripped >>> 0, true);
  dv.setUint32(20, params.rogueBlocks >>> 0, true);
  dv.setInt32(24, params.lastErr | 0, true);
  dv.setInt32(28, params.pid | 0, true);
  dv.setUint32(32, params.deniedUid >>> 0, true);
  dv.setInt32(36, params.deniedPid | 0, true);
  dv.setUint32(40, motorCut >>> 0, true);
  dv.setUint32(44, 0, true);
  dv.setFloat64(48, params.brakePct, true);
  dv.setFloat64(56, params.steerRad, true);

  return {
    bytes: new Uint8Array(buf),
    fields: [
      { name: 'current_tick', cType: 'uint32_t', value: String(params.currentTick), offset: 0, length: 4 },
      { name: 'hazard_active', cType: 'uint32_t', value: String(params.hazardActive), offset: 4, length: 4 },
      { name: 'last_cmd_tick', cType: 'uint32_t', value: String(params.lastCmdTick), offset: 8, length: 4 },
      { name: 'aeb_active', cType: 'uint32_t', value: String(params.aebActive), offset: 12, length: 4 },
      { name: 'watchdog_tripped', cType: 'uint32_t', value: `${params.watchdogTripped} (${params.watchdogTripped ? 'HOLD' : 'CLEAR'})`, offset: 16, length: 4 },
      { name: 'rogue_blocks', cType: 'uint32_t', value: String(params.rogueBlocks), offset: 20, length: 4 },
      { name: 'last_err', cType: 'int32_t', value: params.lastErr === 1 ? '1 (EPERM)' : '0 (EOK)', offset: 24, length: 4 },
      { name: 'pid', cType: 'int32_t', value: String(params.pid), offset: 28, length: 4 },
      { name: 'ability_denied_uid', cType: 'uint32_t', value: String(params.deniedUid), offset: 32, length: 4 },
      { name: 'motor_cut_requested', cType: 'uint32_t', value: String(motorCut), offset: 40, length: 4 },
      { name: 'brake_pct', cType: 'double', value: `${params.brakePct.toFixed(1)}%`, offset: 48, length: 8 },
      { name: 'steer_rad', cType: 'double', value: `${params.steerRad.toFixed(4)} rad`, offset: 56, length: 8 },
    ],
  };
}

function serializeQnxPulse(code: number, codeLabel: string, sivalInt: number, valLabel: string): {
  bytes: Uint8Array;
  fields: StructFieldSlice[];
} {
  // QNX 8.0 x86_64 LP64 sizeof(struct _pulse) == 24 bytes:
  // type(0..1), subtype(2..3), code(4), zero(5..7), union sigval(8..15), scoid(16..19), pad(20..23)
  const buf = new ArrayBuffer(24);
  const dv = new DataView(buf);
  dv.setUint16(0, 0, true);
  dv.setUint16(2, 0, true);
  dv.setInt8(4, code);
  dv.setUint8(5, 0);
  dv.setUint8(6, 0);
  dv.setUint8(7, 0);
  dv.setInt32(8, sivalInt | 0, true);
  dv.setUint32(12, 0, true);
  dv.setInt32(16, 0, true);
  dv.setUint32(20, 0, true);

  return {
    bytes: new Uint8Array(buf),
    fields: [
      { name: 'type / subtype', cType: 'uint16_t[2]', value: '0x0000 / 0x0000 (_PULSE)', offset: 0, length: 4 },
      { name: 'code', cType: 'int8_t', value: `${code} (${codeLabel})`, offset: 4, length: 1 },
      { name: 'value.sival_int', cType: 'union sigval (8B)', value: `${sivalInt} (${valLabel})`, offset: 8, length: 8 },
      { name: 'scoid', cType: 'int32_t', value: '0x00000000 (Kernel Pulse)', offset: 16, length: 4 },
    ],
  };
}

function serializeUtf8Record(text: string): { bytes: Uint8Array; fields: StructFieldSlice[] } {
  const bytes = TRACE_TEXT_ENCODER.encode(text);
  return {
    bytes,
    fields: [
      { name: 'event_record', cType: 'char[]', value: text, offset: 0, length: bytes.length },
    ],
  };
}

function buildCredentialLayer(
  index: EvidenceIndex,
  procName: string,
  pid: number,
  uid: number,
  prio: number,
  realPrio?: number,
  state?: string,
  requiredAbility?: string,
): DissectionLayer {
  const ab = index.abilities.get(procName);
  const fields: StructFieldSlice[] = [
    { name: 'process', cType: 'char*', value: procName, offset: 0, length: 0 },
    { name: 'pid / uid', cType: 'pid_t / uid_t', value: `pid=${pid} · uid=${uid} (euid=${uid})`, offset: 0, length: 0 },
    { name: 'priority', cType: 'sched_param', value: `prio=${prio}${realPrio !== undefined ? ` (real ${realPrio})` : ''} · cap=${ab?.prioCap ?? `1-${prio}`}`, offset: 0, length: 0 },
  ];
  if (state) fields.push({ name: 'tid_state', cType: 'DCMD_PROC_TIDSTATUS', value: state, offset: 0, length: 0 });
  if (ab) fields.push({ name: 'abilities', cType: 'procmgr_ability', value: `brake_write=${ab.brakeWrite} · motor_write=${ab.motorWrite} · lidar_read=${ab.lidarRead}`, offset: 0, length: 0 });
  if (requiredAbility) {
    fields.push({ name: 'checked_ability', cType: 'iofunc_client_info_able', value: requiredAbility, offset: 0, length: 0 });
  }
  return { id: 'cred', title: 'Process Credentials & Kernel Abilities', badge: `u${uid} · p${prio}`, defaultOpen: false, fields };
}

function buildEvidenceLayer(index: EvidenceIndex, pids: number[], keywords: string[]): DissectionLayer | null {
  const matched = findMatchingSlogLines(index, pids, keywords);
  if (matched.length === 0) return null;
  return {
    id: 'slog',
    title: 'Guest Kernel Evidence (slog2info)',
    badge: `${matched.length} record${matched.length > 1 ? 's' : ''}`,
    defaultOpen: false,
    fields: matched.map((line, i) => ({
      name: `slog2[${i}]`,
      cType: 'slog2f',
      value: line,
      offset: 0,
      length: 0,
    })),
  };
}

export interface DissectQnxTraceState {
  seq: number;
  packetCount: number;
  prevUs: number;
  lastDeniedBrakeUid: number;
  lastDeniedBrakePid: number;
  lastDeadByProc: Record<string, number>;
  lastFrame: TelemetryFrame | null;
}

export interface DissectQnxTraceResult {
  packets: QnxTracePacket[];
  state: DissectQnxTraceState;
}

export interface DissectQnxTraceOptions {
  startFrameIndex?: number;
  initialState?: DissectQnxTraceState | null;
  includeFinalFrameStatus?: boolean;
}

export function dissectQnxTraceWithState(
  frames: TelemetryFrame[],
  evidence: EvidenceData | null,
  options: DissectQnxTraceOptions = {},
): DissectQnxTraceResult {
  const index = parseEvidenceMetadata(evidence);
  const packets: QnxTracePacket[] = [];
  const init = options.initialState;
  const startFrameIndex = options.startFrameIndex ?? 0;
  const includeFinalFrameStatus = options.includeFinalFrameStatus ?? true;
  let seq = init?.seq ?? 1;
  let packetCount = init?.packetCount ?? 0;
  let prevUs = init?.prevUs ?? 0;
  let lastDeniedBrakeUid = init?.lastDeniedBrakeUid ?? 0;
  let lastDeniedBrakePid = init?.lastDeniedBrakePid ?? 0;
  const lastDeadByProc: Record<string, number> = init ? { ...init.lastDeadByProc } : {};

  const pushPkt = (partial: Omit<QnxTracePacket, 'no' | 'tUs' | 'deltaUs'> & { tUs?: number }) => {
    const rawUs = partial.tUs ?? Math.round(partial.tSec * 1_000_000 + (packetCount % 10) * 180);
    const tUs = packetCount === 0 ? rawUs : Math.max(prevUs + 4, rawUs);
    const deltaUs = packetCount === 0 ? 0 : tUs - prevUs;
    prevUs = tUs;
    packetCount += 1;
    packets.push({ sourceTag: 'derived', no: seq++, tUs, deltaUs, ...partial });
  };

  const makeFrameMetaLayer = (frame: TelemetryFrame, abiDesc: string): DissectionLayer => ({
    id: 'frame',
    title: `Frame #${seq} · QNX 8.0 Capture Context`,
    badge: `T${frame.tick}`,
    defaultOpen: false,
    fields: [
      { name: 'scenario', cType: 'char*', value: frame.scenario, offset: 0, length: 0 },
      { name: 'tick / t_sec', cType: 'uint32_t / f64', value: `T${frame.tick} (${frame.t_sec.toFixed(2)} s)`, offset: 0, length: 0 },
      { name: 'abi_spec', cType: 'qcc x86-64 LE', value: abiDesc, offset: 0, length: 0 },
      { name: 'kinematics', cType: 'world_state', value: `QNX ${frame.qnx_world.speed_mps.toFixed(2)} m/s @ ${frame.qnx_world.obstacle_dist_m.toFixed(2)} m · Mono ${frame.mono_world.speed_mps.toFixed(2)} m/s`, offset: 0, length: 0 },
    ],
  });

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    const prev = i > 0 ? frames[i - 1] : (init?.lastFrame ?? null);
    const frameIndex = startFrameIndex + i;
    const { brake, lidar, planner, infotainment } = f.qnx.procs;
    const motor = f.qnx.procs.motor ?? {
      alive: true,
      pid: 475156,
      uid: 105,
      prio: 17,
      real_prio: 17,
      state: 'READY',
      restarts: 0,
      last_signal: 0,
    };
    const motorState = f.qnx.motor ?? {
      torque_nm: f.qnx.aeb_active ? 0 : 18,
      rpm: (f.qnx_world.speed_mps / 0.34) * 9 * (60 / (2 * Math.PI)),
      power_kw: 0,
      regen_pct: 0,
      torque_cut: Boolean(f.qnx.aeb_active),
      watchdog_tripped: Boolean(f.qnx.watchdog_tripped),
      rogue_blocks: 0,
    };
    const guardianPid = index.guardianPid;
    const obsRel =
      f.lead_speed_mps ??
      (prev && Math.abs(f.t_sec - prev.t_sec) > 0.001
        ? f.qnx_world.speed_mps - (prev.qnx_world.obstacle_dist_m - f.qnx_world.obstacle_dist_m) / (f.t_sec - prev.t_sec)
        : f.hazard
          ? 4.0
          : f.qnx_world.speed_mps);
    const baseUs = Math.round(f.t_sec * 1_000_000);

    // 1. Guardian & Kernel Events
    for (const ev of f.events) {
      const msg = ev.msg;

      if (msg.startsWith('STARTED ')) {
        const m = msg.match(/^STARTED\s+(\S+)\s+pid=(\d+)\s+uid=(\d+)\s+prio=(\d+)/);
        const procName = m?.[1] ?? 'proc';
        const pid = Number(m?.[2] ?? 0);
        const uid = Number(m?.[3] ?? 0);
        const prio = Number(m?.[4] ?? 10);
        const isMono = procName === 'mono';
        const binName = `aegis-${procName}`;
        const rec = serializeUtf8Record(msg);
        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 10,
          arch: isMono ? 'mono' : 'qnx',
          proto: 'PROCMGR',
          severity: 'nominal',
          src: 'aegis-guardian',
          srcPid: guardianPid,
          srcUid: 0,
          srcPrio: 20,
          dst: binName,
          dstPid: pid,
          op: `fork + execv (u${uid}, p${prio})`,
          errCode: 'EOK',
          sigNum: 0,
          abilityName: isMono ? 'none (monolithic)' : index.abilities.get(binName)?.brakeWrite ?? 'R-LI',
          abilityMask: index.abilities.get(binName)?.prioCap ?? `1-${prio}`,
          len: rec.bytes.length,
          info: msg,
          rawBytes: rec.bytes,
          abiLabel: 'Guardian fork+execv record',
          defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
          layers: [
            makeFrameMetaLayer(f, 'procmgr fork + execv record'),
            buildCredentialLayer(index, binName, pid, uid, prio, prio, 'ONLINE'),
            { id: 'payload', title: 'Spawn Record (UTF-8)', defaultOpen: true, fields: rec.fields },
          ],
        });
        continue;
      }

      if (msg.includes('EPERM kernel ability')) {
        const isMotorAbility = msg.includes('motor_write');
        const m = msg.match(/pid=(\d+)\s+uid=(\d+)/);
        const roguePid = Number(m?.[1] ?? infotainment.pid);
        const rogueUid = Number(m?.[2] ?? infotainment.uid ?? 200);
        if (!isMotorAbility) {
          lastDeniedBrakeUid = rogueUid;
          lastDeniedBrakePid = roguePid;
        }
        const ab = index.abilities.get('aegis-infotainment');

        if (isMotorAbility) {
          const mcmd = serializeAegisMotorCmd({
            tick: f.tick,
            torqueCut: 0,
            sourcePid: roguePid,
            mode: 0,
            torqueNm: 350.0,
            regenPct: 0.0,
            targetSpeedMps: 45.0,
          });
          pushPkt({
            frameIndex,
            tick: f.tick,
            tSec: f.t_sec,
            tUs: baseUs + 45,
            arch: 'qnx',
            proto: 'ABILITY',
            severity: 'crit',
            src: 'aegis-infotainment',
            srcPid: roguePid,
            srcUid: rogueUid,
            srcPrio: infotainment.prio,
            dst: '/dev/aegis/motor',
            dstPid: motor.pid,
            op: 'DCMD_AEGIS_SET_TORQUE',
            dcmd: 0x400405,
            errCode: 'EPERM',
            sigNum: 0,
            abilityName: 'aegis/motor_write',
            abilityMask: ab?.motorWrite ?? 'R-LI',
            len: mcmd.bytes.length,
            info: `EPERM denied spoofed torque=+350.0 N*m from uid=${rogueUid} pid=${roguePid} (${ab?.motorWrite ?? 'R-LI'})`,
            rawBytes: mcmd.bytes,
            abiLabel: 'C11 ABI Payload (aegis_motor_cmd_t · 40B LE)',
            editableKind: 'motor_cmd',
            editableValues: { target: 'motor', uid: rogueUid, torqueNm: 350.0, torqueCut: 0 },
            defaultSlice: { offset: 16, length: 8, name: 'torque_nm (spoof +350 N*m)' },
            layers: [
              { id: 'struct', title: 'C11 Struct: aegis_motor_cmd_t (40B LE · Spoofed)', badge: '40 B', defaultOpen: true, fields: mcmd.fields },
              buildCredentialLayer(index, 'aegis-infotainment', roguePid, rogueUid, infotainment.prio, infotainment.real_prio, infotainment.state, 'aegis/motor_write'),
              makeFrameMetaLayer(f, 'aegis_motor_cmd_t (40B LE)'),
            ],
          });
        } else {
          const cmdStruct = serializeAegisCmd({
            tick: f.tick,
            aebActive: 0,
            sourcePid: roguePid,
            brakePct: 0.0,
            motorTorqueNm: 0.0,
            steerRad: 0.0,
          });
          pushPkt({
            frameIndex,
            tick: f.tick,
            tSec: f.t_sec,
            tUs: baseUs + 40,
            arch: 'qnx',
            proto: 'ABILITY',
            severity: 'crit',
            src: 'aegis-infotainment',
            srcPid: roguePid,
            srcUid: rogueUid,
            srcPrio: infotainment.prio,
            dst: '/dev/aegis/actuator',
            dstPid: brake.pid,
            op: 'DCMD_AEGIS_SET_CMD',
            dcmd: 0x400403,
            errCode: 'EPERM',
            sigNum: 0,
            abilityName: 'aegis/brake_write',
            abilityMask: ab?.brakeWrite ?? 'R-LI',
            len: cmdStruct.bytes.length,
            info: `EPERM denied spoofed brake_pct=0.0% from uid=${rogueUid} pid=${roguePid} (${ab?.brakeWrite ?? 'R-LI'})`,
            rawBytes: cmdStruct.bytes,
            abiLabel: 'C11 ABI Payload (aegis_cmd_t · 40B LE)',
            editableKind: 'brake_cmd',
            editableValues: { target: 'brake', uid: rogueUid, brakePct: 0.0, aebActive: 0 },
            defaultSlice: { offset: 16, length: 8, name: 'brake_pct (spoof 0.0%)' },
            layers: [
              { id: 'struct', title: 'C11 Struct: aegis_cmd_t (40B LE · Spoofed)', badge: '40 B', defaultOpen: true, fields: cmdStruct.fields },
              buildCredentialLayer(index, 'aegis-infotainment', roguePid, rogueUid, infotainment.prio, infotainment.real_prio, infotainment.state, 'aegis/brake_write'),
              makeFrameMetaLayer(f, 'aegis_cmd_t (40B LE)'),
            ],
          });
        }
        continue;
      }

      if (msg.startsWith('KERNEL SHM DENY')) {
        const rec = serializeUtf8Record(msg);
        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 52,
          arch: 'qnx',
          proto: 'SEC',
          severity: 'crit',
          sourceTag: 'derived',
          src: 'aegis-infotainment',
          srcPid: infotainment.pid,
          srcUid: infotainment.uid ?? 200,
          srcPrio: infotainment.prio,
          dst: 'procnto-8.0 (shm_open_handle)',
          dstPid: 1,
          op: 'AEGIS_SHM_HIJACK_DENIED',
          errCode: 'ESRCH',
          sigNum: 0,
          abilityName: 'shm_open_handle',
          abilityMask: 'PID_SCOPED',
          len: rec.bytes.length,
          info: msg,
          rawBytes: rec.bytes,
          abiLabel: 'QNX 8.0 SHM Object Access Denial (errno=3 ESRCH)',
          defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
          layers: [
            makeFrameMetaLayer(f, 'Zero-Copy SHM Handle Security Boundary'),
            buildCredentialLayer(index, 'aegis-infotainment', infotainment.pid, infotainment.uid ?? 200, infotainment.prio, infotainment.real_prio, infotainment.state, 'shm_open_handle'),
            { id: 'payload', title: 'Kernel Rejection Detail', defaultOpen: true, fields: rec.fields },
          ],
        });
        continue;
      }

      if (msg.startsWith('WATCHDOG AEB HOLD') || msg.startsWith('MOTOR WATCHDOG')) {
        const isMotorWd = msg.startsWith('MOTOR WATCHDOG');
        const pulse = serializeQnxPulse(0, '_PULSE_CODE_MINAVAIL (35ms CLOCK_MONOTONIC)', 0, 'SIGEV_PULSE_INIT sival_int=0');
        const targetProc = isMotorWd ? motor : brake;
        const targetName = isMotorWd ? 'aegis-motor' : 'aegis-brake';
        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 60,
          arch: 'qnx',
          proto: 'PULSE',
          severity: 'warn',
          src: 'kernel-timer (35ms)',
          srcPid: 1,
          srcUid: 0,
          srcPrio: targetProc.prio,
          dst: targetName,
          dstPid: targetProc.pid,
          op: isMotorWd ? 'CLOCK_MONOTONIC_TORQUE_CUT' : 'CLOCK_MONOTONIC_AEB_HOLD',
          errCode: 'EOK',
          sigNum: 0,
          abilityName: 'SIGEV_PULSE_INIT',
          abilityMask: `p${targetProc.prio}`,
          len: pulse.bytes.length,
          info: isMotorWd
            ? '35ms motor watchdog expired -> zeroed traction torque (0.0 N*m)'
            : `35ms brake watchdog expired (last_cmd=T${f.qnx.last_cmd_tick}) -> clamped 100% AEB + torque cut`,
          rawBytes: pulse.bytes,
          abiLabel: 'C11 ABI Payload (struct _pulse · 24B LE)',
          defaultSlice: { offset: 4, length: 1, name: 'code' },
          layers: [
            { id: 'struct', title: 'C11 Struct: struct _pulse (24B LE)', badge: '24 B', defaultOpen: true, fields: pulse.fields },
            buildCredentialLayer(index, targetName, targetProc.pid, targetProc.uid ?? (isMotorWd ? 105 : 103), targetProc.prio, targetProc.real_prio, targetProc.state),
            makeFrameMetaLayer(f, 'struct _pulse (24B LE)'),
          ],
        });
        continue;
      }

      if (msg.startsWith('WATCHDOG CLEARED')) {
        const cmd = serializeAegisCmd({
          tick: f.tick,
          aebActive: f.qnx.aeb_active ? 1 : 0,
          sourcePid: planner.pid,
          brakePct: f.qnx.brake_pct,
          motorTorqueNm: motorState.torque_nm,
          steerRad: f.qnx.steer_rad,
        });
        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 70,
          arch: 'qnx',
          proto: 'PULSE',
          severity: 'allow',
          src: 'aegis-planner',
          srcPid: planner.pid,
          srcUid: planner.uid ?? 102,
          srcPrio: planner.prio,
          dst: 'aegis-brake',
          dstPid: brake.pid,
          op: 'WATCHDOG_DISARM (IPC Restored)',
          errCode: 'EOK',
          sigNum: 0,
          abilityName: 'aegis/brake_write',
          abilityMask: 'RNLI',
          len: cmd.bytes.length,
          info: 'Fresh DCMD_AEGIS_SET_CMD received from respawned pipeline -> 35ms watchdog disarmed',
          rawBytes: cmd.bytes,
          abiLabel: 'C11 ABI Payload (aegis_cmd_t · 40B LE)',
          editableKind: 'brake_cmd',
          editableValues: { target: 'brake', uid: planner.uid ?? 102, brakePct: f.qnx.brake_pct, aebActive: f.qnx.aeb_active ? 1 : 0 },
          defaultSlice: { offset: 16, length: 8, name: 'brake_pct' },
          layers: [
            makeFrameMetaLayer(f, 'aegis_cmd_t (40B LE)'),
            buildCredentialLayer(index, 'aegis-planner', planner.pid, planner.uid ?? 102, planner.prio, planner.real_prio, planner.state, 'aegis/brake_write'),
            { id: 'struct', title: 'C11 Struct: aegis_cmd_t (40 bytes)', badge: '40 B', defaultOpen: true, fields: cmd.fields },
          ],
        });
        continue;
      }

      if (msg.startsWith('FAULT ')) {
        const m = msg.match(/^FAULT\s+(\S+)\s+pid=(\d+)\s+signal=(\d+)/);
        const procShort = m?.[1] ?? 'lidar';
        const deadPid = Number(m?.[2] ?? 0);
        if (deadPid > 0) lastDeadByProc[procShort] = deadPid;
        const sig = Number(m?.[3] ?? 9);
        const sigLabel = sig === 9 ? 'SIGKILL' : sig === 11 ? 'SIGSEGV' : `SIG${sig}`;
        const targetUid = procShort === 'lidar' ? 101 : procShort === 'motor' ? 105 : 102;
        const targetPrio = procShort === 'lidar' ? 16 : procShort === 'motor' ? 17 : 14;
        const rec = serializeUtf8Record(msg);

        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 80,
          arch: 'qnx',
          proto: 'SIGNAL',
          severity: 'crit',
          src: 'fault-injector',
          srcPid: guardianPid,
          srcUid: 0,
          srcPrio: 20,
          dst: `aegis-${procShort}`,
          dstPid: deadPid,
          op: `${sigLabel} (${sig})`,
          errCode: sigLabel,
          sigNum: sig,
          abilityName: 'MMU address-space boundary',
          abilityMask: 'ISOLATED',
          len: rec.bytes.length,
          info: `${sigLabel} hit aegis-${procShort} pid=${deadPid} — strictly isolated in UID ${targetUid} MMU space`,
          rawBytes: rec.bytes,
          abiLabel: 'POSIX Signal Record',
          defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
          layers: [
            makeFrameMetaLayer(f, 'POSIX Fault Signal Delivery'),
            buildCredentialLayer(index, `aegis-${procShort}`, deadPid, targetUid, targetPrio),
            { id: 'payload', title: 'Signal Event Record', defaultOpen: true, fields: rec.fields },
          ],
        });
        continue;
      }

      if (msg.startsWith('RESPAWNED ')) {
        const m = msg.match(/^RESPAWNED\s+(\S+)\s+new_pid=(\d+)\s+uid=(\d+)/);
        const procShort = m?.[1] ?? 'lidar';
        const newPid = Number(m?.[2] ?? 0);
        const deadPid = lastDeadByProc[procShort] || newPid;
        const uid = Number(m?.[3] ?? (procShort === 'lidar' ? 101 : 102));
        const prio = procShort === 'lidar' ? 16 : procShort === 'motor' ? 17 : 14;
        const binName = `aegis-${procShort}`;
        const pulse = serializeQnxPulse(1, 'PULSE_PROC_DEATH (_PULSE_CODE_MINAVAIL + 1)', deadPid, `dead_pid=${deadPid}`);

        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 95,
          arch: 'qnx',
          proto: 'PROCMGR',
          severity: 'warn',
          src: 'procmgr (SYSMGR_COID)',
          srcPid: 1,
          srcUid: 0,
          srcPrio: 20,
          dst: `aegis-guardian -> ${binName}`,
          dstPid: newPid,
          op: 'PROCMGR_EVENT_PROCESS_DEATH',
          errCode: 'EOK',
          sigNum: 0,
          abilityName: 'MsgRegisterEvent + fork + execv',
          abilityMask: `u${uid} p${prio}`,
          len: pulse.bytes.length,
          info: `Death pulse dead_pid=${deadPid} -> Guardian spawned ${binName} new_pid=${newPid} uid=${uid}`,
          rawBytes: pulse.bytes,
          abiLabel: 'C11 ABI Payload (struct _pulse · 24B LE)',
          defaultSlice: { offset: 8, length: 8, name: 'value.sival_int (dead_pid)' },
          layers: [
            { id: 'struct', title: 'C11 Struct: struct _pulse (24B LE)', badge: '24 B', defaultOpen: true, fields: pulse.fields },
            buildCredentialLayer(index, binName, newPid, uid, prio, prio, 'READY'),
            makeFrameMetaLayer(f, 'struct _pulse (24B LE) -> fork + execv'),
          ],
        });
        continue;
      }

      if (msg.startsWith('CRASH mono ')) {
        const m = msg.match(/pid=(\d+)\s+signal=(\d+)/);
        const mPid = Number(m?.[1] ?? f.mono.pid);
        const sig = Number(m?.[2] ?? f.mono.last_signal ?? 9);
        const sigLabel = sig === 9 ? 'SIGKILL' : sig === 11 ? 'SIGSEGV' : `SIG${sig}`;
        const rec = serializeUtf8Record(msg);
        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 100,
          arch: 'mono',
          proto: 'MONO',
          severity: 'crit',
          src: 'fault-injector',
          srcPid: mPid,
          srcUid: f.mono.uid ?? 104,
          srcPrio: f.mono.prio,
          dst: 'aegis-mono (Baseline)',
          dstPid: mPid,
          op: `${sigLabel} Total Process Loss`,
          errCode: sigLabel,
          sigNum: sig,
          abilityName: 'none (shared single address space)',
          abilityMask: 'FUSED',
          len: rec.bytes.length,
          info: `Single-process crash pid=${mPid} sig=${sig} (${sigLabel}) — all EV threads killed`,
          rawBytes: rec.bytes,
          abiLabel: 'Single-process Baseline Fault Record',
          defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
          layers: [
            makeFrameMetaLayer(f, 'Single-process Baseline Crash'),
            buildCredentialLayer(index, 'aegis-mono', mPid, f.mono.uid ?? 104, f.mono.prio, f.mono.prio, 'DEAD'),
            { id: 'payload', title: 'Crash Record', defaultOpen: true, fields: rec.fields },
          ],
        });
        continue;
      }

      if (msg.includes('CHAOS') || msg.includes('DEBUGGER INJECT') || msg.includes('PACKET CRAFTER')) {
        const rec = serializeUtf8Record(msg);
        pushPkt({
          frameIndex,
          tick: f.tick,
          tSec: f.t_sec,
          tUs: baseUs + 110,
          arch: 'qnx',
          proto: 'SCHED',
          severity: 'warn',
          src: 'aegis-guardian',
          srcPid: guardianPid,
          srcUid: 0,
          srcPrio: 20,
          dst: 'target workloads',
          op: 'FAULT_INJECTION_TRIGGER',
          errCode: 'EVENT',
          sigNum: 0,
          abilityName: 'Controlled ISO 26262 FFI Fault',
          abilityMask: `T${f.tick}`,
          len: rec.bytes.length,
          info: msg,
          rawBytes: rec.bytes,
          abiLabel: 'Guardian Injection Event',
          defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
          layers: [
            makeFrameMetaLayer(f, 'Guardian Fault Injection Marker'),
            { id: 'payload', title: 'Event Payload', defaultOpen: true, fields: rec.fields },
          ],
        });
      }
    }

    // 2. Single-process baseline anomalies (rogue motor unintended acceleration / rogue brake / lock stall / impact)
    const monoTorque = f.mono.motor_torque_nm ?? 0;
    const prevMonoTorque = prev?.mono.motor_torque_nm ?? 0;
    if (monoTorque >= 200 && prevMonoTorque < 200) {
      const mcmd = serializeAegisMotorCmd({
        tick: f.tick,
        torqueCut: 0,
        sourcePid: f.mono.pid,
        torqueNm: monoTorque,
        regenPct: 0,
        targetSpeedMps: 45,
      });
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 140,
        arch: 'mono',
        proto: 'MONO',
        severity: 'crit',
        src: 'aegis-mono (infotainment thread)',
        srcPid: f.mono.pid,
        srcUid: f.mono.uid ?? 104,
        srcPrio: f.mono.prio,
        dst: 'aegis-mono (shared motor var)',
        dstPid: f.mono.pid,
        op: 'SHARED_MEM_TORQUE_OVERWRITE',
        errCode: 'BYPASSED',
        sigNum: 0,
        abilityName: 'none (no ability isolation)',
        abilityMask: 'NONE',
        len: mcmd.bytes.length,
        info: `Rogue IVI thread injected +${monoTorque.toFixed(0)} N*m into shared inverter var -> unintended acceleration`,
        rawBytes: mcmd.bytes,
        abiLabel: 'C11 ABI Payload (aegis_motor_cmd_t · shared memory)',
        defaultSlice: { offset: 16, length: 8, name: 'torque_nm' },
        layers: [
          makeFrameMetaLayer(f, 'Shared-Address-Space Motor Write'),
          { id: 'struct', title: 'Overwritten Motor Struct (40 bytes)', defaultOpen: true, fields: mcmd.fields },
        ],
      });
    }

    const monoBrakeDropped =
      f.mono.alive &&
      f.fault_injected &&
      f.mono.brake_pct < 1 &&
      Boolean(prev && (prev.mono.brake_pct >= 50 || !prev.fault_injected)) &&
      (f.scenario === 'rogue_brake' || f.scenario === 'chaos_storm' || f.events?.some((e) => e.msg.includes('rogue_brake') || e.msg.includes('brake_write')));
    if (monoBrakeDropped) {
      const cmd = serializeAegisCmd({
        tick: f.tick,
        aebActive: f.mono.aeb_active ? 1 : 0,
        sourcePid: f.mono.pid,
        brakePct: f.mono.brake_pct,
        motorTorqueNm: monoTorque,
        steerRad: f.mono.steer_rad,
      });
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 150,
        arch: 'mono',
        proto: 'MONO',
        severity: 'crit',
        src: 'aegis-mono (infotainment thread)',
        srcPid: f.mono.pid,
        srcUid: f.mono.uid ?? 104,
        srcPrio: f.mono.prio,
        dst: 'aegis-mono (shared actuator var)',
        dstPid: f.mono.pid,
        op: 'SHARED_MEM_BRAKE_OVERWRITE',
        errCode: 'BYPASSED',
        sigNum: 0,
        abilityName: 'none (no ability isolation)',
        abilityMask: 'NONE',
        len: cmd.bytes.length,
        info: `Rogue IVI thread overwrote shared brake state to ${f.mono.brake_pct.toFixed(1)}% (zero EPERM check)`,
        rawBytes: cmd.bytes,
        abiLabel: 'C11 ABI Payload (aegis_cmd_t · 40B LE)',
        defaultSlice: { offset: 16, length: 8, name: 'brake_pct' },
        layers: [
          makeFrameMetaLayer(f, 'Shared-Address-Space Write'),
          { id: 'struct', title: 'Overwritten Actuator Struct (40 bytes)', defaultOpen: true, fields: cmd.fields },
        ],
      });
    }

    if (f.mono.state === 'STALLED' && prev?.mono.state !== 'STALLED') {
      const rec = serializeUtf8Record(`DCMD_PROC_TIDSTATUS aegis-mono pid=${f.mono.pid} state=STALLED (shared mutex starved at prio ${f.mono.prio})`);
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 160,
        arch: 'mono',
        proto: 'MONO',
        severity: 'crit',
        src: `aegis-mono (worker p${f.mono.prio})`,
        srcPid: f.mono.pid,
        srcUid: f.mono.uid ?? 104,
        srcPrio: f.mono.prio,
        dst: 'aegis-mono (safety loop)',
        dstPid: f.mono.pid,
        op: 'MUTEX_PRIORITY_CONTENTION',
        errCode: 'STALLED',
        sigNum: 0,
        abilityName: 'none (equal prio 10 starvation)',
        abilityMask: 'STALLED',
        len: rec.bytes.length,
        info: `Single-process safety loop stalled behind equal-priority CPU flood (prio=${f.mono.prio})`,
        rawBytes: rec.bytes,
        abiLabel: 'DCMD_PROC_TIDSTATUS Record',
        defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
        layers: [
          makeFrameMetaLayer(f, 'Temporal Interference'),
          { id: 'payload', title: 'Scheduler Contention Record', defaultOpen: true, fields: rec.fields },
        ],
      });
    }

    if (f.mono_world.collided && (!prev || !prev.mono_world.collided)) {
      const rec = serializeUtf8Record(`MONO COLLISION tick=${f.tick} speed=${f.mono_world.speed_mps.toFixed(2)}m/s clearance=0.00m`);
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 170,
        arch: 'mono',
        proto: 'MONO',
        severity: 'crit',
        src: 'aegis-mono',
        srcPid: f.mono.pid,
        srcUid: f.mono.uid ?? 104,
        srcPrio: f.mono.prio,
        dst: 'hazard-suv',
        op: 'IMPACT (0.00 m clearance)',
        errCode: 'COLLISION',
        sigNum: f.mono.last_signal,
        abilityName: 'none',
        abilityMask: 'FAILED',
        len: rec.bytes.length,
        info: `Single-process vehicle impacted lead SUV at ${f.mono_world.speed_mps.toFixed(1)} m/s`,
        rawBytes: rec.bytes,
        abiLabel: 'Collision Outcome',
        defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
        layers: [
          makeFrameMetaLayer(f, 'Single-process Collision State'),
          { id: 'payload', title: 'Collision Record', defaultOpen: true, fields: rec.fields },
        ],
      });
    }

    // 3. Scheduler transitions (including aegis-motor & SCHED_SPORADIC 10 -> 2 demotion)
    if (prev) {
      const procKeys = ['brake', 'motor', 'lidar', 'planner', 'infotainment'] as const;
      for (const key of procKeys) {
        const curP = f.qnx.procs[key];
        const prevP = prev.qnx.procs[key];
        if (!curP || !prevP) continue;
        if (curP.state !== prevP.state || curP.prio !== prevP.prio) {
          const binName = `aegis-${key}`;
          const isSporadicDemote = curP.sched_policy === 'SPORADIC' && curP.prio < prevP.prio;
          const isSporadicReplenish = curP.sched_policy === 'SPORADIC' && curP.prio > prevP.prio;
          const isSporadicTransition = isSporadicDemote || isSporadicReplenish;
          const rec = serializeUtf8Record(
            `DCMD_PROC_TIDSTATUS ${binName} pid=${curP.pid} ${prevP.state}->${curP.state} prio=${prevP.prio}->${curP.prio} policy=${curP.sched_policy ?? 'FIFO'}`,
          );
          pushPkt({
            frameIndex,
            tick: f.tick,
            tSec: f.t_sec,
            tUs: baseUs + 190,
            arch: 'qnx',
            proto: 'SCHED',
            severity: isSporadicDemote ? 'allow' : 'nominal',
            src: 'aegis-guardian',
            srcPid: guardianPid,
            srcUid: 0,
            srcPrio: 20,
            dst: `/proc/${curP.pid}/as`,
            dstPid: curP.pid,
            op: isSporadicTransition ? `SCHED_SPORADIC (${prevP.prio}->${curP.prio}s)` : `DCMD_PROC_TIDSTATUS (${curP.state})`,
            errCode: 'EOK',
            sigNum: curP.last_signal,
            abilityName: curP.sched_policy === 'SPORADIC' ? 'SCHED_SPORADIC (8ms/50ms)' : 'Fixed-Priority Scheduler',
            abilityMask: `p${curP.prio}${curP.sched_policy === 'SPORADIC' ? 's' : 'f'}`,
            len: rec.bytes.length,
            info: isSporadicTransition
              ? `${binName} (u${curP.uid ?? 200}) ${isSporadicDemote ? 'budget exhausted -> demoted' : 'budget replenished -> restored'} prio ${prevP.prio} -> ${curP.prio} (${curP.secpol_type ?? 'aegis_ivi_t'})`
              : `${binName} (u${curP.uid ?? 100}, p${curP.prio}) transitioned ${prevP.state} -> ${curP.state}`,
            rawBytes: rec.bytes,
            abiLabel: 'DCMD_PROC_TIDSTATUS Audit',
            defaultSlice: { offset: 0, length: rec.bytes.length, name: 'event_record' },
            layers: [
              makeFrameMetaLayer(f, 'QNX Neutrino Scheduler Sample'),
              buildCredentialLayer(index, binName, curP.pid, curP.uid ?? 100, curP.prio, curP.real_prio, curP.state),
              { id: 'payload', title: 'State Transition', defaultOpen: true, fields: rec.fields },
            ],
          });
        }
      }
    }

    // 4. Real QNX C11 wire_taps captured directly inside QEMU resmgr / devctl path
    const capturedWireOps = new Set<string>();
    let tapIdx = 0;
    for (const tap of f.wire_taps ?? []) {
      const raw = hexStringToBytes(tap.hex);
      capturedWireOps.add(tap.op.toUpperCase());
      const decoded = decodeWireTapPayload(tap.op, raw);
      const isCrafted = tap.op.includes('CRAFTED');
      const isSimulatedPolicy = Boolean(tap.simulated);
      const payloadSrcPid =
        raw.length >= 12 && (tap.op.includes('SET_TORQUE') || tap.op.includes('SET_CMD'))
          ? new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getInt32(8, true)
          : 0;
      const isIviPayload = payloadSrcPid > 0 && payloadSrcPid === infotainment.pid;
      const isSecurityErr = tap.err === 1 || tap.err === 3;
      const isRoguedev =
        tap.source_role === 'infotainment' ||
        isIviPayload ||
        isSecurityErr ||
        tap.op.includes('SHM_OPEN_HANDLE') ||
        isCrafted;
      const isSimulatedPolicyGrant = isSimulatedPolicy && isRoguedev && tap.err === 0;
      const isErr = tap.err !== 0;
      const errLabel =
        tap.err === 0
          ? 'EOK'
          : tap.err === 1
            ? 'EPERM'
            : tap.err === 3
              ? 'ESRCH'
              : tap.err === 9
                ? 'EBADF'
                : tap.err === 22
                  ? 'EINVAL'
                  : `ERR_${tap.err}`;
      const tapProto: TraceProtocol =
        tap.err === 3 || (isSimulatedPolicyGrant && tap.op.includes('SHM'))
          ? 'SEC'
          : tap.err === 1 || isSimulatedPolicyGrant
            ? 'ABILITY'
            : 'RESMGR';
      const tapSeverity: TraceSeverity =
        isErr || isSimulatedPolicyGrant
          ? 'crit'
          : tap.op.includes('TORQUE_CUT') || (tap.op.includes('SET_CMD') && f.qnx.aeb_active)
            ? 'allow'
            : 'nominal';
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 220 + tapIdx * 24,
        arch: 'qnx',
        proto: tapProto,
        severity: tapSeverity,
        sourceTag: isCrafted || isSimulatedPolicy ? 'crafted' : 'wire',
        corrId: tap.corr_id,
        src: isRoguedev ? 'aegis-infotainment' : tap.op.includes('WAIT_MOTOR') ? '/dev/aegis/motor' : tap.op.includes('WAIT_STATUS') ? '/dev/aegis/actuator' : tap.op.includes('SET_SCAN') || tap.op.includes('GET_LIDAR_SHM') ? 'aegis-guardian' : 'aegis-planner',
        srcPid: isRoguedev ? infotainment.pid : tap.op.includes('WAIT_MOTOR') ? motor.pid : tap.op.includes('WAIT_STATUS') ? brake.pid : tap.op.includes('SET_SCAN') || tap.op.includes('GET_LIDAR_SHM') ? guardianPid : planner.pid,
        srcUid: isRoguedev ? (infotainment.uid ?? 200) : tap.op.includes('SET_SCAN') || tap.op.includes('GET_LIDAR_SHM') ? 0 : (planner.uid ?? 102),
        srcPrio: isRoguedev ? infotainment.prio : tap.op.includes('SET_SCAN') || tap.op.includes('GET_LIDAR_SHM') ? 20 : planner.prio,
        dst: tap.target,
        dstPid: tap.target.includes('motor') ? motor.pid : tap.target.includes('lidar') ? lidar.pid : tap.target.includes('guardian') ? guardianPid : brake.pid,
        op: tap.op,
        dcmd: decoded.dcmd,
        errCode: errLabel,
        sigNum: 0,
        abilityName: tap.target.includes('motor') ? 'aegis/motor_write' : tap.target.includes('lidar') ? 'aegis/lidar_read' : 'aegis/brake_write',
        abilityMask: isErr ? 'DENIED' : isSimulatedPolicyGrant ? 'POLICY_GRANT' : tap.corr_id ? `CORR#${tap.corr_id}` : 'WIRE_TAP',
        len: raw.length,
        info: isSimulatedPolicy
          ? `[POLICY TRIAL${tap.corr_id ? ` corr=${tap.corr_id}` : ''}] ${tap.op} -> ${tap.target} (${errLabel}, ${raw.length}B)`
          : `[WIRE${tap.corr_id ? ` corr=${tap.corr_id}` : ''}] ${tap.op} -> ${tap.target} (${errLabel}, ${raw.length}B)`,
        rawBytes: raw,
        abiLabel: decoded.abiLabel,
        editableKind:
          tap.op.includes('SET_TORQUE') || tap.op.includes('TORQUE_CUT')
            ? 'motor_cmd'
            : tap.op.includes('SET_CMD')
              ? 'brake_cmd'
              : undefined,
        defaultSlice: decoded.defaultSlice,
        layers: [
          {
            id: 'struct',
            title: isSimulatedPolicy
              ? `${decoded.abiLabel} [Simulated Policy Trial]`
              : `${decoded.abiLabel} [Verified Guest Wire Tap]`,
            badge: `${raw.length} B`,
            defaultOpen: true,
            fields: decoded.fields,
          },
          makeFrameMetaLayer(f, isSimulatedPolicy ? 'Simulated Policy Sandbox Trial' : 'Real QNX IPC Wire Tap'),
        ],
      });
      tapIdx += 1;
    }

    // 5. Derived fallback frames (only when raw wire_taps wasn't captured for that op on this tick)
    const scan = serializeAegisScan({
      tick: f.tick,
      hazardActive: f.hazard ? 1 : 0,
      egoSpeedMps: f.qnx_world.speed_mps,
      obstacleDistM: f.qnx_world.obstacle_dist_m,
      obstacleRelMps: obsRel,
      laneOffsetM: f.qnx_world.lane_x ?? 0.0,
      targetLane: f.qnx_world.target_lane ?? 0,
      targetSpeedMps: 25.8,
    });

    if (lidar.alive && !capturedWireOps.has('DCMD_AEGIS_SET_SCAN')) {
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 300,
        arch: 'qnx',
        proto: 'RESMGR',
        severity: 'nominal',
        src: 'aegis-guardian',
        srcPid: guardianPid,
        srcUid: 0,
        srcPrio: 20,
        dst: '/dev/aegis/lidar',
        dstPid: lidar.pid,
        op: 'DCMD_AEGIS_SET_SCAN',
        dcmd: 0x400401,
        errCode: 'EOK',
        sigNum: 0,
        abilityName: 'aegis/lidar_write',
        abilityMask: 'R---',
        len: scan.bytes.length,
        info: `Scan T${f.tick}: v=${f.qnx_world.speed_mps.toFixed(1)}m/s gap=${f.qnx_world.obstacle_dist_m.toFixed(2)}m${f.hazard ? ' [HAZARD]' : ''}`,
        rawBytes: scan.bytes,
        abiLabel: 'C11 ABI Payload (aegis_scan_t · 72B LE)',
        defaultSlice: { offset: 24, length: 8, name: 'obstacle_dist_m' },
        layers: [
          makeFrameMetaLayer(f, 'aegis_scan_t (72B LE)'),
          buildCredentialLayer(index, 'aegis-guardian', guardianPid, 0, 20, 20, 'SEND', 'aegis/lidar_write'),
          { id: 'struct', title: 'C11 Struct: aegis_scan_t (72 bytes)', badge: '72 B', defaultOpen: true, fields: scan.fields },
        ],
      });
    }

    if (planner.alive && motor.alive && !capturedWireOps.has('DCMD_AEGIS_SET_TORQUE') && !capturedWireOps.has('DCMD_AEGIS_TORQUE_CUT')) {
      const mcmd = serializeAegisMotorCmd({
        tick: f.tick,
        torqueCut: motorState.torque_cut ? 1 : 0,
        sourcePid: planner.pid,
        torqueNm: motorState.torque_nm,
        regenPct: motorState.regen_pct,
        targetSpeedMps: f.qnx_world.speed_mps,
      });
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 420,
        arch: 'qnx',
        proto: 'RESMGR',
        severity: motorState.torque_cut ? 'allow' : 'nominal',
        src: 'aegis-planner',
        srcPid: planner.pid,
        srcUid: planner.uid ?? 102,
        srcPrio: planner.prio,
        dst: '/dev/aegis/motor',
        dstPid: motor.pid,
        op: motorState.torque_cut ? 'DCMD_AEGIS_TORQUE_CUT' : 'DCMD_AEGIS_SET_TORQUE',
        dcmd: motorState.torque_cut ? 0x400406 : 0x400405,
        errCode: 'EOK',
        sigNum: 0,
        abilityName: 'aegis/motor_write',
        abilityMask: 'RNLI',
        len: mcmd.bytes.length,
        info: `Motor IPC: ${motorState.torque_nm.toFixed(1)} N*m · ${motorState.power_kw.toFixed(1)} kW · regen=${motorState.regen_pct.toFixed(0)}%${motorState.torque_cut ? ' [CUT]' : ''}`,
        rawBytes: mcmd.bytes,
        abiLabel: 'C11 ABI Payload (aegis_motor_cmd_t · 40B LE)',
        editableKind: 'motor_cmd',
        editableValues: {
          target: 'motor',
          uid: planner.uid ?? 102,
          torqueNm: motorState.torque_nm,
          torqueCut: motorState.torque_cut ? 1 : 0,
        },
        defaultSlice: { offset: 16, length: 8, name: 'torque_nm' },
        layers: [
          { id: 'struct', title: 'C11 Struct: aegis_motor_cmd_t (40B LE)', badge: '40 B', defaultOpen: true, fields: mcmd.fields },
          buildCredentialLayer(index, 'aegis-planner', planner.pid, planner.uid ?? 102, planner.prio, planner.real_prio, planner.state, 'aegis/motor_write'),
        ],
      });
    }

    if (planner.alive && brake.alive && f.qnx.last_cmd_tick >= f.tick && !capturedWireOps.has('DCMD_AEGIS_SET_CMD')) {
      const cmd = serializeAegisCmd({
        tick: f.tick,
        aebActive: f.qnx.aeb_active ? 1 : 0,
        sourcePid: planner.pid,
        brakePct: f.qnx.brake_pct,
        motorTorqueNm: motorState.torque_nm,
        steerRad: f.qnx.steer_rad,
      });
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 520,
        arch: 'qnx',
        proto: 'RESMGR',
        severity: f.qnx.aeb_active ? 'allow' : 'nominal',
        src: 'aegis-planner',
        srcPid: planner.pid,
        srcUid: planner.uid ?? 102,
        srcPrio: planner.prio,
        dst: '/dev/aegis/actuator',
        dstPid: brake.pid,
        op: 'DCMD_AEGIS_SET_CMD',
        dcmd: 0x400403,
        errCode: 'EOK',
        sigNum: 0,
        abilityName: 'aegis/brake_write',
        abilityMask: index.abilities.get('aegis-planner')?.brakeWrite ?? 'RNLI',
        len: cmd.bytes.length,
        info: `Planner cmd: brake=${f.qnx.brake_pct.toFixed(0)}%${f.qnx.aeb_active ? ' [AEB]' : ''} torque=${motorState.torque_nm.toFixed(1)}Nm steer=${f.qnx.steer_rad.toFixed(3)}rad`,
        rawBytes: cmd.bytes,
        abiLabel: 'C11 ABI Payload (aegis_cmd_t · 40B LE)',
        editableKind: 'brake_cmd',
        editableValues: {
          target: 'brake',
          uid: planner.uid ?? 102,
          brakePct: f.qnx.brake_pct,
          aebActive: f.qnx.aeb_active ? 1 : 0,
        },
        defaultSlice: { offset: 16, length: 8, name: 'brake_pct' },
        layers: [
          { id: 'struct', title: 'C11 Struct: aegis_cmd_t (40B LE)', badge: '40 B', defaultOpen: true, fields: cmd.fields },
          buildCredentialLayer(index, 'aegis-planner', planner.pid, planner.uid ?? 102, planner.prio, planner.real_prio, planner.state, 'aegis/brake_write'),
          makeFrameMetaLayer(f, 'aegis_cmd_t (40B LE)'),
        ],
      });
    }

    const emitStatus =
      frameIndex === 0 ||
      f.tick % 5 === 0 ||
      (includeFinalFrameStatus && i === frames.length - 1) ||
      f.qnx.watchdog_tripped !== prev?.qnx.watchdog_tripped ||
      f.qnx.rogue_blocks !== prev?.qnx.rogue_blocks ||
      motorState.rogue_blocks !== prev?.qnx.motor?.rogue_blocks;

    if (motor.alive && emitStatus && !capturedWireOps.has('DCMD_AEGIS_WAIT_MOTOR_STATUS') && !capturedWireOps.has('DCMD_AEGIS_WAIT_MOTOR')) {
      const mstat = serializeMotorStatus({
        currentTick: f.tick,
        lastCmdTick: f.qnx.last_cmd_tick,
        torqueCut: motorState.torque_cut ? 1 : 0,
        watchdogTripped: motorState.watchdog_tripped ? 1 : 0,
        rogueBlocks: motorState.rogue_blocks,
        lastErr: motorState.last_err ?? 0,
        pid: motor.pid,
        deniedUid: motorState.ability_denied_uid ?? 0,
        deniedPid: motorState.ability_denied_pid ?? 0,
        torqueNm: motorState.torque_nm,
        rpm: motorState.rpm,
        powerKw: motorState.power_kw,
        regenPct: motorState.regen_pct,
      });
      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 640,
        arch: 'qnx',
        proto: 'RESMGR',
        severity: motorState.watchdog_tripped ? 'warn' : 'nominal',
        src: '/dev/aegis/motor',
        srcPid: motor.pid,
        srcUid: motor.uid ?? 105,
        srcPrio: motor.prio,
        dst: 'aegis-guardian',
        dstPid: guardianPid,
        op: 'DCMD_AEGIS_WAIT_MOTOR_STATUS',
        dcmd: 0x400407,
        errCode: motorState.rogue_blocks > 0 ? 'EOK (last=EPERM)' : 'EOK',
        sigNum: 0,
        abilityName: 'aegis/motor_status',
        abilityMask: 'R---',
        len: mstat.bytes.length,
        info: `Motor status: ${motorState.torque_nm.toFixed(1)}Nm · ${motorState.rpm.toFixed(0)}rpm · ${motorState.power_kw.toFixed(1)}kW · blocks=${motorState.rogue_blocks}`,
        rawBytes: mstat.bytes,
        abiLabel: 'C11 ABI Payload (aegis_motor_status_t · 72B LE)',
        defaultSlice: { offset: 40, length: 8, name: 'torque_nm' },
        layers: [
          { id: 'struct', title: 'C11 Struct: aegis_motor_status_t (72B LE)', badge: '72 B', defaultOpen: true, fields: mstat.fields },
          buildCredentialLayer(index, 'aegis-motor', motor.pid, motor.uid ?? 105, motor.prio, motor.real_prio, motor.state),
        ],
      });
    }

    if (brake.alive && emitStatus && !capturedWireOps.has('DCMD_AEGIS_WAIT_STATUS')) {
      const status = serializeActuatorStatus({
        currentTick: f.tick,
        hazardActive: f.hazard ? 1 : 0,
        lastCmdTick: f.qnx.last_cmd_tick,
        aebActive: f.qnx.aeb_active ? 1 : 0,
        watchdogTripped: f.qnx.watchdog_tripped ? 1 : 0,
        rogueBlocks: f.qnx.rogue_blocks,
        lastErr: f.qnx.rogue_blocks > 0 ? 1 : 0,
        pid: brake.pid,
        deniedUid: lastDeniedBrakeUid,
        deniedPid: lastDeniedBrakePid,
        motorCutRequested: f.qnx.aeb_active || motorState.torque_cut ? 1 : 0,
        brakePct: f.qnx.brake_pct,
        steerRad: f.qnx.steer_rad,
      });

      const slogEv = buildEvidenceLayer(index, [brake.pid], ['EPERM', 'Watchdog']);
      const layers: DissectionLayer[] = [
        { id: 'struct', title: 'C11 Struct: aegis_actuator_status_t (64B LE)', badge: '64 B', defaultOpen: true, fields: status.fields },
        buildCredentialLayer(index, 'aegis-brake', brake.pid, brake.uid ?? 103, brake.prio, brake.real_prio, brake.state),
        makeFrameMetaLayer(f, 'aegis_actuator_status_t (64B LE)'),
      ];
      if (slogEv) layers.push(slogEv);

      pushPkt({
        frameIndex,
        tick: f.tick,
        tSec: f.t_sec,
        tUs: baseUs + 760,
        arch: 'qnx',
        proto: 'RESMGR',
        severity: f.qnx.watchdog_tripped ? 'warn' : f.qnx.aeb_active ? 'allow' : 'nominal',
        src: '/dev/aegis/actuator',
        srcPid: brake.pid,
        srcUid: brake.uid ?? 103,
        srcPrio: brake.prio,
        dst: 'aegis-guardian',
        dstPid: guardianPid,
        op: 'DCMD_AEGIS_WAIT_STATUS',
        dcmd: 0x400404,
        errCode: f.qnx.rogue_blocks > 0 ? 'EOK (last=EPERM)' : 'EOK',
        sigNum: 0,
        abilityName: 'aegis/actuator_status',
        abilityMask: 'R---',
        len: status.bytes.length,
        info: `Brake status: brake=${f.qnx.brake_pct.toFixed(0)}% watchdog=${f.qnx.watchdog_tripped ? 1 : 0} rogue_blocks=${f.qnx.rogue_blocks} clear=${f.qnx_world.obstacle_dist_m.toFixed(2)}m`,
        rawBytes: status.bytes,
        abiLabel: 'C11 ABI Payload (aegis_actuator_status_t · 64B LE)',
        defaultSlice: { offset: 48, length: 8, name: 'brake_pct' },
        layers,
      });
    }
  }

  return {
    packets,
    state: {
      seq,
      packetCount,
      prevUs,
      lastDeniedBrakeUid,
      lastDeniedBrakePid,
      lastDeadByProc,
      lastFrame: frames[frames.length - 1] ?? init?.lastFrame ?? null,
    },
  };
}

export function dissectQnxTrace(frames: TelemetryFrame[], evidence: EvidenceData | null): QnxTracePacket[] {
  return dissectQnxTraceWithState(frames, evidence, { includeFinalFrameStatus: true }).packets;
}

/**
 * Fuse C11 resmgr wire-tap packets with high-signal QNX 8.0 `.kev` kernel events
 * on one unified microsecond timeline (`source == wire` interleaved with `source == kev`).
 */
export function fuseKernelAndWireTraces(
  wirePackets: QnxTracePacket[],
  kevPackets: QnxTracePacket[],
): QnxTracePacket[] {
  if (kevPackets.length === 0) return wirePackets;
  const maxWireTick = wirePackets.reduce((m, p) => Math.max(m, p.tick), wirePackets[0]?.tick ?? 1);
  const minWireTick = wirePackets.reduce((m, p) => Math.min(m, p.tick), maxWireTick);
  const wireStartUs = wirePackets[0]?.tUs ?? 0;
  const wireEndUs = wirePackets[wirePackets.length - 1]?.tUs ?? Math.max(1000, maxWireTick * 50000);
  const wireSpanUs = Math.max(1000, wireEndUs - wireStartUs);
  const kevMaxUs = kevPackets[kevPackets.length - 1]?.tUs ?? Math.max(1, kevPackets.length * 10);
  const kevSpanUs = Math.max(1, kevMaxUs - (kevPackets[0]?.tUs ?? 0));

  const highSignalKev: QnxTracePacket[] = [];
  const tickToFrameIdx = new Map<number, number>();
  const tickStartUs = new Map<number, number>();
  for (const wp of wirePackets) {
    if (!tickToFrameIdx.has(wp.tick)) tickToFrameIdx.set(wp.tick, wp.frameIndex);
    const wu = wp.tUs ?? Math.round((wp.tSec ?? 0) * 1_000_000);
    if (!tickStartUs.has(wp.tick) || wu < tickStartUs.get(wp.tick)!) {
      tickStartUs.set(wp.tick, wu);
    }
  }
  const maxWireFrameIdx = wirePackets.reduce((m, w) => Math.max(m, w.frameIndex), 0);
  const nominalBudget = 2400;
  let nominalSeen = 0;
  const nominalStep = Math.max(1, Math.floor(kevPackets.length / nominalBudget));

  for (let i = 0; i < kevPackets.length; i += 1) {
    const kp = kevPackets[i];
    const isCritical =
      kp.severity === 'crit' ||
      kp.severity === 'warn' ||
      kp.severity === 'allow' ||
      kp.proto === 'SEC' ||
      kp.proto === 'ABILITY' ||
      kp.proto === 'SIGNAL' ||
      kp.proto === 'PROCMGR' ||
      kp.proto === 'USER' ||
      kp.proto === 'SCHED' ||
      kp.errCode !== 'EOK';

    if (!isCritical) {
      nominalSeen += 1;
      if (nominalSeen % nominalStep !== 0) continue;
    }

    let corrId = kp.corrId;
    if (kp.op === 'AEGIS_WIRE_TAP_CORR' && kp.rawBytes.length >= 16) {
      const dv = new DataView(kp.rawBytes.buffer, kp.rawBytes.byteOffset, kp.rawBytes.byteLength);
      corrId = dv.getUint32(12, true);
    }

    const relKevRatio = ((kp.tUs ?? 0) - (kevPackets[0]?.tUs ?? 0)) / kevSpanUs;
    const isCorrMarker = kp.op === 'AEGIS_WIRE_TAP_CORR' && kp.rawBytes.length >= 12;
    const rawMappedTick = isCorrMarker
      ? new DataView(kp.rawBytes.buffer, kp.rawBytes.byteOffset, kp.rawBytes.byteLength).getUint32(8, true) || kp.tick
      : Math.round(minWireTick + relKevRatio * Math.max(0, maxWireTick - minWireTick));
    const mappedTick = Math.max(minWireTick, Math.min(maxWireTick, rawMappedTick));
    const mappedUs =
      isCorrMarker && tickStartUs.has(mappedTick)
        ? tickStartUs.get(mappedTick)! + 5
        : Math.round(wireStartUs + relKevRatio * wireSpanUs);

    const frameIndex =
      tickToFrameIdx.get(mappedTick) ??
      Math.max(0, Math.min(maxWireFrameIdx, Math.round(relKevRatio * maxWireFrameIdx)));
    highSignalKev.push({
      ...kp,
      tick: mappedTick,
      frameIndex,
      tUs: mappedUs,
      kevTUs: kp.kevTUs ?? kp.tUs,
      tSec: Number((mappedUs / 1_000_000).toFixed(6)),
      sourceTag: 'kev',
      corrId,
    });
  }

  const normalizedWire = wirePackets.map((w) => ({
    ...w,
    sourceTag: w.sourceTag ?? 'wire',
  }));

  const merged = [...normalizedWire, ...highSignalKev].sort((a, b) => {
    if (a.tick !== b.tick) return a.tick - b.tick;
    const ua = a.tUs ?? a.tSec * 1_000_000;
    const ub = b.tUs ?? b.tSec * 1_000_000;
    if (ua !== ub) return ua - ub;
    return (a.sourceTag === 'wire' ? 0 : 1) - (b.sourceTag === 'wire' ? 0 : 1);
  });

  let prevUs = merged[0]?.tUs ?? 0;
  return merged.map((pkt, idx) => {
    const tUs = pkt.tUs ?? Math.round(pkt.tSec * 1_000_000);
    const deltaUs = idx === 0 ? 0 : Math.max(0, tUs - prevUs);
    prevUs = tUs;
    return {
      ...pkt,
      no: idx + 1,
      deltaUs,
    };
  });
}

const SEVERITY_RANK: Record<TraceSeverity, number> = {
  crit: 4,
  warn: 3,
  allow: 2,
  nominal: 1,
};

const PROTO_PRIORITY: Partial<Record<TraceProtocol, number>> = {
  ABILITY: 9,
  SEC: 8,
  PULSE: 7,
  SIGNAL: 6,
  PROCMGR: 5,
  MONO: 4,
  SCHED: 3,
  COMM: 2,
  RESMGR: 1,
};

export function findBestPacketForTick(packets: QnxTracePacket[], tick: number): QnxTracePacket | null {
  if (packets.length === 0) return null;
  let lo = 0;
  let hi = packets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (packets[mid].tick < tick) lo = mid + 1;
    else hi = mid;
  }
  if (packets[lo]?.tick !== tick) return packets[lo - 1] ?? packets[0] ?? null;
  let best = packets[lo];
  for (let i = lo + 1; i < packets.length && packets[i].tick === tick; i += 1) {
    const candidate = packets[i];
    const severityDelta = SEVERITY_RANK[candidate.severity] - SEVERITY_RANK[best.severity];
    if (
      severityDelta > 0 ||
      (severityDelta === 0 && (PROTO_PRIORITY[candidate.proto] ?? 0) > (PROTO_PRIORITY[best.proto] ?? 0))
    ) {
      best = candidate;
    }
  }
  return best;
}

export function exportPacketsToCsv(packets: QnxTracePacket[]): string {
  const esc = (v: string | number) => {
    const raw = String(v);
    const safe =
      typeof v === 'string' && (/^[\s\t\r\n]*[=+\-@|]/.test(raw) || /^[\t\r\n]/.test(raw))
        ? `'${raw}`
        : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const header = ['No', 'Tick', 'TimeUs', 'DeltaUs', 'Arch', 'Proto', 'Severity', 'Source', 'SrcPID', 'SrcUID', 'SrcPrio', 'Destination', 'Op', 'Status', 'Ability', 'Bytes', 'Info'];
  const lines = [header.join(',')];
  for (const p of packets) {
    lines.push(
      [
        p.no,
        p.tick,
        p.tUs ?? Math.round(p.tSec * 1_000_000),
        p.deltaUs ?? 0,
        p.arch,
        p.proto,
        p.severity,
        p.src,
        p.srcPid,
        p.srcUid,
        p.srcPrio,
        p.dst,
        p.op,
        p.errCode,
        `${p.abilityName} ${p.abilityMask}`.trim(),
        p.len,
        p.info,
      ]
        .map(esc)
        .join(','),
    );
  }
  return lines.join('\n');
}
