#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPcapngStructLayers, decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';
import { computeMotorMetrics, EV_PARAMS } from '../shared/vehiclePhysics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADER = fs.readFileSync(path.join(ROOT, 'qnx', 'aegis_proto.h'), 'utf8');
const MOTOR_C = fs.readFileSync(path.join(ROOT, 'qnx', 'aegis_motor.c'), 'utf8');
const SECPOL = fs.readFileSync(path.join(ROOT, 'qnx', 'aegis.secpol'), 'utf8');
const LUA = fs.readFileSync(path.join(ROOT, 'tools', 'wireshark', 'qnx_ipc.lua'), 'utf8');
const C_TYPES = {
  1: 'aegis_scan_t',
  2: 'aegis_cmd_t',
  3: 'aegis_motor_cmd_t',
  4: 'aegis_motor_status_t',
  5: 'aegis_actuator_status_t',
  8: 'aegis_lidar_shm_t',
};
const ABI_LABELS = {
  1: 'aegis_scan_t',
  2: 'aegis_cmd_t',
  3: 'aegis_motor_cmd_t',
  4: 'aegis_motor_status_t',
  5: 'aegis_actuator_status_t',
  6: 'struct _pulse',
  7: 'QNX traceevent_t (.kev)',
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
    if (Object.values(C_TYPES).includes(type)) {
      const id = Number(Object.keys(C_TYPES).find((key) => C_TYPES[key] === type));
      assert.equal(Number(size), C_SIZES[id], `${type} size declaration`);
    }
  }
  layouts['struct _pulse'] = { type: 0, subtype: 2, code: 4, 'zero[3]': 5, 'value.sival_int': 8, 'value.sival_ptr': 8, scoid: 16 };
  layouts.traceevent_t = { traceevent_header: 0, cycle_lsb: 4, 'data[1]': 8, 'data[2]': 12 };
  return layouts;
}

function detailedSharedLayouts(rawById = null) {
  const layouts = {};
  for (let id = 1; id <= 8; id += 1) {
    const raw = rawById?.[id] ?? new Uint8Array(C_SIZES[id]);
    const result = buildPcapngStructLayers(id, raw, META);
    assert.equal(result.layers[0].defaultOpen, true);
    layouts[id] = result.layers[0].fields;
    for (const f of layouts[id]) assert.ok(f.offset >= 0 && f.offset + f.length <= C_SIZES[id], `struct ${id} ${f.name} bounds`);
  }
  return layouts;
}

function sharedLayouts() {
  const detailed = detailedSharedLayouts();
  return Object.fromEntries(Object.entries(detailed).map(([id, fields]) => [id, fields.map((f) => ({ name: f.name, cType: f.cType, offset: f.offset, length: f.length }))]));
}

