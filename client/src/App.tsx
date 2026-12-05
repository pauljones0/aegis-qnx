import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  Gauge,
  Layers,
  Moon,
  Pause,
  Play,
  RotateCcw,
  Shield,
  Sun,
  Terminal,
} from 'lucide-react';
import { KernelXrayOverlay } from './components/KernelXrayOverlay';
import { SplitFsdCanvas } from './components/SplitFsdCanvas';
import { ViewportHudOverlay } from './components/ViewportHudOverlay';
import {
  QnxKernelTraceWorkbench,
  type TraceLayoutMode,
  type TraceViewId,
} from './components/trace/QnxKernelTraceWorkbench';
import { dissectQnxTrace, findBestPacketForTick } from './data/qnxDissector';
import { SCENARIOS, SCENARIO_ORDER } from './data/scenarios';
import { CAMERA_PRESETS, type CameraPreset } from './scene/fsdScene';
import type { StudioTheme } from './scene/studioRenderer';
import type {
  CaptureChecksum,
  EvidenceData,
  ScenarioId,
  TelemetryEvent,
  TelemetryFrame,
  TransportMode,
} from './types';

const CAMERA_ORDER: CameraPreset[] = ['chase', 'topdown', 'side', 'studio'];
const SPEED_ORDER: Array<0.25 | 0.5 | 1> = [1, 0.5, 0.25];
const TRACE_VIEWS: TraceViewId[] = ['packets', 'flow', 'sched', 'proof'];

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
  const evidenceFlag = sp.get('evidence') === '1';
  const traceFlag = sp.get('trace') === '1';
  const traceOpen = evidenceFlag || traceFlag;
  const tvParam = sp.get('traceView') as TraceViewId | null;
  const traceView: TraceViewId = tvParam && TRACE_VIEWS.includes(tvParam) ? tvParam : 'packets';
  const tlParam = sp.get('traceLayout');
  const traceLayout: TraceLayoutMode =
    tlParam === 'full' ? 'full' : tlParam === 'split' ? 'split' : evidenceFlag ? 'full' : 'split';
  const filter = sp.get('filter') ?? '';
  const xray = sp.get('xray') === '1';
  const camParam = sp.get('camera') as CameraPreset | null;
  const camera: CameraPreset = camParam && CAMERA_ORDER.includes(camParam) ? camParam : 'chase';
  const themeParam = sp.get('theme');
  const theme: StudioTheme = themeParam === 'light' ? 'light' : 'dark';
  const slowmo = sp.get('slowmo') !== '0';
  return { scenario, initialTick, paused, traceOpen, traceView, traceLayout, filter, xray, camera, theme, slowmo };
}

