#!/usr/bin/env node
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

async function waitForHealth(baseUrl, timeoutMs = 150000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const data = await res.json();
        if (data.qemuConnected) return data;
      }
    } catch {
      // Wait for server startup
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error('Timed out waiting for bridge /api/health qemuConnected=true');
}

async function main() {
  const port = 4183;
  const qnxPort = 9103;
  const baseUrl = `http://127.0.0.1:${port}`;
  const nodeBin = process.execPath;

  const bridge = spawn(
    nodeBin,
    ['server/bridge.mjs', '--serve-dist', '--boot-qemu', '--port', String(port), '--qnx-port', String(qnxPort)],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  bridge.stdout.on('data', (d) => process.stdout.write(`[bridge] ${d}`));
  bridge.stderr.on('data', (d) => process.stderr.write(`[bridge:err] ${d}`));

  try {
    const health = await waitForHealth(baseUrl);
    console.log('Health OK:', health);
    assert.equal(health.ok, true);
    assert.equal(health.qemuConnected, true);

    const capsRes = await fetch(`${baseUrl}/api/captures`);
    assert.equal(capsRes.status, 200);
    const caps = await capsRes.json();
    assert.equal(caps.captures.length, 7, 'Expected all 7 captures including rogue_motor & chaos_storm');
    assert(caps.captures.some((c) => c.id === 'chaos_storm'), 'Missing chaos_storm capture');
    assert(caps.captures.some((c) => c.id === 'rogue_motor'), 'Missing rogue_motor capture');
    for (const c of caps.captures) {
      assert.equal(c.verified, true, `Capture not verified: ${c.id}`);
    }
    console.log('Verified all 7 SHA-256 captures via /api/captures');

    const evRes = await fetch(`${baseUrl}/api/evidence`);
    assert.equal(evRes.status, 200);
    const ev = await evRes.json();
    assert(ev.pidin.includes('aegis-brake'), 'pidin missing aegis-brake');
    assert(ev.pidin.includes('aegis-motor'), 'pidin missing aegis-motor');
    assert(ev.abilities.includes('aegis/brake_write'), 'abilities missing aegis/brake_write');
    assert(ev.abilities.includes('aegis/motor_write'), 'abilities missing aegis/motor_write');
    assert(ev.slog2info.includes('EPERM'), 'slog2info missing EPERM');
    console.log('Verified /api/evidence pidin + abilities + slog2info');

    const bundleRes = await fetch(`${baseUrl}/api/audit-bundle`);
    assert.equal(bundleRes.status, 200);
    const bundle = await bundleRes.json();
    assert.equal(bundle.captures.length, 7, 'Audit bundle expected 7 captures');
    assert(bundle.qnxApiInventory.length >= 6, 'Audit bundle expected >= 6 QNX API inventory entries');
    assert(bundle.section46iComplianceNotice, 'Audit bundle missing section46iComplianceNotice');
    for (const c of bundle.captures) {
      assert.equal(c.verified, true, `Audit bundle capture unverified: ${c.id}`);
    }
    console.log(`Verified /api/audit-bundle (${bundle.qnxApiInventory.length} APIs, 7 verified captures)`);

    // Run live chaos_storm scenario end-to-end over WebSocket against real QNX 8.0 QEMU
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const liveFrames = [];

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket live simulation timed out')), 45000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'start', scenario: 'chaos_storm', autoFault: true }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'frame') {
          assert.equal(msg.source, 'live_qnx');
          liveFrames.push(msg.frame);
        } else if (msg.type === 'complete') {
          clearTimeout(timer);
          ws.close();
          resolve();
        } else if (msg.type === 'error') {
          clearTimeout(timer);
          reject(new Error(`WS error: ${msg.message}`));
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert(liveFrames.length >= 75, `Expected >=75 live frames, got ${liveFrames.length}`);
    const first = liveFrames[0];
    const last = liveFrames[liveFrames.length - 1];
    const maxRogueBlocks = Math.max(...liveFrames.map((f) => Number(f.qnx?.rogue_blocks ?? 0)));
    const maxShmBlocks = Math.max(...liveFrames.map((f) => Number(f.qnx?.shm_hijack_blocks ?? 0)));
    const maxRespawns = Math.max(...liveFrames.map((f) => Number(f.qnx?.respawn_count ?? 0)));
    const sawWatchdog = liveFrames.some((f) => Boolean(f.qnx?.watchdog_tripped));

    assert.equal(last.mono_world.collided, true, 'Expected mono collision in live chaos_storm');
    assert.equal(last.qnx_world.collided, false, 'Expected QNX safe stop in live chaos_storm');
    assert(last.qnx_world.obstacle_dist_m > 0, 'Expected positive clearance');
    assert.equal(last.qnx.secpol_immutable, true, 'Expected immutable secpol on live QNX 8.0');
    assert.equal(last.qnx.procs.infotainment.sched_policy, 'SPORADIC', 'Expected SCHED_SPORADIC on live IVI');
    assert.equal(last.qnx.shm_rays, 180, 'Expected 180-ray zero-copy SHM point cloud');
    assert(maxShmBlocks >= 1, `Expected >=1 kernel SHM hijack denial in chaos_storm, got ${maxShmBlocks}`);
    assert(maxRespawns >= 2, `Expected >=2 Guardian respawns in chaos_storm, got ${maxRespawns}`);
    assert.notEqual(
      last.qnx.procs.lidar.pid,
      first.qnx.procs.lidar.pid,
      'Expected Guardian to respawn lidar with a new PID',
    );
    assert.notEqual(
      last.qnx.procs.planner.pid,
      first.qnx.procs.planner.pid,
      'Expected Guardian to respawn planner with a new PID',
    );
    assert(maxRogueBlocks >= 1, `Expected >=1 EPERM rogue block in chaos_storm, got ${maxRogueBlocks}`);
    assert.equal(sawWatchdog, true, 'Expected Watchdog AEB activation during chaos_storm');
    console.log(
      `LIVE WS PASS (chaos_storm): ${liveFrames.length} frames, mono_collided=${last.mono_world.collided}, ` +
        `qnx_dist=${last.qnx_world.obstacle_dist_m}m, respawns=${maxRespawns}, rogue_blocks=${maxRogueBlocks}, ` +
        `shm_blocks=${maxShmBlocks}, secpol=${last.qnx.secpol_id ?? 'immutable'}, watchdog=${sawWatchdog}, ` +
        `lidar ${first.qnx.procs.lidar.pid}->${last.qnx.procs.lidar.pid}, ` +
        `planner ${first.qnx.procs.planner.pid}->${last.qnx.procs.planner.pid}`,
    );

    const pullRes = await fetch(`${baseUrl}/api/target/pull-kev`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seconds: 0.01 }),
    });
    if (pullRes.status !== 200) assert.fail(`Live .kev pull failed: ${await pullRes.text()}`);
    const pulled = await pullRes.json();
    assert.equal(pulled.ok, true);
    assert(pulled.summary.rawRecordCount > 0, 'Default-path trace_start returned an empty .kev');
    assert(pulled.packets.length > 0, 'Default-path trace_start returned no decoded packets');
    console.log(`Verified live default-path trace_start/fetch_kev (${pulled.summary.rawRecordCount} raw records, ${pulled.packets.length} packets)`);

    const qcRes = await fetch(`${baseUrl}/api/target/qconn-snapshot`);
    assert.equal(qcRes.status, 200, `Expected qconn-snapshot 200, got ${qcRes.status}`);
    const qc = await qcRes.json();
    assert.equal(qc.ok, true);
    assert(qc.info?.SYSNAME === 'QNX' && qc.processCount >= 5, `Unexpected qconn snapshot: ${JSON.stringify(qc)}`);
    assert(
      qc.processes.some((p) => p.includes('aegis-guardian') || p.includes('procnto')),
      'qconn process list missing QNX binaries',
    );
    console.log(`Verified /api/target/qconn-snapshot (${qc.processCount} processes, RELEASE=${qc.info?.RELEASE})`);
  } finally {
    bridge.kill('SIGTERM');
    await new Promise((r) => {
      bridge.once('exit', r);
      setTimeout(() => {
        bridge.kill('SIGKILL');
        r();
      }, 4000);
    });
  }
}

main().catch((err) => {
  console.error('Stage 2 verification FAILED:', err);
  process.exit(1);
});
