/**
 * RFC-compliant PCAPNG binary encoder & decoder for QNX 8.0 Kernel & IPC Traces.
 * Uses LINKTYPE_USER0 (147) with the self-describing "AQNX" wire envelope so
 * captures round-trip losslessly AND dissect natively in desktop Wireshark via qnx_ipc.lua.
 * Pure ESM with zero dependencies (runs in both Node.js and Web Browsers).
 */

const SHB_BLOCK_TYPE = 0x0a0d0d0a;
const IDB_BLOCK_TYPE = 0x00000001;
const EPB_BLOCK_TYPE = 0x00000006;
const SHB_BYTE_ORDER_MAGIC = 0x1a2b3c4d;
const LINKTYPE_USER0 = 147;
const AQNX_MAGIC = [0x41, 0x51, 0x4e, 0x58]; // "AQNX"
const AQNX_HDR_LEN = 60;

const PROTO_TO_ID = {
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
};

const ID_TO_PROTO = Object.fromEntries(Object.entries(PROTO_TO_ID).map(([k, v]) => [v, k]));

const SEV_TO_ID = {
  nominal: 0,
  allow: 1,
  warn: 2,
  crit: 3,
};

const ID_TO_SEV = ['nominal', 'allow', 'warn', 'crit'];

function align4(n) {
  return (n + 3) & ~3;
}

function buildOption(code, valueBytes) {
  const padded = align4(valueBytes.length);
  const out = new Uint8Array(4 + padded);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, code, true);
  dv.setUint16(2, valueBytes.length, true);
  out.set(valueBytes, 4);
  return out;
}

