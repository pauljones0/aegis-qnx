import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Radar } from 'lucide-react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CAMERA_PRESETS, FsdLaneWorld, type CameraPreset } from '../scene/fsdScene';
import {
  acquireStudioEnvironment,
  configureStudioRenderer,
  disposeStudioEnvironments,
  SplitBloomComposer,
  type StudioEnvironmentHandle,
  type StudioTheme,
} from '../scene/studioRenderer';
import type { FaultChipId, QnxSandboxId, TelemetryFrame } from '../types';

declare global {
  interface Window {
    __aegisModelsLoaded?: boolean;
  }
}

interface SplitFsdCanvasProps {
  frame: TelemetryFrame | null;
  cameraPreset: CameraPreset;
  theme: StudioTheme;
  xrayOpen?: boolean;
  suspended?: boolean;
  paused?: boolean;
  cameraResetNonce?: number;
  lidarCloudVisible?: boolean;
  dropHazardMode?: boolean;
  onUserOrbit?: () => void;
  draggingFault?: FaultChipId | null;
  onDropFaultOnSubsystem?: (fault: FaultChipId, target: QnxSandboxId | 'highway' | 'mono') => void;
  onPickEcu?: (ecu: QnxSandboxId) => void;
  onPlaceRoadHazard?: (laneX: number, distM: number) => void;
}

const DROP_TARGETS: Array<{ id: QnxSandboxId | 'highway' | 'mono'; label: string; hint: string }> = [
  { id: 'mono', label: 'Single-process EV (Left)', hint: 'Crash/stall shared address space' },
  { id: 'highway', label: 'Highway Traffic', hint: 'Trigger SUV cut-in' },
  { id: 'lidar', label: 'QNX LiDAR Roof', hint: 'SIGKILL (-9) · 1-tick respawn' },
  { id: 'planner', label: 'QNX Planner ECU', hint: 'SIGSEGV / CPU Flood' },
  { id: 'brake', label: 'QNX Brake Actuator', hint: 'Spoof EPERM / Watchdog' },
  { id: 'motor', label: 'QNX EV Motor', hint: 'Unintended Torque EPERM' },
  { id: 'infotainment', label: 'QNX Infotainment IVI', hint: 'Rogue devctl Sandbox' },
];

