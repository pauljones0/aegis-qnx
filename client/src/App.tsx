import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  Compass,
  Cone,
  Gamepad2,
  Layers,
  Moon,
  Pause,
  Play,
  PlugZap,
  Radar,
  RotateCcw,
  Route,
  Shield,
  Sun,
  Terminal,
} from 'lucide-react';
import { JUDGE_TOUR_STEPS } from './components/judgeTourSteps';
import { PaneErrorBoundary } from './components/PaneErrorBoundary';
import { SplitFsdCanvas } from './components/SplitFsdCanvas';
import { ViewportHudOverlay } from './components/ViewportHudOverlay';
import { DriveChallengeHud } from './components/DriveChallengeHud';
import {
  QnxKernelTraceWorkbench,
  type TraceLayoutMode,
  type TraceViewId,
} from './components/trace/QnxKernelTraceWorkbench';
import { findBestPacketForTick } from './data/qnxDissector';
import { SCENARIOS } from './data/scenarios';
import { useHighwaySession, type TraceSourceKind } from './engine/highwaySession';
import { CAMERA_PRESETS, type CameraPreset } from './scene/fsdScene';
import type { StudioTheme } from './scene/studioRenderer';
import type {
  FaultChipId,
  InjectedCommandSpec,
  QnxSandboxId,
  ScenarioId,
  TelemetryEvent,
} from './types';

const JudgeTour = lazy(async () => ({ default: (await import('./components/JudgeTour')).JudgeTour }));
const KernelXrayOverlay = lazy(async () => ({ default: (await import('./components/KernelXrayOverlay')).KernelXrayOverlay }));

const VALID_SCENARIOS: ScenarioId[] = [
  'baseline_cruise',
  'kill_lidar',
  'segv_planner',
  'cpu_flood',
  'rogue_brake',
  'rogue_motor',
  'chaos_storm',
];
const CAMERA_ORDER: CameraPreset[] = ['chase', 'topdown', 'side', 'studio', 'wheel'];
const TRACE_VIEWS: TraceViewId[] = ['packets', 'flow', 'sched', 'copilot', 'policy', 'proof'];
const VALID_TRACE_SOURCES: TraceSourceKind[] = ['fused', 'live_ipc', 'raw_kev'];

function getInitialQuery() {
  const sp = new URLSearchParams(window.location.search);
  const rawS = sp.get('scenario') as ScenarioId | null;
  const scenario: ScenarioId | undefined =
    rawS && VALID_SCENARIOS.includes(rawS) ? rawS : undefined;
  const tickParam = sp.get('tick');
  const initialTick = tickParam ? Math.max(0, Number(tickParam) || 0) : null;
  const paused = sp.get('paused') === '1';

  const traceParam = sp.get('trace');
  const evidenceFlag = sp.get('evidence') === '1';
  const traceOpen = traceParam === '0' ? false : true;

  const tvParam = sp.get('traceView') as TraceViewId | null;
  const traceView: TraceViewId = tvParam && TRACE_VIEWS.includes(tvParam) ? tvParam : 'packets';

  const tlParam = sp.get('traceLayout');
  const traceLayout: TraceLayoutMode =
    tlParam === 'full' ? 'full' : tlParam === 'split' ? 'split' : evidenceFlag ? 'full' : 'split';

  const tsParam = sp.get('traceSource');
  const traceSource: TraceSourceKind =
    tsParam && VALID_TRACE_SOURCES.includes(tsParam as TraceSourceKind) ? (tsParam as TraceSourceKind) : 'live_ipc';

  const filter = sp.get('filter') ?? '';
  const xray = sp.get('xray') === '1';
  const camParam = sp.get('camera') as CameraPreset | null;
  const camera: CameraPreset = camParam && CAMERA_ORDER.includes(camParam) ? camParam : 'chase';
  const themeParam = sp.get('theme');
  const theme: StudioTheme = themeParam === 'light' ? 'light' : 'dark';

  return {
    scenario,
    initialTick,
    paused,
    traceOpen,
    traceView,
    traceLayout,
    traceSource,
    filter,
    xray,
    camera,
    theme,
  };
}

function mapSandboxToFault(sub: QnxSandboxId): FaultChipId {
  switch (sub) {
    case 'planner':
      return 'segv_planner';
    case 'motor':
      return 'rogue_motor';
    case 'brake':
      return 'rogue_brake';
    case 'infotainment':
      return 'cpu_flood';
    default:
      return 'kill_lidar';
  }
}

