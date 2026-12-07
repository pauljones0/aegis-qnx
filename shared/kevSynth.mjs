/**
 * Deterministic generic QNX 8.0 `.kev` writer (16-byte tracelogger records, fast mode).
 * Emits a byte-exact TRACE_HEADER + CONTROL:TIME + PROCCREATE_NAME combine records + THREAD state,
 * COMM message/pulse, MsgError and SignalKill records so that `parseKev()` and the zero-config
 * `discoverTraceTopology()` engine can be exercised on an arbitrary, non-Aegis system.
 * Used by `scripts/test-ai-forensics.mjs` and the AI Forensics "generic trace" demo button.
 */

const CLS = { CONTROL: 1, KER_CALL: 2, THREAD: 4, USER: 6, COMM: 7 };
const TH = { RUNNING: 1, READY: 2, RECEIVE: 5, REPLY: 6, PROCCREATE_NAME: 192 };
const COMM = { SND_MESSAGE: 0, SND_PULSE: 1, REPLY_MESSAGE: 10 };
const KER = { MSG_ERROR: 13, SIGNAL_KILL: 26 };

export const GENERIC_DEMO_PROCESSES = [
  { name: 'sensor_hub', pid: 4100, prio: 20, policy: 1, path: '/usr/sbin/sensor_hub' },
  { name: 'nav_daemon', pid: 4101, prio: 18, policy: 1, path: '/usr/sbin/nav_daemon' },
  { name: 'rogue_app', pid: 4102, prio: 12, policy: 2, path: '/opt/apps/rogue_app' },
  { name: 'log_sink', pid: 4103, prio: 8, policy: 2, path: '/usr/sbin/log_sink' },
  { name: 'watchdogd', pid: 4104, prio: 24, policy: 1, path: '/usr/sbin/watchdogd' },
];

function header(fileName) {
  const fields = [
    ['FILE_NAME', fileName],
    ['DATE', 'Mon Dec  7 00:00:00 2026'],
    ['VER_MAJOR', '2'],
    ['VER_MINOR', '1'],
    ['LITTLE_ENDIAN', 'TRUE'],
    ['ENCODING', '16 byte events'],
    ['BOOT_DATE', 'Mon Dec  7 00:00:00 2026'],
    ['CYCLES_PER_SEC', '1000000000'],
    ['CPU_NUM', '1'],
    ['SYSNAME', 'QNX'],
    ['NODENAME', 'generic-target'],
    ['SYS_RELEASE', '8.0.0'],
    ['SYS_VERSION', '2026/12/07-00:00:00EST'],
    ['MACHINE', 'x86pc'],
    ['SYSPAGE_LEN', '0'],
  ];
  return `TRACE_HEADER_BEGIN::${fields.map(([k, v]) => `TRACE_${k}::${v}`).join('')}TRACE_HEADER_END::`;
}

/**
 * Build a deterministic synthetic `.kev` buffer for a generic (non-Aegis) QNX system:
 * sensor_hub -> nav_daemon hot IPC edge, rogue_app CPU hog that starves log_sink in the run queue,
 * a watchdogd SIGKILL burst on rogue_app, and MsgError(EPERM) replies.
 * @param {{ seed?: number; durationMs?: number; fileName?: string }} [opts]
 * @returns {Uint8Array}
 */
