/**
 * RFC-compliant PCAPNG binary encoder & decoder for QNX 8.0 Kernel & IPC Traces.
 * Uses LINKTYPE_USER0 (147) with the self-describing "AQNX" wire envelope so
 * captures round-trip losslessly and dissect natively through qnx_ipc.lua.
 * Pure ESM with zero dependencies (runs in both Node.js and Web Browsers).
 */

const SHB_BLOCK_TYPE = 0x0a0d0d0a;
const IDB_BLOCK_TYPE = 0x00000001;
const EPB_BLOCK_TYPE = 0x00000006;
const SHB_BYTE_ORDER_MAGIC = 0x1a2b3c4d;
const LINKTYPE_USER0 = 147;
const AQNX_MAGIC = [0x41, 0x51, 0x4e, 0x58];
const AQNX_HDR_LEN = 60;
const AQNX_SNAPLEN = 65535;
const DEFAULT_MAX_PACKETS = 500000;

const PROTO_TO_ID = Object.assign(Object.create(null), {
  RESMGR: 0,
  ABILITY: 1,
  PULSE: 2,
  SIGNAL: 3,
  PROCMGR: 4,
  SCHED: 5,
  MONO: 6,
  KER_CALL: 7,
  COMM: 8,
  SEC: 9,
  THREAD: 10,
  SYSTEM: 11,
  USER: 12,
});
const ID_TO_PROTO = Object.fromEntries(Object.entries(PROTO_TO_ID).map(([k, v]) => [v, k]));
const SEV_TO_ID = Object.assign(Object.create(null), { nominal: 0, allow: 1, warn: 2, crit: 3 });
const ID_TO_SEV = ['nominal', 'allow', 'warn', 'crit'];
const SOURCE_TAG_TO_ID = Object.assign(Object.create(null), { wire: 1, kev: 2, crafted: 3, derived: 4 });
const ID_TO_SOURCE_TAG = { 1: 'wire', 2: 'kev', 3: 'crafted', 4: 'derived' };

const STRUCT_ID_NAMES = {
  1: 'aegis_scan_t (72B LE)',
  2: 'aegis_cmd_t (40B LE)',
  3: 'aegis_motor_cmd_t (40B LE)',
  4: 'aegis_motor_status_t (72B LE)',
  5: 'aegis_actuator_status_t (64B LE)',
  6: 'struct _pulse (24B LE)',
  7: 'QNX traceevent_t (.kev)',
  8: 'aegis_lidar_shm_t (24B LE)',
};

const field = (name, cType, offset, length, unit = '', precision = 3, hex = false) => ({
  name, cType, offset, length, unit, precision, hex,
});

