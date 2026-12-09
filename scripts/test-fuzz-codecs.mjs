#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGenericKev } from '../shared/kevSynth.mjs';
import { parseKev } from '../shared/kevParser.mjs';
import { decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';
import { compileDisplayFilter, getFilterCompletions } from '../shared/qnxFilterCore.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES = 640;

function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mutate(input, random, iteration) {
  let out = input.slice();
  if (iteration % 5 === 0) return out.slice(0, Math.floor(random() * (out.length + 1)));
  if (iteration % 11 === 0) return out.slice(Math.floor(random() * (out.length + 1)));
  const mutations = 1 + Math.floor(random() * 8);
  for (let i = 0; i < mutations && out.length > 0; i += 1) {
    const offset = Math.floor(random() * out.length);
    out[offset] ^= 1 + Math.floor(random() * 255);
  }
  if (iteration % 7 === 0 && out.length > 0) {
    const at = Math.floor(random() * out.length);
    const shortened = new Uint8Array(out.length - 1);
    shortened.set(out.slice(0, at), 0);
    shortened.set(out.slice(at + 1), at);
    out = shortened;
  }
  return out;
}

function testKevFuzz() {
  const base = buildGenericKev({ seed: 0x51, durationMs: 24, fileName: 'fuzz.kev' });
  let accepted = 0;
  let rejected = 0;
  const random = prng(0xa3510001);
  const limits = [0, 1, 16, 256, 60000, Number.NaN, -10, Number.POSITIVE_INFINITY];
  for (let i = 0; i < CASES; i += 1) {
    const bytes = mutate(base, random, i);
    const maxEvents = limits[i % limits.length];
    let parsed;
    try {
      parsed = parseKev(bytes, { sourceFile: 'fuzz.kev', maxEvents });
    } catch (err) {
      assert.ok(err instanceof Error);
      rejected += 1;
      continue;
    }
    const expectedLimit = maxEvents === 0 || maxEvents < 0 ? 0 : Number.isFinite(maxEvents) ? Math.floor(maxEvents) : 60000;
    assert.ok(parsed.summary.rawRecordCount <= expectedLimit);
    assert.ok(parsed.packets.length <= expectedLimit);
    assert.ok(parsed.header.eventsOffset <= bytes.length);
    assert.equal(parsed.summary.rawRecordCount >= 0, true);
    accepted += 1;
  }
  for (const maxEvents of [0, -1]) {
    const result = parseKev(base, { maxEvents });
    assert.equal(result.summary.rawRecordCount, 0);
    assert.equal(result.packets.length, 0);
  }
  const lateHeader = new Uint8Array(70000);
  lateHeader.set(new TextEncoder().encode('TRACE_HEADER_BEGIN::TRACE_HEADER_END::'), 66000);
  assert.throws(() => parseKev(lateHeader), /missing TRACE_HEADER/);
  const hugeOffset = new TextEncoder().encode('TRACE_HEADER_BEGIN::TRACE_SYSPAGE_LEN::999999TRACE_HEADER_END::');
  assert.throws(() => parseKev(hugeOffset), /events offset exceeds/);

  const header = new TextEncoder().encode('TRACE_HEADER_BEGIN::TRACE_LITTLE_ENDIAN::TRUE TRACE_CYCLES_PER_SEC::1000000000TRACE_HEADER_END::');
  const adversarial = new Uint8Array(header.length + 300 * 68 * 16);
  adversarial.set(header);
  const dv = new DataView(adversarial.buffer);
  let off = header.length;
  for (let key = 0; key < 300; key += 1) {
    for (let part = 0; part < 68; part += 1) {
      const structType = part === 0 ? 1 : part === 67 ? 3 : 2;
      const cls = 6;
      const ev = key & 0x3ff;
      dv.setUint32(off, (structType << 30) | ((key % 64) << 24) | (cls << 10) | ev, true);
      off += 16;
    }
  }
  const bounded = parseKev(adversarial, { maxEvents: 50000 });
  assert.ok(bounded.summary.rawRecordCount <= 50000);
  assert.ok(accepted > 0 && rejected > 0);
  console.log(`[PASS] parseKev deterministic/adversarial mutations=${CASES}, accepted=${accepted}, rejected=${rejected}, combine keys=300 chunks/key=68`);
}

function testRealCaptureCorpus() {
  const names = ['baseline_cruise', 'kill_lidar', 'segv_planner', 'cpu_flood', 'rogue_brake', 'rogue_motor', 'chaos_storm'];
  const random = prng(0xa3510011);
  let accepted = 0;
  let rejected = 0;
  let mutations = 0;
  for (let fileIndex = 0; fileIndex < names.length; fileIndex += 1) {
    const name = names[fileIndex];
    const bytes = fs.readFileSync(path.join(ROOT, 'captures', `${name}.kev`));
    const original = parseKev(bytes, { sourceFile: `${name}.kev`, maxEvents: 5000 });
    assert.ok(original.packets.length > 0, `${name} corpus must contain decodable packets`);
    for (let i = 0; i < 48; i += 1) {
      const candidate = mutate(bytes, random, i + fileIndex * 48);
      mutations += 1;
      try {
        const parsed = parseKev(candidate, { sourceFile: `${name}.kev`, maxEvents: 256 });
        assert.ok(parsed.summary.rawRecordCount <= 256);
        assert.ok(parsed.packets.length <= 256);
        assert.ok(parsed.header.eventsOffset <= candidate.length);
        accepted += 1;
      } catch (err) {
        assert.ok(err instanceof Error);
        rejected += 1;
      }
    }
  }
  assert.ok(accepted > 0 && rejected > 0);
  console.log(`[PASS] Real captures corpus=7/7, mutations=${mutations}, accepted=${accepted}, rejected=${rejected}`);
}

function bareBlock(type, body, littleEndian) {
  const total = 12 + ((body.length + 3) & ~3);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, type, littleEndian);
  dv.setUint32(4, total, littleEndian);
  out.set(body, 8);
  dv.setUint32(total - 4, total, littleEndian);
  return out;
}

