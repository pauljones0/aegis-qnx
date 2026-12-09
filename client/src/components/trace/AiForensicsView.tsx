import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  FlaskConical,
  Filter,
  KeyRound,
  Network,
  RotateCcw,
  Search,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import {
  analyzeQnxTrace,
  askByokCopilot,
  compileNaturalLanguageToFilter,
  type CopilotAnswerResult,
} from '../../../../shared/aiForensics';
import { buildGenericKev } from '../../../../shared/kevSynth';
import type { QnxTracePacket } from '../../data/qnxDissector';
import { copyTextSafe } from '../../utils/clipboard';
import type { ScenarioId } from '../../types';

interface AiForensicsViewProps {
  packets: QnxTracePacket[];
  scenario: ScenarioId;
  traceSourceLabel: string;
  traceEpoch?: number;
  isActiveView?: boolean;
  onJumpToPacketNo: (packetNo: number) => void;
  onApplyFilter: (expr: string) => void;
  onImportTraceFile?: (file: File) => Promise<string>;
  onOpenPolicySandbox?: () => void;
  onReturnVerifiedCapture?: () => void;
}

function fmtUs(us: number): string {
  if (us >= 1_000_000) return `${(us / 1_000_000).toFixed(2)} s`;
  if (us >= 1000) return `${(us / 1000).toFixed(1)} ms`;
  return `${us.toFixed(0)} µs`;
}

const SAMPLE_PROMPTS = [
  'Why did QNX stop safely?',
  'Show UID-200 EPERM denials',
  'Explain SHM hijack block (ESRCH)',
  'Show SCHED_SPORADIC and 35ms watchdogs',
];

function readSessionItem(key: string, fallback: string): string {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) || fallback : fallback;
  } catch {
    return fallback;
  }
}

function writeSessionItem(key: string, val: string): void {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, val);
  } catch {
    // Ignore storage quota/sandbox SecurityError
  }
}