export function buildGenericKev(opts = {}) {
  let seed = (opts.seed ?? 0x5eed) >>> 0;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const durationUs = Math.min(3_500_000, (opts.durationMs ?? 1200) * 1000);
  const recs = [];
  let tCycles = 1_000;
  const push = (structType, cls, ev, d1, d2) => {
    recs.push([(((structType & 3) << 30) | (0 << 24) | ((cls & 0x1f) << 10) | (ev & 0x3ff)) >>> 0, tCycles >>> 0, d1 >>> 0, d2 >>> 0]);
  };
  const advanceUs = (us) => {
    tCycles += Math.max(1, Math.round(us * 1000));
  };

  push(0, CLS.CONTROL, 1, 0, tCycles);
  const byName = Object.fromEntries(GENERIC_DEMO_PROCESSES.map((p) => [p.name, p]));

  // PROCCREATE_NAME combine records: words[0]=ppid, words[1]=pid, words[2..]=NUL-terminated path
  for (const proc of GENERIC_DEMO_PROCESSES) {
    const pathBytes = new TextEncoder().encode(`${proc.path}\u0000`);
    const padded = new Uint8Array(Math.ceil(pathBytes.length / 8) * 8);
    padded.set(pathBytes);
    const dv = new DataView(padded.buffer);
    push(1, CLS.THREAD, TH.PROCCREATE_NAME, 1, proc.pid);
    for (let off = 0; off < padded.length; off += 8) {
      const last = off + 8 >= padded.length;
      push(last ? 3 : 2, CLS.THREAD, TH.PROCCREATE_NAME, dv.getUint32(off, true), dv.getUint32(off + 4, true));
    }
    advanceUs(40);
  }

  // Wide-mode THREAD records (CB + CE): words[0]=pid, words[1]=tid, words[2]=priority, words[3]=policy
  const emitThreadWide = (ev, name, tid = 1) => {
    const proc = byName[name];
    push(1, CLS.THREAD, ev, proc.pid, tid);
    push(3, CLS.THREAD, ev, proc.prio, proc.policy);
  };
  const run = (name, tid = 1) => emitThreadWide(TH.RUNNING, name, tid);
  const ready = (name, tid = 1) => emitThreadWide(TH.READY, name, tid);
  const recv = (name, tid = 1) => emitThreadWide(TH.RECEIVE, name, tid);

  let t = 0;
  let iter = 0;
  let pendingLogReady = false;
  while (t < durationUs) {
    iter += 1;
    // 1. sensor_hub publishes a sample to nav_daemon (send / receive / reply)
    run('sensor_hub');
    advanceUs(30 + rand() * 20);
    if (iter === 5 || iter === 15) {
      // Non-Aegis custom TraceEvent(1 / 10): must remain USER_EVENT_1/10 (never misclassified as Aegis ABILITY/EPERM)
      push(0, CLS.USER, iter === 5 ? 1 : 10, iter, byName.sensor_hub.pid);
    }
    push(0, CLS.COMM, COMM.SND_MESSAGE, 0x10000 + iter, byName.nav_daemon.pid);
    advanceUs(12);
    run('nav_daemon');
    advanceUs(60 + rand() * 40);
    push(0, CLS.COMM, COMM.REPLY_MESSAGE, 1, byName.sensor_hub.pid);
    advanceUs(10);

    // 2. nav_daemon pulses log_sink every 4th sample; log_sink becomes READY
    if (iter % 4 === 0) {
      push(0, CLS.COMM, COMM.SND_PULSE, 0x2000 + iter, byName.log_sink.pid);
      ready('log_sink');
      pendingLogReady = true;
    }

    // 3. rogue_app hogs the CPU in long bursts while log_sink sits READY (starvation)
    run('rogue_app');
    const hogUs = iter % 9 === 0 ? 26_000 + rand() * 6_000 : 1_800 + rand() * 900;
    advanceUs(hogUs);
    if (iter % 7 === 0) {
      push(0, CLS.KER_CALL, KER.MSG_ERROR, 0x3000 + iter, 1); // MsgError(EPERM) on rogue_app request
      advanceUs(8);
    }
    if (pendingLogReady && iter % 9 !== 0) {
      run('log_sink');
      advanceUs(45);
      recv('log_sink');
      pendingLogReady = false;
    }

    t = (tCycles - 1_000) / 1000;
    if (iter % 40 === 0) {
      push(0, CLS.CONTROL, 1, 0, tCycles);
    }
  }

  // 4. watchdogd escalates: SIGTERM then two SIGKILLs to rogue_app within a few ms (signal burst)
  run('watchdogd');
  advanceUs(120);
  push(0, CLS.KER_CALL, KER.SIGNAL_KILL, byName.rogue_app.pid, 15);
  advanceUs(1_500);
  push(0, CLS.KER_CALL, KER.SIGNAL_KILL, byName.rogue_app.pid, 9);
  advanceUs(900);
  push(0, CLS.KER_CALL, KER.SIGNAL_KILL, byName.rogue_app.pid, 9);
  advanceUs(50);
  run('sensor_hub');

  const head = new TextEncoder().encode(header(opts.fileName ?? 'generic_sensor_hub.kev'));
  const out = new Uint8Array(head.length + recs.length * 16);
  out.set(head, 0);
  const dv = new DataView(out.buffer);
  let off = head.length;
  for (const [h, d0, d1, d2] of recs) {
    dv.setUint32(off, h, true);
    dv.setUint32(off + 4, d0, true);
    dv.setUint32(off + 8, d1, true);
    dv.setUint32(off + 12, d2, true);
    off += 16;
  }
  return out;
}
