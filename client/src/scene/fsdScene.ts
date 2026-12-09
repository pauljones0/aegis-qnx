import * as THREE from 'three';
import type { RoadHazardSnapshotItem, TrafficSnapshotItem } from '../types';
import type { StudioTheme } from './studioRenderer';
import { createContactShadowTexture } from './studioRenderer';
import {
  buildAmbientTrafficGlbRig,
  buildEgoGlbRig,
  buildHazardSuvGlbRig,
  type AmbientVehicleRig,
  type EgoVehicleRig,
  type HazardVehicleRig,
} from './vehicleFactory';
import { HighwayWorld } from './highwayWorld';
import { FsdOverlays, type GroundHaloMode, type LidarObstacleBox, type PerceptionTarget } from './fsdOverlays';

export type CameraPreset = 'chase' | 'topdown' | 'side' | 'studio' | 'wheel';

export interface LaneVisualState {
  isQnx: boolean;
  speedMps: number;
  obstacleDistM: number;
  posM: number;
  laneX?: number;
  steerRad: number;
  brakePct: number;
  aebActive: boolean;
  collided: boolean;
  alive: boolean;
  lidarAlive: boolean;
  lidarCloudVisible?: boolean;
  watchdogTripped: boolean;
  respawnCount: number;
  tick: number;
  hazard: boolean;
  motorTorqueNm?: number;
  motorCut?: boolean;
  traffic?: TrafficSnapshotItem[];
  roadHazards?: RoadHazardSnapshotItem[];
  staticScrub?: boolean;
  xrayOpen?: boolean;
  leadSpeedMps?: number;
  faultInjected?: boolean;
  inspectTarget?: 'ego' | 'suv' | null;
  inspectView?: 'rear-left' | 'front-right';
}

export const CAMERA_PRESETS: Record<
  CameraPreset,
  { pos: [number, number, number]; target: [number, number, number]; fov: number; label: string }
> = {
  chase: { pos: [3.16, 3.15, -11.2], target: [0, 0.32, 7.4], fov: 42, label: 'Vector Chase' },
  topdown: { pos: [0, 31.0, 7.6], target: [0, 0.0, 8.2], fov: 44, label: 'Top-Down' },
  side: { pos: [34.5, 4.6, 6.8], target: [0, 0.75, 6.8], fov: 44, label: 'Side Profile' },
  studio: { pos: [4.8, 1.85, -5.8], target: [0, 0.70, 3.4], fov: 40, label: 'Studio 3/4' },
  wheel: { pos: [4.43, 1.26, 3.33], target: [0.59, 0.62, 1.53], fov: 31, label: 'Wheel & Brake Detail' },
};

function disposeObjectTree(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) obj.dispose();
    if (
      obj instanceof THREE.Mesh ||
      obj instanceof THREE.LineSegments ||
      obj instanceof THREE.Line ||
      obj instanceof THREE.Points ||
      obj instanceof THREE.Sprite
    ) {
      if ('geometry' in obj && obj.geometry && !obj.geometry.userData.__sharedModelAsset) geometries.add(obj.geometry);
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat || materials.has(mat)) continue;
        materials.add(mat);
        for (const value of Object.values(mat)) {
          if (value instanceof THREE.Texture && !value.userData.__sharedModelAsset) textures.add(value);
        }
      }
    }
  });
  for (const geometry of geometries) geometry.dispose();
  for (const texture of textures) texture.dispose();
  for (const material of materials) material.dispose();
}

export class FsdLaneWorld {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(42, 1, 0.2, 430);
  readonly readyPromise: Promise<void>;

  private readonly isQnx: boolean;
  private readonly sharedContactTex: THREE.CanvasTexture;
  private readonly highway: HighwayWorld;
  private readonly overlays: FsdOverlays;
  private readonly lidarObs: LidarObstacleBox[] = [];

  private ego: EgoVehicleRig | null = null;
  private hazardSuv: HazardVehicleRig | null = null;
  private readonly roadHazardPool: THREE.Group[] = [];
  private readonly ambientTraffic: Array<{
    rig: AmbientVehicleRig;
    laneX: number;
    baseZ: number;
    relSpeed: number;
    relZ: number;
    speedMps: number;
  }> = [];

