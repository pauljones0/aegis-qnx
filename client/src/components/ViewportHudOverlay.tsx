import { SCENARIOS } from '../data/scenarios';
import type { ScenarioId, TelemetryFrame } from '../types';

interface ViewportHudOverlayProps {
  frame: TelemetryFrame | null;
  scenario: ScenarioId;
}

function signalLabel(sig: number): string {
  if (sig === 9) return 'SIGKILL';
  if (sig === 11) return 'SIGSEGV';
  if (sig === 15) return 'SIGTERM';
  return sig > 0 ? `SIG${sig}` : 'FAULT';
}

export function ViewportHudOverlay({ frame, scenario }: ViewportHudOverlayProps) {
  const spec = SCENARIOS[scenario];

  const monoAlive = frame ? frame.mono.alive : true;
  const monoVel = frame ? frame.mono_world.speed_mps : 24.4;
  const monoMph = Math.round(monoVel * 2.23694);
  const monoDist = frame ? frame.mono_world.obstacle_dist_m.toFixed(2) : '54.00';
  const monoBrake = frame?.mono.brake_pct ?? 0;
  const monoCollided = Boolean(frame?.mono_world.collided);
  const monoStalled = frame?.mono.state === 'STALLED';
  const monoFailed = !monoAlive || monoCollided || monoStalled;

  let monoStatus = 'Cruising · Single shared process';
  let monoTone: 'nominal' | 'warn' | 'crit' = 'nominal';
  if (!frame) {
    monoStatus = 'Waiting for telemetry stream';
  } else if (!monoAlive) {
    monoStatus = `Crashed (${signalLabel(frame.mono.last_signal)}) · Braking lost`;
    monoTone = 'crit';
  } else if (monoCollided) {
    monoStatus = `Collision · ${monoDist} m clearance`;
    monoTone = 'crit';
  } else if (monoStalled) {
    monoStatus = 'Stalled on shared lock · Braking unavailable';
    monoTone = 'crit';
  } else if (frame.hazard) {
    monoStatus = `Braking ${monoBrake}% · Unprotected thread`;
    monoTone = 'warn';
  }

  const qnxVel = frame ? frame.qnx_world.speed_mps : 24.4;
  const qnxMph = Math.round(qnxVel * 2.23694);
  const qnxDistNum = frame ? frame.qnx_world.obstacle_dist_m : 54.0;
  const qnxDist = qnxDistNum.toFixed(2);
  const qnxBrake = frame?.qnx.brake_pct ?? 0;
  const qnxStopped = Boolean(frame && qnxVel < 0.25 && !frame.qnx_world.collided);
  const watchdog = Boolean(frame?.qnx.watchdog_tripped);
  const rogueBlocks = frame?.qnx.rogue_blocks ?? 0;
  const aebActive = Boolean(frame?.qnx.aeb_active);

  let qnxStatus = 'Cruising · 4 isolated processes';
  let qnxTone: 'nominal' | 'good' | 'warn' = 'nominal';
  if (!frame) {
    qnxStatus = 'Waiting for telemetry stream';
  } else if (watchdog) {
    qnxStatus = '35 ms Watchdog Hold · 100% AEB';
    qnxTone = 'warn';
  } else if (rogueBlocks > 0 && qnxStopped) {
    qnxStatus = `Safe Stop · ${qnxDist} m · EPERM blocked spoof`;
    qnxTone = 'good';
  } else if (qnxStopped) {
    qnxStatus = `Safe Stop · ${qnxDist} m clearance`;
    qnxTone = 'good';
  } else if (rogueBlocks > 0) {
    qnxStatus = `AEB Active · EPERM blocked ${rogueBlocks}× spoof`;
    qnxTone = 'good';
  } else if (aebActive) {
    qnxStatus = 'AEB Active · Contained kernel sandboxes';
    qnxTone = 'good';
  }

  let storyLine = spec.approachStory;
  let storyTone: 'nominal' | 'good' | 'warn' = 'nominal';
  if (frame) {
    if (qnxStopped && frame.fault_injected) {
      storyLine = spec.safeStopStory;
      storyTone = 'good';
    } else if (frame.fault_injected || frame.hazard) {
      storyLine = spec.faultStory;
      storyTone = watchdog ? 'warn' : 'good';
    }
  }

  return (
    <div className="viewport-hud" aria-hidden="false">
      <div className="split-divider" />

      {/* Left Viewport HUD */}
      <div className="pane-hud left">
        <div className="pane-status-head">
          <h2 className="pane-title">Monolithic Process</h2>
          <div className={`pane-sub ${monoTone}`}>
            <span className="status-dot" />
            <span>{monoStatus}</span>
          </div>
        </div>

        <div className="speed-minimal left">
          <div className="speed-value-row">
            <span className="speed-num">{monoMph}</span>
            <span className="speed-unit">mph</span>
          </div>
          <div className="speed-meta">
            {monoVel.toFixed(1)} m/s · {monoDist} m · brake {monoBrake}%
          </div>
          <div className="brake-hairline">
            <span
              className={`brake-fill ${monoFailed ? 'fail' : 'steel'}`}
              style={{ width: `${Math.min(100, monoBrake)}%` }}
            />
          </div>
        </div>
      </div>

      {/* Right Viewport HUD */}
      <div className="pane-hud right">
        <div className="pane-status-head">
          <h2 className="pane-title">QNX 8.0 Microkernel</h2>
          <div className={`pane-sub ${qnxTone}`}>
            <span className="status-dot" />
            <span>{qnxStatus}</span>
          </div>
        </div>

        <div className="speed-minimal right">
          <div className="speed-value-row">
            <span className="speed-num">{qnxMph}</span>
            <span className="speed-unit">mph</span>
          </div>
          <div className="speed-meta">
            {qnxVel.toFixed(1)} m/s · {qnxDist} m · AEB {qnxBrake}%
          </div>
          <div className="brake-hairline">
            <span
              className={`brake-fill ${watchdog ? 'amber' : 'teal'}`}
              style={{ width: `${Math.min(100, qnxBrake)}%` }}
            />
          </div>
        </div>
      </div>

      {/* Single Minimal Narrative Caption */}
      <div className="story-pill" role="status" aria-live="polite">
        <span className={`story-dot ${storyTone}`} />
        <span className="story-text">{storyLine}</span>
      </div>
    </div>
  );
}