function barePcapng(tsResolution, ticks, littleEndian) {
  const shbBody = new Uint8Array(16);
  const shbDv = new DataView(shbBody.buffer);
  shbDv.setUint32(0, 0x1a2b3c4d, littleEndian);
  shbDv.setUint16(4, 1, littleEndian);
  shbDv.setInt32(8, -1, littleEndian);
  shbDv.setInt32(12, -1, littleEndian);
  const idbBody = new Uint8Array(16);
  const idbDv = new DataView(idbBody.buffer);
  idbDv.setUint16(0, 147, littleEndian);
  idbDv.setUint32(4, 65535, littleEndian);
  idbDv.setUint16(8, 9, littleEndian);
  idbDv.setUint16(10, 1, littleEndian);
  idbDv.setUint8(12, tsResolution);
  const epbBody = new Uint8Array(20);
  const epbDv = new DataView(epbBody.buffer);
  epbDv.setUint32(0, 0, littleEndian);
  epbDv.setUint32(4, Number((ticks >> 32n) & 0xffffffffn), littleEndian);
  epbDv.setUint32(8, Number(ticks & 0xffffffffn), littleEndian);
  epbDv.setUint32(12, 0, littleEndian);
  epbDv.setUint32(16, 0, littleEndian);
  return Buffer.concat([bareBlock(0x0a0d0d0a, shbBody, littleEndian), bareBlock(1, idbBody, littleEndian), bareBlock(6, epbBody, littleEndian)]);
}

function randomPacket(random, index) {
  const size = index % 8 === 0 ? 0 : Math.floor(random() * 300);
  const rawBytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) rawBytes[i] = Math.floor(random() * 256);
  const labels = ['aegis_scan_t', 'aegis_cmd_t', 'aegis_motor_cmd_t', 'aegis_motor_status_t', 'aegis_actuator_status_t', 'struct _pulse', 'QNX 8.0 .kev', 'aegis_lidar_shm_t'];
  return {
    tick: index + 1,
    tUs: Math.floor(random() * 10000000),
    proto: ['RESMGR', 'ABILITY', 'PULSE', 'SIGNAL'][index % 4],
    severity: ['nominal', 'allow', 'warn', 'crit'][index % 4],
    src: `proc-${index}-é`,
    dst: `/dev/aegis/${index % 2 === 0 ? 'motor' : 'brake'}`,
    op: `OP_${index}`,
    errCode: index % 3 === 0 ? 'EPERM' : 'EOK',
    info: `case ${index} \\ "value"`,
    rawBytes,
    abiLabel: labels[index % labels.length],
  };
}

