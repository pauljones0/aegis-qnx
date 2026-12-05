import { AlertTriangle, ShieldAlert, ShieldCheck } from 'lucide-react';
import { SCENARIOS } from '../data/scenarios';
import type { ScenarioId, TelemetryFrame } from '../types';

interface ViewportHudOverlayProps {
  frame: TelemetryFrame | null;
  scenario: ScenarioId;
}

const MPS_TO_MPH = 2.23694;

export function ViewportHudOverlay({ frame, scenario }: ViewportHudOverlayProps) {
  const spec = SCENARIOS[scenario];
  const f = frame;

  const monoSpeed = f?.mono_world.speed_mps ?? 26;
  const monoMph = Math.round(monoSpeed * MPS_TO_MPH);
  const monoDist = f?.mono_world.obstacle_dist_m ?? 85;
  const monoBrake = f?.mono.brake_pct ?? 0;
  const monoAlive = f ? f.mono.alive : true;
  const monoCollided = Boolean(f?.mono_world.collided);
  const monoStalled = Boolean(f?.fault_injected && monoBrake === 0 && f?.hazard && !monoCollided);

  let monoChipLabel = 'CRUISE';
  let monoChipClass = 'nominal';
  if (monoCollided) {
    monoChipLabel = monoAlive ? 'COLLISION · 0.0M' : `SIG ${f?.mono.last_signal ?? 9} · COLLISION`;
    monoChipClass = 'fault';
  } else if (!monoAlive) {
    monoChipLabel = `CRASHED SIG ${f?.mono.last_signal ?? 9}`;
    monoChipClass = 'fault';
  } else if (monoStalled) {
    monoChipLabel = scenario === 'cpu_flood' ? 'STARVED PRIO 9' : 'BRAKE OVERRIDDEN';
    monoChipClass = 'warn';
  } else if (f?.mono.aeb_active) {
    monoChipLabel = 'AEB BRAKING';
    monoChipClass = 'warn';
  }

  const qnxSpeed = f?.qnx_world.speed_mps ?? 26;
  const qnxMph = Math.round(qnxSpeed * MPS_TO_MPH);
  const qnxDist = f?.qnx_world.obstacle_dist_m ?? 85;
  const qnxBrake = f?.qnx.brake_pct ?? 0;
  const qnxWatchdog = Boolean(f?.qnx.watchdog_tripped);
  const qnxSafeStop = Boolean(f?.hazard && qnxSpeed <= 0.08 && !f?.qnx_world.collided);
  const rogueBlocks = f?.qnx.rogue_blocks ?? 0;
  const respawns = f?.qnx.respawn_count ?? 0;

  let qnxChipLabel = 'ISOLATED NOMINAL';
  let qnxChipClass = 'nominal';
  if (qnxWatchdog) {
    qnxChipLabel = 'WATCHDOG AEB HOLD';
    qnxChipClass = 'warn';
  } else if (qnxSafeStop) {
    qnxChipLabel = `SAFE STOP · ${qnxDist.toFixed(1)}M`;
    qnxChipClass = 'nominal';
  } else if (rogueBlocks > 0) {
    qnxChipLabel = `EPERM BLOCKED ×${rogueBlocks}`;
    qnxChipClass = 'nominal';
  } else if (f?.qnx.aeb_active) {
    qnxChipLabel = 'AEB ENGAGED';
    qnxChipClass = 'nominal';
  }

  const procs = f?.qnx.procs;

  return (
    <>
      <div className="split-divider" />
      <div className="vs-pill">VS</div>
      <div className="hud-layer">
        {/* LEFT PANE: MONOLITHIC SINGLE-PROCESS */}
        <section className="pane-hud" aria-label="Monolithic single-process HUD">
          <div className="pane-top">
            <div className="pane-header-row">
              <div className="arch-pill mono-arch">
                <span className="arch-title">MONOLITHIC SINGLE-PROCESS</span>
                <span className="arch-sub mono">
                  aegis-mono · pid={f?.mono.pid ?? '—'} · p{f?.mono.prio ?? 9}
                </span>
              </div>
              <div className={`status-chip ${monoChipClass}`}>{monoChipLabel}</div>
            </div>

            {(monoCollided || !monoAlive || monoStalled) && (
              <div className={`outcome-banner ${monoCollided || !monoAlive ? 'fault' : 'warn'}`}>
                <AlertTriangle size={14} />
                <span>
                  {monoCollided
                    ? spec.monoFailureLabel
                    : !monoAlive
                      ? `PROCESS TERMINATED (SIGNAL ${f?.mono.last_signal ?? 9}) — ZERO BRAKE CONTROL`
                      : scenario === 'cpu_flood'
                        ? 'SHARED THREAD STARVED BY PRIO-10 CPU BURN'
                        : 'IN-PROCESS ROGUE MODULE RELEASED BRAKES'}
                </span>
              </div>
            )}
          </div>

          <div className="pane-bottom">
            <div className="speed-cluster">
              <div>
                <span className="speed-mph mono">{monoMph}</span>
                <span className="speed-unit">MPH</span>
              </div>
              <span className="speed-mps mono">{monoSpeed.toFixed(1)} m/s</span>
            </div>

            <div className="gap-brake-cluster">
              <div className="metric-mini">
                <span>OBSTACLE GAP</span>
                <strong
                  className="mono"
                  style={{ color: monoCollided ? 'var(--accent-fault)' : 'var(--text-primary)' }}
                >
                  {monoDist.toFixed(2)}m
                </strong>
              </div>
              <div className="metric-mini">
                <span>BRAKE · {Math.round(monoBrake)}%</span>
                <div className="brake-track">
                  <div className="brake-fill mono" style={{ width: `${Math.min(100, monoBrake)}%` }} />
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* RIGHT PANE: QNX 8.0 MICROKERNEL-ISOLATED */}
        <section className="pane-hud" aria-label="QNX 8.0 microkernel-isolated HUD">
          <div className="pane-top">
            <div className="pane-header-row">
              <div className="arch-pill qnx-arch">
                <span className="arch-title" style={{ color: 'var(--accent-nominal)' }}>
                  QNX 8.0 MICROKERNEL
                </span>
                <span className="arch-sub mono">4 isolated processes · MsgSend IPC</span>
              </div>
              <div className={`status-chip ${qnxChipClass}`}>{qnxChipLabel}</div>
            </div>

            <div className="ipc-strip">
              <span
                className={`ipc-node ${
                  procs && !procs.lidar.alive
                    ? 'dead'
                    : procs && procs.lidar.restarts > 0
                      ? 'respawned'
                      : ''
                }`}
              >
                LIDAR {procs?.lidar.pid ?? '—'}
                {procs && procs.lidar.restarts > 0 ? ' ↺' : ''}
              </span>
              <span className="ipc-arrow">→</span>
              <span
                className={`ipc-node ${
                  procs && !procs.planner.alive
                    ? 'dead'
                    : procs && procs.planner.restarts > 0
                      ? 'respawned'
                      : ''
                }`}
              >
                PLANNER {procs?.planner.pid ?? '—'}
                {procs && procs.planner.restarts > 0 ? ' ↺' : ''}
              </span>
              <span className="ipc-arrow">→</span>
              <span className="ipc-node">
                BRAKE p{procs?.brake.prio ?? 18}
              </span>
              <span className="ipc-arrow">|</span>
              <span className={`ipc-node ${rogueBlocks > 0 ? 'eperm' : 'untrusted'}`}>
                INFOTAIN uid=200 {rogueBlocks > 0 ? 'EPERM!' : `p${procs?.infotainment.prio ?? 10}`}
              </span>
            </div>

            {(qnxWatchdog || qnxSafeStop || rogueBlocks > 0 || respawns > 0) && (
              <div className={`outcome-banner ${qnxWatchdog ? 'warn' : 'safe'}`}>
                {rogueBlocks > 0 ? (
                  <ShieldAlert size={14} />
                ) : (
                  <ShieldCheck size={14} />
                )}
                <span>
                  {qnxWatchdog
                    ? 'WATCHDOG AEB HOLD ACTIVE (100%) WHILE GUARDIAN RESPAWNS'
                    : qnxSafeStop
                      ? `SAFE STOP AT ${qnxDist.toFixed(2)}M CLEARANCE · ${spec.qnxMechanismLabel}`
                      : rogueBlocks > 0
                        ? `EPERM REJECTED UID-200 ROGUE RELEASE (${rogueBlocks} BLOCKED)`
                        : `GUARDIAN RESPAWNED ISOLATED SERVER (#${respawns}) — BRAKES UNINTERRUPTED`}
                </span>
              </div>
            )}
          </div>

          <div className="pane-bottom">
            <div className="speed-cluster">
              <div>
                <span className="speed-mph mono">{qnxMph}</span>
                <span className="speed-unit">MPH</span>
              </div>
              <span className="speed-mps mono">{qnxSpeed.toFixed(1)} m/s</span>
            </div>

            <div className="gap-brake-cluster">
              <div className="metric-mini">
                <span>SAFE CLEARANCE</span>
                <strong
                  className="mono"
                  style={{ color: qnxSafeStop ? 'var(--accent-nominal)' : 'var(--text-primary)' }}
                >
                  {qnxDist.toFixed(2)}m
                </strong>
              </div>
              <div className="metric-mini">
                <span>AEB · {Math.round(qnxBrake)}%</span>
                <div className="brake-track">
                  <div className="brake-fill qnx" style={{ width: `${Math.min(100, qnxBrake)}%` }} />
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}
