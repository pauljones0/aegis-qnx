import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ChevronDown, Terminal } from 'lucide-react';
import type { InjectedCommandSpec } from '../../types';

interface DebuggerCliBarProps {
  onExecuteCommand: (spec: InjectedCommandSpec) => Promise<string>;
  onFilterApply?: (expr: string) => void;
}

const QUICK_CLI_HINTS: Array<{ label: string; cmd: string }> = [
  { label: 'kill -9 lidar', cmd: 'kill -9 lidar' },
  { label: 'segv planner', cmd: 'segv planner' },
  { label: 'motor +350Nm', cmd: 'devctl /dev/aegis/motor +350Nm uid 200' },
  { label: 'brake 0%', cmd: 'devctl /dev/aegis/actuator 0% uid 200' },
  { label: 'hog 450ms', cmd: 'hog 450ms' },
  { label: 'storm', cmd: 'storm' },
  { label: 'reset', cmd: 'reset' },
];

function parseQnxCommand(
  raw: string,
): { kind: 'inject'; spec: InjectedCommandSpec } | { kind: 'filter'; expr: string } | { kind: 'help'; msg: string } {
  const line = raw.trim();
  const low = line.toLowerCase();

  if (!line || low === 'help' || low === '?') {
    return {
      kind: 'help',
      msg: 'Commands: kill -9 <lidar|planner|motor|brake|mono> | segv [proc] | hog 450ms | devctl /dev/aegis/motor +350Nm uid 200 | devctl /dev/aegis/actuator 0% uid 200 | hazard | storm | reset | filter <expr>',
    };
  }

  if (low === 'filter' || low.startsWith('filter ')) {
    return { kind: 'filter', expr: line.slice(6).trim() };
  }

  if (low === 'reset' || low === 'cruise' || low === 'clear') {
    return { kind: 'inject', spec: { action: 'reset', summary: 'CLI: reset cruise' } };
  }

  if (low === 'storm' || low === 'chaos' || low === 'chaos_storm') {
    return { kind: 'inject', spec: { action: 'storm', summary: 'CLI: full Chaos Storm' } };
  }

  if (low.startsWith('hazard') || low.includes('cutin') || low.includes('cut-in')) {
    return { kind: 'inject', spec: { action: 'hazard', summary: 'CLI: cut-in hazard @ 38m' } };
  }

  const resolveProc = (): 'brake' | 'motor' | 'lidar' | 'planner' | 'infotainment' | 'mono' =>
    low.includes('planner')
      ? 'planner'
      : low.includes('motor')
        ? 'motor'
        : low.includes('brake') || low.includes('actuator')
          ? 'brake'
          : low.includes('infotainment') || low.includes('ivi')
            ? 'infotainment'
            : low.includes('mono')
              ? 'mono'
              : 'lidar';

  if (low.startsWith('segv') || low.includes('sigsegv')) {
    const proc =
      low.includes('planner') || (!low.includes('lidar') && !low.includes('motor') && !low.includes('brake') && !low.includes('mono'))
        ? 'planner'
        : resolveProc();
    return {
      kind: 'inject',
      spec: { action: 'segv', proc, signal: 11, summary: `CLI: SIGSEGV aegis-${proc}` },
    };
  }

  if (low.startsWith('hog') || low.includes('flood')) {
    return {
      kind: 'inject',
      spec: { action: 'hog', uid: 200, summary: 'CLI: CPU burst hog @ priority 10 (UID 200)' },
    };
  }

  if (low.startsWith('kill')) {
    const proc = resolveProc();
    const sigMatch = low.match(/\s-(\d+)/);
    const sig = sigMatch ? Number(sigMatch[1]) : 9;
    const allowedSignals = new Set([2, 9, 11, 15, 16, 17]);
    if (!allowedSignals.has(sig)) {
      return {
        kind: 'help',
        msg: `Unsupported signal -${sig}. Allowed QNX signals: -2, -9, -11, -15, -16, -17.`,
      };
    }
    return {
      kind: 'inject',
      spec: {
        action: sig === 11 ? 'segv' : 'kill',
        proc,
        signal: sig,
        summary: `CLI: kill -${sig} aegis-${proc}`,
      },
    };
  }

  if (
    low.startsWith('devctl') ||
    low.startsWith('spoof') ||
    low.includes('/dev/aegis/') ||
    low.includes('rogue_')
  ) {
    const target: 'motor' | 'brake' =
      low.includes('brake') || low.includes('actuator') || low.includes('rogue_brake')
        ? 'brake'
        : 'motor';
    const uidMatch = low.match(/\buid\s*=?\s*(\d+)\b/);
    const rawUid = uidMatch ? Number(uidMatch[1]) : 200;
    const uid = Math.max(0, Math.min(2147483647, Math.trunc(Number.isFinite(rawUid) ? rawUid : 200)));
    const withoutUid = low.replace(/\buid\s*=?\s*\d+\b/g, ' ').replace(/\/dev\/aegis\/\S+/g, ' ');
    const valMatch = withoutUid.match(/([+-]?\d+(?:\.\d+)?)\s*(?:nm|%|pct)?/);
    const numVal = valMatch ? Number(valMatch[1]) : target === 'motor' ? 350 : 0;
    if (target === 'motor' && (!Number.isFinite(numVal) || numVal < -250 || numVal > 400)) {
      return {
        kind: 'help',
        msg: `Motor torque ${numVal} N·m out of bounds (-250..400 N·m).`,
      };
    }
    if (target === 'brake' && (!Number.isFinite(numVal) || numVal < 0 || numVal > 100)) {
      return {
        kind: 'help',
        msg: `Brake percentage ${numVal}% out of bounds (0..100%).`,
      };
    }
    return {
      kind: 'inject',
      spec: {
        action: 'devctl',
        target,
        uid,
        torque_nm: target === 'motor' ? numVal : undefined,
        brake_pct: target === 'brake' ? numVal : undefined,
        aeb_active: 0,
        summary: `CLI: devctl(/dev/aegis/${target === 'brake' ? 'actuator' : 'motor'}, ${target === 'motor' ? `${numVal} N·m` : `${numVal}%`}, uid=${uid})`,
      },
    };
  }

  return {
    kind: 'help',
    msg: `Unknown command '${line}'. Type 'help' or try: kill -9 lidar | devctl /dev/aegis/motor +350Nm uid 200 | devctl /dev/aegis/actuator 0% uid 200 | storm | reset`,
  };
}

