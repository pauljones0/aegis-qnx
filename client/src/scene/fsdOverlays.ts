import * as THREE from 'three';

const CORRIDOR_SEGMENTS = 36;
const CUTIN_SEGMENTS = 24;
const LIDAR_POINTS = 1400;

export class FsdOverlays {
  private readonly isQnx: boolean;

  private readonly corridorGeo = new THREE.BufferGeometry();
  private readonly corridorMat: THREE.ShaderMaterial;

  private readonly safeBarMesh: THREE.Mesh;
  private readonly safeBarMat: THREE.MeshBasicMaterial;
  private readonly safeWallMesh: THREE.Mesh;
  private readonly safeWallMat: THREE.ShaderMaterial;

  private readonly cutInGeo = new THREE.BufferGeometry();
  private readonly cutInMat: THREE.ShaderMaterial;
  private readonly cutInMesh: THREE.Mesh;

  private readonly crashRippleMesh: THREE.Mesh;
  private readonly crashRippleMat: THREE.ShaderMaterial;

  private readonly lidarGeo = new THREE.BufferGeometry();
  private readonly lidarPos = new Float32Array(LIDAR_POINTS * 3);
  private readonly lidarCol = new Float32Array(LIDAR_POINTS * 3);
  private readonly lidarAlpha = new Float32Array(LIDAR_POINTS);
  private readonly lidarPoints: THREE.Points | null = null;
  private readonly lidarMat: THREE.ShaderMaterial | null = null;

