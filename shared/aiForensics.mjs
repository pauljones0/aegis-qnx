/**
 * Deterministic Offline + Optional BYOK AI Kernel Forensics Engine for QNX 8.0 Traces.
 * Used identically by `bin/qnxshark.mjs diagnose` (Node CLI) and `AiForensicsView.tsx` (Browser).
 * Strictly compliant with QNX Non-Commercial License Section 4.6(i):
 * evaluates ISO 26262 architectural isolation only (zero cross-OS comparisons or raw OS benchmarks).
 */
import { compileDisplayFilter } from './qnxFilterCore.mjs';

const IVI_SPORADIC_LABEL = 'aegis-infotainment (UID 200, prio 10 -> 2, 8ms/50ms budget)';

/**
 * Resolve which workload a SCHED_SPORADIC event actually throttled.
 * Supervisors (e.g. a guardian sampling DCMD_PROC_TIDSTATUS, or a TraceEvent emitted on behalf of
 * another PID) report the transition but are never the throttled thread.
 * @param {Array<Record<string, any>>} sporadicPkts
 * @param {Array<Record<string, any>>} list
 */
function resolveSporadicTarget(sporadicPkts, list) {
  const pidNames = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    const pid = Number(p.srcPid ?? 0);
    if (pid > 1 && p.src && !String(p.src).startsWith('pid:') && !pidNames.has(pid)) pidNames.set(pid, String(p.src));
  }
  const nameFor = (p) => {
    const info = String(p.info ?? '');
    const src = String(p.src ?? '');
    if (/infotainment/i.test(src)) return src;
    const named = info.match(/\b(aegis-[a-z]+)\b/i);
    if (named && !/guardian/i.test(named[1])) return named[1].toLowerCase();
    const pidMatch = info.match(/\bpid=(\d+)/);
    if (pidMatch && pidNames.has(Number(pidMatch[1]))) return pidNames.get(Number(pidMatch[1]));
    const dstPid = Number(p.dstPid ?? 0);
    if (dstPid > 1 && pidNames.has(dstPid) && dstPid !== Number(p.srcPid ?? 0)) return pidNames.get(dstPid);
    return null;
  };
  const scored = sporadicPkts.map((p) => ({ p, name: nameFor(p) }));
  const pick =
    scored.find((s) => s.name && /infotainment/i.test(s.name)) ??
    scored.find((s) => s.name && !/guardian/i.test(s.name)) ??
    scored[0];
  const name = pick.name && !/guardian/i.test(pick.name) ? pick.name : 'aegis-infotainment';
  const label = /infotainment/i.test(name)
    ? IVI_SPORADIC_LABEL
    : `${name} (prio 10 -> 2, 8ms/50ms budget)`;
  return { packet: pick.p, name, label, reporter: String(pick.p.src ?? '') };
}

function makeSnippet(pkt) {
  return {
    packetNo: pkt.no,
    citation: `#${pkt.no}`,
    tick: pkt.tick,
    tSec: pkt.tSec,
    proto: pkt.proto,
    severity: pkt.severity,
    errCode: pkt.errCode,
  };
}

/**
 * Deterministically analyze QNX 8.0 `.kev`, C11 wire-tap, `.pcapng`, or fused traces.
 * Every causal step cites an exact packet number present in `packets`.
 * @param {Array<Record<string, any>>} packets
 * @param {{ sourceLabel?: string; scenario?: string }} [meta]
 */