function testPcapngFuzz() {
  const random = prng(0xa3510002);
  const packets = Array.from({ length: 80 }, (_, i) => randomPacket(random, i));
  const encoded = encodePcapng(packets);
  const decoded = decodePcapng(encoded);
  assert.equal(decoded.packets.length, packets.length);
  for (let i = 0; i < packets.length; i += 1) {
    assert.equal(decoded.packets[i].src, packets[i].src);
    assert.equal(decoded.packets[i].op, packets[i].op);
    assert.deepEqual(decoded.packets[i].rawBytes, packets[i].rawBytes);
  }
  const zeroLimited = decodePcapng(encoded, { maxPackets: 0 });
  assert.equal(zeroLimited.packets.length, 0);
  assert.ok(zeroLimited.interfaces.length > 0, 'maxPackets=0 must still validate and return IDBs');
  assert.equal(decodePcapng(encoded, { maxPackets: 1 }).packets.length, 1);
  assert.throws(() => decodePcapng(encoded, { maxPackets: -1 }), /maxPackets/);
  const corruptShb = encoded.slice();
  corruptShb[8] ^= 1;
  assert.throws(() => decodePcapng(corruptShb, { maxPackets: 0 }), /byte-order magic/);
  for (let length = 1; length <= 11; length += 1) {
    const trailing = Buffer.concat([Buffer.from(encoded), Buffer.alloc(length)]);
    trailing[trailing.length - 1] = 1;
    assert.throws(() => decodePcapng(trailing, { maxPackets: 0 }), /truncated block header/);
  }
  const hostileNames = decodePcapng(encodePcapng([{ proto: '__proto__', severity: 'constructor', sourceTag: 'toString' }])).packets[0];
  assert.equal(hostileNames.proto, 'KER_CALL');
  assert.equal(hostileNames.severity, 'nominal');
  assert.equal(hostileNames.sourceTag, 'wire');

  let accepted = 0;
  let rejected = 0;
  for (let i = 0; i < CASES; i += 1) {
    const bytes = mutate(encoded, random, i);
    let result;
    try {
      result = decodePcapng(bytes, { maxPackets: i % 2 === 0 ? 16 : 500000 });
    } catch (err) {
      assert.ok(err instanceof Error);
      rejected += 1;
      continue;
    }
    assert.ok(result.packets.length <= (i % 2 === 0 ? 16 : 500000));
    for (const packet of result.packets) {
      assert.ok(packet.rawBytes instanceof Uint8Array);
      assert.ok(packet.rawBytes.length <= 65535);
      assert.ok(packet.rawBytes.byteOffset + packet.rawBytes.byteLength <= bytes.length);
    }
    accepted += 1;
  }

  for (let off = 0; off < encoded.length;) {
    const dv = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    const blockLen = dv.getUint32(off + 4, true);
    const corrupted = encoded.slice();
    corrupted[off + blockLen - 4] ^= 1;
    assert.throws(() => decodePcapng(corrupted), /length mismatch/);
    off += blockLen;
  }
  const badMagic = encodePcapng([]).slice();
  badMagic[8] ^= 1;
  assert.throws(() => decodePcapng(badMagic), /byte-order magic/);
  const shortEpb = Buffer.concat([Buffer.from(encodePcapng([])), Buffer.from(bareBlock(6, new Uint8Array(16), true))]);
  assert.throws(() => decodePcapng(shortEpb), /EPB length must be at least 32/);
  const twoSections = Buffer.concat([Buffer.from(encodePcapng([])), Buffer.from(encodePcapng([]))]);
  assert.equal(decodePcapng(twoSections).interfaces.length, 1, 'A second SHB must reset interface scope');

  const core = {
    src: 'aegis-planner', dst: '/dev/aegis/lidar', op: 'DCMD_AEGIS_SET_SCAN',
    abilityName: 'aegis/lidar_write', errCode: 'EOK', abiLabel: 'aegis_scan_t',
  };
  const structBytes = Uint8Array.from({ length: 72 }, (_, i) => (i * 3 + 1) & 0xff);
  const structPacket = decodePcapng(encodePcapng([{ ...core, info: 'i'.repeat(70000), rawBytes: structBytes }])).packets[0];
  assert.deepEqual(structPacket.rawBytes, structBytes, '70 KiB info must not displace a 72B C struct');
  for (const key of ['src', 'dst', 'op', 'abilityName', 'errCode']) assert.equal(structPacket[key], core[key]);
  const binary = new Uint8Array(65500).fill(0x90);
  const binaryPacket = decodePcapng(encodePcapng([{ ...core, abiLabel: '', info: 'binary', rawBytes: binary }])).packets[0];
  assert.ok(binaryPacket.rawBytes.length > 65000 && binaryPacket.rawBytes.length < binary.length);
  assert.ok(binaryPacket.rawBytes.every((value) => value === 0x90));
  for (const key of ['src', 'dst', 'op', 'abilityName', 'errCode']) assert.equal(binaryPacket[key], core[key]);

  for (const text of ['é', '€', '😀']) {
    const boundary = decodePcapng(encodePcapng([{ src: text.repeat(50000), rawBytes: new Uint8Array(0) }])).packets[0];
    assert.equal(boundary.src.includes('\ufffd'), false, `UTF-8 split for ${text}`);
    assert.ok(new TextEncoder().encode(boundary.src).length <= 65475);
  }

  let junkTotal = 0;
  const junkValues = [null, undefined, -1, 0, 1, Number.NaN, Number.POSITIVE_INFINITY, 'x', {}, [], true];
  for (let i = 0; i < 256; i += 1) {
    const junk = {
      tick: junkValues[i % junkValues.length],
      tUs: junkValues[(i + 2) % junkValues.length],
      src: junkValues[(i + 3) % junkValues.length],
      dst: junkValues[(i + 4) % junkValues.length],
      op: junkValues[(i + 5) % junkValues.length],
      errCode: junkValues[(i + 6) % junkValues.length],
      info: junkValues[(i + 7) % junkValues.length],
      rawBytes: i % 3 === 0 ? new Uint8Array([0x90, 0x00, 0xff]) : junkValues[(i + 8) % junkValues.length],
    };
    const junkDecoded = decodePcapng(encodePcapng([junk]));
    assert.equal(junkDecoded.packets.length, 1);
    junkTotal += 1;
  }
  assert.equal(junkTotal, 256);

  assert.equal(decodePcapng(barePcapng(9, 1000n, true)).packets[0].tUs, 1);
  assert.equal(decodePcapng(barePcapng(0x82, 8n, false)).packets[0].tUs, 2000000);
  const huge = encodePcapng([{ src: 'é'.repeat(40000), op: 'HUGE', rawBytes: new Uint8Array(70000) }]);
  const hugeDecoded = decodePcapng(huge);
  assert.equal(hugeDecoded.packets.length, 1);
  assert.ok(hugeDecoded.packets[0].rawBytes.length + 60 <= 65535);
  const utfBoundary = decodePcapng(encodePcapng([{ src: 'é'.repeat(40000), rawBytes: new Uint8Array(0) }]));
  assert.equal(utfBoundary.packets[0].src.includes('\ufffd'), false);
  assert.equal(new TextEncoder().encode(utfBoundary.packets[0].src).length, 65472);
  assert.equal(utfBoundary.packets[0].errCode, 'EOK');
  assert.ok(accepted > 0 && rejected > 0);
  console.log(`[PASS] PCAPNG round-trip/mutations=${CASES}, accepted=${accepted}, rejected=${rejected}; endian/tsresol/trailing-length/UTF-8/snaplen invariants`);
}

