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
} from '../shared/aiForensics.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function loadKev(scenario) {
  const kevPath = path.join(ROOT, 'captures', `${scenario}.kev`);
  const parsed = parseKev(fs.readFileSync(kevPath), { sourceFile: `${scenario}.kev`, maxEvents: 250000 });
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
  assert.ok(chaosReport.remediationPatches.length >= 3);
  console.log(`[PASS] chaos_storm analysis: ${chaosReport.causalChain.length} causal steps, all packet citations valid`);

  for (const sc of ['rogue_motor', 'cpu_flood', 'baseline_cruise']) {
    const pkts = loadKev(sc);
    const rep = analyzeQnxTrace(pkts, { scenario: sc });
    const nos = new Set(pkts.map((p) => p.no));
    assert.ok(rep.causalChain.length >= 1, `Expected causal output for ${sc}`);
    for (const s of rep.causalChain) assert.ok(nos.has(s.packetNo));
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

  const qa = await askByokCopilot({
    question: 'Explain SHM hijack block',
    packets: chaosPkts,
    meta: { scenario: 'chaos_storm' },
  });
  assert.equal(qa.provider, 'offline-deterministic');
  assert.ok(qa.citedPackets.length >= 1);
  assert.equal(compileDisplayFilter(qa.suggestedFilter).valid, true);
  console.log(`[PASS] Offline Copilot Q&A + packet citations (${qa.citedPackets.map((c) => c.citation).join(', ')})`);

  const direct = answerDeterministicQuestion('Show SCHED_SPORADIC', chaosPkts);
  assert.ok(direct.answer.includes('SCHED_SPORADIC'));
  console.log('ALL AI FORENSICS COPILOT TESTS PASSED!');
}

main().catch((err) => {
  console.error('AI Forensics test FAILED:', err);
  process.exit(1);
});
