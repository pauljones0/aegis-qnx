import * as THREE from 'three';
import type { AsphaltTexturePair } from './studioRenderer';
import { createAsphaltTextures } from './studioRenderer';

const DASH_COUNT = 26;
const DASH_SPACING = 6.5;
const ARCH_COUNT = 9;
const ARCH_SPACING = 20.0;

function createDistanceTickMesh(label: string): THREE.Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 48;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 160, 48);
    ctx.strokeStyle = 'rgba(100, 116, 139, 0.52)';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(4, 24);
    ctx.lineTo(42, 24);
    ctx.stroke();

    ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
    ctx.font = '600 22px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 50, 24);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;

  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(1.45, 0.42),
    new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    }),
  );
  // Camera at z < 0 looking toward +Z: +X is screen-left, +Z is screen-up
  mesh.rotation.set(-Math.PI / 2, 0, Math.PI);
  return mesh;
}

/**
 * Builds an atmospheric gradient sky dome so the highway recedes cleanly
 * into horizon mist rather than terminating in an abrupt void.
 */
function createAtmosphericSkyDome(isQnx: boolean): THREE.Mesh {
  const geo = new THREE.SphereGeometry(148, 32, 18);
  const horizonCol = isQnx ? new THREE.Color(0x162942) : new THREE.Color(0x142033);
  const midCol = new THREE.Color(0x0b1526);
  const zenithCol = new THREE.Color(0x050911);

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uHorizon: { value: horizonCol },
      uMid: { value: midCol },
      uZenith: { value: zenithCol },
    },
    vertexShader: `
      varying vec3 vWorldDir;
      void main() {
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec3 vWorldDir;
      uniform vec3 uHorizon;
      uniform vec3 uMid;
      uniform vec3 uZenith;
      void main() {
        float h = clamp(vWorldDir.y, 0.0, 1.0);
        float fwd = max(0.0, vWorldDir.z) * 0.5 + 0.5;
        vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.24, h));
        col = mix(col, uZenith, smoothstep(0.18, 0.72, h));
        // Subtle vanishing-point atmospheric glow near road horizon
        float horizonHalo = exp(-h * 14.0) * pow(fwd, 2.2) * 0.16;
        col += vec3(0.16, 0.34, 0.52) * horizonHalo;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
  });

  return new THREE.Mesh(geo, mat);
}

/**
 * Builds sculpted Jersey barrier geometry with chamfered base & cap along X=±6.65.
 */
function createJerseyBarrierGeometry(length: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-0.24, 0.0);
  shape.lineTo(0.24, 0.0);
  shape.lineTo(0.16, 0.22);
  shape.lineTo(0.09, 0.62);
  shape.lineTo(-0.09, 0.62);
  shape.lineTo(-0.16, 0.22);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: length,
    bevelEnabled: false,
    steps: 1,
  });
  geo.translate(0, 0, -length * 0.5);
  return geo;
}

export class HighwayWorld {
  private readonly asphalt: AsphaltTexturePair;
  private readonly dashesLeft: THREE.Mesh[] = [];
  private readonly dashesRight: THREE.Mesh[] = [];
  private readonly barrierMarkers: THREE.Mesh[] = [];
  private readonly lightArches: THREE.Group[] = [];

  constructor(scene: THREE.Scene, isQnx: boolean, maxAnisotropy = 4) {
    scene.background = new THREE.Color(isQnx ? 0x09111c : 0x080e18);
    scene.fog = new THREE.FogExp2(isQnx ? 0x0b1523 : 0x0a111d, 0.0092);

    // Atmospheric gradient sky dome
    scene.add(createAtmosphericSkyDome(isQnx));

    // Three-lane micro-grain textured asphalt highway (13.2m wide x 195m long)
    this.asphalt = createAsphaltTextures(maxAnisotropy);
    const roadMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: this.asphalt.map,
      roughnessMap: this.asphalt.roughnessMap,
      roughness: 0.90,
      metalness: 0.06,
      envMapIntensity: 0.85,
    });
    const road = new THREE.Mesh(new THREE.PlaneGeometry(13.2, 195), roadMat);
    road.rotation.x = -Math.PI / 2;
    road.position.set(0, 0, 72);
    scene.add(road);

    // Subtle dark outer apron ground
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(120, 210),
      new THREE.MeshStandardMaterial({
        color: 0x060a10,
        roughness: 0.96,
        metalness: 0.02,
      }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, -0.025, 72);
    scene.add(ground);

    // Crisp outer highway fog lines
    const edgeLineColor = isQnx ? 0x264b6e : 0x2b3b50;
    const edgeLineMat = new THREE.MeshBasicMaterial({ color: edgeLineColor });
    for (const lx of [-5.88, 5.88]) {
      const line = new THREE.Mesh(new THREE.PlaneGeometry(0.11, 185), edgeLineMat);
      line.rotation.x = -Math.PI / 2;
      line.position.set(lx, 0.008, 70);
      scene.add(line);
    }

    // Center lane dashes
    const dashGeo = new THREE.PlaneGeometry(0.11, 2.55);
    const dashMat = new THREE.MeshBasicMaterial({
      color: 0x566980,
      transparent: true,
      opacity: 0.78,
    });
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const dl = new THREE.Mesh(dashGeo, dashMat);
      dl.rotation.x = -Math.PI / 2;
      dl.position.set(-1.98, 0.01, i * DASH_SPACING - 10);
      scene.add(dl);
      this.dashesLeft.push(dl);

      const dr = new THREE.Mesh(dashGeo, dashMat);
      dr.rotation.x = -Math.PI / 2;
      dr.position.set(1.98, 0.01, i * DASH_SPACING - 10);
      scene.add(dr);
      this.dashesRight.push(dr);
    }

    // Subtle shoulder distance ticks (10m, 20m, 30m)
    for (const d of [10, 20, 30]) {
      const tickMesh = createDistanceTickMesh(`${d}m`);
      tickMesh.position.set(-2.35, 0.012, 2.48 + d * 0.72);
      scene.add(tickMesh);
    }

    // Sculpted chamfered Jersey barriers along road edges
    const barrierGeo = createJerseyBarrierGeometry(190);
    const barrierMat = new THREE.MeshStandardMaterial({
      color: 0x16202e,
      roughness: 0.78,
      metalness: 0.14,
      envMapIntensity: 0.7,
    });
    for (const bx of [-6.68, 6.68]) {
      const barrier = new THREE.Mesh(barrierGeo, barrierMat);
      barrier.position.set(bx, 0, 70);
      scene.add(barrier);
    }

    // Subtle Jersey barrier reflector delineators
    const markerGeo = new THREE.BoxGeometry(0.06, 0.12, 0.05);
    const markerMat = new THREE.MeshBasicMaterial({
      color: isQnx ? 0x38bdf8 : 0x64748b,
      transparent: true,
      opacity: 0.65,
    });
    for (let i = 0; i < ARCH_COUNT; i += 1) {
      const ml = new THREE.Mesh(markerGeo, markerMat);
      ml.position.set(-6.50, 0.52, i * ARCH_SPACING - 4);
      const mr = new THREE.Mesh(markerGeo, markerMat);
      mr.position.set(6.50, 0.52, i * ARCH_SPACING - 4);
      scene.add(ml, mr);
      this.barrierMarkers.push(ml, mr);
    }

    // Minimalist modern highway cantilever light stanchions for parallax & roof reflections
    const poleMat = new THREE.MeshStandardMaterial({
      color: 0x1b2636,
      roughness: 0.45,
      metalness: 0.72,
    });
    const lampMat = new THREE.MeshStandardMaterial({
      color: 0xe2e8f0,
      emissive: 0xbae6fd,
      emissiveIntensity: 0.9,
      roughness: 0.2,
    });

    const mastGeo = new THREE.CylinderGeometry(0.055, 0.085, 5.1, 8);
    const armGeo = new THREE.BoxGeometry(1.75, 0.07, 0.09);
    const headGeo = new THREE.BoxGeometry(0.45, 0.04, 0.16);

    for (let i = 0; i < ARCH_COUNT; i += 1) {
      const pair = new THREE.Group();
      for (const side of [-1, 1]) {
        const mast = new THREE.Mesh(mastGeo, poleMat);
        mast.position.set(side * 7.25, 2.55, 0);
        const arm = new THREE.Mesh(armGeo, poleMat);
        arm.position.set(side * 6.38, 5.05, 0);
        arm.rotation.z = side * -0.06;
        const head = new THREE.Mesh(headGeo, lampMat);
        head.position.set(side * 5.65, 4.97, 0);
        pair.add(mast, arm, head);
      }
      pair.position.set(0, 0, i * ARCH_SPACING - 4);
      scene.add(pair);
      this.lightArches.push(pair);
    }
  }

  update(posM: number): void {
    // Scroll asphalt micro-grain UVs continuously (5.0m per tile repeat along Z)
    this.asphalt.map.offset.y = -posM / 5.0;
    this.asphalt.roughnessMap.offset.y = -posM / 5.0;

    const dashOff = posM % DASH_SPACING;
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const z = i * DASH_SPACING - dashOff - 10;
      this.dashesLeft[i].position.z = z;
      this.dashesRight[i].position.z = z;
    }

    const archOff = posM % ARCH_SPACING;
    for (let i = 0; i < ARCH_COUNT; i += 1) {
      const z = i * ARCH_SPACING - archOff - 4;
      this.lightArches[i].position.z = z;
      this.barrierMarkers[i * 2].position.z = z;
      this.barrierMarkers[i * 2 + 1].position.z = z;
    }
  }

  dispose(): void {
    this.asphalt.dispose();
  }
}
