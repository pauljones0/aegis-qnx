import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Filter,
  KeyRound,
  Search,
  Sparkles,
} from 'lucide-react';
import {
  analyzeQnxTrace,
  askByokCopilot,
  compileNaturalLanguageToFilter,
  type CopilotAnswerResult,
} from '../../../../shared/aiForensics';
import type { QnxTracePacket } from '../../data/qnxDissector';
import { copyTextSafe } from '../../utils/clipboard';
import type { ScenarioId } from '../../types';

interface AiForensicsViewProps {
  packets: QnxTracePacket[];
  scenario: ScenarioId;
  traceSourceLabel: string;
  traceEpoch?: number;
  onJumpToPacketNo: (packetNo: number) => void;
  onApplyFilter: (expr: string) => void;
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
  onJumpToPacketNo,
  onApplyFilter,
}: AiForensicsViewProps) {
  const [question, setQuestion] = useState('Why did QNX stop safely?');
  const [nlResult, setNlResult] = useState<CopilotAnswerResult | null>(null);
  const [busy, setBusy] = useState(false);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    reqSeqRef.current += 1;
    setBusy(false);
    setNlResult(null);
  }, [scenario, traceSourceLabel, traceEpoch]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [byokOpen, setByokOpen] = useState(false);
  const [byokEndpoint, setByokEndpoint] = useState(() =>
    readSessionItem('aegis_byok_endpoint', 'https://api.openai.com/v1/chat/completions'),
  );
  const [byokModel, setByokModel] = useState(() => readSessionItem('aegis_byok_model', 'gpt-4o-mini'));
  const [byokKey, setByokKey] = useState(() => readSessionItem('aegis_byok_key', ''));

  const pktList = packets as unknown as Array<Record<string, unknown>>;
  const report = useMemo(
    () => analyzeQnxTrace(pktList, { sourceLabel: traceSourceLabel, scenario }),
    [pktList, traceSourceLabel, scenario],
  );

  const liveNl = useMemo(
    () => compileNaturalLanguageToFilter(question, pktList),
    [question, pktList],
  );

  const handleAsk = async (qOverride?: string) => {
    const seq = ++reqSeqRef.current;
    const activeQ = (qOverride ?? question).trim() || 'Why did QNX stop safely?';
    if (qOverride) setQuestion(activeQ);
    setBusy(true);
    try {
      const res = await askByokCopilot({
        endpoint: byokEndpoint,
        apiKey: byokKey,
        model: byokModel,
        question: activeQ,
        packets: pktList,
        meta: { sourceLabel: traceSourceLabel, scenario },
      });
      if (seq === reqSeqRef.current) {
        setNlResult(res);
      }
    } finally {
      if (seq === reqSeqRef.current) {
        setBusy(false);
      }
    }
  };

  const handleCopyPatch = (id: string, text: string) => {
    void copyTextSafe(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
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
            {SAMPLE_PROMPTS.map((sp) => (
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
              placeholder="Ask about trace root cause or translate English to Wireshark filter…"
              aria-label="Ask AI Kernel Forensics Copilot"
            />
            <button type="submit" className="ws-inject-btn" disabled={busy}>
              <span>{busy ? 'Analyzing…' : 'Diagnose'}</span>
            </button>
          </form>

          <div className="copilot-nl-preview">
            <span className="mono muted-caption">Compiled Filter ({liveNl.matchedCount} matches):</span>
            <code className="copilot-filter-code mono">{liveNl.filter || '(all packets)'}</code>
            <button
              type="button"
              className="pill-btn subtle"
              onClick={() => onApplyFilter(liveNl.filter)}
              title="Apply translated Wireshark display filter & jump to Packet Dissector"
            >
              <Filter size={11} />
              <span>Apply to Dissector</span>
            </button>
          </div>

          {nlResult && (
            <div className="copilot-answer-box">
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
            <div className="copilot-byok-grid">
              <label className="target-input-lbl mono">
                Endpoint
                <input
                  type="text"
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
                  value={byokModel}
                  onChange={(e) => {
                    setByokModel(e.target.value);
                    writeSessionItem('aegis_byok_model', e.target.value);
                  }}
                />
              </label>
              <label className="target-input-lbl mono">
                API Key
                <input
                  type="password"
                  placeholder="Optional Bearer token"
                  value={byokKey}
                  onChange={(e) => {
                    setByokKey(e.target.value);
                    writeSessionItem('aegis_byok_key', e.target.value);
                  }}
                />
              </label>
            </div>
          </details>
        </div>

        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">Causal Root-Cause Timeline (Click Citation to Inspect Bytes)</div>
            <span className="mono muted-caption">{report.causalChain.length} causal step(s)</span>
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

      {/* Right Column: ISO 26262 FFI Scorecard & Copyable QNX Remediation Patches */}
      <div className="ws-copilot-col">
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
                  <span className={`verified-badge mono ${ax.tone === 'allow' ? '' : 'muted-badge'}`}>
                    {ax.status}
                  </span>
                </div>
                <p className="copilot-ffi-ev">{ax.evidence}</p>
              </div>
            ))}
          </div>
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
                    onClick={() => handleCopyPatch(patch.id, patch.snippet)}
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
