import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CAMERA_PRESETS, FsdLaneWorld, type CameraPreset } from '../scene/fsdScene';
import {
  configureStudioRenderer,
  createStudioEnvironment,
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
  lidarCloudVisible?: boolean;
  dropHazardMode?: boolean;
  onUserOrbit?: () => void;
  draggingFault?: FaultChipId | null;
  onDropFaultOnSubsystem?: (fault: FaultChipId, target: QnxSandboxId | 'highway' | 'mono') => void;
  onPickEcu?: (ecu: QnxSandboxId) => void;
  onPlaceRoadHazard?: (laneX: number, distM: number) => void;
}

const DROP_TARGETS: Array<{ id: QnxSandboxId | 'highway' | 'mono'; label: string; hint: string }> = [
  { id: 'mono', label: 'Monolithic EV (Left)', hint: 'Crash/stall shared address space' },
  { id: 'highway', label: 'Highway Traffic', hint: 'Trigger SUV cut-in' },
  { id: 'lidar', label: 'QNX LiDAR Roof', hint: 'SIGKILL (-9) · 1-tick respawn' },
  { id: 'planner', label: 'QNX Planner ECU', hint: 'SIGSEGV / CPU Flood' },
  { id: 'brake', label: 'QNX Brake Actuator', hint: 'Spoof EPERM / Watchdog' },
  { id: 'motor', label: 'QNX EV Motor', hint: 'Unintended Torque EPERM' },
  { id: 'infotainment', label: 'QNX Infotainment IVI', hint: 'Rogue devctl Sandbox' },
];

