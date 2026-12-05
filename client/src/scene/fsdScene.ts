import * as THREE from 'three';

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
}

const CORRIDOR_SEGMENTS = 18;
const DASH_COUNT = 22;
const DASH_SPACING = 6.0;

function makeBoxMesh(
  w: number,
  h: number,
  d: number,
  color: number,
  wireColor: number,
  wireOpacity = 0.65,
  bodyOpacity = 1.0,
): { group: THREE.Group; mat: THREE.MeshStandardMaterial; wireMat: THREE.LineBasicMaterial } {
  const group = new THREE.Group();
  const geo = new THREE.BoxGeometry(w, h, d);
  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.35,
    metalness: 0.45,
    transparent: bodyOpacity < 1.0,
    opacity: bodyOpacity,
  });
  const mesh = new THREE.Mesh(geo, mat);
  group.add(mesh);

  const edges = new THREE.EdgesGeometry(geo);
  const wireMat = new THREE.LineBasicMaterial({
    color: wireColor,
    transparent: true,
    opacity: wireOpacity,
  });
  group.add(new THREE.LineSegments(edges, wireMat));
  return { group, mat, wireMat };
}

export class FsdLaneWorld {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(45, 1, 0.2, 160);
  private readonly isQnx: boolean;

  private readonly dashesLeft: THREE.Mesh[] = [];
  private readonly dashesRight: THREE.Mesh[] = [];
  private readonly egoGroup = new THREE.Group();
  private readonly egoBodyMat: THREE.MeshStandardMaterial;
  private readonly egoWireMat: THREE.LineBasicMaterial;
  private readonly brakeBarMat: THREE.MeshBasicMaterial;
  private readonly brakeGlowMat: THREE.MeshBasicMaterial;
  private readonly lidarGroup = new THREE.Group();
  private readonly lidarSweepMat: THREE.MeshBasicMaterial;
  private readonly lidarRingMat: THREE.MeshBasicMaterial;

  private readonly hazardGroup = new THREE.Group();
  private readonly hazardCageMat: THREE.LineBasicMaterial;
  private readonly hazardBlinkLeftMat: THREE.MeshBasicMaterial;
  private readonly hazardBlinkRightMat: THREE.MeshBasicMaterial;
  private readonly crashRingMesh: THREE.Mesh;
  private readonly crashRingMat: THREE.MeshBasicMaterial;
  private readonly safeArcMesh: THREE.Mesh;
  private readonly safeArcMat: THREE.MeshBasicMaterial;

  private readonly corridorGeo: THREE.BufferGeometry;
  private readonly corridorMat: THREE.MeshBasicMaterial;
  private readonly railLeftGeo: THREE.BufferGeometry;
  private readonly railRightGeo: THREE.BufferGeometry;
  private readonly railMat: THREE.LineBasicMaterial;

  private readonly ambientCars: Array<{ mesh: THREE.Group; laneX: number; baseZ: number; relSpeed: number }> = [];
  private lidarAngle = 0;
  private prevRespawns = 0;
  private respawnFlash = 0;
  private crashShake = 0;
  private prevCollided = false;

  constructor(isQnx: boolean) {
    this.isQnx = isQnx;
    this.scene.background = new THREE.Color(0x070b10);
    this.scene.fog = new THREE.FogExp2(0x070b10, 0.0125);

    this.camera.position.set(0, 4.35, -7.2);
    this.camera.lookAt(0, 0.9, 13.5);

    const ambient = new THREE.AmbientLight(0xdbeafe, 1.0);
    this.scene.add(ambient);

    const hemi = new THREE.HemisphereLight(0x7dd3fc, 0x0f172a, 0.75);
    this.scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xf8fafc, 1.15);
    dir.position.set(8, 16, -6);
    this.scene.add(dir);

    // Roadbed (3 lanes across -5.8 .. +5.8)
    const road = new THREE.Mesh(
      new THREE.PlaneGeometry(12.2, 160),
      new THREE.MeshStandardMaterial({ color: 0x0b121c, roughness: 0.85, metalness: 0.1 }),
    );
    road.rotation.x = -Math.PI / 2;
    road.position.set(0, 0, 62);
    this.scene.add(road);

