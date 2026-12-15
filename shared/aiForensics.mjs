/**
 * Deterministic Offline + Optional BYOK AI Kernel Forensics Engine for QNX 8.0 Traces.
 * Used identically by `bin/qnxshark.mjs diagnose` (Node CLI) and `AiForensicsView.tsx` (Browser).
 * Strictly compliant with QNX Non-Commercial License Section 4.6(i):
 * evaluates ISO 26262 architectural isolation only (zero cross-OS comparisons or raw OS benchmarks).
 */
import { compileDisplayFilter } from './qnxFilterCore.mjs';

function sporadicTransition(op, info) {
  if (op === 'AEGIS_SCHED_SPORADIC_ARMED') return { kind: 'armed' };
  const match = op.match(/SCHED_SPORADIC\s*\(\s*(\d+)\s*->\s*(\d+)s?\s*\)/i) ??
    info.match(/(?:budget exhausted|budget replenished)\s*->.*?prio\s*(\d+)\s*->\s*(\d+)/i);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2]);
  if (from === to) return null;
  return { kind: from > to ? 'demote' : 'replenish', from, to };
}

/**
 * Resolve the workload observed in a SCHED_SPORADIC event.
 * Supervisors (e.g. a guardian sampling DCMD_PROC_TIDSTATUS, or a TraceEvent emitted on behalf of
 * another PID) report the event on behalf of the workload.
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
  return { packet: pick.p, name, reporter: String(pick.p.src ?? '') };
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

function sanitizeSecpolType(name) {
  const clean = String(name ?? 'workload')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${clean || 'workload'}_t`;
}

function processSelector(field, name) {
  if (!name.includes('"')) return `${field} == "${name}"`;
  if (!name.includes("'")) return `${field} == '${name}'`;
  return null;
}

function genericQuickPrompts(discovery, chain, offenderName, patch, offenderPacket) {
  const prompts = [];
  const add = (label, evidence, filter, detail = evidence?.detail) => {
    if (!evidence) return;
    prompts.push({ label, filter: filter || `no == ${evidence.packetNo}`, packetNo: evidence.packetNo, detail });
  };
  const byAxis = (axis) => chain.find((step) => step.axis === axis);
  const edge = discovery.hotEdges[0];
  if (edge) {
    const endpoints = ['src', 'dst'].map((field) =>
      [edge.src, edge.dst].map((name) => processSelector(field, name)));
    const [[aSrc, bSrc], [aDst, bDst]] = endpoints;
    const filter = endpoints.flat().every(Boolean) && `(${aSrc} && ${bDst}) || (${bSrc} && ${aDst})`;
    add(`Inspect IPC ${edge.src} → ${edge.dst}`, byAxis('IPC Topology'), filter);
  } else {
    const process = discovery.processes[0];
    const evidence = byAxis('Nominal') ?? chain[0];
    add(process ? `Review activity for ${process.name}` : 'Review captured events', evidence,
      process && processSelector('src', process.name));
  }
  const signals = byAxis('Fault & Signals');
  const burst = discovery.signalBursts.slice().sort((a, b) => b.count - a.count)[0];
  if (signals && burst) {
    const targets = burst.targets.map((name) => processSelector('dst', name));
    const filter = targets.every(Boolean) && `no == ${signals.packetNo} || (proto == SIGNAL && (${targets.join(' || ')}))`;
    add(`Explain signal burst on ${burst.targets[0]}`, signals, filter);
  }
  const error = byAxis('Privilege') ?? byAxis('IPC Errors');
  if (error) add(`Review ${error.errCode} errors`, error, `err == ${error.errCode}`);
  const starvation = discovery.starvation[0];
  if (starvation) {
    const step = byAxis('Temporal');
    const proc = processSelector('src', starvation.name);
    const ready = starvation.readyPacketNo;
    const running = starvation.runningPacketNo;
    add(`Assess ${starvation.name} run-queue starvation`, step ?? { packetNo: ready },
      Number.isInteger(ready) && Number.isInteger(running) ? `no == ${ready} || no == ${running}` : proc && `proto == SCHED && ${proc}`,
      step?.detail ?? `${starvation.name} had ${starvation.samples} sampled READY wait(s), with a maximum of ${(starvation.maxReadyWaitUs / 1000).toFixed(1)} ms (${starvation.risk} risk).`);
  }
  const policySource = processSelector('src', offenderName);
  const policyDst = processSelector('dst', offenderName);
  add(`Generate allow-list for ${offenderName}`, offenderPacket ? { packetNo: offenderPacket.no } : chain[0],
    policySource && policyDst && `${policySource} || ${policyDst}`,
    `Draft allow-list for ${offenderName}. Review it against the cited activity before applying it.\n\n${patch.snippet}`);
  return prompts;
}

function buildGenericTraceReport(list, discovery, meta = {}) {
  const causalChain = [];
  const epermPkts = [];
  const errPkts = [];
  const signalPkts = [];
  const respawnPkts = [];

  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    const err = String(p.errCode ?? '').toUpperCase();
    const opUpper = String(p.op ?? '').toUpperCase();
    const sigNum = Number(p.sigNum ?? 0);
    if (err === 'EPERM' || err === 'EACCES') epermPkts.push(p);
    if (err && err !== 'EOK' && !err.startsWith('SIG') && /^(E[A-Z0-9]+|ERR_\d+)$/.test(err)) errPkts.push(p);
    if (p.proto === 'SIGNAL' || (sigNum > 0 && err.startsWith('SIG'))) signalPkts.push(p);
    if (p.proto === 'PROCMGR' && (opUpper.includes('PROCDESTROY') || opUpper.includes('PROCESS_DEATH') || opUpper.includes('RESPAWN'))) {
      respawnPkts.push(p);
    }
  }

  // 1. Signal bursts
  if (discovery.signalBursts.length > 0) {
    const burst = discovery.signalBursts.slice().sort((a, b) => b.count - a.count)[0];
    const p0 = list.find((p) => p.no === burst.firstPacketNo) ?? signalPkts[0];
    if (p0) {
      const sigSummary = Object.entries(burst.signals)
        .map(([k, v]) => `${k}×${v}`)
        .join(', ');
      causalChain.push({
        ...makeSnippet(p0),
        axis: 'Fault & Signals',
        title: `Signal Burst to ${burst.targets.slice(0, 3).join(', ')} (${sigSummary})`,
        detail: `${burst.count} signal delivery event(s) within ${((burst.endUs - burst.startUs) / 1000).toFixed(1)} ms (first at #${p0.no}); target process fault isolated within its MMU address space.`,
      });
    }
  }

  // 2. Privilege / errno denials
  if (epermPkts.length > 0) {
    const p0 = epermPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Privilege',
      title: `Kernel / Server Permission Denial (${p0.errCode} · ${p0.op || p0.proto})`,
      detail: `${epermPkts.length} ${p0.errCode} rejection(s) involving ${p0.src} (pid=${p0.srcPid}) -> ${p0.dst} (first at #${p0.no}).`,
    });
  } else if (errPkts.length > 0) {
    const p0 = errPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'IPC Errors',
      title: `IPC Error Burst (${p0.errCode} · ${errPkts.length} event(s))`,
      detail: `Observed ${errPkts.length} non-EOK IPC return(s) starting at #${p0.no} (${p0.src} -> ${p0.dst}: ${p0.errCode}).`,
    });
  }

  // 3. Run-queue starvation risk
  const starvedList = discovery.starvation.filter((s) => s.risk === 'HIGH' || s.risk === 'MEDIUM');
  if (starvedList.length > 0) {
    const worst = starvedList[0];
    const p0 =
      list.find((p) => p.no === worst.readyPacketNo) ??
      list.find((p) => p.src === worst.name) ??
      list[0];
    if (p0) {
      causalChain.push({
        ...makeSnippet(p0),
        axis: 'Temporal',
        title: `Run-Queue Starvation Risk on ${worst.name} (${worst.risk} · max ${(worst.maxReadyWaitUs / 1000).toFixed(1)} ms READY)`,
        detail: `${worst.name} waited up to ${(worst.maxReadyWaitUs / 1000).toFixed(1)} ms (p95 ${(worst.p95ReadyWaitUs / 1000).toFixed(1)} ms across ${worst.samples} samples) in THREADY before THRUNNING (#${worst.readyPacketNo} → #${worst.runningPacketNo}).`,
      });
    }
  }

  // 4. Primary hot IPC edge
  if (discovery.hotEdges.length > 0) {
    const topEdge = discovery.hotEdges[0];
    const p0 =
      list.find(
        (p) =>
          (p.src === topEdge.src && p.dst === topEdge.dst) ||
          (p.src === topEdge.dst && p.dst === topEdge.src),
      ) ?? list[0];
    if (p0) {
      causalChain.push({
        ...makeSnippet(p0),
        axis: 'IPC Topology',
        title: `Primary IPC Channel: ${topEdge.src} -> ${topEdge.dst} (${topEdge.count.toLocaleString()} msgs)`,
        detail: `${topEdge.src} -> ${topEdge.dst} carried ${(topEdge.share * 100).toFixed(1)}% of discovered IPC across ${discovery.edgeCount} active channel(s) (${topEdge.errors} error(s), first at #${p0.no}).`,
      });
    }
  }

  if (causalChain.length === 0 && list.length > 0) {
    const p0 = list[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Nominal',
      title: `Steady-State QNX 8.0 Trace (${discovery.processCount} Processes)`,
      detail: `Captured ${list.length.toLocaleString()} events across ${discovery.processCount} processes with zero permission denials, signal bursts, or run-queue starvation.`,
    });
  } else if (causalChain.length > 1) {
    causalChain.sort((a, b) => (a.tick - b.tick) || (a.packetNo - b.packetNo));
  }

  const bandSummary = [
    ...discovery.priorityBands.map((b) => `p${b.prio} ×${b.processes.length}`),
    ...(discovery.fastModePriorityCount ? [`unrecorded (fast-mode) ×${discovery.fastModePriorityCount}`] : []),
    ...(discovery.unrecordedPriorityCount > discovery.fastModePriorityCount
      ? [`unrecorded ×${discovery.unrecordedPriorityCount - discovery.fastModePriorityCount}`]
      : []),
  ].join(', ');
  const worstStarv = starvedList[0] ?? null;

  const ffiAxes = [
    {
      axis: 'Spatial (MMU & IPC Channels)',
      status: `${discovery.processCount} PROCS · ${discovery.edgeCount} CHANNELS`,
      tone: 'nominal',
      evidence: discovery.hotEdges[0]
        ? `Top IPC edge ${discovery.hotEdges[0].src} -> ${discovery.hotEdges[0].dst} (${discovery.hotEdges[0].count.toLocaleString()} msgs)`
        : `${discovery.processCount} separate process address spaces discovered`,
    },
    {
      axis: 'Temporal (Priority & Run-Queue)',
      status: worstStarv ? `${worstStarv.risk} STARVATION` : `${discovery.priorityBands.length} PRIORITY BANDS`,
      tone: worstStarv ? 'warn' : 'allow',
      evidence: worstStarv
        ? `${worstStarv.name} waited up to ${(worstStarv.maxReadyWaitUs / 1000).toFixed(1)} ms READY; priority bands: ${bandSummary}`
        : `Active priority bands: ${bandSummary}; zero runnable starvation alerts`,
    },
    {
      axis: 'Privilege (Errors & Abilities)',
      status: epermPkts.length > 0 ? `${epermPkts.length}x EPERM` : 'NO EPERM DENIALS',
      tone: epermPkts.length > 0 ? 'allow' : 'nominal',
      evidence: epermPkts.length > 0
        ? `${epermPkts.length} unauthorized request(s) rejected with EPERM (first #${epermPkts[0].no})`
        : 'Zero EPERM/EACCES rejections observed in capture',
    },
    {
      axis: 'Fault (Signals & Lifecycle)',
      status: discovery.signalBursts.length > 0 ? `${signalPkts.length} SIGNAL(S)` : 'NOMINAL',
      tone: discovery.signalBursts.length > 0 ? 'warn' : 'nominal',
      evidence: discovery.signalBursts.length > 0
        ? `${discovery.signalBursts.length} signal burst(s) targeting ${discovery.signalBursts[0].targets.join(', ')}`
        : 'Zero critical POSIX signal bursts observed',
    },
  ];

  // Dynamic per-process QNX allow-list secpol & SCHED_SPORADIC remediation patches (zero hardcoded names)
  const offenderName =
    discovery.signalBursts[0]?.targets[0] ??
    epermPkts[0]?.src ??
    discovery.processes[0]?.name ??
    'workload';
  const offenderRec = discovery.processes.find((pr) => pr.name === offenderName);
  const offenderType = sanitizeSecpolType(offenderName);
  const offenderPrio = offenderRec?.prioMax ?? null;
  const lowPrio = Math.max(1, Math.min(offenderPrio - 1, Math.max(2, Math.floor(offenderPrio / 3))));
  const peerTypes = discovery.hotEdges
    .filter((e) => e.src === offenderName || e.dst === offenderName)
    .map((e) => sanitizeSecpolType(e.src === offenderName ? e.dst : e.src))
    .filter((t, idx, arr) => arr.indexOf(t) === idx && t !== offenderType);
  const channelLine =
    peerTypes.length > 0 ? `\n    channel_connect:${peerTypes.join(',')}` : '';
  const priorityLine = offenderPrio > 0 ? `\n    priority:1-${offenderPrio}` : '';

  const topEdge = discovery.hotEdges[0];
  const producerName = topEdge?.src ?? discovery.processes[0]?.name ?? 'producer';
  const consumerName = topEdge?.dst ?? discovery.processes[1]?.name ?? 'consumer';
  const consumerVar = String(consumerName).toLowerCase().replace(/[^a-z0-9]+/g, '_') || 'consumer';

  const remediationPatches = [
    {
      id: 'secpol-generic',
      title: `secpol — Confine ${offenderName} (${offenderType}) with QNX Allow-List Abilities`,
      language: 'secpol',
      snippet: `type ${offenderType};\nallow ${offenderType} self:ability {\n    nonroot\n    prot_exec\n    map_fixed${priorityLine}${channelLine}\n};`,
    },
    ...(offenderPrio > 1 ? [{
      id: 'c11-sporadic-generic',
      title: `C11 Scheduler — Bound ${offenderName} CPU Bursts with SCHED_SPORADIC (${offenderPrio} -> ${lowPrio})`,
      language: 'c',
      snippet: `/* Confine ${offenderName} CPU budget to prevent starving lower-priority threads${worstStarv ? ` (e.g. ${worstStarv.name})` : ''} */\nstruct sched_param sp = { .sched_priority = ${offenderPrio}, .sched_ss_low_priority = ${lowPrio},\n  .sched_ss_max_repl = 4, .sched_ss_repl_period = {0, 50000000L}, .sched_ss_init_budget = {0, 8000000L} };\nsched_setscheduler(0, SCHED_SPORADIC, &sp);`,
    }] : []),
    {
      id: 'c11-shm-generic',
      title: `C11 SHM — Scope Zero-Copy Handle (${producerName} -> ${consumerName}) by Target PID`,
      language: 'c',
      snippet: `/* Scope shared-memory object from ${producerName} exclusively to ${consumerName} */\nshm_handle_t handle = 0;\nif (shm_create_handle(shm_fd, ${consumerVar}_pid, O_RDONLY, &handle, 0) != 0) {\n  return errno ? errno : EACCES; /* Non-target PID shm_open_handle() fails with ESRCH */\n}`,
    },
  ];

  const verdictParts = [];
  if (epermPkts.length > 0) verdictParts.push(`${epermPkts.length} EPERM denial(s)`);
  if (signalPkts.length > 0) {
    verdictParts.push(`${signalPkts.length} signal(s) in ${discovery.signalBursts.length} burst(s)`);
  }
  if (worstStarv) {
    verdictParts.push(`${worstStarv.risk} run-queue starvation on ${worstStarv.name} (max ${(worstStarv.maxReadyWaitUs / 1000).toFixed(1)} ms READY)`);
  }
  if (topEdge) {
    verdictParts.push(`top IPC ${topEdge.src} -> ${topEdge.dst} (${topEdge.count.toLocaleString()} msgs)`);
  }

  const rawLabel = String(meta.sourceLabel ?? 'generic-trace');
  const cleanLabel = /aegis/i.test(rawLabel) ? 'generic-trace' : rawLabel;
  const verdict =
    verdictParts.length > 0
      ? `QNX 8.0 trace diagnostics across ${list.length.toLocaleString()} packets (${discovery.processCount} processes, ${discovery.priorityBands.length} priority bands): ${verdictParts.join('; ')}.`
      : `Nominal QNX 8.0 trace across ${list.length.toLocaleString()} packets (${discovery.processCount} processes, ${cleanLabel}): zero permission denials, signal bursts, or starvation alerts.`;

  return {
    schemaVersion: '1.0.0',
    confidence: 'deterministic',
    isGenericTrace: true,
    discovery,
    quickPrompts: genericQuickPrompts(discovery, causalChain, offenderName, remediationPatches[0],
      epermPkts.find((p) => p.src === offenderName) ?? list.find((p) => p.src === offenderName || p.dst === offenderName)),
    sourceLabel: cleanLabel,
    verdict,
    counts: {
      total: list.length,
      eperm: epermPkts.length,
      shmDenied: Number(discovery.faultCounts.ESRCH ?? 0),
      signals: signalPkts.length,
      respawns: respawnPkts.length,
      sporadic: 0,
      watchdogs: 0,
      torqueCuts: 0,
      monoCrit: 0,
      iviSched: 0,
    },
    ffiAxes,
    causalChain,
    remediationPatches,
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
  const discovery = discoverTraceTopology(list, { maxProcesses: Infinity });
  if (discovery.isGenericTrace) {
    return buildGenericTraceReport(list, discovery, meta);
  }
  const epermPkts = [];
  const shmDenyPkts = [];
  const signalPkts = [];
  const respawnPkts = [];
  const sporadic = { demote: [], replenish: [], armed: [] };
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
    const transition = sporadicTransition(opUpper, infoStr);
    if (transition) sporadic[transition.kind].push(p);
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

  const observedSporadic = sporadic.demote.concat(sporadic.replenish);
  const sporadicPkts = observedSporadic.concat(sporadic.armed);
  const preferred = [sporadic.demote, sporadic.replenish, sporadic.armed].find((events) => events.length > 0);
  const sporadicTarget = preferred ? resolveSporadicTarget(preferred, list) : null;
  let sporadicStep = null;
  if (sporadicTarget) {
    const { packet, name, reporter } = sporadicTarget;
    const transition = sporadicTransition(String(packet.op ?? '').toUpperCase(), String(packet.info ?? ''));
    const priority = transition.kind === 'armed' ? 'configured priorities 10 / 2' : `prio ${transition.from} -> ${transition.to}`;
    const workloadConfig = name === 'aegis-infotainment' ? 'UID 200, 8ms/50ms budget, ' : '';
    const restoration = transition.kind === 'demote' && sporadic.replenish.length
      ? resolveSporadicTarget(sporadic.replenish, list)
      : null;
    const replenishment = restoration?.name === name ? restoration.packet : null;
    const restored = replenishment && sporadicTransition(String(replenishment.op ?? '').toUpperCase(), String(replenishment.info ?? ''));
    const companion = restored ? ` Budget replenishment restored prio ${restored.from} -> ${restored.to} at #${replenishment.no}, T${replenishment.tick}.` : '';
    const event = {
      demote: ['Budget Exhausted', `Budget exhaustion demoted ${name} to its low priority`],
      replenish: ['Budget Replenished', `Budget replenishment restored ${name} to its high priority`],
      armed: ['Budget Armed', `The trace records scheduler configuration for ${name}`],
    }[transition.kind];
    const supervision = reporter && reporter !== name ? ` ${reporter} reported the event for this workload.` : '';
    sporadicStep = {
      ...makeSnippet(packet),
      axis: 'Temporal',
      title: `SCHED_SPORADIC ${event[0]} · ${name} (${priority})`,
      detail: `${event[1]} (${workloadConfig}${priority}) at #${packet.no}, T${packet.tick}.${companion}${supervision}`,
    };
    causalChain.push(sporadicStep);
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
      status: sporadic.demote.length ? 'BUDGET EXHAUSTED' : sporadic.replenish.length ? 'BUDGET REPLENISHED' : sporadic.armed.length ? 'SPORADIC ARMED' : temporalActive ? 'PREEMPTED 18f..14f' : 'FIXED 18f..14f',
      tone: temporalActive ? 'allow' : 'nominal',
      evidence: sporadicStep?.detail ?? 'Configured fixed priorities 18>17>16>14 and SCHED_SPORADIC on UID-200 IVI',
    },
    {
      axis: 'Privilege (Abilities & secpol)',
      status: epermPkts.length > 0 ? `BLOCKED ${epermPkts.length}x EPERM` : 'SECPOL ENFORCED',
      tone: epermPkts.length > 0 ? 'allow' : 'nominal',
      evidence: epermPkts.length > 0
        ? `iofunc_client_info_able() denied UID-200 spoof(s) with EPERM`
        : '6 custom abilities + immutable compiled secpol policy',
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
      title: 'aegis.secpol — Confine Infotainment Type & Omit Actuator Write Abilities',
      language: 'secpol',
      snippet: `type aegis_ivi_t;\n# QNX secpol is default-deny allow-list: omit aegis/brake_write, aegis/motor_write, aegis/lidar_*\nallow aegis_ivi_t self:ability {\n    nonroot\n    prot_exec\n    map_fixed\n    priority:1-10\n    trace\n    channel_connect:devb_t,slogger_t,pipe_t,aegis_brake_t,aegis_motor_t\n};`,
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
    (hasActiveContainment || isCpuFloodScenario ? observedSporadic.length : 0) +
    (hasTemporalBurst ? 1 : 0) +
    (torqueCutPkts.length > 0 && hasActiveContainment ? 1 : 0);

  const verdictParts = [];
  if (epermPkts.length > 0) verdictParts.push(`blocked ${epermPkts.length} EPERM write spoof(s)`);
  if (shmDenyPkts.length > 0) verdictParts.push(`rejected ${shmDenyPkts.length} SHM hijack(s) (ESRCH)`);
  if (signalPkts.length > 0) verdictParts.push(`isolated ${signalPkts.length} critical signal(s)`);
  if (sporadic.demote.length) verdictParts.push(`${sporadic.demote.length} SCHED_SPORADIC demotion(s)`);
  if (sporadic.replenish.length) verdictParts.push(`${sporadic.replenish.length} SCHED_SPORADIC replenishment(s)`);
  if (sporadic.armed.length && !observedSporadic.length) verdictParts.push(`SCHED_SPORADIC armed for ${sporadicTarget.name}`);
  if (!observedSporadic.length && hasTemporalBurst) {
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
    isGenericTrace: false,
    discovery,
    sourceLabel: meta.sourceLabel ?? meta.scenario ?? 'trace',
    verdict,
    counts,
    ffiAxes,
    causalChain,
    remediationPatches,
  };
}

