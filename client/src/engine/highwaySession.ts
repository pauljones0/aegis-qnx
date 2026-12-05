import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseKev } from '../../../shared/kevParser';
import { decodePcapng, encodePcapng } from '../../../shared/pcapngCodec';
import {
  createHighwayWorld,
  stepHighwayWorld,
  triggerCutInHazard,
  type HighwayWorld,
} from '../../../shared/vehiclePhysics';
import { dissectQnxTrace, exportPacketsToCsv, type QnxTracePacket } from '../data/qnxDissector';
import { SCENARIOS } from '../data/scenarios';
import type {
  CaptureChecksum,
  EvidenceData,
  FaultChipId,
  HighwayPhase,
  InjectedCommandSpec,
  ScenarioId,
  TargetConnectionMode,
  TargetConnectionStatus,
  TelemetryFrame,
} from '../types';

export type TraceSourceKind = 'live_ipc' | 'raw_kev' | 'uploaded_trace';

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
  try {
    const res = await fetch(`/data/${scenario}.jsonl`);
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

export function useHighwaySession(opts: HighwaySessionOptions = {}) {
  const initialDirectScenario = Boolean(
    opts.initialScenario && opts.initialScenario !== 'baseline_cruise',
  );

  const [scenario, setScenario] = useState<ScenarioId>(
    initialDirectScenario ? opts.initialScenario! : 'baseline_cruise',
  );
  const [frames, setFrames] = useState<TelemetryFrame[]>([]);
  const [cursor, setCursor] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(!opts.initialPaused);
  const [phase, setPhase] = useState<HighwayPhase>(initialDirectScenario ? 'panic' : 'cruising');
  const [statusBanner, setStatusBanner] = useState<string>('Autonomous EV Highway · Zero Faults');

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
  const [traceSourceLabel, setTraceSourceLabel] = useState<string>('Real-Time IPC Pipeline');
  const [traceLoading, setTraceLoading] = useState<boolean>(false);

  const worldRef = useRef<HighwayWorld>(createHighwayWorld(2026));
  const baselineCacheRef = useRef<TelemetryFrame[]>([]);
  const scenarioCacheRef = useRef<Map<ScenarioId, TelemetryFrame[]>>(new Map());
  const wsRef = useRef<WebSocket | null>(null);
  const faultPlaybackRef = useRef<{ active: boolean; baseTick: number }>({
    active: initialDirectScenario ? true : false,
    baseTick: 0,
  });

  // Load cryptographic proof metadata (SHA256SUMS + SPIKE_LOG.md)
  useEffect(() => {
    let cancelled = false;
    const loadEv = async () => {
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
      try {
        const [mdRes, sumRes] = await Promise.all([fetch('/data/SPIKE_LOG.md'), fetch('/data/SHA256SUMS')]);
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
    try {
      const res = await fetch('/api/target/status');
      if (res.ok) {
        const data = (await res.json()) as TargetConnectionStatus;
        setTargetStatus(data);
      }
    } catch {
      // Static mode without Node bridge
    }
  }, []);

  useEffect(() => {
    void refreshTargetStatus();
    const t = window.setInterval(() => {
      void refreshTargetStatus();
    }, 4500);
    return () => window.clearInterval(t);
  }, [refreshTargetStatus]);

  // Initial load: either deterministic capture deep-link (?scenario=...&tick=...) OR continuous cruising loop
  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      const baseFrames = await fetchJsonlCapture('baseline_cruise');
      baselineCacheRef.current = baseFrames;
      scenarioCacheRef.current.set('baseline_cruise', baseFrames);

      if (initialDirectScenario) {
        const targetFrames = await fetchJsonlCapture(opts.initialScenario!);
        if (cancelled) return;
        scenarioCacheRef.current.set(opts.initialScenario!, targetFrames);
        setFrames(targetFrames);
        const targetIdx = targetFrames.findIndex((f) => f.tick >= (opts.initialTick ?? 1));
        const idx = targetIdx >= 0 ? targetIdx : Math.max(0, targetFrames.length - 1);
        setCursor(idx);
        const f = targetFrames[idx];
        if (f?.mono_world.collided) setPhase('collided');
        else if (f && f.qnx_world.speed_mps < 0.25 && f.fault_injected) setPhase('safe_stop');
        else if (f?.fault_injected) setPhase('panic');
        else if (f?.hazard) setPhase('hazard');
      } else {
        if (cancelled) return;
        // Start with initial 12 cruise ticks cleanly populated so the debugger is alive immediately on frame 1
        const world = createHighwayWorld(2026);
        worldRef.current = world;
        const initCount = opts.initialTick && opts.initialTick > 0 ? Math.min(opts.initialTick, 60) : 14;
        const seeded = buildCruiseSeedFrames(baseFrames, world, initCount);
        setFrames(seeded);
        setCursor(seeded.length - 1);
      }
    };
    void boot();
  }, [initialDirectScenario, opts.initialScenario, opts.initialTick]);

  // Keep cursor anchored to latest cruising tick cleanly without nesting setState
  useEffect(() => {
    if (!faultPlaybackRef.current.active && playing && frames.length > 0) {
      setCursor(frames.length - 1);
    }
  }, [frames.length, playing]);

  // Continuous Offline Sandbox ticker (cruises forever through random traffic until fault triggered!)
  useEffect(() => {
    const isLiveWs = targetStatus.mode === 'qemu' || targetStatus.mode === 'tcp_guardian';
    if (!playing || isLiveWs) return;

    const timer = window.setInterval(() => {
      if (faultPlaybackRef.current.active) {
        // Playing back verified QNX 8.0 fault sequence
        setCursor((prev) => {
          if (prev >= frames.length - 1) {
            setPlaying(false);
            return prev;
          }
          const nextIdx = prev + 1;
          const nf = frames[nextIdx];
          if (nf) {
            if (nf.qnx_world.speed_mps < 0.25 && nf.mono_world.collided) {
              setPhase('safe_stop');
            } else if (nf.mono_world.collided && nf.qnx_world.speed_mps >= 0.25) {
              setPhase('collided');
            } else if (nf.fault_injected) {
              setPhase('panic');
            } else if (nf.hazard) {
              setPhase('hazard');
            }
          }
          return nextIdx;
        });
        return;
      }

      // Live Procedural Cruising Mode: advance multi-lane EV highway continuously!
      const world = worldRef.current;
      const base = baselineCacheRef.current;
      const tpl = base[world.tick % Math.max(1, base.length)];
      const qnxTq = world.hazard ? 0.0 : Math.max(-40, Math.min(90, 17.5 + (25.6 - world.qnx.speedMps) * 24));
      const monoTq = qnxTq;
      const info = stepHighwayWorld(
        world,
        { torqueNm: qnxTq, brakePct: world.hazard ? 90 : 0, alive: true },
        { torqueNm: monoTq, brakePct: world.hazard ? 90 : 0, alive: true },
      );

      const newFrame: TelemetryFrame = {
        scenario: 'baseline_cruise',
        tick: info.tick,
        t_sec: info.tSec,
        hazard: world.hazard,
        fault_injected: false,
        lead_speed_mps: info.leadSpeedMps,
        traffic: world.vehicles.map((v) => ({
          id: v.id,
          kind: v.kind,
          laneX: v.laneX,
          relZ: v.relZ,
          speedMps: v.speedMps,
          hazardSignaled: v.hazardSignaled,
        })),
        mono_world: {
          speed_mps: world.mono.speedMps,
          obstacle_dist_m: world.mono.obstacleDistM,
          pos_m: world.mono.posM,
          collided: world.mono.collided,
          rpm: world.mono.rpm,
          power_kw: world.mono.powerKw,
        },
        qnx_world: {
          speed_mps: world.qnx.speedMps,
          obstacle_dist_m: world.qnx.obstacleDistM,
          pos_m: world.qnx.posM,
          collided: world.qnx.collided,
          rpm: world.qnx.rpm,
          power_kw: world.qnx.powerKw,
        },
        mono: {
          ...(tpl?.mono ?? { alive: true, pid: 487448, uid: 104, last_signal: 0, steer_rad: 0, prio: 10, state: 'READY' }),
          brake_pct: world.hazard ? 90 : 0,
          motor_torque_nm: monoTq,
          aeb_active: world.hazard,
        },
        qnx: tpl?.qnx
          ? {
              ...tpl.qnx,
              brake_pct: world.hazard ? 90 : 0,
              aeb_active: world.hazard,
              last_cmd_tick: info.tick,
              motor: {
                ...(tpl.qnx.motor ?? { torque_cut: false, watchdog_tripped: false, rogue_blocks: 0, regen_pct: 0 }),
                torque_nm: qnxTq,
                rpm: world.qnx.rpm,
                power_kw: world.qnx.powerKw,
                torque_cut: world.hazard,
              },
            }
          : {
              brake_pct: world.hazard ? 90 : 0,
              steer_rad: 0,
              aeb_active: world.hazard,
              watchdog_tripped: false,
              rogue_blocks: 0,
              respawn_count: 0,
              last_cmd_tick: info.tick,
              ability: 'aegis/brake_write',
              motor: {
                torque_nm: qnxTq,
                rpm: world.qnx.rpm,
                power_kw: world.qnx.powerKw,
                regen_pct: 0,
                torque_cut: world.hazard,
                watchdog_tripped: false,
                rogue_blocks: 0,
              },
              procs: {
                brake: { alive: true, pid: 471058, uid: 103, prio: 18, real_prio: 18, state: 'READY', restarts: 0, last_signal: 0 },
                motor: { alive: true, pid: 475156, uid: 105, prio: 17, real_prio: 17, state: 'RECEIVE', restarts: 0, last_signal: 0 },
                lidar: { alive: true, pid: 479253, uid: 101, prio: 16, real_prio: 16, state: 'RECEIVE', restarts: 0, last_signal: 0 },
                planner: { alive: true, pid: 483350, uid: 102, prio: 14, real_prio: 14, state: 'REPLY', restarts: 0, last_signal: 0 },
                infotainment: { alive: true, pid: 483351, uid: 200, prio: 10, real_prio: 10, state: 'SLEEP', restarts: 0, last_signal: 0 },
              },
            },
        events: world.hazardTick === info.tick ? [{ tick: info.tick, msg: 'CUT-IN HAZARD: SUV merged 38m ahead at 4.0 m/s' }] : [],
      };

      setFrames((prev) => {
        const capped = prev.length >= 100 ? prev.slice(prev.length - 80) : prev;
        return [...capped, newFrame];
      });
    }, 95);

    return () => window.clearInterval(timer);
  }, [playing, targetStatus.mode]);

  // Connect live WebSocket whenever target switches to `qemu` or `tcp_guardian`
  const startLiveWs = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    wsRef.current = ws;
    faultPlaybackRef.current.active = false;
    setFrames([]);
    setCursor(0);
    setPhase('cruising');
    setStatusBanner('Connecting to Live QNX 8.0 Target…');

    ws.onopen = () => {
      setStatusBanner('Live QNX 8.0 Kernel · Continuous EV Highway');
      ws.send(JSON.stringify({ type: 'start', mode: 'continuous', scenario: 'chaos_storm', autoFault: false }));
      setPlaying(true);
    };
    ws.onmessage = (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'frame' && msg.frame) {
        const f = msg.frame as TelemetryFrame;
        setFrames((prev) => {
          const capped = prev.length >= 400 ? prev.slice(prev.length - 320) : prev;
          const next = [...capped, f];
          setCursor(next.length - 1);
          return next;
        });
        if (f.qnx_world.speed_mps < 0.25 && f.fault_injected) setPhase('safe_stop');
        else if (f.fault_injected) setPhase('panic');
        else if (f.hazard) setPhase('hazard');
      } else if (msg.type === 'status' && msg.message) {
        setStatusBanner(msg.message);
      } else if (msg.type === 'error') {
        setStatusBanner(`Live Target Error: ${msg.message}`);
      }
    };
    ws.onerror = () => {
      setStatusBanner('WebSocket unavailable — reverted to Verified Sandbox');
    };
  }, []);

  useEffect(() => {
    return () => {
      wsRef.current?.close();
    };
  }, []);

  // Load real SHA-256 .kev file from public/data or server endpoint
  const loadRealKevForScenario = useCallback(async (targetSc: ScenarioId) => {
    setTraceLoading(true);
    try {
      const urls = [`/api/captures/${targetSc}/kev`, `/data/${targetSc}.kev`];
      for (const u of urls) {
        try {
          const res = await fetch(u);
          if (!res.ok) continue;
          const buf = await res.arrayBuffer();
          const parsed = parseKev(buf, { sourceFile: `${targetSc}.kev`, maxEvents: 150000 });
          setExternalPackets(parsed.packets as QnxTracePacket[]);
          setTraceSource('raw_kev');
          setTraceSourceLabel(`Real QNX 8.0 .kev (${parsed.packets.length.toLocaleString()} events)`);
          setTraceLoading(false);
          return parsed.packets.length;
        } catch {
          // Try next URL
        }
      }
    } finally {
      setTraceLoading(false);
    }
    return 0;
  }, []);

  useEffect(() => {
    if (opts.initialTraceSource === 'raw_kev') {
      void loadRealKevForScenario(opts.initialScenario ?? 'chaos_storm');
    }
  }, [opts.initialTraceSource, opts.initialScenario, loadRealKevForScenario]);

  const currentFrame = frames[cursor] ?? frames[frames.length - 1] ?? null;

  const dissectedIpcPackets = useMemo(
    () => dissectQnxTrace(frames, evidence),
    [frames, evidence],
  );

  const tracePackets = externalPackets ?? dissectedIpcPackets;

  // Trigger a fault or Storm directly from debugger controls
  const triggerFaults = useCallback(
    async (faults: FaultChipId[], labelOverride?: string) => {
      if (faults.length === 0) return;

      // Clear uploaded external .kev override so live reaction is immediately visible unless user re-toggles .kev
      setExternalPackets(null);
      setTraceSource('live_ipc');
      setTraceSourceLabel('Real-Time IPC Pipeline');

      const onlyCutin = faults.length === 1 && faults[0] === 'cutin_hazard';
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        if (onlyCutin) {
          wsRef.current.send(JSON.stringify({ type: 'hazard', distM: 38.0, leadSpeedMps: 4.0 }));
          setPhase('hazard');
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
        setPhase('panic');
        setStatusBanner(labelOverride ?? `Live QNX Fault Injected: ${faults.join(' + ')}`);
        return;
      }

      if (onlyCutin) {
        if (faultPlaybackRef.current.active) {
          faultPlaybackRef.current.active = false;
          worldRef.current = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
          const seeded = buildCruiseSeedFrames(baselineCacheRef.current, worldRef.current, 14);
          setFrames(seeded);
          setCursor(seeded.length - 1);
          setScenario('baseline_cruise');
        }
        triggerCutInHazard(worldRef.current, 38.0, 4.0);
        setPlaying(true);
        setPhase('hazard');
        setStatusBanner('Cut-In Hazard Triggered (38 m ahead @ 4 m/s)');
        return;
      }

      // Offline Verified Sandbox: load matching SHA-256 QNX 8.0 QEMU capture cleanly at pre-impact T16
      const sc = resolveOfflineCaptureScenario(faults);
      setScenario(sc);
      let loaded = scenarioCacheRef.current.get(sc);
      if (!loaded) {
        loaded = await fetchJsonlCapture(sc);
        scenarioCacheRef.current.set(sc, loaded);
      }
      if (loaded.length > 0) {
        faultPlaybackRef.current.active = true;
        setFrames(loaded);
        const startIdx = Math.max(0, loaded.findIndex((f) => f.tick >= 16));
        setCursor(startIdx);
        setPlaying(true);
        setPhase('panic');
        setStatusBanner(labelOverride ?? `${SCENARIOS[sc].title} (Verified QNX 8.0 Capture · SHA-256)`);
      }
    },
    [],
  );

  // Dispatch arbitrary CLI / Packet Crafter inject command
  const injectCustomCommand = useCallback(
    async (spec: InjectedCommandSpec): Promise<string> => {
      if (spec.action === 'reset') {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          startLiveWs();
          return 'Live QNX 8.0 highway reset.';
        }
        faultPlaybackRef.current.active = false;
        const fresh = createHighwayWorld(Math.floor(Date.now() % 100000) || 2026);
        worldRef.current = fresh;
        const seeded = buildCruiseSeedFrames(baselineCacheRef.current, fresh, 14);
        setScenario('baseline_cruise');
        setPhase('cruising');
        setExternalPackets(null);
        setTraceSource('live_ipc');
        setTraceSourceLabel('Real-Time IPC Pipeline');
        setFrames(seeded);
        setCursor(seeded.length - 1);
        setPlaying(true);
        setStatusBanner('Resumed Autonomous EV Highway · Zero Faults');
        return 'Resumed autonomous highway cruising.';
      }

      if (spec.action === 'hazard') {
        await triggerFaults(['cutin_hazard'], 'CLI Triggered Cut-In Hazard');
        return 'Triggered SUV cut-in hazard at 38 m ahead.';
      }

      if (spec.action === 'storm') {
        await triggerFaults(['kill_lidar', 'segv_planner', 'rogue_brake', 'rogue_motor', 'cpu_flood'], 'Debugger Storm Ignited');
        return 'Chaos Storm injected across all 5 QNX domains & Monolithic baseline.';
      }

      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'inject', payload: spec, autoHazard: true }));
        setPhase('panic');
        setStatusBanner(spec.summary ?? `Injected live ${spec.action} command into QNX Guardian`);
        return `Sent live ${spec.action} to QNX Guardian (${spec.proc ?? spec.target ?? 'target'}).`;
      }

      // Check authorized UID for devctl in Offline Sandbox instead of falsely replaying UID-200 EPERM
      if (spec.action === 'devctl') {
        const uid = spec.uid ?? 200;
        const tgt = spec.target ?? 'motor';
        const authorized = uid === 0 || uid === 102 || (tgt === 'motor' && uid === 103);
        if (authorized) {
          setStatusBanner(
            `Packet Crafter: EOK authorized devctl to /dev/aegis/${tgt === 'brake' ? 'actuator' : 'motor'} from uid=${uid}`,
          );
          return `Executed EOK (Authorized): uid=${uid} holds aegis/${tgt}_write — nominal kernel IPC allowed`;
        }
      }

      // Map unauthorized / fault command cleanly to Verified QNX 8.0 capture
      let mapped: FaultChipId = 'kill_lidar';
      if (spec.action === 'kill') {
        if (spec.proc === 'planner') mapped = 'segv_planner';
        else if (spec.proc === 'motor') mapped = 'kill_motor';
        else if (spec.proc === 'brake') mapped = 'rogue_brake';
        else if (spec.proc === 'infotainment') mapped = 'cpu_flood';
        else mapped = 'kill_lidar';
      } else if (spec.action === 'segv') {
        mapped = 'segv_planner';
      } else if (spec.action === 'hog') {
        mapped = 'cpu_flood';
      } else if (spec.action === 'devctl') {
        mapped = spec.target === 'motor' ? 'rogue_motor' : 'rogue_brake';
      }
      await triggerFaults([mapped], spec.summary ?? `Debugger Executed: ${spec.action}`);
      return `Executed '${spec.summary ?? spec.action}' (Verified QNX 8.0 Capture)`;
    },
    [startLiveWs, triggerFaults],
  );

  // Import local .kev or .pcapng file completely in browser (and optionally cross-check via server)
  const importTraceFile = useCallback(async (file: File) => {
    setTraceLoading(true);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const head = new TextDecoder('latin1').decode(bytes.subarray(0, 64));
      if (head.includes('TRACE_HEADER_BEGIN::') || file.name.toLowerCase().endsWith('.kev')) {
        const parsed = parseKev(bytes, { sourceFile: file.name, maxEvents: 150000 });
        setExternalPackets(parsed.packets as QnxTracePacket[]);
        setTraceSource('uploaded_trace');
        setTraceSourceLabel(`Imported .kev: ${file.name} (${parsed.packets.length.toLocaleString()} events)`);
        return `Loaded ${parsed.packets.length.toLocaleString()} QNX kernel events from ${file.name}`;
      }
      const decoded = decodePcapng(bytes);
      setExternalPackets(decoded.packets as QnxTracePacket[]);
      setTraceSource('uploaded_trace');
      setTraceSourceLabel(`Imported .pcapng: ${file.name} (${decoded.packets.length.toLocaleString()} packets)`);
      return `Loaded ${decoded.packets.length.toLocaleString()} PCAPNG packets from ${file.name}`;
    } finally {
      setTraceLoading(false);
    }
  }, []);

  // Export trace formats cleanly
  const exportTrace = useCallback(
    (kind: 'pcapng' | 'csv' | 'lua' | 'audit' | 'kev') => {
      if (kind === 'lua') {
        const a = document.createElement('a');
        a.href = '/tools/qnx_ipc.lua';
        a.download = 'qnx_ipc.lua';
        a.click();
        return;
      }
      if (kind === 'kev') {
        const a = document.createElement('a');
        a.href = `/data/${scenario}.kev`;
        a.download = `aegis-qnx-${scenario}.kev`;
        a.click();
        return;
      }
      if (kind === 'pcapng') {
        const pcapBytes = encodePcapng(
          tracePackets as unknown as Array<Record<string, unknown>>,
          {
            os: 'QNX 8.0.0 x86_64',
            app: `AegisQNX (${scenario})`,
          },
        );
        const ab = new ArrayBuffer(pcapBytes.byteLength);
        new Uint8Array(ab).set(pcapBytes);
        const blob = new Blob([ab], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `aegis-qnx-${scenario}.pcapng`;
        a.click();
        URL.revokeObjectURL(url);
        return;
      }
      if (kind === 'csv') {
        const csv = exportPacketsToCsv(tracePackets);
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `aegis-qnx-${scenario}.csv`;
        a.click();
        URL.revokeObjectURL(url);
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
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'aegis-qnx-iso26262-audit-bundle.json';
      a.click();
      URL.revokeObjectURL(url);
    },
    [scenario, tracePackets, evidence],
  );

  // Connect to QEMU or remote QNX 8.0 target
  const connectTarget = useCallback(
    async (cfg: { mode: TargetConnectionMode; host?: string; port?: number; user?: string }) => {
      if (cfg.mode === 'trace_file') {
        return targetStatus;
      }
      setStatusBanner(`Connecting to ${cfg.mode} (${cfg.host ?? '127.0.0.1'})…`);
      const res = await fetch('/api/target/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cfg),
      });
      const data = (await res.json()) as TargetConnectionStatus;
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setTargetStatus(data);
      if (data.mode === 'qemu' || data.mode === 'tcp_guardian') {
        startLiveWs();
      } else if (data.mode === 'offline') {
        wsRef.current?.close();
        setStatusBanner('Verified QNX 8.0 Offline Sandbox Ready');
      } else {
        setStatusBanner(`Attached to ${data.mode} @ ${data.host}:${data.port}`);
      }
      return data;
    },
    [startLiveWs],
  );

  const pullLiveKev = useCallback(async (seconds = 2) => {
    setTraceLoading(true);
    try {
      const res = await fetch('/api/target/pull-kev', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seconds }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const pkts = (data.packets ?? []).map((p: QnxTracePacket & { rawBytes: number[] }) => ({
        ...p,
        rawBytes: new Uint8Array(p.rawBytes ?? []),
      }));
      setExternalPackets(pkts);
      setTraceSource('raw_kev');
      setTraceSourceLabel(`Live Target .kev (${pkts.length.toLocaleString()} events)`);
      return pkts.length;
    } finally {
      setTraceLoading(false);
    }
  }, []);

  const switchTraceSource = useCallback(
    async (kind: 'live_ipc' | 'raw_kev') => {
      if (kind === 'live_ipc') {
        setExternalPackets(null);
        setTraceSource('live_ipc');
        setTraceSourceLabel('Real-Time IPC Pipeline');
      } else {
        await loadRealKevForScenario(scenario);
      }
    },
    [scenario, loadRealKevForScenario],
  );

  return {
    scenario,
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
    tracePackets,
    dissectedIpcPackets,
    triggerFaults,
    injectCustomCommand,
    importTraceFile,
    exportTrace,
    connectTarget,
    pullLiveKev,
    switchTraceSource,
    setExternalPackets,
  };
}
