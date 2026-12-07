#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseKev } from '../shared/kevParser.mjs';
import { compileDisplayFilter } from '../shared/qnxFilterCore.mjs';
import {
  analyzeQnxTrace,
  answerDeterministicQuestion,
  askByokCopilot,
  compileNaturalLanguageToFilter,
  discoverTraceTopology,
} from '../shared/aiForensics.mjs';
import { buildGenericKev } from '../shared/kevSynth.mjs';
import { POLICY_RULES, defaultPolicyState, evaluatePolicy, simulatePolicyOutcome } from '../shared/policySandbox.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function loadKev(scenario, maxEvents = 500000) {
  const kevPath = path.join(ROOT, 'captures', `${scenario}.kev`);
  const parsed = parseKev(fs.readFileSync(kevPath), { sourceFile: `${scenario}.kev`, maxEvents });
  return parsed.packets;
}

async function main() {
  const chaosPkts = loadKev('chaos_storm');
  const chaosNoSet = new Set(chaosPkts.map((p) => p.no));
  const chaosReport = analyzeQnxTrace(chaosPkts, { scenario: 'chaos_storm' });

  assert.ok(chaosReport.counts.total > 50000);
  assert.ok(chaosReport.counts.eperm >= 1 || chaosReport.counts.shmDenied >= 1, 'chaos_storm must flag EPERM/ESRCH');
  assert.ok(chaosReport.counts.signals >= 1, 'chaos_storm must detect signal fault');
  assert.ok(chaosReport.causalChain.length >= 3, 'chaos_storm must yield multi-step causal chain');
  for (const step of chaosReport.causalChain) {
    assert.ok(chaosNoSet.has(step.packetNo), `Citation #${step.packetNo} missing from chaos packets`);
  }
  for (let i = 1; i < chaosReport.causalChain.length; i += 1) {
    const prev = chaosReport.causalChain[i - 1];
    const cur = chaosReport.causalChain[i];
    assert.ok(
      prev.tick < cur.tick || (prev.tick === cur.tick && prev.packetNo <= cur.packetNo),
      `Causal chain out of chronological order: #${prev.packetNo}@T${prev.tick} before #${cur.packetNo}@T${cur.tick}`,
    );
  }
  assert.ok(!chaosReport.verdict.includes('0 SCHED_SPORADIC'), `Verdict must not emit '0 SCHED_SPORADIC': ${chaosReport.verdict}`);
  assert.ok(chaosReport.remediationPatches.length >= 3);
  console.log(`[PASS] chaos_storm analysis: ${chaosReport.causalChain.length} causal steps sorted, all packet citations valid`);

  for (const sc of ['rogue_motor', 'cpu_flood', 'baseline_cruise']) {
    const pkts = loadKev(sc);
    const rep = analyzeQnxTrace(pkts, { scenario: sc });
    const nos = new Set(pkts.map((p) => p.no));
    assert.ok(rep.causalChain.length >= 1, `Expected causal output for ${sc}`);
    for (const s of rep.causalChain) assert.ok(nos.has(s.packetNo));
    if (sc === 'cpu_flood') {
      assert.ok(!rep.verdict.startsWith('Nominal'), `cpu_flood must report temporal containment, got: ${rep.verdict}`);
    }
    console.log(`[PASS] ${sc} forensics: ${rep.verdict.slice(0, 92)}…`);
  }

  // Test 10 diverse NL queries -> valid Wireshark filter syntax
  const nlQueries = [
    'Why did QNX stop safely?',
    'Show UID 200 EPERM denials',
    'Explain SHM hijack attempt ESRCH',
    'Show SCHED_SPORADIC and CPU flood',
    'Show ticks 20 to 30 brake commands',
    'Show SIGKILL on lidar server',
    'Show planner SIGSEGV and respawn',
    'Show motor torque IPC on /dev/aegis/motor',
    'Compare monolithic collision failure',
    'Show wire taps and .kev events at tick 22',
  ];
  for (const q of nlQueries) {
    const nl = compileNaturalLanguageToFilter(q, chaosPkts);
    const compiled = compileDisplayFilter(nl.filter);
    assert.equal(compiled.valid, true, `Invalid NL-generated filter for "${q}": ${nl.filter} (${compiled.error})`);
  }
  console.log(`[PASS] All ${nlQueries.length} NL-to-filter queries compiled cleanly`);

  const basePkts = loadKev('baseline_cruise');
  const baseRep = analyzeQnxTrace(basePkts, { scenario: 'baseline_cruise' });
  assert.equal(baseRep.counts.signals, 0, `baseline_cruise must have 0 critical signals, got ${baseRep.counts.signals}`);
  assert.equal(baseRep.counts.eperm, 0, `baseline_cruise must have 0 EPERM spoofs, got ${baseRep.counts.eperm}`);
  assert.equal(baseRep.counts.respawns, 0, `baseline_cruise must have 0 respawns, got ${baseRep.counts.respawns}`);
  assert.equal(baseRep.counts.watchdogs, 0, `baseline_cruise must have 0 watchdog trips, got ${baseRep.counts.watchdogs}`);
  assert.ok(baseRep.verdict.startsWith('Nominal QNX 8.0'), `Expected Nominal verdict on baseline_cruise, got: ${baseRep.verdict}`);
  console.log('[PASS] baseline_cruise false-positive regression guard: 0 critical faults, Nominal verdict');

  const directWhy = compileNaturalLanguageToFilter('Why did QNX stop safely?', chaosPkts);
  assert.ok(directWhy.matchedCount > 0, `"Why did QNX stop safely?" must match packets, got ${directWhy.filter}`);
  const directSporadic = compileNaturalLanguageToFilter('Show SCHED_SPORADIC and 35ms watchdogs', chaosPkts);
  assert.ok(directSporadic.filter.includes('SCHED') && directSporadic.matchedCount > 0, `Underscore + OR regression: ${directSporadic.filter}`);
  const directSources = compileNaturalLanguageToFilter('Show wire taps and .kev events at tick 22', chaosPkts);
  assert.ok(directSources.filter.includes('source == wire || source == kev') && directSources.matchedCount > 0, `Disjoint source OR regression: ${directSources.filter}`);
  const motorEperm = compileNaturalLanguageToFilter('Show EPERM on motor', chaosPkts);
  assert.ok(motorEperm.filter.includes('&& (dst contains motor || src contains motor)'), `Subsystem AND regression: ${motorEperm.filter}`);
  assert.ok(motorEperm.matchedCount > 0 && motorEperm.matchedCount < 100, `Expected narrow motor EPERM count, got ${motorEperm.matchedCount}`);

  const qa = await askByokCopilot({
    question: 'Explain SHM hijack block',
    packets: chaosPkts,
    meta: { scenario: 'chaos_storm' },
  });
  assert.equal(qa.provider, 'offline-deterministic');
  assert.ok(qa.citedPackets.length >= 1);
  assert.equal(qa.citedPackets[0].errCode, 'ESRCH', `SHM hijack Q&A must cite ESRCH denial, got ${JSON.stringify(qa.citedPackets[0])}`);
  assert.equal(compileDisplayFilter(qa.suggestedFilter).valid, true);
  console.log(`[PASS] Offline Copilot Q&A + packet citations (${qa.citedPackets.map((c) => c.citation).join(', ')})`);

  const direct = answerDeterministicQuestion('Show SCHED_SPORADIC', chaosPkts);
  assert.ok(direct.answer.includes('SCHED_SPORADIC'));

  // SCHED_SPORADIC attribution: supervisor-reported transitions must name the throttled workload
  const guardianReported = [
    { no: 7, tick: 5, tSec: 0.25, src: 'aegis-guardian', srcPid: 528386, srcUid: 0, srcPrio: 20, dst: '/proc/950295/as', dstPid: 950295, proto: 'SCHED', op: 'SCHED_SPORADIC (10->2s)', errCode: 'EOK', severity: 'allow', info: 'aegis-infotainment (u200) budget exhausted -> SCHED_SPORADIC prio 10 -> 2 (aegis_ivi_t)' },
    { no: 8, tick: 22, tSec: 1.1, src: 'aegis-infotainment', srcPid: 950295, srcUid: 200, srcPrio: 10, dst: '/dev/aegis/motor', proto: 'ABILITY', op: 'AEGIS_TRACE_EV_EPERM', errCode: 'EPERM', severity: 'crit', abilityName: 'aegis/motor_write', info: 'denied uid=200' },
  ];
  const kevArmed = [
    { no: 1, tick: 16, tSec: 0.01, src: 'aegis-infotainment', srcPid: 950295, srcUid: 200, srcPrio: 10, dst: 'procnto-8.0', proto: 'SCHED', op: 'THREAD:THRUNNING', errCode: 'EOK', severity: 'nominal', info: 'aegis-infotainment (pid=950295, tid=1) -> THRUNNING' },
    { no: 2, tick: 16, tSec: 0.02, src: 'aegis-guardian', srcPid: 528386, srcUid: 0, srcPrio: 20, dst: 'procnto-8.0', proto: 'SCHED', op: 'AEGIS_SCHED_SPORADIC_ARMED', errCode: 'EOK', severity: 'allow', info: 'SCHED_SPORADIC armed on pid=950295 (budget=8ms/50ms, hi=10 -> lo=2)' },
    { no: 3, tick: 22, tSec: 1.1, src: 'aegis-lidar', srcPid: 950293, srcUid: 101, srcPrio: 16, dst: 'aegis-lidar', proto: 'SIGNAL', op: 'SignalKill', errCode: 'SIGKILL', sigNum: 9, severity: 'crit', info: 'SIGKILL' },
  ];
  for (const [label, pkts] of [['DCMD_PROC_TIDSTATUS audit', guardianReported], ['.kev TraceEvent(16)', kevArmed]]) {
    const rep = analyzeQnxTrace(pkts, { scenario: 'chaos_storm' });
    const step = rep.causalChain.find((s) => s.axis === 'Temporal');
    assert.ok(step, `${label}: expected Temporal SCHED_SPORADIC causal step`);
    assert.ok(step.title.includes('aegis-infotainment'), `${label}: title must attribute aegis-infotainment, got ${step.title}`);
    assert.ok(step.detail.includes('aegis-infotainment (UID 200, prio 10 -> 2, 8ms/50ms budget)'), `${label}: detail must name throttled workload: ${step.detail}`);
    assert.ok(!/(enforced|armed)[^.]*on aegis-guardian/.test(step.detail) && !step.title.includes('guardian'), `${label}: must never attribute SCHED_SPORADIC enforcement to aegis-guardian`);
    assert.ok(!rep.verdict.includes('on aegis-guardian'), `${label}: verdict must not attribute to guardian: ${rep.verdict}`);
  }
  console.log('[PASS] SCHED_SPORADIC attribution: aegis-infotainment (UID 200, prio 10 -> 2, 8ms/50ms) — guardian only reports');

  // Zero-config generic QNX .kev auto-discovery (no Aegis names anywhere in the trace)
  const genericKev = buildGenericKev({ seed: 0x5eed });
  const genericKev2 = buildGenericKev({ seed: 0x5eed });
  assert.deepEqual(Buffer.from(genericKev), Buffer.from(genericKev2), 'Synthetic generic .kev must be byte-deterministic');
  const genericParsed = parseKev(genericKev, { sourceFile: 'generic_sensor_hub.kev', maxEvents: 500000 });
  assert.equal((genericKev.length - genericParsed.header.eventsOffset) % 16, 0, 'generic .kev must be 16-byte record aligned');
  const disc = discoverTraceTopology(genericParsed.packets);
  const discNames = disc.processes.map((p) => p.name);
  for (const required of ['sensor_hub', 'nav_daemon', 'rogue_app', 'log_sink', 'watchdogd']) {
    assert.ok(discNames.includes(required), `Auto-discovery missed process ${required}: ${discNames.join(',')}`);
  }
  assert.ok(!JSON.stringify(disc).toLowerCase().includes('aegis'), 'Generic discovery output must contain zero Aegis names');
  assert.equal(disc.hotEdges[0].src, 'sensor_hub', `Top hot edge client: ${JSON.stringify(disc.hotEdges[0])}`);
  assert.equal(disc.hotEdges[0].dst, 'nav_daemon', `Top hot edge server: ${JSON.stringify(disc.hotEdges[0])}`);
  assert.ok(disc.hotEdges[0].count >= 100 && disc.hotEdges[0].kinds.send > 0 && disc.hotEdges[0].kinds.reply > 0, 'Hot edge must aggregate send+reply');
  assert.ok(disc.signalBursts.length >= 1, 'Expected a signal burst');
  const burst = disc.signalBursts[0];
  assert.ok(burst.targets.includes('rogue_app') && burst.count === 3 && burst.signals.SIGKILL === 2, `Signal burst on rogue_app: ${JSON.stringify(burst)}`);
  assert.ok((disc.faultCounts.EPERM ?? 0) >= 10, `Expected MsgError EPERM faults: ${JSON.stringify(disc.faultCounts)}`);
  assert.equal(disc.starvation[0]?.name, 'log_sink', `Starvation leader: ${JSON.stringify(disc.starvation)}`);
  assert.equal(disc.starvation[0].risk, 'HIGH');
  assert.ok(disc.starvation[0].maxReadyWaitUs >= 20000, 'log_sink READY wait >= 20ms');
  assert.ok(disc.priorityBands.length >= 1 && disc.priorityBands[0].processes.length >= 5, 'Priority bands populated');
  assert.deepEqual(discoverTraceTopology(genericParsed.packets), disc, 'Discovery must be deterministic');
  console.log(`[PASS] Generic .kev auto-discovery: ${disc.processCount} procs, hot edge ${disc.hotEdges[0].src}->${disc.hotEdges[0].dst} x${disc.hotEdges[0].count}, burst x${burst.count}, starvation ${disc.starvation[0].name} ${(disc.starvation[0].maxReadyWaitUs / 1000).toFixed(1)}ms`);

  const chaosDisc = discoverTraceTopology(chaosPkts);
  assert.ok(chaosDisc.processCount >= 10 && chaosDisc.hotEdges.length >= 5, 'chaos_storm discovery yields topology');
  assert.ok(chaosDisc.processes.some((p) => p.name === 'aegis-infotainment'), 'chaos_storm discovery finds infotainment dynamically');
  assert.ok(chaosDisc.signalBursts.length >= 1 && chaosDisc.priorityBands.length >= 3, 'chaos_storm bursts & priority bands');
  console.log(`[PASS] chaos_storm.kev auto-discovery: ${chaosDisc.processCount} procs, ${chaosDisc.edgeCount} IPC channels, ${chaosDisc.signalBursts.length} signal bursts`);

  // Interactive .secpol Policy Sandbox (what-if) evaluator
  const securePolicy = evaluatePolicy(defaultPolicyState());
  assert.equal(securePolicy.verdict.tone, 'ok');
  assert.ok(securePolicy.verdict.label.includes('4/4'));
  assert.ok(securePolicy.secpolDiff.every((r) => r.kind === 'ctx'), 'Secure policy has no secpol diff');
  assert.ok(securePolicy.vehicleOutcome.label.startsWith('SAFE STOP') && securePolicy.vehicleOutcome.detail.includes('12.76'), securePolicy.vehicleOutcome.label);
  assert.equal(securePolicy.experimentFaults.length, 5, 'Secure policy test replays the full chaos storm');
  const motorGrant = evaluatePolicy({ ...defaultPolicyState(), deny_ivi_motor_write: false });
  assert.ok(motorGrant.secpolDiff.some((r) => r.kind === 'add' && r.text.trim() === 'aegis/motor_write'), 'Grant adds aegis/motor_write to aegis_ivi_t');
  const motorOutcome = motorGrant.outcomes.find((o) => o.id === 'deny_ivi_motor_write');
  assert.equal(motorOutcome.secureResult, 'EPERM');
  assert.equal(motorOutcome.result, 'EOK');
  assert.ok(motorOutcome.vehicle.includes('+350'));
  assert.equal(motorGrant.verdict.tone, 'crit');
  assert.ok(motorGrant.vehicleOutcome.label.startsWith('COLLISION @'), motorGrant.vehicleOutcome.label);
  assert.equal(motorGrant.ffiAxes.find((a) => a.axis.startsWith('Privilege')).status, 'VIOLATED');
  assert.deepEqual(motorGrant.experimentFaults, ['rogue_motor']);
  assert.equal(motorGrant.overrides.iviMotorWrite, true);
  const wdOff = evaluatePolicy({ ...defaultPolicyState(), watchdog_35ms: false, sched_sporadic_budget: false });
  assert.equal(wdOff.verdict.tone, 'warn');
  assert.ok(wdOff.c11Diff.some((r) => r.kind === 'add' && r.text.includes('SCHED_FIFO')));
  assert.ok(wdOff.c11Diff.some((r) => r.kind === 'del' && r.text.includes('arm_watchdog_timer_ms(35)')));
  assert.equal(wdOff.simulation.collided, false, 'Watchdog-off + sporadic-off still stops (fixed priorities intact)');
  const wdOnly = evaluatePolicy({ ...defaultPolicyState(), watchdog_35ms: false });
  const wdOnSameFault = simulatePolicyOutcome(securePolicy.overrides, ['kill_lidar']);
  assert.ok(wdOnly.simulation.stopMarginM < wdOnSameFault.stopMarginM - 1, `Disarmed 35ms watchdog must erode stop margin (${wdOnly.simulation.stopMarginM} vs ${wdOnSameFault.stopMarginM})`);
  assert.ok(/^SAFE STOP · \d+\.\d\d m$/.test(wdOff.vehicleOutcome.label), wdOff.vehicleOutcome.label);
  assert.equal(securePolicy.simulation.collided, false, 'Secure policy simulated safe stop');
  for (const id of ['deny_ivi_brake_write', 'shm_handle_pid_scope']) {
    const ev = evaluatePolicy({ ...defaultPolicyState(), [id]: false });
    assert.equal(ev.simulation.collided, true, `${id} weakened must collide in shared EV physics`);
  }
  assert.equal(motorGrant.simulation.collided, true, '+350 N·m surge vs 96% AEB must collide in shared EV physics');
  assert.equal(POLICY_RULES.length, 5);
  console.log(`[PASS] .secpol Policy Sandbox: secure=${securePolicy.verdict.label} | motor grant=${motorGrant.verdict.label} (${motorOutcome.secureResult}->${motorOutcome.result}) | watchdog+sporadic off=${wdOff.vehicleOutcome.label}`);

  console.log('ALL AI FORENSICS COPILOT TESTS PASSED!');
}

main().catch((err) => {
  console.error('AI Forensics test FAILED:', err);
  process.exit(1);
});