function testFilterAlgebra() {
  const random = prng(0xa3510012);
  const packets = Array.from({ length: 24 }, (_, i) => ({
    no: i + 1,
    proto: ['ABILITY', 'SCHED', 'SIGNAL'][i % 3],
    errCode: i % 4 === 0 ? 'EPERM' : 'EOK',
    src: i % 2 === 0 ? 'planner' : 'lidar',
    dst: i % 3 === 0 ? '/dev/aegis/motor' : 'kernel',
    srcPid: 1000 + i,
    dstPid: 2000 + i,
    srcUid: i % 5 === 0 ? 200 : 102,
    tick: i,
  }));
  const expressions = ['proto == ABILITY', 'err == EPERM', 'tick >= 10', 'src contains planner', 'uid == 200', 'dst contains motor'];
  const compiled = new Map(expressions.map((expr) => [expr, compileDisplayFilter(expr)]));
  for (const result of compiled.values()) assert.equal(result.valid, true);
  const pred = (expr) => {
    if (!compiled.has(expr)) {
      const result = compileDisplayFilter(expr);
      assert.equal(result.valid, true, `${expr}: ${result.error}`);
      compiled.set(expr, result);
    }
    return compiled.get(expr).predicate;
  };
  const equivalent = (left, right) => {
    for (const packet of packets) assert.equal(pred(left)(packet), pred(right)(packet), `${left} <=> ${right}`);
  };
  let trials = 0;
  for (let i = 0; i < 192; i += 1) {
    const a = expressions[Math.floor(random() * expressions.length)];
    const b = expressions[Math.floor(random() * expressions.length)];
    const c = expressions[Math.floor(random() * expressions.length)];
    equivalent(`(${a}) && (${a})`, a);
    equivalent(`(${a}) || (${a})`, a);
    equivalent(`(${a}) || (${b})`, `(${b}) || (${a})`);
    equivalent(`(${a}) && (${b})`, `(${b}) && (${a})`);
    equivalent(`!(${a}) && (${a})`, `(${a}) && !(${a})`);
    equivalent(`(${a}) && ((${b}) || (${c}))`, `((${a}) && (${b})) || ((${a}) && (${c}))`);
    equivalent(`(${a}) || ((${b}) && (${c}))`, `((${a}) || (${b})) && ((${a}) || (${c}))`);
    equivalent(`(${a}) || (${b}) && (${c})`, `(${a}) || ((${b}) && (${c}))`);
    for (const packet of packets) {
      assert.equal(pred(`!(${a})`)(packet), !pred(a)(packet));
      assert.equal(pred(`(${a}) && !(${a})`)(packet), false);
      assert.equal(pred(`(${a}) || !(${a})`)(packet), true);
    }
    trials += 1;
  }
  console.log(`[PASS] Randomized filter boolean algebra trials=${trials}: idempotence/union/intersection/complement/distributivity/precedence`);
}

