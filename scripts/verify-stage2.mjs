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
    assert.equal(caps.captures.length, 4);
    for (const c of caps.captures) {
      assert.equal(c.verified, true, `Capture not verified: ${c.id}`);
    }
    console.log('Verified all 4 SHA-256 captures via /api/captures');

    const evRes = await fetch(`${baseUrl}/api/evidence`);
    assert.equal(evRes.status, 200);
    const ev = await evRes.json();
    assert(ev.pidin.includes('aegis-brake'), 'pidin missing aegis-brake');
    assert(ev.slog2info.includes('EPERM'), 'slog2info missing EPERM');
    console.log('Verified /api/evidence pidin + slog2info');

    // Run live kill_lidar scenario end-to-end over WebSocket against real QNX 8.0 QEMU
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const liveFrames = [];

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket live simulation timed out')), 45000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'start', scenario: 'kill_lidar', autoFault: true }));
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
    assert.equal(last.mono_world.collided, true, 'Expected mono collision in live kill_lidar');
    assert.equal(last.qnx_world.collided, false, 'Expected QNX safe stop in live kill_lidar');
    assert(last.qnx_world.obstacle_dist_m > 0, 'Expected positive clearance');
    assert.notEqual(
      last.qnx.procs.lidar.pid,
      first.qnx.procs.lidar.pid,
      'Expected Guardian to respawn lidar with a new PID',
    );
    console.log(
      `LIVE WS PASS: ${liveFrames.length} frames, mono_collided=${last.mono_world.collided}, ` +
        `qnx_dist=${last.qnx_world.obstacle_dist_m}m, lidar PID ${first.qnx.procs.lidar.pid} -> ${last.qnx.procs.lidar.pid}`,
    );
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
