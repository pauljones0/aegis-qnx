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
const DASH_COUNT = 24;
const DASH_SPACING = 6.0;
const POLE_COUNT = 10;
const POLE_SPACING = 14.0;
const LIDAR_POINTS = 480;

function makeRadialPointTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
    grad.addColorStop(0, 'rgba(255, 255, 255, 1.0)');
    grad.addColorStop(0.45, 'rgba(255, 255, 255, 0.85)');
    grad.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function makeBrakeBloomTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(64, 32, 4, 64, 32, 60);
    grad.addColorStop(0, 'rgba(255, 65, 85, 0.95)');
    grad.addColorStop(0.45, 'rgba(239, 68, 68, 0.45)');
    grad.addColorStop(1, 'rgba(239, 68, 68, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 64);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function makeDistanceMarker(label: string): THREE.Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 56;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 192, 56);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(6, 28);
    ctx.lineTo(52, 28);
    ctx.stroke();

    ctx.fillStyle = 'rgba(186, 230, 253, 0.9)';
    ctx.font = '700 26px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 62, 28);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    opacity: 0.78,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.75, 0.52), mat);
  /* Camera at (0, 4.45, -7.4) looks toward +Z: +X is screen-left, +Z is screen-up */
  mesh.rotation.set(-Math.PI / 2, 0, Math.PI);
  return mesh;
}

function buildExtrudedProfile(
  points: Array<[number, number]>,
  width: number,
  color: number,
  wireColor: number,
  wireOpacity: number,
  bodyOpacity = 1.0,
): { group: THREE.Group; mat: THREE.MeshStandardMaterial; wireMat: THREE.LineBasicMaterial } {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) {
    shape.lineTo(points[i][0], points[i][1]);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: true,
    bevelThickness: 0.05,
    bevelSize: 0.04,
    bevelSegments: 2,
  });
  // Rotate so X (length) aligns with +Z forward and extrude depth centers on X
  geo.translate(0, 0, -width / 2);
  geo.rotateY(-Math.PI / 2);

  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.32,
    metalness: 0.55,
    transparent: bodyOpacity < 1.0,
    opacity: bodyOpacity,
  });
  const mesh = new THREE.Mesh(geo, mat);

  const edges = new THREE.EdgesGeometry(geo, 18);
  const wireMat = new THREE.LineBasicMaterial({
    color: wireColor,
    transparent: true,
    opacity: wireOpacity,
  });
  const wire = new THREE.LineSegments(edges, wireMat);

  const group = new THREE.Group();
  group.add(mesh, wire);
  return { group, mat, wireMat };
}

function addWheels(group: THREE.Group, wheelPositions: Array<[number, number]>, rimColor: number): void {
  const tireGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.24, 18);
  tireGeo.rotateZ(Math.PI / 2);
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x090d14, roughness: 0.65 });
  const rimGeo = new THREE.TorusGeometry(0.21, 0.03, 8, 18);
  rimGeo.rotateY(Math.PI / 2);
  const rimMat = new THREE.MeshBasicMaterial({ color: rimColor });

  for (const [wx, wz] of wheelPositions) {
    const tire = new THREE.Mesh(tireGeo, tireMat);
    tire.position.set(wx, 0.34, wz);
    const rim = new THREE.Mesh(rimGeo, rimMat);
    rim.position.set(wx + (wx > 0 ? 0.13 : -0.13), 0.34, wz);
    group.add(tire, rim);
  }
}

export class FsdLaneWorld {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(45, 1, 0.2, 165);
  private readonly isQnx: boolean;

  private readonly dashesLeft: THREE.Mesh[] = [];
  private readonly dashesRight: THREE.Mesh[] = [];
  private readonly polesLeft: THREE.Mesh[] = [];
  private readonly polesRight: THREE.Mesh[] = [];

  private readonly egoGroup = new THREE.Group();
  private readonly egoBodyMat: THREE.MeshStandardMaterial;
  private readonly egoWireMat: THREE.LineBasicMaterial;
  private readonly brakeBarMat: THREE.MeshBasicMaterial;
  private readonly brakeGlowMat: THREE.MeshBasicMaterial;
  private readonly lidarGroup = new THREE.Group();
  private readonly lidarSweepMat: THREE.MeshBasicMaterial;
  private readonly lidarRingMat: THREE.MeshBasicMaterial;

