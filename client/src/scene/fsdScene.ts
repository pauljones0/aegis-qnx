import * as THREE from 'three';
import { createContactShadowTexture, createSoftGlowTexture } from './studioRenderer';
import {
  buildAmbientTrafficVehicle,
  buildEgoFastback,
  buildHazardCrossoverSuv,
  type AmbientVehicleRig,
  type EgoVehicleRig,
  type HazardVehicleRig,
} from './vehicleFactory';
import { HighwayWorld } from './highwayWorld';
import { FsdOverlays } from './fsdOverlays';

export interface LaneVisualState {
  isQnx: boolean;
  speedMps: number;
  obstacleDistM: number;
  posM: number;
  steerRad: number;
  brakePct: number;
  aebActive: boolean;
  collided: boolean;
  alive: boolean;
  lidarAlive: boolean;
  watchdogTripped: boolean;
  respawnCount: number;
  tick: number;
  hazard: boolean;
  inspectTarget?: 'ego' | 'suv' | null;
  inspectView?: 'rear-left' | 'front-right';
}

export class FsdLaneWorld {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(44, 1, 0.2, 220);

  private readonly isQnx: boolean;
  private readonly sharedContactTex: THREE.CanvasTexture;
  private readonly highway: HighwayWorld;
  private readonly overlays: FsdOverlays;

  private readonly ego: EgoVehicleRig;
  private readonly hazardSuv: HazardVehicleRig;
  private readonly ambientTraffic: Array<{
    rig: AmbientVehicleRig;
    laneX: number;
    baseZ: number;
    relSpeed: number;
  }> = [];

  private wheelAngleEgo = 0;
  private wheelAngleSuv = 0;
  private prevRespawns = 0;
  private prevTick = 0;
  private respawnFlash = 0;
  private crashShake = 0;
  private prevCollided = false;

  constructor(isQnx: boolean, studioEnvMap: THREE.Texture, maxAnisotropy = 4) {
    this.isQnx = isQnx;
    this.scene.environment = studioEnvMap;

    // Studio key, fill, and horizon rim lights complementing the PMREM softbox reflections
    const ambient = new THREE.AmbientLight(0xdbeafe, 0.42);
    const hemi = new THREE.HemisphereLight(0x93c5fd, 0x0b121c, 0.65);
    const keyLight = new THREE.DirectionalLight(0xf8fafc, 1.55);
    keyLight.position.set(10, 18, -6);
    const fillLight = new THREE.DirectionalLight(0x7dd3fc, 0.58);
    fillLight.position.set(-12, 9, 10);
    this.scene.add(ambient, hemi, keyLight, fillLight);

    this.sharedContactTex = createContactShadowTexture();
    this.highway = new HighwayWorld(this.scene, isQnx, maxAnisotropy);
    this.overlays = new FsdOverlays(this.scene, isQnx);

    // Hero Fastback EV & Cut-In Crossover SUV
    this.ego = buildEgoFastback(isQnx, this.sharedContactTex);
    this.scene.add(this.ego.group);

    this.hazardSuv = buildHazardCrossoverSuv(this.sharedContactTex);
    this.scene.add(this.hazardSuv.group);

    // Sculpted frosted-ceramic neighboring FSD traffic cars spaced cleanly around center action
    const trafficSpecs: Array<{ kind: 'sedan' | 'suv'; laneX: number; baseZ: number; relSpeed: number }> = [
      { kind: 'suv', laneX: -3.95, baseZ: 42, relSpeed: 0.42 },
      { kind: 'sedan', laneX: 3.95, baseZ: 44, relSpeed: 0.52 },
      { kind: 'sedan', laneX: 3.95, baseZ: 84, relSpeed: 0.40 },
    ];
    for (const spec of trafficSpecs) {
      const rig = buildAmbientTrafficVehicle(spec.kind, this.sharedContactTex);
      rig.group.position.set(spec.laneX, 0, spec.baseZ);
      this.scene.add(rig.group);
      this.ambientTraffic.push({ rig, laneX: spec.laneX, baseZ: spec.baseZ, relSpeed: spec.relSpeed });
    }
  }

