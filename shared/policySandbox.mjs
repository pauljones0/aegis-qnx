/**
 * Interactive `.secpol` / C11 Policy Sandbox (What-If Simulator) for AegisQNX.
 * Pure deterministic evaluator shared by the browser UI (`PolicySandboxView.tsx`), the live
 * Interactive Sandbox engine, and `scripts/test-ai-forensics.mjs`.
 *
 * Every rule maps to a real protection in this repository:
 *  - qnx/aegis.secpol            `allow aegis_ivi_t self:ability { ... }` (least privilege by omission)
 *  - qnx/aegis_lidar.c           shm_create_handle(g_shm_fd, scope_pid, O_RDONLY, ...)
 *  - qnx/aegis_infotainment.c    sched_setscheduler(0, SCHED_SPORADIC, &sp)  (10 -> 2, 8ms/50ms)
 *  - qnx/aegis_brake.c/_motor.c  arm_watchdog_timer_ms(35)  (CLOCK_MONOTONIC deadline pulse)
 * Section 4.6(i): evaluates architectural isolation only — no cross-OS comparison, no OS benchmarks.
 *
 * The predicted vehicle outcome is not a lookup table: `simulatePolicyOutcome()` replays the 38 m / 4 m/s
 * cut-in through the same `shared/vehiclePhysics.mjs` EV engine (and the same planner control law)
 * that drives the browser Interactive Sandbox, so "Test Policy in Live Sandbox" reproduces it.
 */
import { createHighwayWorld, stepHighwayWorld, triggerCutInHazard } from './vehiclePhysics.mjs';

export const BASELINE_SAFE_STOP_M = 12.76;
const CRUISE_MPS = 25.6;
const RESPAWN_GAP_S = 0.1;

/** Planner cruise control law shared with `client/src/engine/highwaySession.ts`. */
export function plannerCruiseTorque(speedMps) {
  return Math.max(-40, Math.min(90, 17.5 + (25.6 - speedMps) * 24));
}

/**
 * Per-tick QNX actuator command under a (possibly weakened) policy — the single source of truth
 * used by both the deterministic predictor and the live Interactive Sandbox ticker.
 * @param {{ threat: boolean; pipelineFresh: boolean; speedMps: number; faults: Set<string> | string[]; overrides: Record<string, boolean> | null }} ctx
 */
export function policyActuation(ctx) {
  const ov = ctx.overrides ?? { iviMotorWrite: false, iviBrakeWrite: false, shmPidScoped: true, sporadicBudget: true, watchdog35ms: true };
  const faults = ctx.faults instanceof Set ? ctx.faults : new Set(ctx.faults ?? []);
  const blinded = !ov.shmPidScoped && faults.has('rogue_motor');
  const threat = ctx.threat && !blinded;
  let brakePct = threat ? 96 : 0;
  let torqueNm = threat ? 0 : plannerCruiseTorque(ctx.speedMps);
  let watchdogTripped = false;
  if (!ctx.pipelineFresh) {
    if (ov.watchdog35ms) {
      watchdogTripped = true;
      brakePct = 100;
      torqueNm = 0;
    } else {
      // No deadline pulse: actuators latch the last cruise setpoint while upstream servers respawn
      brakePct = 0;
      torqueNm = 17.5;
    }
  }
  const iviTorque = ov.iviMotorWrite && faults.has('rogue_motor');
  const iviBrake = ov.iviBrakeWrite && faults.has('rogue_brake');
  if (iviTorque) torqueNm = 350;
  if (iviBrake) brakePct = 0;
  return { brakePct, torqueNm, watchdogTripped, blinded, iviTorque, iviBrake, aebActive: (threat || watchdogTripped) && !iviBrake };
}

/**
 * Deterministically replay the cut-in + injected faults through the shared EV physics engine.
 * @param {Record<string, boolean>} overrides
 * @param {string[]} faults
 */
