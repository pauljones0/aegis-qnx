import * as THREE from 'three';
import { createSoftGlowTexture } from './studioRenderer';
import { instantiateCeramicTrafficMesh, instantiateHeroVehicleMesh } from './modelLoader';

export interface EgoVehicleRig {
  group: THREE.Group;
  modelRoot: THREE.Group;
  modelMaterials: THREE.MeshPhysicalMaterial[];
  taillightMat: THREE.MeshStandardMaterial;
  chmslMat: THREE.MeshStandardMaterial;
  brakePoolMat: THREE.MeshBasicMaterial;
  motorGlowMat: THREE.MeshBasicMaterial;
  headlightBeamMat: THREE.ShaderMaterial | null;
  sensorBeaconMat: THREE.MeshStandardMaterial | null;
  shadowMesh: THREE.Mesh;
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
}

export interface AmbientVehicleRig {
  group: THREE.Group;
  ceramicMat: THREE.MeshPhysicalMaterial;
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
        float longFade = smoothstep(0.0, 0.08, vUv.y) * pow(1.0 - smoothstep(0.08, 1.0, vUv.y), 1.65);
        float spread = mix(0.18, 0.42, vUv.y);
        float leftBeam = exp(-pow((vUv.x - (0.5 - mix(0.12, 0.16, vUv.y))) / spread, 2.0) * 3.8);
        float rightBeam = exp(-pow((vUv.x - (0.5 + mix(0.12, 0.16, vUv.y))) / spread, 2.0) * 3.8);
        float beam = clamp(leftBeam + rightBeam, 0.0, 1.0) * longFade;
        vec3 col = mix(vec3(0.78, 0.90, 1.0), vec3(0.97, 0.98, 1.0), beam);
        gl_FragColor = vec4(col, beam * 0.18 * uIntensity);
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
    clearcoat: isQnx ? 0.55 : 0.50,
    clearcoatRoughness: 0.24,
    envMapIntensity: isQnx ? 0.92 : 0.88,
  });
  group.add(modelRoot);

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
    brakePoolMat,
    motorGlowMat,
    headlightBeamMat,
    sensorBeaconMat,
    shadowMesh,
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

  return { group, ceramicMat };
}