const STRUCT_LAYOUTS = {
  1: {
    size: 72,
    defaultSlice: { offset: 24, length: 8, name: 'obstacle_dist_m' },
    fields: [
      field('tick', 'uint32_t', 0, 4),
      field('hazard_active', 'uint32_t', 4, 4),
      field('track_count', 'uint32_t', 8, 4),
      field('target_lane', 'uint32_t', 12, 4),
      field('ego_speed_mps', 'double', 16, 8, ' m/s'),
      field('obstacle_dist_m', 'double', 24, 8, ' m'),
      field('obstacle_rel_mps', 'double', 32, 8, ' m/s'),
      field('lane_offset_m', 'double', 40, 8, ' m'),
      field('target_speed_mps', 'double', 48, 8, ' m/s'),
      field('adj_left_dist_m', 'double', 56, 8, ' m'),
      field('adj_right_dist_m', 'double', 64, 8, ' m'),
    ],
  },
  2: {
    size: 40,
    defaultSlice: { offset: 16, length: 8, name: 'brake_pct' },
    fields: [
      field('tick', 'uint32_t', 0, 4),
      field('aeb_active', 'uint32_t', 4, 4),
      field('source_pid', 'int32_t', 8, 4),
      field('flags', 'uint32_t', 12, 4),
      field('brake_pct', 'double', 16, 8, '%', 1),
      field('motor_torque_nm', 'double', 24, 8, ' N*m', 1),
      field('steer_rad', 'double', 32, 8, ' rad', 4),
    ],
  },
  3: {
    size: 40,
    defaultSlice: { offset: 16, length: 8, name: 'torque_nm' },
    fields: [
      field('tick', 'uint32_t', 0, 4),
      field('torque_cut', 'uint32_t', 4, 4),
      field('source_pid', 'int32_t', 8, 4),
      field('mode', 'uint32_t', 12, 4),
      field('torque_nm', 'double', 16, 8, ' N*m', 1),
      field('regen_pct', 'double', 24, 8, '%', 1),
      field('target_speed_mps', 'double', 32, 8, ' m/s', 2),
    ],
  },
  4: {
    size: 72,
    defaultSlice: { offset: 40, length: 8, name: 'motor_torque_nm' },
    fields: [
      field('current_tick', 'uint32_t', 0, 4),
      field('last_cmd_tick', 'uint32_t', 4, 4),
      field('torque_cut', 'uint32_t', 8, 4),
      field('watchdog_tripped', 'uint32_t', 12, 4),
      field('rogue_blocks', 'uint32_t', 16, 4),
      field('last_err', 'int32_t', 20, 4),
      field('pid', 'int32_t', 24, 4),
      field('ability_denied_uid', 'uint32_t', 28, 4),
      field('ability_denied_pid', 'int32_t', 32, 4),
      field('reserved', 'uint32_t', 36, 4),
      field('torque_nm', 'double', 40, 8, ' N*m', 1),
      field('rpm', 'double', 48, 8, ' rpm', 0),
      field('power_kw', 'double', 56, 8, ' kW', 1),
      field('regen_pct', 'double', 64, 8, '%', 1),
    ],
  },
  5: {
    size: 64,
    defaultSlice: { offset: 48, length: 8, name: 'brake_pct' },
    fields: [
      field('current_tick', 'uint32_t', 0, 4),
      field('hazard_active', 'uint32_t', 4, 4),
      field('last_cmd_tick', 'uint32_t', 8, 4),
      field('aeb_active', 'uint32_t', 12, 4),
      field('watchdog_tripped', 'uint32_t', 16, 4),
      field('rogue_blocks', 'uint32_t', 20, 4),
      field('last_err', 'int32_t', 24, 4),
      field('pid', 'int32_t', 28, 4),
      field('ability_denied_uid', 'uint32_t', 32, 4),
      field('ability_denied_pid', 'int32_t', 36, 4),
      field('motor_cut_requested', 'uint32_t', 40, 4),
      field('reserved', 'uint32_t', 44, 4),
      field('brake_pct', 'double', 48, 8, '%', 1),
      field('steer_rad', 'double', 56, 8, ' rad', 4),
    ],
  },
  6: {
    size: 24,
    defaultSlice: { offset: 8, length: 4, name: 'value.sival_int' },
    fields: [
      field('type', 'uint16_t', 0, 2),
      field('subtype', 'uint16_t', 2, 2),
      field('code', 'int8_t', 4, 1),
      field('zero[3]', 'uint8_t[3]', 5, 3, '', 0, true),
      field('value.sival_int', 'int32_t', 8, 4),
      field('value.sival_ptr', 'uint64_t', 8, 8, '', 0, true),
      field('scoid', 'int32_t', 16, 4),
    ],
  },
  7: {
    size: 16,
    defaultSlice: { offset: 4, length: 4, name: 'cycle_lsb' },
    fields: [
      field('traceevent_header', 'uint32_t', 0, 4, '', 0, true),
      field('cycle_lsb', 'uint32_t', 4, 4, '', 0, true),
      field('data[1]', 'uint32_t', 8, 4, '', 0, true),
      field('data[2]', 'uint32_t', 12, 4, '', 0, true),
    ],
  },
  8: {
    size: 24,
    defaultSlice: { offset: 0, length: 8, name: 'shm_handle' },
    fields: [
      field('shm_handle', 'shm_handle_t', 0, 8, '', 0, true),
      field('tick', 'uint32_t', 8, 4),
      field('ray_count', 'uint32_t', 12, 4),
      field('authorized_pid', 'pid_t', 16, 4),
      field('byte_len', 'uint32_t', 20, 4, ' B'),
    ],
  },
};

function align4(n) {
  return (n + 3) & ~3;
}

