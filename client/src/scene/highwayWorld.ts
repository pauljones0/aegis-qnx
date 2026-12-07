import * as THREE from 'three';
import type { AsphaltTexturePair, StudioTheme } from './studioRenderer';
import { createAsphaltTextures } from './studioRenderer';

const DASH_COUNT = 26;
const DASH_SPACING = 6.5;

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

/**
 * Serene architectural Studio FSD highway world:
 * neutral charcoal (dark studio) or crisp alabaster (light studio), zero visual clutter
 * from roadside poles or concrete walls, letting vehicles and trajectory own the frame.
 */
export class HighwayWorld {
  private readonly scene: THREE.Scene;
  private readonly asphalt: AsphaltTexturePair;
  private readonly roadMat: THREE.MeshStandardMaterial;
  private readonly apronMat: THREE.MeshStandardMaterial;
  private readonly edgeLineMat: THREE.MeshBasicMaterial;
  private readonly dashMat: THREE.MeshBasicMaterial;
  private readonly skyMat: THREE.ShaderMaterial;
  private readonly tickMats: THREE.MeshBasicMaterial[] = [];
  private readonly dashesLeft: THREE.Mesh[] = [];
  private readonly dashesRight: THREE.Mesh[] = [];

  constructor(scene: THREE.Scene, maxAnisotropy = 4) {
    this.scene = scene;
    this.scene.background = new THREE.Color(0x12151c);
    this.scene.fog = new THREE.FogExp2(0x12151c, 0.0135);

    // Architectural studio gradient dome
    const skyGeo = new THREE.SphereGeometry(148, 32, 18);
    this.skyMat = new THREE.ShaderMaterial({
      uniforms: {
        uHorizon: { value: new THREE.Color(0x12151c) },
        uMid: { value: new THREE.Color(0x101319) },
        uZenith: { value: new THREE.Color(0x0c0e13) },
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
          vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.28, h));
          col = mix(col, uZenith, smoothstep(0.22, 0.78, h));
          gl_FragColor = vec4(col, 1.0);
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
    });
    this.scene.add(new THREE.Mesh(skyGeo, this.skyMat));

    // Smooth matte neutral slate 3-lane highway (12.6m wide)
    this.asphalt = createAsphaltTextures(maxAnisotropy);
    this.roadMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: this.asphalt.map,
      roughnessMap: this.asphalt.roughnessMap,
      roughness: 0.92,
      metalness: 0.04,
      envMapIntensity: 0.44,
    });
    const road = new THREE.Mesh(new THREE.PlaneGeometry(12.6, 200), this.roadMat);
    road.rotation.x = -Math.PI / 2;
    road.position.set(0, 0, 72);
    this.scene.add(road);

    // Seamless broad neutral studio floor plane
    this.apronMat = new THREE.MeshStandardMaterial({
      color: 0x101319,
      roughness: 0.96,
      metalness: 0.02,
      envMapIntensity: 0.4,
    });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(140, 220), this.apronMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, -0.02, 72);
    this.scene.add(ground);

    // Crisp restrained outer boundary lines
    this.edgeLineMat = new THREE.MeshBasicMaterial({
      color: 0x8a94a6,
      transparent: true,
      opacity: 0.82,
    });
    for (const lx of [-5.85, 5.85]) {
      const line = new THREE.Mesh(new THREE.PlaneGeometry(0.13, 190), this.edgeLineMat);
      line.rotation.x = -Math.PI / 2;
      line.position.set(lx, 0.008, 70);
      this.scene.add(line);
    }

    // Minimalist dashed lane markings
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
      dl.position.set(-1.95, 0.01, i * DASH_SPACING - 10);
      this.scene.add(dl);
      this.dashesLeft.push(dl);

      const dr = new THREE.Mesh(dashGeo, this.dashMat);
      dr.rotation.x = -Math.PI / 2;
      dr.position.set(1.95, 0.01, i * DASH_SPACING - 10);
      this.scene.add(dr);
      this.dashesRight.push(dr);
    }

    // Subtle distance marks along right lane boundary
    for (const d of [10, 20, 30]) {
      const { mesh, mat } = createDistanceTickMesh(`${d}m`);
      mesh.position.set(-2.35, 0.011, 2.45 + d * 0.72);
      this.scene.add(mesh);
      this.tickMats.push(mat);
    }
  }

  setTheme(theme: StudioTheme): void {
    const isLight = theme === 'light';
    if (isLight) {
      this.scene.background = new THREE.Color(0xd8dee7);
      this.scene.fog = new THREE.FogExp2(0xd8dee7, 0.0115);
      this.skyMat.uniforms.uHorizon.value.setHex(0xe2e8f0);
      this.skyMat.uniforms.uMid.value.setHex(0xd4dce6);
      this.skyMat.uniforms.uZenith.value.setHex(0xc4cfdc);
      this.roadMat.map = this.asphalt.map;
      this.roadMat.color.setHex(0x94a3b8);
      this.roadMat.needsUpdate = true;
      this.apronMat.color.setHex(0xcbd5e1);
      this.edgeLineMat.color.setHex(0xf8fafc);
      this.edgeLineMat.opacity = 0.95;
      this.dashMat.color.setHex(0xffffff);
      this.dashMat.opacity = 0.92;
      for (const tm of this.tickMats) tm.opacity = 0.86;
    } else {
      this.scene.background = new THREE.Color(0x12151c);
      this.scene.fog = new THREE.FogExp2(0x12151c, 0.0135);
      this.skyMat.uniforms.uHorizon.value.setHex(0x12151c);
      this.skyMat.uniforms.uMid.value.setHex(0x101319);
      this.skyMat.uniforms.uZenith.value.setHex(0x0c0e13);
      this.roadMat.map = this.asphalt.map;
      this.roadMat.color.setHex(0xffffff);
      this.roadMat.needsUpdate = true;
      this.apronMat.color.setHex(0x101319);
      this.edgeLineMat.color.setHex(0x8a94a6);
      this.edgeLineMat.opacity = 0.82;
      this.dashMat.color.setHex(0xa3acba);
      this.dashMat.opacity = 0.8;
      for (const tm of this.tickMats) tm.opacity = 0.58;
    }
  }

  update(posM: number): void {
    this.asphalt.map.offset.y = -posM / 5.0;
    this.asphalt.roughnessMap.offset.y = -posM / 5.0;

    const dashOff = posM % DASH_SPACING;
    for (let i = 0; i < DASH_COUNT; i += 1) {
      const z = i * DASH_SPACING - dashOff - 10;
      this.dashesLeft[i].position.z = z;
      this.dashesRight[i].position.z = z;
    }
  }

  dispose(): void {
    this.asphalt.dispose();
  }
}