function genericQueryFilter(query, report) {
  const lower = query.toLowerCase();
  const terms = new Set(lower.match(/[a-z0-9_]+/g) ?? []);
  const has = (...words) => words.some((word) => terms.has(word));
  const names = new Set([
    ...report.discovery.processes.map((process) => process.name),
    ...report.discovery.hotEdges.flatMap(({ src, dst }) => [src, dst]),
  ]);
  const endpoints = [...names].filter((name) => {
    const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9_./:-])${escaped}(?![a-z0-9_-]|[./:][a-z0-9_])`).test(lower);
  }).map((name) => ({ name, src: processSelector('src', name), dst: processSelector('dst', name) }))
    .filter(({ src, dst }) => src && dst);

  const clauses = [];
  const reasons = [];
  if (endpoints.length === 2) {
    const [a, b] = endpoints;
    clauses.push(`((${a.src} && ${b.dst}) || (${b.src} && ${a.dst}))`);
    reasons.push(`IPC between ${a.name} and ${b.name}`);
  } else if (endpoints.length) {
    clauses.push(`(${endpoints.map(({ src, dst }) => `${src} || ${dst}`).join(' || ')})`);
    reasons.push(endpoints.map(({ name }) => name).join(', '));
  }

  const events = [];
  const errnos = ['EPERM', 'ESRCH', 'ENOENT', 'EACCES', 'EINVAL'];
  for (const code of errnos) {
    if (has(code.toLowerCase())) events.push(`err == ${code}`);
  }
  for (const [signal, number] of Object.entries({ SIGKILL: 9, SIGSEGV: 11, SIGTERM: 15 })) {
    if (has(signal.toLowerCase())) events.push(`(err == ${signal} || (proto == SIGNAL && sig == ${number}))`);
  }
  if (!events.length) {
    if (has('secpol', 'security', 'policy', 'ability', 'abilities', 'denied', 'denial', 'denials')) {
      events.push('proto == SEC', 'proto == ABILITY', 'err == EPERM', 'err == EACCES');
      reasons.push('security policy and access denials');
    } else if (has('error', 'errors', 'errno')) {
      events.push(...errnos.map((code) => `err == ${code}`));
      reasons.push('kernel errors');
    } else if (has('signal', 'signals', 'burst', 'bursts')) {
      events.push('proto == SIGNAL');
      reasons.push('signals');
    } else if (has('starvation', 'starved', 'starve') || /\brun[- ]queue\b/i.test(query)) {
      if (endpoints.length === 2) {
        reasons.push('run-queue waits are measured per thread');
      } else {
        events.push('op == THREAD:THREADY', 'op == THREAD:THRUNNING');
        reasons.push('run-queue READY and RUNNING events');
      }
    } else if (has('scheduler', 'scheduling', 'sched', 'priority', 'priorities', 'sporadic')) {
      events.push('proto == SCHED');
      reasons.push('scheduler events');
    }
  } else {
    reasons.push('requested errno and signal codes');
  }
  if (events.length) clauses.push(`(${events.join(' || ')})`);

  return clauses.length ? { filter: clauses.join(' && '), explanation: reasons.join(' · ') } : null;
}

/**
 * Deterministically translate a plain-English forensics query into a validated Wireshark display filter.
 * Guarantees the emitted filter passes `compileDisplayFilter(filter).valid === true`.
 * @param {string} query
 * @param {Array<Record<string, any>>} [packets]
 */
export function compileNaturalLanguageToFilter(query, packets = [], report) {
  const q = String(query ?? '').trim();
  if (!q) {
    return {
      filter: '',
      valid: true,
      explanation: 'Showing all packets in trace.',
      matchedCount: packets.length,
    };
  }

  if (!report && packets.length) {
    const discovery = discoverTraceTopology(packets, { maxProcesses: Infinity });
    if (discovery.isGenericTrace) report = buildGenericTraceReport(packets, discovery, {});
  }
  if (report?.isGenericTrace) {
    const prompt = report.quickPrompts.find((item) => item.label.toLowerCase() === q.toLowerCase());
    const displayFilter = compileDisplayFilter(q);
    const explicitFilter = displayFilter.valid && /[=!<>~&|()]|\b(?:contains|matches)\b/i.test(q);
    const translated = !prompt && !explicitFilter ? genericQueryFilter(q, report) : null;
    const keyword = q.replace(/[^a-z0-9_./ -]+/gi, '').trim();
    const textFilter = keyword ? `info contains "${keyword}"` : 'no < 0';
    const filter = prompt?.filter ?? translated?.filter ?? (displayFilter.valid ? q : textFilter);
    const compiled = compileDisplayFilter(filter);
    return {
      filter,
      explanation: translated?.explanation || 'Filter for the selected trace evidence.',
      valid: compiled.valid,
      matchedCount: packets.filter(compiled.predicate).length,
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
  const nl = compileNaturalLanguageToFilter(question, packets, report);
  const compiled = compileDisplayFilter(nl.filter);
  const matching = (packets || []).filter(compiled.predicate);
  const cited = matching.slice(0, 6).map(makeSnippet);

  const lower = String(question ?? '').toLowerCase();
  let answer = report.verdict;
  let finalCited = cited;
  if (report.isGenericTrace) {
    const prompt = report.quickPrompts.find((item) => item.label.toLowerCase() === lower.trim());
    const evidence = prompt && packets.find((p) => p.no === prompt.packetNo);
    if (evidence) finalCited = [makeSnippet(evidence), ...cited.filter((c) => c.packetNo !== evidence.no)].slice(0, 6);
    const packetRefs = finalCited.map((c) => c.citation).join(', ');
    const summary = prompt?.detail ?? (nl.filter
      ? `${matching.length.toLocaleString()} matching packet(s). ${nl.explanation}`
      : report.verdict);
    answer = `${summary}${packetRefs ? `\n\nEvidence ${packetRefs}.` : ''}`;
  } else if (lower.includes('shm') || lower.includes('hijack')) {
    const denyOnly = matching.filter((p) => String(p.errCode ?? '').toUpperCase() === 'ESRCH' || String(p.op ?? '').toUpperCase().includes('SHM_HIJACK') || String(p.op ?? '').toUpperCase().includes('SHM_OPEN_HANDLE_DENY'));
    if (denyOnly.length > 0) finalCited = denyOnly.slice(0, 6).map(makeSnippet);
    answer = report.counts.shmDenied > 0
      ? `SHM isolation verified: aegis-lidar used shm_create_handle() scoped exclusively to aegis-planner's PID, so UID-200 infotainment's shm_open_handle() attempt failed with kernel errno ESRCH (first at ${finalCited[0]?.citation ?? '#1'}).`
      : 'No SHM hijack attempts appear in this capture; run chaos_storm or rogue_motor to observe UID-200 ESRCH denial.';
  } else if (lower.includes('sporadic') || lower.includes('cpu') || lower.includes('flood')) {
    const step = report.causalChain.find((event) => event.axis === 'Temporal');
    answer = step ? `${step.title}. ${step.detail}` : 'The capture has no explicit SCHED_SPORADIC budget transitions.';
    if (step) finalCited = [step, ...cited.filter((packet) => packet.packetNo !== step.packetNo)].slice(0, 6);
  } else if (lower.includes('why') && (lower.includes('safe') || lower.includes('stop'))) {
    answer = `${report.verdict} Matched ${matching.length} related packet(s) (${finalCited.map((c) => c.citation).join(', ') || 'none'}).`;
  }

  return {
    provider: 'offline-deterministic',
    answer,
    suggestedFilter: nl.filter,
    filterExplanation: nl.explanation,
    matchedCount: matching.length,
    citedPackets: finalCited.length > 0 || report.isGenericTrace ? finalCited : report.causalChain.slice(0, 4).map((c) => ({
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
    'You are the QNX 8.0 Microkernel Forensics Assistant. Answer concisely citing exact #packet numbers from the supplied deterministic summary. NEVER compare QNX against any other operating system, and NEVER publish raw OS performance benchmarks (QNX License Section 4.6(i)).';

  const summaryPayload = {
    verdict: baseline.report.verdict,
    counts: baseline.report.counts,
    causalChain: baseline.report.causalChain.slice(0, 12),
    sampleMatchingPackets: baseline.citedPackets,
  };

  const controller = new AbortController();
  let timeout = null;
  try {
    const parsedUrl = new URL(targetUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('BYOK endpoint must use http: or https:');
    }
    timeout = setTimeout(() => controller.abort(new Error('BYOK request timed out after 15 seconds')), 15000);
    const res = await fetch(targetUrl, {
      method: 'POST',
      signal: controller.signal,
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
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}

const PSEUDO_NODES = new Set(['', 'kernel', 'irq', 'procnto-8.0']);
const isProcessNode = (name) => !PSEUDO_NODES.has(name) && !name.startsWith('/');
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
  const kernelProcesses = new Set();
  const edges = new Map();
  const bandMap = new Map();
  const faultCounts = {};
  const signalEvents = [];
  const schedEvents = [];
  const waits = new Map();
  let firstUs = Number.POSITIVE_INFINITY;
  let lastUs = 0;
  let hasNamedReferenceSystem = false;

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

    if (
      !hasNamedReferenceSystem &&
      (/^aegis-/i.test(src) ||
        /^aegis-/i.test(dst) ||
        /^\/dev\/aegis/i.test(dst) ||
        /^\/dev\/aegis/i.test(src) ||
        /^AEGIS_/i.test(op))
    ) {
      hasNamedReferenceSystem = true;
    }

    if (isProcessNode(src) && op !== 'CONTROL:TIME') {
      const rec = procFor(src);
      rec.events += 1;
      if (p.kevClass != null || p.sourceTag === 'kev') kernelProcesses.add(src);
      const pid = Number(p.srcPid ?? 0);
      if (pid > 0) rec.pids.add(pid);
      const prio = p.recordedPriority;
      if (Number.isInteger(prio) && prio >= 0) {
        rec.prioMin = Math.min(rec.prioMin, prio);
        rec.prioMax = Math.max(rec.prioMax, prio);
        if (!bandMap.has(prio)) bandMap.set(prio, { processes: new Set(), events: 0 });
        const band = bandMap.get(prio);
        band.processes.add(src);
        band.events += 1;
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
      if (isProcessNode(src)) {
        const rec = procFor(src);
        rec.ipcOut += 1;
        rec.peers.add(dst);
      }
      if (isProcessNode(dst)) {
        const rec = procFor(dst);
        rec.ipcIn += 1;
        rec.peers.add(src);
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

    // Collect scheduler & buffer-drop events to sort chronologically across CPUs
    if (op === 'CONTROL:DROPPED' || (proto === 'SCHED' && op.startsWith('THREAD:TH'))) {
      const schedUs = Number(p.kevTUs ?? p.tUs ?? Number(p.tSec ?? 0) * 1e6) || 0;
      schedEvents.push({ p, op, tUs: schedUs, idx: i });
    }
  }

  // Chronological multi-CPU run-queue starvation tracker:
  // Sort by microsecond timestamp across CPUs, invalidate open waits across CONTROL:DROPPED,
  // and clear pending readySince on EVERY non-THREADY transition (THRUNNING, THRECEIVE, THREPLY,
  // THSLEEP/THNANOSLEEP, THWAIT*, THDEAD, THMUTEX, etc.) so sleep cycles never count as READY wait.
  schedEvents.sort((a, b) => (a.tUs - b.tUs) || (a.idx - b.idx));
  const readySince = new Map();
  for (let i = 0; i < schedEvents.length; i += 1) {
    const { p, op, tUs } = schedEvents[i];
    if (op === 'CONTROL:DROPPED') {
      readySince.clear();
      continue;
    }
    const pid = Number(p.srcPid ?? 0);
    if (pid <= 1 || !isProcessNode(String(p.src ?? ''))) continue;
    let tid = p.threadId !== undefined && p.threadId !== null ? String(p.threadId) : '';
    if (!tid) {
      const tidMatch = String(p.info ?? '').match(/tid=(\d+)/);
      tid = tidMatch ? tidMatch[1] : '1';
    }
    const key = `${pid}:${tid}`;
    if (op === 'THREAD:THREADY') {
      if (!readySince.has(key)) readySince.set(key, { tUs, name: String(p.src ?? ''), no: p.no });
    } else if (op === 'THREAD:THRUNNING') {
      const r = readySince.get(key);
      if (r) {
        readySince.delete(key);
        const wait = Math.max(0, tUs - r.tUs);
        let w = waits.get(r.name);
        if (!w) {
          w = { samples: [], max: -1 };
          waits.set(r.name, w);
        }
        w.samples.push(wait);
        if (wait > w.max) {
          w.max = wait;
          w.readyPacketNo = r.no;
          w.runningPacketNo = p.no;
        }
      }
    } else {
      readySince.delete(key);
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

  const priorityBands = Array.from(bandMap, ([prio, band]) => ({
    prio,
    processes: Array.from(band.processes).sort(),
    events: band.events,
  })).sort((a, b) => b.prio - a.prio);
  const unrecorded = processes.filter((p) => p.prioMax === null);
  const fastModePriorityCount = unrecorded.filter((p) => kernelProcesses.has(p.name)).length;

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
    .map(([name, { samples, max, readyPacketNo, runningPacketNo }]) => {
      const sorted = samples.sort((a, b) => a - b);
      const maxWait = max;
      const p95 = percentile(sorted, 0.95);
      const avg = sorted.reduce((a, v) => a + v, 0) / Math.max(1, sorted.length);
      const risk = maxWait >= 20000 || p95 >= 10000 ? 'HIGH' : maxWait >= 5000 || p95 >= 2000 ? 'MEDIUM' : 'LOW';
      return {
        name,
        samples: sorted.length,
        readyPacketNo,
        runningPacketNo,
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
    isGenericTrace: list.length > 0 && !hasNamedReferenceSystem,
    packetCount: list.length,
    durationUs: Number(durationUs.toFixed(1)),
    processCount: processes.length,
    processes: processes.slice(0, maxProcesses),
    edgeCount: edges.size,
    hotEdges,
    priorityBands,
    unrecordedPriorityCount: unrecorded.length,
    fastModePriorityCount,
    signalBursts: signalBursts.slice(0, 8),
    faultCounts,
    starvation,
    insights,
  };
}
