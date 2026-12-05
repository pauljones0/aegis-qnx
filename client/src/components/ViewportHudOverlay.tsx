import { AlertTriangle, Cpu, ShieldAlert, ShieldCheck, Skull, Zap } from 'lucide-react';
import { SCENARIOS } from '../data/scenarios';
import type { ScenarioId, TelemetryFrame, TransportMode } from '../types';

interface ViewportHudOverlayProps {
  frame: TelemetryFrame | null;
  scenario: ScenarioId;
  mode: TransportMode;
  onInjectLiveFault?: (fault: ScenarioId) => void;
}

const MPS_TO_MPH = 2.23694;
const fmtDist = (v: number) => (Math.round((v + 1e-9) * 100) / 100).toFixed(2);

export function ViewportHudOverlay({
  frame,
  scenario,
  mode,
  onInjectLiveFault,
}: ViewportHudOverlayProps) {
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
    monoChipLabel = monoAlive ? 'COLLISION · 0.00m' : `SIG ${f?.mono.last_signal ?? 9} · COLLISION`;
    monoChipClass = 'fault';
  } else if (!monoAlive) {
    monoChipLabel = `CRASHED SIG ${f?.mono.last_signal ?? 9}`;
    monoChipClass = 'fault';
  } else if (monoStalled) {
    monoChipLabel = scenario === 'cpu_flood' ? 'LOCK STALLED PRIO 10' : 'THREAD OVERRIDE';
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
    qnxChipLabel = `SAFE STOP · ${fmtDist(qnxDist)}m`;
    qnxChipClass = 'nominal';
  } else if (rogueBlocks > 0) {
    qnxChipLabel = `EPERM BLOCKED ×${rogueBlocks}`;
    qnxChipClass = 'nominal';
  } else if (f?.qnx.aeb_active) {
    qnxChipLabel = 'AEB ENGAGED';
    qnxChipClass = 'nominal';
  }

  const procs = f?.qnx.procs;
  const lidarAlive = procs ? procs.lidar.alive : true;
  const plannerAlive = procs ? procs.planner.alive : true;
  const link1Flow = lidarAlive && plannerAlive && !qnxWatchdog && (f?.tick ?? 0) > 0;
  const link2Flow = plannerAlive && !qnxWatchdog && (f?.tick ?? 0) > 0;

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
                  aegis-mono · uid={f?.mono.uid ?? 104} · p{f?.mono.prio ?? 10}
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
                        ? 'PEER PRIO-10 THREAD HELD SHARED MUTEX — STALLED'
                        : 'IN-PROCESS THREAD OVERWROTE SHARED ACTUATOR STATE'}
                </span>
              </div>
            )}
          </div>

          <div className="pane-bottom">
            <div className="speed-cluster">
              <div>
                <span className="speed-mph mono">{monoMph}</span>
                <span className="speed-unit">{monoCollided ? 'MPH · IMPACT' : 'MPH'}</span>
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
                  {fmtDist(monoDist)}m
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
                <span className="arch-sub mono">4 non-root UIDs · aegis/brake_write · MsgReply IPC</span>
              </div>
              <div className={`status-chip ${qnxChipClass}`}>{qnxChipLabel}</div>
            </div>

            <div className="ipc-strip">
              <span
                className={`ipc-node ${
                  !lidarAlive ? 'dead' : procs && procs.lidar.restarts > 0 ? 'respawned' : ''
                }`}
              >
                LIDAR u101 · {procs?.lidar.pid ?? '—'}
                {procs && procs.lidar.restarts > 0 ? ' ↺' : ''}
              </span>

              <span className={`ipc-pipe ${link1Flow ? 'flowing' : qnxWatchdog ? 'warn' : 'stalled'}`}>
                <span className="ipc-pipe-line" />
                {link1Flow && <span className="ipc-packet" />}
              </span>

              <span
                className={`ipc-node ${
                  !plannerAlive ? 'dead' : procs && procs.planner.restarts > 0 ? 'respawned' : ''
                }`}
              >
                PLANNER u102 ✓ · {procs?.planner.pid ?? '—'}
                {procs && procs.planner.restarts > 0 ? ' ↺' : ''}
              </span>

              <span className={`ipc-pipe ${link2Flow ? 'flowing' : qnxWatchdog ? 'warn' : 'stalled'}`}>
                <span className="ipc-pipe-line" />
                {link2Flow && <span className="ipc-packet" />}
              </span>

              <span className="ipc-node">BRAKE u103 p{procs?.brake.prio ?? 18}</span>

              <span className="ipc-arrow">|</span>
              <span className={`ipc-node ${rogueBlocks > 0 ? 'eperm' : 'untrusted'}`}>
                INFO u200 {rogueBlocks > 0 ? 'EPERM!' : `p${procs?.infotainment.prio ?? 10}`}
              </span>
            </div>

            {mode === 'live' && onInjectLiveFault && (
              <div className="live-sandbox-row" role="group" aria-label="Live QEMU fault stack injector">
                <span className="sandbox-label mono">STACK LIVE FAULT:</span>
                <button
                  type="button"
                  className="sandbox-btn"
                  onClick={() => onInjectLiveFault('kill_lidar')}
                >
                  <Skull size={11} /> +SIGKILL LiDAR
                </button>
                <button
                  type="button"
                  className="sandbox-btn"
                  onClick={() => onInjectLiveFault('segv_planner')}
                >
                  <Zap size={11} /> +SIGSEGV Planner
                </button>
                <button
                  type="button"
                  className="sandbox-btn"
                  onClick={() => onInjectLiveFault('cpu_flood')}
                >
                  <Cpu size={11} /> +CPU Flood
                </button>
                <button
                  type="button"
                  className="sandbox-btn"
                  onClick={() => onInjectLiveFault('rogue_brake')}
                >
                  <ShieldAlert size={11} /> +Rogue Brake
                </button>
              </div>
            )}

            {(qnxWatchdog || qnxSafeStop || rogueBlocks > 0 || respawns > 0) && (
              <div className={`outcome-banner ${qnxWatchdog ? 'warn' : 'safe'}`}>
                {rogueBlocks > 0 ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}
                <span>
                  {qnxWatchdog
                    ? '35ms KERNEL WATCHDOG AEB HOLD ACTIVE (100%) — ZERO DROPPED BRAKING'
                    : qnxSafeStop
                      ? `SAFE STOP AT ${fmtDist(qnxDist)}m CLEARANCE · ${spec.qnxMechanismLabel}`
                      : rogueBlocks > 0
                        ? `KERNEL ABILITY 'aegis/brake_write' BLOCKED UID-200 (${rogueBlocks} EPERM)`
                        : `PROCMGR_EVENT GUARDIAN RESPAWNED ISOLATED SERVER (#${respawns})`}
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
                  {fmtDist(qnxDist)}m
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
