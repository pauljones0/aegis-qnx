import * as THREE from 'three';
import type { AsphaltTexturePair, StudioTheme } from './studioRenderer';
import { createAsphaltTextures } from './studioRenderer';

const DASH_COUNT = 26;
const DASH_SPACING = 6.5;
const REFLECTOR_COUNT = 18;
const REFLECTOR_PITCH = 9;
const GANTRY_COUNT = 4;
const GANTRY_PITCH = 58;
const ROAD_LENGTH = 380;
const ROAD_CENTER_Z = 150;

function createDistanceTickMesh(label: string): { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial } {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 48;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 160, 48);
    ctx.strokeStyle = 'rgba(156, 163, 175, 0.52)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(4, 24);
    ctx.lineTo(38, 24);
    ctx.stroke();

    ctx.fillStyle = 'rgba(156, 163, 175, 0.78)';
    ctx.font = '600 22px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 48, 24);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;

  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    opacity: 0.58,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 0.4), mat);
  mesh.rotation.set(-Math.PI / 2, 0, Math.PI);
  return { mesh, mat };
}

/** Highway studio with distance cues that scroll with each lane’s travelled distance. */
export class HighwayWorld {
  private readonly scene: THREE.Scene;
  private readonly asphalt: AsphaltTexturePair;
  private readonly roadMat: THREE.MeshStandardMaterial;
  private readonly apronMat: THREE.MeshStandardMaterial;
  private readonly shoulderMat: THREE.MeshStandardMaterial;
  private readonly edgeLineMat: THREE.MeshBasicMaterial;
  private readonly dashMat: THREE.MeshBasicMaterial;
  private readonly skyMat: THREE.ShaderMaterial;
  private readonly skyMesh: THREE.Mesh;
  private readonly roadMesh: THREE.Mesh;
  private readonly groundMesh: THREE.Mesh;
  private readonly shoulders: THREE.Mesh[] = [];
  private readonly edgeLines: THREE.Mesh[] = [];
  private readonly tickMeshes: THREE.Mesh[] = [];
  private readonly gridLines: THREE.LineSegments;
  private readonly structureMat = new THREE.MeshBasicMaterial();
  private readonly reflectorMat = new THREE.MeshBasicMaterial();
  private readonly gridMat = new THREE.LineBasicMaterial({ transparent: true, depthWrite: false });
  private readonly gantries: THREE.InstancedMesh;
  private readonly postBases: THREE.InstancedMesh;
  private readonly postReflectors: THREE.InstancedMesh;
  private readonly matrix = new THREE.Matrix4();
  private readonly tickMats: THREE.MeshBasicMaterial[] = [];
  private readonly dashesLeft: THREE.Mesh[] = [];
  private readonly dashesRight: THREE.Mesh[] = [];
  private lastPosM = Number.NaN;

  constructor(scene: THREE.Scene, maxAnisotropy = 4) {
    this.scene = scene;
    this.scene.background = new THREE.Color();
    this.scene.fog = new THREE.Fog(0x112540, 145, 360);

    // Architectural studio gradient dome
    const skyGeo = new THREE.SphereGeometry(365, 40, 24);
    this.skyMat = new THREE.ShaderMaterial({
      uniforms: {
        uHorizon: { value: new THREE.Color() },
        uMid: { value: new THREE.Color() },
        uZenith: { value: new THREE.Color() },
      },
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vWorldDir = position - cameraPosition;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying vec3 vWorldDir;
        uniform vec3 uHorizon;
        uniform vec3 uMid;
        uniform vec3 uZenith;
        void main() {
          vec3 dir = normalize(vWorldDir);
          float h = max(0.0, dir.y);
          vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.075, h));
          col = mix(col, uZenith, smoothstep(0.05, 0.25, h));
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
    });
    this.skyMesh = new THREE.Mesh(skyGeo, this.skyMat);
    this.scene.add(this.skyMesh);

