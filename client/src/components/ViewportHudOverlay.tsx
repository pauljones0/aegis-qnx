import { useState } from 'react';
import { SCENARIOS } from '../data/scenarios';
import type { FaultChipId, HighwayPhase, QnxSandboxId, ScenarioId, TelemetryFrame } from '../types';

interface ViewportHudOverlayProps {
  frame: TelemetryFrame | null;
  scenario: ScenarioId;
  phase: HighwayPhase;
  statusBanner?: string;
  policyExperimentLabel?: string | null;
  draggingFault?: FaultChipId | null;
  onTriggerSubsystemFault?: (sub: QnxSandboxId, droppedFault?: FaultChipId) => void;
  driveMode?: boolean;
}

const RAIL_ECUS: Array<{ id: QnxSandboxId; label: string }> = [
  { id: 'lidar', label: 'LiDAR' },
  { id: 'planner', label: 'Planner' },
  { id: 'motor', label: 'Motor' },
  { id: 'brake', label: 'Brake' },
  { id: 'infotainment', label: 'IVI' },
];

export function ViewportHudOverlay({
  frame,
  scenario,
  phase,
  statusBanner,
  policyExperimentLabel,
  draggingFault,
  onTriggerSubsystemFault,
  driveMode = false,
}: ViewportHudOverlayProps) {
  const [hoverRail, setHoverRail] = useState<string | null>(null);
  const spec = SCENARIOS[scenario];

  const monoAlive = frame ? frame.mono.alive : true;
  const monoVel = frame ? frame.mono_world.speed_mps : 25.5;
  const monoMph = Math.round(monoVel * 2.23694);
  const monoDist = frame ? frame.mono_world.obstacle_dist_m.toFixed(1) : '62.0';
  const monoBrake = Math.round(frame?.mono.brake_pct ?? 0);
  const monoTorque = Math.round(frame?.mono.motor_torque_nm ?? 18);
  const monoRawKw = frame?.mono_world.power_kw ?? (monoTorque * (monoVel / 0.34) * 9.0) / 1000;
  const monoKw = String(Math.abs(monoRawKw) < 0.5 ? 0 : Math.round(monoRawKw));
  const monoCollided = Boolean(frame?.mono_world.collided);
  const monoStalled = frame?.mono.state === 'STALLED';
  const monoSurge = monoTorque >= 200;

  let monoBadge = phase === 'cruising' ? 'CRUISING' : 'SHARED HEAP';
  let monoTone: 'nominal' | 'warn' | 'crit' = 'nominal';
  if (!monoAlive) {
    monoBadge =
      frame?.mono.last_signal && frame.mono.last_signal > 0
        ? `KILLED (sig=${frame.mono.last_signal})`
        : 'KILLED (process lost)';
    monoTone = 'crit';
  } else if (monoCollided) {
    monoBadge = `COLLIDED (${monoDist}m)`;
    monoTone = 'crit';
  } else if (monoSurge) {
    monoBadge = `+${monoTorque} N·m SURGE`;
    monoTone = 'crit';
  } else if (monoStalled) {
    monoBadge = 'MUTEX STALLED';
    monoTone = 'crit';
  } else if (frame?.hazard) {
    monoBadge = `BRAKING ${monoBrake}%`;
    monoTone = 'warn';
  }

  const qnxVel = frame ? frame.qnx_world.speed_mps : 25.5;
  const qnxMph = Math.round(qnxVel * 2.23694);
  const qnxDistNum = frame ? frame.qnx_world.obstacle_dist_m : 62.0;
  const qnxDist = qnxDistNum.toFixed(1);
  const qnxBrake = Math.round(frame?.qnx.brake_pct ?? 0);
  const qnxTorque = Math.round(frame?.qnx.motor?.torque_nm ?? 18);
  const qnxRawKw = frame?.qnx_world.power_kw ?? frame?.qnx.motor?.power_kw ?? 2.4;
  const qnxKw = String(Math.abs(qnxRawKw) < 0.5 ? 0 : Math.round(qnxRawKw));
  const qnxStopped = Boolean(frame && qnxVel < 0.25 && !frame.qnx_world.collided);
  const qnxCollided = Boolean(frame?.qnx_world.collided);
  const brakeWatchdog = Boolean(frame?.qnx.watchdog_tripped);
  const motorWatchdog = Boolean(frame?.qnx.motor?.watchdog_tripped);
  const epermCount = (frame?.qnx.rogue_blocks ?? 0) + (frame?.qnx.motor?.rogue_blocks ?? 0);
  const torqueCut = Boolean(frame?.qnx.motor?.torque_cut);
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

  let qnxBadge = '5 ISOLATED ECUs';
  let qnxTone: 'nominal' | 'good' | 'warn' | 'crit' = 'nominal';
  if (qnxCollided) {
    qnxBadge = driveMode ? 'CRASHED (DRIVER)' : 'COLLIDED (POLICY WEAKENED)';
    qnxTone = 'crit';
  } else if (qnxStopped && frame?.fault_injected) {
    qnxBadge = `SAFE STOP ${qnxDist}m`;
    qnxTone = 'good';
  } else if (epermCount > 0) {
    qnxBadge = `EPERM ×${epermCount} · ${torqueCut ? 'CUT' : 'AEB'}`;
    qnxTone = 'good';
  } else if (brakeWatchdog || motorWatchdog) {
    qnxBadge = '35ms WATCHDOG AEB';
    qnxTone = 'warn';
  } else if (frame?.qnx.aeb_active) {
    qnxBadge = `AEB ${qnxBrake}%`;
    qnxTone = 'good';
  }

  // Concise 1-line narrative strip above bottom rails so judges grasp the FFI proof in 3 seconds
  let narrative = spec.approachStory;
  let narrativeTone: 'nominal' | 'good' | 'warn' | 'crit' = 'nominal';
  if (qnxCollided) {
    narrative = driveMode
      ? 'You crashed the QNX car into traffic. Isolation keeps your controls working; it cannot steer for you. Press R or Drive again.'
      : `POLICY WEAKENED: ${policyExperimentLabel ?? 'protection disabled'} — QNX-lane collision; the hardened fault story does not apply.`;
    narrativeTone = 'crit';
  } else if (phase === 'safe_stop' || (qnxStopped && frame?.fault_injected)) {
    narrative = spec.safeStopStory;
    narrativeTone = 'good';
  } else if (frame?.fault_injected || phase === 'panic' || phase === 'collided') {
    narrative = statusBanner && !statusBanner.includes('Autonomous EV Highway') ? `${statusBanner} — ${spec.faultStory}` : spec.faultStory;
    narrativeTone = brakeWatchdog ? 'warn' : 'good';
  } else if (frame?.hazard || phase === 'hazard') {
    narrative = 'SUV cut-in 38m ahead — both EVs apply emergency braking (drop or click any Fault below to break the single-process car).';
    narrativeTone = 'warn';
  }

  return (
    <div className="viewport-hud">
      {/* Subtle 1px Center Split Divider */}
      <div className="split-divider" />

      {/* Ultra-slim Left Pane Watermark Label */}
      <div className="pane-corner-tag left">
        <span>SINGLE-PROCESS BUILD · SAME QNX 8.0 GUEST</span>
      </div>

      {/* Ultra-slim Right Pane Watermark Label */}
      <div className="pane-corner-tag right">
        <span>QNX 8.0 MICROKERNEL · 5 ISOLATED ECUs</span>
      </div>

      {/* Bottom-Anchored Narrative & Telemetry Rails Stack */}
      <div className="stage-bottom-stack">
        {/* Flush 22px Plain-English Narrative & 3-Second Onboarding Strip */}
        <div className={`stage-narrative-strip tone-${narrativeTone}`} role="status" aria-live="polite">
          <span className="sns-dot" />
          <span className="sns-text" title={narrative}>{narrative}</span>
        </div>

        {/* Flush Bottom-Edge 34px Telemetry Rails */}
        <div className="stage-bottom-rails">
          {/* Left Car Telemetry Rail (Single-process) */}
          <div className="telemetry-rail left">
            <div className={`rail-status tone-${monoTone}`}>
              <span className="status-dot" />
              <strong className="rail-arch">Single-proc</strong>
              <span className="rail-badge mono">{monoBadge}</span>
            </div>

            <div className="rail-metrics mono">
              <span className="rm-speed">{monoMph} mph</span>
              <span className={`rm-motor ${monoSurge ? 'crit' : ''}`}>
                {monoTorque >= 0 ? `+${monoTorque}` : monoTorque} N·m <span className="rm-kw">· {monoKw} kW</span>
              </span>
              <span className="rm-brake">Brk {monoBrake}%</span>
              <span className={`rm-gap ${monoCollided ? 'crit' : ''}`}>{monoDist}m</span>
            </div>
          </div>

          {/* Right Car Telemetry Rail (QNX 8.0) */}
          <div className="telemetry-rail right">
            <div className={`rail-status tone-${qnxTone}`}>
              <span className="status-dot" />
              <strong className="rail-arch">QNX 8.0</strong>
              <span className="rail-badge mono">{qnxBadge}</span>
            </div>

            <div className="rail-metrics mono">
              <span className="rm-speed">{qnxMph} mph</span>
              <span className={`rm-motor ${motorHijacked ? 'crit' : torqueCut ? 'warn' : ''}`}>
                {torqueCut ? '0 N·m CUT' : `${qnxTorque >= 0 ? `+${qnxTorque}` : qnxTorque} N·m`}{' '}
                <span className="rm-kw">· {qnxKw} kW</span>
              </span>
              <span className="rm-brake">AEB {qnxBrake}%</span>
              <span className={`rm-gap ${qnxCollided ? 'crit' : ''}`}>{qnxDist}m</span>
            </div>

            {/* 5 Clickable / Droppable Live ECU Health Pills */}
            <div className="rail-ecus" role="group" aria-label="QNX ECU fault triggers">
              {RAIL_ECUS.map((ecu) => {
                const p = frame?.qnx.procs[ecu.id];
                const alive = p ? p.alive : true;
                const restarted = (p?.restarts ?? 0) > 0;
                const blockedAttack =
                  (ecu.id === 'brake' && (frame?.qnx.rogue_blocks ?? 0) > 0) ||
                  (ecu.id === 'motor' && (frame?.qnx.motor?.rogue_blocks ?? 0) > 0);
                const ecuHijacked =
                  (ecu.id === 'motor' && motorHijacked) ||
                  (ecu.id === 'brake' && brakeHijacked);
                const iviAttacked =
                  ecu.id === 'infotainment' &&
                  Boolean(frame?.fault_injected) &&
                  (scenario === 'rogue_motor' || scenario === 'rogue_brake' || scenario === 'cpu_flood' || scenario === 'chaos_storm');
                const warnActive =
                  !qnxStopped &&
                  ((ecu.id === 'brake' && brakeWatchdog) ||
                    (ecu.id === 'motor' && (motorWatchdog || torqueCut)) ||
                    restarted);

                const tone = !alive || iviAttacked || ecuHijacked ? 'crit' : blockedAttack || warnActive ? 'warn' : 'ok';

                return (
                  <button
                    key={ecu.id}
                    type="button"
                    className={`rail-ecu-pill tone-${tone} ${blockedAttack ? 'shielded' : ''} ${hoverRail === ecu.id ? 'drop-hover' : ''}`}
                    onClick={() => onTriggerSubsystemFault?.(ecu.id)}
                    aria-label={`Inject fault on ${ecu.label} ECU`}
                    onDragOver={(e) => {
                      if (draggingFault || e.dataTransfer.types.includes('text/aegis-fault')) {
                        e.preventDefault();
                        setHoverRail(ecu.id);
                      }
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                        setHoverRail((cur) => (cur === ecu.id ? null : cur));
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setHoverRail(null);
                      const dropped = (e.dataTransfer.getData('text/aegis-fault') as FaultChipId) || draggingFault || undefined;
                      onTriggerSubsystemFault?.(ecu.id, dropped);
                    }}
                    title={
                      ecuHijacked
                        ? `${ecu.label} compromised under weakened secpol — rogue UID 200 override succeeded`
                        : iviAttacked && (motorHijacked || brakeHijacked)
                          ? `${ecu.label} (UID 200) spoof SUCCEEDED due to weakened policy`
                          : iviAttacked
                            ? `${ecu.label} (UID 200) attempted spoof/CPU flood — contained by QNX abilities`
                            : blockedAttack
                              ? `${ecu.label} kernel ability firewall BLOCKED spoof with EPERM`
                              : `Click or drop fault onto ${ecu.label} ECU`
                    }
                  >
                    <span className="ecu-dot" aria-hidden="true" />
                    <span>{ecu.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
