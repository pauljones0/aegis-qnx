import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Compass, X } from 'lucide-react';

export interface JudgeTourStep {
  kicker: string;
  title: string;
  body: string[];
  /** CSS selector of the live region the step drives & spotlights */
  target: string;
}

export const JUDGE_TOUR_STEPS: JudgeTourStep[] = [
  {
    kicker: 'Architecture',
    title: 'Monolithic vs. 5-ECU QNX microkernel',
    body: [
      'Left: aegis-mono runs LiDAR, Planner, Motor, Brake & IVI in ONE address space (UID 104).',
      'Right: 5 isolated QNX 8.0 processes, each with its own MMU space, UID, fixed priority & secpol type.',
      'Kernel X-Ray is ON — every ECU card is clickable and accepts dragged fault chips.',
    ],
    target: '.split-stage',
  },
  {
    kicker: 'Compound chaos_storm',
    title: 'Monolithic crash vs. 12.76 m QNX safe stop',
    body: [
      'SHA-256 verified QEMU capture: SIGKILL LiDAR + SIGSEGV Planner + UID-200 brake & +350 N·m motor spoofs + CPU flood.',
      'Monolithic: one fault kills every ADAS role → no AEB → collision shockwave.',
      'QNX: EPERM/ESRCH denials, 35 ms watchdog AEB hold, torque cut and Guardian respawn → stops 12.76 m short.',
    ],
    target: '.split-stage',
  },
  {
    kicker: 'Packet Dissector',
    title: 'Filtered EPERM / ESRCH + C11 struct bytes',
    body: [
      'Display filter `err == EPERM || err == ESRCH` isolates every kernel-rejected spoof & SHM hijack.',
      'Selecting a row decodes the exact 40-byte aegis_*_cmd_t C11 payload with field-to-hex highlighting.',
      'Right-click any row: Follow IPC Stream, Diff Base, Copy Hex, apply PID/channel filters.',
    ],
    target: '.ws-3pane',
  },
  {
    kicker: 'Scheduler & EV Curves',
    title: 'SCHED_SPORADIC (10 → 2) & Guardian respawn',
    body: [
      'aegis-infotainment (UID 200) is a sporadic server: prio 10 for 8 ms / 50 ms, then demoted to 2.',
      'White dots mark PROCMGR_EVENT_PROCESS_DEATH respawns of LiDAR & Planner by aegis-guardian.',
      'Velocity / AEB and motor-torque curves show QNX braking to 0 while the Monolithic lane keeps speed.',
    ],
    target: '.trace-wb-body',
  },
  {
    kicker: 'AI Forensics + Policy Sandbox',
    title: 'Deterministic root cause & .secpol what-if',
    body: [
      'AI Forensics cites exact #packets for every causal step and auto-discovers ANY .kev topology.',
      'Policy Sandbox: turn off “Omit aegis/motor_write from aegis_ivi_t” to see the allow-list diff, FFI verdict and EPERM → EOK.',
      'Press “Test Policy in Live Sandbox” to replay the predicted outcome on the 3D EVs.',
    ],
    target: '.trace-wb-body',
  },
];

interface JudgeTourProps {
  step: number;
  onPrev: () => void;
  onNext: () => void;
  onExit: () => void;
  onJump: (idx: number) => void;
}

interface SpotRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export function JudgeTour({ step, onPrev, onNext, onExit, onJump }: JudgeTourProps) {
  const spec = JUDGE_TOUR_STEPS[step];
  const [rect, setRect] = useState<SpotRect | null>(null);

  // Track the live target region (layout changes as the tour drives views / splitter)
  useEffect(() => {
    let raf = 0;
    let last = '';
    const measure = () => {
      const el = document.querySelector(spec.target);
      if (el) {
        const r = el.getBoundingClientRect();
        const next = { top: r.top, left: r.left, width: r.width, height: r.height };
        const key = `${Math.round(next.top)}:${Math.round(next.left)}:${Math.round(next.width)}:${Math.round(next.height)}`;
        if (key !== last) {
          last = key;
          setRect(next);
        }
      } else if (last !== 'none') {
        last = 'none';
        setRect(null);
      }
    };
    measure();
    const iv = window.setInterval(() => {
      raf = window.requestAnimationFrame(measure);
    }, 250);
    window.addEventListener('resize', measure);
    return () => {
      window.clearInterval(iv);
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
    };
  }, [spec.target]);

  // Escape exits (capture phase + preventDefault so global hotkeys see a handled event)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onExit();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onExit]);

  const last = step >= JUDGE_TOUR_STEPS.length - 1;

  return (
    <>
      {rect && (
        <div
          className="judge-tour-spotlight"
          aria-hidden="true"
          style={{ top: rect.top + 2, left: rect.left + 2, width: Math.max(0, rect.width - 4), height: Math.max(0, rect.height - 4) }}
        />
      )}
      <div className="judge-tour-card" role="dialog" aria-modal="false" aria-label="60-second guided judge tour">
        <div className="judge-tour-head">
          <span className="judge-tour-kicker mono">
            <Compass size={14} /> Judge Tour · {spec.kicker}
          </span>
          <h3 className="judge-tour-title">{spec.title}</h3>
        </div>
        <ul className="judge-tour-body">
          {spec.body.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <div className="judge-tour-foot">
          <span className="judge-tour-step mono">
            {step + 1}/{JUDGE_TOUR_STEPS.length}
          </span>
          <div className="judge-tour-dots" role="tablist" aria-label="Tour steps">
            {JUDGE_TOUR_STEPS.map((s, i) => (
              <button
                key={s.kicker}
                type="button"
                role="tab"
                aria-selected={i === step}
                className={`judge-tour-dot ${i === step ? 'active' : i < step ? 'done' : ''}`}
                onClick={() => onJump(i)}
                aria-label={`Step ${i + 1}: ${s.kicker}`}
              />
            ))}
          </div>
          <button type="button" className="pill-btn subtle judge-tour-prev" onClick={onPrev} disabled={step === 0}>
            <ChevronLeft size={12} />
            <span>Prev</span>
          </button>
          <button type="button" className="pill-btn judge-tour-next active-pill" onClick={last ? onExit : onNext}>
            <span>{last ? 'Finish' : 'Next'}</span>
            {!last && <ChevronRight size={12} />}
          </button>
          <button type="button" className="judge-tour-exit" onClick={onExit} aria-label="Exit judge tour (Escape)" title="Exit (Esc)">
            <X size={14} />
          </button>
        </div>
      </div>
    </>
  );
}