  private prevRespawns = 0;
  private prevTick = 0;
  private respawnFlash = 0;
  private crashShake = 0;
  private prevCollided = false;
  private hazardBlend = 0;
  private theme: StudioTheme = 'dark';
  private disposed = false;
  private readonly rimLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;

  constructor(isQnx: boolean, studioEnvMap: THREE.Texture, maxAnisotropy = 4) {
    this.isQnx = isQnx;
    this.scene.environment = studioEnvMap;

    // Broad soft automotive studio lighting rig (eliminates harsh circular hotspot on glass)
    const ambient = new THREE.AmbientLight(0xffffff, 0.42);
    this.hemiLight = new THREE.HemisphereLight(0xf1f5f9, 0x1e293b, 0.6);
    const keyLight = new THREE.DirectionalLight(0xfff8ee, 0.64);
    keyLight.position.set(10, 18, -6);
    const fillLight = new THREE.DirectionalLight(0xd4e7ff, 0.47);
    fillLight.position.set(-12, 9, 12);
    // Cool rear rim light separates silhouettes from the asphalt (lighting depth)
    this.rimLight = new THREE.DirectionalLight(isQnx ? 0xa5f3fc : 0xbfdbfe, 0.38);
    this.rimLight.position.set(0, 7, -16);
    this.scene.add(ambient, this.hemiLight, keyLight, fillLight, this.rimLight);

    this.sharedContactTex = createContactShadowTexture();
    this.highway = new HighwayWorld(this.scene, maxAnisotropy);
    this.overlays = new FsdOverlays(this.scene, isQnx);

    this.readyPromise = this.initModels();
  }