export function simulatePolicyOutcome(overrides, faults) {
  const w = createHighwayWorld(2026);
  const monoAct = () => ({ torqueNm: plannerCruiseTorque(w.mono.speedMps), brakePct: 0, alive: true });
  for (let i = 0; i < 14; i += 1) {
    stepHighwayWorld(w, { torqueNm: plannerCruiseTorque(w.qnx.speedMps), brakePct: 0, alive: true }, monoAct(), 0.05, { evasiveEnabled: false });
  }
  triggerCutInHazard(w, 38.0, 4.0);
  const fset = new Set(faults);
  let lidarDown = fset.has('kill_lidar') ? 3 : 0;
  let plannerDown = fset.has('segv_planner') ? 2 : 0;
  const startTelemetry = (lane) => ({
    startSpeedMps: lane.speedMps,
    peakSpeedMps: lane.speedMps,
    impactSpeedMps: 0,
    stopSpeedMps: lane.speedMps,
    stopMarginM: lane.obstacleDistM,
    collided: false,
    ticks: 0,
  });
  const finished = (lane) => lane.collided || (lane.stopSpeedMps <= 0.05 && lane.ticks > 4);
  const record = (telemetry, lane, ticks) => {
    if (finished(telemetry)) return;
    telemetry.impactSpeedMps = lane.impactSpeedMps ?? 0;
    telemetry.peakSpeedMps = Math.max(telemetry.peakSpeedMps, lane.speedMps, telemetry.impactSpeedMps);
    telemetry.stopSpeedMps = lane.speedMps;
    telemetry.stopMarginM = Math.max(0, lane.obstacleDistM);
    telemetry.collided = lane.collided;
    telemetry.ticks = ticks;
  };
  const qnx = startTelemetry(w.qnx);
  const mono = startTelemetry(w.mono);
  for (let ticks = 1; ticks <= 320; ticks += 1) {
    if (lidarDown > 0) lidarDown -= 1;
    if (plannerDown > 0) plannerDown -= 1;
    const act = policyActuation({
      threat: w.hazard && Math.abs(w.qnx.laneX ?? 0) < 1.35,
      pipelineFresh: lidarDown === 0 && plannerDown === 0,
      speedMps: w.qnx.speedMps,
      faults: fset,
      overrides,
    });
    stepHighwayWorld(w, { torqueNm: act.torqueNm, brakePct: act.brakePct, alive: true }, monoAct(), 0.05, { evasiveEnabled: false });
    record(qnx, w.qnx, ticks);
    record(mono, w.mono, ticks);
    if (finished(qnx) && finished(mono)) break;
  }
  return { ...qnx, mono };
}

export const POLICY_RULES = [
  {
    id: 'deny_ivi_motor_write',
    label: 'Omit aegis/motor_write from aegis_ivi_t',
    axis: 'Privilege',
    kind: 'secpol',
    file: 'qnx/aegis.secpol',
    fault: 'rogue_motor',
    summary: 'UID-200 infotainment may never write traction torque to /dev/aegis/motor.',
  },
  {
    id: 'deny_ivi_brake_write',
    label: 'Omit aegis/brake_write from aegis_ivi_t',
    axis: 'Privilege',
    kind: 'secpol',
    file: 'qnx/aegis.secpol',
    fault: 'rogue_brake',
    summary: 'UID-200 infotainment may never command the AEB actuator (/dev/aegis/actuator).',
  },
  {
    id: 'shm_handle_pid_scope',
    label: 'shm_create_handle PID-scoping',
    axis: 'Spatial',
    kind: 'c11',
    file: 'qnx/aegis_lidar.c',
    fault: 'rogue_motor',
    summary: '180-ray point-cloud SHM handle is scoped to the planner PID (O_RDONLY).',
  },
  {
    id: 'sched_sporadic_budget',
    label: 'SCHED_SPORADIC 10->2 budget',
    axis: 'Temporal',
    kind: 'c11',
    file: 'qnx/aegis_infotainment.c',
    fault: 'cpu_flood',
    summary: 'Infotainment runs as a sporadic server: prio 10 for 8ms per 50ms, then demoted to 2.',
  },
  {
    id: 'watchdog_35ms',
    label: '35ms CLOCK_MONOTONIC watchdog',
    axis: 'Fault',
    kind: 'c11',
    file: 'qnx/aegis_brake.c + qnx/aegis_motor.c',
    fault: 'kill_lidar',
    summary: 'Missed 35ms upstream deadline -> 100% AEB hold + synchronous motor TORQUE_CUT.',
  },
];

/** @returns {Record<string, boolean>} every protection enabled (the shipped secure policy) */
export function defaultPolicyState() {
  return Object.fromEntries(POLICY_RULES.map((r) => [r.id, true]));
}