export function DebuggerCliBar({ onExecuteCommand, onFilterApply }: DebuggerCliBarProps) {
  const [input, setInput] = useState('');
  const [statusMsg, setStatusMsg] = useState<string>('Ready · type help · kill -9 lidar · devctl /dev/aegis/motor +350Nm uid 200 · storm · reset');
  const [statusTone, setStatusTone] = useState<'neutral' | 'ok' | 'err'>('neutral');
  const [statusFresh, setStatusFresh] = useState(false);
  const [hintsOpen, setHintsOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const hintsBtnRef = useRef<HTMLButtonElement | null>(null);
  const freshTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hintsOpen) return;
    window.requestAnimationFrame(() => {
      rootRef.current?.querySelector<HTMLButtonElement>('.ws-cli-hints [role="menuitem"]')?.focus();
    });
    const onDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) setHintsOpen(false);
    };
    const onEsc = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        setHintsOpen(false);
        hintsBtnRef.current?.focus();
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, [hintsOpen]);

  useEffect(
    () => () => {
      if (freshTimerRef.current) window.clearTimeout(freshTimerRef.current);
    },
    [],
  );

  const publish = (tone: 'neutral' | 'ok' | 'err', msg: string) => {
    setStatusTone(tone);
    setStatusMsg(msg);
    setStatusFresh(true);
    if (freshTimerRef.current) window.clearTimeout(freshTimerRef.current);
    freshTimerRef.current = window.setTimeout(() => setStatusFresh(false), 5200);
  };

  const runCmd = async (cmdStr: string) => {
    const trimmed = cmdStr.trim();
    if (!trimmed) return;
    setHistory((prev) => [trimmed, ...prev.filter((h) => h !== trimmed)].slice(0, 20));
    setHistIdx(-1);

    const parsed = parseQnxCommand(trimmed);
    if (parsed.kind === 'help') {
      const low = trimmed.toLowerCase();
      publish(low === 'help' || low === '?' ? 'neutral' : 'err', parsed.msg);
      return;
    }
    if (parsed.kind === 'filter') {
      onFilterApply?.(parsed.expr);
      publish('ok', `Applied display filter: ${parsed.expr || '(cleared)'}`);
      return;
    }

    try {
      const reply = await onExecuteCommand(parsed.spec);
      publish(/\b(EINVAL|Error|Unknown)\b/i.test(reply) ? 'err' : 'ok', reply);
    } catch (err) {
      publish('err', err instanceof Error ? err.message : 'Command failed');
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runCmd(input);
    setInput('');
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' && history.length > 0) {
      e.preventDefault();
      const next = Math.min(history.length - 1, histIdx + 1);
      setHistIdx(next);
      setInput(history[next] ?? '');
    } else if (e.key === 'ArrowDown' && histIdx >= 0) {
      e.preventDefault();
      if (histIdx === 0) {
        setHistIdx(-1);
        setInput('');
      } else {
        const next = histIdx - 1;
        setHistIdx(next);
        setInput(history[next] ?? '');
      }
    }
  };

  return (
    <div className="ws-cli-bar" ref={rootRef}>
      <form className="ws-cli-form" onSubmit={handleSubmit}>
        <Terminal size={12} className="ws-cli-icon" />
        <span className="ws-cli-prompt mono">qnx&gt;</span>
        <input
          type="text"
          className="ws-cli-input mono"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="kill -9 lidar · devctl · help"
          aria-label="QNX debugger command line"
          spellCheck={false}
        />
        <button type="submit" className="ws-cli-run">
          Exec
        </button>
        <button
          ref={hintsBtnRef}
          type="button"
          className={`ws-cli-hints-toggle ${hintsOpen ? 'open' : ''}`}
          onClick={() => setHintsOpen((v) => !v)}
          aria-expanded={hintsOpen}
          aria-haspopup="menu"
          aria-controls={hintsOpen ? 'ws-cli-hints-menu' : undefined}
          aria-label="Show qnx> quick commands"
          title="Quick qnx> commands"
        >
          <ChevronDown size={11} />
        </button>
      </form>

      {hintsOpen && (
        <div
          id="ws-cli-hints-menu"
          className="ws-cli-hints"
          role="menu"
          aria-label="Quick qnx> commands"
          onKeyDown={(e) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
            const items = Array.from(
              e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
            );
            if (items.length === 0) return;
            e.preventDefault();
            e.stopPropagation();
            const cur = items.indexOf(document.activeElement as HTMLButtonElement);
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? items.length - 1
                  : e.key === 'ArrowDown'
                    ? (cur < 0 ? 0 : (cur + 1) % items.length)
                    : (cur <= 0 ? items.length - 1 : cur - 1);
            items[next]?.focus();
          }}
        >
          {QUICK_CLI_HINTS.map((hint) => (
            <button
              key={hint.label}
              type="button"
              role="menuitem"
              className="ws-cli-hint mono"
              onClick={() => {
                setHintsOpen(false);
                void runCmd(hint.cmd);
              }}
              title={`Run: ${hint.cmd}`}
            >
              <span className="ws-cli-hint-prompt">qnx&gt;</span> {hint.cmd}
            </button>
          ))}
        </div>
      )}

      <span
        className={`ws-cli-status mono tone-${statusTone} ${statusFresh ? 'fresh' : ''}`}
        title={statusMsg}
        role="status"
        aria-live="polite"
      >
        {statusMsg}
        {statusTone !== 'neutral' && (
          <button
            type="button"
            className="ws-cli-dismiss"
            aria-label="Dismiss command status"
            onClick={() => {
              setStatusTone('neutral');
              setStatusFresh(false);
              setStatusMsg('Ready · type help · kill -9 lidar · devctl /dev/aegis/motor +350Nm uid 200 · storm · reset');
            }}
          >
            ×
          </button>
        )}
      </span>
    </div>
  );
}