function buildOption(code, valueBytes) {
  if (valueBytes.length > 65535) throw new Error('PCAPNG option exceeds uint16 length');
  const padded = align4(valueBytes.length);
  const out = new Uint8Array(4 + padded);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, code, true);
  dv.setUint16(2, valueBytes.length, true);
  out.set(valueBytes, 4);
  return out;
}

function buildOptEnd() {
  return new Uint8Array(4);
}

function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function errCodeToNum(code) {
  if (!code || code === 'EOK') return 0;
  if (code === 'EPERM') return 1;
  if (code === 'ENOENT') return 2;
  if (code === 'ESRCH') return 3;
  if (code === 'EINTR') return 4;
  if (code === 'EINVAL') return 22;
  if (code === 'SIGKILL') return 1009;
  if (code === 'SIGSEGV') return 1011;
  if (code === 'COLLISION') return 2001;
  if (code === 'STALLED') return 2002;
  return 99;
}

function resolveSourceTag(pkt) {
  if (pkt.sourceTag && SOURCE_TAG_TO_ID[pkt.sourceTag]) return pkt.sourceTag;
  if (pkt.kevClass !== undefined && pkt.kevClass !== null) return 'kev';
  return 'wire';
}

function inferStructType(pkt) {
  const abi = String(pkt.abiLabel ?? '').toLowerCase();
  if (abi.includes('aegis_scan_t')) return 1;
  if (abi.includes('aegis_cmd_t')) return 2;
  if (abi.includes('aegis_motor_cmd_t')) return 3;
  if (abi.includes('aegis_motor_status_t')) return 4;
  if (abi.includes('aegis_actuator_status_t')) return 5;
  if (abi.includes('_pulse')) return 6;
  if (abi.includes('.kev')) return 7;
  if (abi.includes('aegis_lidar_shm_t')) return 8;
  const op = String(pkt.op ?? '').toUpperCase();
  if (op.includes('GET_LIDAR_SHM')) return 8;
  if (op.includes('SET_SCAN') || op.includes('WAIT_SCAN')) return 1;
  if (op.includes('SET_TORQUE') || op.includes('TORQUE_CUT')) return 3;
  if (op.includes('WAIT_MOTOR')) return 4;
  if (op.includes('WAIT_STATUS')) return 5;
  if (op.includes('SET_CMD')) return 2;
  return 0;
}

function truncateUtf8(bytes, maxLength) {
  if (bytes.length <= maxLength) return bytes;
  let end = maxLength;
  while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) end -= 1;
  if (end > 0) {
    const leadIndex = end - 1;
    const lead = bytes[leadIndex];
    const expected = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (leadIndex + expected > maxLength) return bytes.subarray(0, leadIndex);
  }
  return bytes.subarray(0, maxLength);
}