  update(state: LaneVisualState, dtSec: number, nowSec: number): void {
    const inspect = state.inspectTarget ?? null;

    if (inspect === 'ego') {
      this.updateInspectEgo(state.inspectView ?? 'rear-left', nowSec);
      return;
    }
    if (inspect === 'suv') {
      this.updateInspectSuv(state.inspectView ?? 'rear-left', nowSec);
      return;
    }

    this.ego.group.visible = true;
    this.hazardSuv.group.visible = true;

    // Scroll highway markings, asphalt UVs, and light stanchions
    this.highway.update(state.posM);

    // Update neighboring ceramic traffic parallax
    for (const ac of this.ambientTraffic) {
      ac.rig.group.visible = true;
      const drift = (state.posM * ac.relSpeed) % 120;
      ac.rig.group.position.z = ((ac.baseZ - drift + 120) % 112) - 10;
    }

    // Sequential transition detectors (guarded on scrub jumps)
    const isSequential = this.prevTick > 0 && Math.abs(state.tick - this.prevTick) <= 2;
    if (isSequential) {
      if (state.collided && !this.prevCollided) {
        this.crashShake = 1.0;
      }
      if (state.respawnCount > this.prevRespawns) {
        this.respawnFlash = 1.0;
      }
      this.crashShake = Math.max(0, this.crashShake - dtSec * 1.9);
      this.respawnFlash = Math.max(0, this.respawnFlash - dtSec * 1.4);
    } else {
      this.crashShake = 0;
      this.respawnFlash = 0;
    }
    this.prevCollided = state.collided;
    this.prevRespawns = state.respawnCount;
    this.prevTick = state.tick;

    // Suspension brake-dive pitch & steering roll
    const egoPitch = state.brakePct > 8 ? 0.022 * (state.brakePct / 100) : 0;
    this.ego.group.position.set(0, 0, 0);
    this.ego.group.rotation.set(egoPitch, state.steerRad * 0.35, -state.steerRad * 0.14);

    // Wheel spin + front axle steering
    this.wheelAngleEgo += (state.speedMps * dtSec) / 0.345;
    for (let i = 0; i < this.ego.wheels.length; i += 1) {
      const w = this.ego.wheels[i];
      w.spinGroup.rotation.x = this.wheelAngleEgo;
      w.steerPivot.rotation.y = i < 2 ? state.steerRad * 0.85 : 0;
    }

    // Dynamic vehicle finish, lighting & brake pool response
    if (state.collided || !state.alive) {
      this.ego.paintMat.color.setHex(0x6b2029);
      this.ego.paintMat.roughness = 0.27;
      this.ego.paintMat.envMapIntensity = 1.55;
      if (this.ego.headlightBeamMat) this.ego.headlightBeamMat.uniforms.uIntensity.value = state.alive ? 0.4 : 0.15;
    } else if (state.watchdogTripped) {
      this.ego.paintMat.color.setHex(0xe2e8f0);
      this.ego.paintMat.roughness = 0.22;
      this.ego.paintMat.envMapIntensity = 1.85;
      if (this.ego.headlightBeamMat) this.ego.headlightBeamMat.uniforms.uIntensity.value = 1.15;
    } else {
      this.ego.paintMat.color.setHex(this.isQnx ? 0xd8e4f0 : 0xb8c5d4);
      this.ego.paintMat.roughness = 0.24;
      this.ego.paintMat.envMapIntensity = 1.72;
      if (this.ego.headlightBeamMat) this.ego.headlightBeamMat.uniforms.uIntensity.value = 1.0;
    }

    const braking = state.brakePct > 5;
    const brakeFrac = Math.min(1, state.brakePct / 100);
    this.ego.taillightMat.emissiveIntensity = braking ? 1.0 + brakeFrac * 3.0 : 0.75;
    this.ego.chmslMat.emissiveIntensity = braking ? 0.5 + brakeFrac * 3.2 : 0.08;
    this.ego.brakePoolMat.opacity = braking ? 0.25 + brakeFrac * 0.72 : 0.14;

    if (this.ego.sensorSlitMat) {
      if (!state.lidarAlive) {
        this.ego.sensorSlitMat.color.setHex(0xef4444);
        this.ego.sensorSlitMat.emissive.setHex(0xef4444);
        this.ego.sensorSlitMat.emissiveIntensity = 1.5;
      } else if (this.respawnFlash > 0.05 || state.watchdogTripped) {
        this.ego.sensorSlitMat.color.setHex(0xf59e0b);
        this.ego.sensorSlitMat.emissive.setHex(0xf59e0b);
        this.ego.sensorSlitMat.emissiveIntensity = 2.1;
      } else {
        this.ego.sensorSlitMat.color.setHex(0x00e5c8);
        this.ego.sensorSlitMat.emissive.setHex(0x00e5c8);
        this.ego.sensorSlitMat.emissiveIntensity = 1.85;
      }
    }

    // Smooth Hermite cut-in SUV path; z = 4.92 gives clean bumper-kissing contact at dist=0
    const cutInProgress = Math.max(0, Math.min(1, (state.tick - 14) / 8));
    const smoothMerge = cutInProgress * cutInProgress * (3 - 2 * cutInProgress);
    const mergeDerivative = cutInProgress > 0 && cutInProgress < 1 ? 6 * cutInProgress * (1 - cutInProgress) : 0;
    const hazardX = -3.8 * (1.0 - smoothMerge);
    const hazardZ = 4.92 + state.obstacleDistM * 0.72;
    this.hazardSuv.group.position.set(hazardX, 0, hazardZ);
    this.hazardSuv.group.rotation.set(0, -mergeDerivative * 0.16, 0);

    this.wheelAngleSuv += ((Math.max(4, state.speedMps * 0.6) * dtSec) / 0.39) * (state.collided ? 0 : 1);
    for (const w of this.hazardSuv.wheels) {
      w.spinGroup.rotation.x = this.wheelAngleSuv;
    }

    // SUV blinkers & FSD ground-projected tracking reticle state
    const blinkOn = Math.floor(nowSec * 3.5) % 2 === 0;
    const blinkActive = state.hazard && blinkOn;
    this.hazardSuv.blinkLeftMat.emissiveIntensity = blinkActive ? 2.4 : 0.2;
    this.hazardSuv.blinkRightMat.emissiveIntensity = blinkActive ? 2.4 : 0.2;

    let reticleHex = 0x38bdf8;
    if (state.collided) reticleHex = 0xef4444;
    else if (!state.collided && state.speedMps < 0.2 && state.hazard) reticleHex = 0x00e5c8;
    else if (state.hazard) reticleHex = 0xf59e0b;

    this.hazardSuv.perceptionReticleMat.uniforms.uColor.value.setHex(reticleHex);
    this.hazardSuv.perceptionReticleMat.uniforms.uPulse.value = nowSec;
    this.hazardSuv.perceptionReticleMat.uniforms.uOpacity.value = state.hazard || state.collided ? 0.92 : 0.52;
    this.hazardSuv.perceptionSkirtMat.uniforms.uColor.value.setHex(reticleHex);
    this.hazardSuv.perceptionSkirtMat.uniforms.uOpacity.value = state.collided ? 0.62 : state.hazard ? 0.42 : 0.22;

    // Overlays: volumetric FSD corridor, cut-in arrow ribbon, crash ripple, micro-LiDAR point cloud
    this.overlays.updateCorridor(
      state.steerRad,
      state.obstacleDistM,
      state.collided,
      state.alive,
      state.brakePct,
      state.watchdogTripped,
      state.posM,
      state.hazard,
    );
    this.overlays.updateCutInRibbon(state.tick, hazardZ, nowSec);
    this.overlays.updateCrashRipple(state.collided, nowSec);
    this.overlays.updateLidarCloud(state.lidarAlive, hazardX, hazardZ, nowSec, this.respawnFlash);

    // Calibrated heroic FSD chase camera (leaves entire ego silhouette + brake pool unobstructed)
    const speedPull = (state.speedMps / 26.0) * 0.45;
    const sx = this.crashShake > 0 ? Math.sin(nowSec * 52) * 0.20 * this.crashShake : 0;
    const sy = this.crashShake > 0 ? Math.cos(nowSec * 44) * 0.13 * this.crashShake : 0;
    this.camera.fov = 44;
    this.camera.position.set(sx, 3.18 + sy - egoPitch * 2.2, -8.85 - speedPull);
    this.camera.lookAt(0, 0.65, 11.5);
  }