  private async initModels(): Promise<void> {
    const trafficSpecs: Array<{ kind: 'traffic' | 'suv'; laneX: number; baseZ: number; relSpeed: number }> = [
      { kind: 'suv', laneX: -3.8, baseZ: 34, relSpeed: 0.42 },
      { kind: 'traffic', laneX: 0.0, baseZ: 68, relSpeed: 0.48 },
      { kind: 'suv', laneX: 3.8, baseZ: 48, relSpeed: 0.52 },
      { kind: 'traffic', laneX: 3.8, baseZ: 88, relSpeed: 0.40 },
      { kind: 'traffic', laneX: -3.8, baseZ: 96, relSpeed: 0.46 },
      { kind: 'traffic', laneX: 0.0, baseZ: 124, relSpeed: 0.44 },
      { kind: 'suv', laneX: 3.8, baseZ: 138, relSpeed: 0.50 },
      { kind: 'traffic', laneX: -3.8, baseZ: 152, relSpeed: 0.41 },
    ];

    const [egoRig, suvRig, ...trafficRigs] = await Promise.all([
      buildEgoGlbRig(this.isQnx, this.sharedContactTex),
      buildHazardSuvGlbRig(this.sharedContactTex),
      ...trafficSpecs.map((s) => buildAmbientTrafficGlbRig(s.kind, this.sharedContactTex)),
    ]);

    if (this.disposed) {
      for (const root of [egoRig.group, suvRig.group, ...trafficRigs.map((r) => r.group)]) {
        disposeObjectTree(root);
      }
      return;
    }

    this.ego = egoRig;
    this.scene.add(this.ego.group);

    this.hazardSuv = suvRig;
    this.scene.add(this.hazardSuv.group);

    trafficRigs.forEach((rig, idx) => {
      const spec = trafficSpecs[idx];
      rig.group.position.set(spec.laneX, 0, spec.baseZ);
      this.scene.add(rig.group);
      this.ambientTraffic.push({
        rig,
        laneX: spec.laneX,
        baseZ: spec.baseZ,
        relSpeed: spec.relSpeed,
        relZ: (spec.baseZ - 4.94) / 0.72,
        speedMps: 25.5,
      });
    });

    this.applyThemeToVehicles();

    // Pre-allocate 8 compact orange reflective road-hazard cones/barriers
    const coneGeo = new THREE.ConeGeometry(0.38, 0.92, 12);
    const baseGeo = new THREE.BoxGeometry(0.84, 0.08, 0.84);
    const ringGeo = new THREE.CylinderGeometry(0.22, 0.27, 0.22, 12);
    const coneMat = new THREE.MeshStandardMaterial({ color: 0xf97316, emissive: 0x9a3412, emissiveIntensity: 0.45, roughness: 0.35 });
    const stripeMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, emissive: 0xffffff, emissiveIntensity: 0.35, roughness: 0.25 });
    const baseMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7 });
    for (let i = 0; i < 8; i += 1) {
      const grp = new THREE.Group();
      const b = new THREE.Mesh(baseGeo, baseMat);
      b.position.y = 0.04;
      const c = new THREE.Mesh(coneGeo, coneMat);
      c.position.y = 0.50;
      const s = new THREE.Mesh(ringGeo, stripeMat);
      s.position.y = 0.56;
      grp.add(b, c, s);
      grp.visible = false;
      this.scene.add(grp);
      this.roadHazardPool.push(grp);
    }
  }

  getEgoGroup(): THREE.Group | null {
    return this.ego?.group ?? null;
  }

  setEnvironmentMap(tex: THREE.Texture): void {
    this.scene.environment = tex;
  }

  setTheme(theme: StudioTheme): void {
    this.theme = theme;
    this.rimLight.intensity = theme === 'light' ? 0.24 : 0.48;
    this.hemiLight.groundColor.setHex(theme === 'light' ? 0x94a3b8 : 0x1e293b);
    this.highway.setTheme(theme);
    this.overlays.setTheme(theme);
    this.applyThemeToVehicles();
  }

  private applyThemeToVehicles(): void {
    const isLight = this.theme === 'light';
    const clayColor = isLight ? 0x526075 : 0x737d8c;
    const softenShadow = (root: THREE.Group, lightOpacity: number, darkOpacity: number) => {
      root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh) || Array.isArray(obj.material)) return;
        if (obj.material.map === this.sharedContactTex) {
          obj.material.opacity = isLight ? lightOpacity : darkOpacity;
        }
      });
    };
    const blend = isLight ? THREE.NormalBlending : THREE.AdditiveBlending;
    for (const ac of this.ambientTraffic) {
      ac.rig.ceramicMat.color.setHex(clayColor);
      softenShadow(ac.rig.group, 0.52, 0.78);
    }
    if (this.hazardSuv) {
      softenShadow(this.hazardSuv.group, 0.54, 0.94);
      for (const m of [this.hazardSuv.perceptionReticleMat, this.hazardSuv.perceptionSkirtMat]) {
        if (m.blending !== blend) {
          m.blending = blend;
          m.needsUpdate = true;
        }
      }
    }
    if (this.ego) {
      if (!Array.isArray(this.ego.shadowMesh.material)) {
        this.ego.shadowMesh.material.opacity = isLight ? 0.58 : 0.94;
      }
      for (const m of [this.ego.brakePoolMat, this.ego.motorGlowMat, this.ego.caliperGlowMat]) {
        if (m.blending !== blend) {
          m.blending = blend;
          m.needsUpdate = true;
        }
      }
    }
  }

  getCrashShakeOffset(nowSec: number): [number, number] {
    if (this.crashShake <= 0) return [0, 0];
    return [
      Math.sin(nowSec * 52) * 0.18 * this.crashShake,
      Math.cos(nowSec * 44) * 0.12 * this.crashShake,
    ];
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

    this.highway.update(state.posM);

    const egoX = state.laneX ?? 0;
    const overlapsEgo = (x: number, z: number) => Math.abs(x - egoX) < 2.05 && Math.abs(z) < 4.85;
    if (state.traffic && state.traffic.length > 0) {
      const visibleTraffic = state.traffic.filter((traffic) =>
        !overlapsEgo(traffic.laneX, 4.94 + traffic.relZ * 0.72) &&
        !(state.hazard && Math.abs(traffic.laneX) < 1.2 && Math.abs(traffic.relZ - state.obstacleDistM) < 7),
      );
      this.ambientTraffic.forEach((ac, idx) => {
        const item = visibleTraffic[idx];
        if (!item) {
          ac.rig.group.visible = false;
          return;
        }
        ac.rig.group.visible = true;
        ac.rig.group.position.set(item.laneX, 0, 4.94 + item.relZ * 0.72);
        ac.relZ = item.relZ;
        ac.speedMps = item.speedMps ?? 25;
      });
    } else {
      for (const ac of this.ambientTraffic) {
        const span = 164;
        const drift = (state.posM * ac.relSpeed) % span;
        const z = ((ac.baseZ - drift + 14 + span) % span) - 14;
        ac.rig.group.visible = !overlapsEgo(ac.laneX, z);
        ac.rig.group.position.set(ac.laneX, 0, z);
        ac.relZ = (z - 4.94) / 0.72;
        ac.speedMps = state.speedMps * (1 - ac.relSpeed * 0.05);
      }
    }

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

    const tq = state.motorTorqueNm ?? 0;
    const egoPitch =
      state.brakePct > 8
        ? 0.018 * (state.brakePct / 100)
        : tq >= 200
          ? -0.022
          : 0;
    if (this.ego) {
      this.ego.group.visible = true;
      this.ego.group.position.set(egoX, 0, 0);
      this.ego.group.rotation.set(egoPitch, state.steerRad * 0.85, -state.steerRad * 0.14);

      const braking = state.brakePct > 5;
      const brakeFrac = Math.min(1, state.brakePct / 100);
      const fullAeb = state.brakePct >= 95 && state.alive;
      // 100% AEB: emergency strobe (4 Hz) on the emissive lightbar + flare sprites
      const strobe = fullAeb && !state.staticScrub ? 0.72 + 0.28 * (Math.sin(nowSec * Math.PI * 8) > 0 ? 1 : 0) : 1;
      this.ego.taillightMat.emissiveIntensity = (braking ? 1.8 + brakeFrac * 2.4 : 0.65) * strobe;
      const calipersActive = braking && (state.aebActive || state.brakePct > 35);
      this.ego.caliperMat.emissiveIntensity = calipersActive ? 0.28 + brakeFrac * 2.45 : 0.06;
      this.ego.caliperGlowMat.opacity = calipersActive ? 0.62 * brakeFrac : 0;
      this.ego.chmslMat.emissiveIntensity = (braking ? 1.4 + brakeFrac * 2.4 : 0.25) * strobe;
      this.ego.brakePoolMat.opacity = braking ? 0.06 + brakeFrac * (fullAeb ? 0.22 : 0.12) : 0.02;
      const isLight = this.theme === 'light';
      this.ego.brakeFlareMat.opacity = braking ? (isLight ? 0.35 : 0.5) + brakeFrac * (isLight ? 0.35 : 0.5) * strobe : 0;
      for (const fl of this.ego.brakeFlares) {
        const base = (fl.userData.baseScale as number) ?? 0.6;
        const k = fullAeb ? 1.75 * strobe : 0.8 + brakeFrac * 0.6;
        fl.scale.set(base * k, base * k * 0.5, 1);
      }
      this.ego.headlightGlowMat.opacity = state.collided || !state.alive ? 0.12 : isLight ? 0.35 : 0.85;
      // Wheel spin derived from travelled distance: angular velocity = v / r (exact for scrubbed replays too)
      const wheelAngle = state.posM / this.ego.wheelRadiusM;
      for (const w of this.ego.wheelSpinners) w.rotation.x = wheelAngle;

      if (tq >= 200) {
        this.ego.motorGlowMat.color.setHex(0xef4444);
        this.ego.motorGlowMat.opacity = 0.58;
      } else if (state.motorCut || state.watchdogTripped) {
        this.ego.motorGlowMat.color.setHex(0xf59e0b);
        this.ego.motorGlowMat.opacity = 0.36;
      } else if (tq < -5) {
        this.ego.motorGlowMat.color.setHex(0x10b981);
        this.ego.motorGlowMat.opacity = 0.28;
      } else {
        this.ego.motorGlowMat.color.setHex(this.isQnx ? 0x14b8a6 : 0x60a5fa);
        this.ego.motorGlowMat.opacity = 0.16;
      }

      for (const m of this.ego.modelMaterials) {
        const tintHex = state.collided || !state.alive ? 0x9c464f : this.isQnx ? 0xd6dde6 : 0xc4ccd8;
        const u = m.userData?.aegisTintUniform as { value: THREE.Color } | undefined;
        if (u) {
          u.value.setHex(tintHex);
        } else {
          m.color.setHex(tintHex);
        }
        if (state.collided || !state.alive) {
          m.clearcoat = 0.22;
          m.envMapIntensity = 0.65;
        } else {
          m.clearcoat = this.isQnx ? 0.76 : 0.68;
          m.clearcoatRoughness = 0.18;
          m.envMapIntensity = state.watchdogTripped ? 1.04 : this.isQnx ? 0.92 : 0.88;
        }
      }

      if (this.ego.headlightBeamMat) {
        this.ego.headlightBeamMat.uniforms.uIntensity.value =
          state.collided || !state.alive ? 0.25 : this.theme === 'light' ? 0.25 : 1.0;
      }

      if (this.ego.sensorBeaconMat) {
        if (!state.lidarAlive) {
          this.ego.sensorBeaconMat.color.setHex(0xef4444);
          this.ego.sensorBeaconMat.emissive.setHex(0xef4444);
          this.ego.sensorBeaconMat.emissiveIntensity = 2.4;
        } else if (this.respawnFlash > 0.05 || state.watchdogTripped) {
          this.ego.sensorBeaconMat.color.setHex(0xf59e0b);
          this.ego.sensorBeaconMat.emissive.setHex(0xf59e0b);
          this.ego.sensorBeaconMat.emissiveIntensity = 2.8;
        } else {
          this.ego.sensorBeaconMat.color.setHex(0x14b8a6);
          this.ego.sensorBeaconMat.emissive.setHex(0x14b8a6);
          this.ego.sensorBeaconMat.emissiveIntensity = 2.2;
        }
      }
    }

    let cutInProgress = 0;
    if (!state.hazard) {
      this.hazardBlend = state.staticScrub ? 0 : Math.max(0, this.hazardBlend - dtSec * 3.0);
      cutInProgress = this.hazardBlend;
    } else if (state.staticScrub) {
      cutInProgress = state.tick < 30 ? Math.max(0, Math.min(1, (state.tick - 14) / 8)) : 1;
      this.hazardBlend = cutInProgress;
    } else {
      this.hazardBlend = Math.min(1, this.hazardBlend + dtSec * 2.4);
      cutInProgress = this.hazardBlend;
    }
    const smoothMerge = cutInProgress * cutInProgress * (3 - 2 * cutInProgress);
    const mergeDerivative = cutInProgress > 0 && cutInProgress < 1 ? 6 * cutInProgress * (1 - cutInProgress) : 0;
    const hazardX = -3.8 * (1.0 - smoothMerge);
    const hazardZ = 4.94 + (state.hazard ? state.obstacleDistM : Math.max(state.obstacleDistM, 52)) * 0.72;

    if (this.hazardSuv) {
      this.hazardSuv.group.visible = state.hazard || state.obstacleDistM < 95;
      this.hazardSuv.group.position.set(hazardX, 0, hazardZ);
      this.hazardSuv.group.rotation.set(0, -mergeDerivative * 0.16, 0);

      const blinkOn = Math.floor(nowSec * 3.5) % 2 === 0;
      const blinkActive = state.hazard && blinkOn;
      this.hazardSuv.blinkLeftMat.emissiveIntensity = blinkActive ? 2.8 : 0.2;
      this.hazardSuv.blinkRightMat.emissiveIntensity = blinkActive ? 2.8 : 0.2;

      const isLight = this.theme === 'light';
      let reticleHex = isLight ? 0x1d4ed8 : 0x60a5fa;
      if (state.collided) reticleHex = isLight ? 0xb91c1c : 0xef4444;
      else if (!state.collided && state.speedMps < 0.2 && state.hazard) reticleHex = isLight ? 0x0f766e : 0x14b8a6;
      else if (state.hazard) reticleHex = isLight ? 0xb45309 : 0xf59e0b;

      this.hazardSuv.perceptionReticleMat.uniforms.uColor.value.setHex(reticleHex);
      this.hazardSuv.perceptionReticleMat.uniforms.uPulse.value = nowSec;
      this.hazardSuv.perceptionReticleMat.uniforms.uOpacity.value = state.hazard || state.collided ? 0.90 : 0.45;
      this.hazardSuv.perceptionSkirtMat.uniforms.uColor.value.setHex(reticleHex);
      this.hazardSuv.perceptionSkirtMat.uniforms.uOpacity.value = state.collided ? 0.50 : state.hazard ? 0.34 : 0.18;
    }

    const lidarObs = this.lidarObs;
    lidarObs.length = 0;
    if (this.isQnx) {
      if (this.hazardSuv && this.hazardSuv.group.visible) {
        lidarObs.push({ x: hazardX, z: hazardZ, hw: 1.08, hl: 2.35, h: 1.85 });
      }
      for (const ac of this.ambientTraffic) {
        if (ac.rig.group.visible) {
          lidarObs.push({
            x: ac.rig.group.position.x,
            z: ac.rig.group.position.z,
            hw: 1.0,
            hl: 2.3,
            h: 1.65,
          });
        }
      }
    }
    const hazardsList = state.roadHazards ?? [];
    for (let i = 0; i < this.roadHazardPool.length; i += 1) {
      const grp = this.roadHazardPool[i];
      const hz = hazardsList[i];
      if (!hz) {
        grp.visible = false;
        continue;
      }
      const relZVal = this.isQnx ? hz.relZ : (hz.monoRelZ ?? hz.relZ);
      const hzZ = 2.78 + relZVal * 0.72;
      grp.visible = true;
      grp.position.set(hz.laneX, 0, hzZ);
      if (this.isQnx) lidarObs.push({ x: hz.laneX, z: hzZ, hw: 0.62, hl: 0.62, h: 1.1 });
    }

    this.overlays.updateCorridor(
      state.steerRad,
      state.obstacleDistM,
      state.collided,
      state.alive,
      state.brakePct,
      state.watchdogTripped,
      state.posM,
      state.hazard,
      egoX,
    );
    this.overlays.updateCutInRibbon(state.hazard, cutInProgress, hazardZ, nowSec);
    this.overlays.updateCrashRipple(state.collided, nowSec, egoX);
    this.overlays.updatePerceptionRipples(state.lidarAlive, hazardX, hazardZ, nowSec, this.respawnFlash, egoX);
    this.overlays.updateLidarPointCloud(
      this.isQnx && state.lidarCloudVisible !== false && !inspect,
      state.lidarAlive,
      egoX,
      lidarObs,
      nowSec,
    );
    this.overlays.updateRangeRings(this.isQnx && state.lidarAlive && state.lidarCloudVisible !== false && !inspect, egoX);

    // Tracked lead target: cut-in SUV when hazard is active, else nearest in-lane traffic ahead
    const target: PerceptionTarget = { visible: false, x: 0, z: 0, hw: 1, hl: 2.3, h: 1.7, distM: 0, closingMps: 0, ttcSec: null, mode: 'track' };
    if (this.hazardSuv && this.hazardSuv.group.visible && state.hazard && Math.abs(hazardX - egoX) < 1.9) {
      target.visible = true;
      target.x = hazardX;
      target.z = hazardZ;
      target.hw = 1.08;
      target.hl = 2.35;
      target.h = 1.85;
      target.distM = Math.max(0, state.obstacleDistM);
      target.closingMps = state.speedMps - (state.leadSpeedMps ?? 4.0);
    } else {
      let best: (typeof this.ambientTraffic)[number] | null = null;
      for (const ac of this.ambientTraffic) {
        if (!ac.rig.group.visible || Math.abs(ac.rig.group.position.x - egoX) > 1.6) continue;
        if (ac.relZ < 2 || ac.relZ > 75) continue;
        if (!best || ac.relZ < best.relZ) best = ac;
      }
      if (best) {
        target.visible = true;
        target.x = best.rig.group.position.x;
        target.z = best.rig.group.position.z;
        target.distM = Math.max(0, best.relZ);
        target.closingMps = state.speedMps - best.speedMps;
      }
    }
    if (target.visible) {
      target.ttcSec = target.closingMps > 0.3 ? Math.min(99, target.distM / target.closingMps) : null;
      if (state.collided) target.mode = 'impact';
      else if (!state.alive || !state.lidarAlive) target.mode = 'lost';
      else if (state.speedMps < 0.2) target.mode = 'stopped';
    }
    target.visible = target.visible && !inspect;
    this.overlays.updatePerceptionTarget(target, !inspect, Boolean(state.xrayOpen));

    const corridorLen = Math.max(0.45, Math.min(24.5, state.obstacleDistM * 0.72 - 0.16));
    const contained = this.isQnx && state.hazard && !state.collided && (state.watchdogTripped || state.brakePct >= 80);
    this.overlays.updateContainment(contained, egoX, corridorLen, nowSec, state.watchdogTripped);
    this.overlays.updateShockwave(state.collided, !state.alive, nowSec, egoX);

    let halo: GroundHaloMode = 'off';
    if (this.isQnx && !state.collided) {
      if (this.respawnFlash > 0.05) halo = 'respawn';
      else if (tq >= 200) halo = 'surge';
      else if (state.motorCut || state.watchdogTripped) halo = 'torquecut';
    } else if (!state.collided) {
      if (!state.alive) halo = 'fault';
      else if (tq >= 200) halo = 'surge';
    }
    this.overlays.updateGroundHalo(halo, egoX, nowSec);
  }

  private updateInspectEgo(view: 'rear-left' | 'front-right', _nowSec: number): void {
    if (this.ego) {
      this.ego.group.visible = true;
      this.ego.group.position.set(0, 0, 0);
      this.ego.group.rotation.set(0, 0, 0);
      this.ego.taillightMat.emissiveIntensity = 2.8;
      this.ego.chmslMat.emissiveIntensity = 2.4;
      this.ego.caliperMat.emissiveIntensity = 1.5;
      this.ego.caliperGlowMat.opacity = 0.4;
      this.ego.brakePoolMat.opacity = 0.28;
      for (const m of this.ego.modelMaterials) {
        m.color.setHex(0xd6dde6);
        m.clearcoat = 0.76;
        m.clearcoatRoughness = 0.18;
        m.envMapIntensity = 0.95;
      }
      if (this.ego.sensorBeaconMat) {
        this.ego.sensorBeaconMat.emissiveIntensity = 2.4;
      }
    }
    if (this.hazardSuv) this.hazardSuv.group.visible = false;
    for (const ac of this.ambientTraffic) ac.rig.group.visible = false;
    for (const hz of this.roadHazardPool) hz.visible = false;

    this.overlays.hideAll();

    this.camera.fov = 38;
    if (view === 'rear-left') {
      this.camera.position.set(3.25, 1.48, -4.15);
      this.camera.lookAt(0, 0.68, -0.05);
    } else {
      this.camera.position.set(-3.25, 1.46, 4.25);
      this.camera.lookAt(0, 0.66, 0.10);
    }
  }

  private updateInspectSuv(view: 'rear-left' | 'front-right', _nowSec: number): void {
    if (this.ego) this.ego.group.visible = false;
    if (this.hazardSuv) {
      this.hazardSuv.group.visible = true;
      this.hazardSuv.group.position.set(0, 0, 0);
      this.hazardSuv.group.rotation.set(0, 0, 0);
      this.hazardSuv.blinkLeftMat.emissiveIntensity = 2.6;
      this.hazardSuv.blinkRightMat.emissiveIntensity = 2.6;
      this.hazardSuv.perceptionReticleMat.uniforms.uColor.value.setHex(0xf59e0b);
      this.hazardSuv.perceptionReticleMat.uniforms.uOpacity.value = 0.85;
      this.hazardSuv.perceptionSkirtMat.uniforms.uColor.value.setHex(0xf59e0b);
      this.hazardSuv.perceptionSkirtMat.uniforms.uOpacity.value = 0.35;
    }
    for (const ac of this.ambientTraffic) ac.rig.group.visible = false;
    for (const hz of this.roadHazardPool) hz.visible = false;

    this.overlays.hideAll();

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
    this.disposed = true;
    this.highway.dispose();
    this.overlays.dispose();
    this.sharedContactTex.dispose();

    disposeObjectTree(this.scene);
  }
}