function luaLayouts() {
  const fields = {};
  for (const match of LUA.matchAll(/local\s+(f_c_\w+)\s*=\s*ProtoField\.(\w+)\s*\(\s*"[^"]+"\s*,\s*"([^"]+)"/g)) {
    fields[match[1]] = { kind: match[2], name: match[3] };
  }
  const layouts = {};
  let currentId = null;
  for (const line of LUA.split(/\r?\n/)) {
    const structMatch = line.match(/(?:if|elseif)\s+struct_id\s*==\s*(\d+)/);
    if (structMatch) currentId = Number(structMatch[1]);
    const fieldMatch = line.match(/add_pay\(ptree,\s*(f_c_\w+),\s*pay,\s*(\d+),\s*(\d+)\)/);
    if (!fieldMatch || currentId === null) continue;
    const field = fields[fieldMatch[1]];
    assert.ok(field, `Unknown Lua ProtoField ${fieldMatch[1]}`);
    (layouts[currentId] ??= []).push({ ...field, offset: Number(fieldMatch[2]), length: Number(fieldMatch[3]) });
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
    for (let index = 0; index < jsFields.length; index += 1) {
      const f = jsFields[index];
      assert.ok(Object.hasOwn(c[cType], f.name), `C ${cType} missing ${f.name}`);
      assert.equal(c[cType][f.name], f.offset, `C/shared ${cType}.${f.name} offset`);
      const expectedKind = {
        int8_t: 'int8', uint8_t: 'uint8', 'uint8_t[3]': 'bytes', uint16_t: 'uint16', int32_t: 'int32',
        pid_t: 'int32', uint32_t: 'uint32', uint64_t: 'uint64', shm_handle_t: 'uint64', double: 'double',
        string: 'string', bytes: 'bytes',
      }[f.cType];
      assert.equal(luaFields[index].kind, expectedKind, `Lua/shared ${cType}.${f.name} signedness/type`);
    }
  }
  assert.ok(LUA.includes('aegis_qnx.corr_id'));
  assert.ok(LUA.includes('math.floor(aq_flags / 16)'));
  assert.ok(LUA.includes('version ~= 1'));
  assert.ok(LUA.includes('if offset < 0 or len <= 0 then return false end'));
  assert.ok(LUA.includes('ProtoField.bytes ("aegis_qnx.c.pulse_zero"'));
  assert.ok(!LUA.includes('struct_id == 1 and pay_len >='));
  console.log('[PASS] 8/8 C11/shared/Lua field maps and AQNX version/correlation/bounds guards match');
}

function doubleFormat(id, name) {
  if (id === 1) {
    const units = {
      ego_speed_mps: ' m/s', obstacle_dist_m: ' m', obstacle_rel_mps: ' m/s', lane_offset_m: ' m',
      target_speed_mps: ' m/s', adj_left_dist_m: ' m', adj_right_dist_m: ' m',
    };
    return { precision: 3, unit: units[name] };
  }
  if (id === 2) {
    if (name === 'steer_rad') return { precision: 4, unit: ' rad' };
    return { precision: 1, unit: name === 'brake_pct' ? '%' : ' N*m' };
  }
  if (id === 3) {
    if (name === 'target_speed_mps') return { precision: 2, unit: ' m/s' };
    return { precision: 1, unit: name === 'regen_pct' ? '%' : ' N*m' };
  }
  if (id === 4) {
    if (name === 'rpm') return { precision: 0, unit: ' rpm' };
    if (name === 'power_kw') return { precision: 1, unit: ' kW' };
    return { precision: 1, unit: name === 'regen_pct' ? '%' : ' N*m' };
  }
  if (id === 5) return name === 'steer_rad' ? { precision: 4, unit: ' rad' } : { precision: 1, unit: '%' };
  throw new Error(`Unexpected double in struct ${id}: ${name}`);
}

function makeGoldenStructs() {
  const raws = {};
  const expected = {};
  for (let id = 1; id <= 8; id += 1) {
    const raw = new Uint8Array(C_SIZES[id]);
    const dv = new DataView(raw.buffer);
    const initial = buildPcapngStructLayers(id, raw, META).layers[0].fields;
    const values = [];
    for (let i = 0; i < initial.length; i += 1) {
      const field = initial[i];
      if (field.cType === 'double') {
        const value = i + 0.5;
        dv.setFloat64(field.offset, value, true);
        const format = doubleFormat(id, field.name);
        values.push(`${value.toFixed(format.precision)}${format.unit}`);
      } else if (field.cType === 'uint8_t[3]') {
        raw.set([0xa0, 0xb1, 0xc2], field.offset);
        values.push('a0b1c2');
      } else if (field.cType === 'int8_t') {
        dv.setInt8(field.offset, -32);
        values.push('-32');
      } else if (field.cType === 'uint16_t') {
        dv.setUint16(field.offset, 0x1234, true);
        values.push('4660');
      } else if (field.cType === 'uint32_t') {
        dv.setUint32(field.offset, 0x12345678, true);
        values.push(id === 7 ? '0x12345678' : field.name === 'byte_len' ? '305419896 B' : '305419896');
      } else if (field.cType === 'int32_t' || field.cType === 'pid_t') {
        dv.setInt32(field.offset, -1234567, true);
        values.push('-1234567');
      } else if (field.cType === 'uint64_t' || field.cType === 'shm_handle_t') {
        dv.setBigUint64(field.offset, 0x0123456789abcdefn, true);
        values.push('0x0123456789abcdef');
      } else {
        throw new Error(`Unhandled golden type ${field.cType}`);
      }
    }
    if (id === 6) values[initial.findIndex((field) => field.name === 'value.sival_int')] = String(dv.getInt32(8, true));
    const actual = buildPcapngStructLayers(id, raw, META).layers[0].fields;
    assert.deepEqual(actual.map((field) => field.value), values, `struct ${id} exact sentinel rendering`);
    assert.ok(raw.some((byte) => byte !== 0), `struct ${id} non-zero sentinel`);
    if (id === 6) assert.deepEqual(Array.from(raw.subarray(0, 2)), [0x34, 0x12]);
    else if (id === 8) assert.deepEqual(Array.from(raw.subarray(0, 8)), [0xef, 0xcd, 0xab, 0x89, 0x67, 0x45, 0x23, 0x01]);
    else assert.deepEqual(Array.from(raw.subarray(0, 4)), [0x78, 0x56, 0x34, 0x12]);
    raws[id] = raw;
    expected[id] = values;
  }
  return { raws, expected };
}

function testGoldenRoundtrips() {
  const { raws, expected } = makeGoldenStructs();
  let fieldCount = 0;
  let truncationCount = 0;
  for (let id = 1; id <= 8; id += 1) {
    const decoded = decodePcapng(encodePcapng([{
      tick: id, src: 'sentinel', dst: 'target', op: `STRUCT_${id}`, errCode: 'EOK', abiLabel: ABI_LABELS[id], rawBytes: raws[id],
    }])).packets[0];
    assert.deepEqual(decoded.rawBytes, raws[id], `struct ${id} PCAPNG byte-exact roundtrip`);
    const cLayer = decoded.layers.find((layer) => layer.id === (id === 7 ? 'kev' : 'c11'));
    assert.deepEqual(cLayer.fields.map((field) => field.value), expected[id], `struct ${id} decoded values`);
    fieldCount += cLayer.fields.length;
    for (const length of [...new Set([0, 1, Math.max(0, C_SIZES[id] - 1)])]) {
      const truncated = raws[id].subarray(0, length);
      const direct = buildPcapngStructLayers(id, truncated, META);
      assert.equal(direct.layers[0].id, 'pcapng');
      assert.ok(direct.defaultSlice.offset >= 0 && direct.defaultSlice.length <= truncated.length);
      const packet = decodePcapng(encodePcapng([{ abiLabel: ABI_LABELS[id], rawBytes: truncated }])).packets[0];
      assert.deepEqual(packet.rawBytes, truncated);
      assert.equal(packet.layers[0].id, 'pcapng');
      truncationCount += 1;
    }
  }
  assert.equal(raws[7][0], 0x78);
  assert.equal(raws[6][4], 0xe0);
  const pulse = decodePcapng(encodePcapng([{ abiLabel: ABI_LABELS[6], rawBytes: raws[6] }])).packets[0];
  assert.equal(buildPcapngStructLayers(6, pulse.rawBytes, META).layers[0].fields.find((field) => field.name === 'code').value, '-32');
  assert.equal(pulse.layers.find((layer) => layer.id === 'c11').fields.find((field) => field.name === 'code').value, '-32');
  for (const structId of ['constructor', '__proto__', 'toString']) {
    const hostile = buildPcapngStructLayers(structId, new Uint8Array(256), META);
    assert.equal(hostile.layers.length, 1, `${structId} must not resolve through Object.prototype`);
    assert.equal(hostile.layers[0].id, 'pcapng');
  }
  console.log(`[PASS] Golden non-zero sentinels: 8/8 structs, ${fieldCount} exact fields, LE bytes, 0x12345678 hex, signed pulse -32, ${truncationCount} safe truncations, own-key struct layouts`);
  return raws;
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
  let cSource = '#include "aegis_proto.h"\n#include <sys/neutrino.h>\n#include <sys/trace.h>\n';
  const detailed = detailedSharedLayouts();
  for (const [idText, type] of Object.entries(C_TYPES)) {
    const id = Number(idText);
    cSource += `_Static_assert(sizeof(${type}) == ${C_SIZES[id]}, "${type} size");\n`;
    for (const field of detailed[id]) {
      cSource += `_Static_assert(offsetof(${type}, ${field.name}) == ${field.offset}, "${type}.${field.name} offset");\n`;
      cSource += `_Static_assert(sizeof(((${type} *)0)->${field.name}) == ${field.length}, "${type}.${field.name} size");\n`;
    }
  }
  cSource += '_Static_assert(sizeof(struct _pulse) == 24, "pulse size");\n'
    + '_Static_assert(offsetof(struct _pulse, type) == 0, "pulse type");\n'
    + '_Static_assert(offsetof(struct _pulse, subtype) == 2, "pulse subtype");\n'
    + '_Static_assert(offsetof(struct _pulse, code) == 4, "pulse code");\n'
    + '_Static_assert(((__typeof__(((struct _pulse *)0)->code))-1) < 0, "pulse code must be signed");\n'
    + '_Static_assert(sizeof(((struct _pulse *)0)->code) == 1, "pulse code size");\n'
    + '_Static_assert(offsetof(struct _pulse, zero) == 5, "pulse zero");\n'
    + '_Static_assert(sizeof(((struct _pulse *)0)->zero) == 3, "pulse zero size");\n'
    + '_Static_assert(offsetof(struct _pulse, value) == 8, "pulse value");\n'
    + '_Static_assert(sizeof(((struct _pulse *)0)->value) == 8, "pulse value size");\n'
    + '_Static_assert(offsetof(struct _pulse, scoid) == 16, "pulse scoid");\n'
    + '_Static_assert(sizeof(traceevent_t) == 16, "traceevent size");\n'
    + '_Static_assert(offsetof(traceevent_t, header) == 0, "trace header");\n'
    + '_Static_assert(offsetof(traceevent_t, data[0]) == 4, "trace data0");\n'
    + '_Static_assert(offsetof(traceevent_t, data[1]) == 8, "trace data1");\n'
    + '_Static_assert(offsetof(traceevent_t, data[2]) == 12, "trace data2");\n'
    + '_Static_assert(sizeof(aegis_pointcloud_t) == 1488, "pointcloud size");\n'
    + '_Static_assert(sizeof(((aegis_pointcloud_t *)0)->ranges_m) == 720, "pointcloud ranges size");\n'
    + '_Static_assert(sizeof(((aegis_pointcloud_t *)0)->intensities) == 720, "pointcloud intensities size");\n'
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
      console.log(`[PASS] ${variant} compile-time field sizeof/offsetof, struct sizes, pulse/traceevent/pointcloud assertions`);
    }
  } finally {
    await fsp.rm(fixture, { recursive: true, force: true });
  }
}