    // Subtle ground shoulders
    const groundMat = new THREE.MeshBasicMaterial({ color: 0x06090e });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(90, 170), groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, -0.02, 62);
    this.scene.add(ground);

    // Outer boundary neon rails
    const shoulderColor = isQnx ? 0x0e7490 : 0x334155;
    for (const sx of [-5.85, 5.85]) {
      const rail = new THREE.Mesh(
        new THREE.BoxGeometry(0.11, 0.03, 155),
        new THREE.MeshBasicMaterial({ color: shoulderColor }),
      );
      rail.position.set(sx, 0.015, 62);
      this.scene.add(rail);
    }

    // Distance reference ticks ahead of ego (10m, 20m, 30m, 40m mapped via 2.15 + d*0.72)
    for (const d of [10, 20, 30, 40]) {
      const tickStrip = new THREE.Mesh(
        new THREE.PlaneGeometry(3.4, 0.09),
        new THREE.MeshBasicMaterial({ color: 0x1e3a5f, transparent: true, opacity: 0.6 }),
      );
      tickStrip.rotation.x = -Math.PI / 2;
      tickStrip.position.set(0, 0.008, 2.15 + d * 0.72);
      this.scene.add(tickStrip);
    }

    // Animated dashed lane dividers
    const dashGeo = new THREE.PlaneGeometry(0.11, 2.2);
    const dashMat = new THREE.MeshBasicMaterial({ color: 0x475569, transparent: true, opacity: 0.8 });
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const dl = new THREE.Mesh(dashGeo, dashMat);
      dl.rotation.x = -Math.PI / 2;
      dl.position.set(-1.95, 0.01, i * DASH_SPACING - 8);
      this.scene.add(dl);
      this.dashesLeft.push(dl);

      const dr = new THREE.Mesh(dashGeo, dashMat);
      dr.rotation.x = -Math.PI / 2;
      dr.position.set(1.95, 0.01, i * DASH_SPACING - 8);
      this.scene.add(dr);
      this.dashesRight.push(dr);
    }

    // Dynamic FSD drive corridor (preallocated typed arrays)
    this.corridorGeo = new THREE.BufferGeometry();
    const vertCount = (CORRIDOR_SEGMENTS + 1) * 2;
    this.corridorGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertCount * 3), 3));
    const idx: number[] = [];
    for (let i = 0; i < CORRIDOR_SEGMENTS; i += 1) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      idx.push(a, b, c, b, d, c);
    }
    this.corridorGeo.setIndex(idx);
    this.corridorMat = new THREE.MeshBasicMaterial({
      color: isQnx ? 0x00e5c8 : 0x38bdf8,
      transparent: true,
      opacity: 0.3,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const corridorMesh = new THREE.Mesh(this.corridorGeo, this.corridorMat);
    this.scene.add(corridorMesh);

    this.railLeftGeo = new THREE.BufferGeometry();
    this.railRightGeo = new THREE.BufferGeometry();
    this.railLeftGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array((CORRIDOR_SEGMENTS + 1) * 3), 3),
    );
    this.railRightGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array((CORRIDOR_SEGMENTS + 1) * 3), 3),
    );
    this.railMat = new THREE.LineBasicMaterial({
      color: isQnx ? 0x00e5c8 : 0x7dd3fc,
      transparent: true,
      opacity: 0.9,
    });
    this.scene.add(new THREE.Line(this.railLeftGeo, this.railMat));
    this.scene.add(new THREE.Line(this.railRightGeo, this.railMat));

    // Ego Sedan (Tesla FSD vector silhouette)
    const accentWire = isQnx ? 0x00e5c8 : 0x94a3b8;
    const chassis = makeBoxMesh(1.88, 0.56, 4.3, 0x162231, accentWire, 0.78);
    chassis.group.position.set(0, 0.44, 0);
    this.egoBodyMat = chassis.mat;
    this.egoWireMat = chassis.wireMat;
    this.egoGroup.add(chassis.group);

    const cabin = makeBoxMesh(1.48, 0.48, 2.05, 0x0e1824, accentWire, 0.65);
    cabin.group.position.set(0, 0.94, -0.2);
    this.egoGroup.add(cabin.group);

    // Wheels
    const wheelGeo = new THREE.CylinderGeometry(0.32, 0.32, 0.24, 16);
    wheelGeo.rotateZ(Math.PI / 2);
    const wheelMat = new THREE.MeshStandardMaterial({ color: 0x090d14, roughness: 0.6 });
    for (const [wx, wz] of [
      [-0.92, 1.32],
      [0.92, 1.32],
      [-0.92, -1.32],
      [0.92, -1.32],
    ]) {
      const wheel = new THREE.Mesh(wheelGeo, wheelMat);
      wheel.position.set(wx, 0.32, wz);
      this.egoGroup.add(wheel);
    }

    // Front DRL strip + subtle ground headlight beams
    const drl = new THREE.Mesh(
      new THREE.BoxGeometry(1.66, 0.07, 0.06),
      new THREE.MeshBasicMaterial({ color: 0xe0f2fe }),
    );
    drl.position.set(0, 0.47, 2.15);
    this.egoGroup.add(drl);

    const beamGeo = new THREE.PlaneGeometry(2.6, 8.5);
    const beamMat = new THREE.MeshBasicMaterial({
      color: 0xbae6fd,
      transparent: true,
      opacity: 0.08,
      depthWrite: false,
    });
    const beam = new THREE.Mesh(beamGeo, beamMat);
    beam.rotation.x = -Math.PI / 2;
    beam.position.set(0, 0.02, 6.4);
    this.egoGroup.add(beam);

    // Rear Brake Bar + Brake Flare Glow
    this.brakeBarMat = new THREE.MeshBasicMaterial({ color: 0x7f1d1d });
    const brakeBar = new THREE.Mesh(new THREE.BoxGeometry(1.72, 0.11, 0.06), this.brakeBarMat);
    brakeBar.position.set(0, 0.56, -2.15);
    this.egoGroup.add(brakeBar);

    this.brakeGlowMat = new THREE.MeshBasicMaterial({
      color: 0xef4444,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
    });
    const brakeGlow = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 0.75), this.brakeGlowMat);
    brakeGlow.position.set(0, 0.56, -2.22);
    brakeGlow.rotation.y = Math.PI;
    this.egoGroup.add(brakeGlow);

    // Roof LiDAR Puck & Volumetric Sweep Cone (QNX pane only)
    this.lidarSweepMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.24,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.lidarRingMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    if (isQnx) {
      const puck = new THREE.Mesh(
        new THREE.CylinderGeometry(0.22, 0.26, 0.14, 16),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8 }),
      );
      puck.position.set(0, 1.24, -0.15);
      this.egoGroup.add(puck);

      const wedge = new THREE.Mesh(new THREE.CircleGeometry(10.5, 24, -0.35, 0.7), this.lidarSweepMat);
      wedge.rotation.x = -Math.PI / 2;
      wedge.position.set(0, 1.24, -0.15);
      this.lidarGroup.add(wedge);

      const ring = new THREE.Mesh(new THREE.RingGeometry(1.85, 2.0, 36), this.lidarRingMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(0, 0.04, 0);
      this.lidarGroup.add(ring);

      this.egoGroup.add(this.lidarGroup);
    }

    this.scene.add(this.egoGroup);

    // Hazard Cut-In SUV + FSD Wireframe Cage
    const suvBody = makeBoxMesh(2.04, 0.78, 4.5, 0x261d19, 0xf59e0b, 0.75);
    suvBody.group.position.set(0, 0.56, 0);
    this.hazardGroup.add(suvBody.group);

    const suvCabin = makeBoxMesh(1.8, 0.62, 2.7, 0x191512, 0xf59e0b, 0.6);
    suvCabin.group.position.set(0, 1.22, -0.15);
    this.hazardGroup.add(suvCabin.group);

    const cageGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(2.34, 1.72, 4.82));
    this.hazardCageMat = new THREE.LineBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.85,
    });
    const cage = new THREE.LineSegments(cageGeo, this.hazardCageMat);
    cage.position.set(0, 0.9, 0);
    this.hazardGroup.add(cage);

    this.hazardBlinkLeftMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    this.hazardBlinkRightMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    const blinkL = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.08), this.hazardBlinkLeftMat);
    blinkL.position.set(-0.74, 0.66, -2.26);
    const blinkR = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.14, 0.08), this.hazardBlinkRightMat);
    blinkR.position.set(0.74, 0.66, -2.26);
    this.hazardGroup.add(blinkL, blinkR);
    this.scene.add(this.hazardGroup);

    // Crash Shockwave Ring & Safe Stop Clearance Indicator
    this.crashRingMat = new THREE.MeshBasicMaterial({
      color: 0xef4444,
      transparent: true,
      opacity: 0.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.crashRingMesh = new THREE.Mesh(new THREE.RingGeometry(1.1, 1.45, 36), this.crashRingMat);
    this.crashRingMesh.rotation.x = -Math.PI / 2;
    this.crashRingMesh.position.set(0, 0.05, 2.2);
    this.scene.add(this.crashRingMesh);

    this.safeArcMat = new THREE.MeshBasicMaterial({
      color: 0x00e5c8,
      transparent: true,
      opacity: 0.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.safeArcMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 0.28), this.safeArcMat);
    this.safeArcMesh.rotation.x = -Math.PI / 2;
    this.safeArcMesh.position.set(0, 0.04, 8.2);
    this.scene.add(this.safeArcMesh);

    // Subtle adjacent traffic FSD ghosts for Tesla perception depth
    const ghostOffsets = [
      { laneX: -3.7, baseZ: 18, relSpeed: 0.35 },
      { laneX: 3.7, baseZ: 34, relSpeed: 0.55 },
      { laneX: 3.7, baseZ: 74, relSpeed: 0.42 },
    ];
    for (const g of ghostOffsets) {
      const ghost = makeBoxMesh(1.85, 1.15, 4.2, 0x0f172a, 0x475569, 0.45, 0.48);
      ghost.group.position.set(g.laneX, 0.62, g.baseZ);
      this.scene.add(ghost.group);
      this.ambientCars.push({ mesh: ghost.group, ...g });
    }
  }

  private updateCorridor(
    steerRad: number,
    distM: number,
    collided: boolean,
    alive: boolean,
    brakePct: number,
    watchdogTripped: boolean,
  ): void {
    const lengthZ = Math.max(2.2, Math.min(26.0, distM * 0.72 + 1.4));
    const widthHalf = 0.92;
    const posArr = (this.corridorGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const leftArr = (this.railLeftGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const rightArr = (this.railRightGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;

    for (let i = 0; i <= CORRIDOR_SEGMENTS; i += 1) {
      const t = i / CORRIDOR_SEGMENTS;
      const z = 2.25 + t * lengthZ;
      const cx = Math.sin(steerRad * 1.6) * (t * t) * 4.5;

      const vIdx = i * 6;
      posArr[vIdx] = cx - widthHalf;
      posArr[vIdx + 1] = 0.025;
      posArr[vIdx + 2] = z;
      posArr[vIdx + 3] = cx + widthHalf;
      posArr[vIdx + 4] = 0.025;
      posArr[vIdx + 5] = z;

      const rIdx = i * 3;
      leftArr[rIdx] = cx - widthHalf;
      leftArr[rIdx + 1] = 0.04;
      leftArr[rIdx + 2] = z;
      rightArr[rIdx] = cx + widthHalf;
      rightArr[rIdx + 1] = 0.04;
      rightArr[rIdx + 2] = z;
    }
    this.corridorGeo.attributes.position.needsUpdate = true;
    this.railLeftGeo.attributes.position.needsUpdate = true;
    this.railRightGeo.attributes.position.needsUpdate = true;

    let colorHex = this.isQnx ? 0x00e5c8 : 0x38bdf8;
    let opacity = 0.28;
    if (collided || !alive || (!this.isQnx && brakePct === 0 && distM < 32)) {
      colorHex = 0xef4444;
      opacity = collided ? 0.16 : 0.34;
    } else if (watchdogTripped || brakePct >= 80) {
      colorHex = watchdogTripped ? 0xf59e0b : 0x00e5c8;
      opacity = 0.36;
    }
    this.corridorMat.color.setHex(colorHex);
    this.corridorMat.opacity = opacity;
    this.railMat.color.setHex(colorHex);
  }

  update(state: LaneVisualState, dtSec: number, nowSec: number): void {
    // Scroll road dashes with pos_m
    const scrollOffset = state.posM % DASH_SPACING;
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const z = i * DASH_SPACING - scrollOffset - 8;
      this.dashesLeft[i].position.z = z;
      this.dashesRight[i].position.z = z;
    }

    // Move ambient neighbor traffic gently relative to ego speed
    for (const ac of this.ambientCars) {
      const drift = (state.posM * ac.relSpeed) % 120;
      const wrapped = ((ac.baseZ - drift + 120) % 110) - 10;
      ac.mesh.position.z = wrapped;
    }

    // Lateral sway & brake dive pitch
    const egoPitch = state.brakePct > 10 ? 0.028 * (state.brakePct / 100) : 0;
    this.egoGroup.rotation.x = egoPitch;
    this.egoGroup.rotation.y = state.steerRad * 0.35;

    // Trigger collision shockwave on rising edge
    if (state.collided && !this.prevCollided) {
      this.crashShake = 1.0;
    }
    this.prevCollided = state.collided;
    this.crashShake = Math.max(0, this.crashShake - dtSec * 1.9);

    if (state.respawnCount > this.prevRespawns) {
      this.respawnFlash = 1.0;
    }
    this.prevRespawns = state.respawnCount;
    this.respawnFlash = Math.max(0, this.respawnFlash - dtSec * 1.4);

    // Ego chassis wire state
    if (state.collided || !state.alive) {
      this.egoWireMat.color.setHex(0xef4444);
      this.egoBodyMat.color.setHex(0x281317);
    } else if (state.watchdogTripped) {
      this.egoWireMat.color.setHex(0xf59e0b);
      this.egoBodyMat.color.setHex(0x1e293b);
    } else {
      this.egoWireMat.color.setHex(this.isQnx ? 0x00e5c8 : 0x94a3b8);
      this.egoBodyMat.color.setHex(0x162231);
    }

    // Rear brake lightbar intensity
    if (state.brakePct > 5) {
      this.brakeBarMat.color.setHex(0xff2e43);
      this.brakeGlowMat.opacity = 0.25 + (state.brakePct / 100) * 0.55;
    } else {
      this.brakeBarMat.color.setHex(0x7f1d1d);
      this.brakeGlowMat.opacity = 0;
    }

    // QNX Roof LiDAR spinner
    if (this.isQnx) {
      this.lidarGroup.visible = state.lidarAlive;
      if (state.lidarAlive) {
        this.lidarAngle += dtSec * 4.2;
        this.lidarGroup.rotation.y = this.lidarAngle;
        if (this.respawnFlash > 0.05) {
          this.lidarSweepMat.color.setHex(0xf59e0b);
          this.lidarRingMat.color.setHex(0xf59e0b);
        } else {
          this.lidarSweepMat.color.setHex(0x38bdf8);
          this.lidarRingMat.color.setHex(0x38bdf8);
        }
      }
    }

    // Cut-in hazard SUV placement & lane merge animation
    const cutInProgress = Math.max(0, Math.min(1, (state.tick - 12) / 6));
    const smoothMerge = cutInProgress * cutInProgress * (3 - 2 * cutInProgress);
    const hazardX = state.hazard ? 0.0 : -3.7 * (1.0 - smoothMerge);
    const hazardZ = 4.4 + state.obstacleDistM * 0.72;
    this.hazardGroup.position.set(hazardX, 0, hazardZ);

    const blinkOn = Math.floor(nowSec * 3.5) % 2 === 0;
    const blinkColor = state.hazard && blinkOn ? 0xfbbf24 : 0x78350f;
    this.hazardBlinkLeftMat.color.setHex(blinkColor);
    this.hazardBlinkRightMat.color.setHex(blinkColor);

    if (state.collided) {
      this.hazardCageMat.color.setHex(0xef4444);
    } else if (!state.collided && state.speedMps < 0.2 && state.hazard) {
      this.hazardCageMat.color.setHex(0x00e5c8);
    } else if (state.hazard) {
      this.hazardCageMat.color.setHex(0xf59e0b);
    } else {
      this.hazardCageMat.color.setHex(0x38bdf8);
    }

    // Collision shockwave ring vs safe-stop clearance strip
    if (state.collided) {
      const pulse = 1.0 + Math.sin(nowSec * 6.0) * 0.16;
      this.crashRingMesh.scale.set(pulse * 1.4, pulse * 1.4, 1);
      this.crashRingMat.opacity = 0.65;
      this.safeArcMat.opacity = 0;
    } else {
      this.crashRingMat.opacity = 0;
      if (state.hazard && state.speedMps <= 0.25 && state.obstacleDistM > 1.0) {
        this.safeArcMesh.position.z = 2.15 + state.obstacleDistM * 0.36;
        this.safeArcMat.opacity = 0.72;
      } else {
        this.safeArcMat.opacity = 0;
      }
    }

    // Update FSD vector corridor
    this.updateCorridor(
      state.steerRad,
      state.obstacleDistM,
      state.collided,
      state.alive,
      state.brakePct,
      state.watchdogTripped,
    );

    // Subtle chase camera shake on collision
    const sx = this.crashShake > 0 ? Math.sin(nowSec * 52) * 0.22 * this.crashShake : 0;
    const sy = this.crashShake > 0 ? Math.cos(nowSec * 44) * 0.14 * this.crashShake : 0;
    this.camera.position.set(sx, 4.35 + sy - egoPitch * 2.5, -7.2);
    this.camera.lookAt(0, 0.9, 13.5);
  }

  dispose(): void {
    this.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments || obj instanceof THREE.Line) {
        obj.geometry.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) m.dispose();
      }
    });
  }
}