export function App() {
  const initial = useMemo(getInitialQuery, []);
  const [mode, setMode] = useState<TransportMode>('replay');
  const [scenario, setScenario] = useState<ScenarioId>(initial.scenario);
  const [frames, setFrames] = useState<TelemetryFrame[]>([]);
  const [cursor, setCursor] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(!initial.paused);
  const [speedMult, setSpeedMult] = useState<0.25 | 0.5 | 1>(1);
  const [autoSlowMo, setAutoSlowMo] = useState<boolean>(initial.slowmo);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>(initial.camera);
  const [cameraMenuOpen, setCameraMenuOpen] = useState<boolean>(false);
  const [xrayOpen, setXrayOpen] = useState<boolean>(initial.xray);
  const [theme, setTheme] = useState<StudioTheme>(initial.theme);

  const [traceOpen, setTraceOpen] = useState<boolean>(initial.traceOpen);
  const [traceLayout, setTraceLayout] = useState<TraceLayoutMode>(initial.traceLayout);
  const [traceView, setTraceView] = useState<TraceViewId>(initial.traceView);
  const [filterExpr, setFilterExpr] = useState<string>(initial.filter);
  const [followPlayhead, setFollowPlayhead] = useState<boolean>(true);
  const [selectedPacketNo, setSelectedPacketNo] = useState<number | null>(null);

  const [evidence, setEvidence] = useState<EvidenceData | null>(null);
  const [qemuConnected, setQemuConnected] = useState<boolean>(false);
  const [liveStatus, setLiveStatus] = useState<string>('');
  const [liveRunning, setLiveRunning] = useState<boolean>(false);

  const wsRef = useRef<WebSocket | null>(null);
  const appliedInitialTickRef = useRef<boolean>(false);
  const pendingSeekTickRef = useRef<number | null>(null);
  const manualPacketSeekFrameRef = useRef<number | null>(null);
  const cameraMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (cameraMenuRef.current && !cameraMenuRef.current.contains(e.target as Node)) {
        setCameraMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, []);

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
      } else if (pendingSeekTickRef.current !== null && loadedFrames.length > 0) {
        const targetTick = pendingSeekTickRef.current;
        pendingSeekTickRef.current = null;
        const foundIdx = loadedFrames.findIndex((f) => f.tick >= targetTick);
        setCursor(foundIdx >= 0 ? foundIdx : 0);
        setPlaying(true);
      } else {
        appliedInitialTickRef.current = true;
        setCursor(0);
        setPlaying(!initial.paused);
      }
    };

    void loadScenario();
    return () => {
      cancelled = true;
    };
  }, [mode, scenario, initial.initialTick, initial.paused]);

  const currentFrame = frames[cursor] ?? frames[frames.length - 1] ?? null;
  const currentTick = currentFrame?.tick ?? 1;
  const inSlowMoWindow = autoSlowMo && mode === 'replay' && currentTick >= 19 && currentTick <= 30;

  // Dissect real QNX packets once frames/evidence load
  const tracePackets = useMemo(() => dissectQnxTrace(frames, evidence), [frames, evidence]);
  const traceAlertCount = useMemo(
    () => tracePackets.filter((p) => p.severity === 'crit' || p.severity === 'warn').length,
    [tracePackets],
  );

  // Sync selected Wireshark packet cleanly when playhead moves (unless triggered by direct row click)
  useEffect(() => {
    if (tracePackets.length === 0) {
      setSelectedPacketNo(null);
      return;
    }
    if (manualPacketSeekFrameRef.current === cursor) {
      manualPacketSeekFrameRef.current = null;
      return;
    }
    if (!followPlayhead && selectedPacketNo !== null) return;
    const best = findBestPacketForTick(tracePackets, currentTick);
    if (best) setSelectedPacketNo(best.no);
  }, [tracePackets, currentTick, cursor, followPlayhead]);

  useEffect(() => {
    if (mode !== 'replay' || !playing || frames.length <= 1) return;
    const baseMs = speedMult === 0.25 ? 200 : speedMult === 0.5 ? 100 : 50;
    const intervalMs = inSlowMoWindow ? Math.max(baseMs, 180) : baseMs;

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
  }, [mode, playing, frames.length, speedMult, inSlowMoWindow]);

  const startLiveRun = useCallback((targetScenario: ScenarioId, autoFault: boolean) => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setFrames([]);
    setCursor(0);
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
          setLiveStatus(`Live QNX · ${SCENARIOS[targetScenario].shortLabel}`);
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
        setLiveRunning(false);
        setLiveStatus(`Live QNX complete (${msg.ticks} ticks)`);
      } else if (msg.type === 'error') {
        setPlaying(false);
        setLiveRunning(false);
        setLiveStatus(`Bridge error: ${msg.message}`);
      }
    };

    ws.onerror = () => {
      setLiveRunning(false);
      setLiveStatus('WebSocket bridge unavailable (use Replay)');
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

  const triggerScenario = useCallback(
    (nextScenario: ScenarioId, seekToActionTick: boolean) => {
      setSelectedPacketNo(null);
      if (mode === 'live') {
        setScenario(nextScenario);
        if (liveRunning && wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'chaos', fault: nextScenario }));
        } else {
          startLiveRun(nextScenario, true);
        }
        return;
      }

      if (nextScenario === scenario) {
        if (frames.length > 0) {
          const targetIdx = seekToActionTick ? frames.findIndex((f) => f.tick >= 15) : 0;
          setCursor(targetIdx >= 0 ? targetIdx : 0);
          setPlaying(true);
        }
        return;
      }

      pendingSeekTickRef.current = seekToActionTick ? 15 : 0;
      setScenario(nextScenario);
    },
    [mode, liveRunning, scenario, frames, startLiveRun],
  );

  const handleReset = useCallback(() => {
    if (mode === 'live') {
      startLiveRun(scenario, true);
      return;
    }
    setCursor(0);
    setPlaying(true);
  }, [mode, scenario, startLiveRun]);

  const cycleCamera = useCallback(() => {
    setCameraPreset((prev) => {
      const idx = CAMERA_ORDER.indexOf(prev);
      return CAMERA_ORDER[(idx + 1) % CAMERA_ORDER.length];
    });
  }, []);

  const cycleSpeed = useCallback(() => {
    setSpeedMult((prev) => {
      const idx = SPEED_ORDER.indexOf(prev);
      return SPEED_ORDER[(idx + 1) % SPEED_ORDER.length];
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        if (mode === 'replay') {
          if (!playing && cursor >= frames.length - 1) setCursor(0);
          setPlaying((p) => !p);
        }
      } else if (e.key === 'ArrowLeft' && mode === 'replay') {
        setPlaying(false);
        setCursor((c) => Math.max(0, c - 1));
      } else if (e.key === 'ArrowRight' && mode === 'replay') {
        setPlaying(false);
        setCursor((c) => Math.min(Math.max(0, frames.length - 1), c + 1));
      } else if (e.key >= '1' && e.key <= '5') {
        const chosen = SCENARIO_ORDER[Number(e.key) - 1];
        if (chosen) triggerScenario(chosen, true);
      } else if (e.key === 'c' || e.key === 'C') {
        cycleCamera();
      } else if (e.key === 'x' || e.key === 'X') {
        setXrayOpen((v) => !v);
      } else if (e.key === 'e' || e.key === 'E' || e.key === 'i' || e.key === 'I') {
        setTraceOpen((v) => !v);
      } else if (e.key === 't' || e.key === 'T') {
        setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
      } else if (e.key === 'Escape') {
        setCameraMenuOpen(false);
        setTraceOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, playing, cursor, frames.length, triggerScenario, cycleCamera]);

  const eventsUpToTick = useMemo<TelemetryEvent[]>(() => {
    const list: TelemetryEvent[] = [];
    for (let i = 0; i <= cursor && i < frames.length; i += 1) {
      for (const ev of frames[i].events) {
        list.push(ev);
      }
    }
    return list;
  }, [frames, cursor]);

  const spec = SCENARIOS[scenario];
  const maxIdx = Math.max(0, frames.length - 1);

  return (
    <div className={`app-shell ${traceOpen ? `trace-${traceLayout}-open` : ''}`}>
      {/* Minimal Floating Top Header */}
      <header className="top-header">
        <div className="brand-cluster">
          <div className="brand-mark">
            <Shield size={16} className="accent-teal-icon" />
            <span>AegisQNX</span>
          </div>

          <div className="segmented-mini" role="tablist" aria-label="Execution mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'replay'}
              className={`seg-btn ${mode === 'replay' ? 'active' : ''}`}
              onClick={() => handleModeChange('replay')}
            >
              Replay
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'live'}
              className={`seg-btn ${mode === 'live' ? 'active' : ''}`}
              onClick={() => handleModeChange('live')}
              title={liveStatus || (qemuConnected ? 'QEMU live bridge ready' : 'Requires live QEMU bridge')}
            >
              <span className={`live-dot ${qemuConnected || liveRunning ? 'ready' : ''}`} />
              Live QNX
            </button>
          </div>
        </div>

        <nav className="scenario-segment" aria-label="Fault injection scenarios">
          {SCENARIO_ORDER.map((id) => (
            <button
              key={id}
              type="button"
              className={`scenario-pill ${scenario === id ? 'active' : ''}`}
              onClick={() => triggerScenario(id, true)}
              title={`${SCENARIOS[id].title} (${SCENARIOS[id].ffiAxis})`}
            >
              {SCENARIOS[id].shortLabel}
            </button>
          ))}
        </nav>

        <div className="utility-cluster">
          <div className="camera-picker" ref={cameraMenuRef}>
            <button
              type="button"
              className="pill-btn"
              onClick={() => setCameraMenuOpen((v) => !v)}
              aria-expanded={cameraMenuOpen}
              aria-label="Camera preset"
            >
              <Camera size={13} />
              <span>{CAMERA_PRESETS[cameraPreset].label}</span>
              <ChevronDown size={12} />
            </button>

            {cameraMenuOpen && (
              <div className="camera-menu" role="menu">
                {CAMERA_ORDER.map((camId) => (
                  <button
                    key={camId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={cameraPreset === camId}
                    className={`camera-menu-item ${cameraPreset === camId ? 'active' : ''}`}
                    onClick={() => {
                      setCameraPreset(camId);
                      setCameraMenuOpen(false);
                    }}
                  >
                    <span>{CAMERA_PRESETS[camId].label}</span>
                    {cameraPreset === camId && <Check size={13} />}
                  </button>
                ))}
                <div className="camera-menu-hint">Drag canvas to orbit · Dbl-click reset</div>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`pill-btn ${xrayOpen ? 'active-pill' : ''}`}
            onClick={() => setXrayOpen((v) => !v)}
            aria-pressed={xrayOpen}
            title="Toggle Kernel Architecture X-Ray (X)"
          >
            <Layers size={13} />
            <span>X-Ray</span>
          </button>

          <button
            type="button"
            className="pill-btn icon-only"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} studio lighting`}
            title={`Studio lighting: ${theme} (T)`}
          >
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </button>

          <button
            type="button"
            className={`pill-btn ${traceOpen ? 'active-pill' : ''}`}
            onClick={() => setTraceOpen((v) => !v)}
            aria-pressed={traceOpen}
            title="Open QNX 8.0 Kernel Trace Debugger (E)"
          >
            <Terminal size={13} />
            <span>Kernel Trace</span>
            {traceAlertCount > 0 && <span className="trace-btn-badge mono">{traceAlertCount}</span>}
          </button>
        </div>
      </header>

      {/* Full-Bleed Dual 3D Studio Viewport Stage */}
      <main className="split-stage">
        <SplitFsdCanvas frame={currentFrame} cameraPreset={cameraPreset} theme={theme} />
        <ViewportHudOverlay frame={currentFrame} scenario={scenario} />
        <KernelXrayOverlay
          open={xrayOpen && !(traceOpen && traceLayout === 'split')}
          frame={currentFrame}
          scenario={scenario}
          eventsUpToTick={eventsUpToTick}
          onTriggerScenario={(faultId) => triggerScenario(faultId, true)}
        />
      </main>

      {/* Slim Floating Bottom Playback Scrubber */}
      <div className="floating-scrubber" role="region" aria-label="Playback timeline">
        {mode === 'replay' ? (
          <button
            type="button"
            className="scrubber-play-btn"
            onClick={() => {
              if (!playing && cursor >= maxIdx) setCursor(0);
              setPlaying((p) => !p);
            }}
            aria-label={playing ? 'Pause simulation' : 'Play simulation'}
            title="Play / Pause (Space)"
          >
            {playing ? <Pause size={14} /> : <Play size={14} />}
          </button>
        ) : null}

        {mode === 'replay' ? (
          <button
            type="button"
            className="scrubber-chip mono"
            onClick={cycleSpeed}
            title="Cycle playback rate"
          >
            {speedMult}x
          </button>
        ) : null}

        {mode === 'replay' ? (
          <button
            type="button"
            className={`scrubber-chip ${autoSlowMo ? 'active' : ''} ${inSlowMoWindow ? 'slowmo-engaged' : ''}`}
            onClick={() => setAutoSlowMo((v) => !v)}
            title="Auto-linger in 0.25x slow-motion across T19–T30 impact window"
          >
            <Gauge size={12} />
            <span>{inSlowMoWindow ? '0.25x Focus' : 'Auto Slow-Mo'}</span>
          </button>
        ) : null}

        <button
          type="button"
          className="scrubber-chip icon"
          onClick={handleReset}
          aria-label="Restart scenario"
          title="Restart from T1"
        >
          <RotateCcw size={13} />
        </button>

        <div className="scrubber-track-wrap">
          <input
            type="range"
            className="scrubber-range"
            min={0}
            max={maxIdx}
            value={Math.min(cursor, maxIdx)}
            disabled={mode === 'live' || frames.length <= 1}
            onChange={(e) => {
              setPlaying(false);
              setCursor(Number(e.target.value));
            }}
            aria-label="Simulation timeline tick"
          />

          {frames.length > 1 && (
            <div className="chapter-pins" aria-label="Key scenario timestamps">
              {spec.chapters.map((ch) => {
                const idx = frames.findIndex((f) => f.tick >= ch.tick);
                const resolvedIdx = idx >= 0 ? idx : maxIdx;
                const pct = maxIdx > 0 ? (resolvedIdx / maxIdx) * 100 : 0;
                const isFault = ch.tick >= 21 && ch.tick <= 23;
                const isRecover = ch.tick > 23 && ch.tick < 70;
                const isStop = ch.tick >= 70;
                const tone = isFault ? 'fault' : isRecover ? 'recover' : isStop ? 'stop' : 'cutin';
                return (
                  <button
                    key={ch.tick}
                    type="button"
                    className={`chapter-dot ${tone} ${Math.abs(cursor - resolvedIdx) <= 1 ? 'near' : ''}`}
                    style={{ left: `${pct}%` }}
                    onClick={() => {
                      if (mode !== 'replay') return;
                      setPlaying(false);
                      setCursor(resolvedIdx);
                    }}
                    title={`${ch.label} (T${ch.tick})`}
                    aria-label={`Jump to ${ch.label} at tick ${ch.tick}`}
                  />
                );
              })}
            </div>
          )}
        </div>

        <span className="timeline-tick mono">T{currentTick}</span>
        <span className="orbit-hint">Drag 3D to orbit · C camera</span>
      </div>

      {/* Wireshark-Grade QNX 8.0 Kernel Trace Workbench (Split Bottom or Full View) */}
      <QnxKernelTraceWorkbench
        open={traceOpen}
        layout={traceLayout}
        view={traceView}
        evidence={evidence}
        frames={frames}
        frame={currentFrame}
        currentIndex={cursor}
        packets={tracePackets}
        selectedPacketNo={selectedPacketNo}
        followPlayhead={followPlayhead}
        filterExpr={filterExpr}
        onLayoutChange={setTraceLayout}
        onViewChange={setTraceView}
        onSelectPacket={(pkt) => {
          manualPacketSeekFrameRef.current = pkt.frameIndex;
          setSelectedPacketNo(pkt.no);
        }}
        onFollowPlayheadChange={setFollowPlayhead}
        onFilterChange={setFilterExpr}
        onSeek={(idx) => {
          if (mode === 'replay') {
            setPlaying(false);
            setCursor(idx);
          }
        }}
        onClose={() => setTraceOpen(false)}
      />
    </div>
  );
}
export default App;