function testFilterFuzz() {
  const random = prng(0xa3510003);
  const alphabet = 'ab_012 ()!&|=<>~\\\"\'\n';
  const packets = [
    { proto: 'ABILITY', errCode: 'EPERM', src: 'aegis"planner', dst: '/dev/aegis/motor', srcPid: 42, srcUid: 200 },
    { proto: 'SCHED', errCode: 'EOK', src: 'aegis-planner', dst: 'kernel', srcPid: 7, tick: 22 },
    {},
  ];
  for (let i = 0; i < CASES; i += 1) {
    const length = Math.floor(random() * 5000);
    let expr = '';
    for (let j = 0; j < length; j += 1) expr += alphabet[Math.floor(random() * alphabet.length)];
    const compiled = compileDisplayFilter(expr);
    assert.equal(typeof compiled.valid, 'boolean');
    for (const packet of packets) assert.equal(typeof compiled.predicate(packet), 'boolean');
    const completions = getFilterCompletions(expr, packets, 9);
    assert.ok(Array.isArray(completions));
    assert.ok(completions.length <= 9);
    for (const item of completions) {
      assert.ok(item.replaceStart >= 0 && item.replaceStart <= expr.length);
      assert.ok(item.replaceEnd >= item.replaceStart && item.replaceEnd <= expr.length);
    }
  }
  const quoted = compileDisplayFilter(String.raw`src == "aegis\"planner"`);
  assert.equal(quoted.valid, true);
  assert.equal(quoted.predicate(packets[0]), true);
  const backslash = compileDisplayFilter(String.raw`info == "a\\b"`);
  assert.equal(backslash.valid, true);
  assert.equal(backslash.predicate({ info: 'a\\b' }), true);
  assert.equal(compileDisplayFilter('x'.repeat(4097)).valid, false);
  assert.equal(compileDisplayFilter('!'.repeat(65) + 'eperm').valid, false);
  assert.equal(compileDisplayFilter(Array.from({ length: 170 }, () => 'err == EPERM').join(' || ')).valid, false);
  const flat = compileDisplayFilter('err == EPERM || proto == SCHED || uid == 200');
  const grouped = compileDisplayFilter('err == EPERM || (proto == SCHED || uid == 200)');
  for (const packet of packets) assert.equal(flat.predicate(packet), grouped.predicate(packet));
  assert.equal(compileDisplayFilter('src == 42').predicate({ src: 'aegis-planner', srcPid: 42 }), false);
  assert.equal(compileDisplayFilter('src contains 42').predicate({ src: 'aegis-planner', srcPid: 42 }), false);
  assert.equal(compileDisplayFilter('dst contains 4321').predicate({ dst: '/dev/aegis/motor', dstPid: 4321 }), false);
  assert.equal(compileDisplayFilter('42').predicate({ src: 'aegis-planner', srcPid: 42 }), true);
  assert.equal(compileDisplayFilter('4321').predicate({ dst: '/dev/aegis/motor', dstPid: 4321 }), true);
  assert.ok(getFilterCompletions('err != ', packets).some((item) => item.kind === 'value'));
  assert.ok(getFilterCompletions('src matches ', packets).some((item) => item.kind === 'value'));
  assert.doesNotThrow(() => getFilterCompletions('err == ', null));
  for (const expr of ['', 'err ', 'err == ', 'err == EOK ']) {
    assert.equal(getFilterCompletions(expr, packets, 0).length, 0);
    assert.equal(getFilterCompletions(expr, packets, -1).length, 0);
    assert.equal(getFilterCompletions(expr, packets, 1).length, 1);
  }
  for (const [upper, lower] of [
    ['SRC CONTAINS ', 'src contains '], ['SRC MATCHES ', 'src matches '],
    ['err == EOK AND ', 'err == EOK and '], ['err == EOK OR ', 'err == EOK or '], ['NOT ', 'not '],
  ]) {
    assert.deepEqual(getFilterCompletions(upper, packets), getFilterCompletions(lower, packets));
  }
  console.log(`[PASS] Filter parser/completions mutations=${CASES}; null packets, every-path limits, uppercase operators, escape/depth/token/length properties`);
}

