#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePcapng } from '../shared/pcapngCodec.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const QNXSHARK = path.join(ROOT, 'bin', 'qnxshark.mjs');
const CHAOS_KEV = path.join(ROOT, 'captures', 'chaos_storm.kev');

function main() {
  const nodeBin = process.execPath;

  // 1. Help exits 0
  const helpOut = execFileSync(nodeBin, [QNXSHARK, '--help'], { encoding: 'utf8' });
  assert.ok(helpOut.includes('qnxshark'), '--help must mention qnxshark');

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
    console.log(`[PASS] qnxshark convert (.kev -> .pcapng -> inspect): ${decoded.packets.length} packets`);

    // 4. Diagnose --json verifies causal findings with #no citations
    const diagRaw = execFileSync(nodeBin, [QNXSHARK, 'diagnose', CHAOS_KEV, '--json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const diag = JSON.parse(diagRaw);
    assert.ok(diag.findings.length >= 2, `Expected >=2 causal findings in chaos_storm.kev`);
    assert.ok(diag.counts.eperm >= 1 || diag.counts.shmDenied >= 1, 'Diagnose must detect EPERM or SHM denial');
    assert.ok(diag.findings.every((f) => f.citation.startsWith('#') && f.packetNo >= 1));
    console.log(`[PASS] qnxshark diagnose: ${diag.findings.length} findings (${diag.findings.map((f) => f.citation).join(', ')})`);

    // 5. Missing file / invalid filter must exit non-zero cleanly
    const badFile = spawnSync(nodeBin, [QNXSHARK, 'inspect', '/nonexistent/missing.kev'], { encoding: 'utf8' });
    assert.notEqual(badFile.status, 0, 'Missing file must exit non-zero');
    const badFilter = spawnSync(nodeBin, [QNXSHARK, 'inspect', CHAOS_KEV, '--filter', 'unknown_field == 1'], { encoding: 'utf8' });
    assert.notEqual(badFilter.status, 0, 'Invalid filter must exit non-zero');
    console.log('[PASS] qnxshark error exit paths verified');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