  constructor(scene: THREE.Scene, isQnx: boolean) {
    this.isQnx = isQnx;

    // 1. Custom GLSL Volumetric FSD Drive Path Ribbon
    const vertCount = (CORRIDOR_SEGMENTS + 1) * 2;
    const posArr = new Float32Array(vertCount * 3);
    const uvArr = new Float32Array(vertCount * 2);
    const idx: number[] = [];

    for (let i = 0; i <= CORRIDOR_SEGMENTS; i += 1) {
      const v = i / CORRIDOR_SEGMENTS;
      uvArr[i * 4 + 0] = 0;
      uvArr[i * 4 + 1] = v;
      uvArr[i * 4 + 2] = 1;
      uvArr[i * 4 + 3] = v;
      if (i < CORRIDOR_SEGMENTS) {
        const a = i * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    this.corridorGeo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
    this.corridorGeo.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
    this.corridorGeo.setIndex(idx);

    this.corridorMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(isQnx ? 0x00e5c8 : 0x38bdf8) },
        uEdgeColor: { value: new THREE.Color(isQnx ? 0x5eead4 : 0x7dd3fc) },
        uOpacity: { value: 0.72 },
        uFlowPhase: { value: 0.0 },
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
        uniform vec3 uEdgeColor;
        uniform float uOpacity;
        uniform float uFlowPhase;

        void main() {
          float distCenter = abs(vUv.x - 0.5) * 2.0; // 0 at center, 1 at outer rail
          float body = exp(-distCenter * distCenter * 2.1) * 0.34;
          float innerGlow = (1.0 - smoothstep(0.75, 0.94, distCenter)) * 0.14;
          // Crisp luminous outer rails framing the planned corridor
          float rail = smoothstep(0.84, 0.94, distCenter) * (1.0 - smoothstep(0.96, 1.0, distCenter));
          // Subtle traveling FSD spline pulse waves
          float wave = 0.85 + 0.15 * sin(vUv.y * 18.0 - uFlowPhase * 2.6);
          // Fade softly right out of front bumper and toward stopping end
          float ends = smoothstep(0.0, 0.08, vUv.y) * (1.0 - smoothstep(0.88, 1.0, vUv.y) * 0.55);

          float alpha = (body * wave + innerGlow + rail * 0.92) * ends * uOpacity;
          vec3 col = mix(uColor, uEdgeColor, rail * 0.85 + (1.0 - distCenter) * 0.15);
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.92));
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const corridorMesh = new THREE.Mesh(this.corridorGeo, this.corridorMat);
    scene.add(corridorMesh);

    // 2. Holographic Safe-Stop Clearance Threshold Line & Vertical Stopping Curtain
    this.safeBarMat = new THREE.MeshBasicMaterial({
      color: 0x00e5c8,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    this.safeBarMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.26, 0.14), this.safeBarMat);
    this.safeBarMesh.rotation.x = -Math.PI / 2;
    this.safeBarMesh.position.set(0, 0.032, 8.2);
    scene.add(this.safeBarMesh);

    this.safeWallMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0x00e5c8) },
        uOpacity: { value: 0.0 },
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
          float vert = pow(1.0 - vUv.y, 2.1);
          float horiz = smoothstep(0.0, 0.12, vUv.x) * (1.0 - smoothstep(0.88, 1.0, vUv.x));
          float bottomEdge = smoothstep(0.10, 0.0, vUv.y) * 0.9;
          float a = (vert * 0.42 + bottomEdge) * horiz * uOpacity;
          gl_FragColor = vec4(uColor, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.safeWallMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.26, 0.64), this.safeWallMat);
    this.safeWallMesh.position.set(0, 0.34, 8.2);
    scene.add(this.safeWallMesh);

    // 3. Curved Amber Cut-In Prediction Ribbon (ticks 14..30)
    const cutVertCount = (CUTIN_SEGMENTS + 1) * 2;
    const cutPos = new Float32Array(cutVertCount * 3);
    const cutUvs = new Float32Array(cutVertCount * 2);
    const cutIdx: number[] = [];
    for (let i = 0; i <= CUTIN_SEGMENTS; i += 1) {
      const v = i / CUTIN_SEGMENTS;
      cutUvs[i * 4 + 0] = 0;
      cutUvs[i * 4 + 1] = v;
      cutUvs[i * 4 + 2] = 1;
      cutUvs[i * 4 + 3] = v;
      if (i < CUTIN_SEGMENTS) {
        const a = i * 2;
        cutIdx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    this.cutInGeo.setAttribute('position', new THREE.BufferAttribute(cutPos, 3));
    this.cutInGeo.setAttribute('uv', new THREE.BufferAttribute(cutUvs, 2));
    this.cutInGeo.setIndex(cutIdx);
    this.cutInMat = new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0.0 },
        uTime: { value: 0.0 },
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
        uniform float uOpacity;
        uniform float uTime;
        void main() {
          float sideFade = 1.0 - pow(abs(vUv.x - 0.5) * 2.0, 2.2);
          float chevron = fract((vUv.y - abs(vUv.x - 0.5) * 0.25) * 5.0 - uTime * 2.4);
          float bar = smoothstep(0.15, 0.35, chevron) * (1.0 - smoothstep(0.65, 0.85, chevron));
          float ends = smoothstep(0.0, 0.12, vUv.y) * (1.0 - smoothstep(0.85, 1.0, vUv.y));
          float a = (0.28 + bar * 0.52) * sideFade * ends * uOpacity;
          gl_FragColor = vec4(0.98, 0.65, 0.08, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.cutInMesh = new THREE.Mesh(this.cutInGeo, this.cutInMat);
    scene.add(this.cutInMesh);

    // 4. Crash Shockwave Ripple (Monolithic impact highlight)
    this.crashRippleMat = new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0.0 },
        uTime: { value: 0.0 },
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
        uniform float uOpacity;
        uniform float uTime;
        void main() {
          float d = length(vUv - 0.5) * 2.0; // 0..1
          float pulse = fract(uTime * 0.9);
          float ring1 = smoothstep(0.06, 0.0, abs(d - (0.35 + pulse * 0.58)));
          float ring2 = smoothstep(0.05, 0.0, abs(d - 0.52)) * 0.7;
          float outerMask = 1.0 - smoothstep(0.82, 1.0, d);
          float a = (ring1 * (1.0 - pulse) * 0.85 + ring2) * outerMask * uOpacity;
          gl_FragColor = vec4(0.96, 0.24, 0.24, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.crashRippleMesh = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 5.6), this.crashRippleMat);
    this.crashRippleMesh.rotation.x = -Math.PI / 2;
    this.crashRippleMesh.position.set(0, 0.028, 2.38);
    scene.add(this.crashRippleMesh);

    // 5. High-Precision Micro-LiDAR Point Cloud (QNX lane only, custom anti-aliased shader)
    if (isQnx) {
      this.lidarGeo.setAttribute('position', new THREE.BufferAttribute(this.lidarPos, 3));
      this.lidarGeo.setAttribute('aColor', new THREE.BufferAttribute(this.lidarCol, 3));
      this.lidarGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.lidarAlpha, 1));

      this.lidarMat = new THREE.ShaderMaterial({
        vertexShader: `
          attribute vec3 aColor;
          attribute float aAlpha;
          varying vec3 vColor;
          varying float vAlpha;
          void main() {
            vColor = aColor;
            vAlpha = aAlpha;
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            gl_PointSize = clamp(34.0 / max(1.0, -mv.z), 2.5, 6.8);
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: `
          varying vec3 vColor;
          varying float vAlpha;
          void main() {
            vec2 c = gl_PointCoord - 0.5;
            float r2 = dot(c, c) * 4.0;
            if (r2 > 1.0) discard;
            float falloff = exp(-r2 * 4.2);
            gl_FragColor = vec4(vColor, falloff * vAlpha);
          }
        `,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      this.lidarPoints = new THREE.Points(this.lidarGeo, this.lidarMat);
      scene.add(this.lidarPoints);
    }
  }

  updateCorridor(
    steerRad: number,
    distM: number,
    collided: boolean,
    alive: boolean,
    brakePct: number,
    watchdogTripped: boolean,
    posM: number,
    hazard: boolean,
  ): void {
    const lengthZ = Math.max(0.45, Math.min(24.5, distM * 0.72 - 0.16));
    const widthHalf = 0.94;
    const posAttr = this.corridorGeo.getAttribute('position') as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;

    for (let i = 0; i <= CORRIDOR_SEGMENTS; i += 1) {
      const t = i / CORRIDOR_SEGMENTS;
      const z = 2.42 + t * lengthZ;
      const cx = Math.sin(steerRad * 1.6) * (t * t) * 4.6;
      const vIdx = i * 6;
      arr[vIdx + 0] = cx - widthHalf;
      arr[vIdx + 1] = 0.025;
      arr[vIdx + 2] = z;
      arr[vIdx + 3] = cx + widthHalf;
      arr[vIdx + 4] = 0.025;
      arr[vIdx + 5] = z;
    }
    posAttr.needsUpdate = true;

    let mainHex = this.isQnx ? 0x00e5c8 : 0x38bdf8;
    let edgeHex = this.isQnx ? 0x5eead4 : 0x93c5fd;
    let opacity = 0.74;

    if (collided || !alive || (!this.isQnx && brakePct === 0 && distM < 32)) {
      mainHex = 0xef4444;
      edgeHex = 0xfca5a5;
      opacity = collided ? 0.42 : 0.76;
    } else if (watchdogTripped) {
      mainHex = 0xf59e0b;
      edgeHex = 0xfde68a;
      opacity = 0.88;
    } else if (brakePct >= 80) {
      mainHex = 0x00e5c8;
      edgeHex = 0x99f6e4;
      opacity = 0.86;
    }

    this.corridorMat.uniforms.uColor.value.setHex(mainHex);
    this.corridorMat.uniforms.uEdgeColor.value.setHex(edgeHex);
    this.corridorMat.uniforms.uOpacity.value = opacity;
    this.corridorMat.uniforms.uFlowPhase.value = posM * 0.42;

    // Holographic Stopping Wall & Threshold Line
    if (this.isQnx && hazard && !collided && (watchdogTripped || brakePct >= 80)) {
      const stopZ = 2.42 + lengthZ;
      const stopColorHex = watchdogTripped ? 0xf59e0b : 0x00e5c8;
      this.safeBarMesh.position.z = stopZ;
      this.safeBarMat.color.setHex(stopColorHex);
      this.safeBarMat.opacity = 0.85;

      this.safeWallMesh.position.z = stopZ;
      this.safeWallMat.uniforms.uColor.value.setHex(stopColorHex);
      this.safeWallMat.uniforms.uOpacity.value = watchdogTripped ? 0.55 : 0.48;
    } else {
      this.safeBarMat.opacity = 0;
      this.safeWallMat.uniforms.uOpacity.value = 0;
    }
  }

  updateCutInRibbon(tick: number, hazardZ: number, nowSec: number): void {
    if (tick >= 14 && tick <= 30) {
      const attr = this.cutInGeo.getAttribute('position') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      const widthHalf = 0.24;
      for (let i = 0; i <= CUTIN_SEGMENTS; i += 1) {
        const u = i / CUTIN_SEGMENTS;
        const mergeU = u * u * (3 - 2 * u);
        const cx = -3.7 * (1.0 - mergeU);
        const cz = hazardZ - 5.2 + u * 4.8;
        const vIdx = i * 6;
        arr[vIdx + 0] = cx - widthHalf;
        arr[vIdx + 1] = 0.032;
        arr[vIdx + 2] = cz;
        arr[vIdx + 3] = cx + widthHalf;
        arr[vIdx + 4] = 0.032;
        arr[vIdx + 5] = cz;
      }
      attr.needsUpdate = true;
      const fadeOut = tick <= 26 ? 0.88 : Math.max(0, 0.88 * (1 - (tick - 26) / 4));
      this.cutInMat.uniforms.uOpacity.value = fadeOut;
      this.cutInMat.uniforms.uTime.value = nowSec;
      this.cutInMesh.visible = fadeOut > 0.01;
    } else {
      this.cutInMat.uniforms.uOpacity.value = 0;
      this.cutInMesh.visible = false;
    }
  }

  updateCrashRipple(collided: boolean, nowSec: number): void {
    this.crashRippleMesh.visible = collided;
    this.crashRippleMat.uniforms.uOpacity.value = collided ? 0.9 : 0.0;
    this.crashRippleMat.uniforms.uTime.value = nowSec;
  }

  updateLidarCloud(
    lidarAlive: boolean,
    hazardX: number,
    hazardZ: number,
    nowSec: number,
    respawnFlash: number,
  ): void {
    if (!this.lidarPoints) return;
    this.lidarPoints.visible = lidarAlive;
    if (!lidarAlive) return;

    const flash = respawnFlash > 0.05;
    const sweepPulse = (nowSec * 16) % 28;

    // 860 sweeping contour & barrier rings + 540 high-density SUV sculpted contour returns
    for (let i = 0; i < LIDAR_POINTS; i += 1) {
      const idx = i * 3;
      if (i < 860) {
        const ring = Math.floor(i / 86); // 10 concentric scan waves
        const sector = (i % 86) / 85;
        const radius = 3.8 + ((ring * 3.1 + sweepPulse) % 28.0);
        const angle = (sector - 0.5) * 1.62;
        const px = Math.sin(angle) * radius;
        const clampedX = Math.max(-6.35, Math.min(6.35, px));
        const isWall = Math.abs(px) >= 6.2;

        this.lidarPos[idx + 0] = clampedX;
        this.lidarPos[idx + 1] = isWall ? 0.14 + ((i * 7) % 6) * 0.08 : 0.04;
        this.lidarPos[idx + 2] = 0.42 + Math.cos(angle) * radius;

        const distFade = 1.0 - Math.min(0.58, radius / 44.0);
        this.lidarAlpha[i] = (isWall ? 0.80 : 0.65) * distFade;

        if (flash) {
          this.lidarCol[idx + 0] = 0.98;
          this.lidarCol[idx + 1] = 0.65;
          this.lidarCol[idx + 2] = 0.08;
        } else {
          this.lidarCol[idx + 0] = 0.18;
          this.lidarCol[idx + 1] = 0.78;
          this.lidarCol[idx + 2] = 0.98;
        }
      } else {
        const j = i - 860;
        const band = j % 3;
        if (band < 2) {
          // Structured points tightly tracing SUV tailgate & rear glass slope
          const k = Math.floor(j / 1.5);
          const u = ((j * 13) % 28) / 27 - 0.5;
          const v = ((k * 7) % 18) / 17;
          const width = 1.94 - Math.max(0, v - 0.55) * 0.65;
          const zBack = v > 0.55 ? -2.36 + (v - 0.55) * 0.62 : -2.38;
          const shimmer = Math.sin(nowSec * 8.0 + j * 0.9) * 0.018;

          this.lidarPos[idx + 0] = hazardX + u * width + shimmer;
          this.lidarPos[idx + 1] = 0.34 + v * 1.24;
          this.lidarPos[idx + 2] = hazardZ + zBack;
          this.lidarAlpha[i] = 0.84;
        } else {
          // Side flank glancing hits (prominent during mid-lane cut-in angle)
          const u = ((j * 11) % 20) / 19;
          const v = ((j * 5) % 10) / 9;
          const sideSign = hazardX < -0.25 ? 1 : -1;
          this.lidarPos[idx + 0] = hazardX + sideSign * (1.01 - Math.max(0, v - 0.6) * 0.32);
          this.lidarPos[idx + 1] = 0.34 + v * 1.16;
          this.lidarPos[idx + 2] = hazardZ - 2.1 + u * 4.1;
          this.lidarAlpha[i] = 0.78;
        }

        if (flash) {
          this.lidarCol[idx + 0] = 0.99;
          this.lidarCol[idx + 1] = 0.76;
          this.lidarCol[idx + 2] = 0.16;
        } else {
          this.lidarCol[idx + 0] = 0.02;
          this.lidarCol[idx + 1] = 0.94;
          this.lidarCol[idx + 2] = 0.80;
        }
      }
    }

    (this.lidarGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.lidarGeo.getAttribute('aColor') as THREE.BufferAttribute).needsUpdate = true;
    (this.lidarGeo.getAttribute('aAlpha') as THREE.BufferAttribute).needsUpdate = true;
  }

  dispose(): void {
    this.corridorGeo.dispose();
    this.corridorMat.dispose();
    this.cutInGeo.dispose();
    this.cutInMat.dispose();
    this.safeWallMat.dispose();
    this.crashRippleMat.dispose();
    if (this.lidarMat) {
      this.lidarGeo.dispose();
      this.lidarMat.dispose();
    }
  }
}