function extractAqnxFrames(pcap) {
  const frames = [];
  const dv = new DataView(pcap.buffer, pcap.byteOffset, pcap.byteLength);
  for (let off = 0; off < pcap.length;) {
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

async function testLuaRuntime(raws) {
  const packets = [];
  for (let id = 1; id <= 8; id += 1) {
    packets.push({ tick: id, src: 'golden', dst: 'target', op: `FULL_${id}`, abiLabel: ABI_LABELS[id], rawBytes: raws[id] });
    packets.push({ tick: id + 8, src: 'golden', dst: 'target', op: `TRUNC_${id}`, abiLabel: ABI_LABELS[id], rawBytes: raws[id].subarray(0, 8) });
  }
  const frames = extractAqnxFrames(encodePcapng(packets));
  assert.equal(frames.length, 16);
  const runDir = path.join(ROOT, '.run');
  await fsp.mkdir(runDir, { recursive: true });
  const fixture = await fsp.mkdtemp(path.join(runDir, 'abi-lua-'));
  const harnessPath = path.join(fixture, 'runtime.lua');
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
    if type(field) == "table" and field.abbr and field.abbr:match("^aegis_qnx%.c%.") then table.insert(items, field.name) end
    if type(field) == "table" and field.abbr == "aegis_qnx.c.pulse_code" then
      assert(field.type == "int8")
      local raw = tvb_slice:le_uint()
      pulse_code_decoded = raw >= 128 and raw - 256 or raw
    end
    function node:set_text(txt) return self end
    return node
  end
  function t:add_le(field, tvb_slice, value) return self:add(field, tvb_slice) end
  return t
end
dofile(${JSON.stringify(path.join(ROOT, 'tools', 'wireshark', 'qnx_ipc.lua'))})
assert(registered_proto ~= nil)
local found_bytes = false
for _, field in ipairs(registered_proto.fields) do
  if field.abbr == "aegis_qnx.c.pulse_zero" then assert(field.type == "bytes"); found_bytes = true end
end
assert(found_bytes)
local ids = {${Array.from({ length: 16 }, (_, i) => Math.floor(i / 2) + 1).join(',')}}
local inputs = {${frames.map((frame) => JSON.stringify(Buffer.from(frame).toString('hex'))).join(',\n')}}
for idx, h in ipairs(inputs) do
  local bin = h:gsub("..", function(cc) return string.char(tonumber(cc, 16)) end)
  local seen = {}
  local consumed = registered_proto.dissector(make_tvb(bin), { cols = {} }, make_tree(seen))
  assert(consumed == #bin)
  print(string.format("LUA_FIELDS %d %s", ids[idx], table.concat(seen, ",")))
end
assert(pulse_code_decoded == -32, "Lua pulse code must decode as -32")
local root_tvb = make_tvb("abc")
local sub_tvb = root_tvb(1, 2)
assert(not pcall(function() return sub_tvb(1, 2) end), "Sub-TVB overrun must raise")
assert(not pcall(function() return sub_tvb(-1, 1) end), "Negative sub-TVB offset must raise")
`;
  await fsp.writeFile(harnessPath, harness);
  try {
    execFileSync('luac', ['-p', harnessPath], { encoding: 'utf8', timeout: 60000 });
    const output = execFileSync('lua', [harnessPath], { encoding: 'utf8', timeout: 60000 });
    const lines = output.trim().split(/\r?\n/);
    assert.equal(lines.length, 16);
    const detailed = detailedSharedLayouts(raws);
    for (let id = 1; id <= 8; id += 1) {
      const full = lines[(id - 1) * 2].match(/^LUA_FIELDS (\d+) (.*)$/);
      const partial = lines[(id - 1) * 2 + 1].match(/^LUA_FIELDS (\d+) (.*)$/);
      assert.ok(full && partial);
      assert.equal(Number(full[1]), id);
      assert.equal(Number(partial[1]), id);
      assert.deepEqual(full[2].split(','), detailed[id].map((field) => field.name), `Lua runtime full struct ${id}`);
      assert.deepEqual(partial[2].split(',').filter(Boolean), detailed[id].filter((field) => field.offset + field.length <= 8).map((field) => field.name), `Lua runtime partial struct ${id}`);
    }
    console.log('[PASS] Lua runtime lockstep: 8/8 full sentinel structs + 8/8 truncated structs, exact field counts/names, bytes zero[3]');
  } finally {
    await fsp.rm(fixture, { recursive: true, force: true });
  }
}

function testPolicyAndMotorLockstep() {
  const headerAbilities = Array.from(HEADER.matchAll(/#define\s+AEGIS_ABILITY_\w+\s+"([^"]+)"/g), (match) => match[1]).sort();
  const policyAbilities = Array.from(SECPOL.matchAll(/^ability\s+(aegis\/\w+)\s+allow/gm), (match) => match[1]).sort();
  assert.deepEqual(policyAbilities, headerAbilities);
  const block = (type) => SECPOL.match(new RegExp(`allow ${type} self:ability \\{([\\s\\S]*?)\\};`))?.[1] ?? '';
  const guardian = block('aegis_guardian_t');
  const planner = block('aegis_planner_t');
  const ivi = block('aegis_ivi_t');
  for (const ability of headerAbilities) {
    assert.ok(guardian.includes(ability), `Guardian missing ${ability}`);
    assert.ok(!ivi.includes(ability), `Untrusted type must not receive ${ability}`);
  }
  for (const ability of ['aegis/lidar_read', 'aegis/brake_write', 'aegis/motor_write']) assert.ok(planner.includes(ability));
  assert.ok(!planner.includes('aegis/lidar_write'));
  assert.ok(!guardian.includes('xprocess_debug'));
  assert.ok(!guardian.includes('network/jailroot'));

  assert.equal(EV_PARAMS.wheelRadiusM, 0.34);
  assert.equal(EV_PARAMS.gearRatio, 9.0);
  const constants = MOTOR_C.match(/\(v \/ ([0-9.]+)\) \* ([0-9.]+)/);
  assert.ok(constants);
  assert.equal(Number(constants[1]), EV_PARAMS.wheelRadiusM);
  assert.equal(Number(constants[2]), EV_PARAMS.gearRatio);
  for (const [speed, torque] of [[0, 0], [25.5, 40], [45, -140]]) {
    const omega = (Math.max(0, speed) / EV_PARAMS.wheelRadiusM) * EV_PARAMS.gearRatio;
    const expectedRpm = (omega * 60) / (2 * Math.PI);
    const expectedKw = (torque * omega) / 1000;
    const actual = computeMotorMetrics(speed, torque);
    assert.ok(Math.abs(actual.rpm - expectedRpm) <= 0.01);
    assert.ok(Math.abs(actual.powerKw - expectedKw) <= 0.01);
  }
  assert.ok(MOTOR_C.includes('/ 1000.0'));
  console.log(`[PASS] ${headerAbilities.length}/6 secpol ability definitions/grants and motor wheel/gear/RPM/kW constants agree`);
}

async function main() {
  compareLayouts();
  const raws = testGoldenRoundtrips();
  await compileArchitectures();
  await testLuaRuntime(raws);
  testPolicyAndMotorLockstep();
  console.log('ALL 3-WAY ABI LOCKSTEP TESTS PASSED!');
}

main().catch((err) => {
  console.error('ABI lockstep test FAILED:', err);
  process.exitCode = 1;
});