function extractAqnxFrames(pcap) {
  const frames = [];
  const dv = new DataView(pcap.buffer, pcap.byteOffset, pcap.byteLength);
  for (let off = 0; off + 12 <= pcap.length;) {
    const type = dv.getUint32(off, true);
    const len = dv.getUint32(off + 4, true);
    if (type === 6) {
      const capLen = dv.getUint32(off + 20, true);
      frames.push(pcap.slice(off + 28, off + 28 + capLen));
    }
    off += len;
  }
  return frames;
}

async function testLuaFuzz() {
  const random = prng(0xa3510004);
  const labels = ['aegis_scan_t', 'aegis_cmd_t', 'aegis_motor_cmd_t', 'aegis_motor_status_t', 'aegis_actuator_status_t', 'struct _pulse', 'QNX 8.0 .kev', 'aegis_lidar_shm_t'];
  const sizes = [72, 40, 40, 72, 64, 24, 16, 24];
  const basePcap = encodePcapng(labels.map((abiLabel, i) => ({
    tick: i + 1, tUs: i, src: 'fuzz', dst: 'target', op: 'TEST', errCode: 'EOK', info: 'fuzz', abiLabel,
    rawBytes: new Uint8Array(sizes[i]),
  })));
  const baseFrames = extractAqnxFrames(basePcap);
  assert.equal(baseFrames.length, 8);
  const hexFrames = [];
  for (let i = 0; i < CASES; i += 1) {
    let frame = baseFrames[i % 8].slice();
    if (i < 96) frame = frame.slice(0, i % (frame.length + 1));
    else {
      frame = mutate(frame, random, i);
      if (i % 9 === 0 && frame.length >= 60) {
        const fieldOffset = [44, 46, 48, 50, 52, 54, 58][i % 7];
        frame[fieldOffset] = 0xff;
        frame[fieldOffset + 1] = 0xff;
      }
      if (i % 17 === 0 && frame.length > 4) frame[4] = 2;
    }
    hexFrames.push(Buffer.from(frame).toString('hex'));
  }

  const runDir = path.join(ROOT, '.run');
  await fsp.mkdir(runDir, { recursive: true });
  const fixture = await fsp.mkdtemp(path.join(runDir, 'lua-fuzz-'));
  const harnessPath = path.join(fixture, 'fuzz.lua');
  const harness = `
local registered_proto = nil
function Proto(name, desc) return { name = name, desc = desc, fields = {} } end
ProtoField = {}
for _, k in ipairs({"string", "bytes", "int8", "uint8", "uint16", "uint32", "int32", "uint64", "double"}) do
  ProtoField[k] = function(abbr, name, base_mode, vs) return { abbr = abbr, name = name, type = k } end
end
base = { DEC = 1, HEX = 2 }
wtap = { USER0 = 147 }
DissectorTable = { get = function(name) return { add = function(self, dlt, proto) registered_proto = proto end } end }
local function make_tvb(bytes)
  local function wrap(slice_start, slice_len)
    assert(slice_start >= 0 and slice_len >= 0 and slice_start + slice_len <= #bytes, "out-of-bounds TVB slice")
    local sub = bytes:sub(slice_start + 1, slice_start + slice_len)
    local obj = {
      len = function() return #sub end,
      string = function() return sub end,
      uint = function() local v = 0 for i = 1, #sub do v = v * 256 + sub:byte(i) end return v end,
      le_uint = function() local v = 0 for i = #sub, 1, -1 do v = v * 256 + sub:byte(i) end return v end,
    }
    setmetatable(obj, { __call = function(_, a, b)
      local sa = a or 0
      local sb = b or (#sub - sa)
      assert(sa >= 0 and sb >= 0 and sa + sb <= #sub, "out-of-bounds sub-TVB slice")
      return wrap(slice_start + sa, sb)
    end })
    return obj
  end
  return wrap(0, #bytes)
end
local function make_tree(items)
  local t = {}
  function t:add(field, tvb_slice, label)
    local node = make_tree(items)
    local name = type(field) == "table" and (field.abbr or label) or tostring(field)
    table.insert(items, name)
    function node:set_text(txt) return self end
    return node
  end
  function t:add_le(field, tvb_slice, value) return self:add(field, tvb_slice) end
  return t
end
dofile(${JSON.stringify(path.join(ROOT, 'tools', 'wireshark', 'qnx_ipc.lua'))})
assert(registered_proto ~= nil)
local root_tvb = make_tvb("abc")
local sub_tvb = root_tvb(1, 2)
assert(not pcall(function() return sub_tvb(1, 2) end), "Sub-TVB overrun must raise")
assert(not pcall(function() return sub_tvb(-1, 1) end), "Negative sub-TVB offset must raise")
local inputs = {${hexFrames.map((hex) => JSON.stringify(hex)).join(',\n')}}
for idx, h in ipairs(inputs) do
  local bin = h:gsub("..", function(cc) return string.char(tonumber(cc, 16)) end)
  local ok, err = pcall(function()
    local consumed = registered_proto.dissector(make_tvb(bin), { cols = {} }, make_tree({}))
    assert(consumed == 0 or consumed == #bin)
  end)
  if not ok then error(string.format("frame %d: %s", idx, tostring(err))) end
end
print(string.format("LUA_FUZZ_OK count=%d", #inputs))
`;
  await fsp.writeFile(harnessPath, harness);
  try {
    execFileSync('luac', ['-p', harnessPath], { encoding: 'utf8', timeout: 60000 });
    const output = execFileSync('lua', [harnessPath], { encoding: 'utf8', timeout: 60000 });
    assert.ok(output.includes(`LUA_FUZZ_OK count=${CASES}`));
    console.log(`[PASS] Lua truncated/adversarial AQNX frames=${CASES}, bounds-enforcing TVB harness, zero runtime errors`);
  } finally {
    await fsp.rm(fixture, { recursive: true, force: true });
  }
}

async function main() {
  testKevFuzz();
  testRealCaptureCorpus();
  testPcapngFuzz();
  testFilterAlgebra();
  testFilterFuzz();
  await testLuaFuzz();
  console.log('ALL DETERMINISTIC CODEC/FILTER/LUA FUZZ TESTS PASSED!');
}

main().catch((err) => {
  console.error('Fuzz test FAILED:', err);
  process.exitCode = 1;
});
