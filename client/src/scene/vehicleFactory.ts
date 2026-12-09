import * as THREE from 'three';
import { createSoftGlowTexture } from './studioRenderer';
import { instantiateCeramicTrafficMesh, instantiateHeroVehicleMesh } from './modelLoader';

export interface EgoVehicleRig {
  group: THREE.Group;
  modelRoot: THREE.Group;
  modelMaterials: THREE.MeshPhysicalMaterial[];
  taillightMat: THREE.MeshStandardMaterial;
  chmslMat: THREE.MeshStandardMaterial;
  caliperMat: THREE.MeshStandardMaterial;
  caliperGlowMat: THREE.MeshBasicMaterial;
  brakePoolMat: THREE.MeshBasicMaterial;
  motorGlowMat: THREE.MeshBasicMaterial;
  headlightBeamMat: THREE.ShaderMaterial | null;
  sensorBeaconMat: THREE.MeshStandardMaterial | null;
  shadowMesh: THREE.Mesh;
  /** Spinning rim + tread assemblies (rotation.x driven by v / r each frame) */
  wheelSpinners: THREE.Object3D[];
  wheelRadiusM: number;
  /** Emissive AEB flare sprites (taillights + CHMSL) */
  brakeFlares: THREE.Sprite[];
  brakeFlareMat: THREE.SpriteMaterial;
  headlightGlowMat: THREE.SpriteMaterial;
}

const EGO_WHEEL_RADIUS_M = 0.34;
const EGO_WHEEL_CENTERS: Array<[number, number]> = [
  [-1, -1.42],
  [1, -1.42],
  [-1, 1.49],
  [1, 1.49],
];

function makeCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null } {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return { canvas, ctx: canvas.getContext('2d') };
}

/** Tread band texture wrapped around the tyre (visible from the chase camera). */
function createTreadTexture(): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(64, 256);
  if (ctx) {
    ctx.fillStyle = '#16181d';
    ctx.fillRect(0, 0, 64, 256);
    ctx.fillStyle = '#2a2e36';
    for (let y = 0; y < 256; y += 16) {
      ctx.fillRect(6, y, 22, 7);
      ctx.fillRect(36, y + 8, 22, 7);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 3);
  tex.needsUpdate = true;
  return tex;
}