export const SplitFsdCanvas = memo(function SplitFsdCanvas({
  frame,
  cameraPreset,
  theme,
  xrayOpen,
  suspended = false,
  paused = false,
  cameraResetNonce = 0,
  lidarCloudVisible = true,
  dropHazardMode = false,
  onUserOrbit,
  draggingFault,
  onDropFaultOnSubsystem,
  onPickEcu,
  onPlaceRoadHazard,
}: SplitFsdCanvasProps) {
  const [dropHover, setDropHover] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetFrameRef = useRef<TelemetryFrame | null>(frame);
  const presetRef = useRef<CameraPreset>(cameraPreset);
  const themeRef = useRef<StudioTheme>(theme);
  const xrayOpenRef = useRef(Boolean(xrayOpen));
  const lidarVisibleRef = useRef<boolean>(lidarCloudVisible);
  const dropHazardRef = useRef<boolean>(dropHazardMode);
  const onUserOrbitRef = useRef(onUserOrbit);
  const onPickEcuRef = useRef(onPickEcu);
  const onPlaceRoadHazardRef = useRef(onPlaceRoadHazard);

  const applyPresetFnRef = useRef<((preset: CameraPreset, immediate?: boolean) => void) | null>(null);
  const applyThemeFnRef = useRef<((t: StudioTheme) => void) | null>(null);
  const triggerStaticRenderRef = useRef<(() => void) | null>(null);
  const resumeRenderingRef = useRef<(() => void) | null>(null);
  const restoreContextRef = useRef<(() => void) | null>(null);
  const suspendedRef = useRef(suspended);
  const pausedRef = useRef(paused);
  const [webglError, setWebglError] = useState<string | null>(null);
  const [rendererEpoch, setRendererEpoch] = useState(0);

  useLayoutEffect(() => {
    targetFrameRef.current = frame;
    presetRef.current = cameraPreset;
    themeRef.current = theme;
    xrayOpenRef.current = Boolean(xrayOpen);
    lidarVisibleRef.current = lidarCloudVisible;
    dropHazardRef.current = dropHazardMode;
    onUserOrbitRef.current = onUserOrbit;
    onPickEcuRef.current = onPickEcu;
    onPlaceRoadHazardRef.current = onPlaceRoadHazard;
    suspendedRef.current = suspended;
    pausedRef.current = paused;
  });

  useEffect(() => {
    triggerStaticRenderRef.current?.();
  }, [frame, xrayOpen, lidarCloudVisible]);

  useEffect(() => {
    applyPresetFnRef.current?.(cameraPreset, false);
  }, [cameraPreset, cameraResetNonce]);

  useEffect(() => {
    applyThemeFnRef.current?.(theme);
  }, [theme]);

  useEffect(() => {
    if (!suspended) resumeRenderingRef.current?.();
  }, [suspended, paused, rendererEpoch]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    window.__aegisModelsLoaded = false;

    const searchParams = new URLSearchParams(window.location.search);
    const inspectParam = searchParams.get('inspect');
    const inspectTarget =
      inspectParam === 'ego' || inspectParam === 'suv' ? inspectParam : null;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let contextLost = false;
    let unloading = false;

    let renderer: THREE.WebGLRenderer;
    let studioEnv: StudioEnvironmentHandle;
    let monoWorld: FsdLaneWorld;
    let qnxWorld: FsdLaneWorld;
    let composer: SplitBloomComposer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        powerPreference: 'high-performance',
        alpha: false,
        preserveDrawingBuffer: true,
      });
      configureStudioRenderer(renderer);
      const maxAnisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      studioEnv = acquireStudioEnvironment(renderer, themeRef.current);
      monoWorld = new FsdLaneWorld(false, studioEnv.texture, maxAnisotropy);
      qnxWorld = new FsdLaneWorld(true, studioEnv.texture, maxAnisotropy);
      monoWorld.setTheme(themeRef.current);
      qnxWorld.setTheme(themeRef.current);
      composer = new SplitBloomComposer(
        renderer,
        monoWorld.scene,
        monoWorld.camera,
        qnxWorld.scene,
        qnxWorld.camera,
      );
      composer.setTheme(themeRef.current);
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : 'WebGL initialization failed');
      return;
    }

    // Master OrbitCamera shared in lockstep across both split viewports
    const masterCamera = new THREE.PerspectiveCamera(42, 1, 0.2, 220);
    const initialSpec = CAMERA_PRESETS[presetRef.current];
    masterCamera.position.set(...initialSpec.pos);
    masterCamera.fov = initialSpec.fov;

    const controls = new OrbitControls(masterCamera, canvas);
    controls.target.set(...initialSpec.target);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 4.5;
    controls.maxDistance = 56.0;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.minPolarAngle = 0.08;
    controls.enabled = inspectTarget === null;
    controls.update();

    let dirtyFrames = 2;
    const onControlChange = () => {
      dirtyFrames = Math.max(dirtyFrames, 2);
    };
    controls.addEventListener('change', onControlChange);

    let goalPos: THREE.Vector3 | null = null;
    let goalTarget: THREE.Vector3 | null = null;
    let goalFov: number | null = null;

    const onControlStart = () => {
      goalPos = null;
      goalTarget = null;
      goalFov = null;
      onUserOrbitRef.current?.();
    };
    controls.addEventListener('start', onControlStart);

    const setCameraPreset = (preset: CameraPreset, immediate = false) => {
      if (inspectTarget !== null) return;
      const spec = CAMERA_PRESETS[preset];
      if (immediate || pausedRef.current || reduceMotion) {
        goalPos = null;
        goalTarget = null;
        goalFov = null;
        masterCamera.position.set(...spec.pos);
        controls.target.set(...spec.target);
        masterCamera.fov = spec.fov;
        controls.update();
        dirtyFrames = 2;
        flushStaticRender();
      } else {
        goalPos = new THREE.Vector3(...spec.pos);
        goalTarget = new THREE.Vector3(...spec.target);
        goalFov = spec.fov;
      }
    };
    applyPresetFnRef.current = setCameraPreset;

    const handleDblClick = () => {
      setCameraPreset(presetRef.current, false);
    };
    canvas.addEventListener('dblclick', handleDblClick);

    const raycaster = new THREE.Raycaster();
    const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const groundHitVec = new THREE.Vector3();
    let downX = 0;
    let downY = 0;
    const handlePointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };
    const handlePointerUp = (e: PointerEvent) => {
      if (inspectTarget !== null || e.button !== 0) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const relX = (e.clientX - rect.left) / rect.width;
      const relY = (e.clientY - rect.top) / rect.height;
      const inRightHalf = relX >= 0.5;
      const subU = inRightHalf ? (relX - 0.5) * 2.0 : relX * 2.0;
      const ndc = new THREE.Vector2(subU * 2 - 1, -(relY * 2 - 1));
      const activeCam = inRightHalf ? qnxWorld.camera : monoWorld.camera;
      raycaster.setFromCamera(ndc, activeCam);

      if (e.shiftKey || dropHazardRef.current) {
        if (raycaster.ray.intersectPlane(groundPlane, groundHitVec)) {
          const lanes = [-3.8, 0, 3.8];
          let snappedX = 0;
          let minD = 999;
          for (const lx of lanes) {
            const d = Math.abs(groundHitVec.x - lx);
            if (d < minD) {
              minD = d;
              snappedX = lx;
            }
          }
          const distM = Math.max(15, Math.min(85, (groundHitVec.z - 2.78) / 0.72));
          onPlaceRoadHazardRef.current?.(snappedX, distM);
        }
        return;
      }

      if (inRightHalf && onPickEcuRef.current) {
        const egoGrp = qnxWorld.getEgoGroup();
        if (egoGrp) {
          const hits = raycaster.intersectObject(egoGrp, true).filter((h) => !h.object.userData?.ignorePick);
          if (hits.length > 0) {
            const explicitPick = hits[0].object.userData?.pickEcu as QnxSandboxId | undefined;
            if (explicitPick) {
              onPickEcuRef.current(explicitPick);
              return;
            }
            const localPt = egoGrp.worldToLocal(hits[0].point.clone());
            let picked: QnxSandboxId = 'infotainment';
            if (localPt.y > 1.25) picked = 'lidar';
            else if (localPt.z > 0.75) picked = 'motor';
            else if (localPt.y < 0.55 || Math.abs(localPt.x) > 0.74) picked = 'brake';
            else if (localPt.z < -0.65) picked = 'planner';
            onPickEcuRef.current(picked);
            return;
          }
        }
      }
    };
    canvas.addEventListener('pointerdown', handlePointerDown);
    canvas.addEventListener('pointerup', handlePointerUp);

    let activeTheme: StudioTheme = themeRef.current;
    applyThemeFnRef.current = (nextTheme: StudioTheme) => {
      if (nextTheme === activeTheme) return;
      activeTheme = nextTheme;
      const oldEnv = studioEnv;
      studioEnv = acquireStudioEnvironment(renderer, nextTheme);
      monoWorld.setEnvironmentMap(studioEnv.texture);
      qnxWorld.setEnvironmentMap(studioEnv.texture);
      monoWorld.setTheme(nextTheme);
      qnxWorld.setTheme(nextTheme);
      composer.setTheme(nextTheme);
      oldEnv.dispose();
      dirtyFrames = 2;
      flushStaticRender();
    };

    const smooth = {
      monoSpeed: 26,
      monoDist: 85,
      monoPos: 0,
      monoLaneX: 0,
      monoSteer: 0,
      monoBrake: 0,
      qnxSpeed: 26,
      qnxDist: 85,
      qnxPos: 0,
      qnxLaneX: 0,
      qnxSteer: 0,
      qnxBrake: 0,
    };

    let cancelled = false;
    let modelsReady = false;
    let lastSig = '';
    let lastTs = performance.now();
    let previousTick = -1;
    let previousScenario = '';
    let snapFrame = true;

    const lerpVal = (cur: number, next: number, alpha: number, forceSnap = false) =>
      forceSnap || pausedRef.current || reduceMotion || snapFrame || Math.abs(next - cur) > 15
        ? next
        : cur + (next - cur) * alpha;

    const drawFrame = (ts: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      const nowSec = ts / 1000;
      const f = targetFrameRef.current;
      snapFrame = !f || f.tick < previousTick || (previousScenario !== '' && f.scenario !== previousScenario);
      previousTick = f?.tick ?? -1;
      previousScenario = f?.scenario ?? '';

      if (f) {
        const alpha = Math.min(1, dtSec * 18);
        const monoSnap = Boolean(f.mono_world.collided);
        const qnxSnap = Boolean(f.qnx_world.collided);
        smooth.monoSpeed = lerpVal(smooth.monoSpeed, f.mono_world.speed_mps, alpha, monoSnap);
        smooth.monoDist = lerpVal(smooth.monoDist, f.mono_world.obstacle_dist_m, alpha, monoSnap);
        smooth.monoPos = lerpVal(smooth.monoPos, f.mono_world.pos_m, alpha, monoSnap);
        smooth.monoLaneX = lerpVal(smooth.monoLaneX, f.mono_world.lane_x ?? 0, alpha, monoSnap);
        smooth.monoSteer = lerpVal(smooth.monoSteer, f.mono.steer_rad, alpha);
        smooth.monoBrake = lerpVal(smooth.monoBrake, f.mono.brake_pct, alpha, monoSnap);

        smooth.qnxSpeed = lerpVal(smooth.qnxSpeed, f.qnx_world.speed_mps, alpha, qnxSnap);
        smooth.qnxDist = lerpVal(smooth.qnxDist, f.qnx_world.obstacle_dist_m, alpha, qnxSnap);
        smooth.qnxPos = lerpVal(smooth.qnxPos, f.qnx_world.pos_m, alpha, qnxSnap);
        smooth.qnxLaneX = lerpVal(smooth.qnxLaneX, f.qnx_world.lane_x ?? 0, alpha, qnxSnap);
        smooth.qnxSteer = lerpVal(smooth.qnxSteer, f.qnx.steer_rad, alpha);
        smooth.qnxBrake = lerpVal(smooth.qnxBrake, f.qnx.brake_pct, alpha, qnxSnap);
      }

      monoWorld.update(
        {
          isQnx: false,
          speedMps: smooth.monoSpeed,
          obstacleDistM: smooth.monoDist,
          posM: smooth.monoPos,
          laneX: smooth.monoLaneX,
          steerRad: smooth.monoSteer,
          brakePct: smooth.monoBrake,
          aebActive: Boolean(f?.mono.aeb_active),
          collided: Boolean(f?.mono_world.collided),
          alive: f ? f.mono.alive : true,
          lidarAlive: f ? f.mono.alive : true,
          lidarCloudVisible: false,
          watchdogTripped: false,
          respawnCount: 0,
          tick: f?.tick ?? 1,
          hazard: Boolean(f?.hazard),
          motorTorqueNm: f?.mono.motor_torque_nm ?? 17.5,
          motorCut: Boolean(f?.mono.aeb_active),
          leadSpeedMps: f?.lead_speed_mps,
          faultInjected: Boolean(f?.fault_injected),
          traffic: f?.traffic,
          roadHazards: f?.road_hazards,
          staticScrub: pausedRef.current,
          xrayOpen: xrayOpenRef.current,
          inspectTarget,
          inspectView: 'rear-left',
        },
        dtSec,
        nowSec,
      );

      qnxWorld.update(
        {
          isQnx: true,
          speedMps: smooth.qnxSpeed,
          obstacleDistM: smooth.qnxDist,
          posM: smooth.qnxPos,
          laneX: smooth.qnxLaneX,
          steerRad: smooth.qnxSteer,
          brakePct: smooth.qnxBrake,
          aebActive: Boolean(f?.qnx.aeb_active),
          collided: Boolean(f?.qnx_world.collided),
          alive: true,
          lidarAlive: f ? f.qnx.procs.lidar.alive : true,
          lidarCloudVisible: lidarVisibleRef.current,
          watchdogTripped: Boolean(f?.qnx.watchdog_tripped),
          respawnCount: f?.qnx.respawn_count ?? 0,
          tick: f?.tick ?? 1,
          hazard: Boolean(f?.hazard),
          motorTorqueNm: f?.qnx.motor?.torque_nm ?? 17.5,
          motorCut: Boolean(f?.qnx.motor?.torque_cut || f?.qnx.watchdog_tripped),
          leadSpeedMps: f?.lead_speed_mps,
          faultInjected: Boolean(f?.fault_injected),
          traffic: f?.traffic,
          roadHazards: f?.road_hazards,
          staticScrub: pausedRef.current,
          xrayOpen: xrayOpenRef.current,
          inspectTarget,
          inspectView: 'front-right',
        },
        dtSec,
        nowSec,
      );

      if (inspectTarget === null) {
        if (goalPos && goalTarget && goalFov !== null) {
          const camAlpha = Math.min(1, dtSec * 8.5);
          masterCamera.position.lerp(goalPos, camAlpha);
          controls.target.lerp(goalTarget, camAlpha);
          masterCamera.fov += (goalFov - masterCamera.fov) * camAlpha;
          if (masterCamera.position.distanceTo(goalPos) < 0.03) {
            masterCamera.position.copy(goalPos);
            controls.target.copy(goalTarget);
            masterCamera.fov = goalFov;
            goalPos = null;
            goalTarget = null;
            goalFov = null;
          }
        }
        controls.update();

        const [sx, sy] = monoWorld.getCrashShakeOffset(nowSec);
        monoWorld.camera.position.set(
          masterCamera.position.x + sx,
          masterCamera.position.y + sy,
          masterCamera.position.z,
        );
        monoWorld.camera.quaternion.copy(masterCamera.quaternion);
        monoWorld.camera.fov = masterCamera.fov;

        const [qsx, qsy] = qnxWorld.getCrashShakeOffset(nowSec);
        qnxWorld.camera.position.set(
          masterCamera.position.x + qsx,
          masterCamera.position.y + qsy,
          masterCamera.position.z,
        );
        qnxWorld.camera.quaternion.copy(masterCamera.quaternion);
        qnxWorld.camera.fov = masterCamera.fov;
      }

      composer.render();
      if (modelsReady && f !== null && !window.__aegisModelsLoaded && (!pausedRef.current || dirtyFrames <= 0)) {
        window.__aegisModelsLoaded = true;
      }
    };

    const flushStaticRender = () => {
      if (
        !cancelled &&
        !contextLost &&
        !document.hidden &&
        !suspendedRef.current &&
        modelsReady &&
        (pausedRef.current || !window.__aegisModelsLoaded)
      ) {
        dirtyFrames = Math.max(dirtyFrames, 2);
        resumeRenderingRef.current?.();
      }
    };
    triggerStaticRenderRef.current = flushStaticRender;

    void Promise.all([monoWorld.readyPromise, qnxWorld.readyPromise]).then(() => {
      if (cancelled) return;
      modelsReady = true;
      dirtyFrames = 2;
      resumeRenderingRef.current?.();
    });

    const resize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w <= 0 || h <= 0 || contextLost) return;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
      composer.setSize(w, h);
      dirtyFrames = 2;
      if (!suspendedRef.current && modelsReady && targetFrameRef.current !== null) {
        drawFrame(performance.now());
      }
      resumeRenderingRef.current?.();
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(container);

    let dprMediaQuery: MediaQueryList | null = null;
    const onDprChange = () => {
      resize();
      watchDpr();
    };
    const watchDpr = () => {
      dprMediaQuery?.removeEventListener('change', onDprChange);
      if (typeof window.matchMedia !== 'function') return;
      dprMediaQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprMediaQuery.addEventListener('change', onDprChange, { once: true });
    };
    watchDpr();

    let rafId = 0;
    const shouldSuspend = () =>
      cancelled || unloading || contextLost || document.hidden || suspendedRef.current;
    const renderLoop = (ts: number) => {
      rafId = 0;
      if (shouldSuspend()) return;
      const targetDpr = Math.min(window.devicePixelRatio || 1, 2);
      if (renderer.getPixelRatio() !== targetDpr) resize();
      const f = targetFrameRef.current;
      const sig = `${f?.scenario ?? 'none'}:${f?.tick ?? 0}:${f?.mono_world.pos_m ?? 0}:${f?.qnx_world.pos_m ?? 0}:${f?.qnx_world.lane_x ?? 0}:${f?.mono_world.collided ? 1 : 0}:${f?.qnx_world.collided ? 1 : 0}:${f?.road_hazards?.length ?? 0}:${lidarVisibleRef.current ? 1 : 0}:${xrayOpenRef.current ? 1 : 0}:${f?.mono.motor_torque_nm ?? 0}:${f?.qnx.motor?.torque_nm ?? 0}:${f?.hazard ?? false}:${f?.qnx.procs.lidar.alive ?? true}:${f?.qnx.watchdog_tripped ?? false}:${f?.qnx.respawn_count ?? 0}:${presetRef.current}:${themeRef.current}:${modelsReady ? 1 : 0}`;
      if (sig !== lastSig) {
        lastSig = sig;
        dirtyFrames = Math.max(dirtyFrames, 2);
      }

      if (!pausedRef.current || (modelsReady && dirtyFrames > 0)) {
        if (pausedRef.current && modelsReady) dirtyFrames -= 1;
        drawFrame(ts);
      }
      rafId = requestAnimationFrame(renderLoop);
    };
    const resumeRendering = () => {
      if (shouldSuspend() || rafId !== 0) return;
      lastTs = performance.now();
      dirtyFrames = Math.max(dirtyFrames, 2);
      rafId = requestAnimationFrame(renderLoop);
    };
    resumeRenderingRef.current = resumeRendering;
    restoreContextRef.current = () => {
      contextLost = false;
      setWebglError(null);
      setRendererEpoch((epoch) => epoch + 1);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      } else {
        resumeRendering();
      }
    };
    const onContextLost = (event: Event) => {
      event.preventDefault();
      if (cancelled || unloading) return;
      contextLost = true;
      cancelAnimationFrame(rafId);
      rafId = 0;
      setWebglError('Graphics context paused. Waiting for the browser to restore WebGL.');
    };
    const onContextRestored = () => {
      if (cancelled || unloading) return;
      contextLost = false;
      setWebglError(null);
      setRendererEpoch((epoch) => epoch + 1);
    };
    const onPageHide = (e: PageTransitionEvent) => {
      if (e.persisted) return;
      unloading = true;
      cancelAnimationFrame(rafId);
      rafId = 0;
      try {
        renderer.forceContextLoss();
      } catch {
        // The browser may already have released the context.
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);
    window.addEventListener('pagehide', onPageHide);
    resumeRendering();

    return () => {
      cancelled = true;
      triggerStaticRenderRef.current = null;
      resumeRenderingRef.current = null;
      restoreContextRef.current = null;
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      cancelAnimationFrame(rafId);
      ro.disconnect();
      dprMediaQuery?.removeEventListener('change', onDprChange);
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('change', onControlChange);
      canvas.removeEventListener('dblclick', handleDblClick);
      canvas.removeEventListener('pointerdown', handlePointerDown);
      canvas.removeEventListener('pointerup', handlePointerUp);
      controls.dispose();
      composer.dispose();
      monoWorld.dispose();
      qnxWorld.dispose();
      studioEnv.dispose();
      disposeStudioEnvironments(renderer);
      renderer.dispose();
    };
  }, [rendererEpoch]);

  return (
    <div ref={containerRef} className="split-canvas-container">
      <canvas
        key={rendererEpoch}
        ref={canvasRef}
        className={`split-canvas ${dropHazardMode ? 'drop-hazard-cursor' : ''}`}
        tabIndex={0}
        aria-label="Interactive split 3D highway. Drag to orbit; double-click to reset the camera."
      />
      {webglError && (
        <div className="webgl-recovery" role="alert">
          <Radar size={22} aria-hidden="true" />
          <strong>3D viewport needs graphics recovery</strong>
          <p>{webglError}</p>
          <button
            type="button"
            className="pill-btn active-pill"
            onClick={() => {
              if (restoreContextRef.current) restoreContextRef.current();
              else {
                setWebglError(null);
                setRendererEpoch((epoch) => epoch + 1);
              }
            }}
          >
            Retry 3D renderer
          </button>
        </div>
      )}
      {draggingFault && !xrayOpen && (
        <div className="split-drop-zones" role="region" aria-label="3D Subsystem Fault Drop Targets">
          <div className="split-drop-banner mono">
            Drop fault onto Single-process (left), Highway Traffic, or QNX ECU subsystem
          </div>
          <div className="split-drop-grid">
            {DROP_TARGETS.map((dt) => (
              <div
                key={dt.id}
                data-drop-target={dt.id}
                className={`split-drop-target ${dropHover === dt.id ? 'hover' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                  if (dropHover !== dt.id) setDropHover(dt.id);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node) && dropHover === dt.id) {
                    setDropHover(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped =
                    (e.dataTransfer.getData('text/aegis-fault') as FaultChipId) || draggingFault;
                  setDropHover(null);
                  if (dropped && onDropFaultOnSubsystem) {
                    onDropFaultOnSubsystem(dropped, dt.id);
                  }
                }}
              >
                <span className="sdt-title">{dt.label}</span>
                <span className="sdt-hint mono">{dt.hint}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});
