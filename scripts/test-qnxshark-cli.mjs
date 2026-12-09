#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const QNXSHARK = path.join(ROOT, 'bin', 'qnxshark.mjs');
const CHAOS_KEV = path.join(ROOT, 'captures', 'chaos_storm.kev');

async function testEpipe(nodeBin) {
  const child = spawn(nodeBin, [QNXSHARK, 'convert', CHAOS_KEV, '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('EPIPE test timed out'));
    }, 10000);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    child.stdout.once('data', () => child.stdout.destroy());
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, `EPIPE must exit 0: ${stderr}`);
        console.log('[PASS] qnxshark EPIPE exit=0 after downstream close');
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function closeServer(server, sockets = new Set()) {
  for (const socket of sockets) socket.destroy();
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function runCli(nodeBin, args) {
  const child = spawn(nodeBin, [QNXSHARK, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`qnxshark ${args.join(' ')} timed out: ${stderr}`));
    }, 10000);
    child.once('error', reject);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

async function testAttachPorts(nodeBin) {
  for (const args of [
    ['attach', '--port', ''],
    ['attach', '--port', 'notaport'],
    ['attach', '127.0.0.1:1', '--port', ''],
    ['attach', '127.0.0.1:1', '--port', '99999'],
    ['attach', '127.0.0.1:1', '--port', '12345'],
    ['attach', '127.0.0.1:1', '--filter', '((('],
  ]) {
    const result = spawnSync(nodeBin, [QNXSHARK, ...args], { encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 2, `${args.join(' ')} must be rejected before dialing: ${result.stderr}`);
  }

  const sockets = new Set();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let input = '';
    let stage = 'info';
    socket.write('QCONN 1.0\r\n');
    socket.on('data', (chunk) => {
      input += chunk.toString('utf8');
      if (stage === 'info' && input.includes('Info\r\n')) {
        input = '';
        stage = 'sinfo';
        socket.write('OS=QNX VERSION=8.0.0\r\n');
      } else if (stage === 'sinfo' && input.includes('service sinfo\r\n')) {
        input = '';
        stage = 'pids';
        socket.write('OK\r\n');
      } else if (stage === 'pids' && input.includes('get pids\r\n')) {
        input = '';
        stage = 'done';
        socket.end('header\0/proc/boot/aegis-guardian');
      }
    });
  });
  const livePort = await listen(server);
  try {
    for (const seconds of ['31', '999', '0', '-1', '', '0x10', '0b10', '0o10', '+2', '1e1', '.5', '1.']) {
      const result = await runCli(nodeBin, ['attach', '--mode', 'qconn', '--port', String(livePort), '--seconds', seconds]);
      assert.equal(result.status, 2, `--seconds=${JSON.stringify(seconds)} must be rejected before dialing: ${result.stderr}`);
      assert.match(result.stderr, /expected a number in \(0, 30\]\./);
      assert.equal(connections, 0, `--seconds=${JSON.stringify(seconds)} must not open a TCP connection`);
    }
    for (const seconds of ['0.1', '30']) {
      const boundary = await runCli(nodeBin, ['attach', '--mode', 'qconn', '--port', String(livePort), '--seconds', seconds, '--json']);
      assert.equal(boundary.status, 0, `--seconds=${seconds} must be accepted: ${boundary.stderr}`);
      assert.equal(JSON.parse(boundary.stdout).port, livePort);
    }
    const live = await runCli(nodeBin, ['attach', '--mode', 'qconn', '--port', String(livePort), '--json']);
    assert.equal(live.status, 0, live.stderr);
    const snapshot = JSON.parse(live.stdout);
    assert.equal(snapshot.host, '127.0.0.1');
    assert.equal(snapshot.port, livePort);
    assert.equal(snapshot.banner, 'QCONN');
  } finally {
    await closeServer(server, sockets);
  }

  const reservation = net.createServer();
  await listen(reservation, 8000);
  await closeServer(reservation);
  const defaultQconn = spawnSync(nodeBin, [QNXSHARK, 'attach', '--mode', 'qconn'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(defaultQconn.status, 1, defaultQconn.stderr);
  assert.match(defaultQconn.stderr, /127\.0\.0\.1:8000/);
  assert.doesNotMatch(defaultQconn.stderr, /9101/);
  console.log('[PASS] qnxshark attach strict pre-dial port/filter/seconds validation, live seconds boundaries and --port routing, and qconn default :8000');
}

async function main() {
  const nodeBin = process.execPath;

  // 1. Help exits 0
  const helpOut = execFileSync(nodeBin, [QNXSHARK, '--help'], { encoding: 'utf8' });
  assert.ok(helpOut.includes('qnxshark'), '--help must mention qnxshark');
  const version = execFileSync(nodeBin, [QNXSHARK, '--version'], { encoding: 'utf8' });
  const shortVersion = execFileSync(nodeBin, [QNXSHARK, '-v'], { encoding: 'utf8' });
  assert.equal(version, shortVersion);
  assert.match(version, /^qnxshark \d+\.\d+\.\d+/);
  assert.equal(spawnSync(nodeBin, [QNXSHARK, '--not-a-flag'], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(nodeBin, [QNXSHARK, 'attach', '--', '-oProxyCommand=bad'], { encoding: 'utf8' }).status, 2);
  for (const flag of ['--limit', '--max-events']) {
    for (const value of ['', '   ', '1x', '+1']) {
      assert.equal(spawnSync(nodeBin, [QNXSHARK, 'inspect', CHAOS_KEV, flag, value], { encoding: 'utf8' }).status, 2, `${flag}=${JSON.stringify(value)}`);
    }
  }
  for (const args of [
    ['attach', ':9101'], ['attach', '[bad][host]'], ['attach', ''], ['attach', '127.0.0.1', '--user', ''],
    ['attach', '127.0.0.1', '--mode', ''], ['attach', '127.0.0.1', '--out', ''],
  ]) {
    assert.equal(spawnSync(nodeBin, [QNXSHARK, ...args], { encoding: 'utf8' }).status, 2, args.join(' '));
  }
  console.log('[PASS] qnxshark version, strict empty/numeric flags, attach host/user validation, usage exit=2');
  await testAttachPorts(nodeBin);

  // 2. Inspect with display filter (--json)
  const inspRaw = execFileSync(
    nodeBin,
    [QNXSHARK, 'inspect', CHAOS_KEV, '--filter', 'err == EPERM || err == ESRCH || proto == SIGNAL', '--limit', '20', '--json'],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  const insp = JSON.parse(inspRaw);
  assert.equal(insp.kind, 'kev');
  assert.ok(insp.totalPackets > 5000, `Expected >5000 packets, got ${insp.totalPackets}`);
  assert.ok(insp.matchedPackets >= 2, `Expected >=2 critical packets matching filter, got ${insp.matchedPackets}`);
  assert.ok(
    insp.packets.some((p) => p.errCode === 'EPERM' || p.errCode === 'ESRCH' || p.proto === 'SIGNAL'),
    'Filtered output must contain EPERM/ESRCH/SIGNAL',
  );
  console.log(`[PASS] qnxshark inspect (--filter + --json): ${insp.matchedPackets}/${insp.totalPackets} matched`);

  const stdinInspect = spawnSync(
    nodeBin,
    [QNXSHARK, 'inspect', '--max-events', '1', '--limit', '1', '--json', '--', '-'],
    { input: fs.readFileSync(CHAOS_KEV), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(stdinInspect.status, 0, stdinInspect.stderr);
  assert.equal(JSON.parse(stdinInspect.stdout).totalPackets, 1);
  assert.equal(JSON.parse(stdinInspect.stdout).file, 'stdin');
  const lateHeaderInput = Buffer.concat([Buffer.alloc(100), fs.readFileSync(CHAOS_KEV)]);
  const lateHeaderInspect = spawnSync(
    nodeBin,
    [QNXSHARK, 'inspect', '--max-events', '1', '--limit', '1', '--json', '--', '-'],
    { input: lateHeaderInput, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(lateHeaderInspect.status, 0, lateHeaderInspect.stderr);
  assert.equal(JSON.parse(lateHeaderInspect.stdout).kind, 'kev', 'stdin sniffing must cover the parser 64 KiB window');
  const stdinDiagnose = spawnSync(
    nodeBin,
    [QNXSHARK, 'diagnose', '--max-events', '1', '--json', '--', '-'],
    { input: fs.readFileSync(CHAOS_KEV), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(stdinDiagnose.status, 0, stdinDiagnose.stderr);
  assert.equal(JSON.parse(stdinDiagnose.stdout).file, 'stdin');
  const stdinConvert = spawnSync(
    nodeBin,
    [QNXSHARK, 'convert', '--max-events', '1', '--stdout', '--', '-'],
    { input: fs.readFileSync(CHAOS_KEV), maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(stdinConvert.status, 0, stdinConvert.stderr.toString('utf8'));
  assert.equal(decodePcapng(stdinConvert.stdout).packets.length, 1);
  assert.ok(stdinConvert.stdout.includes(Buffer.from('qnxshark CLI (stdin)')));
  console.log('[PASS] qnxshark stdin label + 64 KiB sniff + -- sentinel + awaited binary stdout');

  // 3. Convert .kev -> .pcapng and decode round-trip
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qnxshark-cli-'));
  try {
    const outPcap = path.join(tmpDir, 'chaos.pcapng');
    const convOut = execFileSync(
      nodeBin,
      [QNXSHARK, 'convert', CHAOS_KEV, outPcap, '--filter', 'err == EPERM || err == ESRCH || proto == SIGNAL || proto == SCHED || proto == PROCMGR'],
      { encoding: 'utf8' },
    );
    assert.ok(convOut.includes('LINKTYPE_USER0=147'));
    const pcapBuf = fs.readFileSync(outPcap);
    const decoded = decodePcapng(pcapBuf);
    assert.equal(decoded.interfaces[0].linkType, 147);
    assert.ok(decoded.packets.length >= 2, `Expected decoded packets >= 2, got ${decoded.packets.length}`);

    // Re-inspect the converted .pcapng directly!
    const inspPcapRaw = execFileSync(nodeBin, [QNXSHARK, 'inspect', outPcap, '--json'], { encoding: 'utf8' });
    const inspPcap = JSON.parse(inspPcapRaw);
    assert.equal(inspPcap.kind, 'pcapng');
    assert.equal(inspPcap.totalPackets, decoded.packets.length);
    const limitedPcap = JSON.parse(execFileSync(nodeBin, [QNXSHARK, 'inspect', outPcap, '--max-events', '1', '--json'], { encoding: 'utf8' }));
    assert.equal(limitedPcap.totalPackets, 1, '--max-events must also bound PCAPNG decoding');
    const markerPcap = path.join(tmpDir, 'marker.pcapng');
    fs.writeFileSync(markerPcap, encodePcapng([], { app: 'TRACE_HEADER_BEGIN:: PCAPNG metadata' }));
    const markerResult = spawnSync(nodeBin, [QNXSHARK, 'inspect', markerPcap, '--json'], { encoding: 'utf8' });
    assert.equal(markerResult.status, 0, markerResult.stderr);
    assert.equal(JSON.parse(markerResult.stdout).kind, 'pcapng', 'SHB magic must precede marker sniffing');
    console.log(`[PASS] qnxshark convert (.kev -> .pcapng -> inspect): ${decoded.packets.length} packets; magic-first sniffing`);

    // 4. Diagnose --json verifies causal findings with #no citations
    const diagRaw = execFileSync(nodeBin, [QNXSHARK, 'diagnose', CHAOS_KEV, '--json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const diag = JSON.parse(diagRaw);
    assert.ok(diag.findings.length >= 2, `Expected >=2 causal findings in chaos_storm.kev`);
    assert.ok(diag.counts.eperm >= 1 || diag.counts.shmDenied >= 1, 'Diagnose must detect EPERM or SHM denial');
    assert.ok(diag.findings.every((f) => f.citation.startsWith('#') && f.packetNo >= 1));
    console.log(`[PASS] qnxshark diagnose: ${diag.findings.length} findings (${diag.findings.map((f) => f.citation).join(', ')})`);

    // 5. Missing file / invalid filter must exit non-zero cleanly
    const badFile = spawnSync(nodeBin, [QNXSHARK, 'inspect', '/nonexistent/missing.kev'], { encoding: 'utf8' });
    assert.equal(badFile.status, 1, 'Missing file must be runtime/I/O exit 1');
    const badFilter = spawnSync(nodeBin, [QNXSHARK, 'inspect', CHAOS_KEV, '--filter', 'unknown_field == 1'], { encoding: 'utf8' });
    assert.equal(badFilter.status, 2, 'Invalid filter must be usage exit 2');
    console.log('[PASS] qnxshark error exit paths verified');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  await testEpipe(nodeBin);
}

main().catch((err) => {
  console.error('CLI test FAILED:', err);
  process.exitCode = 1;
});
