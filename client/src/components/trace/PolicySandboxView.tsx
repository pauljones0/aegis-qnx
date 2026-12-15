import { useMemo, useState } from 'react';
import { ArrowRight, Car, FlaskConical, Play, RotateCcw, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react';
import {
  POLICY_RULES,
  defaultPolicyState,
  evaluatePolicy,
  type PolicyDiffRow,
  type PolicyEvaluation,
  type PolicyRuleId,
  type PolicyLaneTelemetry,
} from '../../../../shared/policySandbox';

interface PolicySandboxViewProps {
  sessionMode: 'live_qnx' | 'verified_replay' | 'interactive_sandbox';
  activeExperiment: string | null;
  policyState?: Record<PolicyRuleId, boolean>;
  onPolicyStateChange?: (next: Record<PolicyRuleId, boolean>) => void;
  onRunExperiment: (evaluation: PolicyEvaluation) => Promise<string>;
  onResetExperiment?: () => Promise<string>;
  onOpenDissector: (filterExpr: string) => void;
}

function DiffBlock({ rows, title, file }: { rows: PolicyDiffRow[]; title: string; file: string }) {
  const adds = rows.filter((r) => r.kind === 'add').length;
  const dels = rows.filter((r) => r.kind === 'del').length;
  return (
    <div className="policy-diff">
      <div className="policy-diff-head mono">
        <span>{title}</span>
        <span className="muted-caption">{file}</span>
        <span className="policy-diff-stat">
          <b className="add">+{adds}</b> <b className="del">-{dels}</b>
        </span>
      </div>
      <pre className="policy-diff-body mono" aria-label={`${title} diff`}>
        {rows.map((r, i) =>
          r.kind === 'sep' ? (
            <span key={i} className="policy-diff-row sep" />
          ) : (
            <span key={i} className={`policy-diff-row ${r.kind}`}>
              <i className="policy-diff-gutter">{r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '}</i>
              {r.text || ' '}
            </span>
          ),
        )}
      </pre>
    </div>
  );
}

export function PolicySandboxView({
  sessionMode,
  activeExperiment,
  policyState,
  onPolicyStateChange,
  onRunExperiment,
  onResetExperiment,
  onOpenDissector,
}: PolicySandboxViewProps) {
  const [localState, setLocalState] = useState<Record<PolicyRuleId, boolean>>(() => defaultPolicyState());
  const state = policyState ?? localState;
  const updateState = (next: Record<PolicyRuleId, boolean>) => {
    setLocalState(next);
    onPolicyStateChange?.(next);
  };
  const [runMsg, setRunMsg] = useState<string>('');
  const [running, setRunning] = useState(false);
  const evaluation = useMemo(() => evaluatePolicy(state), [state]);
  const secure = evaluation.weakened.length === 0;
  const VerdictIcon = evaluation.verdict.tone === 'ok' ? ShieldCheck : evaluation.verdict.tone === 'warn' ? ShieldAlert : ShieldX;

  const toggle = (id: PolicyRuleId) => updateState({ ...state, [id]: !state[id] });

  const restore = async () => {
    updateState(defaultPolicyState());
    if (activeExperiment && onResetExperiment) {
      setRunning(true);
      try {
        setRunMsg(await onResetExperiment());
      } catch (err) {
        setRunMsg(err instanceof Error ? err.message : 'Policy restore failed');
      } finally {
        setRunning(false);
      }
    } else {
      setRunMsg('Restored shipped least-privilege policy.');
    }
  };

  const run = async () => {
    setRunning(true);
    try {
      setRunMsg(await onRunExperiment(evaluation));
    } catch (err) {
      setRunMsg(err instanceof Error ? err.message : 'Policy experiment failed');
    } finally {
      setRunning(false);
    }
  };

  const { simulation } = evaluation;
  const mph = (mps: number) => `${(mps * 2.23694).toFixed(0)} mph`;
  const outcome = (lane: PolicyLaneTelemetry) =>
    `${lane.collided ? 'COLLISION' : lane.stopSpeedMps <= 0.05 ? 'SAFE STOP' : 'STILL MOVING'} · ${lane.stopMarginM.toFixed(2)} m`;
  const speeds = (lane: PolicyLaneTelemetry) =>
    `${mph(lane.peakSpeedMps)} peak · ${mph(lane.collided ? lane.impactSpeedMps : lane.stopSpeedMps)} ${lane.collided ? 'impact' : 'final'}`;

  const comparisonRows = [
    {
      metric: 'Stopping Outcome',
      mono: outcome(simulation.mono),
      qnx: outcome(simulation),
      qnxTone: evaluation.vehicleOutcome.tone,
    },
    {
      metric: 'Peak / Impact Speed',
      mono: speeds(simulation.mono),
      qnx: speeds(simulation),
      qnxTone: evaluation.vehicleOutcome.tone,
    },
    {
      metric: 'Motor Traction Gate',
      mono: evaluation.experimentFaults.includes('rogue_motor')
        ? 'Shared heap (+350 N·m accepted)'
        : 'Shared heap · surge idle',
      qnx: state.deny_ivi_motor_write ? 'EPERM · 0 N·m TORQUE_CUT' : 'EOK · +350 N·m SURGE (VIOLATED)',
      qnxTone: state.deny_ivi_motor_write ? 'ok' : 'crit',
    },
    {
      metric: 'Brake Actuator Gate',
      mono: evaluation.experimentFaults.includes('rogue_brake')
        ? 'Shared heap (0% brake overwrite)'
        : 'Shared heap · no AEB',
      qnx: state.deny_ivi_brake_write ? 'EPERM · 96–100% AEB held' : 'EOK · 0% AEB canceled (VIOLATED)',
      qnxTone: state.deny_ivi_brake_write ? 'ok' : 'crit',
    },
    {
      metric: 'SHM Point Cloud',
      mono: 'Global in-process pointer (RW)',
      qnx: state.shm_handle_pid_scope ? 'PID-scoped O_RDONLY (ESRCH)' : 'Global RW shm_open (BLINDED)',
      qnxTone: state.shm_handle_pid_scope ? 'ok' : 'crit',
    },
    {
      metric: 'Scheduler & Watchdog',
      mono: 'Single prio-10 thread · no watchdog',
      qnx: `${state.sched_sporadic_budget ? 'SPORADIC 10→2' : 'FIFO p10'} · ${state.watchdog_35ms ? '35ms AEB pulse' : 'Watchdog OFF'}`,
      qnxTone: state.sched_sporadic_budget && state.watchdog_35ms ? 'ok' : 'warn',
    },
  ];

  return (
    <div className="secpol-sandbox" aria-label="Interactive secpol policy sandbox">
      {/* Column 1: policy protections + Single-process vs QNX comparison */}
      <div className="policy-col">
        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">
              <FlaskConical size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              What-If <code>.secpol</code> &amp; C11 Policy Sandbox
            </div>
            <span className={`mono verified-badge ${secure ? '' : 'warn-badge'}`}>
              {secure ? 'SHIPPED POLICY' : `${evaluation.weakened.length} WEAKENED`}
            </span>
          </div>
          <div className="policy-rule-list" role="group" aria-label="QNX policy protections">
            {POLICY_RULES.map((rule) => {
              const on = state[rule.id];
              return (
                <button
                  key={rule.id}
                  type="button"
                  role="switch"
                  aria-checked={on}
                  data-rule-id={rule.id}
                  className={`policy-rule ${on ? 'on' : 'off'}`}
                  onClick={() => toggle(rule.id)}
                  aria-description={rule.summary}
                  title={`${rule.summary} (${rule.file})`}
                >
                  <span className="policy-switch" aria-hidden="true">
                    <span className="policy-knob" />
                  </span>
                  <span className="policy-rule-text">
                    <span className="policy-rule-label mono">{rule.label}</span>
                    <b className="policy-axis">{rule.axis}</b>
                    <span className="policy-rule-sub">{rule.summary}</span>
                  </span>
                  <span className={`policy-rule-state mono ${on ? 'ok-text' : 'err-text'}`}>{on ? 'ENFORCED' : 'OFF'}</span>
                </button>
              );
            })}
          </div>
          <div className="policy-actions">
            <button type="button" className="ws-inject-btn policy-run-btn" onClick={() => void run()} disabled={running}>
              <Play size={12} />
              <span>{running ? 'Arming…' : 'Test Policy in Live Sandbox'}</span>
            </button>
            <button
              type="button"
              className="pill-btn subtle"
              onClick={() => void restore()}
              disabled={running || (secure && !activeExperiment)}
              title="Restore the shipped least-privilege policy"
            >
              <RotateCcw size={11} />
              <span>Restore Secure</span>
            </button>
            <button
              type="button"
              className="pill-btn subtle"
              onClick={() => onOpenDissector('uid == 200 || err == ESRCH || err == EPERM')}
              title="Inspect UID-200 / EPERM / ESRCH packets in the Dissector"
            >
              <span>Inspect UID-200 IPC</span>
            </button>
          </div>
          <div className="policy-run-status mono" role="status">
            {runMsg ||
              (activeExperiment
                ? `Live experiment active: ${activeExperiment} (press R to restore the immutable policy)`
                : sessionMode === 'live_qnx'
                  ? 'Live QNX target keeps its compiled immutable secpol — experiments run in the Interactive Sandbox.'
                  : `Probe faults: ${evaluation.experimentFaults.join(' + ')}`)}
          </div>
        </div>

        <div className="evidence-card policy-compare-card">
          <div className="card-head-row">
            <div className="card-kicker">Single-process vs. isolated build (both QNX 8.0) Attack-Outcome Telemetry</div>
            <span className="mono muted-caption">Shared EV Physics · 38 m cut-in</span>
          </div>
          <table className="policy-compare-table mono">
            <thead>
              <tr>
                <th>Control Axis</th>
                <th>Single-process (u104)</th>
                <th>QNX 8.0 (Active Policy)</th>
              </tr>
            </thead>
            <tbody>
              {comparisonRows.map((row) => (
                <tr key={row.metric}>
                  <td className="pct-metric">{row.metric}</td>
                  <td className="pct-mono">{row.mono}</td>
                  <td className={`pct-qnx tone-${row.qnxTone}`}>{row.qnx}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Column 2: live diffs */}
      <div className="policy-col">
        <div className="evidence-card policy-diff-card">
          <div className="card-head-row">
            <div className="card-kicker">Live Policy &amp; C11 Diff (vs. shipped build)</div>
            <span className="mono muted-caption">What-if preview</span>
          </div>
          <DiffBlock rows={evaluation.secpolDiff} title="aegis.secpol · aegis_ivi_t" file="qnx/aegis.secpol" />
          <DiffBlock rows={evaluation.c11Diff} title="C11 isolation primitives" file="qnx/*.c" />
          <div className="policy-compile-foot mono">
            <span><b>verified capture secpol_id: 0xe98c034c</b> · immutable kernel MAC</span>
            <span>{secure ? '0 hunks · shipped guest policy' : `${evaluation.weakened.length} weakened rules · simulation only`}</span>
          </div>
        </div>
      </div>

      {/* Column 3: verdict */}
      <div className="policy-col">
        <div className={`evidence-card policy-verdict tone-${evaluation.verdict.tone}`}>
          <div className="policy-verdict-top">
            <VerdictIcon size={20} />
            <div>
              <div className="policy-verdict-label">{evaluation.verdict.label}</div>
              <div className="policy-verdict-sub mono">ISO 26262 Freedom From Interference · architectural isolation only</div>
            </div>
          </div>
          <div className={`policy-vehicle tone-${evaluation.vehicleOutcome.tone}`}>
            <Car size={14} />
            <div>
              <strong className="mono">{evaluation.vehicleOutcome.label}</strong>
              <p>{evaluation.vehicleOutcome.detail}</p>
            </div>
          </div>
          <div className="policy-axes">
            {evaluation.ffiAxes.map((ax) => (
              <div key={ax.axis} className={`policy-axis-card st-${ax.status.toLowerCase()}`}>
                <div className="policy-axis-head">
                  <strong>{ax.axis}</strong>
                  <span className="mono">{ax.status}</span>
                </div>
                <p>{ax.evidence}</p>
              </div>
            ))}
          </div>
        </div>
        <div className="evidence-card policy-outcomes-card">
          <div className="card-head-row">
            <div className="card-kicker">Predicted IPC &amp; Vehicle Outcome per Attack</div>
            <span className="mono muted-caption">
              sim {evaluation.simulation.ticks} ticks · v0 {evaluation.simulation.startSpeedMps.toFixed(1)} m/s
            </span>
          </div>
          <div className="policy-outcomes">
            {evaluation.outcomes.map((o) => (
              <div key={o.id} className={`policy-outcome sev-${o.severity}`}>
                <div className="policy-outcome-top mono">
                  <span className="policy-attack" title={o.attack}>{o.label}</span>
                  <span className="policy-flip">
                    <b className="was">{o.secureResult}</b>
                    {o.result !== o.secureResult && (
                      <>
                        <ArrowRight size={11} />
                        <b className="now">{o.result}</b>
                      </>
                    )}
                  </span>
                </div>
                <p>{o.vehicle}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
