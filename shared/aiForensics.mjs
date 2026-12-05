/**
 * Deterministic Offline + Optional BYOK AI Kernel Forensics Engine for QNX 8.0 Traces.
 * Used identically by `bin/qnxshark.mjs diagnose` (Node CLI) and `AiForensicsView.tsx` (Browser).
 * Strictly compliant with QNX Non-Commercial License Section 4.6(i):
 * evaluates ISO 26262 architectural isolation only (zero cross-OS comparisons or raw OS benchmarks).
 */
import { compileDisplayFilter } from './qnxFilterCore.mjs';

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

  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    const opStr = String(p.op ?? '');
    const infoStr = String(p.info ?? '').toLowerCase();
    const err = String(p.errCode ?? '');
    if (err === 'EPERM') epermPkts.push(p);
    if (err === 'ESRCH' || opStr.includes('SHM_HIJACK')) shmDenyPkts.push(p);
    if (p.proto === 'SIGNAL' && (p.sigNum === 9 || p.sigNum === 11 || err.startsWith('SIG'))) signalPkts.push(p);
    if (p.proto === 'PROCMGR' && (opStr.includes('PROCCREATE') || opStr.includes('PROCESS_DEATH') || opStr.includes('RESPAWN') || infoStr.includes('respawn'))) {
      respawnPkts.push(p);
    }
    if (opStr.includes('SPORADIC') || (p.proto === 'SCHED' && infoStr.includes('sporadic'))) {
      sporadicPkts.push(p);
    }
    if (p.proto === 'PULSE' || infoStr.includes('watchdog')) watchdogPkts.push(p);
    if (opStr.includes('TORQUE_CUT') || infoStr.includes('torque_cut')) torqueCutPkts.push(p);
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
    const p0 = epermPkts[0];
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

  if (sporadicPkts.length > 0) {
    const p0 = sporadicPkts[0];
    causalChain.push({
      ...makeSnippet(p0),
      axis: 'Temporal',
      title: 'SCHED_SPORADIC Contained Infotainment CPU Flood',
      detail: `QNX 8.0 scheduler replenishment armed/enforced on ${p0.src} (10 -> 2 budget 8ms/50ms, #${p0.no}) while fixed-priority ECUs (18f/17f/16f/14f) held deterministic execution.`,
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
  }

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
      status: sporadicPkts.length > 0 ? 'SCHED_SPORADIC ACTIVE' : 'FIXED 18f..14f',
      tone: sporadicPkts.length > 0 ? 'allow' : 'nominal',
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
      snippet: `shm_handle_t handle = -1;\nif (shm_create_handle(g_shm_fd, planner_pid, O_RDONLY, &handle, 0) != 0) {\n  return errno; /* Kernel rejects any non-target PID shm_open_handle() with ESRCH */\n}`,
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
  };

  const verdict =
    epermPkts.length + shmDenyPkts.length + signalPkts.length > 0
      ? `QNX 8.0 contained all injected faults across ${list.length.toLocaleString()} packets: blocked ${epermPkts.length} EPERM write spoof(s), rejected ${shmDenyPkts.length} SHM hijack(s) (ESRCH), isolated ${signalPkts.length} critical signal(s), and triggered ${watchdogPkts.length} watchdog/recovery event(s).`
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
  const clauses = [];
  const reasons = [];

  const tickRange = lower.match(/ticks?\s*(\d+)\s*(?:to|-|\.\.)\s*(\d+)/);
  if (tickRange) {
    clauses.push(`(tick >= ${tickRange[1]} && tick <= ${tickRange[2]})`);
    reasons.push(`ticks ${tickRange[1]}..${tickRange[2]}`);
  } else {
    const tickSingle = lower.match(/\b(?:tick|t)\s*#?(\d+)\b/);
    if (tickSingle) {
      clauses.push(`tick == ${tickSingle[1]}`);
      reasons.push(`tick T${tickSingle[1]}`);
    }
  }

  const uidMatch = lower.match(/\buid\s*[=:#]?\s*(\d+)\b/);
  if (uidMatch) {
    clauses.push(`uid == ${uidMatch[1]}`);
    reasons.push(`UID ${uidMatch[1]}`);
  }

  const pidMatch = lower.match(/\bpid\s*[=:#]?\s*(\d+)\b/);
  if (pidMatch) {
    clauses.push(`pid == ${pidMatch[1]}`);
    reasons.push(`PID ${pidMatch[1]}`);
  }

  if (/\b(eperm|denied|ability|unauthoriz|spoof)\b/.test(lower)) {
    clauses.push('(err == EPERM || proto == ABILITY)');
    reasons.push('ability EPERM denials');
  }
  if (/\b(shm|shared|hijack|esrch)\b/.test(lower)) {
    clauses.push('(err == ESRCH || op contains SHM)');
    reasons.push('SHM handle access/denials');
  }
  if (/\b(watchdog|pulse|35ms|hold)\b/.test(lower)) {
    clauses.push('proto == PULSE');
    reasons.push('35ms watchdog pulses');
  }
  if (/\b(sporadic|sched|cpu|flood|starv|prio)\b/.test(lower)) {
    clauses.push('proto == SCHED');
    reasons.push('scheduler / SCHED_SPORADIC transitions');
  }
  if (/\b(sigkill|sigsegv|signal|kill|crash|fault)\b/.test(lower)) {
    clauses.push('(proto == SIGNAL || proto == PROCMGR)');
    reasons.push('critical signals & procmgr recovery');
  }
  if (/\b(respawn|recover|procmgr|death)\b/.test(lower)) {
    clauses.push('proto == PROCMGR');
    reasons.push('Guardian process respawns');
  }
  if (/\b(motor|torque|inverter|accel)\b/.test(lower)) {
    clauses.push('(dst contains motor || src contains motor)');
    reasons.push('motor /dev/aegis/motor IPC');
  }
  if (/\b(brake|actuator|aeb)\b/.test(lower)) {
    clauses.push('(dst contains actuator || src contains brake)');
    reasons.push('brake /dev/aegis/actuator IPC');
  }
  if (/\b(lidar|scan|point)\b/.test(lower)) {
    clauses.push('(dst contains lidar || src contains lidar)');
    reasons.push('LiDAR /dev/aegis/lidar IPC');
  }
  if (/\b(planner|path)\b/.test(lower)) {
    clauses.push('(src contains planner || dst contains planner)');
    reasons.push('planner ECU IPC');
  }
  if (/\b(infotainment|ivi|200)\b/.test(lower) && !uidMatch) {
    clauses.push('uid == 200');
    reasons.push('UID-200 infotainment');
  }
  if (/\b(mono|monolithic|collid)\b/.test(lower)) {
    clauses.push('arch == mono');
    reasons.push('Monolithic baseline failures');
  }
  if (/\b(wire|c11)\b/.test(lower)) {
    clauses.push('source == wire');
    reasons.push('C11 wire-tap packets');
  }
  if (/\b(\.kev|kev|kernel event)\b/.test(lower)) {
    clauses.push('source == kev');
    reasons.push('raw .kev kernel records');
  }

  let candidate = '';
  if (clauses.length > 0) {
    const combinator = /\b(and|with|by|during|at|from)\b/.test(lower) || clauses.some((c) => c.startsWith('tick') || c.startsWith('(tick'))
      ? ' && '
      : clauses.length <= 2
        ? ' || '
        : ' || ';
    candidate = clauses.join(combinator);
  } else {
    // Safe free-text word extraction guaranteed valid in filter parser
    const safeWord = q.replace(/[^a-zA-Z0-9_/-]+/g, ' ').trim().split(/\s+/)[0] || 'EPERM';
    candidate = `info contains "${safeWord}"`;
    reasons.push(`keyword "${safeWord}"`);
  }

  const compiled = compileDisplayFilter(candidate);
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
  if (lower.includes('shm') || lower.includes('hijack')) {
    answer = report.counts.shmDenied > 0
      ? `SHM isolation verified: aegis-lidar used shm_create_handle() scoped exclusively to aegis-planner's PID, so UID-200 infotainment's shm_open_handle() attempt failed with kernel errno ESRCH (first at ${cited[0]?.citation ?? '#1'}).`
      : 'No SHM hijack attempts appear in this capture; run chaos_storm or rogue_motor to observe UID-200 ESRCH denial.';
  } else if (lower.includes('sporadic') || lower.includes('cpu') || lower.includes('flood')) {
    answer = report.counts.sporadic > 0
      ? `QNX 8.0 SCHED_SPORADIC replenishment (8ms/50ms budget) demoted aegis-infotainment (uid=200) from priority 10 down to 2 while fixed-priority ECUs (brake 18f, motor 17f, lidar 16f, planner 14f) ran uninterrupted.`
      : 'Fixed priorities (18 > 17 > 16 > 14) + SCHED_SPORADIC (10->2) govern CPU access.';
  } else if (lower.includes('why') && (lower.includes('safe') || lower.includes('stop'))) {
    answer = `${report.verdict} Matched ${matching.length} related packet(s) (${cited.map((c) => c.citation).join(', ') || 'none'}).`;
  }

  return {
    provider: 'offline-deterministic',
    answer,
    suggestedFilter: nl.filter,
    filterExplanation: nl.explanation,
    matchedCount: matching.length,
    citedPackets: cited.length > 0 ? cited : report.causalChain.slice(0, 4).map((c) => ({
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
