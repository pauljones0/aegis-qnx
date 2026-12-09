import { memo, useEffect, useRef, useState } from 'react';
import { Cpu, Lock, RotateCw, Shield, Skull, X, Zap } from 'lucide-react';
import { QNX_SANDBOX_SPECS, SCENARIOS, type SandboxDescriptor } from '../data/scenarios';
import type { FaultChipId, QnxSandboxId, ScenarioId, TelemetryEvent, TelemetryFrame } from '../types';

interface KernelXrayOverlayProps {
  open: boolean;
  frame: TelemetryFrame | null;
  scenario: ScenarioId;
  eventsUpToTick: TelemetryEvent[];
  policyExperimentLabel?: string | null;
  draggingFault?: FaultChipId | null;
  onTriggerScenario: (id: ScenarioId) => void;
  onDropFaultOnSandbox?: (fault: FaultChipId, target: QnxSandboxId) => void;
}

function matchesSandboxEvent(msg: string, sandboxId: QnxSandboxId): boolean {
  const low = msg.toLowerCase();
  if (sandboxId === 'lidar') return low.includes('lidar') || low.includes('shm_create') || low.includes('scan');
  if (sandboxId === 'planner') return low.includes('planner') || low.includes('sigsegv');
  if (sandboxId === 'motor') {
    return low.includes('motor') || low.includes('torque') || low.includes('350') || low.includes('esrch') || low.includes('eperm motor');
  }
  if (sandboxId === 'brake') {
    return low.includes('brake') || low.includes('actuator') || low.includes('aeb') || low.includes('watchdog') || low.includes('eperm brake');
  }
  return low.includes('infotainment') || low.includes('u200') || low.includes('uid=200') || low.includes('uid 200') || low.includes('sporadic');
}