  private readonly lidarCloudPositions = new Float32Array(LIDAR_POINTS * 3);
  private readonly lidarCloudColors = new Float32Array(LIDAR_POINTS * 3);
  private readonly lidarCloudGeo = new THREE.BufferGeometry();
  private readonly lidarCloudPoints: THREE.Points | null = null;

  private readonly hazardGroup = new THREE.Group();
  private readonly hazardCageMat: THREE.LineBasicMaterial;
  private readonly hazardBlinkLeftMat: THREE.MeshBasicMaterial;
  private readonly hazardBlinkRightMat: THREE.MeshBasicMaterial;
  private readonly cutInArcGeo = new THREE.BufferGeometry();
  private readonly cutInArcMat: THREE.LineBasicMaterial;
  private readonly cutInArcLine: THREE.Line;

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
  private prevTick = 0;
  private respawnFlash = 0;
  private crashShake = 0;
  private prevCollided = false;

  constructor(isQnx: boolean) {
    this.isQnx = isQnx;
    this.scene.background = new THREE.Color(0x070b10);
    this.scene.fog = new THREE.FogExp2(0x070b10, 0.0115);

    this.camera.position.set(0, 4.45, -7.4);
    this.camera.lookAt(0, 0.9, 14.0);

    this.scene.add(new THREE.AmbientLight(0xdbeafe, 1.05));
    this.scene.add(new THREE.HemisphereLight(0x7dd3fc, 0x0f172a, 0.8));
    const dir = new THREE.DirectionalLight(0xf8fafc, 1.25);
    dir.position.set(9, 17, -7);
    this.scene.add(dir);

    // Three-lane highway + subtle outer ground plane
    const road = new THREE.Mesh(
      new THREE.PlaneGeometry(12.4, 165),
      new THREE.MeshStandardMaterial({ color: 0x0b121c, roughness: 0.85, metalness: 0.12 }),
    );
    road.rotation.x = -Math.PI / 2;
    road.position.set(0, 0, 62);
    this.scene.add(road);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(96, 175),
      new THREE.MeshBasicMaterial({ color: 0x06090e }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, -0.02, 62);
    this.scene.add(ground);

    const shoulderColor = isQnx ? 0x0ea5e9 : 0x475569;
    for (const sx of [-5.95, 5.95]) {
      const rail = new THREE.Mesh(
        new THREE.BoxGeometry(0.11, 0.04, 160),
        new THREE.MeshBasicMaterial({ color: shoulderColor }),
      );
      rail.position.set(sx, 0.02, 62);
      this.scene.add(rail);
    }

    // Canvas-textured 10m / 20m / 30m distance markers flanking drive corridor upright
    for (const d of [10, 20, 30]) {
      const marker = makeDistanceMarker(`${d}m`);
      marker.position.set(1.75, 0.036, 2.48 + d * 0.72);
      this.scene.add(marker);
    }

    // Scrolling highway lane dashes
    const dashGeo = new THREE.PlaneGeometry(0.11, 2.25);
    const dashMat = new THREE.MeshBasicMaterial({ color: 0x475569, transparent: true, opacity: 0.82 });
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

    // Scrolling subtle roadside light poles for speed sensation
    const poleGeo = new THREE.BoxGeometry(0.08, 3.2, 0.08);
    const poleMat = new THREE.MeshBasicMaterial({ color: 0x1e293b, transparent: true, opacity: 0.7 });
    for (let i = 0; i < POLE_COUNT; i += 1) {
      const pl = new THREE.Mesh(poleGeo, poleMat);
      pl.position.set(-6.8, 1.6, i * POLE_SPACING - 5);
      const pr = new THREE.Mesh(poleGeo, poleMat);
      pr.position.set(6.8, 1.6, i * POLE_SPACING - 5);
      this.scene.add(pl, pr);
      this.polesLeft.push(pl);
      this.polesRight.push(pr);
    }

    // Dynamic curved FSD vector drive corridor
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
    this.scene.add(new THREE.Mesh(this.corridorGeo, this.corridorMat));

    this.railLeftGeo = new THREE.BufferGeometry();
    this.railRightGeo = new THREE.BufferGeometry();
    this.railLeftGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((CORRIDOR_SEGMENTS + 1) * 3), 3));
    this.railRightGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((CORRIDOR_SEGMENTS + 1) * 3), 3));
    this.railMat = new THREE.LineBasicMaterial({
      color: isQnx ? 0x00e5c8 : 0x7dd3fc,
      transparent: true,
      opacity: 0.92,
    });
    this.scene.add(new THREE.Line(this.railLeftGeo, this.railMat));
    this.scene.add(new THREE.Line(this.railRightGeo, this.railMat));

    // Sculpted aerodynamic fastback Ego Sedan (length -2.2 .. +2.25 along Z)
    const accentWire = isQnx ? 0x00e5c8 : 0x94a3b8;
    const sedanProfile: Array<[number, number]> = [
      [-2.18, 0.24],
      [2.12, 0.22],
      [2.24, 0.44],
      [2.05, 0.62],
      [0.95, 0.78],
      [0.25, 1.24],
      [-0.72, 1.25],
      [-1.72, 0.88],
      [-2.18, 0.78],
    ];
    const body = buildExtrudedProfile(sedanProfile, 1.84, 0x162232, accentWire, 0.82);
    this.egoBodyMat = body.mat;
    this.egoWireMat = body.wireMat;
    this.egoGroup.add(body.group);

    // Sleek dark canopy inset
    const glassProfile: Array<[number, number]> = [
      [-1.55, 0.89],
      [0.86, 0.8],
      [0.22, 1.23],
      [-0.68, 1.24],
    ];
    const canopy = buildExtrudedProfile(glassProfile, 1.54, 0x070d16, accentWire, 0.55);
    this.egoGroup.add(canopy.group);

    addWheels(
      this.egoGroup,
      [
        [-0.9, 1.34],
        [0.9, 1.34],
        [-0.9, -1.32],
        [0.9, -1.32],
      ],
      isQnx ? 0x38bdf8 : 0x64748b,
    );

    // Front DRL eyebrow + volumetric twin headlight floor beams
    const drl = new THREE.Mesh(
      new THREE.BoxGeometry(1.68, 0.06, 0.06),
      new THREE.MeshBasicMaterial({ color: 0xe0f2fe }),
    );
    drl.position.set(0, 0.47, 2.24);
    this.egoGroup.add(drl);

    const beamShape = new THREE.Shape();
    beamShape.moveTo(-0.55, 0);
    beamShape.lineTo(0.55, 0);
    beamShape.lineTo(1.7, 9.5);
    beamShape.lineTo(-1.7, 9.5);
    beamShape.closePath();
    const beamGeo = new THREE.ShapeGeometry(beamShape);
    beamGeo.rotateX(Math.PI / 2);
    const beam = new THREE.Mesh(
      beamGeo,
      new THREE.MeshBasicMaterial({
        color: 0xbae6fd,
        transparent: true,
        opacity: 0.075,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    beam.position.set(0, 0.02, 2.22);
    this.egoGroup.add(beam);

    // Rear Brake Lightbar + Bloom Glow
    this.brakeBarMat = new THREE.MeshBasicMaterial({ color: 0x7f1d1d });
    const brakeBar = new THREE.Mesh(new THREE.BoxGeometry(1.74, 0.1, 0.06), this.brakeBarMat);
    brakeBar.position.set(0, 0.66, -2.2);
    this.egoGroup.add(brakeBar);

    this.brakeGlowMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: makeBrakeBloomTexture(),
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const brakeGlow = new THREE.Mesh(new THREE.PlaneGeometry(2.7, 0.96), this.brakeGlowMat);
    brakeGlow.position.set(0, 0.66, -2.26);
    brakeGlow.rotation.y = Math.PI;
    this.egoGroup.add(brakeGlow);

    // Roof LiDAR Puck, Radar Wedge & Real-Time 3D Point Cloud (QNX lane)
    this.lidarSweepMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.22,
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
        new THREE.CylinderGeometry(0.22, 0.26, 0.14, 18),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8 }),
      );
      puck.position.set(0, 1.32, -0.2);
      this.egoGroup.add(puck);

      const wedge = new THREE.Mesh(new THREE.CircleGeometry(10.5, 24, -0.35, 0.7), this.lidarSweepMat);
      wedge.rotation.x = -Math.PI / 2;
      wedge.position.set(0, 1.32, -0.2);
      this.lidarGroup.add(wedge);

      const ring = new THREE.Mesh(new THREE.RingGeometry(1.9, 2.06, 36), this.lidarRingMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(0, 0.04, 0);
      this.lidarGroup.add(ring);
      this.egoGroup.add(this.lidarGroup);

      this.lidarCloudGeo.setAttribute(
        'position',
        new THREE.BufferAttribute(this.lidarCloudPositions, 3),
      );
      this.lidarCloudGeo.setAttribute(
        'color',
        new THREE.BufferAttribute(this.lidarCloudColors, 3),
      );
      this.lidarCloudPoints = new THREE.Points(
        this.lidarCloudGeo,
        new THREE.PointsMaterial({
          size: 0.34,
          map: makeRadialPointTexture(),
          vertexColors: true,
          transparent: true,
          alphaTest: 0.04,
          opacity: 0.94,
          depthWrite: false,
        }),
      );
      this.scene.add(this.lidarCloudPoints);
    }

    this.scene.add(this.egoGroup);

    // Sculpted Cut-In Hazard SUV + Greenhouse Canopy + Perception Cage
    const suvProfile: Array<[number, number]> = [
      [-2.18, 0.28],
      [2.16, 0.26],
      [2.26, 0.65],
      [1.86, 0.96],
      [1.06, 0.98],
      [0.48, 1.62],
      [-1.78, 1.62],
      [-2.18, 1.02],
    ];
    const suv = buildExtrudedProfile(suvProfile, 2.0, 0x2d211b, 0xf59e0b, 0.85);
    this.hazardGroup.add(suv.group);
    const suvGlassProfile: Array<[number, number]> = [
      [-1.66, 1.05],
      [0.98, 1.01],
      [0.44, 1.59],
      [-1.68, 1.59],
    ];
    const suvGlass = buildExtrudedProfile(suvGlassProfile, 1.72, 0x090e16, 0xfbbf24, 0.45);
    this.hazardGroup.add(suvGlass.group);
    addWheels(
      this.hazardGroup,
      [
        [-0.98, 1.36],
        [0.98, 1.36],
        [-0.98, -1.36],
        [0.98, -1.36],
      ],
      0xf59e0b,
    );

    const cageGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(2.36, 1.82, 4.46));
    this.hazardCageMat = new THREE.LineBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.86 });
    const cage = new THREE.LineSegments(cageGeo, this.hazardCageMat);
    cage.position.set(0, 0.94, 0.05);
    this.hazardGroup.add(cage);

    const tailLampMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const tailL = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.14, 0.08), tailLampMat);
    tailL.position.set(-0.68, 0.88, -2.21);
    const tailR = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.14, 0.08), tailLampMat);
    tailR.position.set(0.68, 0.88, -2.21);
    this.hazardGroup.add(tailL, tailR);

    this.hazardBlinkLeftMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    this.hazardBlinkRightMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    const blinkL = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.14, 0.08), this.hazardBlinkLeftMat);
    blinkL.position.set(-0.76, 0.76, -2.24);
    const blinkR = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.14, 0.08), this.hazardBlinkRightMat);
    blinkR.position.set(0.76, 0.76, -2.24);
    this.hazardGroup.add(blinkL, blinkR);
    this.scene.add(this.hazardGroup);

    // Cut-in trajectory arc prediction line
    this.cutInArcGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(20 * 3), 3));
    this.cutInArcMat = new THREE.LineBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0,
    });
    this.cutInArcLine = new THREE.Line(this.cutInArcGeo, this.cutInArcMat);
    this.scene.add(this.cutInArcLine);

    // Crash Shockwave Ring & Safe Stop Clearance Strip
    this.crashRingMat = new THREE.MeshBasicMaterial({
      color: 0xef4444,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.crashRingMesh = new THREE.Mesh(new THREE.RingGeometry(1.15, 1.52, 36), this.crashRingMat);
    this.crashRingMesh.rotation.x = -Math.PI / 2;
    this.crashRingMesh.position.set(0, 0.05, 2.25);
    this.scene.add(this.crashRingMesh);

    this.safeArcMat = new THREE.MeshBasicMaterial({
      color: 0x00e5c8,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.safeArcMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 0.3), this.safeArcMat);
    this.safeArcMesh.rotation.x = -Math.PI / 2;
    this.safeArcMesh.position.set(0, 0.04, 8.2);
    this.scene.add(this.safeArcMesh);

    // Sculpted passing ghost sedans in adjacent lanes
    const ghostOffsets = [
      { laneX: -3.75, baseZ: 18, relSpeed: 0.35 },
      { laneX: 3.75, baseZ: 34, relSpeed: 0.55 },
      { laneX: 3.75, baseZ: 74, relSpeed: 0.42 },
    ];
    for (const g of ghostOffsets) {
      const ghost = buildExtrudedProfile(sedanProfile, 1.8, 0x0f172a, 0x475569, 0.45, 0.42);
      ghost.group.position.set(g.laneX, 0, g.baseZ);
      this.scene.add(ghost.group);
      this.ambientCars.push({ mesh: ghost.group, ...g });
    }
  }

  private updateLidarCloud(lidarAlive: boolean, hazardX: number, hazardZ: number, nowSec: number): void {
    if (!this.lidarCloudPoints) return;
    this.lidarCloudPoints.visible = lidarAlive;
    if (!lidarAlive) return;

    const pos = this.lidarCloudPositions;
    const col = this.lidarCloudColors;
    const flash = this.respawnFlash > 0.05;
    const sweepPulse = (nowSec * 14) % 24;

    // 320 road/rail arc points + 160 concentrated hazard SUV hits
    for (let i = 0; i < LIDAR_POINTS; i += 1) {
      const idx = i * 3;
      if (i < 320) {
        const ring = Math.floor(i / 40); // 8 concentric scan rings
        const sector = (i % 40) / 39;
        const radius = 5.0 + ((ring * 3.8 + sweepPulse) % 30.0);
        const angle = (sector - 0.5) * 1.45;
        const px = Math.sin(angle) * radius;
        const clampedX = Math.max(-5.85, Math.min(5.85, px));
        const isRail = Math.abs(px) > 5.85;
        pos[idx] = clampedX;
        pos[idx + 1] = isRail ? 0.35 + ((i * 7) % 5) * 0.08 : 0.05;
        pos[idx + 2] = 0.4 + Math.cos(angle) * radius;

        if (flash) {
          col[idx] = 0.96; col[idx + 1] = 0.62; col[idx + 2] = 0.04;
        } else {
          col[idx] = 0.22; col[idx + 1] = 0.74; col[idx + 2] = 0.97;
        }
      } else {
        const j = i - 320;
        const u = (j % 16) / 15 - 0.5;
        const v = Math.floor(j / 16) / 9;
        const jitter = Math.sin(nowSec * 9.0 + j * 1.3) * 0.04;
        pos[idx] = hazardX + u * 2.1 + jitter;
        pos[idx + 1] = 0.35 + v * 1.25;
        pos[idx + 2] = hazardZ - 2.28 + (j % 3) * 0.14;
        // Target hits glow bright nominal teal/cyan (or amber on respawn burst)
        if (flash) {
          col[idx] = 0.98; col[idx + 1] = 0.75; col[idx + 2] = 0.14;
        } else {
          col[idx] = 0.0; col[idx + 1] = 0.92; col[idx + 2] = 0.8;
        }
      }
    }
    this.lidarCloudGeo.attributes.position.needsUpdate = true;
    this.lidarCloudGeo.attributes.color.needsUpdate = true;
  }

  private updateCorridor(
    steerRad: number,
    distM: number,
    collided: boolean,
    alive: boolean,
    brakePct: number,
    watchdogTripped: boolean,
  ): void {
    const lengthZ = Math.max(0.4, Math.min(26.0, distM * 0.72 - 0.12));
    const widthHalf = 0.92;
    const posArr = (this.corridorGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const leftArr = (this.railLeftGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const rightArr = (this.railRightGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;

    for (let i = 0; i <= CORRIDOR_SEGMENTS; i += 1) {
      const t = i / CORRIDOR_SEGMENTS;
      const z = 2.3 + t * lengthZ;
      const cx = Math.sin(steerRad * 1.6) * (t * t) * 4.5;

      const vIdx = i * 6;
      posArr[vIdx] = cx - widthHalf;
      posArr[vIdx + 1] = 0.028;
      posArr[vIdx + 2] = z;
      posArr[vIdx + 3] = cx + widthHalf;
      posArr[vIdx + 4] = 0.028;
      posArr[vIdx + 5] = z;

      const rIdx = i * 3;
      leftArr[rIdx] = cx - widthHalf;
      leftArr[rIdx + 1] = 0.042;
      leftArr[rIdx + 2] = z;
      rightArr[rIdx] = cx + widthHalf;
      rightArr[rIdx + 1] = 0.042;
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
    const dashOff = state.posM % DASH_SPACING;
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const z = i * DASH_SPACING - dashOff - 8;
      this.dashesLeft[i].position.z = z;
      this.dashesRight[i].position.z = z;
    }

    const poleOff = state.posM % POLE_SPACING;
    for (let i = 0; i < POLE_COUNT; i += 1) {
      const z = i * POLE_SPACING - poleOff - 5;
      this.polesLeft[i].position.z = z;
      this.polesRight[i].position.z = z;
    }

    for (const ac of this.ambientCars) {
      const drift = (state.posM * ac.relSpeed) % 120;
      ac.mesh.position.z = ((ac.baseZ - drift + 120) % 110) - 10;
    }

    const egoPitch = state.brakePct > 10 ? 0.026 * (state.brakePct / 100) : 0;
    this.egoGroup.rotation.x = egoPitch;
    this.egoGroup.rotation.y = state.steerRad * 0.35;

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

    if (state.collided || !state.alive) {
      this.egoWireMat.color.setHex(0xf87171);
      this.egoBodyMat.color.setHex(0x3a181e);
    } else if (state.watchdogTripped) {
      this.egoWireMat.color.setHex(0xf59e0b);
      this.egoBodyMat.color.setHex(0x1e293b);
    } else {
      this.egoWireMat.color.setHex(this.isQnx ? 0x00e5c8 : 0x94a3b8);
      this.egoBodyMat.color.setHex(this.isQnx ? 0x162232 : 0x1c2b3d);
    }

    if (state.brakePct > 5) {
      this.brakeBarMat.color.setHex(0xff2e43);
      this.brakeGlowMat.opacity = 0.35 + (state.brakePct / 100) * 0.65;
    } else {
      this.brakeBarMat.color.setHex(0x7f1d1d);
      this.brakeGlowMat.opacity = 0;
    }

    const cutInProgress = Math.max(0, Math.min(1, (state.tick - 14) / 8));
    const smoothMerge = cutInProgress * cutInProgress * (3 - 2 * cutInProgress);
    const hazardX = -3.7 * (1.0 - smoothMerge);
    const hazardZ = 4.68 + state.obstacleDistM * 0.72;
    this.hazardGroup.position.set(hazardX, 0, hazardZ);

    // Cut-in trajectory prediction arc visible around lane-change phase (ticks 14..30)
    if (state.tick >= 14 && state.tick <= 30) {
      const arcPos = (this.cutInArcGeo.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
      for (let i = 0; i < 20; i += 1) {
        const u = i / 19;
        const mergeU = u * u * (3 - 2 * u);
        arcPos[i * 3] = -3.6 * (1 - mergeU);
        arcPos[i * 3 + 1] = 0.09;
        arcPos[i * 3 + 2] = hazardZ - 4.8 + u * 4.4;
      }
      this.cutInArcGeo.attributes.position.needsUpdate = true;
      this.cutInArcMat.opacity = state.tick <= 26 ? 0.84 : Math.max(0, 0.84 * (1 - (state.tick - 26) / 4));
    } else {
      this.cutInArcMat.opacity = 0;
    }

    if (this.isQnx) {
      this.lidarGroup.visible = state.lidarAlive;
      if (state.lidarAlive) {
        this.lidarAngle += dtSec * 4.4;
        this.lidarGroup.rotation.y = this.lidarAngle;
        if (this.respawnFlash > 0.05) {
          this.lidarSweepMat.color.setHex(0xf59e0b);
          this.lidarRingMat.color.setHex(0xf59e0b);
        } else {
          this.lidarSweepMat.color.setHex(0x38bdf8);
          this.lidarRingMat.color.setHex(0x38bdf8);
        }
      }
      this.updateLidarCloud(state.lidarAlive, hazardX, hazardZ, nowSec);
    }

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

    if (state.collided) {
      const pulse = 1.0 + Math.sin(nowSec * 6.0) * 0.16;
      this.crashRingMesh.scale.set(pulse * 1.4, pulse * 1.4, 1);
      this.crashRingMat.opacity = 0.68;
      this.safeArcMat.opacity = 0;
    } else {
      this.crashRingMat.opacity = 0;
      if (state.hazard && state.speedMps <= 0.25 && state.obstacleDistM > 1.0) {
        this.safeArcMesh.position.z = 2.42 + state.obstacleDistM * 0.36;
        this.safeArcMat.opacity = 0.74;
      } else {
        this.safeArcMat.opacity = 0;
      }
    }

    this.updateCorridor(
      state.steerRad,
      state.obstacleDistM,
      state.collided,
      state.alive,
      state.brakePct,
      state.watchdogTripped,
    );

    const sx = this.crashShake > 0 ? Math.sin(nowSec * 52) * 0.22 * this.crashShake : 0;
    const sy = this.crashShake > 0 ? Math.cos(nowSec * 44) * 0.14 * this.crashShake : 0;
    this.camera.position.set(sx, 4.45 + sy - egoPitch * 2.5, -7.4);
    this.camera.lookAt(0, 0.9, 14.0);
  }

  dispose(): void {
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
