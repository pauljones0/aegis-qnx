import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Compass, X } from 'lucide-react';
import { JUDGE_TOUR_STEPS } from './judgeTourSteps';

export { JUDGE_TOUR_STEPS } from './judgeTourSteps';
export type { JudgeTourStep } from './judgeTourSteps';

interface JudgeTourProps {
  step: number;
  onPrev: () => void;
  onNext: () => void;
  onExit: () => void;
  onFinish?: () => void;
  onJump: (idx: number) => void;
}

interface SpotRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

function renderTourText(line: string) {
  const parts = line.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith('`') && part.endsWith('`') ? (
      <code key={idx}>{part.slice(1, -1)}</code>
    ) : (
      part
    ),
  );
}

export function JudgeTour({ step, onPrev, onNext, onExit, onJump, onFinish }: JudgeTourProps) {
  const spec = JUDGE_TOUR_STEPS[step];
  const [rect, setRect] = useState<SpotRect | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (!spec) {
      setRect(null);
      return;
    }
    const target = document.querySelector(spec.target);
    if (!target) {
      setRect(null);
      return;
    }
    const measure = () => {
      const r = target.getBoundingClientRect();
      setRect((current) => {
        const next = { top: r.top, left: r.left, width: r.width, height: r.height };
        if (
          current &&
          Math.round(current.top) === Math.round(next.top) &&
          Math.round(current.left) === Math.round(next.left) &&
          Math.round(current.width) === Math.round(next.width) &&
          Math.round(current.height) === Math.round(next.height)
        ) return current;
        return next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [spec]);

  useEffect(() => {
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cardRef.current?.focus();
    return () => returnFocus?.focus();
  }, []);

  useEffect(() => {
    titleRef.current?.focus();
  }, [step]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('.ws-context-menu, .ws-modal, .camera-menu, .ws-cli-hints, .ws-fault-overflow-menu, .xray-popover, .ws-ac-dropdown')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onExit();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onExit]);

  if (!spec) return null;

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
      <div
        ref={cardRef}
        className="judge-tour-card"
        role="dialog"
        aria-modal="false"
        aria-labelledby="judge-tour-heading"
        tabIndex={-1}
      >
        <div className="judge-tour-head">
          <span className="judge-tour-kicker mono">
            <Compass size={14} aria-hidden="true" /> Judge Tour · {spec.kicker}
          </span>
          <h2 ref={titleRef} id="judge-tour-heading" className="judge-tour-title" tabIndex={-1}>
            {spec.title}
          </h2>
        </div>
        <ul className="judge-tour-body">
          {spec.body.map((line) => (
            <li key={line}>{renderTourText(line)}</li>
          ))}
        </ul>
        <div className="judge-tour-foot">
          <span className="judge-tour-step mono" aria-live="polite">
            {step + 1}/{JUDGE_TOUR_STEPS.length}
          </span>
          <nav className="judge-tour-dots" aria-label="Tour steps">
            {JUDGE_TOUR_STEPS.map((tourStep, index) => (
              <button
                key={tourStep.kicker}
                type="button"
                aria-current={index === step ? 'step' : undefined}
                className={`judge-tour-dot ${index === step ? 'active' : index < step ? 'done' : ''}`}
                onClick={() => onJump(index)}
                aria-label={`Step ${index + 1}: ${tourStep.kicker}`}
              />
            ))}
          </nav>
          <button type="button" className="pill-btn subtle judge-tour-prev" onClick={onPrev} disabled={step === 0}>
            <ChevronLeft size={12} /><span>Prev</span>
          </button>
          <button type="button" className="pill-btn judge-tour-next active-pill" onClick={last ? (onFinish ?? onExit) : onNext}>
            <span>{last ? (onFinish ? 'Drive it' : 'Finish') : 'Next'}</span>{!last && <ChevronRight size={12} />}
          </button>
          <button type="button" className="judge-tour-exit" onClick={onExit} aria-label="Exit judge tour (Escape)" title="Exit (Esc)">
            <X size={14} />
          </button>
        </div>
      </div>
    </>
  );
}
