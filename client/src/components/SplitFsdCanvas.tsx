import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { FsdLaneWorld } from '../scene/fsdScene';
import { configureStudioRenderer, createStudioEnvironment } from '../scene/studioRenderer';
import type { TelemetryFrame } from '../types';

interface SplitFsdCanvasProps {
  frame: TelemetryFrame | null;
}

export function SplitFsdCanvas({ frame }: SplitFsdCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetFrameRef = useRef<TelemetryFrame | null>(frame);
  const [webglError, setWebglError] = useState<string | null>(null);

  targetFrameRef.current = frame;

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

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
    const studioEnv = createStudioEnvironment(renderer);

    const monoWorld = new FsdLaneWorld(false, studioEnv.texture, maxAnisotropy);
    const qnxWorld = new FsdLaneWorld(true, studioEnv.texture, maxAnisotropy);

    const smooth = {
      monoSpeed: 26,
      monoDist: 85,
      monoPos: 0,
      monoSteer: 0,
      monoBrake: 0,
      qnxSpeed: 26,
      qnxDist: 85,
      qnxPos: 0,
      qnxSteer: 0,
      qnxBrake: 0,
    };

    let dirtyFrames = 1;
    let lastSig = '';

    const resize = () => {
      const w = container.clientWidth || 1280;
      const h = container.clientHeight || 520;
      renderer.setSize(w, h, false);
      dirtyFrames = 1;
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(container);

    let rafId = 0;
    let lastTs = performance.now();

    const lerpVal = (cur: number, next: number, alpha: number) =>
      isStaticPaused || Math.abs(next - cur) > 15 ? next : cur + (next - cur) * alpha;

    const renderLoop = (ts: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;
      const nowSec = ts / 1000;
      const f = targetFrameRef.current;

      const sig = f
        ? `${f.scenario}:${f.tick}:${f.mono_world.pos_m}:${f.qnx_world.pos_m}:${f.qnx.procs.lidar.alive}:${f.qnx.watchdog_tripped}:${f.qnx.respawn_count}`
        : 'none';
      if (sig !== lastSig) {
        lastSig = sig;
        dirtyFrames = 1;
      }

      if (isStaticPaused && dirtyFrames <= 0) {
        rafId = requestAnimationFrame(renderLoop);
        return;
      }
      if (isStaticPaused) {
        dirtyFrames -= 1;
      }

      const w = container.clientWidth || 1280;
      const h = container.clientHeight || 520;
      const halfW = Math.floor(w / 2);
      const rightW = w - halfW;
      const alpha = Math.min(1, dtSec * 18);

      if (f) {
        smooth.monoSpeed = lerpVal(smooth.monoSpeed, f.mono_world.speed_mps, alpha);
        smooth.monoDist = lerpVal(smooth.monoDist, f.mono_world.obstacle_dist_m, alpha);
        smooth.monoPos = lerpVal(smooth.monoPos, f.mono_world.pos_m, alpha);
        smooth.monoSteer = lerpVal(smooth.monoSteer, f.mono.steer_rad, alpha);
        smooth.monoBrake = lerpVal(smooth.monoBrake, f.mono.brake_pct, alpha);

        smooth.qnxSpeed = lerpVal(smooth.qnxSpeed, f.qnx_world.speed_mps, alpha);
        smooth.qnxDist = lerpVal(smooth.qnxDist, f.qnx_world.obstacle_dist_m, alpha);
        smooth.qnxPos = lerpVal(smooth.qnxPos, f.qnx_world.pos_m, alpha);
        smooth.qnxSteer = lerpVal(smooth.qnxSteer, f.qnx.steer_rad, alpha);
        smooth.qnxBrake = lerpVal(smooth.qnxBrake, f.qnx.brake_pct, alpha);
      }

      monoWorld.update(
        {
          isQnx: false,
          speedMps: smooth.monoSpeed,
          obstacleDistM: smooth.monoDist,
          posM: smooth.monoPos,
          steerRad: smooth.monoSteer,
          brakePct: smooth.monoBrake,
          aebActive: Boolean(f?.mono.aeb_active),
          collided: Boolean(f?.mono_world.collided),
          alive: f ? f.mono.alive : true,
          lidarAlive: false,
          watchdogTripped: false,
          respawnCount: 0,
          tick: f?.tick ?? 1,
          hazard: Boolean(f?.hazard),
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
          steerRad: smooth.qnxSteer,
          brakePct: smooth.qnxBrake,
          aebActive: Boolean(f?.qnx.aeb_active),
          collided: Boolean(f?.qnx_world.collided),
          alive: true,
          lidarAlive: f ? f.qnx.procs.lidar.alive : true,
          watchdogTripped: Boolean(f?.qnx.watchdog_tripped),
          respawnCount: f?.qnx.respawn_count ?? 0,
          tick: f?.tick ?? 1,
          hazard: Boolean(f?.hazard),
          inspectTarget,
          inspectView: 'front-right',
        },
        dtSec,
        nowSec,
      );

      // Left viewport: Monolithic Single-Process (or 3/4 rear-left during inspect)
      monoWorld.camera.aspect = Math.max(0.5, halfW / Math.max(1, h));
      monoWorld.camera.updateProjectionMatrix();
      renderer.setViewport(0, 0, halfW, h);
      renderer.setScissor(0, 0, halfW, h);
      renderer.render(monoWorld.scene, monoWorld.camera);

      // Right viewport: QNX 8.0 Microkernel-Isolated (or 3/4 front-right during inspect)
      qnxWorld.camera.aspect = Math.max(0.5, rightW / Math.max(1, h));
      qnxWorld.camera.updateProjectionMatrix();
      renderer.setViewport(halfW, 0, rightW, h);
      renderer.setScissor(halfW, 0, rightW, h);
      renderer.render(qnxWorld.scene, qnxWorld.camera);

      rafId = requestAnimationFrame(renderLoop);
    };

    rafId = requestAnimationFrame(renderLoop);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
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
    <div ref={containerRef} style={{ width: '100%', height: '100%' }}>
      <canvas ref={canvasRef} className="webgl-canvas" />
    </div>
  );
}