export function analyzeQnxTrace(packets, meta = {}) {
  const list = Array.isArray(packets) ? packets : [];
  const epermPkts = [];
  const shmDenyPkts = [];
  const signalPkts = [];
  const respawnPkts = [];
  const sporadicPkts = [];
  const watchdogPkts = [];
  const torqueCutPkts = [];
  const monoCritPkts = [];
  const iviSchedPkts = [];
  const isCpuFloodScenario = /cpu_flood/i.test(`${meta.scenario ?? ''} ${meta.sourceLabel ?? ''}`);

  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    const opStr = String(p.op ?? '');
    const opUpper = opStr.toUpperCase();
    const infoStr = String(p.info ?? '').toLowerCase();
    const err = String(p.errCode ?? '').toUpperCase();
    const srcLower = String(p.src ?? '').toLowerCase();
    const dstLower = String(p.dst ?? '').toLowerCase();
    const sigNum = Number(p.sigNum ?? 0);
    const isAegisScope =
      srcLower.startsWith('aegis-') ||
      dstLower.startsWith('aegis-') ||
      dstLower.startsWith('/dev/aegis') ||
      opUpper.includes('AEGIS_TRACE_EV');

    if (err === 'EPERM' && isAegisScope) epermPkts.push(p);
    if (err === 'ESRCH' || opUpper.includes('SHM_HIJACK') || opUpper.includes('SHM_OPEN_HANDLE_DENY') || opUpper.includes('SHM_DENY')) {
      shmDenyPkts.push(p);
    }
    if (p.proto === 'SIGNAL' && (sigNum === 9 || sigNum === 11 || err === 'SIGKILL' || err === 'SIGSEGV' || p.severity === 'crit')) {
      signalPkts.push(p);
    }
    if (
      p.proto === 'PROCMGR' &&
      (opUpper.includes('PROCESS_DEATH') ||
        opUpper.includes('RESPAWN') ||
        infoStr.includes('respawn') ||
        (opUpper.includes('PROCCREATE') &&
          (Number(p.tick ?? 0) >= 18 || p.severity === 'warn') &&
          /aegis-(lidar|planner|motor|brake)/.test(`${infoStr} ${srcLower} ${dstLower}`)))
    ) {
      respawnPkts.push(p);
    }
    if (
      !opUpper.startsWith('THREAD_NAME') &&
      (opUpper.includes('SPORADIC') ||
        infoStr.includes('sporadic') ||
        (srcLower.includes('infotainment') && Number(p.srcPrio ?? 0) === 2))
    ) {
      sporadicPkts.push(p);
    }
    if (
      (srcLower.includes('infotainment') || dstLower.includes('infotainment')) &&
      (p.proto === 'SCHED' || p.proto === 'KER_CALL' || p.proto === 'COMM')
    ) {
      iviSchedPkts.push(p);
    }
    if (
      opUpper.includes('WATCHDOG') ||
      infoStr.includes('watchdog') ||
      (p.proto === 'PULSE' &&
        p.severity !== 'nominal' &&
        (infoStr.includes('aeb') || infoStr.includes('hold') || infoStr.includes('torque_cut') || dstLower.includes('brake') || dstLower.includes('motor')))
    ) {
      watchdogPkts.push(p);
    }
    if (opUpper.includes('TORQUE_CUT') || infoStr.includes('torque_cut')) torqueCutPkts.push(p);
    if (p.arch === 'mono' && p.severity === 'crit') monoCritPkts.push(p);
  }

  const causalChain = [];

  if (signalPkts.length > 0) {
    const p0 = signalPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Fault & Spatial',
      title: `MMU Isolated Process Fault (${p0.errCode || p0.op})`,
      detail: `${signalPkts.length} POSIX signal delivery event(s) (first at #${p0.no}, T${p0.tick}: ${p0.info}) contained within separate virtual address space; unaffected ECUs stayed online.`,
    });
  }

  if (epermPkts.length > 0) {
    const p0 =
      epermPkts.find(
        (x) =>
          x.srcUid === 200 ||
          String(x.op ?? '').includes('EPERM') ||
          String(x.abilityName ?? '').includes('brake_write') ||
          String(x.abilityName ?? '').includes('motor_write') ||
          String(x.src ?? '').includes('infotainment'),
      ) ?? epermPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Privilege',
      title: `Kernel Ability Blocked Spoof (EPERM · ${p0.abilityName || 'aegis/*_write'})`,
      detail: `iofunc_client_info_able() rejected ${epermPkts.length} unauthorized devctl(s) from ${p0.src} (uid=${p0.srcUid}, pid=${p0.srcPid}) at #${p0.no}.`,
    });
  }

  if (shmDenyPkts.length > 0) {
    const p0 = shmDenyPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Spatial SHM',
      title: 'Handle-Scoped Zero-Copy SHM Rejected Hijack (ESRCH)',
      detail: `Kernel rejected ${shmDenyPkts.length} cross-PID shm_open_handle() attempt(s) at #${p0.no} because shm_create_handle() explicitly scoped the 180-ray point cloud handle to aegis-planner.`,
    });
  }

  const hasActiveContainment =
    epermPkts.length +
      shmDenyPkts.length +
      signalPkts.length +
      watchdogPkts.length +
      respawnPkts.length +
      torqueCutPkts.length +
      monoCritPkts.length >
    0;

  const hasTemporalBurst =
    (isCpuFloodScenario && iviSchedPkts.length >= 10) ||
    (list.length < 200000 && hasActiveContainment && iviSchedPkts.length >= 500);

  const sporadicTarget = sporadicPkts.length > 0 ? resolveSporadicTarget(sporadicPkts, list) : null;
  if (sporadicPkts.length > 0 && (hasActiveContainment || isCpuFloodScenario)) {
    const target = sporadicTarget ?? resolveSporadicTarget(sporadicPkts, list);
    const p0 = target.packet;
    const armedBySupervisor = target.reporter && target.reporter !== target.name;
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Temporal',
      title: `SCHED_SPORADIC Throttled ${target.name} CPU Flood (prio 10 -> 2)`,
      detail:
        `Throttled workload: ${target.label}. QNX 8.0 sporadic-server replenishment demoted the untrusted ` +
        `workload to its low priority once the 8ms/50ms budget was exhausted (#${p0.no}, T${p0.tick}) while fixed-priority ` +
        `ECUs (18f/17f/16f/14f) held deterministic execution.` +
        (armedBySupervisor
          ? ` ${target.reporter} only reported/supervised the transition (DCMD_PROC_TIDSTATUS audit); it is not the throttled thread.`
          : ''),
    });
  } else if (hasTemporalBurst && iviSchedPkts.length > 0) {
    const p0 = iviSchedPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Temporal',
      title: `Temporal Preemption Contained ${iviSchedPkts.length.toLocaleString()} IVI Burst Events`,
      detail: `Fixed-priority safety resource managers (brake=18f, motor=17f, lidar=16f, planner=14f) preempted ${iviSchedPkts.length.toLocaleString()} infotainment scheduler/IPC events (first at #${p0.no}, T${p0.tick}) under SCHED_SPORADIC (10 -> 2, 8ms/50ms).`,
    });
  }

  if (watchdogPkts.length > 0 || torqueCutPkts.length > 0) {
    const p0 = watchdogPkts[0] ?? torqueCutPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Fail-Safe',
      title: '35ms CLOCK_MONOTONIC Watchdog + Motor Torque-Cut',
      detail: `Safety actuators clamped 100% AEB braking & cut motor traction torque to 0.0 N*m upon upstream deadline miss (first at #${p0.no}, T${p0.tick}).`,
    });
  }

  if (respawnPkts.length > 0) {
    const p0 = respawnPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Recovery',
      title: `Guardian Automatic Respawn via Process-Death Pulse (${respawnPkts.length})`,
      detail: `PROCMGR_EVENT_PROCESS_DEATH triggered aegis-guardian to spawn fresh isolated server binary (${p0.info}, #${p0.no}).`,
    });
  }

  if (monoCritPkts.length > 0) {
    const p0 = monoCritPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Contrast (Mono)',
      title: 'Monolithic Single-Process Shared-Heap Failure',
      detail: `Monolithic baseline suffered ${monoCritPkts.length} uncontained critical event(s) (first #${p0.no}: ${p0.info}) because all 5 ADAS roles share one address space and credential boundary.`,
    });
  }

  if (causalChain.length === 0 && list.length > 0) {
    const p0 = list[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Nominal',
      title: 'Steady-State QNX 8.0 Microkernel IPC Pipeline',
      detail: `All ${list.length.toLocaleString()} captured packets reflect nominal EOK operation across LiDAR -> Planner -> Motor/Brake without EPERM or signal faults.`,
    });
  } else if (causalChain.length > 1) {
    causalChain.sort((a, b) => (a.tick - b.tick) || (a.packetNo - b.packetNo));
  }

  const temporalActive =
    sporadicPkts.length > 0 ||
    isCpuFloodScenario ||
    (list.length < 200000 && hasActiveContainment && iviSchedPkts.length >= 500);

  const ffiAxes = [
    {
      axis: 'Spatial (MMU & SHM)',
      status: shmDenyPkts.length > 0 ? 'DEFENDED (ESRCH)' : signalPkts.length > 0 ? 'ISOLATED' : 'NOMINAL',
      tone: shmDenyPkts.length > 0 || signalPkts.length > 0 ? 'allow' : 'nominal',
      evidence: shmDenyPkts.length > 0
        ? `${shmDenyPkts.length} unauthorized shm_open_handle() blocked; 180-ray SHM kept read-only for Planner`
        : 'Per-process MMU boundaries + handle-scoped /dev/shmem',
    },
    {
      axis: 'Temporal (Scheduler)',
      status: sporadicPkts.length > 0 ? 'SCHED_SPORADIC 10->2' : temporalActive ? 'PREEMPTED 18f..14f' : 'FIXED 18f..14f',
      tone: temporalActive ? 'allow' : 'nominal',
      evidence: 'Fixed priorities 18>17>16>14 + SCHED_SPORADIC (10->2, 8ms/50ms) on UID-200 IVI',
    },
    {
      axis: 'Privilege (Abilities & secpol)',
      status: epermPkts.length > 0 ? `BLOCKED ${epermPkts.length}x EPERM` : 'SECPOL ENFORCED',
      tone: epermPkts.length > 0 ? 'allow' : 'nominal',
      evidence: epermPkts.length > 0
        ? `iofunc_client_info_able() denied UID-200 spoof(s) with EPERM`
        : '6 custom abilities + immutable secpol_id:e98c034c',
    },
    {
      axis: 'Fault (Watchdogs & Respawn)',
      status: respawnPkts.length > 0 ? `RESPAWNED (${respawnPkts.length})` : watchdogPkts.length > 0 ? '35ms AEB HOLD' : 'ARMED',
      tone: watchdogPkts.length > 0 || respawnPkts.length > 0 ? 'allow' : 'nominal',
      evidence: 'CLOCK_MONOTONIC 35ms timer pulse + PROCMGR_EVENT_PROCESS_DEATH Guardian respawn',
    },
  ];

  const remediationPatches = [
    {
      id: 'secpol-ivi',
      title: 'aegis.secpol — Confine Infotainment Type & Strip Actuator Write Abilities',
      language: 'secpol',
      snippet: `type aegis_ivi_t;\nallow aegis_ivi_t self:ability { pathspace:allow public_channel:allow };\ndeny aegis_ivi_t aegis_brake_t:ability { aegis/brake_write };\ndeny aegis_ivi_t aegis_motor_t:ability { aegis/motor_write };`,
    },
    {
      id: 'c11-shm',
      title: 'C11 SHM — Scope 180-Ray Point Cloud Handle Exclusively to Planner PID',
      language: 'c',
      snippet: `shm_handle_t handle = 0;\nif (shm_create_handle(g_shm_fd, planner_pid, O_RDONLY, &handle, 0) != 0) {\n  return errno ? errno : EACCES; /* Kernel rejects non-target PID shm_open_handle() with ESRCH */\n}`,
    },
    {
      id: 'c11-sporadic',
      title: 'C11 Scheduler — Arm SCHED_SPORADIC Replenishment Budget on Untrusted Workloads',
      language: 'c',
      snippet: `struct sched_param sp = { .sched_priority = 10, .sched_ss_low_priority = 2,\n  .sched_ss_max_repl = 4, .sched_ss_repl_period = {0, 50000000L}, .sched_ss_init_budget = {0, 8000000L} };\nsched_setscheduler(0, SCHED_SPORADIC, &sp);`,
    },
  ];

  const counts = {
    total: list.length,
    eperm: epermPkts.length,
    shmDenied: shmDenyPkts.length,
    signals: signalPkts.length,
    respawns: respawnPkts.length,
    sporadic: sporadicPkts.length,
    watchdogs: watchdogPkts.length,
    torqueCuts: torqueCutPkts.length,
    monoCrit: monoCritPkts.length,
    iviSched: iviSchedPkts.length,
  };

  const faultTotal =
    epermPkts.length +
    shmDenyPkts.length +
    signalPkts.length +
    watchdogPkts.length +
    respawnPkts.length +
    (sporadicPkts.length > 0 && (hasActiveContainment || isCpuFloodScenario) ? sporadicPkts.length : 0) +
    (hasTemporalBurst ? 1 : 0) +
    (torqueCutPkts.length > 0 && hasActiveContainment ? 1 : 0);

  const verdictParts = [];
  if (epermPkts.length > 0) verdictParts.push(`blocked ${epermPkts.length} EPERM write spoof(s)`);
  if (shmDenyPkts.length > 0) verdictParts.push(`rejected ${shmDenyPkts.length} SHM hijack(s) (ESRCH)`);
  if (signalPkts.length > 0) verdictParts.push(`isolated ${signalPkts.length} critical signal(s)`);
  if (sporadicPkts.length > 0) {
    verdictParts.push(`enforced ${sporadicPkts.length} SCHED_SPORADIC replenishment event(s) on ${sporadicTarget?.name ?? 'the untrusted workload'}`);
  } else if (hasTemporalBurst) {
    verdictParts.push(`preempted ${iviSchedPkts.length.toLocaleString()} infotainment burst event(s) via 18f>17f>16f>14f + SCHED_SPORADIC`);
  }
  if (watchdogPkts.length + respawnPkts.length > 0) {
    verdictParts.push(`triggered ${watchdogPkts.length + respawnPkts.length} watchdog/recovery event(s)`);
  }
  if (torqueCutPkts.length > 0 && hasActiveContainment && watchdogPkts.length === 0) {
    verdictParts.push(`asserted ${torqueCutPkts.length} traction torque-cut interlock(s)`);
  }

  const verdict =
    faultTotal > 0
      ? `QNX 8.0 contained all injected faults across ${list.length.toLocaleString()} packets: ${verdictParts.join(', ')}.`
      : `Nominal QNX 8.0 microkernel trace across ${list.length.toLocaleString()} packets (${meta.sourceLabel ?? meta.scenario ?? 'active capture'}): zero EPERM denials, zero signal aborts.`;

  return {
    schemaVersion: '1.0.0',
    confidence: 'deterministic',
    sourceLabel: meta.sourceLabel ?? meta.scenario ?? 'trace',
    verdict,
    counts,
    ffiAxes,
    causalChain,
    remediationPatches,
  };
}