/** Radial glow sprite texture for emissive lamp flares. */
function createFlareTexture(r: number, g: number, b: number): THREE.CanvasTexture {
  const { canvas, ctx } = makeCanvas(128, 128);
  if (ctx) {
    const grad = ctx.createRadialGradient(64, 64, 2, 64, 64, 63);
    grad.addColorStop(0, `rgba(255, 255, 255, 1)`);
    grad.addColorStop(0.12, `rgba(${r}, ${g}, ${b}, 0.95)`);
    grad.addColorStop(0.4, `rgba(${r}, ${g}, ${b}, 0.32)`);
    grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
    // Horizontal anamorphic streak
    const streak = ctx.createLinearGradient(0, 64, 128, 64);
    streak.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0)`);
    streak.addColorStop(0.5, `rgba(${r}, ${g}, ${b}, 0.55)`);
    streak.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
    ctx.fillStyle = streak;
    ctx.fillRect(0, 61, 128, 6);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function wheelRing(outer: number, inner: number): THREE.Shape {
  const ring = new THREE.Shape();
  ring.absarc(0, 0, outer, 0, Math.PI * 2);
  const bore = new THREE.Path();
  bore.absarc(0, 0, inner, 0, Math.PI * 2, true);
  ring.holes.push(bore);
  return ring;
}

function buildAlloyFace(): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.absarc(0, 0, 0.281, 0, Math.PI * 2);
  for (let i = 0; i < 10; i += 1) {
    const angle = i * Math.PI / 5;
    const width = i % 2 === 0 ? 0.52 : 0.45;
    const opening = new THREE.Path();
    opening.moveTo(0.073 * Math.cos(angle), 0.073 * Math.sin(angle));
    opening.absarc(0, 0, 0.259, angle + 0.09, angle + width);
    opening.absarc(0, 0, 0.073, angle + width - 0.08, angle, true);
    opening.closePath();
    shape.holes.push(opening);
  }
  return new THREE.ExtrudeGeometry(shape, {
    depth: 0.018, bevelSize: 0.003, bevelThickness: 0.004, bevelSegments: 2, curveSegments: 40,
  });
}

function buildDrilledRotor(): THREE.ExtrudeGeometry {
  const rotor = wheelRing(0.234, 0.062);
  for (let i = 0; i < 16; i += 1) {
    for (let row = 0; row < 3; row += 1) {
      const radius = 0.152 + row * 0.029;
      const angle = i * Math.PI / 8 + row * 0.085;
      const hole = new THREE.Path();
      hole.absarc(radius * Math.cos(angle), radius * Math.sin(angle), 0.008, 0, Math.PI * 2, true);
      rotor.holes.push(hole);
    }
  }
  return new THREE.ExtrudeGeometry(rotor, { depth: 0.012, bevelEnabled: false, curveSegments: 10 });
}

function buildFender(profile: Array<[radius: number, axle: number]>): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  const segments = 36;
  const stride = profile.length;
  for (let i = 0; i <= segments; i += 1) {
    const angle = -0.14 + (Math.PI + 0.28) * i / segments;
    const tuck = 0.053 * Math.abs(Math.cos(angle)) ** 2;
    for (const [radius, axle] of profile) {
      positions.push(axle - tuck, radius * Math.sin(angle), radius * Math.cos(angle));
    }
    if (i === segments) continue;
    for (let j = 0; j < stride - 1; j += 1) {
      const a = i * stride + j;
      const b = a + stride;
      indices.push(a, a + 1, b, b, a + 1, b + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function buildWheelSpinners(group: THREE.Group, isQnx: boolean, caliperMat: THREE.MeshStandardMaterial): THREE.Object3D[] {
  const alloyMat = new THREE.MeshStandardMaterial({ color: 0xcdd8e3, metalness: 0.72, roughness: 0.28 });
  const rubberMat = new THREE.MeshStandardMaterial({ color: 0x181d24, roughness: 0.92 });
  const treadMat = new THREE.MeshStandardMaterial({ map: createTreadTexture(), roughness: 0.92 });
  const rotorMat = new THREE.MeshStandardMaterial({ color: 0x929ca7, metalness: 0.65, roughness: 0.39 });
  const hubMat = new THREE.MeshStandardMaterial({ color: isQnx ? 0x176d71 : 0x334c69, metalness: 0.45, roughness: 0.38 });
  const fenderMat = new THREE.MeshPhysicalMaterial({
    color: 0x0d1422, metalness: 0.38, roughness: 0.21,
    clearcoat: 0.95, clearcoatRoughness: 0.12, side: THREE.DoubleSide,
  });
  const lipMat = new THREE.MeshPhysicalMaterial({
    color: 0x0b1018, metalness: 0.26, roughness: 0.25,
    clearcoat: 0.9, clearcoatRoughness: 0.18, side: THREE.DoubleSide,
  });

  const rimGeo = buildAlloyFace();
  const rotorGeo = buildDrilledRotor();
  const hubGeo = new THREE.CircleGeometry(0.033, 32);
  const lugGeo = new THREE.ShapeGeometry(Array.from({ length: 5 }, (_, i) => {
    const angle = i * Math.PI * 2 / 5;
    const lug = new THREE.Shape();
    lug.absarc(0.052 * Math.cos(angle), 0.052 * Math.sin(angle), 0.009, 0, Math.PI * 2);
    return lug;
  }), 5);
  const lugMat = new THREE.MeshStandardMaterial({ color: 0x495663, metalness: 0.68, roughness: 0.32 });
  const sidewallGeo = new THREE.ShapeGeometry(wheelRing(EGO_WHEEL_RADIUS_M, 0.280), 48);
  const treadGeo = new THREE.CylinderGeometry(EGO_WHEEL_RADIUS_M, EGO_WHEEL_RADIUS_M, 0.27, 48, 1, true);
  treadGeo.rotateZ(Math.PI / 2);
  const caliperShape = new THREE.Shape();
  caliperShape.moveTo(-0.047, -0.056);
  caliperShape.lineTo(0.029, -0.056);
  caliperShape.lineTo(0.048, -0.035);
  caliperShape.lineTo(0.048, 0.038);
  caliperShape.lineTo(0.024, 0.063);
  caliperShape.lineTo(-0.043, 0.051);
  caliperShape.closePath();
  const caliperGeo = new THREE.ExtrudeGeometry(caliperShape, {
    depth: 0.032, bevelSize: 0.008, bevelThickness: 0.007, bevelSegments: 2,
  });
  const archGeo = buildFender([[0.406, 1.107], [0.436, 1.073], [0.477, 0.984]]);
  const lipGeo = buildFender([[0.354, 1.065], [0.367, 1.096], [0.386, 1.115], [0.406, 1.107]]);
  const spinners: THREE.Object3D[] = [];

  for (const [side, z] of EGO_WHEEL_CENTERS) {
    const pivot = new THREE.Group();
    pivot.position.set(0, EGO_WHEEL_RADIUS_M, z);

    const face = (geometry: THREE.BufferGeometry, material: THREE.Material, x: number) => {
      const mesh = new THREE.Mesh(geometry, material);
      mesh.rotation.y = side * Math.PI / 2;
      mesh.position.x = side * x;
      mesh.userData.ignorePick = true;
      return mesh;
    };
    const tread = new THREE.Mesh(treadGeo, treadMat);
    tread.position.x = side * 0.976;
    tread.userData.ignorePick = true;
    pivot.add(tread, face(sidewallGeo, rubberMat, 1.111), face(rotorGeo, rotorMat, 1.032),
      face(rimGeo, alloyMat, 1.093), face(hubGeo, hubMat, 1.117), face(lugGeo, lugMat, 1.117));

    // The rotor and alloy spin together on the axle. The caliper and flared arch stay on the chassis.
    const caliper = face(caliperGeo, caliperMat, 1.049);
    caliper.position.y = EGO_WHEEL_RADIUS_M + 0.092;
    caliper.position.z = z - 0.173;
    caliper.rotateZ(side * 0.44);
    caliper.userData.ignorePick = false;
    caliper.userData.pickEcu = 'brake';
    for (const [geometry, material] of [[archGeo, fenderMat], [lipGeo, lipMat]] as const) {
      const fender = new THREE.Mesh(geometry, material);
      fender.position.set(0, EGO_WHEEL_RADIUS_M, z);
      fender.scale.x = side;
      fender.userData.ignorePick = true;
      group.add(fender);
    }
    group.add(pivot, caliper);
    spinners.push(pivot);
  }
  return spinners;
}

function addRockerTrim(group: THREE.Group, isQnx: boolean): void {
  const profile = new THREE.Shape();
  profile.moveTo(-1.02, 0.245);
  profile.lineTo(1.06, 0.245);
  profile.lineTo(1.01, 0.272);
  profile.lineTo(-0.94, 0.269);
  profile.closePath();
  const geometry = new THREE.ExtrudeGeometry(profile, {
    depth: 0.009, bevelSize: 0.003, bevelThickness: 0.003, bevelSegments: 2,
  });
  const material = new THREE.MeshStandardMaterial({
    color: isQnx ? 0x2dd4bf : 0x3b82f6, metalness: 0.72, roughness: 0.24,
  });
  for (const side of [-1, 1]) {
    const strip = new THREE.Mesh(geometry, material);
    strip.rotation.y = side * Math.PI / 2;
    strip.scale.x = -side;
    strip.position.x = side * 1.03;
    strip.userData.ignorePick = true;
    group.add(strip);
  }
}

export interface HazardVehicleRig {
  group: THREE.Group;
  modelRoot: THREE.Group;
  modelMaterials: THREE.MeshPhysicalMaterial[];
  taillightMat: THREE.MeshStandardMaterial;
  blinkLeftMat: THREE.MeshStandardMaterial;
  blinkRightMat: THREE.MeshStandardMaterial;
  perceptionReticleMat: THREE.ShaderMaterial;
  perceptionSkirtMat: THREE.ShaderMaterial;
  shadowMesh: THREE.Mesh;
}

export interface AmbientVehicleRig {
  group: THREE.Group;
  ceramicMat: THREE.MeshPhysicalMaterial;
  shadowMesh: THREE.Mesh;
}

function createContouredLightBar(
  pts: Array<[number, number, number]>,
  radius: number,
  mat: THREE.Material,
  scaleY = 0.65,
): THREE.Mesh {
  const avgY = pts.reduce((acc, p) => acc + p[1], 0) / Math.max(1, pts.length);
  const curve = new THREE.CatmullRomCurve3(pts.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  const geo = new THREE.TubeGeometry(curve, 22, radius, 8, false);
  geo.translate(0, -avgY, 0);
  geo.scale(1.0, scaleY, 1.0);
  geo.translate(0, avgY, 0);
  return new THREE.Mesh(geo, mat);
}

function createHeadlightBeamMesh(): { mesh: THREE.Mesh; mat: THREE.ShaderMaterial } {
  const geo = new THREE.PlaneGeometry(5.6, 15.5, 1, 16);
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, 0.015, 2.36 + 7.75);

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uIntensity: { value: 1.0 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec2 vUv;
      uniform float uIntensity;
      void main() {
        float longFade = smoothstep(0.0, 0.06, vUv.y) * pow(1.0 - smoothstep(0.06, 1.0, vUv.y), 1.45);
        float spread = mix(0.14, 0.36, vUv.y);
        float leftBeam = exp(-pow((vUv.x - (0.5 - mix(0.12, 0.17, vUv.y))) / spread, 2.0) * 4.6);
        float rightBeam = exp(-pow((vUv.x - (0.5 + mix(0.12, 0.17, vUv.y))) / spread, 2.0) * 4.6);
        // Crisp low-beam cut-off edge + hot spot near the bumper
        float cutoff = smoothstep(0.86, 0.80, vUv.y);
        float hot = exp(-pow((vUv.y - 0.18) / 0.12, 2.0)) * 0.35;
        float beam = clamp(leftBeam + rightBeam, 0.0, 1.0) * longFade * cutoff;
        vec3 col = mix(vec3(0.74, 0.88, 1.0), vec3(0.98, 0.99, 1.0), beam);
        gl_FragColor = vec4(col, (beam * 0.24 + beam * hot) * uIntensity);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  return { mesh: new THREE.Mesh(geo, mat), mat };
}

/**
 * Builds the GLB-backed Ego Electric Fastback rig (4.72m L x 2.02m W x 1.43m H)
 * pairing studio clearcoat PBR with calibrated emissive brake lightbar & asphalt bounce.
 */
export async function buildEgoGlbRig(
  isQnx: boolean,
  shadowTex: THREE.Texture,
): Promise<EgoVehicleRig> {
  const group = new THREE.Group();

  const { root: modelRoot, materials: modelMaterials } = await instantiateHeroVehicleMesh('ego', {
    tintHex: isQnx ? 0xd6dde6 : 0xc4ccd8,
    clearcoat: isQnx ? 0.76 : 0.68,
    clearcoatRoughness: 0.21,
    envMapIntensity: isQnx ? 0.92 : 0.88,
  });
  for (const paint of modelMaterials) {
    paint.roughness = 0.49;
    paint.normalScale.setScalar(0.028);
  }
  group.add(modelRoot);
  addRockerTrim(group, isQnx);

  // Subtle crimson LED brake lightbar + CHMSL flush with rear beltline & top rear glass
  const taillightMat = new THREE.MeshStandardMaterial({
    color: 0xff2840,
    emissive: 0xff1a34,
    emissiveIntensity: 0.65,
    roughness: 0.15,
  });
  const chmslMat = new THREE.MeshStandardMaterial({
    color: 0xff2840,
    emissive: 0xff1a34,
    emissiveIntensity: 0.25,
    roughness: 0.18,
  });

  const rearLedBar = createContouredLightBar(
    [
      [-0.86, 0.905, -2.01],
      [-0.72, 0.916, -2.18],
      [-0.44, 0.926, -2.28],
      [0.0, 0.93, -2.315],
      [0.44, 0.926, -2.28],
      [0.72, 0.916, -2.18],
      [0.86, 0.905, -2.01],
    ],
    0.015,
    taillightMat,
    0.56,
  );
  group.add(rearLedBar);

  const chmslStrip = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.011, 0.022), chmslMat);
  chmslStrip.position.set(0, 1.225, -1.66);
  group.add(chmslStrip);

  const brakePoolMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    map: createSoftGlowTexture(255, 45, 70),
    transparent: true,
    opacity: 0.12,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const brakePool = new THREE.Mesh(new THREE.PlaneGeometry(1.40, 0.44), brakePoolMat);
  brakePool.rotation.x = -Math.PI / 2;
  brakePool.position.set(0, 0.014, -2.10);
  brakePool.userData.ignorePick = true;
  group.add(brakePool);

  // Visible EV Electric Motor drivetrain perimeter glow (traction/regen/surge)
  const motorGlowMat = new THREE.MeshBasicMaterial({
    color: 0x14b8a6,
    map: createSoftGlowTexture(255, 255, 255),
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const motorGlow = new THREE.Mesh(new THREE.PlaneGeometry(2.48, 3.05), motorGlowMat);
  motorGlow.rotation.x = -Math.PI / 2;
  motorGlow.position.set(0, 0.036, -0.35);
  motorGlow.userData.ignorePick = true;
  group.add(motorGlow);

  const { mesh: beamMesh, mat: headlightBeamMat } = createHeadlightBeamMesh();
  beamMesh.userData.ignorePick = true;
  group.add(beamMesh);

  const caliperMat = new THREE.MeshStandardMaterial({
    color: 0x9a4731, emissive: 0xff6b20, emissiveIntensity: 0.06, metalness: 0.31, roughness: 0.32,
  });
  const wheelSpinners = buildWheelSpinners(group, isQnx, caliperMat);
  const caliperGlowMat = new THREE.MeshBasicMaterial({
    map: createSoftGlowTexture(255, 131, 44),
    transparent: true,
    opacity: 0,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const caliperGlowGeo = new THREE.PlaneGeometry(0.76, 0.58);
  for (const [side, z] of EGO_WHEEL_CENTERS) {
    const reflection = new THREE.Mesh(caliperGlowGeo, caliperGlowMat);
    reflection.rotation.x = -Math.PI / 2;
    reflection.position.set(side * 1.19, 0.045, z - 0.17);
    reflection.userData.ignorePick = true;
    group.add(reflection);
  }

  // Emissive AEB flare sprites: two corner lamps + CHMSL (scaled & strobed at 100% AEB)
  const brakeFlareMat = new THREE.SpriteMaterial({
    map: createFlareTexture(255, 40, 60),
    color: 0xffffff,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const brakeFlares: THREE.Sprite[] = [];
  for (const [x, y, z, base] of [
    [-0.8, 0.915, -2.14, 0.62],
    [0.8, 0.915, -2.14, 0.62],
    [0, 1.228, -1.7, 0.42],
  ] as Array<[number, number, number, number]>) {
    const sp = new THREE.Sprite(brakeFlareMat);
    sp.position.set(x, y, z);
    sp.scale.set(base, base * 0.55, 1);
    sp.userData.baseScale = base;
    sp.userData.ignorePick = true;
    sp.renderOrder = 4;
    group.add(sp);
    brakeFlares.push(sp);
  }

  const headlightGlowMat = new THREE.SpriteMaterial({
    map: createFlareTexture(196, 228, 255),
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  for (const x of [-0.74, 0.74]) {
    const hg = new THREE.Sprite(headlightGlowMat);
    hg.position.set(x, 0.74, 2.3);
    hg.scale.set(0.5, 0.26, 1);
    hg.userData.ignorePick = true;
    group.add(hg);
  }

  let sensorBeaconMat: THREE.MeshStandardMaterial | null = null;
  if (isQnx) {
    // Minimal low-profile windshield-header optical slit highlight (zero bulky cylinder puck)
    sensorBeaconMat = new THREE.MeshStandardMaterial({
      color: 0x14b8a6,
      emissive: 0x14b8a6,
      emissiveIntensity: 2.2,
      roughness: 0.15,
    });
    const headerSlit = createContouredLightBar(
      [
        [-0.22, 1.385, 0.34],
        [0.0, 1.392, 0.37],
        [0.22, 1.385, 0.34],
      ],
      0.008,
      sensorBeaconMat,
      0.55,
    );
    group.add(headerSlit);
  }

  const shadowMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(2.62, 5.28),
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.94,
    }),
  );
  shadowMesh.rotation.x = -Math.PI / 2;
  shadowMesh.position.set(0, 0.006, 0.02);
  shadowMesh.userData.ignorePick = true;
  group.add(shadowMesh);

  return {
    group,
    modelRoot,
    modelMaterials,
    taillightMat,
    chmslMat,
    caliperMat,
    caliperGlowMat,
    brakePoolMat,
    motorGlowMat,
    headlightBeamMat,
    sensorBeaconMat,
    shadowMesh,
    wheelSpinners,
    wheelRadiusM: EGO_WHEEL_RADIUS_M,
    brakeFlares,
    brakeFlareMat,
    headlightGlowMat,
  };
}

/**
 * Builds the GLB-backed Cut-In Crossover SUV rig (4.78m L x 1.98m W x 1.72m H)
 * with calibrated amber/crimson LED overlays and a clean FSD floor perception reticle.
 */
export async function buildHazardSuvGlbRig(shadowTex: THREE.Texture): Promise<HazardVehicleRig> {
  const group = new THREE.Group();

  const { root: modelRoot, materials: modelMaterials } = await instantiateHeroVehicleMesh('suv', {
    tintHex: 0xbec6d2,
    clearcoat: 0.46,
    clearcoatRoughness: 0.24,
    envMapIntensity: 0.88,
  });
  group.add(modelRoot);

  const taillightMat = new THREE.MeshStandardMaterial({
    color: 0xff2b45,
    emissive: 0xe11d48,
    emissiveIntensity: 1.4,
    roughness: 0.15,
  });
  const suvRearBar = createContouredLightBar(
    [
      [-0.76, 1.11, -2.18],
      [-0.58, 1.12, -2.27],
      [0.0, 1.13, -2.328],
      [0.58, 1.12, -2.27],
      [0.76, 1.11, -2.18],
    ],
    0.015,
    taillightMat,
    0.58,
  );
  group.add(suvRearBar);

  const blinkLeftMat = new THREE.MeshStandardMaterial({
    color: 0xfbbf24,
    emissive: 0xf59e0b,
    emissiveIntensity: 1.8,
    roughness: 0.15,
  });
  const blinkRightMat = new THREE.MeshStandardMaterial({
    color: 0xfbbf24,
    emissive: 0xf59e0b,
    emissiveIntensity: 1.8,
    roughness: 0.15,
  });
  const bLeft = createContouredLightBar(
    [
      [-0.75, 1.055, -2.20],
      [-0.58, 1.06, -2.275],
      [-0.46, 1.06, -2.30],
    ],
    0.012,
    blinkLeftMat,
    0.58,
  );
  const bRight = createContouredLightBar(
    [
      [0.46, 1.06, -2.30],
      [0.58, 1.06, -2.275],
      [0.75, 1.055, -2.20],
    ],
    0.012,
    blinkRightMat,
    0.58,
  );
  group.add(bLeft, bRight);

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.68, 5.36),
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.94,
    }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0, 0.006, 0.0);
  group.add(shadow);

  // Sleek FSD ground perception footprint bracket (zero 3D wireframe box!)
  const reticleMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0xf59e0b) },
      uOpacity: { value: 0.85 },
      uPulse: { value: 0.0 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec2 vUv;
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uPulse;
      void main() {
        vec2 p = abs(vUv - 0.5) * 2.0;
        vec2 d = p - vec2(0.84, 0.88);
        float boxDist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
        float ring = smoothstep(0.042, 0.014, abs(boxDist)) * (1.0 - smoothstep(0.046, 0.11, abs(boxDist)));
        float cornerMask = step(0.45, p.x) + step(0.60, p.y);
        float edge = clamp(ring * mix(0.40, 1.0, clamp(cornerMask, 0.0, 1.0)), 0.0, 1.0);
        float fill = (1.0 - smoothstep(0.0, 0.14, max(boxDist, 0.0))) * 0.06;
        float glow = edge * (0.85 + 0.15 * sin(uPulse * 4.0)) + fill;
        gl_FragColor = vec4(uColor, glow * uOpacity);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const reticleMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.68, 5.44), reticleMat);
  reticleMesh.rotation.x = -Math.PI / 2;
  reticleMesh.position.set(0, 0.02, 0);
  group.add(reticleMesh);

  const skirtGeo = new THREE.CylinderGeometry(1.38, 1.44, 0.22, 36, 1, true);
  skirtGeo.scale(0.95, 1.0, 1.94);
  const skirtMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0xf59e0b) },
      uOpacity: { value: 0.34 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec2 vUv;
      uniform vec3 uColor;
      uniform float uOpacity;
      void main() {
        float fade = pow(1.0 - vUv.y, 2.3) * smoothstep(0.0, 0.08, vUv.y);
        gl_FragColor = vec4(uColor, fade * uOpacity);
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const skirtMesh = new THREE.Mesh(skirtGeo, skirtMat);
  skirtMesh.position.set(0, 0.11, 0);
  group.add(skirtMesh);

  return {
    group,
    modelRoot,
    modelMaterials,
    taillightMat,
    blinkLeftMat,
    blinkRightMat,
    perceptionReticleMat: reticleMat,
    perceptionSkirtMat: skirtMat,
    shadowMesh: shadow,
  };
}

/**
 * Builds minimalist frosted-ceramic FSD neighboring vehicles from bundled CC0 GLBs.
 */
export async function buildAmbientTrafficGlbRig(
  kind: 'traffic' | 'suv',
  shadowTex: THREE.Texture,
): Promise<AmbientVehicleRig> {
  const group = new THREE.Group();

  const { root, material: ceramicMat } = await instantiateCeramicTrafficMesh(kind, 0x6f7887);
  group.add(root);

  const tailMat = new THREE.MeshBasicMaterial({ color: 0x9f1239 });
  const ty = kind === 'suv' ? 1.11 : 0.89;
  const tz = kind === 'suv' ? -2.315 : -2.255;
  for (const side of [-1, 1]) {
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.032, 0.03), tailMat);
    tl.position.set(side * 0.56, ty, tz);
    group.add(tl);
  }

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.48, 5.10),
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.78,
    }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0, 0.006, 0);
  group.add(shadow);

  return { group, ceramicMat, shadowMesh: shadow };
}
