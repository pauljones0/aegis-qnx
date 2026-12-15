import { useEffect, useRef, useState } from 'react';
import type { FaultChipId, TelemetryFrame } from '../types';

/**
 * Drive mode HUD: the visitor drives BOTH cars with the same keys. After a short warm-up a random
 * software fault hits. The single-process car loses its one program (your inputs stop reaching the
 * wheels); the QNX car loses only one isolated part, so you keep control and its watchdogs help.
 */
const FAULTS: Array<{ id: FaultChipId; name: string; left: string; right: string }> = [
  {
    id: 'kill_lidar',
    name: 'LiDAR process killed',
    left: 'The whole program died with it: your steering and brakes stop responding.',
    right: 'Only LiDAR died. QNX cut torque and braked; you can still steer while it restarts.',
  },
  {
    id: 'segv_planner',
    name: 'Planner crashed (memory fault)',
    left: 'One bad pointer took down everything: the car is coasting with no driver input.',
    right: 'The MMU fenced the crash in. Watchdog braking kicks in and you keep the wheel.',
  },
  {
    id: 'rogue_motor',
    name: 'Hacked infotainment floors the motor',
    left: 'Same program, same permissions: it accepts +350 N·m and ignores your brake.',
    right: 'Infotainment has no key to the motor. The write is refused, so you stay in charge.',
  },
  {
    id: 'cpu_flood',
    name: 'Infotainment hogs the CPU',
    left: 'Everything shares one lock: steering and braking freeze behind the hog.',
    right: 'Fixed priorities keep brakes and steering on time. Your inputs still land.',
  },
];

const WARMUP_SEC = 8;
const TICK_SEC = 0.05;
const mph = (mps: number) => Math.round(mps * 2.23694);

interface Props {
  frame: TelemetryFrame | null;
  driveMode: boolean;
  driving: boolean;
  onStart: () => void;
  onFault: (fault: FaultChipId, label: string) => void;
}

export function DriveChallengeHud({ frame, driveMode, driving, onStart, onFault }: Props) {
  const startTick = useRef<number | null>(null);
  const faultTick = useRef<number | null>(null);
  const [fault, setFault] = useState<(typeof FAULTS)[number] | null>(null);
  const tick = frame?.tick ?? 0;

  useEffect(() => {
    if (!driveMode || !frame) return;
    if (startTick.current === null && driving) startTick.current = tick;
    const st = startTick.current;
    if (st === null || faultTick.current !== null) return;
    if (frame.mono_world.collided || frame.qnx_world.collided) return;
    if ((tick - st) * TICK_SEC >= WARMUP_SEC) {
      const pick = FAULTS[Math.floor(Math.random() * FAULTS.length)];
      faultTick.current = tick;
      setFault(pick);
      onFault(pick.id, `Drive mode fault: ${pick.name}`);
    }
  }, [driveMode, driving, frame, tick, onFault]);

  if (!driveMode) {
    return (
      <div className="drive-hud drive-hud-prompt" role="note">
        <button type="button" className="drive-start-btn" onClick={onStart}>
          Take the wheel
        </button>
        <span className="drive-prompt-text">
          Press <kbd>W</kbd>/<kbd>↑</kbd> to drive. You steer <b>both</b> cars at once, then a software fault hits mid-traffic.
        </span>
      </div>
    );
  }

  const st = startTick.current;
  const monoCrash = Boolean(frame?.mono_world.collided);
  const qnxCrash = Boolean(frame?.qnx_world.collided);
  const monoSpeed = frame?.mono_world.speed_mps ?? 0;
  const qnxSpeed = frame?.qnx_world.speed_mps ?? 0;

  if (!fault) {
    if (monoCrash || qnxCrash) {
      return (
        <div className="drive-hud tone-crit" role="status" aria-live="polite">
          <b>You crashed before the fault even hit.</b> Traffic counts.
          <button type="button" className="drive-start-btn" onClick={onStart}>Drive again</button>
        </div>
      );
    }
    const left = st === null ? WARMUP_SEC : Math.max(0, WARMUP_SEC - (tick - st) * TICK_SEC);
    return (
      <div className="drive-hud" role="status" aria-live="polite">
        <span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or arrows. Weave through traffic.</span>
        <b className="drive-count">{st === null ? 'Press W to go' : `Software fault in ${left.toFixed(1)} s`}</b>
      </div>
    );
  }

  const since = faultTick.current === null ? 0 : (tick - faultTick.current) * TICK_SEC;
  const settled = (monoCrash || monoSpeed < 0.3 || since > 9) && (qnxCrash || qnxSpeed < 0.3 || since > 9);
  if (settled && since > 1.5) {
    return (
      <div className={`drive-hud drive-result ${qnxCrash ? 'tone-crit' : 'tone-good'}`} role="status" aria-live="polite">
        <div className="drive-result-row">
          <span className="drive-car">Single-process car</span>
          <b className={monoCrash ? 'crit' : 'good'}>{monoCrash ? 'CRASHED: controls were gone' : monoSpeed < 0.3 ? 'Stopped' : `Still rolling, ${mph(monoSpeed)} mph`}</b>
        </div>
        <div className="drive-result-row">
          <span className="drive-car">QNX car</span>
          <b className={qnxCrash ? 'crit' : 'good'}>{qnxCrash ? 'CRASHED: too fast or too close. Try braking or swerving' : qnxSpeed < 0.3 ? 'SAVED: stopped safely' : `SAVED: still driving, ${mph(qnxSpeed)} mph`}</b>
        </div>
        <button type="button" className="drive-start-btn" onClick={onStart}>Drive again</button>
      </div>
    );
  }
  return (
    <>
      <div className="drive-hud drive-side left tone-crit" role="alert">
        <b className="drive-fault-name">FAULT: {fault.name}</b>
        <span>{fault.left}</span>
      </div>
      <div className="drive-hud drive-side right tone-good" role="status">
        <b className="drive-fault-name ok">Same fault, isolated</b>
        <span>{fault.right} <b>Save it!</b></span>
      </div>
    </>
  );
}