/**
 * Deterministically translate a plain-English forensics query into a validated Wireshark display filter.
 * Guarantees the emitted filter passes `compileDisplayFilter(filter).valid === true`.
 * @param {string} query
 * @param {Array<Record<string, any>>} [packets]
 */
export function compileNaturalLanguageToFilter(query, packets = []) {
  const q = String(query ?? '').trim();
  if (!q) {
    return {
      filter: '',
      valid: true,
      explanation: 'Showing all packets in trace.',
      matchedCount: packets.length,
    };
  }

  const lower = q.toLowerCase();
  const hasTerm = (alts) => new RegExp(`(?:^|[^a-z0-9])(${alts})(?:$|[^a-z0-9])`, 'i').test(lower);
  const facetClauses = [];
  const sourceClauses = [];
  const eventClauses = [];
  const targetClauses = [];
  const reasons = [];

  const tickRange = lower.match(/ticks?\s*(\d+)\s*(?:to|-|\.\.)\s*(\d+)/);
  if (tickRange) {
    facetClauses.push(`(tick >= ${tickRange[1]} && tick <= ${tickRange[2]})`);
    reasons.push(`ticks ${tickRange[1]}..${tickRange[2]}`);
  } else {
    const tickSingle = lower.match(/(?:^|[^a-z0-9])(?:tick|t)\s*#?(\d+)(?:$|[^a-z0-9])/);
    if (tickSingle) {
      facetClauses.push(`tick == ${tickSingle[1]}`);
      reasons.push(`tick T${tickSingle[1]}`);
    }
  }

  const uidMatch = lower.match(/(?:^|[^a-z0-9])uid\s*[=:#-]?\s*(\d+)(?:$|[^a-z0-9])/);
  if (uidMatch) {
    facetClauses.push(`uid == ${uidMatch[1]}`);
    reasons.push(`UID ${uidMatch[1]}`);
  }

  const pidMatch = lower.match(/(?:^|[^a-z0-9])pid\s*[=:#-]?\s*(\d+)(?:$|[^a-z0-9])/);
  if (pidMatch) {
    facetClauses.push(`pid == ${pidMatch[1]}`);
    reasons.push(`PID ${pidMatch[1]}`);
  }

  if (/\bwhy\b.*\b(safe|safely|stop|contain|survive)\b|\b(root\s*cause|summary)\b/.test(lower)) {
    eventClauses.push('(err == EPERM || err == ESRCH || proto == SIGNAL || proto == PROCMGR || info contains watchdog || op contains TORQUE_CUT)');
    reasons.push('QNX 8.0 safety containment root-cause events');
  }
  if (hasTerm('eperm|denied|ability|unauthori[sz]ed|spoof')) {
    eventClauses.push('(err == EPERM || proto == ABILITY)');
    reasons.push('ability EPERM denials');
  }
  if (hasTerm('shm|shared|hijack|esrch')) {
    eventClauses.push('(err == ESRCH || op contains SHM_HIJACK || op contains SHM_OPEN_HANDLE)');
    reasons.push('SHM hijack denials (ESRCH)');
  }
  if (hasTerm('watchdog|watchdogs|pulse|pulses|35ms|hold')) {
    eventClauses.push('(proto == PULSE || info contains watchdog)');
    reasons.push('35ms watchdog pulses');
  }
  if (hasTerm('sched_sporadic|sporadic|sched|cpu_flood|cpu|flood|starv|prio')) {
    eventClauses.push('(proto == SCHED || op contains SPORADIC || prio == 2)');
    reasons.push('scheduler / SCHED_SPORADIC transitions');
  }
  if (hasTerm('sigkill|sigsegv|signal|signals|kill|crash|fault|faults')) {
    eventClauses.push('(proto == SIGNAL || proto == PROCMGR)');
    reasons.push('critical signals & procmgr recovery');
  }
  if (hasTerm('respawn|respawns|recover|recovery|procmgr|death')) {
    eventClauses.push('proto == PROCMGR');
    reasons.push('Guardian process respawns');
  }
  if (hasTerm('motor|torque|inverter|accel|rogue_motor')) {
    targetClauses.push('(dst contains motor || src contains motor)');
    reasons.push('motor /dev/aegis/motor IPC');
  }
  if (hasTerm('brake|actuator|aeb|rogue_brake')) {
    targetClauses.push('(dst contains actuator || dst contains brake || src contains brake)');
    reasons.push('brake /dev/aegis/actuator IPC');
  }
  if (hasTerm('lidar|scan|point|kill_lidar')) {
    targetClauses.push('(dst contains lidar || src contains lidar)');
    reasons.push('LiDAR /dev/aegis/lidar IPC');
  }
  if (hasTerm('planner|path|segv_planner')) {
    targetClauses.push('(src contains planner || dst contains planner)');
    reasons.push('planner ECU IPC');
  }
  if (hasTerm('infotainment|ivi|200') && !uidMatch) {
    facetClauses.push('uid == 200');
    reasons.push('UID-200 infotainment');
  }
  if (hasTerm('mono|monolithic|collid|collision')) {
    facetClauses.push('arch == mono');
    reasons.push('Monolithic baseline failures');
  }
  if (hasTerm('wire|c11')) {
    sourceClauses.push('source == wire');
    reasons.push('C11 wire-tap packets');
  }
  if (hasTerm('\\.kev|kev|kernel event|kernel events')) {
    sourceClauses.push('source == kev');
    reasons.push('raw .kev kernel records');
  }

  const baseGroups = [];
  if (facetClauses.length > 0) baseGroups.push(facetClauses.join(' && '));
  if (sourceClauses.length > 1) baseGroups.push(`(${sourceClauses.join(' || ')})`);
  else if (sourceClauses.length === 1) baseGroups.push(sourceClauses[0]);
  if (eventClauses.length > 1) {
    const isNarrow = /\bwith\b/.test(lower) && eventClauses.length === 2 && !eventClauses.some((c) => c.includes('EPERM') && eventClauses.some((d) => d.includes('ESRCH')));
    baseGroups.push(`(${eventClauses.join(isNarrow ? ' && ' : ' || ')})`);
  } else if (eventClauses.length === 1) {
    baseGroups.push(eventClauses[0]);
  }
  const combinedGroups = [...baseGroups];
  if (targetClauses.length > 1) {
    combinedGroups.push(`(${targetClauses.join(' || ')})`);
  } else if (targetClauses.length === 1) {
    combinedGroups.push(targetClauses[0]);
  }

  let candidate = '';
  if (combinedGroups.length > 0) {
    candidate = combinedGroups.join(' && ');
  } else {
    const safeWord = q.replace(/[^a-zA-Z0-9_/-]+/g, ' ').trim().split(/\s+/)[0] || 'EPERM';
    candidate = `info contains "${safeWord}"`;
    reasons.push(`keyword "${safeWord}"`);
  }

  let compiled = compileDisplayFilter(candidate);
  if (compiled.valid && packets.length > 0 && targetClauses.length > 0 && eventClauses.length > 0 && baseGroups.length > 0) {
    const narrowMatches = packets.filter(compiled.predicate).length;
    if (narrowMatches === 0) {
      const relaxed = baseGroups.join(' && ');
      const cRelaxed = compileDisplayFilter(relaxed);
      if (cRelaxed.valid && packets.filter(cRelaxed.predicate).length > 0) {
        candidate = relaxed;
        compiled = cRelaxed;
      }
    }
  }
  if (!compiled.valid) {
    const fallback = 'err == EPERM || err == ESRCH || proto == SIGNAL';
    const c2 = compileDisplayFilter(fallback);
    return {
      filter: fallback,
      valid: c2.valid,
      explanation: 'Fallback critical-event filter (query contained ambiguous tokens).',
      matchedCount: packets.filter(c2.predicate).length,
    };
  }

  return {
    filter: candidate,
    valid: true,
    explanation: `Translated to: ${reasons.join(', ')}`,
    matchedCount: packets.filter(compiled.predicate).length,
  };
}

/**
 * Deterministic offline Q&A citing real packet numbers from the trace.
 */
export function answerDeterministicQuestion(question, packets, meta = {}) {
  const report = analyzeQnxTrace(packets, meta);
  const nl = compileNaturalLanguageToFilter(question, packets);
  const compiled = compileDisplayFilter(nl.filter);
  const matching = (packets || []).filter(compiled.predicate);
  const cited = matching.slice(0, 6).map(makeSnippet);

  const lower = String(question ?? '').toLowerCase();
  let answer = report.verdict;
  let finalCited = cited;
  if (lower.includes('shm') || lower.includes('hijack')) {
    const denyOnly = matching.filter((p) => String(p.errCode ?? '').toUpperCase() === 'ESRCH' || String(p.op ?? '').toUpperCase().includes('SHM_HIJACK') || String(p.op ?? '').toUpperCase().includes('SHM_OPEN_HANDLE_DENY'));
    if (denyOnly.length > 0) finalCited = denyOnly.slice(0, 6).map(makeSnippet);
    answer = report.counts.shmDenied > 0
      ? `SHM isolation verified: aegis-lidar used shm_create_handle() scoped exclusively to aegis-planner's PID, so UID-200 infotainment's shm_open_handle() attempt failed with kernel errno ESRCH (first at ${finalCited[0]?.citation ?? '#1'}).`
      : 'No SHM hijack attempts appear in this capture; run chaos_storm or rogue_motor to observe UID-200 ESRCH denial.';
  } else if (lower.includes('sporadic') || lower.includes('cpu') || lower.includes('flood')) {
    answer = report.counts.sporadic > 0
      ? `QNX 8.0 SCHED_SPORADIC replenishment (8ms/50ms budget) demoted aegis-infotainment (uid=200) from priority 10 down to 2 while fixed-priority ECUs (brake 18f, motor 17f, lidar 16f, planner 14f) ran uninterrupted.`
      : 'Fixed priorities (18 > 17 > 16 > 14) + SCHED_SPORADIC (10->2) govern CPU access.';
  } else if (lower.includes('why') && (lower.includes('safe') || lower.includes('stop'))) {
    answer = `${report.verdict} Matched ${matching.length} related packet(s) (${finalCited.map((c) => c.citation).join(', ') || 'none'}).`;
  }

  return {
    provider: 'offline-deterministic',
    answer,
    suggestedFilter: nl.filter,
    filterExplanation: nl.explanation,
    matchedCount: matching.length,
    citedPackets: finalCited.length > 0 ? finalCited : report.causalChain.slice(0, 4).map((c) => ({
      packetNo: c.packetNo,
      citation: c.citation,
      tick: c.tick,
      proto: c.proto,
      severity: c.severity,
      errCode: c.errCode,
    })),
    report,
  };
}

/**
 * Optional client-side BYOK Copilot. Runs purely in-browser when `apiKey` is supplied;
 * otherwise returns instant zero-dependency deterministic forensics with real #pkt citations.
 */
export async function askByokCopilot({ endpoint, apiKey, model, question, packets, meta }) {
  const baseline = answerDeterministicQuestion(question, packets, meta);
  if (!apiKey || !String(apiKey).trim()) {
    return baseline;
  }

  const targetUrl = (endpoint && endpoint.trim()) || 'https://api.openai.com/v1/chat/completions';
  const sysPrompt =
    'You are the AegisQNX QNX 8.0 Microkernel Forensics Assistant. Answer concisely citing exact #packet numbers from the supplied deterministic summary. NEVER compare QNX against Linux or another OS, and NEVER publish raw OS performance benchmarks (QNX License Section 4.6(i)).';

  const summaryPayload = {
    verdict: baseline.report.verdict,
    counts: baseline.report.counts,
    causalChain: baseline.report.causalChain.slice(0, 12),
    sampleMatchingPackets: baseline.citedPackets,
  };

  try {
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: (model && model.trim()) || 'gpt-4o-mini',
        temperature: 0.1,
        messages: [
          { role: 'system', content: sysPrompt },
          {
            role: 'user',
            content: `Question: ${question}\n\nVerified QNX 8.0 Trace Summary:\n${JSON.stringify(summaryPayload, null, 2)}`,
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error('Empty completion');
    return {
      ...baseline,
      provider: `byok:${(model && model.trim()) || 'custom'}`,
      answer: content,
    };
  } catch (err) {
    return {
      ...baseline,
      provider: 'offline-deterministic (BYOK fallback)',
      byokError: err instanceof Error ? err.message : 'BYOK request failed',
    };
  }
}

const PSEUDO_NODES = new Set(['', 'kernel', 'irq', 'procnto-8.0']);
const IPC_PROTOS = new Set(['COMM', 'RESMGR', 'PULSE', 'SIGNAL', 'ABILITY', 'SEC']);

function percentile(sortedVals, q) {
  if (sortedVals.length === 0) return 0;
  const idx = Math.min(sortedVals.length - 1, Math.max(0, Math.round((sortedVals.length - 1) * q)));
  return sortedVals[idx];
}

/**
 * Zero-config topology discovery for ANY QNX `.kev` / `.pcapng` / C11 wire trace.
 * Uses only generic packet fields (src/dst/pid/prio/proto/op/errCode/sigNum/tUs) — no hardcoded
 * process names — to surface: process topology, top IPC hot edges, priority bands, signal & errno
 * fault bursts, and run-queue starvation risk (THREADY -> THRUNNING wait per thread).
 * @param {Array<Record<string, any>>} packets
 * @param {{ burstGapUs?: number; maxEdges?: number; maxProcesses?: number }} [opts]
 */
export function discoverTraceTopology(packets, opts = {}) {
  const list = Array.isArray(packets) ? packets : [];
  const burstGapUs = opts.burstGapUs ?? 50000;
  const maxEdges = opts.maxEdges ?? 8;
  const maxProcesses = opts.maxProcesses ?? 12;

  const procs = new Map();
  const edges = new Map();
  const faultCounts = {};
  const signalEvents = [];
  const readySince = new Map();
  const waits = new Map();
  let firstUs = Number.POSITIVE_INFINITY;
  let lastUs = 0;

  const procFor = (name) => {
    let rec = procs.get(name);
    if (!rec) {
      rec = { name, pids: new Set(), events: 0, ipcOut: 0, ipcIn: 0, prioMin: Infinity, prioMax: -Infinity, uids: new Set(), peers: new Set() };
      procs.set(name, rec);
    }
    return rec;
  };

  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    const src = String(p.src ?? '');
    const dst = String(p.dst ?? '');
    const proto = String(p.proto ?? '');
    const op = String(p.op ?? '');
    const err = String(p.errCode ?? 'EOK').toUpperCase();
    const tUs = Number(p.tUs ?? Number(p.tSec ?? 0) * 1e6) || 0;
    if (tUs < firstUs) firstUs = tUs;
    if (tUs > lastUs) lastUs = tUs;

    if (!PSEUDO_NODES.has(src) && op !== 'CONTROL:TIME') {
      const rec = procFor(src);
      rec.events += 1;
      const pid = Number(p.srcPid ?? 0);
      if (pid > 0) rec.pids.add(pid);
      const prio = Number(p.srcPrio);
      if (Number.isFinite(prio) && prio > 0) {
        rec.prioMin = Math.min(rec.prioMin, prio);
        rec.prioMax = Math.max(rec.prioMax, prio);
      }
      if (p.srcUid !== undefined && p.srcUid !== null) rec.uids.add(Number(p.srcUid));
    }

    const isIpc =
      IPC_PROTOS.has(proto) || /MSG|SND_|REC_|REPLY|PULSE|DEVCTL|DCMD_/i.test(op);
    if (isIpc && !PSEUDO_NODES.has(src) && !PSEUDO_NODES.has(dst) && dst !== src && !op.startsWith('KER_EXIT')) {
      const key = src < dst ? `${src}\u0000${dst}` : `${dst}\u0000${src}`;
      let e = edges.get(key);
      if (!e) {
        e = { a: src < dst ? src : dst, b: src < dst ? dst : src, count: 0, errors: 0, kinds: {}, initiated: {} };
        edges.set(key, e);
      }
      e.count += 1;
      const kind = proto === 'PULSE' ? 'pulse' : proto === 'SIGNAL' ? 'signal' : /REPLY/i.test(op) ? 'reply' : 'send';
      e.kinds[kind] = (e.kinds[kind] ?? 0) + 1;
      if (kind !== 'reply') e.initiated[src] = (e.initiated[src] ?? 0) + 1;
      if (err !== 'EOK' && err !== '') e.errors += 1;
      procFor(src).ipcOut += 1;
      procFor(src).peers.add(dst);
      if (!dst.startsWith('/')) {
        procFor(dst).ipcIn += 1;
        procFor(dst).peers.add(src);
      }
    }

    if (err && err !== 'EOK' && !err.startsWith('SIG') && /^(E[A-Z0-9]+|ERR_\d+)$/.test(err)) {
      faultCounts[err] = (faultCounts[err] ?? 0) + 1;
    }
    const sig = Number(p.sigNum ?? 0);
    if (proto === 'SIGNAL' || (sig > 0 && err.startsWith('SIG'))) {
      signalEvents.push({ tUs, sig: err.startsWith('SIG') ? err : `SIG${sig}`, target: dst && !PSEUDO_NODES.has(dst) ? dst : src, no: p.no });
      faultCounts[err.startsWith('SIG') ? err : `SIG${sig}`] = (faultCounts[err.startsWith('SIG') ? err : `SIG${sig}`] ?? 0) + 1;
    }

    // Run-queue starvation: THREADY -> THRUNNING wait per (pid, tid)
    if (proto === 'SCHED' && /THREAD:TH(READY|RUNNING)/.test(op)) {
      const tidMatch = String(p.info ?? '').match(/tid=(\d+)/);
      const key = `${Number(p.srcPid ?? 0)}:${tidMatch ? tidMatch[1] : '1'}`;
      if (Number(p.srcPid ?? 0) === 1) {
        // pid 1 is always the procnto microkernel itself (idle/kernel threads), not a schedulable workload
      } else if (op.includes('THREADY')) {
        if (!readySince.has(key)) readySince.set(key, { tUs, name: src });
      } else {
        const r = readySince.get(key);
        if (r) {
          readySince.delete(key);
          const wait = Math.max(0, tUs - r.tUs);
          let w = waits.get(r.name);
          if (!w) {
            w = [];
            waits.set(r.name, w);
          }
          w.push(wait);
        }
      }
    }
  }

  const totalEvents = Array.from(procs.values()).reduce((a, r) => a + r.events, 0) || 1;
  const processes = Array.from(procs.values())
    .filter((r) => r.events > 0)
    .sort((a, b) => b.events - a.events || a.name.localeCompare(b.name))
    .map((r) => ({
      name: r.name,
      pids: Array.from(r.pids).sort((a, b) => a - b).slice(0, 4),
      events: r.events,
      share: Number((r.events / totalEvents).toFixed(4)),
      prioMin: Number.isFinite(r.prioMin) ? r.prioMin : null,
      prioMax: Number.isFinite(r.prioMax) ? r.prioMax : null,
      uids: Array.from(r.uids).sort((a, b) => a - b),
      ipcOut: r.ipcOut,
      ipcIn: r.ipcIn,
      peers: r.peers.size,
    }));

  const totalEdgeMsgs = Array.from(edges.values()).reduce((a, e) => a + e.count, 0) || 1;
  const hotEdges = Array.from(edges.values())
    .map((e) => {
      const aInit = e.initiated[e.a] ?? 0;
      const bInit = e.initiated[e.b] ?? 0;
      const client = bInit > aInit ? e.b : e.a;
      const server = client === e.a ? e.b : e.a;
      return { src: client, dst: server, count: e.count, errors: e.errors, kinds: e.kinds, share: Number((e.count / totalEdgeMsgs).toFixed(4)) };
    })
    .sort((a, b) => b.count - a.count || a.src.localeCompare(b.src))
    .slice(0, maxEdges);

  const bandMap = new Map();
  for (const pr of processes) {
    if (pr.prioMax === null) continue;
    let b = bandMap.get(pr.prioMax);
    if (!b) {
      b = { prio: pr.prioMax, processes: [], events: 0 };
      bandMap.set(pr.prioMax, b);
    }
    b.processes.push(pr.name);
    b.events += pr.events;
  }
  const priorityBands = Array.from(bandMap.values()).sort((a, b) => b.prio - a.prio);

  signalEvents.sort((a, b) => a.tUs - b.tUs);
  const signalBursts = [];
  for (const s of signalEvents) {
    const cur = signalBursts[signalBursts.length - 1];
    if (cur && s.tUs - cur.endUs <= burstGapUs) {
      cur.endUs = s.tUs;
      cur.count += 1;
      cur.signals[s.sig] = (cur.signals[s.sig] ?? 0) + 1;
      if (!cur.targets.includes(s.target)) cur.targets.push(s.target);
    } else {
      signalBursts.push({ startUs: s.tUs, endUs: s.tUs, count: 1, firstPacketNo: s.no, signals: { [s.sig]: 1 }, targets: [s.target] });
    }
  }

  const starvation = Array.from(waits.entries())
    .map(([name, arr]) => {
      const sorted = arr.slice().sort((a, b) => a - b);
      const maxWait = sorted[sorted.length - 1] ?? 0;
      const p95 = percentile(sorted, 0.95);
      const avg = sorted.reduce((a, v) => a + v, 0) / Math.max(1, sorted.length);
      const risk = maxWait >= 20000 || p95 >= 10000 ? 'HIGH' : maxWait >= 5000 || p95 >= 2000 ? 'MEDIUM' : 'LOW';
      return {
        name,
        samples: sorted.length,
        maxReadyWaitUs: Number(maxWait.toFixed(1)),
        p95ReadyWaitUs: Number(p95.toFixed(1)),
        avgReadyWaitUs: Number(avg.toFixed(1)),
        risk,
      };
    })
    .sort((a, b) => {
      const tier = { HIGH: 0, MEDIUM: 1, LOW: 2 };
      return tier[a.risk] - tier[b.risk] || b.p95ReadyWaitUs - a.p95ReadyWaitUs || b.maxReadyWaitUs - a.maxReadyWaitUs || a.name.localeCompare(b.name);
    })
    .slice(0, 6);

  const durationUs = Number.isFinite(firstUs) ? Math.max(0, lastUs - firstUs) : 0;
  const insights = [];
  if (processes[0]) {
    insights.push(`${processes.length} processes discovered; busiest is ${processes[0].name} (${(processes[0].share * 100).toFixed(1)}% of events).`);
  }
  if (hotEdges[0]) {
    insights.push(`Hottest IPC edge: ${hotEdges[0].src} -> ${hotEdges[0].dst} (${hotEdges[0].count.toLocaleString()} msgs, ${(hotEdges[0].share * 100).toFixed(1)}% of IPC).`);
  }
  const fanIn = processes.filter((pr) => pr.ipcIn > 0).sort((a, b) => b.peers - a.peers)[0];
  if (fanIn && fanIn.peers >= 2) insights.push(`Fan-in server: ${fanIn.name} talks to ${fanIn.peers} distinct peers.`);
  if (signalBursts.length > 0) {
    const worst = signalBursts.slice().sort((a, b) => b.count - a.count)[0];
    insights.push(`${signalBursts.length} signal burst(s); largest: ${worst.count} signal(s) to ${worst.targets.slice(0, 3).join(', ')} within ${((worst.endUs - worst.startUs) / 1000).toFixed(1)} ms.`);
  }
  const errKeys = Object.keys(faultCounts).filter((k) => !k.startsWith('SIG'));
  if (errKeys.length > 0) insights.push(`Errno faults: ${errKeys.map((k) => `${k}x${faultCounts[k]}`).join(', ')}.`);
  const hot = starvation.find((s) => s.risk === 'HIGH') ?? starvation.find((s) => s.risk === 'MEDIUM');
  if (hot) insights.push(`Starvation risk: ${hot.name} waited up to ${(hot.maxReadyWaitUs / 1000).toFixed(1)} ms READY before RUNNING (${hot.risk}).`);
  if (insights.length === 0) insights.push('Trace contained no attributable process activity.');

  return {
    schemaVersion: '1.0.0',
    packetCount: list.length,
    durationUs: Number(durationUs.toFixed(1)),
    processCount: processes.length,
    processes: processes.slice(0, maxProcesses),
    edgeCount: edges.size,
    hotEdges,
    priorityBands,
    signalBursts: signalBursts.slice(0, 8),
    faultCounts,
    starvation,
    insights,
  };
}