export const KernelXrayOverlay = memo(function KernelXrayOverlay({
  open,
  frame,
  scenario,
  eventsUpToTick,
  policyExperimentLabel,
  draggingFault,
  onTriggerScenario,
  onDropFaultOnSandbox,
}: KernelXrayOverlayProps) {
  const [selected, setSelected] = useState<QnxSandboxId | null>(null);
  const [hoverSandbox, setHoverSandbox] = useState<QnxSandboxId | null>(null);
  const qnxWrapRef = useRef<HTMLDivElement | null>(null);
  const cardBtnRefs = useRef<Partial<Record<QnxSandboxId, HTMLButtonElement | null>>>({});
  const popoverCloseBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) {
      setSelected(null);
      setHoverSandbox(null);
    }
  }, [open]);

  useEffect(() => {
    if (!selected) return;
    window.requestAnimationFrame(() => {
      popoverCloseBtnRef.current?.focus();
    });
    const closeAndReturnFocus = () => {
      const targetId = selected;
      setSelected(null);
      window.requestAnimationFrame(() => {
        cardBtnRefs.current[targetId]?.focus();
      });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAndReturnFocus();
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (qnxWrapRef.current && !qnxWrapRef.current.contains(e.target as Node)) {
        setSelected(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [selected]);

  if (!open) return null;

  const spec = SCENARIOS[scenario];
  const monoAlive = frame ? frame.mono.alive : true;
  const monoCollided = Boolean(frame?.mono_world.collided);
  const faulted = Boolean(frame?.fault_injected);
  const watchdog = Boolean(frame?.qnx.watchdog_tripped || frame?.qnx.motor?.watchdog_tripped);
  const rogueBlocks = (frame?.qnx.rogue_blocks ?? 0) + (frame?.qnx.motor?.rogue_blocks ?? 0);
  const qnxCollided = Boolean(frame?.qnx_world.collided);
  const qnxTorque = Math.round(frame?.qnx.motor?.torque_nm ?? 18);
  const qnxBrake = Math.round(frame?.qnx.brake_pct ?? 0);
  const motorHijacked = Boolean(
    frame &&
    qnxTorque >= 200 &&
    (frame.qnx.motor?.rogue_blocks ?? 0) === 0 &&
    (qnxCollided || Boolean(policyExperimentLabel) || frame.fault_injected),
  );
  const brakeHijacked = Boolean(
    frame &&
    qnxCollided &&
    qnxBrake < 10 &&
    (frame.qnx.rogue_blocks ?? 0) === 0 &&
    (Boolean(policyExperimentLabel) || frame.fault_injected),
  );
  const policyCompromised = qnxCollided || motorHijacked || brakeHijacked;
  const monoFailed = !monoAlive || monoCollided || faulted;

  const selectedSpec: SandboxDescriptor | null =
    selected ? QNX_SANDBOX_SPECS.find((s) => s.id === selected) ?? null : null;
  const selectedProc = selectedSpec && frame ? frame.qnx.procs[selectedSpec.id] : null;
  let latestRelevantEvent: TelemetryEvent | null = null;
  if (selectedSpec) {
    for (let i = eventsUpToTick.length - 1; i >= 0; i -= 1) {
      if (matchesSandboxEvent(eventsUpToTick[i].msg, selectedSpec.id)) {
        latestRelevantEvent = eventsUpToTick[i];
        break;
      }
    }
  }

  return (
    <div className="xray-overlay" role="region" aria-label="Kernel architecture X-Ray comparison">
      {/* Left Pane: Single Fused Monolithic Box */}
      <div className="xray-pane left">
        <div className={`xray-monolith-box ${monoFailed ? 'failed' : ''}`}>
          <div className="xray-box-head">
            <span className="xray-box-title">
              {monoFailed ? <Skull size={13} aria-hidden="true" /> : <Cpu size={13} aria-hidden="true" />}
              Single Address Space · aegis-mono (UID {frame?.mono.uid ?? 104})
            </span>
            <span className="xray-state-note">
              {!monoAlive
                ? `Killed (sig=${frame?.mono.last_signal ?? 9})`
                : faulted
                  ? 'Shared lock / drivetrain compromised'
                  : 'All 5 ECUs share one mutex & heap'}
            </span>
          </div>
          <div className="xray-mono-modules">
            <span>LiDAR</span>
            <span className="fuse-dot" aria-hidden="true">·</span>
            <span>Planner</span>
            <span className="fuse-dot" aria-hidden="true">·</span>
            <span>Motor</span>
            <span className="fuse-dot" aria-hidden="true">·</span>
            <span>Brake</span>
            <span className="fuse-dot" aria-hidden="true">·</span>
            <span>IVI</span>
          </div>
        </div>
      </div>

      {/* Right Pane: 5 Isolated Clickable & Droppable QNX Microkernel Sandboxes */}
      <div className="xray-pane right">
        <div className={`xray-qnx-wrap ${policyCompromised ? 'compromised' : ''}`} ref={qnxWrapRef}>
          <div className="xray-qnx-header">
            <span className="xray-shield-badge">
              <Shield size={12} aria-hidden="true" />
              {policyCompromised ? 'Weakened Secpol · Isolation Breached' : '5 Isolated Microkernel Sandboxes'}
            </span>
            {policyCompromised ? (
              <span className="xray-state-note" title={policyExperimentLabel ?? 'Policy Weakened'}>
                Policy Weakened · Isolation Breached
              </span>
            ) : (faulted || watchdog || rogueBlocks > 0) ? (
              <span className="xray-state-note" title={spec.shieldTag}>{spec.shieldTag}</span>
            ) : null}
            <span className="xray-hint">Click node or drop fault chip here</span>
          </div>

          <div className="xray-sandbox-row">
            {QNX_SANDBOX_SPECS.map((sb) => {
              const p = frame?.qnx.procs[sb.id];
              const isAlive = p ? p.alive : true;
              const isRespawned = (p?.restarts ?? 0) > 0;
              const motorRogue = sb.id === 'motor' && (frame?.qnx.motor?.rogue_blocks ?? 0) > 0;
              const motorCut = sb.id === 'motor' && Boolean(frame?.qnx.motor?.torque_cut);
              const isCompromised =
                (sb.id === 'motor' && motorHijacked) ||
                (sb.id === 'brake' && brakeHijacked) ||
                (sb.id === 'infotainment' && policyCompromised);
              const sporadicDemoted =
                sb.id === 'infotainment' && ((p?.prio ?? sb.defaultPrio) <= 2 || p?.sched_policy === 'SPORADIC');
              const isTargetFault =
                !isAlive ||
                isCompromised ||
                motorRogue ||
                motorCut ||
                (sb.id === 'brake' && (watchdog || (frame?.qnx.rogue_blocks ?? 0) > 0)) ||
                (sb.id === 'infotainment' &&
                  faulted &&
                  (scenario === 'cpu_flood' || scenario === 'rogue_brake' || scenario === 'rogue_motor' || scenario === 'chaos_storm')) ||
                (isRespawned && (sb.id === 'lidar' || sb.id === 'planner'));

              const isSelected = selected === sb.id;
              const popoverId = `xray-popover-${sb.id}`;

              return (
                <button
                  key={sb.id}
                  ref={(el) => {
                    cardBtnRefs.current[sb.id] = el;
                  }}
                  type="button"
                  className={`xray-sandbox-card ${isSelected ? 'selected' : ''} ${
                    !isAlive || isCompromised ? 'down' : isTargetFault ? 'active-shield' : ''
                  } ${hoverSandbox === sb.id ? 'drop-hover' : ''}`}
                  aria-expanded={isSelected}
                  aria-controls={isSelected ? popoverId : undefined}
                  onClick={() => setSelected((cur) => (cur === sb.id ? null : sb.id))}
                  onDragOver={(e) => {
                    if (draggingFault || e.dataTransfer.types.includes('text/aegis-fault')) {
                      e.preventDefault();
                      setHoverSandbox(sb.id);
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                      setHoverSandbox((cur) => (cur === sb.id ? null : cur));
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setHoverSandbox(null);
                    const dropped = (e.dataTransfer.getData('text/aegis-fault') as FaultChipId) || draggingFault;
                    if (dropped) onDropFaultOnSandbox?.(dropped, sb.id);
                  }}
                >
                  <div className="sb-top">
                    <span className="sb-title">{sb.title}</span>
                    {sb.id === 'brake' || sb.id === 'motor' || sb.id === 'infotainment' ? (
                      <Lock size={10} style={{ flexShrink: 0 }} aria-hidden="true" />
                    ) : null}
                    {isRespawned ? <RotateCw size={10} className="respawn-spin" style={{ flexShrink: 0 }} aria-hidden="true" /> : null}
                  </div>
                  <div className="sb-meta mono">
                    <span>p{p?.prio ?? sb.defaultPrio}</span>
                    <span>u{p?.uid ?? sb.defaultUid}</span>
                  </div>
                  <div className="sb-status">
                    {!isAlive
                      ? 'Respawning…'
                      : sb.id === 'motor' && motorHijacked
                        ? `Hijacked +${qnxTorque}`
                        : sb.id === 'brake' && brakeHijacked
                          ? 'Overridden 0%'
                          : sb.id === 'infotainment' && policyCompromised
                            ? 'Spoof Accepted'
                            : motorRogue
                              ? 'Motor EPERM'
                              : motorCut
                                ? 'Torque Cut'
                                : sb.id === 'brake' && (frame?.qnx.rogue_blocks ?? 0) > 0
                                  ? 'Blocked EPERM'
                                  : sb.id === 'brake' && watchdog
                                    ? '35ms AEB Hold'
                                    : sb.id === 'infotainment' && sporadicDemoted
                                      ? 'SPORADIC p2'
                                      : sb.id === 'infotainment' && isTargetFault
                                        ? 'Spoof Denied'
                                        : isRespawned
                                          ? `Restarted #${p?.restarts}`
                                          : 'Isolated OK'}
                  </div>
                </button>
              );
            })}
          </div>

          {selectedSpec && (
            <div
              id={`xray-popover-${selectedSpec.id}`}
              className="xray-popover"
              role="region"
              aria-label={`${selectedSpec.title} kernel details`}
            >
              <div className="popover-head">
                <div>
                  <strong>{selectedSpec.title}</strong>
                  <span className="mono muted-caption" style={{ marginLeft: 8 }}>
                    {selectedSpec.binary} · pid {selectedProc?.pid ?? '—'} · u{selectedProc?.uid ?? selectedSpec.defaultUid} · prio {selectedProc?.prio ?? selectedSpec.defaultPrio}
                  </span>
                </div>
                <button
                  ref={popoverCloseBtnRef}
                  type="button"
                  className="icon-close-btn"
                  onClick={() => {
                    const targetId = selectedSpec.id;
                    setSelected(null);
                    window.requestAnimationFrame(() => {
                      cardBtnRefs.current[targetId]?.focus();
                    });
                  }}
                  aria-label="Close process proof popover"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>

              <div className="popover-ability-row">
                <span className="ability-pill mono">{selectedSpec.abilityLabel}</span>
                {selectedProc && selectedProc.restarts > 0 && (
                  <span className="respawn-pill mono">Guardian respawns: {selectedProc.restarts}</span>
                )}
              </div>

              <p className="popover-summary">{selectedSpec.roleSummary}</p>

              {latestRelevantEvent && (
                <div className="popover-slog mono">
                  [T{latestRelevantEvent.tick}] {latestRelevantEvent.msg}
                </div>
              )}

              <div className="popover-actions">
                <button
                  type="button"
                  className="pill-btn trigger"
                  onClick={() => onTriggerScenario(selectedSpec.faultScenario)}
                >
                  <Zap size={12} aria-hidden="true" />
                  {selectedSpec.faultButtonLabel}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