export function SplitFsdCanvas({
  frame,
  cameraPreset,
  theme,
  xrayOpen,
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
  const lidarVisibleRef = useRef<boolean>(lidarCloudVisible);
  const dropHazardRef = useRef<boolean>(dropHazardMode);
  const onUserOrbitRef = useRef(onUserOrbit);
  const onPickEcuRef = useRef(onPickEcu);
  const onPlaceRoadHazardRef = useRef(onPlaceRoadHazard);

  const applyPresetFnRef = useRef<((preset: CameraPreset, immediate?: boolean) => void) | null>(null);
  const applyThemeFnRef = useRef<((t: StudioTheme) => void) | null>(null);
  const triggerStaticRenderRef = useRef<(() => void) | null>(null);
  const [webglError, setWebglError] = useState<string | null>(null);

  targetFrameRef.current = frame;
  presetRef.current = cameraPreset;
  themeRef.current = theme;
  lidarVisibleRef.current = lidarCloudVisible;
  dropHazardRef.current = dropHazardMode;
  onUserOrbitRef.current = onUserOrbit;
  onPickEcuRef.current = onPickEcu;
  onPlaceRoadHazardRef.current = onPlaceRoadHazard;

  useEffect(() => {
    triggerStaticRenderRef.current?.();
  }, [frame]);

  useEffect(() => {
    applyPresetFnRef.current?.(cameraPreset, false);
  }, [cameraPreset]);

  useEffect(() => {
    applyThemeFnRef.current?.(theme);
  }, [theme]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    window.__aegisModelsLoaded = false;

    const searchParams = new URLSearchParams(window.location.search);
    const inspectParam = searchParams.get('inspect');
    const inspectTarget =
      inspectParam === 'ego' || inspectParam === 'suv' ? inspectParam : null;
    const isStaticPaused = searchParams.get('paused') === '1';

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        powerPreference: 'high-performance',
        alpha: false,
      });
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : 'WebGL initialization failed');
      return;
    }

    configureStudioRenderer(renderer);
    const maxAnisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    let studioEnv: StudioEnvironmentHandle = createStudioEnvironment(renderer, themeRef.current);

    const monoWorld = new FsdLaneWorld(false, studioEnv.texture, maxAnisotropy);
    const qnxWorld = new FsdLaneWorld(true, studioEnv.texture, maxAnisotropy);
    monoWorld.setTheme(themeRef.current);
    qnxWorld.setTheme(themeRef.current);

    const composer = new SplitBloomComposer(
      renderer,
      monoWorld.scene,
      monoWorld.camera,
      qnxWorld.scene,
      qnxWorld.camera,
    );
    composer.setTheme(themeRef.current);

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
      if (immediate || isStaticPaused) {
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
          const distM = Math.max(15, Math.min(85, (groundHitVec.z - 4.94) / 0.72));
          onPlaceRoadHazardRef.current?.(snappedX, distM);
        }
        return;
      }

      if (inRightHalf && onPickEcuRef.current) {
        const egoGrp = qnxWorld.getEgoGroup();
        if (egoGrp) {
          const hits = raycaster.intersectObject(egoGrp, true).filter((h) => !h.object.userData?.ignorePick);
          if (hits.length > 0) {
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
      studioEnv = createStudioEnvironment(renderer, nextTheme);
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

    const lerpVal = (cur: number, next: number, alpha: number) =>
      isStaticPaused || Math.abs(next - cur) > 15 ? next : cur + (next - cur) * alpha;

    const drawFrame = (ts: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      const nowSec = ts / 1000;
      const f = targetFrameRef.current;

      if (f) {
        const alpha = Math.min(1, dtSec * 18);
        smooth.monoSpeed = lerpVal(smooth.monoSpeed, f.mono_world.speed_mps, alpha);
        smooth.monoDist = lerpVal(smooth.monoDist, f.mono_world.obstacle_dist_m, alpha);
        smooth.monoPos = lerpVal(smooth.monoPos, f.mono_world.pos_m, alpha);
        smooth.monoLaneX = lerpVal(smooth.monoLaneX, f.mono_world.lane_x ?? 0, alpha);
        smooth.monoSteer = lerpVal(smooth.monoSteer, f.mono.steer_rad, alpha);
        smooth.monoBrake = lerpVal(smooth.monoBrake, f.mono.brake_pct, alpha);

        smooth.qnxSpeed = lerpVal(smooth.qnxSpeed, f.qnx_world.speed_mps, alpha);
        smooth.qnxDist = lerpVal(smooth.qnxDist, f.qnx_world.obstacle_dist_m, alpha);
        smooth.qnxPos = lerpVal(smooth.qnxPos, f.qnx_world.pos_m, alpha);
        smooth.qnxLaneX = lerpVal(smooth.qnxLaneX, f.qnx_world.lane_x ?? 0, alpha);
        smooth.qnxSteer = lerpVal(smooth.qnxSteer, f.qnx.steer_rad, alpha);
        smooth.qnxBrake = lerpVal(smooth.qnxBrake, f.qnx.brake_pct, alpha);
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
          lidarAlive: false,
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
          staticScrub: isStaticPaused,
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
          staticScrub: isStaticPaused,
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

        qnxWorld.camera.position.copy(masterCamera.position);
        qnxWorld.camera.quaternion.copy(masterCamera.quaternion);
        qnxWorld.camera.fov = masterCamera.fov;
      }

      composer.render();
      if (modelsReady && f !== null && !window.__aegisModelsLoaded) {
        window.__aegisModelsLoaded = true;
      }
    };

    const flushStaticRender = () => {
      if (!cancelled && modelsReady && (isStaticPaused || !window.__aegisModelsLoaded)) {
        drawFrame(performance.now());
        if (isStaticPaused) dirtyFrames = 0;
      }
    };
    triggerStaticRenderRef.current = flushStaticRender;

    void Promise.all([monoWorld.readyPromise, qnxWorld.readyPromise]).then(() => {
      if (cancelled) return;
      modelsReady = true;
      dirtyFrames = 2;
      flushStaticRender();
    });

    const resize = () => {
      const w = container.clientWidth || 1280;
      const h = container.clientHeight || 520;
      renderer.setSize(w, h, false);
      composer.setSize(w, h);
      dirtyFrames = 2;
      flushStaticRender();
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(container);

    const onPageHide = (e: PageTransitionEvent) => {
      if (e.persisted) return;
      try {
        renderer.forceContextLoss();
      } catch {
        // Ignore if context already lost
      }
    };
    window.addEventListener('pagehide', onPageHide);

    let rafId = 0;
    const renderLoop = (ts: number) => {
      const f = targetFrameRef.current;

      const sig = `${f?.scenario ?? 'none'}:${f?.tick ?? 0}:${f?.mono_world.pos_m ?? 0}:${f?.qnx_world.pos_m ?? 0}:${f?.qnx_world.lane_x ?? 0}:${f?.road_hazards?.length ?? 0}:${lidarVisibleRef.current ? 1 : 0}:${f?.mono.motor_torque_nm ?? 0}:${f?.qnx.motor?.torque_nm ?? 0}:${f?.hazard ?? false}:${f?.qnx.procs.lidar.alive ?? true}:${f?.qnx.watchdog_tripped ?? false}:${f?.qnx.respawn_count ?? 0}:${presetRef.current}:${themeRef.current}:${modelsReady ? 1 : 0}`;
      if (sig !== lastSig) {
        lastSig = sig;
        dirtyFrames = 1;
      }

      if (isStaticPaused && (!modelsReady || dirtyFrames <= 0)) {
        rafId = requestAnimationFrame(renderLoop);
        return;
      }
      if (isStaticPaused && modelsReady) {
        dirtyFrames -= 1;
      }

      drawFrame(ts);
      rafId = requestAnimationFrame(renderLoop);
    };

    rafId = requestAnimationFrame(renderLoop);

    return () => {
      cancelled = true;
      triggerStaticRenderRef.current = null;
      window.removeEventListener('pagehide', onPageHide);
      cancelAnimationFrame(rafId);
      ro.disconnect();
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
      renderer.dispose();
    };
  }, []);

  if (webglError) {
    return (
      <div
        ref={containerRef}
        style={{
          width: '100%',
          height: '100%',
          display: 'grid',
          placeItems: 'center',
          color: '#fca5a5',
          fontSize: 13,
        }}
      >
        3D WebGL viewport unavailable: {webglError}
      </div>
    );
  }

  return (
    <div ref={containerRef} style={{ width: '100%', height: '100%', position: 'relative' }}>
      <canvas ref={canvasRef} className={`split-canvas ${dropHazardMode ? 'drop-hazard-cursor' : ''}`} />
      {draggingFault && !xrayOpen && (
        <div className="split-drop-zones" role="region" aria-label="3D Subsystem Fault Drop Targets">
          <div className="split-drop-banner mono">
            Drop fault onto Monolithic (left), Highway Traffic, or QNX ECU subsystem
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
                onDragLeave={() => {
                  if (dropHover === dt.id) setDropHover(null);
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
}