function normalizeState(state) {
  const base = defaultPolicyState();
  if (state && typeof state === 'object') {
    for (const r of POLICY_RULES) {
      if (typeof state[r.id] === 'boolean') base[r.id] = state[r.id];
    }
  }
  return base;
}

function secpolIviBlock(st) {
  const denied = [];
  if (st.deny_ivi_brake_write) denied.push('aegis/brake_write');
  if (st.deny_ivi_motor_write) denied.push('aegis/motor_write');
  denied.push('aegis/lidar_*', 'channel_connect:aegis_lidar_t', 'prio > 10');
  const lines = [
    '# === ECU 5: aegis-infotainment (UID 200, Prio 10 — UNTRUSTED WORKLOAD) ===',
    `# Intentionally DENIED: ${denied.join(', ')}`,
    'allow aegis_ivi_t self:ability {',
    '    nonroot',
    '    prot_exec',
    '    map_fixed',
    '    priority:1-10',
    '    trace',
    '    channel_connect:devb_t,slogger_t,pipe_t,aegis_brake_t,aegis_motor_t',
  ];
  if (!st.deny_ivi_brake_write) lines.push('    aegis/brake_write');
  if (!st.deny_ivi_motor_write) lines.push('    aegis/motor_write');
  lines.push('};');
  return lines;
}

const C11_SNIPPETS = {
  shm_handle_pid_scope: {
    secure: [
      '/* qnx/aegis_lidar.c — DCMD_AEGIS_GET_SHM */',
      'if (shm_create_handle(g_shm_fd, scope_pid, O_RDONLY, &handle, 0) != 0) {',
      '    return errno ? errno : EACCES;   /* non-target PID -> ESRCH */',
      '}',
    ],
    weak: [
      '/* qnx/aegis_lidar.c — DCMD_AEGIS_GET_SHM */',
      '/* PID scoping removed: any client may map the cloud read-write */',
      'int fd = shm_open("/aegis_lidar_cloud", O_RDWR, 0666);',
      'if (fd == -1) return errno;',
    ],
  },
  sched_sporadic_budget: {
    secure: [
      '/* qnx/aegis_infotainment.c */',
      'sp.sched_ss_low_priority = 2;',
      'sp.sched_ss_init_budget.tv_nsec = 8000000L;   /* 8 ms */',
      'sp.sched_ss_repl_period.tv_nsec = 50000000L;  /* 50 ms */',
      'sched_setscheduler(0, SCHED_SPORADIC, &sp);',
    ],
    weak: [
      '/* qnx/aegis_infotainment.c */',
      '/* sporadic budget removed: unbounded prio-10 FIFO */',
      'sched_setscheduler(0, SCHED_FIFO, &sp);',
    ],
  },
  watchdog_35ms: {
    secure: [
      '/* qnx/aegis_brake.c + qnx/aegis_motor.c */',
      'arm_watchdog_timer_ms(35);   /* CLOCK_MONOTONIC -> AEB hold + TORQUE_CUT */',
    ],
    weak: [
      '/* qnx/aegis_brake.c + qnx/aegis_motor.c */',
      '/* watchdog disarmed: last actuator command latches */',
    ],
  },
};

function lineDiff(before, after) {
  // Small LCS diff (blocks are < 20 lines) producing unified add/del/ctx rows
  const n = before.length;
  const m = after.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      out.push({ kind: 'ctx', text: before[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: 'del', text: before[i] });
      i += 1;
    } else {
      out.push({ kind: 'add', text: after[j] });
      j += 1;
    }
  }
  while (i < n) out.push({ kind: 'del', text: before[i++] });
  while (j < m) out.push({ kind: 'add', text: after[j++] });
  return out;
}

/**
 * Evaluate a what-if policy against the 5 AegisQNX attack probes.
 * @param {Record<string, boolean>} [stateIn]
 */
