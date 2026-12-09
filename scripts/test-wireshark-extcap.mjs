#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';
import { buildGenericKev } from '../shared/kevSynth.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const EXTCAP = path.join(ROOT, 'tools', 'wireshark', 'qnxshark_extcap.py');
const LUA_PATH = path.join(ROOT, 'tools', 'wireshark', 'qnx_ipc.lua');
const CHAOS_KEV = path.join(ROOT, 'captures', 'chaos_storm.kev');

async function testExtcapFifo() {
  const ifaces = execFileSync('/usr/bin/python3', [EXTCAP, '--extcap-interfaces'], { encoding: 'utf8' });
  assert.ok(ifaces.includes('interface {value=qnxshark}'), '--extcap-interfaces missing qnxshark');

  const dlts = execFileSync('/usr/bin/python3', [EXTCAP, '--extcap-dlts', '--extcap-interface', 'qnxshark'], { encoding: 'utf8' });
  assert.ok(dlts.includes('dlt {number=147}{name=USER0}'), '--extcap-dlts missing DLT 147 USER0');

  const cfg = execFileSync('/usr/bin/python3', [EXTCAP, '--extcap-config', '--extcap-interface', 'qnxshark'], { encoding: 'utf8' });
  assert.ok(cfg.includes('--kev-file') && cfg.includes('--source') && cfg.includes('--filter'), '--extcap-config incomplete');
  console.log('[PASS] qnxshark_extcap.py metadata flags verified');

  // Stream through a REAL POSIX mkfifo named pipe cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qnx-extcap-'));
  const fifoPath = path.join(tmpDir, 'wireshark.fifo');
  try {
    execFileSync('mkfifo', [fifoPath]);
    const chunks = [];
    const readerPromise = new Promise((resolve, reject) => {
      const rs = fs.createReadStream(fifoPath);
      rs.on('data', (d) => chunks.push(d));
      rs.on('end', () => resolve(Buffer.concat(chunks)));
      rs.on('error', reject);
    });

    const child = spawn(
      '/usr/bin/python3',
      [
        EXTCAP,
        '--capture',
        '--extcap-interface',
        'qnxshark',
        '--fifo',
        fifoPath,
        '--source',
        'file',
        '--kev-file',
        CHAOS_KEV,
        '--filter',
        'err == EPERM || err == ESRCH || proto == SIGNAL || proto == PROCMGR || proto == SCHED',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let errOut = '';
    child.stderr.on('data', (d) => {
      errOut += d.toString('utf8');
    });

    const [pcapBuf, exitCode] = await Promise.all([
      readerPromise,
      new Promise((resolve) => child.on('exit', resolve)),
    ]);

    assert.equal(exitCode, 0, `extcap capture failed (${exitCode}): ${errOut}`);
    const decoded = decodePcapng(pcapBuf);
    assert.equal(decoded.interfaces[0].linkType, 147);
    assert.ok(decoded.packets.length >= 2, `Expected >=2 FIFO packets, got ${decoded.packets.length}`);
    console.log(`[PASS] Real POSIX mkfifo extcap capture: ${pcapBuf.length}B (${decoded.packets.length} AQNX packets)`);

    const kev = Buffer.from(buildGenericKev({ seed: 23, durationMs: 8 }));
    const requests = [];
    const sockets = new Set();
    const guardian = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      let input = '';
      socket.on('data', (chunk) => {
        input += chunk.toString('utf8');
        while (input.includes('\n')) {
          const index = input.indexOf('\n');
          const line = input.slice(0, index);
          input = input.slice(index + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          requests.push(req.type);
          if (req.type === 'fetch_kev') {
            socket.write(`${JSON.stringify({ ack: 'fetch_kev', offset: 0, next_offset: kev.length, eof: true, bytes: kev.length, data: kev.toString('base64') })}\n`);
          } else {
            socket.write(`${JSON.stringify({ ack: req.type })}\n`);
          }
        }
      });
    });
    await new Promise((resolve, reject) => {
      guardian.once('error', reject);
      guardian.listen(0, '::1', resolve);
    });
    const ipv6Fifo = path.join(tmpDir, 'ipv6.fifo');
    execFileSync('mkfifo', [ipv6Fifo]);
    try {
      const ipv6Chunks = [];
      const ipv6Reader = new Promise((resolve, reject) => {
        const rs = fs.createReadStream(ipv6Fifo);
        rs.on('data', (chunk) => ipv6Chunks.push(chunk));
        rs.on('end', () => resolve(Buffer.concat(ipv6Chunks)));
        rs.on('error', reject);
      });
      const ipv6Child = spawn('/usr/bin/python3', [
        EXTCAP, '--capture', '--extcap-interface', 'qnxshark', '--fifo', ipv6Fifo,
        '--source', 'guardian', '--host', ' ::1 ', '--port', String(guardian.address().port), '--seconds', '1',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let ipv6Error = '';
      ipv6Child.stderr.on('data', (chunk) => { ipv6Error += chunk.toString('utf8'); });
      const [ipv6Pcap, ipv6Exit] = await Promise.all([
        ipv6Reader,
        new Promise((resolve) => ipv6Child.on('exit', resolve)),
      ]);
      assert.equal(ipv6Exit, 0, `bare IPv6 extcap failed (${ipv6Exit}): ${ipv6Error}`);
      assert.ok(decodePcapng(ipv6Pcap).packets.length > 0);
      assert.deepEqual(requests, ['trace_start', 'trace_stop', 'fetch_kev']);
      console.log('[PASS] Bare IPv6 extcap host is stripped, bracketed, attached, and streamed through a real FIFO');
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => guardian.close(resolve));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testLuaDissectorWithHarness() {
  // 1. Bytecode compile check via luac -p
  execFileSync('luac', ['-p', LUA_PATH], { encoding: 'utf8' });
  console.log('[PASS] luac -p tools/wireshark/qnx_ipc.lua zero syntax errors');

  // 2. Build real AQNX binary packets covering structs 1..8 and decode them via lua harness
  const sampleBuf = (len, pairs = []) => {
    const u8 = new Uint8Array(len);
    const dv = new DataView(u8.buffer);
    for (const [off, val, kind] of pairs) {
      if (kind === true || kind === 'f64') dv.setFloat64(off, val, true);
      else if (kind === 'u64') dv.setBigUint64(off, BigInt(val), true);
      else if (kind === 'i32') dv.setInt32(off, val | 0, true);
      else dv.setUint32(off, val >>> 0, true);
    }
    return u8;
  };

  const pkts = [
    {
      arch: 'qnx', proto: 'RESMGR', severity: 'warn', tick: 21, sourceTag: 'wire', src: 'aegis-planner', dst: '/dev/aegis/lidar',
      op: 'DCMD_AEGIS_WAIT_SCAN', abilityName: 'aegis/lidar_read', errCode: 'EOK', info: 'Scan 72B',
      rawBytes: sampleBuf(72, [[0, 21], [16, 25.5, true], [24, 38.0, true], [32, -21.5, true]]), abiLabel: 'aegis_scan_t',
    },
    {
      arch: 'qnx', proto: 'ABILITY', severity: 'crit', tick: 22, sourceTag: 'crafted', src: 'aegis-infotainment', srcUid: 200, dst: '/dev/aegis/motor',
      op: 'DCMD_AEGIS_SET_TORQUE', abilityName: 'aegis/motor_write', errCode: 'EPERM', info: 'Denied +350Nm',
      rawBytes: sampleBuf(40, [[0, 22], [16, 350.0, true]]), abiLabel: 'aegis_motor_cmd_t',
    },
    {
      arch: 'qnx', proto: 'RESMGR', severity: 'nominal', tick: 23, sourceTag: 'wire', src: 'aegis-planner', dst: '/dev/aegis/lidar',
      op: 'DCMD_AEGIS_GET_LIDAR_SHM', abilityName: 'aegis/lidar_read', errCode: 'EOK', info: 'SHM 180 rays',
      rawBytes: sampleBuf(24, [[0, 0x10000000an, 'u64'], [8, 23], [12, 180], [16, 552982, 'i32'], [20, 1488]]), abiLabel: 'aegis_lidar_shm_t',
    },
  ];

  const pcapBytes = encodePcapng(pkts, { app: 'LuaHarness' });
  const decoded = decodePcapng(pcapBytes);
  assert.equal(decoded.packets.length, pkts.length);
  assert.equal(decoded.packets[0].sourceTag, 'wire');
  assert.equal(decoded.packets[1].sourceTag, 'crafted');
  assert.equal(decoded.packets[2].abiLabel, 'aegis_lidar_shm_t (24B LE)');
  const shmDv = new DataView(decoded.packets[2].rawBytes.buffer, decoded.packets[2].rawBytes.byteOffset, decoded.packets[2].rawBytes.byteLength);
  assert.equal(shmDv.getBigUint64(0, true), 0x10000000an);
  assert.equal(shmDv.getUint32(8, true), 23);
  assert.equal(shmDv.getUint32(12, true), 180);
  assert.equal(shmDv.getInt32(16, true), 552982);
  assert.equal(shmDv.getUint32(20, true), 1488);

  // Re-extract raw AQNX EPB payloads directly from PCAPNG blocks for genuine wire-level Lua test
  const aqnxPayloads = [];
  const dv = new DataView(pcapBytes.buffer, pcapBytes.byteOffset, pcapBytes.byteLength);
  let off = 0;
  while (off + 12 <= pcapBytes.length) {
    const bType = dv.getUint32(off, true);
    const bLen = dv.getUint32(off + 4, true);
    if (bType === 0x00000006) {
      const capLen = dv.getUint32(off + 20, true);
      aqnxPayloads.push(Buffer.from(pcapBytes.subarray(off + 28, off + 28 + capLen)).toString('hex'));
    }
    off += bLen;
  }
  assert.equal(aqnxPayloads.length, 3);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qnx-lua-'));
  try {
    const harnessPath = path.join(tmpDir, 'harness.lua');
    const harnessSrc = `
local registered_proto = nil
local field_values = {}
function Proto(name, desc)
  return { name = name, desc = desc, fields = {} }
end
ProtoField = {}
for _, k in ipairs({"string", "bytes", "int8", "uint8", "uint16", "uint32", "int32", "uint64", "double"}) do
  ProtoField[k] = function(abbr, name, base_mode, vs)
    return { abbr = abbr, name = name, type = k }
  end
end
base = { DEC = 1, HEX = 2 }
wtap = { USER0 = 147 }
DissectorTable = {
  get = function(name)
    return {
      add = function(self, dlt, proto)
        registered_proto = proto
      end
    }
  end
}

local function make_tvb(bytes)
  local len = #bytes
  local function range(off, n)
    local sub = bytes:sub(off + 1, off + n)
    return {
      len = function() return #sub end,
      string = function() return sub end,
      uint = function()
        local v = 0
        for i = 1, #sub do v = v * 256 + sub:byte(i) end
        return v
      end,
      le_uint = function()
        local v = 0
        for i = #sub, 1, -1 do v = v * 256 + sub:byte(i) end
        return v
      end,
      __call = function(self, a, b) return range(a, b) end
    }
  end
  local meta = {}
  local function wrap(slice_start, slice_len)
    assert(slice_start >= 0 and slice_len >= 0 and slice_start + slice_len <= #bytes, "out-of-bounds TVB slice")
    local sub = bytes:sub(slice_start + 1, slice_start + slice_len)
    local obj = {
      len = function() return #sub end,
      string = function() return sub end,
      uint = function()
        local v = 0
        for i = 1, #sub do v = v * 256 + sub:byte(i) end
        return v
      end,
      le_uint = function()
        local v = 0
        for i = #sub, 1, -1 do v = v * 256 + sub:byte(i) end
        return v
      end,
    }
    setmetatable(obj, {
      __call = function(_, a, b)
        local sa = a or 0
        local sb = b or (#sub - sa)
        assert(sa >= 0 and sb >= 0 and sa + sb <= #sub, "out-of-bounds sub-TVB slice")
        return wrap(slice_start + sa, sb)
      end
    })
    return obj
  end
  return wrap(0, len)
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
  function t:add_le(field, tvb_slice)
    return self:add(field, tvb_slice)
  end
  return t
end

dofile(${JSON.stringify(LUA_PATH)})
assert(registered_proto ~= nil, "Failed to register USER0 dissector")
local root_tvb = make_tvb("abc")
local sub_tvb = root_tvb(1, 2)
assert(not pcall(function() return sub_tvb(1, 2) end), "Sub-TVB overrun must raise")
assert(not pcall(function() return sub_tvb(-1, 1) end), "Negative sub-TVB offset must raise")

local hex_inputs = {
  "${aqnxPayloads[0]}",
  "${aqnxPayloads[1]}",
  "${aqnxPayloads[2]}"
}

for idx, h in ipairs(hex_inputs) do
  local bin = h:gsub("..", function(cc) return string.char(tonumber(cc, 16)) end)
  local tvb = make_tvb(bin)
  local pinfo = { cols = {} }
  local seen = {}
  local tree = make_tree(seen)
  local consumed = registered_proto.dissector(tvb, pinfo, tree)
  assert(consumed == #bin, string.format("Packet %d consumed %d != %d", idx, consumed, #bin))
  assert(pinfo.cols.protocol ~= nil, "Missing protocol column")
  assert(pinfo.cols.src ~= nil and #pinfo.cols.src > 0, "Missing src column")
  print(string.format("LUA_PKT %d proto=%s src=%s dst=%s fields=%d", idx, pinfo.cols.protocol, pinfo.cols.src, pinfo.cols.dst, #seen))
end
`;
    fs.writeFileSync(harnessPath, harnessSrc);
    const luaOut = execFileSync('lua', [harnessPath], { encoding: 'utf8' });
    assert.ok(luaOut.includes('LUA_PKT 1 proto=QNX8-RESMGR'));
    assert.ok(luaOut.includes('LUA_PKT 2 proto=QNX8-ABILITY'));
    assert.ok(luaOut.includes('shm_handle') || luaOut.includes('LUA_PKT 3 proto=QNX8-RESMGR'));
    console.log(`[PASS] lua qnx_ipc.lua runtime dissection harness:\n${luaOut.trim()}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await testExtcapFifo();
  testLuaDissectorWithHarness();
  console.log('ALL WIRESHARK EXTCAP & LUA TESTS PASSED!');
}

main().catch((err) => {
  console.error('Wireshark extcap test FAILED:', err);
  process.exit(1);
});