function encodeAqnxPacket(pkt, encoder) {
  const rawPayload = pkt.rawBytes instanceof Uint8Array ? pkt.rawBytes : new Uint8Array(0);
  let remaining = AQNX_SNAPLEN - AQNX_HDR_LEN;
  const full = {};
  for (const [key, value] of [
    ['op', pkt.op ?? ''],
    ['src', pkt.src ?? ''],
    ['dst', pkt.dst ?? ''],
    ['abilityName', pkt.abilityName ?? ''],
    ['errCode', pkt.errCode ?? 'EOK'],
    ['info', pkt.info ?? ''],
  ]) {
    full[key] = encoder.encode(String(value));
  }

  const structId = inferStructType(pkt);
  const structReserve = Math.min(rawPayload.length, STRUCT_LAYOUTS[structId]?.size ?? 0);
  const infoReserve = Math.min(full.info.length, 1024);
  const encoded = {};
  const coreKeys = ['src', 'dst', 'op', 'abilityName', 'errCode'];
  for (let i = 0; i < coreKeys.length; i += 1) {
    const key = coreKeys[i];
    let reservedAfter = structReserve + infoReserve;
    for (let j = i + 1; j < coreKeys.length; j += 1) {
      reservedAfter += Math.min(full[coreKeys[j]].length, 64);
    }
    const maxLength = Math.max(0, Math.min(full[key].length, remaining - reservedAfter));
    encoded[key] = truncateUtf8(full[key], maxLength);
    remaining -= encoded[key].length;
  }

  const maxPayloadLen = Math.max(0, Math.min(rawPayload.length, remaining - infoReserve));
  const payload = rawPayload.subarray(0, maxPayloadLen);
  remaining -= payload.length;
  encoded.info = truncateUtf8(full.info, remaining);
  remaining -= encoded.info.length;
  const srcB = encoded.src;
  const dstB = encoded.dst;
  const opB = encoded.op;
  const abB = encoded.abilityName;
  const errB = encoded.errCode;
  const infoB = encoded.info;
  const totalLen = AQNX_HDR_LEN + srcB.length + dstB.length + opB.length + abB.length + errB.length + infoB.length + payload.length;
  if (totalLen > AQNX_SNAPLEN) throw new Error('AQNX frame exceeds 65535-byte snaplen');
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  out.set(AQNX_MAGIC, 0);
  dv.setUint8(4, 1);
  dv.setUint8(5, pkt.arch === 'mono' ? 1 : 0);
  dv.setUint8(6, PROTO_TO_ID[pkt.proto] ?? 7);
  dv.setUint8(7, SEV_TO_ID[pkt.severity] ?? 0);
  dv.setUint32(8, (pkt.tick ?? 0) >>> 0, true);
  dv.setUint16(12, (pkt.cpu ?? 0) & 0xffff, true);
  const srcId = SOURCE_TAG_TO_ID[resolveSourceTag(pkt)] ?? 1;
  const rawCorr = Number(pkt.corrId ?? 0);
  const corrEnc = Number.isFinite(rawCorr) ? Math.min(0xfff, Math.max(0, Math.trunc(rawCorr))) : 0;
  dv.setUint16(14, (payload.length > 0 ? 1 : 0) | ((srcId & 0x7) << 1) | ((corrEnc & 0xfff) << 4), true);
  dv.setInt32(16, (pkt.srcPid ?? 0) | 0, true);
  dv.setInt32(20, (pkt.dstPid ?? 0) | 0, true);
  dv.setUint32(24, (pkt.srcUid ?? 0) >>> 0, true);
  dv.setUint16(28, (pkt.srcPrio ?? 0) & 0xffff, true);
  dv.setUint16(30, (pkt.sigNum ?? 0) & 0xffff, true);
  dv.setInt32(32, errCodeToNum(pkt.errCode), true);
  dv.setUint32(36, (pkt.dcmd ?? 0) >>> 0, true);
  dv.setUint16(40, (pkt.kevClass ?? 0) & 0xffff, true);
  dv.setUint16(42, (pkt.kevEvent ?? 0) & 0xffff, true);
  dv.setUint16(44, srcB.length, true);
  dv.setUint16(46, dstB.length, true);
  dv.setUint16(48, opB.length, true);
  dv.setUint16(50, abB.length, true);
  dv.setUint16(52, errB.length, true);
  dv.setUint16(54, infoB.length, true);
  dv.setUint16(56, inferStructType(pkt), true);
  dv.setUint16(58, payload.length, true);
  let off = AQNX_HDR_LEN;
  for (const part of [srcB, dstB, opB, abB, errB, infoB, payload]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

/** Encode QnxTracePacket[] into a binary PCAPNG buffer. */
export function encodePcapng(packets, meta = {}) {
  if (!Array.isArray(packets)) throw new TypeError('packets must be an array');
  const enc = new TextEncoder();
  const blocks = [];
  const shbOpts = concatBytes([
    buildOption(3, enc.encode(meta.os ?? 'QNX 8.0.0 x86_64')),
    buildOption(4, enc.encode(meta.app ?? 'AegisQNX Kernel Trace Debugger')),
    buildOptEnd(),
  ]);
  const shbTotal = 28 + shbOpts.length;
  const shb = new Uint8Array(shbTotal);
  const shbDv = new DataView(shb.buffer);
  shbDv.setUint32(0, SHB_BLOCK_TYPE, true);
  shbDv.setUint32(4, shbTotal, true);
  shbDv.setUint32(8, SHB_BYTE_ORDER_MAGIC, true);
  shbDv.setUint16(12, 1, true);
  shbDv.setUint16(14, 0, true);
  shbDv.setInt32(16, -1, true);
  shbDv.setInt32(20, -1, true);
  shb.set(shbOpts, 24);
  shbDv.setUint32(shbTotal - 4, shbTotal, true);
  blocks.push(shb);

  const idbOpts = concatBytes([
    buildOption(2, enc.encode(meta.iface ?? 'qnx8-neutrino-ipc')),
    buildOption(9, new Uint8Array([6])),
    buildOptEnd(),
  ]);
  const idbTotal = 20 + idbOpts.length;
  const idb = new Uint8Array(idbTotal);
  const idbDv = new DataView(idb.buffer);
  idbDv.setUint32(0, IDB_BLOCK_TYPE, true);
  idbDv.setUint32(4, idbTotal, true);
  idbDv.setUint16(8, LINKTYPE_USER0, true);
  idbDv.setUint16(10, 0, true);
  idbDv.setUint32(12, AQNX_SNAPLEN, true);
  idb.set(idbOpts, 16);
  idbDv.setUint32(idbTotal - 4, idbTotal, true);
  blocks.push(idb);

  for (const pkt of packets) {
    const pktBytes = encodeAqnxPacket(pkt, enc);
    const capLen = pktBytes.length;
    const paddedCap = align4(capLen);
    const epbTotal = 32 + paddedCap;
    const epb = new Uint8Array(epbTotal);
    const dv = new DataView(epb.buffer);
    const rawTs = pkt.tUs ?? Number(pkt.tSec ?? 0) * 1_000_000;
    const tsUs = typeof rawTs === 'bigint'
      ? (rawTs > 0n ? rawTs : 0n)
      : BigInt(Number.isFinite(rawTs) ? Math.max(0, Math.round(rawTs)) : 0);
    dv.setUint32(0, EPB_BLOCK_TYPE, true);
    dv.setUint32(4, epbTotal, true);
    dv.setUint32(8, 0, true);
    dv.setUint32(12, Number((tsUs >> 32n) & 0xffffffffn), true);
    dv.setUint32(16, Number(tsUs & 0xffffffffn), true);
    dv.setUint32(20, capLen, true);
    dv.setUint32(24, capLen, true);
    epb.set(pktBytes, 28);
    dv.setUint32(epbTotal - 4, epbTotal, true);
    blocks.push(epb);
  }
  return concatBytes(blocks);
}

function readStructField(dv, rawBytes, spec) {
  const { offset, cType, unit, precision, hex } = spec;
  if (cType === 'double') {
    return {
      name: spec.name,
      cType,
      value: `${dv.getFloat64(offset, true).toFixed(precision)}${unit}`,
      offset,
      length: spec.length,
    };
  }
  let value;
  if (cType === 'int8_t') value = String(dv.getInt8(offset));
  else if (cType === 'uint8_t[3]') value = Array.from(rawBytes.subarray(offset, offset + 3), (b) => b.toString(16).padStart(2, '0')).join('');
  else if (cType === 'uint16_t') value = String(dv.getUint16(offset, true));
  else if (cType === 'uint32_t') value = dv.getUint32(offset, true);
  else if (cType === 'int32_t' || cType === 'pid_t') value = String(dv.getInt32(offset, true));
  else if (cType === 'uint64_t' || cType === 'shm_handle_t') value = dv.getBigUint64(offset, true);
  else throw new Error(`Unsupported ABI field type: ${cType}`);
  if (hex && cType === 'uint32_t') value = `0x${value.toString(16).padStart(8, '0')}`;
  else if (hex && typeof value !== 'string') value = `0x${value.toString(16).padStart(spec.length * 2, '0')}`;
  else if (hex && cType !== 'uint8_t[3]') value = `0x${value}`;
  else value = `${value}${unit}`;
  return { name: spec.name, cType: spec.cType, value: String(value), offset: spec.offset, length: spec.length };
}

export function buildPcapngStructLayers(structId, rawBytes, meta) {
  const layers = [{
    id: 'pcapng',
    title: 'PCAPNG Frame (LINKTYPE_USER0 / AQNX)',
    badge: `${meta.tsUs} us`,
    defaultOpen: structId === 0,
    fields: [
      { name: 'src -> dst', cType: 'qnx_endpoint', value: `${meta.src} (pid=${meta.srcPid}, uid=${meta.srcUid}, p${meta.srcPrio}) -> ${meta.dst} (pid=${meta.dstPid})`, offset: 0, length: 0 },
      { name: 'op', cType: 'char*', value: meta.op, offset: 0, length: 0 },
      { name: 'status', cType: 'errno_t', value: meta.errCode, offset: 0, length: 0 },
      { name: 'ability', cType: 'char*', value: meta.abilityName || 'none', offset: 0, length: 0 },
      ...(meta.corrId ? [{ name: 'corr_id', cType: 'uint32_t', value: String(meta.corrId), offset: 0, length: 0 }] : []),
    ],
  }];
  let defaultSlice = { offset: 0, length: Math.min(8, rawBytes.length), name: 'payload' };
  const layout = Object.hasOwn(STRUCT_LAYOUTS, structId) ? STRUCT_LAYOUTS[structId] : undefined;
  if (!layout || rawBytes.length < layout.size) return { defaultSlice, layers };
  const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  defaultSlice = { ...layout.defaultSlice };
  layers.unshift({
    id: structId === 7 ? 'kev' : 'c11',
    title: structId === 7 ? 'QNX 8.0 Kernel Trace Event (.kev)' : `C11 Struct: ${STRUCT_ID_NAMES[structId]}`,
    badge: `${layout.size} B`,
    defaultOpen: true,
    fields: layout.fields.map((spec) => readStructField(dv, rawBytes, spec)),
  });
  return { defaultSlice, layers };
}

function parseIdbOptions(bytes, start, end, littleEndian, dv, iface) {
  let cursor = start;
  while (cursor + 4 <= end) {
    const code = dv.getUint16(cursor, littleEndian);
    const len = dv.getUint16(cursor + 2, littleEndian);
    cursor += 4;
    if (cursor + len > end) throw new Error('Invalid .pcapng: IDB option exceeds block bounds');
    if (code === 0) {
      if (len !== 0) throw new Error('Invalid .pcapng: nonzero end-of-options length');
      return;
    }
    if (code === 9) {
      if (len !== 1) throw new Error('Invalid .pcapng: if_tsresol length must be 1');
      const raw = dv.getUint8(cursor);
      iface.tsBase = (raw & 0x80) !== 0 ? 2 : 10;
      iface.tsExponent = raw & 0x7f;
    }
    cursor += align4(len);
    if (cursor > end) throw new Error('Invalid .pcapng: IDB option padding exceeds block bounds');
  }
  if (cursor !== end) throw new Error('Invalid .pcapng: truncated IDB option header');
}

function normalizeTimestampToUs(raw, iface) {
  const base = iface?.tsBase ?? 10;
  const exponent = iface?.tsExponent ?? 6;
  const ticksPerSecond = base === 2 ? 1n << BigInt(exponent) : 10n ** BigInt(exponent);
  return (raw * 1000000n) / ticksPerSecond;
}

function isZeroTail(bytes, off) {
  for (let i = off; i < bytes.length; i += 1) if (bytes[i] !== 0) return false;
  return true;
}

/** Decode PCAPNG into QnxTracePacket[] and interface metadata. */
export function decodePcapng(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const rawMax = options.maxPackets ?? DEFAULT_MAX_PACKETS;
  if (!Number.isSafeInteger(rawMax) || rawMax < 0) throw new RangeError('maxPackets must be a non-negative safe integer');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder('utf-8');
  const packets = [];
  const interfaces = [];
  if (bytes.length < 28) throw new Error('Invalid .pcapng file: shorter than 28-byte Section Header Block');
  if (dv.getUint32(0, true) !== SHB_BLOCK_TYPE && dv.getUint32(0, false) !== SHB_BLOCK_TYPE) {
    throw new Error('Invalid .pcapng file: missing Section Header Block (0x0A0D0D0A)');
  }
  let littleEndian = true;
  let prevUs = 0;
  let off = 0;
  while (off < bytes.length) {
    if (isZeroTail(bytes, off)) break;
    if (off + 12 > bytes.length) throw new Error('Invalid .pcapng: truncated block header');
    let bType = dv.getUint32(off, littleEndian);
    if (dv.getUint32(off, true) === SHB_BLOCK_TYPE || dv.getUint32(off, false) === SHB_BLOCK_TYPE) {
      if (off + 28 > bytes.length) throw new Error('Invalid .pcapng: truncated Section Header Block');
      const magicLE = dv.getUint32(off + 8, true);
      const magicBE = dv.getUint32(off + 8, false);
      if (magicLE === SHB_BYTE_ORDER_MAGIC) littleEndian = true;
      else if (magicBE === SHB_BYTE_ORDER_MAGIC) littleEndian = false;
      else throw new Error('Invalid .pcapng: invalid SHB byte-order magic');
      bType = SHB_BLOCK_TYPE;
    }
    const blockLen = dv.getUint32(off + 4, littleEndian);
    if (blockLen < 12 || blockLen % 4 !== 0 || off + blockLen > bytes.length) {
      throw new Error('Invalid .pcapng: invalid or truncated block length');
    }
    const trailingLen = dv.getUint32(off + blockLen - 4, littleEndian);
    if (trailingLen !== blockLen) throw new Error('Invalid .pcapng: leading/trailing block length mismatch');
    if (bType === SHB_BLOCK_TYPE) {
      if (blockLen < 28) throw new Error('Invalid .pcapng: SHB length must be at least 28 bytes');
      interfaces.length = 0;
    } else if (bType === IDB_BLOCK_TYPE) {
      if (blockLen < 20) throw new Error('Invalid .pcapng: IDB length must be at least 20 bytes');
      const iface = {
        linkType: dv.getUint16(off + 8, littleEndian),
        snapLen: dv.getUint32(off + 12, littleEndian),
        tsBase: 10,
        tsExponent: 6,
      };
      parseIdbOptions(bytes, off + 16, off + blockLen - 4, littleEndian, dv, iface);
      interfaces.push(iface);
    } else if (bType === EPB_BLOCK_TYPE) {
      if (blockLen < 32) throw new Error('Invalid .pcapng: EPB length must be at least 32 bytes');
      const capLen = dv.getUint32(off + 20, littleEndian);
      if (capLen > blockLen - 32) throw new Error('Invalid .pcapng: EPB captured length exceeds block payload');
      if (packets.length >= rawMax) {
        off += blockLen;
        continue;
      }
      const interfaceId = dv.getUint32(off + 8, littleEndian);
      const tsHigh = BigInt(dv.getUint32(off + 12, littleEndian));
      const tsLow = BigInt(dv.getUint32(off + 16, littleEndian));
      const tsUsBig = normalizeTimestampToUs((tsHigh << 32n) | tsLow, interfaces[interfaceId]);
      const tsUs = Number(tsUsBig);
      const dataStart = off + 28;
      const pktData = bytes.subarray(dataStart, dataStart + capLen);
      const deltaUs = packets.length === 0 ? 0 : Math.max(0, tsUs - prevUs);
      prevUs = tsUs;
      const hasMagic = pktData.length >= 4 && AQNX_MAGIC.every((value, index) => pktData[index] === value);
      if (hasMagic && pktData.length < AQNX_HDR_LEN) throw new Error('Invalid .pcapng: truncated AQNX header');
      if (hasMagic) {
        const pdv = new DataView(pktData.buffer, pktData.byteOffset, pktData.byteLength);
        if (pdv.getUint8(4) !== 1) throw new Error('Invalid .pcapng: unsupported AQNX version');
        const arch = pdv.getUint8(5) === 1 ? 'mono' : 'qnx';
        const proto = ID_TO_PROTO[pdv.getUint8(6)] ?? 'RESMGR';
        const severity = ID_TO_SEV[pdv.getUint8(7)] ?? 'nominal';
        const tick = pdv.getUint32(8, true);
        const cpu = pdv.getUint16(12, true);
        const aqFlags = pdv.getUint16(14, true);
        const srcTag = ID_TO_SOURCE_TAG[(aqFlags >> 1) & 0x7] ?? 'kev';
        const corrBits = (aqFlags >> 4) & 0xfff;
        const corrId = corrBits > 0 ? corrBits : undefined;
        const srcPid = pdv.getInt32(16, true);
        const dstPid = pdv.getInt32(20, true);
        const srcUid = pdv.getUint32(24, true);
        const srcPrio = pdv.getUint16(28, true);
        const sigNum = pdv.getUint16(30, true);
        const dcmd = pdv.getUint32(36, true);
        const kevClass = pdv.getUint16(40, true);
        const kevEvent = pdv.getUint16(42, true);
        const srcLen = pdv.getUint16(44, true);
        const dstLen = pdv.getUint16(46, true);
        const opLen = pdv.getUint16(48, true);
        const abLen = pdv.getUint16(50, true);
        const errLen = pdv.getUint16(52, true);
        const infoLen = pdv.getUint16(54, true);
        const structId = pdv.getUint16(56, true);
        const payloadLen = pdv.getUint16(58, true);
        let cursor = AQNX_HDR_LEN;
        const readStr = (len) => {
          if (!Number.isSafeInteger(cursor + len) || cursor + len > pktData.length) {
            throw new Error('Invalid .pcapng: AQNX metadata exceeds packet bounds');
          }
          const value = dec.decode(pktData.subarray(cursor, cursor + len));
          cursor += len;
          return value;
        };
        const src = readStr(srcLen);
        const dst = readStr(dstLen);
        const op = readStr(opLen);
        const abilityName = readStr(abLen);
        const errCode = readStr(errLen);
        const info = readStr(infoLen);
        if (cursor + payloadLen > pktData.length) throw new Error('Invalid .pcapng: AQNX payload exceeds packet bounds');
        const rawBytes = pktData.slice(cursor, cursor + payloadLen);
        const { defaultSlice, layers } = buildPcapngStructLayers(structId, rawBytes, {
          tsUs, src, srcPid, srcUid, srcPrio, dst, dstPid, op, errCode, abilityName, corrId,
        });
        packets.push({
          no: packets.length + 1,
          frameIndex: Math.max(0, tick - 1),
          tick,
          tSec: Number((tsUs / 1_000_000).toFixed(6)),
          tUs: tsUs,
          deltaUs,
          arch,
          proto,
          severity,
          src,
          srcPid,
          srcUid,
          srcPrio,
          dst,
          dstPid,
          op,
          errCode,
          sigNum,
          abilityName,
          abilityMask: errCode === 'EPERM' || errCode === 'ESRCH' || srcUid === 200 ? 'R-LI' : 'RNLI',
          len: rawBytes.length,
          info,
          rawBytes,
          abiLabel: STRUCT_ID_NAMES[structId] ?? `PCAPNG Import (DLT 147 · ${rawBytes.length}B payload)`,
          sourceTag: srcTag,
          corrId,
          kevClass: srcTag === 'kev' ? kevClass : undefined,
          kevEvent,
          cpu,
          dcmd,
          defaultSlice,
          layers,
        });
      } else {
        const rawBytes = pktData.slice();
        packets.push({
          no: packets.length + 1,
          frameIndex: 0,
          tick: packets.length + 1,
          tSec: Number((tsUs / 1_000_000).toFixed(6)),
          tUs: tsUs,
          deltaUs,
          arch: 'qnx',
          proto: 'RESMGR',
          severity: 'nominal',
          src: 'pcapng',
          srcPid: 0,
          srcUid: 0,
          srcPrio: 0,
          dst: 'wire',
          op: `PCAPNG EPB (${rawBytes.length}B)`,
          errCode: 'EOK',
          sigNum: 0,
          abilityName: 'wire-capture',
          abilityMask: 'RAW',
          len: rawBytes.length,
          info: `Raw PCAPNG packet #${packets.length + 1} (${rawBytes.length} bytes)`,
          rawBytes,
          abiLabel: `Raw PCAPNG (${rawBytes.length}B)`,
          sourceTag: 'wire',
          defaultSlice: { offset: 0, length: Math.min(16, rawBytes.length), name: 'raw_frame' },
          layers: [{
            id: 'raw',
            title: 'PCAPNG Raw Frame',
            defaultOpen: true,
            fields: [{ name: 'cap_len', cType: 'uint32_t', value: `${rawBytes.length} bytes`, offset: 0, length: Math.min(16, rawBytes.length) }],
          }],
        });
      }
    }
    off += blockLen;
  }
  return { interfaces, packets, littleEndian };
}
