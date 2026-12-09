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
import { POLICY_RULES, defaultPolicyState, evaluatePolicy, plannerCruiseTorque, simulatePolicyOutcome } from '../shared/policySandbox.mjs';
import { createHighwayWorld, stepHighwayWorld, triggerCutInHazard } from '../shared/vehiclePhysics.mjs';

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
  const secpolPatch = chaosReport.remediationPatches.find((p) => p.id === 'secpol-ivi');
  assert.ok(secpolPatch && secpolPatch.snippet.includes('allow aegis_ivi_t self:ability'), 'secpol-ivi must use valid QNX allow-list syntax');
  assert.ok(!secpolPatch.snippet.includes('deny aegis_ivi_t'), 'secpol-ivi must not contain invalid deny syntax');
  console.log(`[PASS] chaos_storm analysis: ${chaosReport.causalChain.length} causal steps sorted, all packet citations valid, valid allow-list secpol`);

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
  const rejectedByokProtocol = await askByokCopilot({
    endpoint: 'file:///tmp/not-http', apiKey: 'dummy', question: 'Nominal?', packets: [],
  });
  assert.equal(rejectedByokProtocol.provider, 'offline-deterministic (BYOK fallback)');
  assert.match(rejectedByokProtocol.byokError, /http: or https:/);
  for (const endpoint of ['ftp://127.0.0.1/trace', 'not a valid URL']) {
    const rejected = await askByokCopilot({ endpoint, apiKey: 'dummy', question: 'Nominal?', packets: [] });
    assert.equal(rejected.provider, 'offline-deterministic (BYOK fallback)');
    assert.ok(rejected.byokError);
  }

  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  let bodySignal = null;
  globalThis.fetch = async (_url, options) => {
    bodySignal = options.signal;
    return {
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        if (options.signal.aborted) reject(options.signal.reason);
        else options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      }),
    };
  };
  globalThis.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, ms === 15000 ? 25 : ms, ...args);
  let bodyTimeout;
  try {
    bodyTimeout = await askByokCopilot({
      endpoint: 'http://127.0.0.1:9999/v1/chat/completions', apiKey: 'dummy', question: 'Nominal?', packets: [],
    });
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(bodyTimeout.provider, 'offline-deterministic (BYOK fallback)');
  assert.match(bodyTimeout.byokError, /timed out after 15 seconds/);
  assert.equal(bodySignal.aborted, true, 'Timeout must abort response body reading, not only the initial fetch');
  console.log('[PASS] BYOK URL scheme validation + abort timeout during response body read');
  assert.ok(qa.citedPackets.length >= 1);
  assert.equal(qa.citedPackets[0].errCode, 'ESRCH', `SHM hijack Q&A must cite ESRCH denial, got ${JSON.stringify(qa.citedPackets[0])}`);
  assert.equal(compileDisplayFilter(qa.suggestedFilter).valid, true);
  console.log(`[PASS] Offline Copilot Q&A + packet citations (${qa.citedPackets.map((c) => c.citation).join(', ')})`);

  const direct = answerDeterministicQuestion('Show SCHED_SPORADIC', chaosPkts);
  assert.ok(direct.answer.includes('SCHED_SPORADIC'));

  // SCHED_SPORADIC attribution: supervisor-reported transitions must name the throttled workload
  const guardianReported = [
    { no: 7, tick: 7, tSec: 0.35, src: 'aegis-guardian', srcPid: 528386, srcUid: 0, srcPrio: 20, dst: '/proc/950295/as', dstPid: 950295, proto: 'SCHED', op: 'SCHED_SPORADIC (10->2s)', errCode: 'EOK', severity: 'allow', info: 'aegis-infotainment (u200) budget exhausted -> SCHED_SPORADIC prio 10 -> 2 (aegis_ivi_t)' },
    { no: 8, tick: 22, tSec: 1.1, src: 'aegis-infotainment', srcPid: 950295, srcUid: 200, srcPrio: 10, dst: '/dev/aegis/motor', proto: 'ABILITY', op: 'AEGIS_TRACE_EV_EPERM', errCode: 'EPERM', severity: 'crit', abilityName: 'aegis/motor_write', info: 'denied uid=200' },
  ];
  const kevArmed = [
    { no: 1, tick: 16, tSec: 0.01, src: 'aegis-infotainment', srcPid: 950295, srcUid: 200, srcPrio: 10, dst: 'procnto-8.0', proto: 'SCHED', op: 'THREAD:THRUNNING', errCode: 'EOK', severity: 'nominal', info: 'aegis-infotainment (pid=950295, tid=1) -> THRUNNING' },
    { no: 2, tick: 16, tSec: 0.02, src: 'aegis-guardian', srcPid: 528386, srcUid: 0, srcPrio: 20, dst: 'procnto-8.0', proto: 'SCHED', op: 'AEGIS_SCHED_SPORADIC_ARMED', errCode: 'EOK', severity: 'allow', info: 'SCHED_SPORADIC armed on pid=950295 (budget=8ms/50ms, hi=10 -> lo=2)' },
    { no: 3, tick: 22, tSec: 1.1, src: 'aegis-lidar', srcPid: 950293, srcUid: 101, srcPrio: 16, dst: 'aegis-lidar', proto: 'SIGNAL', op: 'SignalKill', errCode: 'SIGKILL', sigNum: 9, severity: 'crit', info: 'SIGKILL' },
  ];
  const replenishment = {
    ...guardianReported[0], no: 6, tick: 5, tSec: 0.25, op: 'SCHED_SPORADIC (2->10s)',
    info: 'aegis-infotainment (u200) budget replenished -> restored prio 2 -> 10 (aegis_ivi_t)',
  };
  for (const [packets, title, packetNo, detail] of [
    [[replenishment, ...guardianReported], 'Budget Exhausted', 7, /demoted aegis-infotainment.*prio 10 -> 2.*#7, T7/],
    [[replenishment, guardianReported[1]], 'Budget Replenished', 6, /restored aegis-infotainment.*prio 2 -> 10.*#6, T5/],
    [kevArmed, 'Budget Armed', 2, /scheduler configuration for aegis-infotainment/],
  ]) {
    const result = answerDeterministicQuestion('Show SCHED_SPORADIC', packets, { scenario: 'chaos_storm' });
    const step = result.report.causalChain.find((event) => event.axis === 'Temporal');
    assert.ok(step?.title.includes(title) && step.title.includes('aegis-infotainment'), step?.title);
    assert.match(step.detail, detail);
    assert.equal(step.packetNo, packetNo);
    assert.equal(result.citedPackets[0]?.packetNo, packetNo);
    assert.ok(!/(enforced|armed)[^.]*on aegis-guardian/.test(step.detail) && !step.title.includes('guardian'));
    assert.ok(!result.report.verdict.includes('on aegis-guardian'));
    if (packetNo === 7) assert.match(step.detail, /replenishment restored prio 2 -> 10 at #6, T5/);
    else assert.doesNotMatch(JSON.stringify(result), /demot/i);
  }
  console.log('[PASS] SCHED_SPORADIC cites T7 demotion over T5 replenishment and labels raw arming separately');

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
  // Wide-mode THREAD records must produce multiple distinct priority bands (not a flat p10 fallback)
  assert.ok(disc.priorityBands.length >= 5, `Expected >=5 distinct priority bands from wide-mode .kev, got ${JSON.stringify(disc.priorityBands)}`);
  const bandPrios = disc.priorityBands.map((b) => b.prio);
  for (const expectedPrio of [24, 20, 18, 12, 8]) {
    assert.ok(bandPrios.includes(expectedPrio), `Missing recorded priority band p${expectedPrio}: ${JSON.stringify(bandPrios)}`);
  }
  assert.ok(
    genericParsed.packets.some((p) => p.proto === 'SCHED' && p.recordedPriority === 20 && p.threadId === 1),
    'Wide-mode THREAD packets must expose recordedPriority and threadId',
  );
  // Generic USER_EVENT_1/10 must NOT be misclassified as Aegis ABILITY/EPERM
  const genericUser1 = genericParsed.packets.find((p) => p.op === 'USER_EVENT_1');
  const genericUser10 = genericParsed.packets.find((p) => p.op === 'USER_EVENT_10');
  assert.ok(genericUser1 && genericUser1.proto === 'USER' && genericUser1.errCode === 'EOK', `Generic USER_EVENT_1 misclassified: ${JSON.stringify(genericUser1)}`);
  assert.ok(genericUser10 && genericUser10.proto === 'USER' && genericUser10.errCode === 'EOK', `Generic USER_EVENT_10 misclassified: ${JSON.stringify(genericUser10)}`);
  assert.ok(!genericParsed.packets.some((p) => String(p.op).startsWith('AEGIS_')), 'Generic .kev must never emit AEGIS_* ops');
  assert.deepEqual(discoverTraceTopology(genericParsed.packets), disc, 'Discovery must be deterministic');
  assert.equal(disc.isGenericTrace, true, 'Generic trace must set isGenericTrace=true');

  // Generic non-Aegis analyzeQnxTrace() branch: zero leaked Aegis strings, dynamic allow-list secpol + SCHED_SPORADIC
  const genericReport = analyzeQnxTrace(genericParsed.packets, { sourceLabel: 'generic_sensor_hub.kev', scenario: 'chaos_storm' });
  assert.equal(genericReport.isGenericTrace, true, 'Generic trace report must branch cleanly');
  assert.ok(!JSON.stringify(genericReport).toLowerCase().includes('aegis'), `Generic analyzeQnxTrace leaked 'aegis': ${JSON.stringify(genericReport)}`);
  assert.ok(genericReport.causalChain.length >= 3, 'Generic trace must emit multi-step causal chain');
  const genericNoSet = new Set(genericParsed.packets.map((p) => p.no));
  for (const s of genericReport.causalChain) assert.ok(genericNoSet.has(s.packetNo), `Generic citation #${s.packetNo} missing`);
  assert.ok(
    genericReport.remediationPatches.some((p) => /allow [a-z0-9_]+_t self:ability \{/.test(p.snippet)),
    'Generic trace must emit valid dynamic allow <type>_t self:ability secpol patch',
  );
  assert.ok(
    genericReport.remediationPatches.some((p) => p.snippet.includes('SCHED_SPORADIC')),
    'Generic trace must emit dynamic SCHED_SPORADIC patch',
  );
  const promptLabels = genericReport.quickPrompts.map((prompt) => prompt.label).join(' | ');
  for (const expected of ['sensor_hub → nav_daemon', 'signal burst on rogue_app', 'EPERM errors', 'log_sink run-queue starvation', 'allow-list for rogue_app']) {
    assert.ok(promptLabels.includes(expected), `Missing generic prompt for ${expected}: ${promptLabels}`);
  }
  for (const prompt of genericReport.quickPrompts) {
    const result = await askByokCopilot({ question: prompt.label, packets: genericParsed.packets });
    assert.equal(result.provider, 'offline-deterministic');
    assert.ok(result.matchedCount > 0 && result.citedPackets.length > 0, prompt.label);
    assert.equal(result.citedPackets[0].packetNo, prompt.packetNo);
    assert.ok(result.citedPackets.every((c) => genericNoSet.has(c.packetNo) && result.answer.includes(c.citation)));
    assert.doesNotMatch(JSON.stringify(result), /aegis|uid[- ]200|stop safely/i);
  }
  const genericPackets = genericParsed.packets;
  const involves = (p, name) => p.src === name || p.dst === name;
  const queries = [
    ['Show EPERM errors on rogue_app', (p) => involves(p, 'rogue_app') && p.errCode === 'EPERM'],
    ['starvation between sensor_hub and nav_daemon', (p) =>
      (p.src === 'sensor_hub' && p.dst === 'nav_daemon') || (p.src === 'nav_daemon' && p.dst === 'sensor_hub')],
    ['What caused run-queue starvation for log_sink?', (p) =>
      involves(p, 'log_sink') && ['THREAD:THREADY', 'THREAD:THRUNNING'].includes(p.op)],
    ['Show SIGTERM on rogue_app', (p) => involves(p, 'rogue_app') && p.proto === 'SIGNAL' && p.sigNum === 15],
    ['Review secpol denials on rogue_app.', (p) => involves(p, 'rogue_app') && p.errCode === 'EPERM'],
    ['Inspect scheduler activity for nav_daemon', (p) => involves(p, 'nav_daemon') && p.proto === 'SCHED'],
    ['scheduler', (p) => p.proto === 'SCHED'],
  ];
  for (const [question, predicate] of queries) {
    const result = compileNaturalLanguageToFilter(question, genericPackets, genericReport);
    const filter = compileDisplayFilter(result.filter);
    const expected = genericPackets.filter(predicate);
    assert.ok(result.valid && filter.valid && expected.length > 0 && expected.length < genericPackets.length, question);
    assert.equal(result.matchedCount, expected.length, question);
    assert.deepEqual(genericPackets.filter(filter.predicate), expected, question);
    const answer = answerDeterministicQuestion(question, genericPackets);
    assert.equal(answer.matchedCount, expected.length);
    assert.ok(answer.citedPackets.length > 0 && answer.citedPackets.every((c) => expected.some((p) => p.no === c.packetNo)), question);
  }
  assert.equal(compileNaturalLanguageToFilter(queries[0][0], genericPackets).matchedCount, 32);
  const absent = answerDeterministicQuestion('Show ENOENT errors on rogue_app', genericPackets);
  assert.equal(absent.matchedCount, 0);
  assert.deepEqual(absent.citedPackets, [], 'No unrelated citations for an unmatched generic query');
  console.log('[PASS] Free-form generic queries constrain endpoints, errno, signals, and scheduler evidence');
  console.log('[PASS] All five trace-derived generic prompts return offline evidence and use valid display filters');
  console.log(`[PASS] Generic .kev auto-discovery + analyzeQnxTrace: ${disc.processCount} procs, ${disc.priorityBands.length} prio bands (${bandPrios.join(',')}), hot edge ${disc.hotEdges[0].src}->${disc.hotEdges[0].dst} x${disc.hotEdges[0].count}, burst x${burst.count}, starvation ${disc.starvation[0].name} ${(disc.starvation[0].maxReadyWaitUs / 1000).toFixed(1)}ms, zero leaked aegis strings`);

  // Two-pass PROCCREATE_NAME resolution: events emitted BEFORE a late PROCCREATE_NAME still resolve by name
  const lateKevHead = new TextEncoder().encode(
    'TRACE_HEADER_BEGIN::TRACE_FILE_NAME::late.kevTRACE_VER_MAJOR::2TRACE_VER_MINOR::1TRACE_LITTLE_ENDIAN::TRUETRACE_ENCODING::16 byte eventsTRACE_CYCLES_PER_SEC::1000000000TRACE_CPU_NUM::1TRACE_SYSNAME::QNXTRACE_NODENAME::late-nodeTRACE_SYS_RELEASE::8.0.0TRACE_MACHINE::x86pcTRACE_SYSPAGE_LEN::0TRACE_HEADER_END::',
  );
  const lateRecs = [];
  const pushLate = (st, cls, ev, t, d1, d2) => lateRecs.push([(((st & 3) << 30) | ((cls & 0x1f) << 10) | (ev & 0x3ff)) >>> 0, t >>> 0, d1 >>> 0, d2 >>> 0]);
  pushLate(0, 1, 1, 1000, 0, 1000);
  // Wide THRUNNING for pid 7777 BEFORE PROCCREATE_NAME arrives
  pushLate(1, 4, 1, 2000, 7777, 2);
  pushLate(3, 4, 1, 2000, 19, 1);
  // Late PROCCREATE_NAME for pid 7777 -> "/usr/bin/telemetry_srv"
  const lpBytes = new TextEncoder().encode('/usr/bin/telemetry_srv\u0000');
  const lpPad = new Uint8Array(Math.ceil(lpBytes.length / 8) * 8);
  lpPad.set(lpBytes);
  const lpDv = new DataView(lpPad.buffer);
  pushLate(1, 4, 192, 5000, 1, 7777);
  for (let off = 0; off < lpPad.length; off += 8) {
    pushLate(off + 8 >= lpPad.length ? 3 : 2, 4, 192, 5000, lpDv.getUint32(off, true), lpDv.getUint32(off + 4, true));
  }
  const lateBuf = new Uint8Array(lateKevHead.length + lateRecs.length * 16);
  lateBuf.set(lateKevHead, 0);
  const lateDv = new DataView(lateBuf.buffer);
  let loff = lateKevHead.length;
  for (const [h, d0, d1, d2] of lateRecs) {
    lateDv.setUint32(loff, h, true);
    lateDv.setUint32(loff + 4, d0, true);
    lateDv.setUint32(loff + 8, d1, true);
    lateDv.setUint32(loff + 12, d2, true);
    loff += 16;
  }
  const lateParsed = parseKev(lateBuf, { sourceFile: 'late.kev' });
  const earlySched = lateParsed.packets.find((p) => p.op === 'THREAD:THRUNNING');
  assert.equal(earlySched?.src, 'telemetry_srv', `Two-pass PROCCREATE_NAME failed: ${JSON.stringify(earlySched)}`);
  assert.equal(earlySched?.recordedPriority, 19);
  assert.equal(earlySched?.threadId, 2);
  console.log('[PASS] Two-pass PROCCREATE_NAME + wide-mode priority/tid extraction verified');

  // Starvation regression: chaos_storm must report ZERO HIGH/MEDIUM starvation alerts on priority-18f aegis-brake
  const chaosDisc = discoverTraceTopology(chaosPkts);
  assert.equal(chaosDisc.isGenericTrace, false);
  assert.ok(chaosDisc.processCount >= 10 && chaosDisc.hotEdges.length >= 5, 'chaos_storm discovery yields topology');
  assert.ok(chaosDisc.processes.some((p) => p.name === 'aegis-infotainment'), 'chaos_storm discovery finds infotainment dynamically');
  assert.ok(chaosDisc.signalBursts.length >= 1, 'chaos_storm signal bursts');
  assert.ok(chaosPkts.some((p) => p.srcPrio === 10 && p.recordedPriority == null), 'fixture contains inferred p10');
  assert.equal(chaosDisc.priorityBands.length, 0, 'Fast-mode chaos_storm has no recorded priority bands');
  assert.equal(chaosDisc.unrecordedPriorityCount, chaosDisc.processCount);
  assert.equal(chaosDisc.fastModePriorityCount, chaosDisc.processCount);
  const devices = ['/dev/aegis/motor', '/dev/aegis/actuator', '/dev/custom/sensor'];
  const deviceDiscovery = discoverTraceTopology(devices.flatMap((device) => [
    { src: device, dst: 'control_daemon', proto: 'RESMGR', op: 'MSG_REPLY', recordedPriority: 18 },
    { src: 'control_daemon', dst: device, proto: 'RESMGR', op: 'DEVCTL', recordedPriority: 15 },
  ]));
  assert.equal(deviceDiscovery.processCount, 1);
  assert.equal(deviceDiscovery.unrecordedPriorityCount, 0);
  assert.equal(deviceDiscovery.edgeCount, devices.length);
  for (const device of devices) {
    assert.ok(!deviceDiscovery.processes.some((p) => p.name === device));
    assert.ok(!deviceDiscovery.priorityBands.some((band) => band.processes.includes(device)));
    assert.ok(deviceDiscovery.hotEdges.some((edge) => edge.count === 2 && [edge.src, edge.dst].includes(device)));
  }
  const mixedPriority = discoverTraceTopology([
    { src: 'fast_thread', srcPrio: 10, sourceTag: 'kev' },
    { src: 'wire_only', srcPrio: 10, sourceTag: 'wire' },
    { src: 'wide_thread', srcPrio: 10, recordedPriority: 10 },
    { src: 'wide_thread', srcPrio: 2, recordedPriority: 2 },
    { src: 'idle_thread', srcPrio: 0, recordedPriority: 0 },
  ]);
  assert.deepEqual(mixedPriority.priorityBands, [
    { prio: 10, processes: ['wide_thread'], events: 1 },
    { prio: 2, processes: ['wide_thread'], events: 1 },
    { prio: 0, processes: ['idle_thread'], events: 1 },
  ]);
  assert.equal(mixedPriority.unrecordedPriorityCount, 2);
  assert.equal(mixedPriority.fastModePriorityCount, 1);
  console.log(`[PASS] Kernel priority recording separated from ${chaosDisc.unrecordedPriorityCount} unrecorded fast-mode processes`);
  const brakeStarvAlert = chaosDisc.starvation.find((s) => s.name === 'aegis-brake' && s.risk !== 'LOW');
  assert.equal(brakeStarvAlert, undefined, `False starvation alert on priority-18f aegis-brake: ${JSON.stringify(brakeStarvAlert)}`);

  // Multi-CPU & intermediate-sleep starvation unit test: THREADY -> THRECEIVE -> (80ms sleep) -> THRUNNING must NOT count as READY wait,
  // while a genuine runnable THREADY -> (30ms wait) -> THRUNNING on a low-priority sink IS flagged HIGH!
  const multiCpuSynth = [
    { no: 1, tick: 1, tUs: 1000, cpu: 0, proto: 'SCHED', op: 'THREAD:THREADY', src: 'rt_actuator', srcPid: 500, threadId: 1, srcPrio: 18, errCode: 'EOK' },
    { no: 2, tick: 1, tUs: 1050, cpu: 0, proto: 'SCHED', op: 'THREAD:THRECEIVE', src: 'rt_actuator', srcPid: 500, threadId: 1, srcPrio: 18, errCode: 'EOK' },
    { no: 3, tick: 2, tUs: 81050, cpu: 1, proto: 'SCHED', op: 'THREAD:THRUNNING', src: 'rt_actuator', srcPid: 500, threadId: 1, srcPrio: 18, errCode: 'EOK' },
    // Out-of-order CPU timestamps for starved low-priority sink (true 30ms READY wait)
    { no: 4, tick: 2, tUs: 50000, cpu: 1, proto: 'SCHED', op: 'THREAD:THRUNNING', src: 'low_sink', srcPid: 501, threadId: 1, srcPrio: 6, errCode: 'EOK' },
    { no: 5, tick: 1, tUs: 20000, cpu: 0, proto: 'SCHED', op: 'THREAD:THREADY', src: 'low_sink', srcPid: 501, threadId: 1, srcPrio: 6, errCode: 'EOK' },
  ];
  const synthDisc = discoverTraceTopology(multiCpuSynth);
  assert.equal(synthDisc.starvation.find((s) => s.name === 'rt_actuator'), undefined, 'Sleep cycle after THRECEIVE must not produce READY wait');
  const lowSinkStarv = synthDisc.starvation.find((s) => s.name === 'low_sink');
  assert.ok(lowSinkStarv && lowSinkStarv.risk === 'HIGH' && lowSinkStarv.maxReadyWaitUs === 30000, `Expected 30ms HIGH starvation on low_sink: ${JSON.stringify(lowSinkStarv)}`);
  console.log(`[PASS] chaos_storm.kev auto-discovery: ${chaosDisc.processCount} procs, ${chaosDisc.edgeCount} IPC channels, ${chaosDisc.signalBursts.length} signal bursts, ZERO false starvation on aegis-brake`);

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
  for (const ability of ['motor_write', 'brake_write']) {
    assert.equal(POLICY_RULES.find((rule) => rule.id === `deny_ivi_${ability}`)?.label,
      `Omit aegis/${ability} from aegis_ivi_t`);
  }
  // Advance the reference lane independently until impact, including trials where QNX collides first.
  const referenceMonoReplay = (hasSurge) => {
    const world = createHighwayWorld(2026);
    const step = (torqueNm) => stepHighwayWorld(
      world,
      { torqueNm: plannerCruiseTorque(world.qnx.speedMps), brakePct: 0 },
      { torqueNm, brakePct: 0 },
      0.05,
      { evasiveEnabled: false },
    );
    for (let tick = 0; tick < 14; tick += 1) step(plannerCruiseTorque(world.mono.speedMps));
    triggerCutInHazard(world, 38, 4);
    const startSpeedMps = world.mono.speedMps;
    let peakSpeedMps = startSpeedMps;
    let ticks = 0;
    while (!world.mono.collided && ticks < 320) {
      step(hasSurge ? 350 : plannerCruiseTorque(world.mono.speedMps));
      peakSpeedMps = Math.max(peakSpeedMps, world.mono.speedMps, world.mono.impactSpeedMps ?? 0);
      ticks += 1;
    }
    assert.ok(world.mono.collided && world.mono.impactSpeedMps > 0 && peakSpeedMps > startSpeedMps);
    return {
      startSpeedMps, peakSpeedMps, impactSpeedMps: world.mono.impactSpeedMps,
      stopSpeedMps: world.mono.speedMps, stopMarginM: world.mono.obstacleDistM, collided: true, ticks,
    };
  };
  const weakened = evaluatePolicy(Object.fromEntries(POLICY_RULES.map(({ id }) => [id, false])));
  const withSurge = referenceMonoReplay(true);
  const withoutSurge = referenceMonoReplay(false);
  for (const policy of [securePolicy, motorGrant, weakened]) assert.deepEqual(policy.simulation.mono, withSurge);
  assert.deepEqual(wdOff.simulation.mono, withoutSurge);
  assert.notEqual(securePolicy.simulation.ticks, withSurge.ticks, 'QNX and Monolithic finish independently');
  const impactMph = withSurge.impactSpeedMps * 2.23694;
  assert.ok(impactMph >= 72 && impactMph <= 73 && withSurge.impactSpeedMps > withoutSurge.impactSpeedMps);
  console.log(`[PASS] Monolithic replay telemetry from physics: ${withSurge.ticks} ticks to impact at ${impactMph.toFixed(1)} mph with surge`);
  console.log(`[PASS] .secpol Policy Sandbox: secure=${securePolicy.verdict.label} | motor grant=${motorGrant.verdict.label} (${motorOutcome.secureResult}->${motorOutcome.result}) | watchdog+sporadic off=${wdOff.vehicleOutcome.label}`);

  console.log('ALL AI FORENSICS COPILOT TESTS PASSED!');
}

main().catch((err) => {
  console.error('AI Forensics test FAILED:', err);
  process.exit(1);
});
