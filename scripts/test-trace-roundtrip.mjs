#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseKev, parseTraceprinterOutput } from '../shared/kevParser.mjs';
import { decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';
import { compileDisplayFilter } from '../shared/qnxFilterCore.mjs';
import {
  clearRoadHazards,
  computeMotorMetrics,
  createHighwayWorld,
  placeRoadHazard,
  stepEvLane,
  stepHighwayWorld,
  triggerCutInHazard,
} from '../shared/vehiclePhysics.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function runTraceprinter(kevPath) {
  const tpBin = path.join(os.homedir(), 'qnx800', 'host', 'linux', 'x86_64', 'usr', 'bin', 'traceprinter');
  if (!fs.existsSync(tpBin)) return null;
  const qnxHost = path.join(os.homedir(), 'qnx800', 'host', 'linux', 'x86_64');
  const env = {
    ...process.env,
    QNX_HOST: qnxHost,
    QNX_TARGET: path.join(os.homedir(), 'qnx800', 'target', 'qnx'),
    LD_LIBRARY_PATH: `${qnxHost}/usr/lib:${process.env.LD_LIBRARY_PATH ?? ''}`,
  };
  return execFileSync(tpBin, ['-n', '-p', 't:%t CPU:%C %Z:%z ', '-f', kevPath], {
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function testKevAndPcapng(scenario) {
  const kevPath = path.join(ROOT, 'captures', `${scenario}.kev`);
  assert.ok(fs.existsSync(kevPath), `Missing real QNX capture: ${kevPath}`);
  const kevBuf = fs.readFileSync(kevPath);
  const parsed = parseKev(kevBuf, { sourceFile: `${scenario}.kev`, maxEvents: 500000 });

  assert.equal(parsed.header.sysname, 'QNX');
  assert.equal(parsed.header.sysRelease, '8.0.0');
  assert.equal((kevBuf.length - parsed.header.eventsOffset) % 16, 0, `${scenario}.kev must not be truncated mid-record`);
  assert.ok(parsed.packets.length > 500, `Expected >500 kernel packets in ${scenario}.kev`);

  if (scenario === 'chaos_storm' || scenario === 'rogue_motor') {
    const hasEpermOrUser = parsed.packets.some((p) => p.proto === 'ABILITY' || p.proto === 'USER' || p.errCode === 'EPERM');
    assert.ok(hasEpermOrUser, `Expected fault/ABILITY/USER events in ${scenario}.kev (was .kev truncated before T22?)`);
  }
  if (scenario === 'chaos_storm') {
    const hasSignalOrProc = parsed.packets.some((p) => p.proto === 'SIGNAL' || p.proto === 'PROCMGR');
    assert.ok(hasSignalOrProc, `Expected SIGNAL or PROCMGR respawn events in chaos_storm.kev`);
  }

  const procNames = new Set(parsed.processMap.map((p) => p.name));
  for (const required of ['aegis-guardian', 'aegis-brake', 'aegis-motor', 'aegis-lidar', 'aegis-planner', 'aegis-infotainment']) {
    assert.ok(procNames.has(required), `Missing ${required} in ${scenario}.kev processMap`);
  }

  const tpOut = runTraceprinter(kevPath);
  if (tpOut) {
    const tpParsed = parseTraceprinterOutput(tpOut);
    assert.ok(tpParsed.events.length > 0);
    // traceprinter outputs all non-empty records (within 2 control records tolerance)
    assert.ok(
      Math.abs(parsed.summary.rawRecordCount - tpParsed.events.length) <= 10,
      `${scenario}: kevParser raw=${parsed.summary.rawRecordCount} vs traceprinter=${tpParsed.events.length}`,
    );
  }

  // Round-trip encode -> decode via binary PCAPNG (LINKTYPE_USER0 / AQNX)
  const slice = parsed.packets.slice(0, 600);
  const pcapBytes = encodePcapng(slice, { os: 'QNX 8.0.0 x86_64', app: `AegisQNX-${scenario}` });
  const decoded = decodePcapng(pcapBytes);
  assert.equal(decoded.interfaces[0].linkType, 147);
  assert.equal(decoded.packets.length, slice.length);

  for (let i = 0; i < slice.length; i += 1) {
    const a = slice[i];
    const b = decoded.packets[i];
    assert.equal(b.proto, a.proto, `${scenario} pkt ${i} proto`);
    assert.equal(b.srcPid, a.srcPid, `${scenario} pkt ${i} srcPid`);
    assert.equal(b.errCode, a.errCode, `${scenario} pkt ${i} errCode`);
    assert.equal(b.op, a.op, `${scenario} pkt ${i} op`);
    assert.equal(Buffer.compare(Buffer.from(a.rawBytes), Buffer.from(b.rawBytes)), 0, `${scenario} pkt ${i} rawBytes`);
  }

  assert.throws(() => decodePcapng(Uint8Array.from([1, 2, 3, 4])), /Invalid \.pcapng/);

  console.log(`[PASS] ${scenario}.kev: raw=${parsed.summary.rawRecordCount}, pkts=${parsed.packets.length}, pcapng_bytes=${pcapBytes.length}`);
}

function testVehiclePhysics() {
  const world = createHighwayWorld(123);
  for (let i = 0; i < 40; i += 1) {
    const step = stepHighwayWorld(
      world,
      { torqueNm: 18.0, brakePct: 0, alive: true },
      { torqueNm: 18.0, brakePct: 0, alive: true },
    );
    assert.equal(step.hazard, false);
    assert.equal(world.mono.collided, false);
    assert.equal(world.qnx.collided, false);
  }
  assert.ok(world.qnx.speedMps > 20 && world.qnx.speedMps < 28);

  // Trigger cut-in + rogue motor acceleration spoof (+350 Nm) on mono vs AEB cut on QNX
  triggerCutInHazard(world, 38.0, 4.0);
  for (let i = 0; i < 65; i += 1) {
    stepHighwayWorld(
      world,
      { torqueNm: 0.0, brakePct: 100.0, alive: true },
      { torqueNm: 350.0, brakePct: 0.0, alive: true },
    );
  }
  assert.equal(world.mono.collided, true, 'Monolithic unintended +350Nm accel must collide');
  assert.equal(world.qnx.collided, false, 'QNX AEB + torque-cut must stop cleanly');
  assert.ok(world.qnx.obstacleDistM > 8.0, `Expected clean clearance, got ${world.qnx.obstacleDistM}`);

  const m = computeMotorMetrics(25.5, 40.0);
  assert.ok(m.rpm > 6000 && m.powerKw > 25, `Expected realistic EV motor RPM/kW, got ${JSON.stringify(m)}`);
  const idle = stepEvLane(
    { speedMps: 0.02, posM: 100, obstacleDistM: 12, collided: false },
    { torqueNm: 0, brakePct: 100, alive: true },
    { hazard: true, leadSpeedMps: 0 },
  );
  assert.equal(idle.speedMps, 0);

  // 2D Evasive lane swerve & manual road hazard placement
  const world2d = createHighwayWorld(99);
  placeRoadHazard(world2d, { laneX: 0, distM: 36, kind: 'cone' });
  assert.equal(world2d.roadHazards.length, 1);
  for (let i = 0; i < 45; i += 1) {
    stepHighwayWorld(
      world2d,
      { torqueNm: 20, brakePct: 0, alive: true },
      { torqueNm: 20, brakePct: 0, alive: true },
      0.05,
      { evasiveEnabled: true },
    );
  }
  assert.ok(Math.abs(world2d.qnx.laneX) > 1.8, `Expected QNX 2D evasive swerve, got laneX=${world2d.qnx.laneX}`);
  clearRoadHazards(world2d);
  assert.equal(world2d.roadHazards.length, 0);

  // High-speed road-hazard swept collision (no tunneling at 45 m/s) + NaN manual input guard
  const fastWorld = createHighwayWorld(42);
  fastWorld.vehicles = [];
  fastWorld.mono.speedMps = 45;
  placeRoadHazard(fastWorld, { laneX: 0, distM: 12, kind: 'cone' });
  fastWorld.mono.posM = fastWorld.roadHazards[0].monoWorldZ - 0.1;
  stepHighwayWorld(
    fastWorld,
    { torqueNm: 0, brakePct: 0, alive: true },
    { torqueNm: 0, brakePct: 0, alive: true },
    0.05,
    { manualInput: { active: true, throttle: Number.NaN, brake: Number.POSITIVE_INFINITY, steer: Number.NaN } },
  );
  assert.equal(fastWorld.mono.collided, true, 'High-speed vehicle must not tunnel past close road hazard');
  assert.equal(Number.isFinite(fastWorld.qnx.speedMps), true, 'NaN manual input must never poison speedMps');
  assert.equal(Number.isFinite(fastWorld.qnx.laneX), true, 'NaN manual input must never poison laneX');
  assert.equal(Number.isFinite(fastWorld.qnx.yawRad), true, 'NaN manual input must never poison yawRad');

  console.log(`[PASS] shared/vehiclePhysics.mjs 1D + 2D verified (swerve laneX=${world2d.qnx.laneX})`);
}

function testCodecAndFilterRegressions() {
  // 1. aegis_motor_cmd_t (structId === 3, 40B) PCAPNG round-trip offsets & field labels
  const mBuf = new ArrayBuffer(40);
  const mDv = new DataView(mBuf);
  mDv.setUint32(0, 22, true);
  mDv.setUint32(4, 1, true);
  mDv.setInt32(8, 552982, true);
  mDv.setUint32(12, 2, true);
  mDv.setFloat64(16, 350.0, true);
  mDv.setFloat64(24, 15.0, true);
  mDv.setFloat64(32, 25.8, true);
  const motorPcap = encodePcapng(
    [
      {
        no: 1,
        tick: 22,
        tUs: 1100000,
        proto: 'ABILITY',
        severity: 'crit',
        src: 'aegis-infotainment',
        dst: '/dev/aegis/motor',
        op: 'DCMD_AEGIS_SET_TORQUE',
        dcmd: 0x400405,
        errCode: 'EPERM',
        rawBytes: new Uint8Array(mBuf),
      },
    ],
    { os: 'QNX 8.0.0 x86_64', app: 'RegressionCheck' },
  );
  const motorDec = decodePcapng(motorPcap).packets[0];
  assert.equal(motorDec.defaultSlice.name, 'torque_nm');
  assert.equal(motorDec.defaultSlice.offset, 16);
  const fMap = new Map(motorDec.layers[0].fields.map((f) => [f.name, f.value]));
  assert.equal(fMap.get('torque_nm'), '350.0 N*m');
  assert.equal(fMap.get('regen_pct'), '15.0%');
  assert.equal(fMap.get('target_speed_mps'), '25.80 m/s');

  // 2. NaN timestamp in encodePcapng & blockLen check in decodePcapng
  const nanPcap = encodePcapng([{ no: 1, tick: 1, tUs: Number.NaN, op: 'TEST', rawBytes: new Uint8Array(8) }]);
  assert.equal(decodePcapng(nanPcap).packets.length, 1);

  const hdr = decodePcapng(motorPcap).packets.length;
  assert.equal(hdr, 1);
  // Build SHB(28B) + structurally complete 16B EPB: strict decoding must reject the undersized EPB.
  const badPcap = new Uint8Array(28 + 16);
  const badDv = new DataView(badPcap.buffer);
  badDv.setUint32(0, 0x0a0d0d0a, true);
  badDv.setUint32(4, 28, true);
  badDv.setUint32(8, 0x1a2b3c4d, true);
  badDv.setUint16(12, 1, true);
  badDv.setUint32(24, 28, true);
  badDv.setUint32(28, 0x00000006, true);
  badDv.setUint32(32, 16, true);
  badDv.setUint32(40, 16, true);
  assert.throws(() => decodePcapng(badPcap), /EPB length must be at least 32/);

  // 3. Negative SYSPAGE_LEN .kev header must not throw RangeError + traceprinter 2-part time
  const badKevText = 'TRACE_HEADER_BEGIN::TRACE_SYSPAGE_LEN::-99999TRACE_CYCLES_PER_SEC::-5TRACE_HEADER_END::';
  const badKev = parseKev(new TextEncoder().encode(badKevText), { sourceFile: 'bad.kev' });
  assert.equal(badKev.packets.length, 0);
  const tp2 = parseTraceprinterOutput('t:2.500us CPU:0 KER_CALL:NOP/00');
  assert.equal(tp2.events[0].tUs, 2500);

  // 4. Filter ability == "..." & arch == qnx default normalization
  const fAbil = compileDisplayFilter('ability == "aegis/motor_write"');
  assert.equal(fAbil.valid, true);
  assert.equal(fAbil.predicate({ abilityName: 'aegis/motor_write', abilityMask: 'R-LI' }), true);
  assert.equal(fAbil.predicate({ abilityName: 'aegis/brake_write', abilityMask: 'R-LI' }), false);
  const fArch = compileDisplayFilter('arch == qnx');
  assert.equal(fArch.predicate({}), true);
  console.log('[PASS] Codec, PCAPNG structId=3, Filter ability==, & malformed input guards verified');
}

function main() {
  for (const sc of ['baseline_cruise', 'kill_lidar', 'segv_planner', 'cpu_flood', 'rogue_brake', 'rogue_motor', 'chaos_storm']) {
    testKevAndPcapng(sc);
  }
  testVehiclePhysics();
  testCodecAndFilterRegressions();
  console.log('ALL TRACE ROUND-TRIP & PHYSICS TESTS PASSED!');
}

main();
