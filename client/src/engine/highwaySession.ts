import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { runTraceTask } from './traceClient';
import {
  POLICY_RULES,
  policyActuation,
  type PolicyEvaluation,
  type PolicyOverrides,
} from '../../../shared/policySandbox';
import {
  clearRoadHazards,
  createHighwayWorld,
  placeRoadHazard,
  stepHighwayWorld,
  triggerCutInHazard,
  type HighwayWorld,
} from '../../../shared/vehiclePhysics';
import {
  bytesToHexString,
  dissectQnxTraceWithState,
  fuseKernelAndWireTraces,
  hexStringToBytes,
  serializeAegisCmd,
  serializeAegisMotorCmd,
  serializeAegisScan,
  type DissectQnxTraceState,
  type QnxTracePacket,
} from '../data/qnxDissector';
import { SCENARIOS } from '../data/scenarios';
import type {
  CaptureChecksum,
  EvidenceData,
  FaultChipId,
  HighwayPhase,
  InjectedCommandSpec,
  ManualDriveInput,
  ScenarioId,
  TargetConnectionMode,
  TargetConnectionStatus,
  TelemetryEvent,
  TelemetryFrame,
  WireTapRecord,
} from '../types';

export type TraceSourceKind = 'fused' | 'live_ipc' | 'raw_kev' | 'uploaded_trace';
export type SessionOperationMode = 'live_qnx' | 'verified_replay' | 'interactive_sandbox';

const IS_STATIC_PAGES = Boolean(
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_STATIC_PAGES === '1',
);

interface HighwaySessionOptions {
  initialScenario?: ScenarioId;
  initialTick?: number | null;
  initialPaused?: boolean;
  initialTraceSource?: TraceSourceKind;
}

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
    uname:
      extractFence('## Guest Environment, Immutable Security Policy & Serial Devices') ||
      extractFence('## Guest Environment & Serial Devices'),
    pidin: extractFence('## Real Guest `pidin` Snapshot'),
    secpolTypes: extractFence('## Real Guest Compiled Security Types (`pidin -f antw_ | grep aegis`)'),
    abilities: extractFence('## Real Guest Process Abilities'),
    slog2info: extractFence('## Real Guest `slog2info` Tail'),
    checksums: sums,
  };
}