export function AiForensicsView({
  packets,
  scenario,
  traceSourceLabel,
  traceEpoch = 0,
  isActiveView = true,
  onJumpToPacketNo,
  onApplyFilter,
  onImportTraceFile,
  onOpenPolicySandbox,
  onReturnVerifiedCapture,
}: AiForensicsViewProps) {
  const [query, setQuery] = useState<{ text: string; traceEpoch: number }>();
  const [nlResult, setNlResult] = useState<CopilotAnswerResult | null>(null);
  const [busy, setBusy] = useState(false);
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    reqSeqRef.current += 1;
    setBusy(false);
    setNlResult(null);
  }, [scenario, traceSourceLabel, traceEpoch]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showByokKey, setShowByokKey] = useState(false);

  const [byokOpen, setByokOpen] = useState(false);
  const [byokEndpoint, setByokEndpoint] = useState(() =>
    readSessionItem('aegis_byok_endpoint', 'https://api.openai.com/v1/chat/completions'),
  );
  const [byokModel, setByokModel] = useState(() => readSessionItem('aegis_byok_model', 'gpt-4o-mini'));
  const [byokKey, setByokKey] = useState(() => readSessionItem('aegis_byok_key', ''));

  const frozenPktsRef = useRef(packets as unknown as Array<Record<string, unknown>>);
  const frozenSourceRef = useRef(traceSourceLabel);
  const frozenScenarioRef = useRef(scenario);
  if (isActiveView) {
    frozenPktsRef.current = packets as unknown as Array<Record<string, unknown>>;
    frozenSourceRef.current = traceSourceLabel;
    frozenScenarioRef.current = scenario;
  }
  const pktList = frozenPktsRef.current;
  const activeSourceLabel = frozenSourceRef.current;
  const activeScenario = frozenScenarioRef.current;
  const report = useMemo(
    () => analyzeQnxTrace(pktList, { sourceLabel: activeSourceLabel, scenario: activeScenario }),
    [pktList, activeSourceLabel, activeScenario],
  );

  const { discovery } = report;
  const [genericMsg, setGenericMsg] = useState('');
  const loadGenericTrace = async () => {
    if (!onImportTraceFile) return;
    setGenericMsg('Generating generic sensor_hub / nav_daemon / rogue_app .kev…');
    try {
      const bytes = buildGenericKev({ seed: 0x5eed });
      const file = new File([new Uint8Array(bytes)], 'generic_sensor_hub.kev', { type: 'application/octet-stream' });
      setGenericMsg(await onImportTraceFile(file));
    } catch (err) {
      setGenericMsg(err instanceof Error ? err.message : 'Generic trace import failed');
    }
  };
  const maxEdge = discovery.hotEdges[0]?.count ?? 1;
  const quickPrompts = report.isGenericTrace ? report.quickPrompts?.map((prompt) => prompt.label) ?? [] : SAMPLE_PROMPTS;
  const defaultQuestion = quickPrompts[0] ?? '';
  const question = query?.traceEpoch === traceEpoch ? query.text : defaultQuestion;
  const deferredQuestion = useDeferredValue(question);
  const setQuestion = (text: string) => setQuery({ text, traceEpoch });

  const liveNl = useMemo(
    () => compileNaturalLanguageToFilter(deferredQuestion, pktList, report),
    [deferredQuestion, pktList, report],
  );

  const handleAsk = async (qOverride?: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;
    const activeQ = (qOverride ?? question).trim() || defaultQuestion;
    if (qOverride) setQuestion(activeQ);
    setBusy(true);
    try {
      const abortPromise = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        controller.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
      const res = await Promise.race([
        askByokCopilot({
          endpoint: byokEndpoint,
          apiKey: byokKey.trim() || undefined,
          model: byokModel,
          question: activeQ,
          packets: pktList,
          meta: { sourceLabel: traceSourceLabel, scenario },
        }),
        abortPromise,
      ]);
      if (seq === reqSeqRef.current && !controller.signal.aborted) {
        setNlResult(res);
      }
    } catch (err) {
      if (seq === reqSeqRef.current && err instanceof DOMException && err.name === 'AbortError') {
        const offline = compileNaturalLanguageToFilter(activeQ, pktList, report);
        setNlResult({
          provider: 'Deterministic Offline Engine',
          answer: `Cancelled UI wait for remote reply. Translated display filter: ${offline.filter || '(all packets)'} (${offline.matchedCount} matches).`,
          suggestedFilter: offline.filter,
          filterExplanation: offline.explanation,
          matchedCount: offline.matchedCount,
          citedPackets: [],
          report,
          byokError: 'UI wait cancelled by user',
        });
      }
    } finally {
      if (seq === reqSeqRef.current) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  };

  const handleCopyPatch = async (id: string, text: string) => {
    const ok = await copyTextSafe(text);
    if (!ok) return;
    setCopiedId(id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1500);
  };

  return (
    <div className="ws-copilot-grid">
      {/* Left Column: NL Query -> Filter Translator & Causal Root-Cause Chain */}
      <div className="ws-copilot-col">
        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">
              <Sparkles size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              AI Kernel Forensics Copilot
            </div>
            <span className="mono verified-badge">
              {byokKey.trim() ? 'BYOK + OFFLINE VERIFIED' : '100% OFFLINE DETERMINISTIC'}
            </span>
          </div>

          <p className="compliance-text" style={{ marginTop: 4 }}>
            {report.verdict}
          </p>

          <div className="copilot-prompt-row">
            {quickPrompts.map((sp) => (
              <button
                key={sp}
                type="button"
                className="ws-qchip"
                disabled={busy}
                onClick={() => void handleAsk(sp)}
              >
                {sp}
              </button>
            ))}
          </div>

          <div className="copilot-query-controls">
            <form
              className="copilot-ask-form"
              onSubmit={(e) => {
                e.preventDefault();
                void handleAsk();
              }}
            >
              <Search size={13} className="ws-filter-icon" />
              <input
                type="text"
                className="ws-filter-input mono"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask about trace root cause or translate English to a packet display filter…"
                aria-label="Ask AI Kernel Forensics Copilot"
              />
              <button type="submit" className="ws-inject-btn" disabled={busy}>
                <span>{busy ? 'Analyzing…' : 'Diagnose'}</span>
              </button>
              {busy && (
                <button
                  type="button"
                  className="pill-btn subtle"
                  onClick={() => abortRef.current?.abort()}
                  aria-label="Cancel forensics request"
                >
                  <X size={11} />
                  <span>Cancel</span>
                </button>
              )}
            </form>

            <div className="copilot-nl-preview">
              <span className="mono muted-caption">Compiled Filter ({liveNl.matchedCount} matches):</span>
              <code className="copilot-filter-code mono">{liveNl.filter || '(all packets)'}</code>
              <button
                type="button"
                className="pill-btn subtle"
                onClick={() => onApplyFilter(liveNl.filter)}
                title="Apply translated packet display filter & jump to Packet Dissector"
              >
                <Filter size={11} />
                <span>Apply to Dissector</span>
              </button>
            </div>
          </div>

          {nlResult && (
            <div className="copilot-answer-box" aria-live="polite">
              <div className="copilot-answer-head mono">
                <span>Provider: {nlResult.provider}</span>
                {nlResult.byokError && <span className="err-text">BYOK fallback ({nlResult.byokError})</span>}
              </div>
              <p className="copilot-answer-text">{nlResult.answer}</p>
              {nlResult.citedPackets.length > 0 && (
                <div className="copilot-cite-row">
                  <span className="mono muted-caption">Cited Packets:</span>
                  {nlResult.citedPackets.map((c) => (
                    <button
                      key={c.packetNo}
                      type="button"
                      className="ws-pkt-cite mono"
                      onClick={() => onJumpToPacketNo(c.packetNo)}
                      title={`Jump to packet ${c.citation} (T${c.tick} ${c.proto} ${c.errCode})`}
                    >
                      {c.citation} · T{c.tick} ({c.errCode})
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <details
            className="raw-dump-toggle"
            open={byokOpen}
            onToggle={(e) => setByokOpen((e.target as HTMLDetailsElement).open)}
          >
            <summary>
              <KeyRound size={11} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Optional BYOK LLM Endpoint (sessionStorage only · zero disk/server storage)
            </summary>
            <div className="copilot-byok-presets">
              <span className="mono muted-caption">Presets:</span>
              <button
                type="button"
                className="pill-btn subtle"
                onClick={() => {
                  const ep = 'https://api.openai.com/v1/chat/completions';
                  const m = 'gpt-4o-mini';
                  setByokEndpoint(ep);
                  setByokModel(m);
                  writeSessionItem('aegis_byok_endpoint', ep);
                  writeSessionItem('aegis_byok_model', m);
                }}
              >
                OpenAI Cloud
              </button>
              <button
                type="button"
                className="pill-btn subtle"
                onClick={() => {
                  const ep = 'http://localhost:11434/v1/chat/completions';
                  const m = 'llama3.2';
                  setByokEndpoint(ep);
                  setByokModel(m);
                  writeSessionItem('aegis_byok_endpoint', ep);
                  writeSessionItem('aegis_byok_model', m);
                }}
              >
                Local Ollama
              </button>
              {byokKey && (
                <button
                  type="button"
                  className="pill-btn subtle"
                  onClick={() => {
                    setByokKey('');
                    writeSessionItem('aegis_byok_key', '');
                  }}
                >
                  Clear Key
                </button>
              )}
            </div>
            <div className="copilot-byok-grid">
              <label className="target-input-lbl mono">
                Endpoint
                <input
                  type="text"
                  autoComplete="off"
                  value={byokEndpoint}
                  onChange={(e) => {
                    setByokEndpoint(e.target.value);
                    writeSessionItem('aegis_byok_endpoint', e.target.value);
                  }}
                />
              </label>
              <label className="target-input-lbl mono">
                Model
                <input
                  type="text"
                  autoComplete="off"
                  value={byokModel}
                  onChange={(e) => {
                    setByokModel(e.target.value);
                    writeSessionItem('aegis_byok_model', e.target.value);
                  }}
                />
              </label>
              <div className="target-input-lbl mono">
                <label htmlFor="copilot-byok-key">API Key</label>
                <div className="copilot-key-row">
                  <input
                    id="copilot-byok-key"
                    type={showByokKey ? 'text' : 'password'}
                    autoComplete="off"
                    placeholder="Optional Bearer token"
                    value={byokKey}
                    onChange={(e) => {
                      setByokKey(e.target.value);
                      writeSessionItem('aegis_byok_key', e.target.value);
                    }}
                  />
                  <button
                    type="button"
                    className="pill-btn subtle icon-only"
                    onClick={() => setShowByokKey((v) => !v)}
                    aria-label={showByokKey ? 'Hide API key' : 'Show API key'}
                    title={showByokKey ? 'Hide API key' : 'Show API key'}
                  >
                    {showByokKey ? <EyeOff size={12} /> : <Eye size={12} />}
                  </button>
                </div>
              </div>
            </div>
          </details>
        </div>

        <div className="evidence-card copilot-timeline-card">
          <div className="card-head-row">
            <div className="card-kicker">Causal Root-Cause Timeline</div>
            <span className="mono muted-caption">{report.causalChain.length} steps · Select a citation to inspect</span>
          </div>
          <div className="copilot-chain-list">
            {report.causalChain.map((step) => (
              <div key={`${step.packetNo}-${step.axis}`} className={`copilot-chain-item sev-${step.severity}`}>
                <div className="copilot-chain-top">
                  <button
                    type="button"
                    className="ws-pkt-cite mono"
                    onClick={() => onJumpToPacketNo(step.packetNo)}
                  >
                    {step.citation} · T{step.tick}
                  </button>
                  <strong className="copilot-chain-title">{step.title}</strong>
                  <span className="mono muted-caption">{step.axis}</span>
                </div>
                <p className="copilot-chain-detail">{step.detail}</p>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Right Column: discovery, FFI scorecard and remediation */}
      <div className="ws-copilot-col">
        <div className="evidence-card discovery-card">
          <div className="card-head-row">
            <div className="card-kicker">
              <Network size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Zero-Config Trace Auto-Discovery
            </div>
            {onImportTraceFile && !report.isGenericTrace && (
              <button type="button" className="pill-btn subtle discovery-generic-btn" onClick={() => void loadGenericTrace()}
                title="Try trace-derived prompts on sensor_hub, nav_daemon and rogue_app">
                <Upload size={12} />
                <span>Try generic .kev</span>
              </button>
            )}
            {report.isGenericTrace && (
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <span className="mono verified-badge">IMPORTED TRACE</span>
                {onReturnVerifiedCapture && (
                  <button type="button" className="pill-btn subtle" onClick={onReturnVerifiedCapture}>
                    <RotateCcw size={11} />
                    <span>Return to Verified Capture</span>
                  </button>
                )}
              </div>
            )}
          </div>
          {genericMsg && <p className="mono muted-caption" role="status">{genericMsg}</p>}
          <div className="discovery-stats mono">
            <span><b>{discovery.processCount}</b> processes</span>
            <span><b>{discovery.edgeCount}</b> IPC channels</span>
            <span><b>{discovery.signalBursts.length}</b> signal bursts</span>
            <span><b>{fmtUs(discovery.durationUs)}</b> span</span>
          </div>
          <div className="discovery-grid">
            <div className="discovery-block">
              <div className="discovery-sub mono">Top IPC hot edges</div>
              {discovery.hotEdges.slice(0, 5).map((e) => {
                const escSrc = e.src.replace(/\s*\(.*?\)/g, '').trim().replace(/"/g, '\\"');
                const escDst = e.dst.replace(/\s*\(.*?\)/g, '').trim().replace(/"/g, '\\"');
                return (
                <button
                  key={`${e.src}-${e.dst}`}
                  type="button"
                  className="discovery-edge discovery-edge-btn"
                  title={`Filter Dissector to ${e.src} -> ${e.dst}: ${JSON.stringify(e.kinds)}`}
                  onClick={() => onApplyFilter(`src contains "${escSrc}" && dst contains "${escDst}"`)}
                >
                  <span className="discovery-edge-lbl mono">
                    {e.src} <i>→</i> {e.dst}
                  </span>
                  <span className="discovery-bar">
                    <span style={{ width: `${Math.max(4, (e.count / maxEdge) * 100)}%` }} className={e.errors > 0 ? 'err' : ''} />
                  </span>
                  <span className="discovery-edge-n mono">{e.count.toLocaleString()}</span>
                </button>
                );
              })}
              {discovery.hotEdges.length === 0 && <div className="muted-caption">No IPC edges in this trace.</div>}
            </div>
            <div className="discovery-block">
              <div className="discovery-sub mono">Kernel-recorded priority bands</div>
              <div className="discovery-bands">
                {discovery.priorityBands.length === 0 && (
                  <span className="muted-caption">No kernel priority bands recorded</span>
                )}
                {discovery.priorityBands.map((b) => (
                  <span key={b.prio} className="discovery-band mono" title={b.processes.join(', ')}>
                    p{b.prio} <b>×{b.processes.length}</b>
                  </span>
                ))}
                {discovery.fastModePriorityCount > 0 && (
                  <span className="discovery-band unrecorded mono">
                    unrecorded (fast-mode) <b>×{discovery.fastModePriorityCount}</b>
                  </span>
                )}
                {discovery.unrecordedPriorityCount > discovery.fastModePriorityCount && (
                  <span className="discovery-band unrecorded mono">
                    unrecorded (other events) <b>×{discovery.unrecordedPriorityCount - discovery.fastModePriorityCount}</b>
                  </span>
                )}
              </div>
              <div className="discovery-sub mono">Signal / fault bursts</div>
              {discovery.signalBursts.slice(0, 2).map((b) => (
                <div key={b.startUs} className="discovery-line mono">
                  <b className="err-text">{b.count}×</b> {Object.keys(b.signals).join('/')} → {b.targets.slice(0, 2).join(', ')}
                  <span className="muted-caption"> @{fmtUs(b.startUs)}</span>
                </div>
              ))}
              {discovery.signalBursts.length === 0 && <div className="muted-caption">No signal/fault bursts detected.</div>}
              <div className="discovery-sub mono" id="discovery-starvation">Run-queue starvation risk</div>
              {discovery.starvation.slice(0, 2).map((st) => (
                <div key={st.name} className="discovery-line mono">
                  <span className={`discovery-risk r-${st.risk.toLowerCase()}`}>{st.risk}</span> {st.name}
                  <span className="muted-caption"> max {fmtUs(st.maxReadyWaitUs)} READY</span>
                </div>
              ))}
              {discovery.starvation.length === 0 && <div className="muted-caption">No THREADY→THRUNNING samples.</div>}
            </div>
          </div>
        </div>

        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">ISO 26262 4-Axis Freedom From Interference Assessment</div>
            <span className="mono muted-caption">Architectural Isolation Only · §4.6(i)</span>
          </div>
          <div className="copilot-ffi-grid">
            {report.ffiAxes.map((ax) => (
              <div key={ax.axis} className="copilot-ffi-card">
                <div className="copilot-ffi-head">
                  <strong>{ax.axis}</strong>
                  <span className={`verified-badge mono ${ax.tone === 'allow' ? '' : ax.tone === 'warn' ? 'warn-badge' : ax.tone === 'crit' ? 'crit-badge' : 'muted-badge'}`}>
                    {ax.status}
                  </span>
                </div>
                <p className="copilot-ffi-ev">{ax.evidence}</p>
              </div>
            ))}
          </div>
          {onOpenPolicySandbox && (
            <button type="button" className="pill-btn subtle copilot-policy-link" onClick={onOpenPolicySandbox}>
              <FlaskConical size={11} />
              <span>What-if: weaken a protection in the Policy Sandbox</span>
            </button>
          )}
        </div>

        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">QNX 8.0 Remediation &amp; Security Policy Patches</div>
            <span className="mono muted-caption">secpol + C11 + SCHED_SPORADIC</span>
          </div>
          <div className="copilot-patches-list">
            {report.remediationPatches.map((patch) => (
              <div key={patch.id} className="copilot-patch-card">
                <div className="copilot-patch-head">
                  <strong className="mono">{patch.title}</strong>
                  <button
                    type="button"
                    className="pill-btn subtle"
                    onClick={() => void handleCopyPatch(patch.id, patch.snippet)}
                  >
                    {copiedId === patch.id ? <Check size={11} /> : <Copy size={11} />}
                    <span>{copiedId === patch.id ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <pre className="evidence-pre copilot-patch-pre">{patch.snippet}</pre>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