  private updateInspectEgo(view: 'rear-left' | 'front-right', nowSec: number): void {
    this.ego.group.visible = true;
    this.ego.group.position.set(0, 0, 0);
    this.ego.group.rotation.set(0, 0, 0);
    this.ego.paintMat.color.setHex(0xd8e4f0);
    this.ego.paintMat.roughness = 0.22;
    this.ego.paintMat.envMapIntensity = 1.85;
    this.ego.taillightMat.emissiveIntensity = 3.2;
    this.ego.chmslMat.emissiveIntensity = 2.8;
    this.ego.brakePoolMat.opacity = 0.72;
    if (this.ego.headlightBeamMat) this.ego.headlightBeamMat.uniforms.uIntensity.value = 0.9;
    if (this.ego.sensorSlitMat) {
      this.ego.sensorSlitMat.color.setHex(0x00e5c8);
      this.ego.sensorSlitMat.emissive.setHex(0x00e5c8);
      this.ego.sensorSlitMat.emissiveIntensity = 2.0;
    }

    this.hazardSuv.group.visible = false;
    for (const ac of this.ambientTraffic) ac.rig.group.visible = false;
    this.overlays.updateCorridor(0, 80, false, true, 0, false, 0, false);
    this.overlays.updateCutInRibbon(0, 40, nowSec);
    this.overlays.updateCrashRipple(false, nowSec);
    this.overlays.updateLidarCloud(false, 0, 30, nowSec, 0);

    this.camera.fov = 38;
    if (view === 'rear-left') {
      this.camera.position.set(3.25, 1.46, -4.15);
      this.camera.lookAt(0, 0.68, -0.05);
    } else {
      this.camera.position.set(-3.25, 1.44, 4.25);
      this.camera.lookAt(0, 0.66, 0.10);
    }
  }

