import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileCheck2,
  Pause,
  Play,
  RotateCcw,
  Shield,
  Zap,
} from 'lucide-react';
import { EvidenceDrawer } from './components/EvidenceDrawer';
import { SplitFsdCanvas } from './components/SplitFsdCanvas';
import { TelemetryDock } from './components/TelemetryDock';
import { ViewportHudOverlay } from './components/ViewportHudOverlay';
import { SCENARIOS, SCENARIO_ORDER } from './data/scenarios';
import type {
  CaptureChecksum,
  EvidenceData,
  ScenarioId,
  TelemetryEvent,
  TelemetryFrame,
  TransportMode,
} from './types';

function parseShaSumsText(text: string): CaptureChecksum[] {
  const list: CaptureChecksum[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([a-f0-9]{64})\s+(.+)$/i);
    if (m) {
      list.push({ file: m[2].trim(), sha256: m[1].toLowerCase(), verified: true });
    }
  }
  return list;
}

function parseEvidenceFromMarkdown(raw: string, sums: CaptureChecksum[]): EvidenceData {
  const extractFence = (heading: string) => {
    const idx = raw.indexOf(heading);
    if (idx === -1) return '';
    const m = raw.slice(idx).match(/```text\r?\n([\s\S]*?)```/);
    return m ? m[1].trim() : '';
  };
  return {
    uname: extractFence('## Guest Environment & Serial Devices'),
    pidin: extractFence('## Real Guest `pidin` Snapshot'),
    abilities: extractFence('## Real Guest Process Abilities'),
    slog2info: extractFence('## Real Guest `slog2info` Tail'),
    checksums: sums,
  };
}

function getInitialQuery() {
  const sp = new URLSearchParams(window.location.search);
  const s = sp.get('scenario') as ScenarioId | null;
  const scenario: ScenarioId = s && SCENARIO_ORDER.includes(s) ? s : 'chaos_storm';
  const tickParam = sp.get('tick');
  const initialTick = tickParam ? Math.max(0, Number(tickParam) || 0) : null;
  const paused = sp.get('paused') === '1';
  const evidence = sp.get('evidence') === '1';
  return { scenario, initialTick, paused, evidence };
}