export function App() {
  const initial = useMemo(getInitialQuery, []);

  const session = useHighwaySession({
    initialScenario: initial.scenario,
    initialTick: initial.initialTick,
    initialPaused: initial.paused,
    initialTraceSource: initial.traceSource,
  });

  const {
    scenario,
    sessionMode,
    frames,
    cursor,
    setCursor,
    currentFrame,
    playing,
    setPlaying,
    phase,
    statusBanner,
    evidence,
    targetStatus,
    traceSource,
    traceSourceLabel,
    traceLoading,
    traceEpoch,
    tracePackets,
    evasiveEnabled,
    setEvasiveEnabled,
    manualDrive,
    setManualDrive,
    driveMode,
    setDriveMode,
    addRoadHazard,
    loadVerifiedCapturePreset,
    triggerFaults,
    injectCustomCommand,
    importTraceFile,
    exportTrace,
    connectTarget,
    pullLiveKev,
    switchTraceSource,
    runPolicyExperiment,
    policyExperimentLabel,
  } = session;

  const [cameraPreset, setCameraPreset] = useState<CameraPreset>(initial.camera);
  const [cameraResetNonce, setCameraResetNonce] = useState(0);
  const [cameraMenuOpen, setCameraMenuOpen] = useState(false);
  const [xrayOpen, setXrayOpen] = useState(initial.xray);
  const [lidarCloudVisible, setLidarCloudVisible] = useState(true);
  const [dropHazardMode, setDropHazardMode] = useState(false);
  const [manualDriveEnabled, setManualDriveEnabled] = useState(false);
  const [driveRun, setDriveRun] = useState(0);
  const [brushedRange, setBrushedRange] = useState<[number, number] | null>(null);
  const [theme, setTheme] = useState<StudioTheme>(initial.theme);

  // Docked Kernel Trace Workbench state
  const [traceOpen, setTraceOpen] = useState<boolean>(initial.traceOpen);
  const [traceView, setTraceView] = useState<TraceViewId>(initial.traceView);
  const [traceLayout, setTraceLayout] = useState<TraceLayoutMode>(initial.traceLayout);
  const [stagePct, setStagePct] = useState<number>(42);
  const [selectedPacketNo, setSelectedPacketNo] = useState<number | null>(null);
  const [followPlayhead, setFollowPlayhead] = useState<boolean>(true);
  const [filterExpr, setFilterExpr] = useState<string>(initial.filter);

  // Interactive fault injection & staging state
  const [stagedFaults, setStagedFaults] = useState<FaultChipId[]>([]);
  const [draggingFault, setDraggingFault] = useState<FaultChipId | null>(null);

  // 60-second guided Judge Tour (non-blocking; drives the live cockpit)
  const [tourStep, setTourStep] = useState<number | null>(null);
  const [tourSeek, setTourSeek] = useState<{ tick: number | 'end'; selectFault?: boolean } | null>(null);

  const cameraMenuRef = useRef<HTMLDivElement | null>(null);
  const cameraBtnRef = useRef<HTMLButtonElement | null>(null);
  const cockpitRef = useRef<HTMLElement | null>(null);
  const pressedKeysRef = useRef<Set<string>>(new Set());
  const pendingWorkbenchFocusRef = useRef(false);

  useEffect(() => {
    if (!traceOpen || !pendingWorkbenchFocusRef.current) return;
    pendingWorkbenchFocusRef.current = false;
    window.requestAnimationFrame(() => {
      document.getElementById('trace-workbench-panel')?.focus();
    });
  }, [traceOpen]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    setSelectedPacketNo(null);
  }, [traceEpoch]);

  useEffect(() => {
    if (!cameraMenuOpen) return;
    const onDocClick = (ev: MouseEvent) => {
      if (cameraMenuRef.current && !cameraMenuRef.current.contains(ev.target as Node)) {
        setCameraMenuOpen(false);
      }
    };
    const onEscMenu = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        setCameraMenuOpen(false);
        cameraBtnRef.current?.focus();
      }
    };
    const activeItem =
      cameraMenuRef.current?.querySelector<HTMLButtonElement>('.camera-menu-item.active') ??
      cameraMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
    window.requestAnimationFrame(() => activeItem?.focus());
    window.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onEscMenu, true);
    return () => {
      window.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onEscMenu, true);
    };
  }, [cameraMenuOpen]);

  // Synchronize packet dissector selection when 3D playhead advances
  const currentTick = currentFrame?.tick ?? 1;
  const playheadPacketNo = useMemo(
    () => (followPlayhead ? findBestPacketForTick(tracePackets, currentTick)?.no ?? null : null),
    [followPlayhead, tracePackets, currentTick],
  );
  const renderedSelectedPacketNo = followPlayhead ? playheadPacketNo : selectedPacketNo;

  // Draggable horizontal splitter between 3D Stage & Kernel Trace Workbench
  const splitterCleanupRef = useRef<(() => void) | null>(null);
  const handleStartSplitterDrag = useCallback(() => {
    splitterCleanupRef.current?.();
    const onMove = (e: PointerEvent) => {
      const container = cockpitRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.height <= 200) return;
      const rel = ((e.clientY - rect.top) / rect.height) * 100;
      setStagePct(Math.round(Math.max(28, Math.min(72, rel))));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      splitterCleanupRef.current = null;
    };
    splitterCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }, []);

  useEffect(() => () => splitterCleanupRef.current?.(), []);

  const startDrive = useCallback(() => {
    pressedKeysRef.current.clear();
    setDriveRun((n) => n + 1);
    setDriveMode(true);
    setXrayOpen(false);
    setManualDriveEnabled(true);
    setManualDrive({ active: true, throttle: 0, brake: 0, steer: 0 });
    cockpitRef.current?.focus?.();
  }, [setDriveMode, setManualDrive]);

  const cycleCamera = useCallback(() => {
    setCameraPreset((prev) => CAMERA_ORDER[(CAMERA_ORDER.indexOf(prev) + 1) % CAMERA_ORDER.length]);
  }, []);

  const executeCommand = useCallback(
    async (spec: InjectedCommandSpec): Promise<string> => {
      if (spec.action === 'reset') {
        pressedKeysRef.current.clear();
        setManualDriveEnabled(false);
        setManualDrive({ active: false, throttle: 0, brake: 0, steer: 0 });
        setDropHazardMode(false);
        setStagedFaults([]);
        setBrushedRange(null);
        setFilterExpr('');
        setCameraMenuOpen(false);
      }
      return injectCustomCommand(spec);
    },
    [injectCustomCommand, setManualDrive],
  );

  const handleFullReset = useCallback(() => {
    void executeCommand({ action: 'reset', summary: 'Reset to continuous EV cruise' });
  }, [executeCommand]);

  const playbackRef = useRef({ playing, cursor, frameCount: frames.length });
  useLayoutEffect(() => {
    playbackRef.current = { playing, cursor, frameCount: frames.length };
  });

  const togglePlay = useCallback(() => {
    const { playing: curPlaying, cursor: curCursor, frameCount } = playbackRef.current;
    const endIdx = Math.max(0, frameCount - 1);
    if (!curPlaying && curCursor >= endIdx) {
      setCursor(0);
      setPlaying(true);
    } else {
      setPlaying((p) => !p);
    }
  }, [setCursor, setPlaying]);

  // Keyboard shortcuts & WASD manual drive (ignored while typing inside input/textarea/select)
  useEffect(() => {
    const syncDriveFromKeys = (forceActive = false) => {
      const ks = pressedKeysRef.current;
      const w = ks.has('w') || ks.has('arrowup');
      const s = ks.has('s') || ks.has('arrowdown');
      const a = ks.has('a') || ks.has('arrowleft');
      const d = ks.has('d') || ks.has('arrowright');
      const anyActive = forceActive || manualDriveEnabled || w || s || a || d;
      setManualDrive({
        active: anyActive,
        throttle: w ? 1 : 0,
        brake: s ? 1 : 0,
        steer: a ? 1 : d ? -1 : 0,
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      const inputType = tag === 'INPUT' ? (targetEl as HTMLInputElement).type : '';
      const isTextControl =
        (tag === 'INPUT' && inputType !== 'range' && inputType !== 'checkbox' && inputType !== 'radio') ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(targetEl?.isContentEditable);
      if (isTextControl) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const isInteractiveWidget = Boolean(
        targetEl?.closest(
          'button, a, summary, input:not(.scrubber-range), select, textarea, [role="button"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="checkbox"], [role="slider"]',
        ),
      );
      const inOverlayWidget = Boolean(
        targetEl?.closest('[role="dialog"], [role="menu"], [role="listbox"], [role="tablist"], .ws-packet-list-wrap'),
      );
      const kl = e.key.toLowerCase();

      if (kl === 'w' || kl === 'a' || kl === 's' || kl === 'd') {
        if (isInteractiveWidget || inOverlayWidget || e.repeat) return;
        if (!driveMode) startDrive();
        if (!manualDriveEnabled) setManualDriveEnabled(true);
        pressedKeysRef.current.add(kl);
        syncDriveFromKeys(true);
        return;
      }

      if (
        (manualDriveEnabled || driveMode || sessionMode === 'interactive_sandbox') &&
        (sessionMode !== 'verified_replay' || driveMode) &&
        !inOverlayWidget &&
        !targetEl?.closest('input[type="range"], [role="slider"], [role="tablist"], [role="menu"]') &&
        (kl === 'arrowup' || kl === 'arrowdown' || kl === 'arrowleft' || kl === 'arrowright')
      ) {
        e.preventDefault();
        if (!driveMode) startDrive();
        if (!manualDriveEnabled) setManualDriveEnabled(true);
        if (!e.repeat) {
          pressedKeysRef.current.add(kl);
          syncDriveFromKeys();
        }
        return;
      }

      if (e.key === ' ') {
        if (isInteractiveWidget || inOverlayWidget || e.repeat) return;
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowLeft') {
        if (
          inOverlayWidget ||
          targetEl?.closest('input[type="range"], [role="slider"], [role="tablist"], [role="menu"]')
        ) {
          return;
        }
        setPlaying(false);
        setCursor((c) => Math.max(0, c - 1));
      } else if (e.key === 'ArrowRight') {
        if (
          inOverlayWidget ||
          targetEl?.closest('input[type="range"], [role="slider"], [role="tablist"], [role="menu"]')
        ) {
          return;
        }
        setPlaying(false);
        setCursor((c) => Math.min(Math.max(0, playbackRef.current.frameCount - 1), c + 1));
      } else if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (cameraMenuOpen || dropHazardMode) {
          setCameraMenuOpen(false);
          setDropHazardMode(false);
          return;
        }
        if (traceLayout === 'full') setTraceLayout('split');
      } else if (isInteractiveWidget || inOverlayWidget || e.repeat) {
        return;
      } else if (kl === 'c') {
        cycleCamera();
      } else if (kl === 'r') {
        handleFullReset();
      } else if (kl === 'x') {
        setXrayOpen((v) => !v);
      } else if (kl === 'l') {
        setLidarCloudVisible((v) => !v);
      } else if (kl === 't') {
        setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
      } else if (kl === 'e') {
        setTraceOpen((v) => !v);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const kl = e.key.toLowerCase();
      if (pressedKeysRef.current.has(kl)) {
        pressedKeysRef.current.delete(kl);
        syncDriveFromKeys();
      }
    };

    const onBlur = () => {
      if (pressedKeysRef.current.size > 0) {
        pressedKeysRef.current.clear();
        syncDriveFromKeys();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    setPlaying,
    setCursor,
    cycleCamera,
    traceLayout,
    manualDriveEnabled,
    setManualDrive,
    sessionMode,
    driveMode,
    startDrive,
    executeCommand,
    handleFullReset,
    togglePlay,
    cameraMenuOpen,
    dropHazardMode,
  ]);

  const handleBrushTickRange = useCallback((range: [number, number] | null) => {
    setBrushedRange(range);
    if (range) {
      setFilterExpr(`tick >= ${range[0]} && tick <= ${range[1]}`);
      setTraceView('packets');
    } else {
      setFilterExpr('');
    }
  }, []);

  const handlePickEcu = useCallback((ecu: QnxSandboxId) => {
    const expr =
      ecu === 'motor'
        ? 'dst contains motor || src contains motor'
        : ecu === 'brake'
          ? 'dst contains actuator || dst contains brake || src contains brake'
          : ecu === 'lidar'
            ? 'src contains lidar || dst contains lidar'
            : ecu === 'planner'
              ? 'src contains planner || dst contains planner'
              : 'uid == 200 || src contains infotainment';
    setBrushedRange(null);
    setFilterExpr(expr);
    setTraceOpen(true);
    setTraceView('packets');
  }, []);

  const applyTourStep = useCallback(
    (idx: number) => {
      setTourStep(idx);
      setTraceOpen(true);
      setTraceLayout('split');
      setCameraMenuOpen(false);
      setBrushedRange(null);
      const needChaos = !(sessionMode === 'verified_replay' && scenario === 'chaos_storm');
      if (needChaos && idx <= 3) {
        pressedKeysRef.current.clear();
        setManualDriveEnabled(false);
        setManualDrive({ active: false, throttle: 0, brake: 0, steer: 0 });
        void loadVerifiedCapturePreset('chaos_storm');
      }
      if (idx === 0) {
        setXrayOpen(true);
        setCameraPreset('chase');
        setTraceView('packets');
        setFilterExpr('');
        setFollowPlayhead(true);
        setTourSeek({ tick: 20 });
      } else if (idx === 1) {
        setXrayOpen(false);
        setTraceView('packets');
        setFilterExpr('');
        setFollowPlayhead(true);
        setTourSeek({ tick: 'end' });
      } else if (idx === 2) {
        setXrayOpen(false);
        setTraceView('packets');
        setFollowPlayhead(false);
        setFilterExpr('err == EPERM || err == ESRCH');
        setTourSeek({ tick: 23, selectFault: true });
      } else if (idx === 3) {
        setXrayOpen(false);
        setFilterExpr('');
        setFollowPlayhead(true);
        setTraceView('sched');
        setTourSeek({ tick: 30 });
      } else if (idx === 4) {
        setXrayOpen(false);
        setFilterExpr('');
        setTraceView('policy');
        setTourSeek(null);
      } else {
        setXrayOpen(false);
        setFilterExpr('');
        setTraceView('packets');
        setFollowPlayhead(true);
        setTourSeek(null);
      }
    },
    [sessionMode, scenario, loadVerifiedCapturePreset, setManualDrive],
  );

  // Apply tour seeks once the verified chaos_storm capture is the active replay
  useEffect(() => {
    if (!tourSeek || tourStep === null) return;
    if (!(sessionMode === 'verified_replay' && scenario === 'chaos_storm') || frames.length < 40) return;
    const idx =
      tourSeek.tick === 'end'
        ? frames.length - 1
        : Math.max(0, frames.findIndex((f) => f.tick >= (tourSeek.tick as number)));
    setPlaying(false);
    setCursor(idx);
    if (tourSeek.selectFault) {
      const hit = tracePackets.find((p) => p.errCode === 'EPERM' || p.errCode === 'ESRCH');
      if (hit) {
        setSelectedPacketNo(hit.no);
      }
    }
    setTourSeek(null);
  }, [tourSeek, tourStep, sessionMode, scenario, frames, tracePackets, setPlaying, setCursor]);

  const exitTour = useCallback(() => {
    setTourStep(null);
    setTourSeek(null);
  }, []);

  const eventsUpToTick = useMemo<TelemetryEvent[]>(() => {
    const list: TelemetryEvent[] = [];
    const maxI = Math.min(cursor, Math.max(0, frames.length - 1));
    for (let i = Math.max(0, maxI - 24); i <= maxI; i += 1) {
      for (const ev of frames[i]?.events ?? []) {
        list.push(ev);
      }
    }
    return list;
  }, [frames, cursor]);

  const spec = SCENARIOS[scenario];
  const maxIdx = Math.max(0, frames.length - 1);
  const stageHidden = traceOpen && traceLayout === 'full';
  const stageStyle = !traceOpen
    ? { height: '100%', flex: 1 }
    : stageHidden
      ? { display: 'none' }
      : { height: `${stagePct}%` };

  const targetBadgeText =
    sessionMode === 'live_qnx'
      ? `Live QNX 8.0 Kernel · ${targetStatus.host}:${targetStatus.port}`
      : sessionMode === 'verified_replay'
        ? 'Verified QNX 8.0 Capture · SHA-256'
        : 'Interactive Sandbox · Calibrated from QNX 8.0 Captures';

  const targetBadgeCompact =
    sessionMode === 'live_qnx'
      ? 'Live QNX 8.0'
      : sessionMode === 'verified_replay'
        ? 'SHA-256 Replay'
        : 'Interactive Sandbox';

  return (
    <div className="app-shell">
      <div className="skip-links">
        <a className="skip-link" href="#main-content">
          Skip to 3D cockpit
        </a>
        <a
          className="skip-link"
          href="#trace-workbench-panel"
          onClick={(e) => {
            if (!traceOpen) {
              e.preventDefault();
              pendingWorkbenchFocusRef.current = true;
              setTraceOpen(true);
            } else {
              window.requestAnimationFrame(() => {
                document.getElementById('trace-workbench-panel')?.focus();
              });
            }
          }}
        >
          Skip to kernel debugger
        </a>
      </div>

      {/* Slim Docked AegisQNX Cockpit Header */}
      <header className="top-header">
        <div className="brand-cluster">
          <div className="brand-mark">
            <Shield size={15} className="accent-teal-icon" aria-hidden="true" />
            <h1 className="brand-title">AegisQNX</h1>
          </div>

          <button
            type="button"
            className={`target-status-pill ${sessionMode === 'live_qnx' ? 'live' : sessionMode === 'verified_replay' ? 'verified' : ''}`}
            onClick={() => {
              setTraceOpen(true);
              setTraceView('proof');
            }}
            title="Configure QNX 8.0 target attachment (QEMU, qconn, TCP, SSH tracelogger, .kev)"
          >
            <PlugZap size={11} />
            <span className="target-label-full">{targetBadgeText}</span>
            <span className="target-label-compact">{targetBadgeCompact}</span>
          </button>

          <select
            className="preset-select mono"
            aria-label="Verified QNX 8.0 capture presets"
            value={sessionMode === 'verified_replay' ? scenario : ''}
            onChange={(e) => {
              const val = e.target.value as ScenarioId | '';
              if (val) {
                pressedKeysRef.current.clear();
                setManualDriveEnabled(false);
                setManualDrive({ active: false, throttle: 0, brake: 0, steer: 0 });
                void loadVerifiedCapturePreset(val);
              } else {
                handleFullReset();
              }
            }}
            title="Switch between continuous Interactive Sandbox and exact SHA-256 Verified QEMU Captures"
          >
            <optgroup label="Live Simulation">
              <option value="">Interactive Sandbox</option>
            </optgroup>
            <optgroup label="SHA-256 Verified QNX 8.0 Captures">
              <option value="baseline_cruise">Baseline Cruise</option>
              <option value="kill_lidar">Kill LiDAR</option>
              <option value="segv_planner">SEGV Planner</option>
              <option value="cpu_flood">CPU Flood</option>
              <option value="rogue_brake">Rogue Brake</option>
              <option value="rogue_motor">Rogue Motor</option>
              <option value="chaos_storm">Chaos Storm</option>
            </optgroup>
          </select>

          <span className={`phase-pill phase-${phase} mono`} title={statusBanner}>
            {phase === 'safe_stop'
              ? 'SAFE STOP'
              : phase === 'cruising'
                ? 'CRUISING'
                : phase.toUpperCase()}
          </span>
        </div>

        {/* Compact Integrated Timeline Transport */}
        <div className="header-transport" role="region" aria-label="Simulation timeline">
          <button
            type="button"
            className="scrubber-play-btn"
            onClick={togglePlay}
            aria-label={playing ? 'Pause simulation' : 'Play simulation'}
            title="Play / Pause (Space)"
          >
            {playing ? <Pause size={12} /> : <Play size={12} />}
          </button>

          <div className="scrubber-track-wrap">
            <input
              type="range"
              className="scrubber-range"
              min={0}
              max={maxIdx}
              value={Math.min(cursor, maxIdx)}
              disabled={frames.length <= 1}
              onChange={(e) => {
                setPlaying(false);
                setCursor(Number(e.target.value));
              }}
              aria-label="Simulation timeline tick"
              aria-valuetext={`Tick ${currentTick} of ${frames[maxIdx]?.tick ?? currentTick}`}
            />
            {frames.length > 1 && spec.chapters.length > 0 && (
              <div className="chapter-pins" aria-label="Scenario milestones">
                {spec.chapters.map((ch) => {
                  const idx = frames.findIndex((f) => f.tick >= ch.tick);
                  const resolvedIdx = idx >= 0 ? idx : maxIdx;
                  const pct = maxIdx > 0 ? (resolvedIdx / maxIdx) * 100 : 0;
                  const tone = ch.tick >= 21 && ch.tick <= 23 ? 'fault' : ch.tick > 23 && ch.tick < 70 ? 'recover' : ch.tick >= 70 ? 'stop' : 'cutin';
                  return (
                    <button
                      key={ch.tick}
                      type="button"
                      className={`chapter-dot ${tone} ${Math.abs(cursor - resolvedIdx) <= 1 ? 'near' : ''}`}
                      style={{ left: `${pct}%` }}
                      onClick={() => {
                        setPlaying(false);
                        setCursor(resolvedIdx);
                      }}
                      title={`${ch.label} (T${ch.tick})`}
                      aria-label={`Jump to ${ch.label} at T${ch.tick}`}
                    />
                  );
                })}
              </div>
            )}
          </div>

          <span className="timeline-tick mono">T{currentTick}</span>

          <button
            type="button"
            className="scrubber-chip icon"
            onClick={handleFullReset}
            aria-label="Reset continuous cruise"
            title="Resume clean continuous highway cruise (R)"
          >
            <RotateCcw size={12} />
          </button>
        </div>

        {/* Right Utility Controls */}
        <div className="utility-cluster">
          <button
            type="button"
            className={`pill-btn judge-tour-trigger ${tourStep !== null ? 'active-pill' : ''}`}
            onClick={() => (tourStep === null ? applyTourStep(0) : exitTour())}
            aria-pressed={tourStep !== null}
            title="Guided Judge Tour (6 steps · Esc to exit)"
          >
            <Compass size={12} />
            <span>Judge Tour</span>
          </button>

          <button
            type="button"
            className={`pill-btn ${lidarCloudVisible ? 'active-pill' : ''}`}
            onClick={() => setLidarCloudVisible((v) => !v)}
            aria-pressed={lidarCloudVisible}
            aria-label="Toggle 3D LiDAR point cloud"
            title="Toggle 180-ray zero-copy SHM 3D LiDAR point cloud (L)"
          >
            <Radar size={12} aria-hidden="true" />
            <span className="util-lbl">LiDAR</span>
          </button>

          <button
            type="button"
            className={`pill-btn ${evasiveEnabled ? 'active-pill' : ''}`}
            onClick={() => setEvasiveEnabled(!evasiveEnabled)}
            aria-pressed={evasiveEnabled}
            aria-label="Toggle autonomous swerve"
            title="Autonomous 2D evasive lane change when adjacent lane is clear"
          >
            <Route size={12} aria-hidden="true" />
            <span className="util-lbl">Swerve</span>
          </button>

          <button
            type="button"
            className={`pill-btn ${driveMode ? 'active-pill' : ''}`}
            onClick={() => {
              if (driveMode) void executeCommand({ action: 'reset', summary: 'Drive mode ended' });
              else startDrive();
            }}
            aria-pressed={driveMode}
            aria-label="Toggle drive mode"
            title="Drive both cars yourself with WASD or arrow keys; a software fault hits mid-traffic"
          >
            <Gamepad2 size={12} aria-hidden="true" />
            <span className="util-lbl">WASD</span>
          </button>

          <button
            type="button"
            className={`pill-btn ${dropHazardMode ? 'active-pill' : ''}`}
            onClick={() => setDropHazardMode((v) => !v)}
            aria-pressed={dropHazardMode}
            aria-label="Place road hazard cone"
            title="Click highway asphalt (or Shift+Click anytime) to place a road hazard cone"
          >
            <Cone size={12} aria-hidden="true" />
            <span className="util-lbl">Hazard</span>
          </button>

          <div className="camera-picker" ref={cameraMenuRef}>
            <button
              ref={cameraBtnRef}
              type="button"
              className="pill-btn"
              onClick={() => setCameraMenuOpen((v) => !v)}
              aria-expanded={cameraMenuOpen}
              aria-haspopup="menu"
              aria-controls={cameraMenuOpen ? 'camera-preset-menu' : undefined}
              aria-label="Camera preset"
            >
              <Camera size={12} aria-hidden="true" />
              <span>{CAMERA_PRESETS[cameraPreset].label}</span>
              <ChevronDown size={11} aria-hidden="true" />
            </button>

            {cameraMenuOpen && (
              <div className="camera-menu">
                <div
                  id="camera-preset-menu"
                  className="camera-menu-list"
                  role="menu"
                  aria-label="Camera presets"
                  onKeyDown={(e) => {
                    const items = Array.from(
                      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
                    );
                    const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      items[(curIdx + 1 + items.length) % items.length]?.focus();
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      items[(curIdx - 1 + items.length) % items.length]?.focus();
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      items[0]?.focus();
                    } else if (e.key === 'End') {
                      e.preventDefault();
                      items[items.length - 1]?.focus();
                    } else if (e.key === 'Tab') {
                      setCameraMenuOpen(false);
                    }
                  }}
                >
                  {CAMERA_ORDER.map((camId) => (
                    <button
                      key={camId}
                      type="button"
                      role="menuitemradio"
                      aria-checked={cameraPreset === camId}
                      className={`camera-menu-item ${cameraPreset === camId ? 'active' : ''}`}
                      onClick={() => {
                        setCameraPreset(camId);
                        setCameraResetNonce((nonce) => nonce + 1);
                        setCameraMenuOpen(false);
                        cameraBtnRef.current?.focus();
                      }}
                    >
                      <span>{CAMERA_PRESETS[camId].label}</span>
                      {cameraPreset === camId && <Check size={12} aria-hidden="true" />}
                    </button>
                  ))}
                </div>
                <div className="camera-menu-hint">Drag 3D to orbit · Dbl-click reset</div>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`pill-btn ${xrayOpen ? 'active-pill' : ''}`}
            onClick={() => setXrayOpen((v) => !v)}
            aria-pressed={xrayOpen}
            title="Toggle 5-ECU Kernel X-Ray Overlay (X)"
          >
            <Layers size={12} />
            <span>X-Ray</span>
          </button>

          <button
            type="button"
            className="pill-btn icon-only"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} studio theme`}
            title={`Studio lighting: ${theme} (T)`}
          >
            {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
          </button>

          <button
            type="button"
            className={`pill-btn ${traceOpen ? 'active-pill' : ''}`}
            onClick={() => setTraceOpen((v) => !v)}
            aria-pressed={traceOpen}
            title="Toggle Docked Kernel & IPC Packet Inspector (E)"
          >
            <Terminal size={12} />
            <span>Debugger</span>
          </button>
        </div>
      </header>

      {tourStep !== null && (
        <Suspense fallback={null}>
          <JudgeTour
            step={tourStep}
            onPrev={() => applyTourStep(Math.max(0, tourStep - 1))}
            onNext={() => applyTourStep(Math.min(JUDGE_TOUR_STEPS.length - 1, tourStep + 1))}
            onJump={applyTourStep}
            onExit={exitTour}
            onFinish={() => {
              exitTour();
              startDrive();
            }}
          />
        </Suspense>
      )}

      <main id="main-content" className="cockpit-body" ref={cockpitRef} tabIndex={-1}>
        <section className="split-stage" aria-label="3D ADAS comparison stage" style={stageStyle}>
          <PaneErrorBoundary paneName="3D Viewport">
            <SplitFsdCanvas
              frame={currentFrame}
              cameraPreset={cameraPreset}
              cameraResetNonce={cameraResetNonce}
              theme={theme}
              suspended={stageHidden}
              paused={!playing}
              xrayOpen={xrayOpen}
              lidarCloudVisible={lidarCloudVisible}
              dropHazardMode={dropHazardMode}
              draggingFault={draggingFault}
              onPickEcu={handlePickEcu}
              onPlaceRoadHazard={(laneX, distM) => {
                addRoadHazard(laneX, distM, 'cone');
                setDropHazardMode(false);
              }}
              onDropFaultOnSubsystem={(fault, target) => {
                setDraggingFault(null);
                if (target === 'highway') {
                  void triggerFaults(['cutin_hazard'], 'Dropped Highway Cut-In Hazard');
                } else if (target === 'mono') {
                  void triggerFaults([fault], `Dropped ${fault} onto Single-process EV`);
                } else {
                  const ecuFault = mapSandboxToFault(target);
                  const pair = ecuFault === fault || fault === 'cutin_hazard' ? [ecuFault] : [fault, ecuFault];
                  void triggerFaults(pair, `Injected ${pair.join(' + ')} on 3D ${target}`);
                }
              }}
            />

            {(driveMode || (tourStep === null && !xrayOpen)) && (
            <DriveChallengeHud
              key={driveRun}
              frame={currentFrame}
              driveMode={driveMode}
              driving={manualDrive.active && (manualDrive.throttle > 0 || manualDrive.steer !== 0 || manualDrive.brake > 0)}
              onStart={startDrive}
              onFault={(f, label) => void triggerFaults([f], label)}
            />
            )}
            <ViewportHudOverlay
              frame={currentFrame}
              scenario={scenario}
              phase={phase}
              statusBanner={statusBanner}
              policyExperimentLabel={policyExperimentLabel}
              driveMode={driveMode}
              draggingFault={draggingFault}
              onTriggerSubsystemFault={(sub, dropped) => {
                const f = dropped ?? mapSandboxToFault(sub);
                setDraggingFault(null);
                void triggerFaults([f], `ECU Trigger (${sub}): ${f}`);
              }}
            />

            {xrayOpen && (
              <Suspense fallback={null}>
                <KernelXrayOverlay
                  open={xrayOpen}
                  frame={currentFrame}
                  scenario={scenario}
                  eventsUpToTick={eventsUpToTick}
                  policyExperimentLabel={policyExperimentLabel}
                  draggingFault={draggingFault}
                  onTriggerScenario={(sc) => {
                    const fault: FaultChipId =
                      sc === 'segv_planner'
                        ? 'segv_planner'
                        : sc === 'rogue_motor'
                          ? 'rogue_motor'
                          : sc === 'rogue_brake'
                            ? 'rogue_brake'
                            : sc === 'cpu_flood'
                              ? 'cpu_flood'
                              : 'kill_lidar';
                    void triggerFaults([fault]);
                  }}
                  onDropFaultOnSandbox={(fault, sub) => {
                    setDraggingFault(null);
                    const ecuFault = mapSandboxToFault(sub);
                    const pair = ecuFault === fault || fault === 'cutin_hazard' ? [ecuFault] : [fault, ecuFault];
                    void triggerFaults(pair, `X-Ray Sandbox (${sub}): ${pair.join(' + ')}`);
                  }}
                />
              </Suspense>
            )}
          </PaneErrorBoundary>
        </section>

        <PaneErrorBoundary paneName="Kernel Trace Workbench">
          <QnxKernelTraceWorkbench
          open={traceOpen}
          layout={traceLayout}
          view={traceView}
          scenario={scenario}
          evidence={evidence}
          frames={frames}
          frame={currentFrame}
          currentIndex={cursor}
          packets={tracePackets}
          selectedPacketNo={renderedSelectedPacketNo}
          followPlayhead={followPlayhead}
          filterExpr={filterExpr}
          stagedFaults={stagedFaults}
          draggingFault={draggingFault}
          targetStatus={targetStatus}
          traceSource={traceSource}
          traceSourceLabel={traceSourceLabel}
          traceLoading={traceLoading}
          traceEpoch={traceEpoch}
          brushedRange={brushedRange}
          stagePct={stagePct}
          onSetStagePct={(pct) => setStagePct(Math.round(Math.max(28, Math.min(72, pct))))}
          onStartSplitterDrag={() => handleStartSplitterDrag()}
          onBrushTickRange={handleBrushTickRange}
          onLayoutChange={setTraceLayout}
          onViewChange={setTraceView}
          onSelectPacket={(pkt) => {
            setFollowPlayhead(false);
            setSelectedPacketNo(pkt.no);
          }}
          onFollowPlayheadChange={setFollowPlayhead}
          onFilterChange={(expr) => {
            setFilterExpr(expr);
            if (!expr || !/^tick >= \d+ && tick <= \d+$/.test(expr)) {
              setBrushedRange(null);
            }
          }}
          onSeek={(idx) => {
            setPlaying(false);
            setCursor(idx);
          }}
          onDraggingFaultChange={setDraggingFault}
          onAddStagedFault={(f) =>
            setStagedFaults((prev) => (prev.includes(f) ? prev : [...prev, f]))
          }
          onRemoveStagedFault={(f) =>
            setStagedFaults((prev) => prev.filter((x) => x !== f))
          }
          onClearStage={() => setStagedFaults([])}
          onTriggerFaults={triggerFaults}
          onInjectCommand={executeCommand}
          onSwitchTraceSource={switchTraceSource}
          onConnectTarget={connectTarget}
          onPullLiveKev={pullLiveKev}
          onImportTraceFile={importTraceFile}
          onExportTrace={exportTrace}
          sessionMode={sessionMode}
          policyExperimentLabel={policyExperimentLabel}
          onRunPolicyExperiment={async (evaluation) => {
            pressedKeysRef.current.clear();
            setManualDriveEnabled(false);
            setManualDrive({ active: false, throttle: 0, brake: 0, steer: 0 });
            setDropHazardMode(false);
            setStagedFaults([]);
            setBrushedRange(null);
            setFilterExpr('');
            setCameraMenuOpen(false);
            const msg = await runPolicyExperiment(evaluation);
            setXrayOpen(true);
            return msg;
          }}
          onResetPolicyExperiment={() =>
            executeCommand({ action: 'reset', summary: 'Restored shipped immutable secpol policy' })
          }
          onReturnVerifiedCapture={() => {
            pressedKeysRef.current.clear();
            setManualDriveEnabled(false);
            setManualDrive({ active: false, throttle: 0, brake: 0, steer: 0 });
            setDropHazardMode(false);
            setStagedFaults([]);
            setBrushedRange(null);
            setFilterExpr('');
            void loadVerifiedCapturePreset('chaos_storm');
          }}
          />
        </PaneErrorBoundary>
      </main>
    </div>
  );
}

export default App;