  private updateInspectSuv(view: 'rear-left' | 'front-right', nowSec: number): void {
    this.ego.group.visible = false;
    this.hazardSuv.group.visible = true;
    this.hazardSuv.group.position.set(0, 0, 0);
    this.hazardSuv.group.rotation.set(0, 0, 0);
    this.hazardSuv.blinkLeftMat.emissiveIntensity = 2.2;
    this.hazardSuv.blinkRightMat.emissiveIntensity = 2.2;
    this.hazardSuv.perceptionReticleMat.uniforms.uColor.value.setHex(0xf59e0b);
    this.hazardSuv.perceptionReticleMat.uniforms.uOpacity.value = 0.85;
    this.hazardSuv.perceptionSkirtMat.uniforms.uColor.value.setHex(0xf59e0b);
    this.hazardSuv.perceptionSkirtMat.uniforms.uOpacity.value = 0.42;

    for (const ac of this.ambientTraffic) ac.rig.group.visible = false;
    this.overlays.updateCorridor(0, 80, false, true, 0, false, 0, false);
    this.overlays.updateCutInRibbon(0, 40, nowSec);
    this.overlays.updateCrashRipple(false, nowSec);
    this.overlays.updateLidarCloud(false, 0, 30, nowSec, 0);

    this.camera.fov = 38;
    if (view === 'rear-left') {
      this.camera.position.set(3.45, 1.66, -4.35);
      this.camera.lookAt(0, 0.84, 0.0);
    } else {
      this.camera.position.set(-3.45, 1.64, 4.45);
      this.camera.lookAt(0, 0.82, 0.05);
    }
  }

  dispose(): void {
    this.highway.dispose();
    this.overlays.dispose();
    this.sharedContactTex.dispose();
    this.scene.traverse((obj) => {
      if (
        obj instanceof THREE.Mesh ||
        obj instanceof THREE.LineSegments ||
        obj instanceof THREE.Line ||
        obj instanceof THREE.Points
      ) {
        obj.geometry.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m.map) m.map.dispose();
          m.dispose();
        }
      }
    });
  }
}

export { createSoftGlowTexture };