export function App() {
  const initial = useMemo(getInitialQuery, []);
  const [mode, setMode] = useState<TransportMode>('replay');
  const [scenario, setScenario] = useState<ScenarioId>(initial.scenario);
  const [frames, setFrames] = useState<TelemetryFrame[]>([]);
  const [cursor, setCursor] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(!initial.paused);
  const [speedMult, setSpeedMult] = useState<0.5 | 1>(1);
  const [evidenceOpen, setEvidenceOpen] = useState<boolean>(initial.evidence);
  const [evidence, setEvidence] = useState<EvidenceData | null>(null);
  const [qemuConnected, setQemuConnected] = useState<boolean>(false);
  const [liveStatus, setLiveStatus] = useState<string>('');
  const [liveManualArmed, setLiveManualArmed] = useState<boolean>(false);
  const [liveRunning, setLiveRunning] = useState<boolean>(false);

  const wsRef = useRef<WebSocket | null>(null);
  const appliedInitialTickRef = useRef<boolean>(false);

  useEffect(() => {
    let alive = true;
    const checkHealth = async () => {
      try {
        const res = await fetch('/api/health');
        if (!res.ok) return;
        const data = await res.json();
        if (alive) {
          setQemuConnected(Boolean(data.qemuConnected));
        }
      } catch {
        if (alive) setQemuConnected(false);
      }
    };
    void checkHealth();
    const timer = window.setInterval(checkHealth, 3500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/evidence');
        if (res.ok) {
          const data = (await res.json()) as EvidenceData;
          if (!cancelled) {
            setEvidence(data);
            return;
          }
        }
      } catch {
        // Static build fallback
      }
      try {
        const [mdRes, sumRes] = await Promise.all([
          fetch('/data/SPIKE_LOG.md'),
          fetch('/data/SHA256SUMS'),
        ]);
        if (mdRes.ok && sumRes.ok) {
          const [mdText, sumText] = await Promise.all([mdRes.text(), sumRes.text()]);
          if (!cancelled) {
            setEvidence(parseEvidenceFromMarkdown(mdText, parseShaSumsText(sumText)));
          }
        }
      } catch {
        // Ignore if unavailable
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (mode !== 'replay') return;
    let cancelled = false;

    const loadScenario = async () => {
      let loadedFrames: TelemetryFrame[] = [];
      try {
        const res = await fetch(`/api/captures/${scenario}`);
        if (res.ok) {
          const data = await res.json();
          loadedFrames = data.frames ?? [];
        }
      } catch {
        // Fallback to static /data/
      }

      if (loadedFrames.length === 0) {
        try {
          const res = await fetch(`/data/${scenario}.jsonl`);
          if (res.ok) {
            const text = await res.text();
            loadedFrames = text
              .split(/\r?\n/)
              .filter(Boolean)
              .map((l) => JSON.parse(l) as TelemetryFrame);
          }
        } catch {
          // Handled via empty state
        }
      }

      if (cancelled) return;
      setFrames(loadedFrames);
      if (!appliedInitialTickRef.current && initial.initialTick !== null && loadedFrames.length > 0) {
        appliedInitialTickRef.current = true;
        const foundIdx = loadedFrames.findIndex((f) => f.tick >= initial.initialTick!);
        setCursor(foundIdx >= 0 ? foundIdx : loadedFrames.length - 1);
      } else {
        setCursor(0);
        setPlaying(!initial.paused);
      }
    };

    void loadScenario();
    return () => {
      cancelled = true;
    };
  }, [mode, scenario, initial.initialTick, initial.paused]);

  useEffect(() => {
    if (mode !== 'replay' || !playing || frames.length <= 1) return;
    const intervalMs = speedMult === 0.5 ? 100 : 50;
    const id = window.setInterval(() => {
      setCursor((prev) => {
        if (prev >= frames.length - 1) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [mode, playing, frames.length, speedMult]);

  const startLiveRun = useCallback((targetScenario: ScenarioId, autoFault: boolean) => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setFrames([]);
    setCursor(0);
    setLiveManualArmed(!autoFault);
    setLiveRunning(true);
    setLiveStatus('Connecting to host bridge...');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    wsRef.current = ws;

    ws.onopen = () => {
      setLiveStatus('Streaming live QNX 8.0 QEMU...');
      ws.send(JSON.stringify({ type: 'start', scenario: targetScenario, autoFault }));
      setPlaying(true);
    };

    ws.onmessage = (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'status') {
        if (msg.phase === 'booting') {
          setLiveStatus(msg.message);
        } else if (msg.phase === 'running') {
          setLiveStatus(`LIVE QNX 8.0 · ${SCENARIOS[targetScenario].shortLabel}`);
          setQemuConnected(true);
        }
      } else if (msg.type === 'frame' && msg.frame) {
        setFrames((prev) => {
          const next = [...prev, msg.frame as TelemetryFrame];
          setCursor(next.length - 1);
          return next;
        });
      } else if (msg.type === 'complete') {
        setPlaying(false);
        setLiveManualArmed(false);
        setLiveRunning(false);
        setLiveStatus(`Live QNX complete (${msg.ticks} ticks)`);
      } else if (msg.type === 'error') {
        setPlaying(false);
        setLiveManualArmed(false);
        setLiveRunning(false);
        setLiveStatus(`Bridge error: ${msg.message}`);
      }
    };

    ws.onerror = () => {
      setLiveRunning(false);
      setLiveStatus('WebSocket bridge unavailable (use Verified Replay)');
    };
  }, []);

  useEffect(() => {
    return () => {
      if (wsRef.current) {
        wsRef.current.close();
      }
    };
  }, []);

  const handleModeChange = (nextMode: TransportMode) => {
    if (nextMode === mode) return;
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setMode(nextMode);
    if (nextMode === 'live') {
      startLiveRun(scenario, true);
    } else {
      setLiveRunning(false);
      setLiveStatus('');
      setPlaying(true);
    }
  };

  const handleScenarioClick = (nextScenario: ScenarioId) => {
    setScenario(nextScenario);
    if (mode === 'live') {
      startLiveRun(nextScenario, true);
    }
  };

  const handleInjectLiveFault = (fault: ScenarioId) => {
    if (mode !== 'live') return;
    if (liveRunning && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'chaos', fault }));
    } else {
      startLiveRun(fault, true);
    }
  };

  const handleTriggerFault = () => {
    if (mode === 'live') {
      if (liveManualArmed && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'chaos', fault: scenario }));
        setLiveManualArmed(false);
      } else {
        startLiveRun(scenario, false);
      }
      return;
    }
    const idx = Math.max(0, frames.findIndex((f) => f.tick >= 21));
    setCursor(idx);
    setPlaying(true);
  };

  const handleReset = () => {
    if (mode === 'live') {
      startLiveRun(scenario, true);
      return;
    }
    setCursor(0);
    setPlaying(true);
  };

  const currentFrame = frames[cursor] ?? frames[frames.length - 1] ?? null;

  const eventsUpToTick = useMemo(() => {
    const out: TelemetryEvent[] = [];
    for (let i = 0; i <= Math.min(cursor, frames.length - 1); i += 1) {
      const f = frames[i];
      if (f?.events?.length) {
        out.push(...f.events);
      }
    }
    return out;
  }, [frames, cursor]);

  return (
    <div className="cockpit-shell">
      <header className="top-bar">
        <div className="brand-group">
          <div className="brand-mark">
            <Shield size={16} />
          </div>
          <div className="brand-title">
            <strong>AegisQNX</strong>
            <span className={`brand-badge ${mode === 'live' ? 'live-status' : 'replay-only'}`}>
              {mode === 'live' ? liveStatus || 'LIVE QNX 8.0' : 'QNX 8.0 · ISO 26262 FFI'}
            </span>
          </div>
        </div>

        <div className="mode-switch" role="group" aria-label="Telemetry source mode">
          <button
            type="button"
            className={`mode-btn ${mode === 'replay' ? 'active' : ''}`}
            onClick={() => handleModeChange('replay')}
          >
            <span className="mode-dot replay" />
            Verified Replay
          </button>
          <button
            type="button"
            className={`mode-btn ${mode === 'live' ? 'active' : ''}`}
            onClick={() => handleModeChange('live')}
          >
            <span className={`mode-dot live ${qemuConnected ? 'connected' : ''}`} />
            Live QNX QEMU
          </button>
        </div>

        <div className="scenario-pills" role="group" aria-label="Fault scenario selector">
          {SCENARIO_ORDER.map((id) => (
            <button
              key={id}
              type="button"
              className={`scenario-pill ${scenario === id ? 'active' : ''} ${
                id === 'chaos_storm' ? 'storm' : ''
              }`}
              onClick={() => handleScenarioClick(id)}
            >
              {SCENARIOS[id].shortLabel}
            </button>
          ))}
        </div>

        <div className="controls-group">
          {mode === 'replay' && (
            <>
              <button type="button" className="ctrl-btn" onClick={() => setPlaying((p) => !p)}>
                {playing ? <Pause size={13} /> : <Play size={13} />}
                {playing ? 'Pause' : 'Play'}
              </button>
              <button
                type="button"
                className="ctrl-btn mono"
                onClick={() => setSpeedMult((s) => (s === 1 ? 0.5 : 1))}
              >
                {speedMult}x
              </button>
            </>
          )}
          <button type="button" className="ctrl-btn" onClick={handleReset}>
            <RotateCcw size={13} />
            Reset
          </button>
          <button type="button" className="ctrl-btn danger" onClick={handleTriggerFault}>
            <Zap size={13} />
            {mode === 'live' && liveManualArmed ? 'Inject Now' : 'Fault View'}
          </button>
          <button type="button" className="ctrl-btn proof" onClick={() => setEvidenceOpen(true)}>
            <FileCheck2 size={13} />
            Evidence
          </button>
        </div>
      </header>

      <main className="split-stage">
        <SplitFsdCanvas frame={currentFrame} />
        <ViewportHudOverlay
          frame={currentFrame}
          scenario={scenario}
          mode={mode}
          onInjectLiveFault={handleInjectLiveFault}
        />
      </main>

      <TelemetryDock
        frames={frames}
        frame={currentFrame}
        currentIndex={cursor}
        eventsUpToTick={eventsUpToTick}
        onSeek={(idx) => {
          setPlaying(false);
          setCursor(idx);
        }}
      />

      <EvidenceDrawer
        open={evidenceOpen}
        evidence={evidence}
        onClose={() => setEvidenceOpen(false)}
      />
    </div>
  );
}

export default App;