    // Fine asphalt texture over a broad, softly reflective road surface.
    this.asphalt = createAsphaltTextures(maxAnisotropy);
    for (const texture of [this.asphalt.map, this.asphalt.lightMap, this.asphalt.roughnessMap]) {
      texture.repeat.y = 67;
    }
    this.roadMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: this.asphalt.map,
      roughnessMap: this.asphalt.roughnessMap,
      roughness: 0.78,
      metalness: 0.08,
      envMapIntensity: 0.55,
    });
    const road = new THREE.Mesh(new THREE.PlaneGeometry(11.4, ROAD_LENGTH), this.roadMat);
    road.rotation.x = -Math.PI / 2;
    road.position.set(0, 0, ROAD_CENTER_Z);
    this.roadMesh = road;
    this.scene.add(road);

    // Paved shoulders transition from the road edge to the architectural apron.
    this.shoulderMat = new THREE.MeshStandardMaterial({ roughness: 0.88, envMapIntensity: 0.32 });
    const shoulderGeo = new THREE.PlaneGeometry(1.4, ROAD_LENGTH);
    for (const side of [-1, 1]) {
      const shoulder = new THREE.Mesh(shoulderGeo, this.shoulderMat);
      shoulder.rotation.x = -Math.PI / 2;
      shoulder.position.set(side * 6.4, -0.005, ROAD_CENTER_Z);
      this.shoulders.push(shoulder);
      this.scene.add(shoulder);
    }

    this.apronMat = new THREE.MeshStandardMaterial({
      color: 0x101319,
      roughness: 0.96,
      metalness: 0.02,
      envMapIntensity: 0.4,
    });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(720, 720), this.apronMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, -0.02, ROAD_CENTER_Z);
    this.groundMesh = ground;
    this.scene.add(ground);

    // Crisp restrained outer boundary lines
    this.edgeLineMat = new THREE.MeshBasicMaterial({
      color: 0x8a94a6,
      transparent: true,
      opacity: 0.82,
    });
    for (const lx of [-5.7, 5.7]) {
      const line = new THREE.Mesh(new THREE.PlaneGeometry(0.13, ROAD_LENGTH), this.edgeLineMat);
      line.rotation.x = -Math.PI / 2;
      line.position.set(lx, 0.008, ROAD_CENTER_Z);
      this.edgeLines.push(line);
      this.scene.add(line);
    }

    // Crisp retro-reflective dashed lane markings (3 m dash / 6.5 m pitch)
    const dashGeo = new THREE.PlaneGeometry(0.12, 3.0);
    this.dashMat = new THREE.MeshBasicMaterial({
      color: 0xa3acba,
      transparent: true,
      opacity: 0.8,
    });
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const dl = new THREE.Mesh(dashGeo, this.dashMat);
      dl.rotation.x = -Math.PI / 2;
      dl.position.set(-1.9, 0.01, i * DASH_SPACING - 10);
      this.scene.add(dl);
      this.dashesLeft.push(dl);

      const dr = new THREE.Mesh(dashGeo, this.dashMat);
      dr.rotation.x = -Math.PI / 2;
      dr.position.set(1.9, 0.01, i * DASH_SPACING - 10);
      this.scene.add(dr);
      this.dashesRight.push(dr);
    }

    // Subtle distance marks along right lane boundary
    for (const d of [10, 20, 30]) {
      const { mesh, mat } = createDistanceTickMesh(`${d}m`);
      mesh.position.set(-2.3, 0.011, 2.45 + d * 0.72);
      this.scene.add(mesh);
      this.tickMats.push(mat);
      this.tickMeshes.push(mesh);
    }
    const unitBox = new THREE.BoxGeometry(1, 1, 1);
    this.gantries = new THREE.InstancedMesh(unitBox, this.structureMat, GANTRY_COUNT * 3);
    this.postBases = new THREE.InstancedMesh(unitBox, this.structureMat, REFLECTOR_COUNT * 2);
    this.postReflectors = new THREE.InstancedMesh(unitBox, this.reflectorMat, REFLECTOR_COUNT * 2);
    for (const mesh of [this.gantries, this.postBases, this.postReflectors]) {
      mesh.frustumCulled = false;
      scene.add(mesh);
    }

    const gridVertices: number[] = [];
    for (const side of [-1, 1]) {
      for (const x of [7.25, 11, 17, 25, 37, 53, 75, 100]) {
        gridVertices.push(side * x, -0.01, -20, side * x, -0.01, 230);
      }
      for (let z = -20; z <= 230; z += z < 100 ? 10 : 25) {
        gridVertices.push(side * 7.25, -0.01, z, side * 100, -0.01, z);
      }
    }
    const grid = new THREE.BufferGeometry();
    grid.setAttribute('position', new THREE.Float32BufferAttribute(gridVertices, 3));
    this.gridLines = new THREE.LineSegments(grid, this.gridMat);
    scene.add(this.gridLines);
    this.setTheme('dark');
    this.update(0);
  }

  setTheme(theme: StudioTheme): void {
    const light = theme === 'light';
    const horizon = light ? 0xdbe8ef : 0x1c4a80;
    this.skyMat.uniforms.uHorizon.value.setHex(horizon);
    this.skyMat.uniforms.uMid.value.setHex(light ? 0xa9c6dd : 0x0e2b54);
    this.skyMat.uniforms.uZenith.value.setHex(light ? 0x739cc5 : 0x040e21);
    (this.scene.background as THREE.Color).setHex(horizon);
    const fog = this.scene.fog as THREE.Fog;
    fog.color.setHex(light ? horizon : 0x112540);
    fog.near = light ? 135 : 145;
    this.roadMat.map = light ? this.asphalt.lightMap : this.asphalt.map;
    this.roadMat.color.setHex(light ? 0xb7c5d2 : 0xc2cbd5);
    this.apronMat.color.setHex(light ? 0xb6c8d8 : 0x1c2d45);
    this.shoulderMat.color.setHex(light ? 0x8294a7 : 0x243652);
    this.edgeLineMat.color.setHex(light ? 0xffffff : 0x9eaebc);
    this.edgeLineMat.opacity = light ? 0.98 : 0.82;
    this.dashMat.color.setHex(light ? 0xffffff : 0xc5cdd7);
    this.dashMat.opacity = light ? 0.98 : 0.8;
    this.structureMat.color.setHex(light ? 0x586e82 : 0x6d89a5);
    this.reflectorMat.color.setHex(light ? 0x24566a : 0x9ac6ca);
    this.gridMat.color.setHex(light ? 0x627e97 : 0x6384a8);
    this.gridMat.opacity = light ? 0.25 : 0.28;
    for (const tm of this.tickMats) {
      tm.color.setHex(light ? 0x1e293b : 0xffffff);
      tm.opacity = light ? 0.96 : 0.58;
    }
  }

  private setInstance(mesh: THREE.InstancedMesh, index: number, x: number, y: number, z: number,
    width: number, height: number, depth: number): void {
    this.matrix.makeScale(width, height, depth).setPosition(x, y, z);
    mesh.setMatrixAt(index, this.matrix);
  }

  update(posM: number): void {
    if (posM === this.lastPosM) return;
    this.lastPosM = posM;
    const asphaltOffset = -(posM / (ROAD_LENGTH / 67)) % 1;
    this.asphalt.map.offset.y = asphaltOffset;
    this.asphalt.lightMap.offset.y = asphaltOffset;
    this.asphalt.roughnessMap.offset.y = asphaltOffset;

    const dashOff = posM % DASH_SPACING;
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const z = i * DASH_SPACING - dashOff - 10;
      this.dashesLeft[i].position.z = z;
      this.dashesRight[i].position.z = z;
    }
    for (let i = 0; i < REFLECTOR_COUNT; i += 1) {
      const z = -6 + i * REFLECTOR_PITCH - posM % REFLECTOR_PITCH;
      for (let side = 0; side < 2; side += 1) {
        const x = side === 0 ? -6.58 : 6.58;
        const index = i * 2 + side;
        this.setInstance(this.postBases, index, x, 0.28, z, 0.1, 0.6, 0.1);
        this.setInstance(this.postReflectors, index, x, 0.51, z, 0.104, 0.115, 0.104);
      }
    }
    for (let i = 0; i < GANTRY_COUNT; i += 1) {
      const z = i * GANTRY_PITCH - 13 - posM % GANTRY_PITCH;
      const index = i * 3;
      this.setInstance(this.gantries, index, -7.05, 2.32, z, 0.18, 4.7, 0.31);
      this.setInstance(this.gantries, index + 1, 7.05, 2.32, z, 0.18, 4.7, 0.31);
      this.setInstance(this.gantries, index + 2, 0, 4.63, z, 14.28, 0.18, 0.31);
    }
    for (const mesh of [this.gantries, this.postBases, this.postReflectors]) {
      mesh.instanceMatrix.needsUpdate = true;
    }

  }

  dispose(): void {
    this.asphalt.dispose();
    this.gantries.geometry.dispose();
    this.gantries.dispose();
    this.postBases.dispose();
    this.postReflectors.dispose();
    this.skyMesh.geometry.dispose();
    this.skyMat.dispose();
    this.roadMesh.geometry.dispose();
    this.roadMat.dispose();
    this.groundMesh.geometry.dispose();
    this.apronMat.dispose();
    this.shoulderMat.dispose();
    for (const s of this.shoulders) s.geometry.dispose();
    for (const l of this.edgeLines) l.geometry.dispose();
    this.edgeLineMat.dispose();
    this.dashesLeft[0]?.geometry.dispose();
    this.dashMat.dispose();
    for (const tm of this.tickMeshes) tm.geometry.dispose();
    for (const mat of this.tickMats) {
      mat.map?.dispose();
      mat.dispose();
    }
    this.structureMat.dispose();
    this.reflectorMat.dispose();
    this.gridLines.geometry.dispose();
    this.gridMat.dispose();
  }
}