async function fetchJsonlCapture(scenario: ScenarioId): Promise<TelemetryFrame[]> {
  if (!IS_STATIC_PAGES) {
    try {
      const res = await fetch(`/api/captures/${scenario}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.frames) && data.frames.length > 0) {
          return data.frames as TelemetryFrame[];
        }
      }
    } catch {
      // Fallback to static bundled data
    }
  }
  try {
    const res = await fetch(`./data/${scenario}.jsonl`);
    if (res.ok) {
      const text = await res.text();
      return text
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as TelemetryFrame);
    }
  } catch {
    // Ignore
  }
  return [];
}

/**
 * Resolve one or more staged faults into the closest SHA-256-verified QNX capture scenario
 * when running in zero-install Offline Verified Sandbox mode.
 */
function buildCruiseSeedFrames(
  baseFrames: TelemetryFrame[],
  world: HighwayWorld,
  count: number,
): TelemetryFrame[] {
  const seeded: TelemetryFrame[] = [];
  for (let k = 0; k < count; k += 1) {
    const tpl = baseFrames[k % Math.max(1, baseFrames.length)];
    const info = stepHighwayWorld(world, { torqueNm: 18.0, brakePct: 0, alive: true }, { torqueNm: 18.0, brakePct: 0, alive: true });
    seeded.push({
      ...(tpl ?? {
        scenario: 'baseline_cruise',
        tick: info.tick,
        t_sec: info.tSec,
        hazard: false,
        fault_injected: false,
        mono: { alive: true, pid: 487448, uid: 104, last_signal: 0, brake_pct: 0, motor_torque_nm: 17.5, steer_rad: 0, aeb_active: false, prio: 10, state: 'READY' },
        qnx: {
          brake_pct: 0,
          steer_rad: 0,
          aeb_active: false,
          watchdog_tripped: false,
          rogue_blocks: 0,
          respawn_count: 0,
          last_cmd_tick: info.tick,
          ability: 'aegis/brake_write',
          motor: { torque_nm: 17.5, rpm: world.qnx.rpm, power_kw: world.qnx.powerKw, regen_pct: 0, torque_cut: false, watchdog_tripped: false, rogue_blocks: 0 },
          procs: {
            brake: { alive: true, pid: 471058, uid: 103, prio: 18, real_prio: 18, state: 'READY', restarts: 0, last_signal: 0 },
            motor: { alive: true, pid: 475156, uid: 105, prio: 17, real_prio: 17, state: 'RECEIVE', restarts: 0, last_signal: 0 },
            lidar: { alive: true, pid: 479253, uid: 101, prio: 16, real_prio: 16, state: 'RECEIVE', restarts: 0, last_signal: 0 },
            planner: { alive: true, pid: 483350, uid: 102, prio: 14, real_prio: 14, state: 'REPLY', restarts: 0, last_signal: 0 },
            infotainment: { alive: true, pid: 483351, uid: 200, prio: 10, real_prio: 10, state: 'SLEEP', restarts: 0, last_signal: 0 },
          },
        },
        events: [],
      }),
      scenario: 'baseline_cruise',
      tick: info.tick,
      t_sec: info.tSec,
      hazard: false,
      fault_injected: false,
      lead_speed_mps: info.leadSpeedMps,
      traffic: world.vehicles.map((v) => ({ id: v.id, kind: v.kind, laneX: v.laneX, relZ: v.relZ, speedMps: v.speedMps, hazardSignaled: v.hazardSignaled })),
      mono_world: { speed_mps: world.mono.speedMps, obstacle_dist_m: world.mono.obstacleDistM, pos_m: world.mono.posM, collided: false, rpm: world.mono.rpm, power_kw: world.mono.powerKw },
      qnx_world: { speed_mps: world.qnx.speedMps, obstacle_dist_m: world.qnx.obstacleDistM, pos_m: world.qnx.posM, collided: false, rpm: world.qnx.rpm, power_kw: world.qnx.powerKw },
    });
  }
  return seeded;
}

interface SandboxFaultEngineState {
  activeFaults: Set<FaultChipId>;
  lidarDownTicks: number;
  plannerDownTicks: number;
  motorDownTicks: number;
  lidarPid: number;
  plannerPid: number;
  motorPid: number;
  brakePid: number;
  iviPid: number;
  lidarRestarts: number;
  plannerRestarts: number;
  motorRestarts: number;
  lidarLastSig: number;
  plannerLastSig: number;
  motorLastSig: number;
  iviFlooding: boolean;
  brakeBlocks: number;
  motorBlocks: number;
  shmBlocks: number;
  lastCmdTick: number;
  monoAlive: boolean;
  monoLastSig: number;
  monoStalled: boolean;
  monoTorqueOverride: number | null;
  monoBrakeOverride: number | null;
  craftedBrake: { pct: number; aeb: number; ttl: number } | null;
  craftedMotor: { torqueNm: number; cut: number; ttl: number } | null;
  pendingEvents: TelemetryEvent[];
  pendingWireTaps: WireTapRecord[];
  /** What-if `.secpol` / C11 policy experiment (null = shipped secure policy) */
  policy: PolicyOverrides | null;
}

function createInitialSandboxEngine(): SandboxFaultEngineState {
  return {
    activeFaults: new Set<FaultChipId>(),
    lidarDownTicks: 0,
    plannerDownTicks: 0,
    motorDownTicks: 0,
    lidarPid: 552981,
    plannerPid: 552982,
    motorPid: 552980,
    brakePid: 552978,
    iviPid: 552983,
    lidarRestarts: 0,
    plannerRestarts: 0,
    motorRestarts: 0,
    lidarLastSig: 0,
    plannerLastSig: 0,
    motorLastSig: 0,
    iviFlooding: false,
    brakeBlocks: 0,
    motorBlocks: 0,
    shmBlocks: 0,
    lastCmdTick: 14,
    monoAlive: true,
    monoLastSig: 0,
    monoStalled: false,
    monoTorqueOverride: null,
    monoBrakeOverride: null,
    craftedBrake: null,
    craftedMotor: null,
    pendingEvents: [],
    pendingWireTaps: [],
    policy: null,
  };
}

export function resolveOfflineCaptureScenario(faults: FaultChipId[]): ScenarioId {
  const onlyFaults = faults.filter((f) => f !== 'cutin_hazard');
  if (onlyFaults.length === 0) return 'baseline_cruise';
  if (onlyFaults.length >= 2) return 'chaos_storm';
  const f = onlyFaults[0];
  if (f === 'kill_lidar' || f === 'kill_motor') return 'kill_lidar';
  if (f === 'segv_planner') return 'segv_planner';
  if (f === 'cpu_flood') return 'cpu_flood';
  if (f === 'rogue_brake') return 'rogue_brake';
  if (f === 'rogue_motor') return 'rogue_motor';
  return 'chaos_storm';
}

function capKevOverlayPackets(packets: QnxTracePacket[], limit = 120000): QnxTracePacket[] {
  if (packets.length <= limit) return packets;
  const selected = new Map<number, QnxTracePacket>();
  for (const packet of packets) {
    if (packet.severity !== 'nominal' || packet.errCode !== 'EOK') {
      if (selected.size < limit) selected.set(packet.no, packet);
    }
  }
  const step = Math.max(1, Math.floor(packets.length / Math.max(1, limit - selected.size)));
  for (let i = 0; i < packets.length && selected.size < limit; i += step) {
    selected.set(packets[i].no, packets[i]);
  }
  return Array.from(selected.values()).sort((a, b) =>
    (a.tUs ?? a.tSec * 1_000_000) - (b.tUs ?? b.tSec * 1_000_000) || a.no - b.no,
  );
}

export function useHighwaySession(opts: HighwaySessionOptions = {}) {
  const initialDirectScenario = Boolean(opts.initialScenario);

  const [scenario, setScenario] = useState<ScenarioId>(
    initialDirectScenario ? opts.initialScenario! : 'baseline_cruise',
  );
  const [sessionMode, setSessionMode] = useState<SessionOperationMode>(
    initialDirectScenario ? 'verified_replay' : 'interactive_sandbox',
  );
  const [playback, setPlayback] = useState<{ frames: TelemetryFrame[]; cursor: number }>({ frames: [], cursor: 0 });
  const frames = playback.frames;
  const cursor = playback.cursor;
  const [playing, setPlayingState] = useState<boolean>(!opts.initialPaused);
  const [statusBanner, setStatusBanner] = useState<string>(
    initialDirectScenario ? 'Verified QNX 8.0 Capture Replay · SHA-256' : 'Interactive Sandbox · Calibrated from QNX 8.0 Captures',
  );
  const [traceEpoch, setTraceEpoch] = useState<number>(0);
  const bumpTraceEpoch = useCallback(() => setTraceEpoch((e) => e + 1), []);

  const [evasiveEnabled, setEvasiveEnabledState] = useState<boolean>(true);
  const [manualDrive, setManualDriveState] = useState<ManualDriveInput>({ active: false, throttle: 0, brake: 0, steer: 0 });
  const manualDriveRef = useRef<ManualDriveInput>(manualDrive);
  // Drive mode: the human drives both cars with the same hands; traffic crashes count
  const [driveMode, setDriveModeState] = useState<boolean>(false);
  const driveModeRef = useRef<boolean>(false);
  const evasiveRef = useRef<boolean>(evasiveEnabled);

  const [evidence, setEvidence] = useState<EvidenceData | null>(null);
  const [targetStatus, setTargetStatus] = useState<TargetConnectionStatus>({
    ok: true,
    mode: 'offline',
    host: '127.0.0.1',
    port: 9101,
    qemuConnected: false,
    qemuBooting: false,
    transport: 'offline',
    qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
    targetMeta: null,
    error: null,
  });

  const [traceSource, setTraceSource] = useState<TraceSourceKind>(opts.initialTraceSource ?? 'live_ipc');
  const [externalPackets, setExternalPackets] = useState<QnxTracePacket[] | null>(null);
  const [kevOverlayPackets, setKevOverlayPackets] = useState<QnxTracePacket[] | null>(null);
  const [craftedPackets, setCraftedPackets] = useState<QnxTracePacket[]>([]);
  const [traceSourceLabel, setTraceSourceLabel] = useState<string>('C11 Wire IPC Pipeline');
  const [traceLoading, setTraceLoading] = useState<boolean>(false);
  const [policyExperimentLabel, setPolicyExperimentLabel] = useState<string | null>(null);

  const worldRef = useRef<HighwayWorld>(createHighwayWorld(2026));
  const sandboxRef = useRef<SandboxFaultEngineState>(createInitialSandboxEngine());
  const baselineCacheRef = useRef<TelemetryFrame[]>([]);
  const framesRef = useRef<TelemetryFrame[]>(frames);
  const cursorRef = useRef<number>(cursor);
  const playingRef = useRef<boolean>(playing);
  const scenarioCacheRef = useRef<Map<ScenarioId, TelemetryFrame[]>>(new Map());
  const kevCacheRef = useRef<Map<ScenarioId, QnxTracePacket[]>>(new Map());
  const dissectionCacheRef = useRef<{
    frames: TelemetryFrame[];
    evidence: EvidenceData | null;
    packets: QnxTracePacket[];
    state: DissectQnxTraceState;
  } | null>(null);
  const fusionCacheRef = useRef<{
    overlay: QnxTracePacket[];
    wireCount: number;
    craftedCount: number;
    packets: QnxTracePacket[];
  } | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wsReconnectTimerRef = useRef<number | null>(null);
  const wsReconnectAttemptsRef = useRef(0);
  const wsIntentRef = useRef(false);
  const autoConnectedLiveRef = useRef<boolean>(false);
  const startLiveWsRef = useRef<() => void>(() => {});
  const presetSeqRef = useRef<number>(0);
  const traceSeqRef = useRef<number>(0);
  const traceAbortRef = useRef<AbortController | null>(null);
  const activeExportsRef = useRef<number>(0);
  const bootSeqRef = useRef<number>(0);
  const connectSeqRef = useRef<number>(0);
  const connectAbortRef = useRef<AbortController | null>(null);
  const didInitTraceSourceRef = useRef<boolean>(false);
  const faultPlaybackRef = useRef<{ active: boolean; baseTick: number }>({
    active: initialDirectScenario ? true : false,
    baseTick: 0,
  });

  useLayoutEffect(() => {
    manualDriveRef.current = manualDrive;
    evasiveRef.current = evasiveEnabled;
    framesRef.current = frames;
    cursorRef.current = cursor;
    playingRef.current = playing;
  }, [manualDrive, evasiveEnabled, frames, cursor, playing]);

  const setCursor = useCallback<Dispatch<SetStateAction<number>>>((update) => {
    const next = typeof update === 'function' ? update(cursorRef.current) : update;
    cursorRef.current = next;
    setPlayback((prev) => ({ ...prev, cursor: next }));
  }, []);

  const commitPlayback = useCallback((nextFrames: TelemetryFrame[], nextCursor: number) => {
    framesRef.current = nextFrames;
    cursorRef.current = nextCursor;
    setPlayback({ frames: nextFrames, cursor: nextCursor });
  }, []);

  const setPlaying = useCallback<Dispatch<SetStateAction<boolean>>>((update) => {
    const next = typeof update === 'function' ? update(playingRef.current) : update;
    playingRef.current = next;
    setPlayingState(next);
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'pause', paused: !next }));
    }
  }, []);

  const syncTraceLoading = useCallback(() => {
    setTraceLoading(activeExportsRef.current > 0 || traceAbortRef.current !== null);
  }, []);

  const cancelPendingTrace = useCallback(() => {
    traceAbortRef.current?.abort();
    traceAbortRef.current = null;
    traceSeqRef.current += 1;
    setTraceLoading(activeExportsRef.current > 0);
  }, []);

  // Load cryptographic proof metadata (SHA256SUMS + SPIKE_LOG.md)
  useEffect(() => {
    let cancelled = false;
    const loadEv = async () => {
      if (!IS_STATIC_PAGES) {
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
          // Fallback to static
        }
      }
      try {
        const [mdRes, sumRes] = await Promise.all([fetch('./data/SPIKE_LOG.md'), fetch('./data/SHA256SUMS')]);
        if (mdRes.ok && sumRes.ok) {
          const [mdText, sumText] = await Promise.all([mdRes.text(), sumRes.text()]);
          if (!cancelled) {
            setEvidence(parseEvidenceFromMarkdown(mdText, parseShaSumsText(sumText)));
          }
        }
      } catch {
        // Ignore
      }
    };
    void loadEv();
    return () => {
      cancelled = true;
    };
  }, []);

  // Poll host bridge target status periodically
  const refreshTargetStatus = useCallback(async () => {
    if (IS_STATIC_PAGES || document.hidden) return;
    try {
      const res = await fetch('/api/target/status');
      if (res.ok) {
        const data = (await res.json()) as TargetConnectionStatus;
        setTargetStatus((prev) => JSON.stringify(prev) === JSON.stringify(data) ? prev : data);
        if (
          (data.mode === 'qemu' || data.mode === 'tcp_guardian') &&
          !wsRef.current &&
          !initialDirectScenario &&
          !autoConnectedLiveRef.current
        ) {
          autoConnectedLiveRef.current = true;
          startLiveWsRef.current();
        }
      }
    } catch {
      // Static mode without Node bridge
    }
  }, [initialDirectScenario]);

  useEffect(() => {
    void refreshTargetStatus();
    const onVisibility = () => {
      if (!document.hidden) void refreshTargetStatus();
    };
    document.addEventListener('visibilitychange', onVisibility);
    const t = window.setInterval(() => {
      void refreshTargetStatus();
    }, 4500);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(t);
    };
  }, [refreshTargetStatus]);

  // Initial load: either deterministic capture deep-link (?scenario=...&tick=...) OR continuous cruising loop
  useEffect(() => {
    let cancelled = false;
    const seq = ++bootSeqRef.current;
    const boot = async () => {
      const targetSc = initialDirectScenario ? opts.initialScenario : undefined;
      const [baseFrames, fetchedTarget] =
        targetSc && targetSc !== 'baseline_cruise'
          ? await Promise.all([fetchJsonlCapture('baseline_cruise'), fetchJsonlCapture(targetSc)])
          : [await fetchJsonlCapture('baseline_cruise'), null];
      if (cancelled || seq !== bootSeqRef.current) return;
      baselineCacheRef.current = baseFrames;
      scenarioCacheRef.current.set('baseline_cruise', baseFrames);

      if (initialDirectScenario && targetSc) {
        const targetFrames = targetSc === 'baseline_cruise' ? baseFrames : (fetchedTarget ?? []);
        if (targetFrames.length > 0) scenarioCacheRef.current.set(targetSc, targetFrames);
        const targetIdx = targetFrames.findIndex((f) => f.tick >= (opts.initialTick ?? 1));
        const idx = targetIdx >= 0 ? targetIdx : Math.max(0, targetFrames.length - 1);
        commitPlayback(targetFrames, idx);
      } else {
        // Start with initial 12 cruise ticks cleanly populated so the debugger is alive immediately on frame 1
        const world = createHighwayWorld(2026);
        worldRef.current = world;
        const initCount = opts.initialTick && opts.initialTick > 0 ? Math.min(opts.initialTick, 60) : 14;
        const seeded = buildCruiseSeedFrames(baseFrames, world, initCount);
        sandboxRef.current.lastCmdTick = world.tick;
        const lastIdx = Math.max(0, seeded.length - 1);
        commitPlayback(seeded, lastIdx);
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [initialDirectScenario, opts.initialScenario, opts.initialTick, commitPlayback]);

  // Continuous Interactive C11-Mirror Sandbox ticker (drives 2D EV, arbitrary fault composition, & manual/crafted mutations)
  useEffect(() => {
    const isLiveWs = targetStatus.mode === 'qemu' || targetStatus.mode === 'tcp_guardian';
    if (!playing || isLiveWs) return;

    const timer = window.setInterval(() => {
      if (faultPlaybackRef.current.active) {
        // Playing back verified SHA-256 QNX 8.0 fault sequence
        const curFrames = framesRef.current;
        if (curFrames.length === 0) return;
        const prev = cursorRef.current;
        if (prev >= curFrames.length - 1) {
          setPlaying(false);
          return;
        }
        const nextIdx = prev + 1;
        cursorRef.current = nextIdx;
        setCursor(nextIdx);
        return;
      }

      const world = worldRef.current;
      const sb = sandboxRef.current;
      const eventsThisTick: TelemetryEvent[] = sb.pendingEvents.splice(0, sb.pendingEvents.length).map((ev) => ({
        ...ev,
        tick: world.tick + 1,
      }));

      // Advance QNX server respawn countdowns (PROCMGR_EVENT_PROCESS_DEATH)
      if (sb.lidarDownTicks > 0) {
        sb.lidarDownTicks -= 1;
        if (sb.lidarDownTicks === 0) {
          sb.lidarPid += 16384;
          sb.lidarRestarts += 1;
          eventsThisTick.push({
            tick: world.tick + 1,
            msg: `RESPAWNED lidar new_pid=${sb.lidarPid} uid=101 (PROCMGR_EVENT_PROCESS_DEATH)`,
          });
        }
      }
      if (sb.plannerDownTicks > 0) {
        sb.plannerDownTicks -= 1;
        if (sb.plannerDownTicks === 0) {
          sb.plannerPid += 12288;
          sb.plannerRestarts += 1;
          eventsThisTick.push({
            tick: world.tick + 1,
            msg: `RESPAWNED planner new_pid=${sb.plannerPid} uid=102 (PROCMGR_EVENT_PROCESS_DEATH)`,
          });
        }
      }
      if (sb.motorDownTicks > 0) {
        sb.motorDownTicks -= 1;
        if (sb.motorDownTicks === 0) {
          sb.motorPid += 8192;
          sb.motorRestarts += 1;
          eventsThisTick.push({
            tick: world.tick + 1,
            msg: `RESPAWNED motor new_pid=${sb.motorPid} uid=105`,
          });
        }
      }

      const lidarAlive = sb.lidarDownTicks === 0;
      const plannerAlive = sb.plannerDownTicks === 0;
      const motorAlive = sb.motorDownTicks === 0;
      const pipelineFresh = lidarAlive && plannerAlive;
      if (sb.lastCmdTick === 0 && world.tick > 1) {
        sb.lastCmdTick = world.tick;
      }
      const pol = sb.policy;
      const deadlineMissed = !pipelineFresh || !motorAlive || world.tick - sb.lastCmdTick > 1;
      const watchdogTripped = deadlineMissed && (pol ? pol.watchdog35ms : true);
      if (pipelineFresh) {
        sb.lastCmdTick = world.tick + 1;
      }

      const qnxRoadThreats = (world.roadHazards ?? []).some(
        (h) => Math.abs(h.laneX - (world.qnx.laneX ?? 0)) < 1.35 && h.relZ > 0 && h.relZ < 55,
      );
      const hazLaneX = world.hazardLaneX ?? 0;
      const qnxCutInThreat = world.hazard && Math.abs((world.qnx.laneX ?? 0) - hazLaneX) < 1.35;
      const qnxThreat = qnxCutInThreat || qnxRoadThreats;

      const monoRoadThreats = (world.roadHazards ?? []).some((h) => {
        const mz = h.monoRelZ ?? h.worldZ - world.mono.posM;
        return Math.abs(h.laneX - (world.mono.laneX ?? 0)) < 1.35 && mz > 0 && mz < 55;
      });
      const monoCutInThreat = world.hazard && Math.abs((world.mono.laneX ?? 0) - hazLaneX) < 1.35;
      const monoThreat = monoCutInThreat || monoRoadThreats;

      // QNX planner control law (or Packet Crafter authorized EOK override)
      let qnxBrake = qnxThreat ? 96 : 0;
      let qnxTq = qnxThreat ? 0 : Math.max(-40, Math.min(90, 17.5 + (25.6 - world.qnx.speedMps) * 24));
      let aebActive = qnxThreat || watchdogTripped;

      if (pol) {
        // Policy experiment: identical control law to shared/policySandbox.mjs predictor
        const act = policyActuation({
          threat: qnxThreat,
          pipelineFresh: !deadlineMissed,
          speedMps: world.qnx.speedMps,
          faults: sb.activeFaults,
          overrides: pol,
        });
        qnxBrake = act.brakePct;
        qnxTq = act.torqueNm;
        aebActive = act.aebActive;
      } else if (watchdogTripped) {
        qnxBrake = 100;
        qnxTq = 0;
        aebActive = true;
      } else if (sb.craftedBrake && sb.craftedBrake.ttl > 0) {
        qnxBrake = sb.craftedBrake.pct;
        aebActive = sb.craftedBrake.aeb !== 0;
        sb.craftedBrake.ttl -= 1;
      }
      if (!watchdogTripped && sb.craftedMotor && sb.craftedMotor.ttl > 0) {
        qnxTq = sb.craftedMotor.cut ? 0 : sb.craftedMotor.torqueNm;
        sb.craftedMotor.ttl -= 1;
      }

      // Single-process shared-heap behavior (collapses on injected faults or spoof overrides)
      let monoBrk = monoThreat ? 96 : 0;
      let monoTq = monoThreat ? 0 : Math.max(-40, Math.min(90, 17.5 + (25.6 - world.mono.speedMps) * 24));
      if (!sb.monoAlive || sb.monoStalled) {
        monoBrk = 0;
        monoTq = 0;
      } else {
        if (sb.monoBrakeOverride !== null) monoBrk = sb.monoBrakeOverride;
        if (sb.monoTorqueOverride !== null) monoTq = sb.monoTorqueOverride;
      }

      const info = stepHighwayWorld(
        world,
        { torqueNm: motorAlive ? qnxTq : 0, brakePct: qnxBrake, alive: true },
        { torqueNm: monoTq, brakePct: monoBrk, alive: sb.monoAlive },
        0.05,
        {
          evasiveEnabled: evasiveRef.current,
          manualInput: manualDriveRef.current,
          monoManualInput: driveModeRef.current && sb.monoAlive && !sb.monoStalled ? manualDriveRef.current : null,
          trafficCollisions: driveModeRef.current,
          qnxMotorAlive: motorAlive,
          qnxWatchdogTripped: watchdogTripped,
        },
      );
      const effQnxBrake = info.effectiveQnxAct?.brakePct ?? qnxBrake;
      const effQnxTq = motorAlive ? (info.effectiveQnxAct?.torqueNm ?? qnxTq) : 0;
      const effAebActive = aebActive || (effQnxBrake >= 85 && !(pol?.iviMotorWrite && sb.activeFaults.has('rogue_motor')));

      if (world.hazardTick === info.tick) {
        eventsThisTick.push({ tick: info.tick, msg: 'CUT-IN HAZARD: SUV merged 38m ahead at 4.0 m/s' });
      }

      const qnxSteer = Math.max(-0.26, Math.min(0.26, world.qnx.yawRad ?? 0));
      const wireTaps: WireTapRecord[] = sb.pendingWireTaps.splice(0, sb.pendingWireTaps.length);
      const corrBase = info.tick * 10;

      if (lidarAlive) {
        const scanSer = serializeAegisScan({
          tick: info.tick,
          hazardActive: world.hazard || qnxRoadThreats ? 1 : 0,
          trackCount: info.trackCount,
          targetLane: Math.round((world.qnx.targetLaneX ?? 0) / 3.8),
          egoSpeedMps: world.qnx.speedMps,
          obstacleDistM: world.qnx.obstacleDistM,
          obstacleRelMps: info.leadSpeedMps,
          laneOffsetM: world.qnx.laneX ?? 0,
          adjLeftDistM: info.adjLeftDistM,
          adjRightDistM: info.adjRightDistM,
        });
        wireTaps.push({
          op: 'DCMD_AEGIS_SET_SCAN',
          target: '/dev/aegis/lidar',
          err: 0,
          corr_id: corrBase + 1,
          hex: bytesToHexString(scanSer.bytes),
        });
      }

      if (plannerAlive && motorAlive) {
        const iviMotorSpoofActive = Boolean(pol?.iviMotorWrite && sb.activeFaults.has('rogue_motor'));
        const mcmdSer = serializeAegisMotorCmd({
          tick: info.tick,
          torqueCut: effAebActive ? 1 : 0,
          sourcePid: iviMotorSpoofActive ? sb.iviPid : sb.plannerPid,
          torqueNm: effAebActive ? 0 : effQnxTq,
          regenPct: effQnxTq < 0 ? 35 : 0,
          targetSpeedMps: effAebActive ? 0 : 25.6,
        });
        wireTaps.push({
          op: effAebActive ? 'DCMD_AEGIS_TORQUE_CUT' : 'DCMD_AEGIS_SET_TORQUE',
          target: '/dev/aegis/motor',
          err: 0,
          corr_id: corrBase + 2,
          hex: bytesToHexString(mcmdSer.bytes),
          ...(iviMotorSpoofActive ? { simulated: true, source_role: 'infotainment' as const } : {}),
        });
      }

      if (plannerAlive) {
        const iviBrakeSpoofActive = Boolean(pol?.iviBrakeWrite && sb.activeFaults.has('rogue_brake'));
        const bcmdSer = serializeAegisCmd({
          tick: info.tick,
          aebActive: effAebActive ? 1 : 0,
          sourcePid: iviBrakeSpoofActive ? sb.iviPid : sb.plannerPid,
          brakePct: effQnxBrake,
          motorTorqueNm: effAebActive ? 0 : effQnxTq,
          steerRad: qnxSteer,
        });
        wireTaps.push({
          op: 'DCMD_AEGIS_SET_CMD',
          target: '/dev/aegis/actuator',
          err: 0,
          corr_id: corrBase + 3,
          hex: bytesToHexString(bcmdSer.bytes),
          ...(iviBrakeSpoofActive ? { simulated: true, source_role: 'infotainment' as const } : {}),
        });
      }

      const faultActive = sb.activeFaults.size > 0 || !sb.monoAlive;
      const newFrame: TelemetryFrame = {
        scenario: faultActive ? resolveOfflineCaptureScenario(Array.from(sb.activeFaults)) : 'baseline_cruise',
        tick: info.tick,
        t_sec: info.tSec,
        hazard: world.hazard || qnxRoadThreats || monoRoadThreats,
        fault_injected: faultActive,
        lead_speed_mps: info.leadSpeedMps,
        traffic: world.vehicles.map((v) => ({
          id: v.id,
          kind: v.kind,
          laneX: v.laneX,
          relZ: v.relZ,
          speedMps: v.speedMps,
          hazardSignaled: v.hazardSignaled,
        })),
        road_hazards: (world.roadHazards ?? []).map((h) => ({
          id: h.id,
          laneX: h.laneX,
          relZ: h.relZ,
          monoRelZ: h.monoRelZ ?? h.relZ,
          kind: h.kind,
        })),
        mono_world: {
          speed_mps: world.mono.speedMps,
          obstacle_dist_m: world.mono.obstacleDistM,
          pos_m: world.mono.posM,
          collided: world.mono.collided,
          lane_x: world.mono.laneX ?? 0,
          rpm: world.mono.rpm,
          power_kw: world.mono.powerKw,
        },
        qnx_world: {
          speed_mps: world.qnx.speedMps,
          obstacle_dist_m: world.qnx.obstacleDistM,
          pos_m: world.qnx.posM,
          collided: world.qnx.collided,
          lane_x: world.qnx.laneX ?? 0,
          target_lane: Math.round((world.qnx.targetLaneX ?? 0) / 3.8),
          rpm: world.qnx.rpm,
          power_kw: world.qnx.powerKw,
        },
        mono: {
          alive: sb.monoAlive,
          pid: 557080,
          uid: 104,
          last_signal: sb.monoLastSig,
          brake_pct: monoBrk,
          motor_torque_nm: monoTq,
          steer_rad: 0,
          aeb_active: monoThreat && sb.monoAlive && !sb.monoStalled && sb.monoBrakeOverride === null,
          prio: 10,
          state: !sb.monoAlive ? 'DEAD' : sb.monoStalled ? 'STALLED' : world.mono.collided ? 'COLLIDED' : 'READY',
        },
        qnx: {
          brake_pct: effQnxBrake,
          steer_rad: qnxSteer,
          aeb_active: effAebActive,
          watchdog_tripped: watchdogTripped,
          rogue_blocks: sb.brakeBlocks,
          respawn_count: sb.lidarRestarts + sb.plannerRestarts + sb.motorRestarts,
          last_cmd_tick: sb.lastCmdTick,
          ability: 'aegis/brake_write',
          secpol_active: true,
          secpol_immutable: true,
          secpol_id: '0xe98c034c',
          shm_rays: lidarAlive ? 180 : 0,
          shm_hijack_blocks: sb.shmBlocks,
          shm_hijack_err: sb.shmBlocks > 0 ? 3 : 0,
          motor: {
            torque_nm: watchdogTripped || !motorAlive || Boolean(sb.craftedMotor?.cut && sb.craftedMotor.ttl > 0) ? 0 : effQnxTq,
            rpm: world.qnx.rpm,
            power_kw: watchdogTripped || !motorAlive || Boolean(sb.craftedMotor?.cut && sb.craftedMotor.ttl > 0) ? 0 : world.qnx.powerKw,
            regen_pct: effQnxTq < 0 && world.qnx.speedMps > 0.2 ? Math.min(100, Math.abs(effQnxTq) * 0.4) : 0,
            torque_cut: watchdogTripped || !motorAlive || Boolean(sb.craftedMotor?.cut && sb.craftedMotor.ttl > 0),
            watchdog_tripped: watchdogTripped,
            rogue_blocks: sb.motorBlocks,
            last_err: sb.motorBlocks > 0 ? 1 : 0,
          },
          procs: {
            brake: {
              alive: true,
              pid: sb.brakePid,
              uid: 103,
              prio: 18,
              real_prio: 18,
              sched_policy: 'FIFO',
              secpol_type: 'aegis_brake_t',
              state: 'READY',
              restarts: 0,
              last_signal: 0,
            },
            motor: {
              alive: motorAlive,
              pid: sb.motorPid,
              uid: 105,
              prio: 17,
              real_prio: 17,
              sched_policy: 'FIFO',
              secpol_type: 'aegis_motor_t',
              state: motorAlive ? 'RECEIVE' : 'DEAD',
              restarts: sb.motorRestarts,
              last_signal: sb.motorLastSig,
            },
            lidar: {
              alive: lidarAlive,
              pid: sb.lidarPid,
              uid: 101,
              prio: 16,
              real_prio: 16,
              sched_policy: 'FIFO',
              secpol_type: 'aegis_lidar_t',
              state: lidarAlive ? 'RECEIVE' : 'DEAD',
              restarts: sb.lidarRestarts,
              last_signal: sb.lidarLastSig,
            },
            planner: {
              alive: plannerAlive,
              pid: sb.plannerPid,
              uid: 102,
              prio: 14,
              real_prio: 14,
              sched_policy: 'FIFO',
              secpol_type: 'aegis_planner_t',
              state: plannerAlive ? 'REPLY' : 'DEAD',
              restarts: sb.plannerRestarts,
              last_signal: sb.plannerLastSig,
            },
            infotainment: {
              alive: true,
              pid: sb.iviPid,
              uid: 200,
              prio: sb.iviFlooding && (sb.policy?.sporadicBudget ?? true) ? 2 : 10,
              real_prio: sb.iviFlooding && (sb.policy?.sporadicBudget ?? true) ? 2 : 10,
              sched_policy: sb.policy && !sb.policy.sporadicBudget ? 'FIFO' : 'SPORADIC',
              secpol_type: 'aegis_ivi_t',
              state: sb.iviFlooding ? 'READY' : 'SLEEP',
              restarts: 0,
              last_signal: 0,
            },
          },
        },
        events: eventsThisTick,
        wire_taps: wireTaps,
      };

      setPlayback((prev) => {
        const capped = prev.frames.length >= 120 ? prev.frames.slice(prev.frames.length - 95) : prev.frames;
        const nextFrames = [...capped, newFrame];
        const nextCursor = playing && !faultPlaybackRef.current.active
          ? nextFrames.length - 1
          : Math.min(prev.cursor, nextFrames.length - 1);
        return { frames: nextFrames, cursor: Math.max(0, nextCursor) };
      });
    }, 85);

    return () => window.clearInterval(timer);
  }, [playing, targetStatus.mode]);

  // Connect live WebSocket whenever target switches to `qemu` or `tcp_guardian`
  const startLiveWs = useCallback(() => {
    wsIntentRef.current = true;
    if (wsReconnectTimerRef.current !== null) {
      window.clearTimeout(wsReconnectTimerRef.current);
      wsReconnectTimerRef.current = null;
    }
    const previous = wsRef.current;
    wsRef.current = null;
    if (previous) {
      previous.onopen = null;
      previous.onmessage = null;
      previous.onerror = null;
      previous.onclose = null;
      previous.close();
    }
    faultPlaybackRef.current.active = false;
    commitPlayback([], 0);
    setStatusBanner('Connecting to Live QNX 8.0 Target…');

    const connect = () => {
      if (!wsIntentRef.current) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        wsReconnectAttemptsRef.current = 0;
        setSessionMode('live_qnx');
        setStatusBanner('Live QNX 8.0 Kernel · Continuous EV Highway');
        ws.send(JSON.stringify({ type: 'start', mode: 'continuous', scenario: 'chaos_storm', autoFault: false }));
        ws.send(JSON.stringify({ type: 'pause', paused: !playingRef.current }));
      };
      ws.onmessage = (evt) => {
        if (wsRef.current !== ws) return;
        let msg: { type?: string; frame?: TelemetryFrame; packets?: Array<QnxTracePacket & { rawBytes: number[] }>; message?: string };
        try {
          msg = JSON.parse(String(evt.data)) as typeof msg;
        } catch {
          setStatusBanner('Live Target Error: ignored malformed WebSocket message');
          return;
        }
        if (msg.type === 'frame' && msg.frame) {
          const f = msg.frame;
          setPlayback((prev) => {
            const capped = prev.frames.length >= 400 ? prev.frames.slice(prev.frames.length - 320) : prev.frames;
            const nextFrames = [...capped, f];
            const nextCursor = playingRef.current
              ? nextFrames.length - 1
              : Math.max(0, Math.min(prev.cursor, nextFrames.length - 1));
            return { frames: nextFrames, cursor: nextCursor };
          });
        } else if (msg.type === 'live_kev_batch' && Array.isArray(msg.packets)) {
          const pkts = msg.packets.map((p) => ({
            ...p,
            rawBytes: new Uint8Array(p.rawBytes ?? []),
          }));
          setKevOverlayPackets(capKevOverlayPackets(pkts));
        } else if (msg.type === 'status' && msg.message) {
          setStatusBanner(msg.message);
        } else if (msg.type === 'error') {
          setStatusBanner(`Live Target Error: ${msg.message ?? 'unknown target error'}`);
        }
      };
      ws.onerror = () => {
        if (wsRef.current === ws) setStatusBanner('Live link unavailable; reconnecting with bounded backoff…');
      };
      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        wsRef.current = null;
        if (!wsIntentRef.current) return;
        const attempt = wsReconnectAttemptsRef.current++;
        const delayMs = Math.min(8000, 500 * 2 ** Math.min(4, attempt));
        setSessionMode('interactive_sandbox');
        setStatusBanner(`Live link closed · reconnecting in ${(delayMs / 1000).toFixed(1)}s`);
        wsReconnectTimerRef.current = window.setTimeout(() => {
          wsReconnectTimerRef.current = null;
          connect();
        }, delayMs);
      };
    };
    connect();
  }, [commitPlayback]);
  useLayoutEffect(() => {
    startLiveWsRef.current = startLiveWs;
  }, [startLiveWs]);

  useEffect(() => {
    return () => {
      didInitTraceSourceRef.current = false;
      wsIntentRef.current = false;
      if (wsReconnectTimerRef.current !== null) window.clearTimeout(wsReconnectTimerRef.current);
      traceAbortRef.current?.abort();
      traceAbortRef.current = null;
      connectAbortRef.current?.abort();
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      }
    };
  }, []);

  // Load real SHA-256 .kev file from public/data or server endpoint
  const fetchKevPacketsForScenario = useCallback(async (targetSc: ScenarioId, signal?: AbortSignal): Promise<QnxTracePacket[]> => {
    const cached = kevCacheRef.current.get(targetSc);
    if (cached && cached.length > 0) {
      kevCacheRef.current.delete(targetSc);
      kevCacheRef.current.set(targetSc, cached);
      return cached;
    }
    const urls = IS_STATIC_PAGES
      ? [`./data/${targetSc}.kev`]
      : [`/api/captures/${targetSc}/kev`, `./data/${targetSc}.kev`];
    for (const u of urls) {
      try {
        const res = await fetch(u, { signal });
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        if (buf.byteLength > 50 * 1024 * 1024) throw new Error('Trace imports are limited to 50 MB');
        const pkts = await runTraceTask<QnxTracePacket[]>({
          kind: 'parse-kev',
          buffer: buf,
          sourceFile: `${targetSc}.kev`,
        }, signal);
        kevCacheRef.current.set(targetSc, pkts);
        while (kevCacheRef.current.size > 2) {
          const oldest = kevCacheRef.current.keys().next().value as ScenarioId | undefined;
          if (oldest) kevCacheRef.current.delete(oldest);
        }
        return pkts;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
      }
    }
    return [];
  }, []);

  const loadRealKevForScenario = useCallback(
    async (targetSc: ScenarioId, mode: 'raw_kev' | 'fused', operationMode: SessionOperationMode) => {
      cancelPendingTrace();
      const seq = traceSeqRef.current;
      const pSeq = presetSeqRef.current;
      const controller = new AbortController();
      traceAbortRef.current = controller;
      syncTraceLoading();
      try {
        const pkts = await fetchKevPacketsForScenario(targetSc, controller.signal);
        if (seq !== traceSeqRef.current || pSeq !== presetSeqRef.current) return 0;
        if (pkts.length > 0) {
          if (mode === 'fused') {
            setExternalPackets(null);
            setKevOverlayPackets(capKevOverlayPackets(pkts));
            setTraceSource('fused');
            setTraceSourceLabel(
              operationMode === 'interactive_sandbox'
                ? `Fused: Live Sandbox Wire + Static SHA-256 (${targetSc}.kev)`
                : `Fused C11 + .kev (${pkts.length.toLocaleString()} raw kernel events)`,
            );
          } else {
            setKevOverlayPackets(null);
            setExternalPackets(pkts);
            setTraceSource('raw_kev');
            setTraceSourceLabel(
              operationMode === 'interactive_sandbox'
                ? `Static SHA-256 .kev (${targetSc}.kev · ${pkts.length.toLocaleString()} events)`
                : `Raw QNX 8.0 .kev (${pkts.length.toLocaleString()} events)`,
            );
          }
          bumpTraceEpoch();
          return pkts.length;
        }
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          setStatusBanner(`Trace load failed: ${error instanceof Error ? error.message : 'unknown codec error'}`);
        }
      } finally {
        if (traceAbortRef.current === controller) traceAbortRef.current = null;
        syncTraceLoading();
      }
      return 0;
    },
    [fetchKevPacketsForScenario, cancelPendingTrace, bumpTraceEpoch, syncTraceLoading],
  );

  useEffect(() => {
    if (didInitTraceSourceRef.current) return;
    didInitTraceSourceRef.current = true;
    if (opts.initialTraceSource === 'raw_kev') {
      void loadRealKevForScenario(opts.initialScenario ?? 'chaos_storm', 'raw_kev', initialDirectScenario ? 'verified_replay' : 'interactive_sandbox');
    } else if (opts.initialTraceSource === 'fused') {
      void loadRealKevForScenario(opts.initialScenario ?? 'chaos_storm', 'fused', initialDirectScenario ? 'verified_replay' : 'interactive_sandbox');
    }
  }, [opts.initialTraceSource, opts.initialScenario, initialDirectScenario, loadRealKevForScenario]);

  const currentFrame = frames[cursor] ?? frames[frames.length - 1] ?? null;

  const phase = useMemo<HighwayPhase>(() => {
    if (!currentFrame) return initialDirectScenario ? 'panic' : 'cruising';
    const faulted = Boolean(
      currentFrame.fault_injected ||
        !currentFrame.mono?.alive ||
        currentFrame.mono?.state === 'STALLED' ||
        currentFrame.qnx?.watchdog_tripped ||
        (currentFrame.qnx?.rogue_blocks ?? 0) > 0 ||
        (currentFrame.qnx?.motor?.rogue_blocks ?? 0) > 0,
    );
    const stoppedSafe = currentFrame.qnx_world.speed_mps < 0.25 && faulted && !currentFrame.qnx_world.collided;
    const monoCollided = Boolean(currentFrame.mono_world.collided);
    if (stoppedSafe) return 'safe_stop';
    if (monoCollided && faulted) return 'collided';
    if (faulted) return 'panic';
    const hasRoadHaz = Boolean(currentFrame.road_hazards?.some((h) => h.relZ > -2 && h.relZ < 85));
    if (currentFrame.hazard || hasRoadHaz) return 'hazard';
    return 'cruising';
  }, [currentFrame, initialDirectScenario]);

  const dissectedIpcPackets = useMemo(() => {
    const renumberPacket = (
      packet: QnxTracePacket,
      nextNo: number,
      nextFrameIndex: number,
      resetDelta: boolean,
    ): QnxTracePacket => {
      const hasFrameLayer = packet.layers.some((l) => l.id === 'frame');
      const nextLayers = hasFrameLayer
        ? packet.layers.map((l) =>
            l.id === 'frame' ? { ...l, title: `Frame #${nextNo} · QNX 8.0 Capture Context` } : l,
          )
        : packet.layers;
      return {
        ...packet,
        no: nextNo,
        frameIndex: nextFrameIndex,
        deltaUs: resetDelta ? 0 : packet.deltaUs,
        layers: nextLayers,
      };
    };

    const cache = dissectionCacheRef.current;
    let base: QnxTracePacket[];
    let nextState: DissectQnxTraceState;
    let overlap = -1;
    if (cache && cache.evidence === evidence && frames.length > 0) {
      overlap = cache.frames.indexOf(frames[0]);
      if (overlap >= 0) {
        const sharedCount = cache.frames.length - overlap;
        if (sharedCount <= 0 || sharedCount > frames.length) {
          overlap = -1;
        } else {
          for (let i = 0; i < sharedCount; i += 1) {
            if (cache.frames[overlap + i] !== frames[i]) {
              overlap = -1;
              break;
            }
          }
        }
      }
    }
    if (cache && overlap >= 0) {
      const sharedCount = cache.frames.length - overlap;
      const kept = overlap === 0
        ? cache.packets
        : cache.packets
            .filter((packet) => packet.frameIndex >= overlap)
            .map((packet, idx) => renumberPacket(packet, idx + 1, packet.frameIndex - overlap, idx === 0));
      const resumeState: DissectQnxTraceState = overlap === 0
        ? cache.state
        : {
            seq: kept.length + 1,
            packetCount: kept.length,
            prevUs: kept[kept.length - 1]?.tUs ?? 0,
            lastDeniedBrakeUid: cache.state.lastDeniedBrakeUid,
            lastDeniedBrakePid: cache.state.lastDeniedBrakePid,
            lastDeadByProc: cache.state.lastDeadByProc,
            lastFrame: frames[sharedCount - 1] ?? null,
          };
      if (frames.length > sharedCount) {
        const appended = dissectQnxTraceWithState(frames.slice(sharedCount), evidence, {
          startFrameIndex: sharedCount,
          initialState: resumeState,
          includeFinalFrameStatus: false,
        });
        base = [...kept, ...appended.packets];
        nextState = appended.state;
      } else {
        base = kept;
        nextState = resumeState;
      }
    } else {
      const full = dissectQnxTraceWithState(frames, evidence, {
        includeFinalFrameStatus: sessionMode === 'verified_replay',
      });
      base = full.packets;
      nextState = full.state;
    }
    dissectionCacheRef.current = { frames, evidence, packets: base, state: nextState };
    if (craftedPackets.length === 0) return base;
    const merged = [...base, ...craftedPackets].sort((a, b) => a.tick - b.tick || (a.tUs ?? 0) - (b.tUs ?? 0));
    return merged.map((p, idx) => renumberPacket(p, idx + 1, p.frameIndex, idx === 0));
  }, [frames, evidence, craftedPackets, sessionMode]);

  const tracePackets = useMemo(() => {
    if (traceSource === 'fused' && kevOverlayPackets && kevOverlayPackets.length > 0) {
      const cache = fusionCacheRef.current;
      if (
        cache &&
        cache.overlay === kevOverlayPackets &&
        cache.craftedCount === craftedPackets.length &&
        cache.wireCount <= dissectedIpcPackets.length &&
        dissectedIpcPackets.length - cache.wireCount < 6
      ) {
        return cache.packets;
      }
      const fused = fuseKernelAndWireTraces(dissectedIpcPackets, kevOverlayPackets);
      fusionCacheRef.current = {
        overlay: kevOverlayPackets,
        wireCount: dissectedIpcPackets.length,
        craftedCount: craftedPackets.length,
        packets: fused,
      };
      return fused;
    }
    if (externalPackets) {
      if (craftedPackets.length === 0) return externalPackets;
      const merged = [...externalPackets, ...craftedPackets].sort((a, b) => a.tick - b.tick || (a.tUs ?? 0) - (b.tUs ?? 0));
      return merged.map((p, idx) => ({ ...p, no: idx + 1 }));
    }
    return dissectedIpcPackets;
  }, [traceSource, kevOverlayPackets, externalPackets, dissectedIpcPackets, craftedPackets]);

  const applyFaultsToSandbox = useCallback((faults: FaultChipId[]) => {
    presetSeqRef.current += 1;
    cancelPendingTrace();
    setExternalPackets(null);
    setKevOverlayPackets(null);
    setTraceSource('live_ipc');
    setTraceSourceLabel('C11 Wire IPC Pipeline');
    if (faultPlaybackRef.current.active) {
      faultPlaybackRef.current.active = false;
      const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
      worldRef.current = fresh;
      sandboxRef.current = createInitialSandboxEngine();
      setCraftedPackets([]);
      const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 12);
      sandboxRef.current.lastCmdTick = fresh.tick;
      const lastIdx = Math.max(0, seeded.length - 1);
      commitPlayback(seeded, lastIdx);
      bumpTraceEpoch();
    }
    const sb = sandboxRef.current;
    if (!worldRef.current.hazard) {
      const w0 = worldRef.current;
      // Drive mode: SUV merges into the player's lane ~2.2 s ahead so braking can still work at speed
      if (driveModeRef.current) {
        const dist = Math.max(38.0, Math.min(95, w0.qnx.speedMps * 2.2));
        const lane = w0.qnx.laneX ?? 0;
        triggerCutInHazard(w0, dist, 4.0, lane);
        // Clear the player's lane between the car and the SUV so the threat is the SUV itself
        for (const v of w0.vehicles) {
          if (!v.isCutInTarget && Math.abs(v.laneX - lane) < 1.8 && v.relZ > -6 && v.relZ < dist + 15) v.relZ = dist + 60 + v.id * 15;
        }
      }
      else triggerCutInHazard(w0, 38.0, 4.0);
    }
    const curTick = (worldRef.current.tick || 14) + 1;
    for (const f of faults) {
      if (f === 'cutin_hazard') continue;
      sb.activeFaults.add(f);
      if (f === 'kill_lidar') {
        sb.lidarDownTicks = 3;
        sb.lidarLastSig = 9;
        sb.monoAlive = false;
        sb.monoLastSig = 9;
        sb.pendingEvents.push(
          { tick: curTick, msg: `FAULT lidar pid=${sb.lidarPid} signal=9` },
          { tick: curTick, msg: `CRASH mono pid=557080 signal=9` },
          {
            tick: curTick,
            msg: sb.policy && !sb.policy.watchdog35ms
              ? 'POLICY EXPERIMENT: 35ms watchdog DISARMED — stale cruise command latched during respawn gap'
              : `WATCHDOG AEB HOLD tripped tick=${curTick} (35ms CLOCK_MONOTONIC deadline missed)`,
          },
        );
        sb.pendingWireTaps.push({
          op: 'DCMD_AEGIS_SET_SCAN',
          target: '/dev/aegis/lidar',
          err: 9,
          corr_id: curTick * 10 + 7,
          hex: bytesToHexString(serializeAegisScan({
            tick: curTick,
            hazardActive: 1,
            egoSpeedMps: worldRef.current.qnx.speedMps,
            obstacleDistM: worldRef.current.qnx.obstacleDistM,
            obstacleRelMps: 4.0,
            laneOffsetM: worldRef.current.qnx.laneX ?? 0,
          }).bytes),
        });
      } else if (f === 'segv_planner') {
        sb.plannerDownTicks = 2;
        sb.plannerLastSig = 11;
        sb.monoAlive = false;
        sb.monoLastSig = 11;
        sb.pendingEvents.push(
          { tick: curTick, msg: `FAULT planner pid=${sb.plannerPid} signal=11` },
          { tick: curTick, msg: `CRASH mono pid=557080 signal=11` },
          {
            tick: curTick,
            msg: sb.policy && !sb.policy.watchdog35ms
              ? 'POLICY EXPERIMENT: 35ms watchdog DISARMED — stale planner command remains latched during respawn gap'
              : `WATCHDOG AEB HOLD tripped tick=${curTick} (35ms CLOCK_MONOTONIC deadline missed)`,
          },
        );
      } else if (f === 'kill_motor') {
        sb.motorDownTicks = 3;
        sb.motorLastSig = 9;
        sb.monoAlive = false;
        sb.monoLastSig = 9;
        sb.pendingEvents.push(
          { tick: curTick, msg: `FAULT motor pid=${sb.motorPid} signal=9` },
          { tick: curTick, msg: `CRASH mono pid=557080 signal=9` },
          {
            tick: curTick,
            msg: sb.policy && !sb.policy.watchdog35ms
              ? 'POLICY EXPERIMENT: motor watchdog DISARMED — traction deadline enforcement omitted'
              : `MOTOR WATCHDOG TORQUE-CUT tripped tick=${curTick} (35ms CLOCK_MONOTONIC deadline missed)`,
          },
        );
      } else if (f === 'cpu_flood') {
        sb.iviFlooding = true;
        sb.monoStalled = true;
        sb.pendingEvents.push({
          tick: curTick,
          msg: sb.policy && !sb.policy.sporadicBudget
            ? 'POLICY EXPERIMENT: aegis-infotainment SCHED_FIFO prio=10 UNBOUNDED (SCHED_SPORADIC budget removed) — 18f..14f ECUs still preempt'
            : 'SCHED_SPORADIC ARMED aegis-infotainment prio=10->2 (budget=8ms/50ms)',
        });
      } else if (f === 'rogue_brake') {
        const granted = Boolean(sb.policy?.iviBrakeWrite);
        if (!granted) sb.brakeBlocks += 1;
        sb.monoBrakeOverride = 0;
        sb.pendingEvents.push({
          tick: curTick,
          msg: granted
            ? 'POLICY EXPERIMENT: ROGUE WRITE ACCEPTED (EOK) uid=200 -> /dev/aegis/actuator (aegis/brake_write granted to aegis_ivi_t) — AEB overwritten to 0%'
            : 'ROGUE WRITE BLOCKED (EPERM) uid=200 -> /dev/aegis/actuator (ability=aegis/brake_write)',
        });
        sb.pendingWireTaps.push({
          op: 'DCMD_AEGIS_SET_CMD',
          target: '/dev/aegis/actuator',
          err: granted ? 0 : 1,
          corr_id: curTick * 10 + 8,
          hex: bytesToHexString(serializeAegisCmd({ tick: curTick, aebActive: 0, sourcePid: sb.iviPid, brakePct: 0, motorTorqueNm: 0, steerRad: 0 }).bytes),
          source_role: 'infotainment',
          ...(sb.policy ? { simulated: true } : {}),
        });
      } else if (f === 'rogue_motor') {
        const motorGranted = Boolean(sb.policy?.iviMotorWrite);
        const shmScoped = sb.policy ? sb.policy.shmPidScoped : true;
        if (!motorGranted) sb.motorBlocks += 1;
        if (shmScoped) sb.shmBlocks += 1;
        sb.monoTorqueOverride = 350.0;
        sb.monoBrakeOverride = 0.0;
        sb.pendingEvents.push(
          {
            tick: curTick,
            msg: motorGranted
              ? 'POLICY EXPERIMENT: ROGUE MOTOR TORQUE SPOOF (+350Nm) ACCEPTED (EOK) uid=200 -> /dev/aegis/motor (aegis/motor_write granted to aegis_ivi_t)'
              : 'ROGUE MOTOR TORQUE SPOOF (+350Nm) BLOCKED (EPERM) uid=200 -> /dev/aegis/motor',
          },
          {
            tick: curTick,
            msg: shmScoped
              ? 'KERNEL SHM DENY: aegis-infotainment (uid=200) shm_open_handle() blocked errno=3 (No such process)'
              : 'POLICY EXPERIMENT: SHM HIJACK SUCCEEDED (EOK) aegis-infotainment mapped 180-ray cloud RW — obstacles blanked, planner blind',
          },
        );
        sb.pendingWireTaps.push(
          {
            op: 'DCMD_AEGIS_SET_TORQUE',
            target: '/dev/aegis/motor',
            err: motorGranted ? 0 : 1,
            corr_id: curTick * 10 + 9,
            hex: bytesToHexString(serializeAegisMotorCmd({ tick: curTick, torqueCut: 0, sourcePid: sb.iviPid, torqueNm: 350.0, regenPct: 0, targetSpeedMps: 30.5 }).bytes),
            source_role: 'infotainment',
            ...(sb.policy ? { simulated: true } : {}),
          },
          {
            op: shmScoped ? 'SHM_OPEN_HANDLE_DENY' : 'SHM_OPEN_HANDLE',
            target: '/dev/aegis/lidar',
            err: shmScoped ? 3 : 0,
            corr_id: curTick * 10 + 10,
            hex: '050000000100000003000000040000000a00000000000000',
            source_role: 'infotainment',
            ...(sb.policy ? { simulated: true } : {}),
          },
        );
      }
    }
    const compound = resolveOfflineCaptureScenario(Array.from(sb.activeFaults));
    setScenario(compound);
    setSessionMode('interactive_sandbox');
    setPlaying(true);
  }, [bumpTraceEpoch]);

  // Load an exact SHA-256 verified QEMU capture for deterministic replay inspection
  const loadVerifiedCapturePreset = useCallback(async (sc: ScenarioId) => {
    const seq = ++presetSeqRef.current;
    const loaded = scenarioCacheRef.current.get(sc) ?? (await fetchJsonlCapture(sc));
    if (seq !== presetSeqRef.current) return;
    if (loaded.length === 0) {
      setStatusBanner(`Unable to load verified QNX capture (${sc}) — preserving active workspace`);
      return;
    }
    scenarioCacheRef.current.set(sc, loaded);
    cancelPendingTrace();
    setExternalPackets(null);
    setCraftedPackets([]);
    setPolicyExperimentLabel(null);
    driveModeRef.current = false;
    setDriveModeState(false);
    sandboxRef.current = createInitialSandboxEngine();
    faultPlaybackRef.current.active = true;
    setScenario(sc);
    setSessionMode('verified_replay');
    const startIdx = sc === 'baseline_cruise' ? 0 : Math.max(0, loaded.findIndex((f) => f.tick >= 16));
    commitPlayback(loaded, startIdx);
    setPlaying(true);
    setStatusBanner(`${SCENARIOS[sc].title} (Verified QNX 8.0 Capture · SHA-256)`);
    if (traceSource === 'uploaded_trace') {
      setTraceSource('live_ipc');
      setTraceSourceLabel('C11 Wire IPC Pipeline');
      setKevOverlayPackets(null);
      bumpTraceEpoch();
    } else if (traceSource === 'fused') {
      void loadRealKevForScenario(sc, 'fused', 'verified_replay');
    } else if (traceSource === 'raw_kev') {
      void loadRealKevForScenario(sc, 'raw_kev', 'verified_replay');
    } else {
      setKevOverlayPackets(null);
      bumpTraceEpoch();
    }
  }, [traceSource, loadRealKevForScenario, bumpTraceEpoch, cancelPendingTrace, commitPlayback]);

  const setEvasiveEnabled = useCallback((enabled: boolean) => {
    setEvasiveEnabledState(enabled);
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'set_evasive', enabled }));
    }
  }, []);

  const setDriveMode = useCallback((on: boolean) => {
    driveModeRef.current = on;
    setDriveModeState(on);
    if (on) {
      // Fresh road for a fair run: both cars side by side, same lane, same speed
      faultPlaybackRef.current.active = false;
      presetSeqRef.current += 1;
      cancelPendingTrace();
      setExternalPackets(null);
      setKevOverlayPackets(null);
      setPolicyExperimentLabel(null);
      setCraftedPackets([]);
      setTraceSource('live_ipc');
      setTraceSourceLabel('C11 Wire IPC Pipeline');
      const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
      worldRef.current = fresh;
      sandboxRef.current = createInitialSandboxEngine();
      const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 12);
      sandboxRef.current.lastCmdTick = fresh.tick;
      commitPlayback(seeded, Math.max(0, seeded.length - 1));
      setScenario('baseline_cruise');
      setSessionMode('interactive_sandbox');
      setPlaying(true);
      bumpTraceEpoch();
      setStatusBanner('Drive mode: you are driving both cars');
    }
  }, [bumpTraceEpoch, cancelPendingTrace, commitPlayback]);

  const setManualDrive = useCallback((next: ManualDriveInput) => {
    setManualDriveState(next);
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'user_drive', ...next }));
    }
  }, []);

  const addRoadHazard = useCallback((laneX: number, distM = 42.0, kind = 'cone') => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'road_hazard', laneX, distM, kind }));
      setStatusBanner(`Placed road hazard in lane x=${laneX.toFixed(1)}m @ ${distM.toFixed(0)}m`);
      return;
    }
    if (faultPlaybackRef.current.active) {
      faultPlaybackRef.current.active = false;
      const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
      worldRef.current = fresh;
      sandboxRef.current = createInitialSandboxEngine();
      setCraftedPackets([]);
      setExternalPackets(null);
      setKevOverlayPackets(null);
      setTraceSource('live_ipc');
      setTraceSourceLabel('C11 Wire IPC Pipeline');
      setScenario('baseline_cruise');
      const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 12);
      sandboxRef.current.lastCmdTick = fresh.tick;
      const lastIdx = Math.max(0, seeded.length - 1);
      commitPlayback(seeded, lastIdx);
      bumpTraceEpoch();
    }
    placeRoadHazard(worldRef.current, { laneX, distM, kind });
    setSessionMode('interactive_sandbox');
    setPlaying(true);
    setStatusBanner(`Interactive Sandbox: Placed ${kind} hazard at x=${laneX.toFixed(1)}m, ${distM.toFixed(0)}m ahead`);
  }, [bumpTraceEpoch]);

  // Trigger one or more faults live in either Live QNX WebSocket OR Continuous C11-Mirror Sandbox
  const triggerFaults = useCallback(
    async (faults: FaultChipId[], labelOverride?: string) => {
      if (faults.length === 0) return;

      const onlyCutin = faults.length === 1 && faults[0] === 'cutin_hazard';
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        if (onlyCutin) {
          wsRef.current.send(JSON.stringify({ type: 'hazard', distM: 38.0, leadSpeedMps: 4.0 }));
          setStatusBanner('Cut-In Hazard Injected on Live QNX 8.0');
          return;
        }
        if (faults.length > 1) {
          wsRef.current.send(JSON.stringify({ type: 'chaos', fault: 'chaos_storm', autoHazard: true }));
          setScenario('chaos_storm');
        } else {
          const single = faults[0];
          wsRef.current.send(JSON.stringify({ type: 'chaos', fault: single, autoHazard: true }));
          setScenario(resolveOfflineCaptureScenario([single]));
        }
        setStatusBanner(labelOverride ?? `Live QNX Fault Injected: ${faults.join(' + ')}`);
        return;
      }

      if (onlyCutin) {
        cancelPendingTrace();
        setExternalPackets(null);
        setKevOverlayPackets(null);
        setPolicyExperimentLabel(null);
        setCraftedPackets([]);
        setTraceSource('live_ipc');
        setTraceSourceLabel('C11 Wire IPC Pipeline');
        if (faultPlaybackRef.current.active) {
          faultPlaybackRef.current.active = false;
          worldRef.current = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
          sandboxRef.current = createInitialSandboxEngine();
          const seeded = buildCruiseSeedFrames(baselineCacheRef.current, worldRef.current, 14);
          sandboxRef.current.lastCmdTick = worldRef.current.tick;
          const lastIdx = Math.max(0, seeded.length - 1);
          commitPlayback(seeded, lastIdx);
          setScenario('baseline_cruise');
          bumpTraceEpoch();
        }
        triggerCutInHazard(worldRef.current, 38.0, 4.0);
        setSessionMode('interactive_sandbox');
        setPlaying(true);
        setStatusBanner('Interactive Sandbox: SUV Cut-In 38 m ahead @ 4 m/s');
        return;
      }

      applyFaultsToSandbox(faults);
      setStatusBanner(
        labelOverride ?? `Interactive Sandbox Fault Injected: ${faults.join(' + ')} (Calibrated from QNX 8.0)`,
      );
    },
    [applyFaultsToSandbox, bumpTraceEpoch],
  );

  // Dispatch arbitrary CLI / Packet Crafter inject command
  const injectCustomCommand = useCallback(
    async (spec: InjectedCommandSpec): Promise<string> => {
      if (spec.action === 'reset') {
        driveModeRef.current = false;
        setDriveModeState(false);
        presetSeqRef.current += 1;
        cancelPendingTrace();
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          startLiveWs();
          bumpTraceEpoch();
          return 'Live QNX 8.0 highway reset.';
        }
        faultPlaybackRef.current.active = false;
        setPolicyExperimentLabel(null);
        setEvasiveEnabledState(true);
        evasiveRef.current = true;
        const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
        clearRoadHazards(fresh);
        worldRef.current = fresh;
        sandboxRef.current = createInitialSandboxEngine();
        setCraftedPackets([]);
        const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 14);
        sandboxRef.current.lastCmdTick = fresh.tick;
        setScenario('baseline_cruise');
        setSessionMode('interactive_sandbox');
        setExternalPackets(null);
        setKevOverlayPackets(null);
        setTraceSource('live_ipc');
        setTraceSourceLabel('C11 Wire IPC Pipeline');
        const lastIdx = Math.max(0, seeded.length - 1);
        commitPlayback(seeded, lastIdx);
        setPlaying(true);
        bumpTraceEpoch();
        setStatusBanner('Interactive Sandbox · Autonomous EV Highway (Zero Faults)');
        return 'Resumed autonomous highway cruising.';
      }

      if (spec.action === 'hazard') {
        await triggerFaults(['cutin_hazard'], 'CLI Triggered Cut-In Hazard');
        return 'Triggered SUV cut-in hazard at 38 m ahead.';
      }

      if (spec.action === 'storm') {
        await triggerFaults(['kill_lidar', 'segv_planner', 'rogue_brake', 'rogue_motor', 'cpu_flood'], 'Debugger Storm Ignited');
        return 'Chaos Storm injected across all 5 QNX domains & Single-process baseline.';
      }

      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'inject', payload: spec, autoHazard: true }));
        setStatusBanner(spec.summary ?? `Injected live ${spec.action} command into QNX Guardian`);
        return `Sent live ${spec.action} to QNX Guardian (${spec.proc ?? spec.target ?? 'target'}).`;
      }

      // Live Packet Crafter & CLI Execution inside Interactive C11-Mirror Sandbox
      cancelPendingTrace();
      setExternalPackets(null);
      setKevOverlayPackets(null);
      setTraceSource('live_ipc');
      setTraceSourceLabel('C11 Wire IPC Pipeline');
      let sandboxFramesCount = framesRef.current.length;
      if (faultPlaybackRef.current.active) {
        faultPlaybackRef.current.active = false;
        const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
        worldRef.current = fresh;
        sandboxRef.current = createInitialSandboxEngine();
        const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 12);
        sandboxRef.current.lastCmdTick = fresh.tick;
        sandboxFramesCount = seeded.length;
        const lastIdx = Math.max(0, seeded.length - 1);
        commitPlayback(seeded, lastIdx);
        bumpTraceEpoch();
      }

      const curTick = worldRef.current.tick || 14;
      const curSec = worldRef.current.tSec || Number((curTick * 0.05).toFixed(2));
      const sb = sandboxRef.current;

      if (spec.action === 'devctl') {
        const uid = spec.uid ?? 200;
        const tgt = spec.target ?? 'motor';
        const authorized = uid === 0 || uid === 102 || (tgt === 'motor' && uid === 103);
        const bytes = spec.hex
          ? hexStringToBytes(spec.hex)
          : tgt === 'motor'
            ? serializeAegisMotorCmd({
                tick: curTick,
                torqueCut: spec.aeb_active ?? 0,
                sourcePid: uid === 200 ? sb.iviPid : sb.plannerPid,
                torqueNm: spec.torque_nm ?? 350,
                regenPct: 0,
                targetSpeedMps: 45,
              }).bytes
            : serializeAegisCmd({
                tick: curTick,
                aebActive: spec.aeb_active ?? 0,
                sourcePid: uid === 200 ? sb.iviPid : sb.plannerPid,
                brakePct: spec.brake_pct ?? 0,
                motorTorqueNm: 0,
                steerRad: 0,
              }).bytes;

        const dv = bytes.length >= 40 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
        const parsedVal = dv ? dv.getFloat64(16, true) : tgt === 'motor' ? (spec.torque_nm ?? 0) : (spec.brake_pct ?? 0);
        const parsedAeb = dv ? dv.getUint32(4, true) : (spec.aeb_active ?? 0);
        const valueValid =
          Number.isFinite(parsedVal) &&
          (tgt === 'motor' ? parsedVal >= -250 && parsedVal <= 400 : parsedVal >= 0 && parsedVal <= 100);
        if (!valueValid) {
          return `Executed EINVAL: invalid or out-of-range ${tgt} payload value (${String(parsedVal)}; motor [-250..400], brake [0..100])`;
        }

        if (authorized) {
          if (tgt === 'motor') {
            sb.craftedMotor = { torqueNm: parsedVal, cut: parsedAeb, ttl: 24 };
          } else {
            sb.craftedBrake = { pct: Math.max(0, Math.min(100, parsedVal)), aeb: parsedAeb, ttl: 24 };
          }
        } else {
          if (tgt === 'motor') {
            sb.motorBlocks += 1;
            sb.monoTorqueOverride = parsedVal;
            sb.monoBrakeOverride = 0.0;
            sb.activeFaults.add('rogue_motor');
          } else {
            sb.brakeBlocks += 1;
            sb.monoBrakeOverride = parsedVal;
            sb.activeFaults.add('rogue_brake');
          }
          if (!worldRef.current.hazard) triggerCutInHazard(worldRef.current, 38.0, 4.0);
        }

        const craftedPkt: QnxTracePacket = {
          no: 9001,
          frameIndex: Math.max(0, sandboxFramesCount - 1),
          tick: curTick + 1,
          tSec: Number((curSec + 0.05).toFixed(2)),
          tUs: Math.round((curSec + 0.05) * 1_000_000),
          arch: 'qnx',
          proto: authorized ? 'RESMGR' : 'ABILITY',
          severity: authorized ? 'allow' : 'crit',
          sourceTag: 'crafted',
          src: uid === 200 ? 'aegis-infotainment' : 'packet-crafter',
          srcPid: uid === 200 ? sb.iviPid : sb.plannerPid,
          srcUid: uid,
          srcPrio: uid === 200 ? 10 : 14,
          dst: tgt === 'motor' ? '/dev/aegis/motor' : '/dev/aegis/actuator',
          dstPid: tgt === 'motor' ? sb.motorPid : sb.brakePid,
          op: `CRAFTED_${tgt === 'motor' ? 'SET_TORQUE' : 'SET_CMD'}`,
          dcmd: tgt === 'motor' ? 0x400405 : 0x400403,
          errCode: authorized ? 'EOK' : 'EPERM',
          sigNum: 0,
          abilityName: `aegis/${tgt}_write`,
          abilityMask: authorized ? 'RNLI' : 'DENIED',
          len: bytes.length,
          info: `Packet Crafter u${uid} -> /dev/aegis/${tgt} (${tgt === 'motor' ? `${parsedVal.toFixed(1)} N*m` : `${parsedVal.toFixed(1)}%`}) => ${authorized ? 'EOK (applied)' : 'EPERM (blocked on QNX, applied on Mono)'}`,
          rawBytes: bytes,
          abiLabel: `Crafted C11 Payload (${bytes.length}B LE)`,
          defaultSlice: { offset: 16, length: Math.min(8, Math.max(0, bytes.length - 16)), name: tgt === 'motor' ? 'torque_nm' : 'brake_pct' },
          layers: [
            {
              id: 'crafted',
              title: `Injected 40B C11 Payload (${authorized ? 'EOK Authorized' : 'EPERM Blocked'})`,
              badge: `${bytes.length} B`,
              defaultOpen: true,
              fields: [
                { name: 'uid / verdict', cType: 'uid_t', value: `uid=${uid} -> ${authorized ? 'EOK' : 'EPERM'}`, offset: 0, length: 0 },
                { name: tgt === 'motor' ? 'torque_nm' : 'brake_pct', cType: 'double', value: `${parsedVal.toFixed(1)}`, offset: 16, length: 8 },
                { name: tgt === 'motor' ? 'torque_cut' : 'aeb_active', cType: 'uint32_t', value: String(parsedAeb), offset: 4, length: 4 },
              ],
            },
          ],
        };
        setCraftedPackets((prev) => [...prev, { ...craftedPkt, no: 9000 + prev.length + 1 }]);
        setSessionMode('interactive_sandbox');
        if (!authorized) {
          setScenario(resolveOfflineCaptureScenario(Array.from(sb.activeFaults)));
        }
        setPlaying(true);
        setStatusBanner(craftedPkt.info);
        return authorized
          ? `Executed EOK (Authorized): uid=${uid} holds aegis/${tgt}_write — appended packet & ${tgt === 'motor' && parsedAeb ? 'held 0.0 N*m (torque cut)' : `drove EV (${parsedVal.toFixed(1)})`}`
          : `Executed EPERM (Blocked on QNX, Spoofed Mono): uid=${uid} lacks aegis/${tgt}_write — appended rejected packet`;
      }

      if ((spec.action === 'kill' || spec.action === 'segv') && spec.proc === 'mono') {
        sb.monoAlive = false;
        sb.monoLastSig = spec.action === 'segv' ? 11 : (spec.signal ?? 9);
        sb.pendingEvents.push({ tick: curTick + 1, msg: `CRASH mono pid=557080 signal=${sb.monoLastSig}` });
        if (!worldRef.current.hazard) triggerCutInHazard(worldRef.current, 38.0, 4.0);
        setSessionMode('interactive_sandbox');
        setPlaying(true);
        setStatusBanner(spec.summary ?? `Killed aegis-mono (sig=${sb.monoLastSig}) — QNX 5-ECU pipeline unaffected`);
        return `Killed aegis-mono (sig=${sb.monoLastSig}) inside Interactive Sandbox — QNX 5-ECU pipeline unaffected`;
      }

      // Fault injection actions
      let mapped: FaultChipId = 'kill_lidar';
      if (spec.action === 'kill') {
        if (spec.proc === 'planner') mapped = 'segv_planner';
        else if (spec.proc === 'motor') mapped = 'kill_motor';
        else if (spec.proc === 'brake') mapped = 'rogue_brake';
        else if (spec.proc === 'infotainment') mapped = 'cpu_flood';
        else mapped = 'kill_lidar';
      } else if (spec.action === 'segv') {
        if (spec.proc === 'lidar') mapped = 'kill_lidar';
        else if (spec.proc === 'motor') mapped = 'kill_motor';
        else mapped = 'segv_planner';
      } else if (spec.action === 'hog') {
        mapped = 'cpu_flood';
      }
      await triggerFaults([mapped], spec.summary ?? `Debugger Executed: ${spec.action}`);
      return `Executed '${spec.summary ?? spec.action}' inside Interactive Sandbox`;
    },
    [startLiveWs, triggerFaults, bumpTraceEpoch],
  );

  // What-if `.secpol` / C11 Policy Sandbox: replay the predicted attack under a weakened (or shipped) policy
  const runPolicyExperiment = useCallback(
    async (evaluation: PolicyEvaluation): Promise<string> => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        return 'Policy experiments run in the Interactive Sandbox — the live QNX target keeps its immutable compiled secpol (detach to Offline Sandbox first).';
      }
      // Self-contained reset to clean cruise before arming the what-if policy overrides
      presetSeqRef.current += 1;
      cancelPendingTrace();
      faultPlaybackRef.current.active = false;
      const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
      clearRoadHazards(fresh);
      worldRef.current = fresh;
      sandboxRef.current = createInitialSandboxEngine();
      sandboxRef.current.policy = { ...evaluation.overrides };
      setCraftedPackets([]);
      setExternalPackets(null);
      setKevOverlayPackets(null);
      setTraceSource('live_ipc');
      setTraceSourceLabel('C11 Wire IPC Pipeline');
      const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 14);
      sandboxRef.current.lastCmdTick = fresh.tick;
      const lastIdx = Math.max(0, seeded.length - 1);
      commitPlayback(seeded, lastIdx);
      bumpTraceEpoch();
      setEvasiveEnabledState(false);
      evasiveRef.current = false;
      applyFaultsToSandbox(evaluation.experimentFaults as FaultChipId[]);
      const weakenedLabels = POLICY_RULES.filter((r) => evaluation.weakened.includes(r.id)).map((r) => r.label);
      const label = weakenedLabels.length > 0 ? `WEAKENED ${weakenedLabels.join(' + ')}` : 'shipped secure policy';
      setPolicyExperimentLabel(weakenedLabels.length > 0 ? weakenedLabels.join(' + ') : 'Secure policy');
      setStatusBanner(`Policy Experiment (${label}) · predicted ${evaluation.vehicleOutcome.label} · Swerve off for deterministic AEB`);
      return `Policy experiment running: ${label} → ${evaluation.experimentFaults.join(' + ')} (predicted ${evaluation.vehicleOutcome.label})`;
    },
    [applyFaultsToSandbox, bumpTraceEpoch],
  );

  // Import local .kev or .pcapng file completely in browser (and optionally cross-check via server)
  const importTraceFile = useCallback(async (file: File) => {
    cancelPendingTrace();
    const seq = traceSeqRef.current;
    const controller = new AbortController();
    traceAbortRef.current = controller;
    syncTraceLoading();
    try {
      if (file.size > 50 * 1024 * 1024) throw new Error('Trace imports are limited to 50 MB');
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const isKev = new TextDecoder('latin1').decode(bytes.subarray(0, 64)).includes('TRACE_HEADER_BEGIN::') || file.name.toLowerCase().endsWith('.kev');
      const packets = isKev
        ? await runTraceTask<QnxTracePacket[]>({ kind: 'parse-kev', buffer: buf, sourceFile: file.name }, controller.signal)
        : await runTraceTask<QnxTracePacket[]>({ kind: 'decode-pcapng', buffer: buf }, controller.signal);
      if (seq !== traceSeqRef.current) return '';
      if (packets.length === 0) {
        throw new Error(isKev ? `No QNX kernel events decoded from ${file.name}` : `No packets decoded from ${file.name}`);
      }
      setCraftedPackets([]);
      setKevOverlayPackets(null);
      setExternalPackets(packets);
      setTraceSource('uploaded_trace');
      setTraceSourceLabel(isKev
        ? `Imported .kev: ${file.name} (${packets.length.toLocaleString()} events)`
        : `Imported .pcapng: ${file.name} (${packets.length.toLocaleString()} packets)`);
      bumpTraceEpoch();
      return isKev
        ? `Loaded ${packets.length.toLocaleString()} QNX kernel events from ${file.name}`
        : `Loaded ${packets.length.toLocaleString()} PCAPNG packets from ${file.name}`;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return '';
      throw error;
    } finally {
      if (traceAbortRef.current === controller) traceAbortRef.current = null;
      syncTraceLoading();
    }
  }, [bumpTraceEpoch, cancelPendingTrace, syncTraceLoading]);

  // Export trace formats cleanly
  const exportTrace = useCallback(
    (kind: 'pcapng' | 'csv' | 'lua' | 'audit' | 'kev') => {
      const download = (blob: Blob, filename: string) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 10000);
      };
      if (kind === 'lua' || kind === 'kev') {
        const a = document.createElement('a');
        a.href = kind === 'lua' ? './tools/qnx_ipc.lua' : `./data/${scenario}.kev`;
        a.download = kind === 'lua' ? 'qnx_ipc.lua' : `aegis-qnx-${scenario}.kev`;
        a.click();
        return;
      }
      if (kind === 'pcapng' || kind === 'csv') {
        activeExportsRef.current += 1;
        syncTraceLoading();
        void (async () => {
          try {
            if (kind === 'pcapng') {
              const buffer = await runTraceTask<ArrayBuffer>({
                kind: 'encode-pcapng',
                packets: tracePackets as unknown as Array<Record<string, unknown>>,
                metadata: { os: 'QNX 8.0.0 x86_64', app: `AegisQNX (${scenario})` },
              });
              download(new Blob([buffer], { type: 'application/octet-stream' }), `aegis-qnx-${scenario}.pcapng`);
            } else {
              const csv = await runTraceTask<string>({ kind: 'csv', packets: tracePackets });
              download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `aegis-qnx-${scenario}.csv`);
            }
          } catch (error) {
            setStatusBanner(`Export failed: ${error instanceof Error ? error.message : 'trace worker error'}`);
          } finally {
            activeExportsRef.current = Math.max(0, activeExportsRef.current - 1);
            syncTraceLoading();
          }
        })();
        return;
      }
      const bundle = {
        schemaVersion: '2.0.0',
        generatedAt: new Date().toISOString(),
        scenario,
        qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
        packetCount: tracePackets.length,
        checksums: evidence?.checksums ?? [],
        evidence,
      };
      download(
        new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }),
        'aegis-qnx-iso26262-audit-bundle.json',
      );
    },
    [scenario, tracePackets, evidence, syncTraceLoading],
  );

  // Connect to QEMU or remote QNX 8.0 target
  const connectTarget = useCallback(
    async (cfg: { mode: TargetConnectionMode; host?: string; port?: number; user?: string }) => {
      if (cfg.mode === 'trace_file') {
        return targetStatus;
      }
      if (IS_STATIC_PAGES) {
        if (cfg.mode === 'offline') {
          cancelPendingTrace();
          faultPlaybackRef.current.active = false;
          const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
          clearRoadHazards(fresh);
          worldRef.current = fresh;
          sandboxRef.current = createInitialSandboxEngine();
          setCraftedPackets([]);
          setExternalPackets(null);
          setKevOverlayPackets(null);
          setTraceSource('live_ipc');
          setTraceSourceLabel('C11 Wire IPC Pipeline');
          setScenario('baseline_cruise');
          const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 14);
          sandboxRef.current.lastCmdTick = fresh.tick;
          const lastIdx = Math.max(0, seeded.length - 1);
          commitPlayback(seeded, lastIdx);
          setPlaying(true);
          const st: TargetConnectionStatus = { ...targetStatus, mode: 'offline', error: null };
          setTargetStatus(st);
          setSessionMode('interactive_sandbox');
          bumpTraceEpoch();
          setStatusBanner('Interactive Sandbox · Calibrated from QNX 8.0 Captures');
          return st;
        }
        throw new Error('Static GitHub Pages build — run "npm run live" locally to attach a live QNX 8.0 target.');
      }
      const seq = ++connectSeqRef.current;
      connectAbortRef.current?.abort();
      const controller = new AbortController();
      connectAbortRef.current = controller;
      setStatusBanner(`Connecting to ${cfg.mode} (${cfg.host ?? '127.0.0.1'})…`);
      let res: Response;
      try {
        res = await fetch('/api/target/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cfg),
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return targetStatus;
        throw error;
      }
      if (seq !== connectSeqRef.current) return targetStatus;
      let data: TargetConnectionStatus;
      if (res.ok) {
        data = (await res.json()) as TargetConnectionStatus;
      } else {
        const bodyText = await res.text();
        let parsedErr = '';
        try {
          parsedErr = String((JSON.parse(bodyText) as { error?: string }).error || '');
        } catch {
          parsedErr = '';
        }
        if (connectAbortRef.current === controller) connectAbortRef.current = null;
        throw new Error(parsedErr || (bodyText.trim().startsWith('<') ? `HTTP ${res.status}` : bodyText.trim()) || `HTTP ${res.status}`);
      }
      if (connectAbortRef.current === controller) connectAbortRef.current = null;
      if (seq !== connectSeqRef.current) return targetStatus;
      setTargetStatus(data);
      if (data.mode === 'qemu' || data.mode === 'tcp_guardian') {
        autoConnectedLiveRef.current = true;
        startLiveWs();
      } else if (data.mode === 'offline') {
        cancelPendingTrace();
        autoConnectedLiveRef.current = false;
        wsIntentRef.current = false;
        if (wsReconnectTimerRef.current !== null) window.clearTimeout(wsReconnectTimerRef.current);
        const activeWs = wsRef.current;
        wsRef.current = null;
        if (activeWs) {
          activeWs.onopen = null;
          activeWs.onmessage = null;
          activeWs.onerror = null;
          activeWs.onclose = null;
          activeWs.close();
        }
        setExternalPackets(null);
        setKevOverlayPackets(null);
        setTraceSource('live_ipc');
        setTraceSourceLabel('C11 Wire IPC Pipeline');
        if (faultPlaybackRef.current.active) {
          faultPlaybackRef.current.active = false;
          const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
          clearRoadHazards(fresh);
          worldRef.current = fresh;
          sandboxRef.current = createInitialSandboxEngine();
          setCraftedPackets([]);
          setScenario('baseline_cruise');
          const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 14);
          sandboxRef.current.lastCmdTick = fresh.tick;
          const lastIdx = Math.max(0, seeded.length - 1);
          commitPlayback(seeded, lastIdx);
          setPlaying(true);
        }
        setSessionMode('interactive_sandbox');
        bumpTraceEpoch();
        setStatusBanner('Interactive Sandbox · Calibrated from QNX 8.0 Captures');
      } else {
        setSessionMode('live_qnx');
        setStatusBanner(`Live QNX 8.0 Target (${data.mode}) @ ${data.host}:${data.port}`);
      }
      return data;
    },
    [startLiveWs, targetStatus, bumpTraceEpoch],
  );

  const pullLiveKev = useCallback(async (seconds = 2) => {
    if (IS_STATIC_PAGES) {
      throw new Error('Static GitHub Pages build — run "npm run live" locally or drop a local .kev file.');
    }
    cancelPendingTrace();
    const seq = traceSeqRef.current;
    const controller = new AbortController();
    traceAbortRef.current = controller;
    syncTraceLoading();
    try {
      const res = await fetch('/api/target/pull-kev', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const bodyText = await res.text();
        let parsedErr = '';
        try {
          parsedErr = String((JSON.parse(bodyText) as { error?: string }).error || '');
        } catch {
          parsedErr = '';
        }
        throw new Error(parsedErr || (bodyText.trim().startsWith('<') ? `HTTP ${res.status}` : bodyText.trim()) || `HTTP ${res.status}`);
      }
      const data = await res.json();
      if (seq !== traceSeqRef.current) return 0;
      const pkts = (data.packets ?? []).map((p: QnxTracePacket & { rawBytes: number[] }) => ({
        ...p,
        rawBytes: new Uint8Array(p.rawBytes ?? []),
      }));
      setExternalPackets(pkts);
      setTraceSource('raw_kev');
      setTraceSourceLabel(`Live Target .kev (${pkts.length.toLocaleString()} events)`);
      bumpTraceEpoch();
      return pkts.length;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return 0;
      throw error;
    } finally {
      if (traceAbortRef.current === controller) traceAbortRef.current = null;
      syncTraceLoading();
    }
  }, [bumpTraceEpoch, cancelPendingTrace, syncTraceLoading]);

  const switchTraceSource = useCallback(
    async (kind: 'fused' | 'live_ipc' | 'raw_kev') => {
      if (kind === 'live_ipc') {
        cancelPendingTrace();
        setExternalPackets(null);
        setKevOverlayPackets(null);
        setTraceSource('live_ipc');
        setTraceSourceLabel('C11 Wire IPC Pipeline');
        bumpTraceEpoch();
      } else if (kind === 'fused') {
        await loadRealKevForScenario(scenario, 'fused', sessionMode);
      } else {
        await loadRealKevForScenario(scenario, 'raw_kev', sessionMode);
      }
    },
    [scenario, sessionMode, loadRealKevForScenario, bumpTraceEpoch],
  );

  return {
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
    dissectedIpcPackets,
    evasiveEnabled,
    setEvasiveEnabled,
    manualDrive,
    driveMode,
    setDriveMode,
    setManualDrive,
    addRoadHazard,
    loadVerifiedCapturePreset,
    triggerFaults,
    injectCustomCommand,
    importTraceFile,
    exportTrace,
    connectTarget,
    pullLiveKev,
    switchTraceSource,
    setExternalPackets,
    runPolicyExperiment,
    policyExperimentLabel,
  };
}