function buildOptEnd() {
  return new Uint8Array(4); // code=0, len=0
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

const SOURCE_TAG_TO_ID = {
  wire: 1,
  kev: 2,
  crafted: 3,
  derived: 4,
};

const ID_TO_SOURCE_TAG = {
  1: 'wire',
  2: 'kev',
  3: 'crafted',
  4: 'derived',
};

function resolveSourceTag(pkt) {
  if (pkt.sourceTag && SOURCE_TAG_TO_ID[pkt.sourceTag]) return pkt.sourceTag;
  if (pkt.kevClass !== undefined && pkt.kevClass !== null) return 'kev';
  return 'wire';
}

function inferStructType(pkt) {
  const abi = (pkt.abiLabel ?? '').toLowerCase();
  if (abi.includes('aegis_scan_t')) return 1;
  if (abi.includes('aegis_cmd_t')) return 2;
  if (abi.includes('aegis_motor_cmd_t')) return 3;
  if (abi.includes('aegis_motor_status_t')) return 4;
  if (abi.includes('aegis_actuator_status_t')) return 5;
  if (abi.includes('_pulse')) return 6;
  if (abi.includes('.kev')) return 7;
  if (abi.includes('aegis_lidar_shm_t')) return 8;
  const op = (pkt.op ?? '').toUpperCase();
  if (op.includes('GET_LIDAR_SHM')) return 8;
  if (op.includes('SET_SCAN') || op.includes('WAIT_SCAN')) return 1;
  if (op.includes('SET_TORQUE') || op.includes('TORQUE_CUT')) return 3;
  if (op.includes('WAIT_MOTOR')) return 4;
  if (op.includes('WAIT_STATUS')) return 5;
  if (op.includes('SET_CMD')) return 2;
  return 0;
}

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

function encodeAqnxPacket(pkt, encoder) {
  const srcB = encoder.encode(pkt.src ?? '');
  const dstB = encoder.encode(pkt.dst ?? '');
  const opB = encoder.encode(pkt.op ?? '');
  const abB = encoder.encode(pkt.abilityName ?? '');
  const errB = encoder.encode(pkt.errCode ?? 'EOK');
  const infoB = encoder.encode(pkt.info ?? '');
  const metaLen = srcB.length + dstB.length + opB.length + abB.length + errB.length + infoB.length;
  const maxPayloadLen = Math.max(0, 65535 - AQNX_HDR_LEN - metaLen);
  const rawPayload = pkt.rawBytes instanceof Uint8Array ? pkt.rawBytes : new Uint8Array(0);
  const payload = rawPayload.length > maxPayloadLen ? rawPayload.subarray(0, maxPayloadLen) : rawPayload;

  const totalLen = AQNX_HDR_LEN + metaLen + payload.length;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);

  out.set(AQNX_MAGIC, 0);
  dv.setUint8(4, 1); // version
  dv.setUint8(5, pkt.arch === 'mono' ? 1 : 0);
  dv.setUint8(6, PROTO_TO_ID[pkt.proto] ?? 7);
  dv.setUint8(7, SEV_TO_ID[pkt.severity] ?? 0);
  dv.setUint32(8, (pkt.tick ?? 0) >>> 0, true);
  dv.setUint16(12, (pkt.cpu ?? 0) & 0xffff, true);
  const srcId = SOURCE_TAG_TO_ID[resolveSourceTag(pkt)] ?? 1;
  const corrEnc = Math.min(0xfff, Math.max(0, Number(pkt.corrId ?? 0) | 0));
  const flagsVal = (payload.length > 0 ? 1 : 0) | ((srcId & 0x7) << 1) | ((corrEnc & 0xfff) << 4);
  dv.setUint16(14, flagsVal, true);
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

/**
 * Encode QnxTracePacket[] into an RFC-compliant binary `.pcapng` buffer.
 * @param {Array<Record<string, any>>} packets
 * @param {{ os?: string; app?: string; iface?: string }} [meta]
 * @returns {Uint8Array}
 */
export function encodePcapng(packets, meta = {}) {
  const enc = new TextEncoder();
  const blocks = [];

  // 1. Section Header Block (SHB)
  const shbOpts = concatBytes([
    buildOption(3, enc.encode(meta.os ?? 'QNX 8.0.0 x86_64')), // shb_os
    buildOption(4, enc.encode(meta.app ?? 'AegisQNX Kernel Trace Debugger')), // shb_userappl
    buildOptEnd(),
  ]);
  const shbTotal = 28 + shbOpts.length;
  const shb = new Uint8Array(shbTotal);
  const shbDv = new DataView(shb.buffer);
  shbDv.setUint32(0, SHB_BLOCK_TYPE, true);
  shbDv.setUint32(4, shbTotal, true);
  shbDv.setUint32(8, SHB_BYTE_ORDER_MAGIC, true);
  shbDv.setUint16(12, 1, true); // major 1
  shbDv.setUint16(14, 0, true); // minor 0
  shbDv.setInt32(16, -1, true); // section_length = -1 (64-bit unknown)
  shbDv.setInt32(20, -1, true);
  shb.set(shbOpts, 24);
  shbDv.setUint32(shbTotal - 4, shbTotal, true);
  blocks.push(shb);

  // 2. Interface Description Block (IDB) - LINKTYPE_USER0 (147), microsecond resolution (10^-6)
  const tsResol = new Uint8Array([6]);
  const idbOpts = concatBytes([
    buildOption(2, enc.encode(meta.iface ?? 'qnx8-neutrino-ipc')), // if_name
    buildOption(9, tsResol), // if_tsresol = 10^-6
    buildOptEnd(),
  ]);
  const idbTotal = 20 + idbOpts.length;
  const idb = new Uint8Array(idbTotal);
  const idbDv = new DataView(idb.buffer);
  idbDv.setUint32(0, IDB_BLOCK_TYPE, true);
  idbDv.setUint32(4, idbTotal, true);
  idbDv.setUint16(8, LINKTYPE_USER0, true);
  idbDv.setUint16(10, 0, true); // reserved
  idbDv.setUint32(12, 65535, true); // snaplen
  idb.set(idbOpts, 16);
  idbDv.setUint32(idbTotal - 4, idbTotal, true);
  blocks.push(idb);

  // 3. Enhanced Packet Blocks (EPB)
  for (let i = 0; i < packets.length; i += 1) {
    const pkt = packets[i];
    const pktBytes = encodeAqnxPacket(pkt, enc);
    const capLen = pktBytes.length;
    const paddedCap = align4(capLen);
    const epbTotal = 32 + paddedCap;
    const epb = new Uint8Array(epbTotal);
    const dv = new DataView(epb.buffer);

    const rawTs = pkt.tUs ?? (pkt.tSec ?? 0) * 1_000_000;
    const tsUs = BigInt(Number.isFinite(rawTs) ? Math.max(0, Math.round(rawTs)) : 0);
    const tsHigh = Number((tsUs >> 32n) & 0xffffffffn);
    const tsLow = Number(tsUs & 0xffffffffn);

    dv.setUint32(0, EPB_BLOCK_TYPE, true);
    dv.setUint32(4, epbTotal, true);
    dv.setUint32(8, 0, true); // interface_id 0
    dv.setUint32(12, tsHigh, true);
    dv.setUint32(16, tsLow, true);
    dv.setUint32(20, capLen, true);
    dv.setUint32(24, capLen, true);
    epb.set(pktBytes, 28);
    dv.setUint32(epbTotal - 4, epbTotal, true);
    blocks.push(epb);
  }

  return concatBytes(blocks);
}

/**
 * Decode a binary `.pcapng` buffer into QnxTracePacket[] and section metadata.
 * Supports AQNX frames cleanly and gracefully decodes generic PCAPNG packets as hex frames.
 * @param {Uint8Array | ArrayBuffer} input
 */
export function decodePcapng(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder('utf-8');
  const packets = [];
  const interfaces = [];
  if (bytes.length < 28) {
    throw new Error('Invalid .pcapng file: shorter than 28-byte Section Header Block');
  }
  const firstType = dv.getUint32(0, true);
  const firstTypeBE = dv.getUint32(0, false);
  if (firstType !== SHB_BLOCK_TYPE && firstTypeBE !== SHB_BLOCK_TYPE) {
    throw new Error('Invalid .pcapng file: missing Section Header Block (0x0A0D0D0A)');
  }
  let littleEndian = true;
  let prevUs = 0;
  let off = 0;

  while (off + 12 <= bytes.length) {
    const bType = dv.getUint32(off, littleEndian);
    if (bType === SHB_BLOCK_TYPE) {
      // Detect endianness from byte-order magic at offset +8
      const magicLE = dv.getUint32(off + 8, true);
      littleEndian = magicLE === SHB_BYTE_ORDER_MAGIC;
    }
    const blockLen = dv.getUint32(off + 4, littleEndian);
    if (blockLen < 12 || blockLen % 4 !== 0 || off + blockLen > bytes.length) {
      break;
    }

    if (bType === IDB_BLOCK_TYPE && blockLen >= 20) {
      const linkType = dv.getUint16(off + 8, littleEndian);
      const snapLen = dv.getUint32(off + 12, littleEndian);
      interfaces.push({ linkType, snapLen });
    } else if (bType === EPB_BLOCK_TYPE && blockLen >= 32) {
      const tsHigh = BigInt(dv.getUint32(off + 12, littleEndian));
      const tsLow = BigInt(dv.getUint32(off + 16, littleEndian));
      const tsUs = Number((tsHigh << 32n) | tsLow);
      const capLen = dv.getUint32(off + 20, littleEndian);
      const dataStart = off + 28;
      const pktData = bytes.subarray(dataStart, Math.min(dataStart + capLen, off + blockLen - 4));

      const deltaUs = packets.length === 0 ? 0 : Math.max(0, tsUs - prevUs);
      prevUs = tsUs;

      const isAqnx =
        pktData.length >= AQNX_HDR_LEN &&
        pktData[0] === AQNX_MAGIC[0] &&
        pktData[1] === AQNX_MAGIC[1] &&
        pktData[2] === AQNX_MAGIC[2] &&
        pktData[3] === AQNX_MAGIC[3];

      if (isAqnx) {
        const pdv = new DataView(pktData.buffer, pktData.byteOffset, pktData.byteLength);
        const arch = pdv.getUint8(5) === 1 ? 'mono' : 'qnx';
        const proto = ID_TO_PROTO[pdv.getUint8(6)] ?? 'RESMGR';
        const severity = ID_TO_SEV[pdv.getUint8(7)] ?? 'nominal';
        const tick = pdv.getUint32(8, true);
function buildPcapngStructLayers(structId, rawBytes, meta) {
  const layers = [
    {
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
    },
  ];
  let defaultSlice = { offset: 0, length: Math.min(8, rawBytes.length), name: 'payload' };
  const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  if (structId === 1 && rawBytes.length >= 72) {
    defaultSlice = { offset: 24, length: 8, name: 'obstacle_dist_m' };
    layers.unshift({
      id: 'c11',
      title: 'C11 Struct: aegis_scan_t (72B LE)',
      badge: '72 B',
      defaultOpen: true,
      fields: [
        { name: 'tick', cType: 'uint32_t', value: String(dv.getUint32(0, true)), offset: 0, length: 4 },
        { name: 'hazard_active', cType: 'uint32_t', value: String(dv.getUint32(4, true)), offset: 4, length: 4 },
        { name: 'ego_speed_mps', cType: 'double', value: `${dv.getFloat64(16, true).toFixed(3)} m/s`, offset: 16, length: 8 },
        { name: 'obstacle_dist_m', cType: 'double', value: `${dv.getFloat64(24, true).toFixed(3)} m`, offset: 24, length: 8 },
        { name: 'obstacle_rel_mps', cType: 'double', value: `${dv.getFloat64(32, true).toFixed(3)} m/s`, offset: 32, length: 8 },
      ],
    });
  } else if (structId === 2 && rawBytes.length >= 40) {
    defaultSlice = { offset: 16, length: 8, name: 'brake_pct' };
    layers.unshift({
      id: 'c11',
      title: 'C11 Struct: aegis_cmd_t (40B LE)',
      badge: '40 B',
      defaultOpen: true,
      fields: [
        { name: 'tick', cType: 'uint32_t', value: String(dv.getUint32(0, true)), offset: 0, length: 4 },
        { name: 'aeb_active', cType: 'uint32_t', value: String(dv.getUint32(4, true)), offset: 4, length: 4 },
        { name: 'source_pid', cType: 'int32_t', value: String(dv.getInt32(8, true)), offset: 8, length: 4 },
        { name: 'brake_pct', cType: 'double', value: `${dv.getFloat64(16, true).toFixed(1)}%`, offset: 16, length: 8 },
        { name: 'motor_torque_nm', cType: 'double', value: `${dv.getFloat64(24, true).toFixed(1)} N*m`, offset: 24, length: 8 },
        { name: 'steer_rad', cType: 'double', value: `${dv.getFloat64(32, true).toFixed(4)} rad`, offset: 32, length: 8 },
      ],
    });
  } else if (structId === 3 && rawBytes.length >= 40) {
    defaultSlice = { offset: 16, length: 8, name: 'torque_nm' };
    layers.unshift({
      id: 'c11',
      title: 'C11 Struct: aegis_motor_cmd_t (40B LE)',
      badge: '40 B',
      defaultOpen: true,
      fields: [
        { name: 'tick', cType: 'uint32_t', value: String(dv.getUint32(0, true)), offset: 0, length: 4 },
        { name: 'torque_cut', cType: 'uint32_t', value: String(dv.getUint32(4, true)), offset: 4, length: 4 },
        { name: 'source_pid', cType: 'int32_t', value: String(dv.getInt32(8, true)), offset: 8, length: 4 },
        { name: 'mode', cType: 'uint32_t', value: String(dv.getUint32(12, true)), offset: 12, length: 4 },
        { name: 'torque_nm', cType: 'double', value: `${dv.getFloat64(16, true).toFixed(1)} N*m`, offset: 16, length: 8 },
        { name: 'regen_pct', cType: 'double', value: `${dv.getFloat64(24, true).toFixed(1)}%`, offset: 24, length: 8 },
        { name: 'target_speed_mps', cType: 'double', value: `${dv.getFloat64(32, true).toFixed(2)} m/s`, offset: 32, length: 8 },
      ],
    });
  } else if (structId === 4 && rawBytes.length >= 72) {
    defaultSlice = { offset: 40, length: 8, name: 'motor_torque_nm' };
    layers.unshift({
      id: 'c11',
      title: 'C11 Struct: aegis_motor_status_t (72B LE)',
      badge: '72 B',
      defaultOpen: true,
      fields: [
        { name: 'current_tick', cType: 'uint32_t', value: String(dv.getUint32(0, true)), offset: 0, length: 4 },
        { name: 'rogue_blocks', cType: 'uint32_t', value: String(dv.getUint32(16, true)), offset: 16, length: 4 },
        { name: 'motor_torque_nm', cType: 'double', value: `${dv.getFloat64(40, true).toFixed(1)} N*m`, offset: 40, length: 8 },
        { name: 'motor_rpm', cType: 'double', value: `${dv.getFloat64(48, true).toFixed(0)} rpm`, offset: 48, length: 8 },
        { name: 'inverter_kw', cType: 'double', value: `${dv.getFloat64(56, true).toFixed(1)} kW`, offset: 56, length: 8 },
      ],
    });
  } else if (structId === 5 && rawBytes.length >= 64) {
    defaultSlice = { offset: 48, length: 8, name: 'brake_pct' };
    layers.unshift({
      id: 'c11',
      title: 'C11 Struct: aegis_actuator_status_t (64B LE)',
      badge: '64 B',
      defaultOpen: true,
      fields: [
        { name: 'current_tick', cType: 'uint32_t', value: String(dv.getUint32(0, true)), offset: 0, length: 4 },
        { name: 'rogue_blocks', cType: 'uint32_t', value: String(dv.getUint32(20, true)), offset: 20, length: 4 },
        { name: 'brake_pct', cType: 'double', value: `${dv.getFloat64(48, true).toFixed(1)}%`, offset: 48, length: 8 },
        { name: 'steer_rad', cType: 'double', value: `${dv.getFloat64(56, true).toFixed(4)} rad`, offset: 56, length: 8 },
      ],
    });
  } else if (structId === 6 && rawBytes.length >= 24) {
    defaultSlice = { offset: 8, length: 4, name: 'value.sival_int' };
    layers.unshift({
      id: 'c11',
      title: 'C11 Struct: struct _pulse (24B LE)',
      badge: '24 B',
      defaultOpen: true,
      fields: [
        { name: 'code', cType: 'int8_t', value: String(dv.getInt8(4)), offset: 4, length: 1 },
        { name: 'value.sival_int', cType: 'int32_t', value: String(dv.getInt32(8, true)), offset: 8, length: 4 },
      ],
    });
  } else if (structId === 7 && rawBytes.length >= 16) {
    defaultSlice = { offset: 4, length: 4, name: 'cycle_lsb' };
    layers.unshift({
      id: 'kev',
      title: 'QNX 8.0 Kernel Trace Event (.kev)',
      badge: `${rawBytes.length} B`,
      defaultOpen: true,
      fields: [
        { name: 'traceevent_header', cType: 'uint32_t', value: `0x${dv.getUint32(0, true).toString(16).padStart(8, '0')}`, offset: 0, length: 4 },
        { name: 'cycle_lsb', cType: 'uint32_t', value: `0x${dv.getUint32(4, true).toString(16).padStart(8, '0')}`, offset: 4, length: 4 },
        { name: 'data[1]', cType: 'uint32_t', value: `0x${dv.getUint32(8, true).toString(16).padStart(8, '0')}`, offset: 8, length: 4 },
        { name: 'data[2]', cType: 'uint32_t', value: `0x${dv.getUint32(12, true).toString(16).padStart(8, '0')}`, offset: 12, length: 4 },
      ],
    });
  } else if (structId === 8 && rawBytes.length >= 24) {
    defaultSlice = { offset: 0, length: 8, name: 'shm_handle' };
    layers.unshift({
      id: 'c11',
      title: 'C11 Struct: aegis_lidar_shm_t (24B LE)',
      badge: '24 B',
      defaultOpen: true,
      fields: [
        { name: 'shm_handle', cType: 'shm_handle_t', value: `0x${dv.getBigUint64(0, true).toString(16)}`, offset: 0, length: 8 },
        { name: 'tick', cType: 'uint32_t', value: String(dv.getUint32(8, true)), offset: 8, length: 4 },
        { name: 'ray_count', cType: 'uint32_t', value: String(dv.getUint32(12, true)), offset: 12, length: 4 },
        { name: 'authorized_pid', cType: 'pid_t', value: String(dv.getInt32(16, true)), offset: 16, length: 4 },
        { name: 'byte_len', cType: 'uint32_t', value: `${dv.getUint32(20, true)} B`, offset: 20, length: 4 },
      ],
    });
  }
  return { defaultSlice, layers };
}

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
          const s = dec.decode(pktData.subarray(cursor, cursor + len));
          cursor += len;
          return s;
        };
        const src = readStr(srcLen);
        const dst = readStr(dstLen);
        const op = readStr(opLen);
        const abilityName = readStr(abLen);
        const errCode = readStr(errLen);
        const info = readStr(infoLen);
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
          layers: [
            {
              id: 'raw',
              title: 'PCAPNG Raw Frame',
              defaultOpen: true,
              fields: [{ name: 'cap_len', cType: 'uint32_t', value: `${rawBytes.length} bytes`, offset: 0, length: Math.min(16, rawBytes.length) }],
            },
          ],
        });
      }
    }

    off += blockLen;
  }

  return { interfaces, packets, littleEndian };
}
