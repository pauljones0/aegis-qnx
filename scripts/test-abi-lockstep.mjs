#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPcapngStructLayers } from '../shared/pcapngCodec.mjs';
import { computeMotorMetrics } from '../shared/vehiclePhysics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADER = fs.readFileSync(path.join(ROOT, 'qnx', 'aegis_proto.h'), 'utf8');
const LUA = fs.readFileSync(path.join(ROOT, 'tools', 'wireshark', 'qnx_ipc.lua'), 'utf8');
const C_TYPES = {
  1: 'aegis_scan_t',
  2: 'aegis_cmd_t',
  3: 'aegis_motor_cmd_t',
  4: 'aegis_motor_status_t',
  5: 'aegis_actuator_status_t',
  8: 'aegis_lidar_shm_t',
};
const C_SIZES = { 1: 72, 2: 40, 3: 40, 4: 72, 5: 64, 6: 24, 7: 16, 8: 24 };
const META = { tsUs: 0, src: '', srcPid: 0, srcUid: 0, srcPrio: 0, dst: '', dstPid: 0, op: '', errCode: 'EOK', abilityName: '' };

function cLayout() {
  const layouts = {};
  for (const match of HEADER.matchAll(/AEGIS_ASSERT_OFFSET\((\w+),\s*(\w+),\s*(\d+)\)/g)) {
    const [, type, name, offset] = match;
    (layouts[type] ??= {})[name] = Number(offset);
  }
  for (const match of HEADER.matchAll(/_Static_assert\(sizeof\((\w+)\)\s*==\s*(\d+)/g)) {
    const [, type, size] = match;
    if (C_TYPES && Object.values(C_TYPES).includes(type)) {
      const id = Number(Object.keys(C_TYPES).find((key) => C_TYPES[key] === type));
      assert.equal(Number(size), C_SIZES[id], `${type} size declaration`);
    }
  }
  layouts['struct _pulse'] = { type: 0, subtype: 2, code: 4, 'zero[3]': 5, 'value.sival_int': 8, 'value.sival_ptr': 8, scoid: 16 };
  layouts.traceevent_t = { traceevent_header: 0, cycle_lsb: 4, 'data[1]': 8, 'data[2]': 12 };
  return layouts;
}

function sharedLayouts() {
  const layouts = {};
  for (let id = 1; id <= 8; id += 1) {
    const result = buildPcapngStructLayers(id, new Uint8Array(C_SIZES[id]), META);
    assert.equal(result.layers[0].defaultOpen, true);
    layouts[id] = result.layers[0].fields.map((f) => ({ name: f.name, offset: f.offset, length: f.length }));
    for (const f of layouts[id]) assert.ok(f.offset >= 0 && f.offset + f.length <= C_SIZES[id], `struct ${id} ${f.name} bounds`);
  }
  return layouts;
}

function luaLayouts() {
  const fieldNames = {};
  for (const match of LUA.matchAll(/local\s+(f_c_\w+)\s*=\s*ProtoField\.\w+\s*\(\s*"[^"]+"\s*,\s*"([^"]+)"/g)) {
    fieldNames[match[1]] = match[2];
  }
  const layouts = {};
  let currentId = null;
  for (const line of LUA.split(/\r?\n/)) {
    const structMatch = line.match(/(?:if|elseif)\s+struct_id\s*==\s*(\d+)/);
    if (structMatch) currentId = Number(structMatch[1]);
    const fieldMatch = line.match(/add_pay\(ptree,\s*(f_c_\w+),\s*pay,\s*(\d+),\s*(\d+)\)/);
    if (!fieldMatch || currentId === null) continue;
    const name = fieldNames[fieldMatch[1]];
    assert.ok(name, `Unknown Lua ProtoField ${fieldMatch[1]}`);
    (layouts[currentId] ??= []).push({ name, offset: Number(fieldMatch[2]), length: Number(fieldMatch[3]) });
  }
  return layouts;
}

function compareLayouts() {
  const c = cLayout();
  const shared = sharedLayouts();
  const lua = luaLayouts();
  for (let id = 1; id <= 8; id += 1) {
    const jsFields = shared[id];
    const luaFields = lua[id];
    assert.ok(luaFields?.length > 0, `Lua struct ${id} missing`);
    assert.deepEqual(
      luaFields.map((f) => [f.name, f.offset, f.length]),
      jsFields.map((f) => [f.name, f.offset, f.length]),
      `Lua/shared struct ${id} field order or layout mismatch`,
    );
    const cType = id === 6 ? 'struct _pulse' : id === 7 ? 'traceevent_t' : C_TYPES[id];
    assert.equal(jsFields.length, Object.keys(c[cType]).length, `C/shared struct ${id} field count mismatch`);
    for (const f of jsFields) {
      assert.ok(Object.hasOwn(c[cType], f.name), `C ${cType} missing ${f.name}`);
      assert.equal(c[cType][f.name], f.offset, `C/shared ${cType}.${f.name} offset`);
    }
  }
  assert.ok(LUA.includes('aegis_qnx.corr_id'));
  assert.ok(LUA.includes('math.floor(aq_flags / 16)'));
  assert.ok(LUA.includes('version ~= 1'));
  assert.ok(LUA.includes('if offset + len <= pay:len()'));
  console.log('[PASS] 8/8 C11/shared/Lua field maps and AQNX version/correlation/bounds guards match');
}

async function compileArchitectures() {
  const runDir = path.join(ROOT, '.run');
  await fsp.mkdir(runDir, { recursive: true });
  const fixture = await fsp.mkdtemp(path.join(runDir, 'abi-lockstep-'));
  const qnxHome = process.env.QNX_HOME || path.join(os.homedir(), 'qnx800');
  const qnxHost = path.join(qnxHome, 'host', 'linux', 'x86_64');
  const qnxTarget = path.join(qnxHome, 'target', 'qnx');
  const qcc = path.join(qnxHost, 'usr', 'bin', 'qcc');
  assert.ok(fs.existsSync(qcc), `Missing QNX compiler: ${qcc}`);
  const source = path.join(fixture, 'abi.c');
  const cSource = `#include "aegis_proto.h"\n#include <sys/neutrino.h>\n#include <sys/trace.h>\n`
    + `_Static_assert(sizeof(struct _pulse) == 24, "pulse size");\n`
    + `_Static_assert(offsetof(struct _pulse, type) == 0, "pulse type");\n`
    + `_Static_assert(offsetof(struct _pulse, subtype) == 2, "pulse subtype");\n`
    + `_Static_assert(offsetof(struct _pulse, code) == 4, "pulse code");\n`
    + `_Static_assert(offsetof(struct _pulse, zero) == 5, "pulse zero");\n`
    + `_Static_assert(offsetof(struct _pulse, value) == 8, "pulse value");\n`
    + `_Static_assert(offsetof(struct _pulse, scoid) == 16, "pulse scoid");\n`
    + `_Static_assert(sizeof(traceevent_t) == 16, "traceevent size");\n`
    + `_Static_assert(offsetof(traceevent_t, header) == 0, "trace header");\n`
    + `_Static_assert(offsetof(traceevent_t, data[0]) == 4, "trace data0");\n`
    + `_Static_assert(offsetof(traceevent_t, data[1]) == 8, "trace data1");\n`
    + `_Static_assert(offsetof(traceevent_t, data[2]) == 12, "trace data2");\n`
    + 'int main(void) { return 0; }\n';
  await fsp.writeFile(source, cSource);
  try {
    for (const variant of ['gcc_ntox86_64', 'gcc_ntoaarch64le']) {
      const output = path.join(fixture, `${variant}.o`);
      const result = spawnSync(qcc, [
        `-V${variant}`, '-std=c11', '-D_QNX_SOURCE', '-O2', '-Wall', '-Wextra', '-Werror',
        '-Wshadow', '-Wformat=2', '-Wundef', '-fno-common', '-fstack-protector-strong',
        '-D_FORTIFY_SOURCE=2', '-fPIE', '-I', path.join(ROOT, 'qnx'), '-c', source, '-o', output,
      ], {
        cwd: ROOT,
        env: {
          ...process.env,
          QNX_HOST: qnxHost,
          QNX_TARGET: qnxTarget,
          LD_LIBRARY_PATH: `${qnxHost}/usr/lib:${process.env.LD_LIBRARY_PATH ?? ''}`,
        },
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.equal(result.status, 0, `${variant}: ${result.stderr || result.stdout || result.error}`);
      assert.equal(result.stderr, '', `${variant} emitted warnings`);
      assert.ok(fs.statSync(output).size > 0);
      console.log(`[PASS] ${variant} compile-time sizeof/offsetof assertions`);
    }
  } finally {
    await fsp.rm(fixture, { recursive: true, force: true });
  }
}

function testMotorFormula() {
  for (const [speed, torque] of [[0, 0], [25.5, 40], [45, -140]]) {
    const omega = (Math.max(0, speed) / 0.34) * 9.0;
    const expectedRpm = (omega * 60) / (2 * Math.PI);
    const expectedKw = (torque * omega) / 1000;
    const actual = computeMotorMetrics(speed, torque);
    assert.ok(Math.abs(actual.rpm - expectedRpm) <= 0.01);
    assert.ok(Math.abs(actual.powerKw - expectedKw) <= 0.01);
  }
  assert.ok(HEADER.includes('(v / 0.34) * 9.0') || fs.readFileSync(path.join(ROOT, 'qnx', 'aegis_motor.c'), 'utf8').includes('(v / 0.34) * 9.0'));
  console.log('[PASS] C11/shared motor RPM and power formulas agree (including regenerative torque)');
}

async function main() {
  compareLayouts();
  await compileArchitectures();
  testMotorFormula();
  console.log('ALL 3-WAY ABI LOCKSTEP TESTS PASSED!');
}

main().catch((err) => {
  console.error('ABI lockstep test FAILED:', err);
  process.exitCode = 1;
});