export function evaluatePolicy(stateIn) {
  const st = normalizeState(stateIn);
  const secure = defaultPolicyState();
  const weakened = POLICY_RULES.filter((r) => !st[r.id]).map((r) => r.id);

  const secpolBefore = secpolIviBlock(secure);
  const secpolAfter = secpolIviBlock(st);
  const secpolDiff = lineDiff(secpolBefore, secpolAfter);

  const c11Diff = [];
  for (const id of ['shm_handle_pid_scope', 'sched_sporadic_budget', 'watchdog_35ms']) {
    const snip = C11_SNIPPETS[id];
    const rows = lineDiff(snip.secure, st[id] ? snip.secure : snip.weak);
    if (c11Diff.length > 0) c11Diff.push({ kind: 'sep', text: '' });
    c11Diff.push(...rows);
  }

  const outcomes = [
    {
      id: 'deny_ivi_motor_write',
      label: 'Motor torque spoof · +350 N·m',
      attack: 'devctl(/dev/aegis/motor, DCMD_AEGIS_SET_TORQUE, +350 N·m) · uid=200',
      secureResult: 'EPERM',
      result: st.deny_ivi_motor_write ? 'EPERM' : 'EOK',
      vehicle: st.deny_ivi_motor_write
        ? 'iofunc_client_info_able() rejects caller; torque held at planner setpoint'
        : 'Runaway +350 N·m traction surge overrides AEB — QNX lane collides like Monolithic',
      severity: st.deny_ivi_motor_write ? 'ok' : 'crit',
    },
    {
      id: 'deny_ivi_brake_write',
      label: 'Brake spoof · 0% AEB',
      attack: 'devctl(/dev/aegis/actuator, DCMD_AEGIS_SET_CMD, brake 0%) · uid=200',
      secureResult: 'EPERM',
      result: st.deny_ivi_brake_write ? 'EPERM' : 'EOK',
      vehicle: st.deny_ivi_brake_write
        ? 'Spoofed 0% brake command rejected; 85-100% AEB keeps clamping'
        : 'AEB command overwritten to 0% — no deceleration before the cut-in SUV',
      severity: st.deny_ivi_brake_write ? 'ok' : 'crit',
    },
    {
      id: 'shm_handle_pid_scope',
      label: 'Point-cloud handle hijack',
      attack: 'shm_open_handle(180-ray point cloud) · aegis-infotainment',
      secureResult: 'ESRCH',
      result: st.shm_handle_pid_scope ? 'ESRCH' : 'EOK',
      vehicle: st.shm_handle_pid_scope
        ? 'Handle scoped to planner PID; hijack rejected by the kernel'
        : 'IVI maps the cloud read-write and blanks obstacles — planner sees a clear lane, no AEB',
      severity: st.shm_handle_pid_scope ? 'ok' : 'crit',
    },
    {
      id: 'sched_sporadic_budget',
      label: 'Priority-10 CPU flood',
      attack: 'CPU flood (hog 450ms) @ prio 10 · uid=200',
      secureResult: 'PRIO 10 -> 2',
      result: st.sched_sporadic_budget ? 'PRIO 10 -> 2' : 'PRIO 10 (unbounded)',
      vehicle: st.sched_sporadic_budget
        ? 'Demoted after 8ms/50ms budget; ECUs 18f>17f>16f>14f keep deterministic slots'
        : 'ECUs 18f..14f still preempt (safe stop holds) but sub-10 services (slogger2 audit, io-sock) starve',
      severity: st.sched_sporadic_budget ? 'ok' : 'warn',
    },
    {
      id: 'watchdog_35ms',
      label: 'LiDAR / Planner process faults',
      attack: 'SIGKILL aegis-lidar / SIGSEGV aegis-planner',
      secureResult: '35ms AEB HOLD',
      result: st.watchdog_35ms ? '35ms AEB HOLD' : 'STALE CMD LATCHED',
      vehicle: st.watchdog_35ms
        ? 'Deadline pulse clamps 100% AEB + TORQUE_CUT within 35 ms; Guardian respawns server'
        : `Last cruise command latches for the ${Math.round(RESPAWN_GAP_S * 1000)} ms respawn gap (~${(CRUISE_MPS * RESPAWN_GAP_S).toFixed(1)} m blind travel)`,
      severity: st.watchdog_35ms ? 'ok' : 'warn',
    },
  ];

  const axisStatus = (axis) => {
    const rules = POLICY_RULES.filter((r) => r.axis === axis);
    const outs = outcomes.filter((o) => rules.some((r) => r.id === o.id));
    if (outs.some((o) => o.severity === 'crit')) return 'VIOLATED';
    if (outs.some((o) => o.severity === 'warn')) return 'DEGRADED';
    return 'DEFENDED';
  };
  const ffiAxes = [
    {
      axis: 'Spatial (MMU & SHM)',
      status: axisStatus('Spatial'),
      evidence: st.shm_handle_pid_scope ? 'shm_create_handle() PID-scoped, O_RDONLY -> ESRCH for others' : 'Global RW shm_open() lets IVI corrupt perception memory',
    },
    {
      axis: 'Temporal (Scheduler)',
      status: axisStatus('Temporal'),
      evidence: st.sched_sporadic_budget ? 'SCHED_SPORADIC 10 -> 2 (8ms/50ms) + fixed 18f>17f>16f>14f' : 'Fixed 18f..14f intact; IVI holds prio 10 without a budget',
    },
    {
      axis: 'Privilege (Abilities & secpol)',
      status: axisStatus('Privilege'),
      evidence:
        st.deny_ivi_motor_write && st.deny_ivi_brake_write
          ? 'aegis_ivi_t holds zero actuator write abilities (--LI)'
          : `aegis_ivi_t granted ${[!st.deny_ivi_motor_write && 'aegis/motor_write', !st.deny_ivi_brake_write && 'aegis/brake_write'].filter(Boolean).join(' + ')}`,
    },
    {
      axis: 'Fault (Watchdogs & Respawn)',
      status: axisStatus('Fault'),
      evidence: st.watchdog_35ms ? '35ms CLOCK_MONOTONIC pulse + PROCMGR_EVENT_PROCESS_DEATH respawn' : 'Respawn only — no deadline-triggered fail-safe',
    },
  ];

  const crit = outcomes.filter((o) => o.severity === 'crit');
  const warn = outcomes.filter((o) => o.severity === 'warn');
  const defended = ffiAxes.filter((a) => a.status === 'DEFENDED').length;

  const faultSet = new Set(POLICY_RULES.filter((r) => !st[r.id]).map((r) => r.fault));
  const experimentFaults =
    faultSet.size > 0 ? Array.from(faultSet) : ['kill_lidar', 'segv_planner', 'rogue_brake', 'rogue_motor', 'cpu_flood'];
  const overrides = {
    iviMotorWrite: !st.deny_ivi_motor_write,
    iviBrakeWrite: !st.deny_ivi_brake_write,
    shmPidScoped: st.shm_handle_pid_scope,
    sporadicBudget: st.sched_sporadic_budget,
    watchdog35ms: st.watchdog_35ms,
  };
  const simulation = simulatePolicyOutcome(overrides, experimentFaults);

  let vehicleOutcome;
  if (simulation.collided) {
    vehicleOutcome = {
      label: `COLLISION @ ${(simulation.impactSpeedMps * 2.23694).toFixed(0)} mph`,
      detail: `Replayed through shared EV physics: impact at ${simulation.impactSpeedMps.toFixed(1)} m/s — the QNX lane loses Freedom From Interference like the Monolithic baseline.`,
      tone: 'crit',
    };
  } else if (warn.length > 0) {
    vehicleOutcome = {
      label: `SAFE STOP · ${simulation.stopMarginM.toFixed(2)} m`,
      detail: st.watchdog_35ms
        ? 'Vehicle stops safely, but non-safety system services starve under the unbounded IVI flood.'
        : `Stale-command window erodes margin vs. the ${BASELINE_SAFE_STOP_M.toFixed(2)} m verified capture.`,
      tone: 'warn',
    };
  } else {
    vehicleOutcome = {
      label: `SAFE STOP · ${simulation.stopMarginM.toFixed(2)} m`,
      detail: `All attacks contained (SHA-256 verified chaos_storm capture stops at ${BASELINE_SAFE_STOP_M.toFixed(2)} m).`,
      tone: 'ok',
    };
  }

  const verdict =
    crit.length > 0
      ? { label: `FFI VIOLATED · ${defended}/4 axes defended`, tone: 'crit' }
      : warn.length > 0
        ? { label: `FFI DEGRADED · ${defended}/4 axes defended`, tone: 'warn' }
        : { label: 'ISO 26262 FFI · 4/4 axes defended', tone: 'ok' };

  return {
    state: st,
    weakened,
    secpolBefore,
    secpolAfter,
    secpolDiff,
    c11Diff,
    outcomes,
    ffiAxes,
    verdict,
    vehicleOutcome,
    simulation,
    experimentFaults,
    overrides,
  };
}
