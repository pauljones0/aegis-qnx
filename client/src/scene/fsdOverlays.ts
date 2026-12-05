import * as THREE from 'three';

const CORRIDOR_SEGMENTS = 38;
const CUTIN_SEGMENTS = 24;

/**
 * Refined FSD perception overlays:
 * - Single tapered luminous trajectory spline beneath Ego
 * - Crisp stopping clearance threshold bar & subtle holographic curtain
 * - Smooth amber lane-merge prediction ribbon (ticks 14..30)
 * - Calm concentric LiDAR perception scan waves + SUV target contour line (zero confetti dots)
 * - Soft crimson impact ripple on Monolithic collision
 */
export class FsdOverlays {
  private readonly isQnx: boolean;
  private theme: 'dark' | 'light' = 'dark';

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

  private readonly scanPlaneMesh: THREE.Mesh | null = null;
  private readonly scanPlaneMat: THREE.ShaderMaterial | null = null;
  private readonly targetArcMesh: THREE.Mesh | null = null;
  private readonly targetArcMat: THREE.ShaderMaterial | null = null;

  constructor(scene: THREE.Scene, isQnx: boolean) {
    this.isQnx = isQnx;

    // 1. Tapered Volumetric Trajectory Spline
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
        uColor: { value: new THREE.Color(isQnx ? 0x14b8a6 : 0x60a5fa) },
        uEdgeColor: { value: new THREE.Color(isQnx ? 0x5eead4 : 0x93c5fd) },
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
          float distCenter = abs(vUv.x - 0.5) * 2.0;
          float body = exp(-distCenter * distCenter * 2.4) * 0.34;
          float rail = smoothstep(0.86, 0.95, distCenter) * (1.0 - smoothstep(0.97, 1.0, distCenter));
          float wave = 0.86 + 0.14 * sin(vUv.y * 16.0 - uFlowPhase * 2.4);
          float ends = smoothstep(0.0, 0.09, vUv.y) * (1.0 - smoothstep(0.85, 1.0, vUv.y) * 0.65);

          float alpha = (body * wave + rail * 0.88) * ends * uOpacity;
          vec3 col = mix(uColor, uEdgeColor, rail * 0.85 + (1.0 - distCenter) * 0.12);
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.90));
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    scene.add(new THREE.Mesh(this.corridorGeo, this.corridorMat));

    // 2. Clean Safe-Stop Threshold Bar & Subtle Curtain
    this.safeBarMat = new THREE.MeshBasicMaterial({
      color: 0x2dd4bf,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    this.safeBarMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.15, 0.10), this.safeBarMat);
    this.safeBarMesh.rotation.x = -Math.PI / 2;
    this.safeBarMesh.position.set(0, 0.028, 8.2);
    scene.add(this.safeBarMesh);

    this.safeWallMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0x14b8a6) },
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
          float vert = pow(1.0 - vUv.y, 2.5);
          float horiz = smoothstep(0.0, 0.14, vUv.x) * (1.0 - smoothstep(0.86, 1.0, vUv.x));
          float bottomEdge = smoothstep(0.10, 0.0, vUv.y) * 0.85;
          float a = (vert * 0.34 + bottomEdge) * horiz * uOpacity;
          gl_FragColor = vec4(uColor, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.safeWallMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.15, 0.48), this.safeWallMat);
    this.safeWallMesh.position.set(0, 0.25, 8.2);
    scene.add(this.safeWallMesh);

    // 3. Smooth Amber Cut-In Prediction Ribbon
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
          float chevron = fract((vUv.y - abs(vUv.x - 0.5) * 0.22) * 5.0 - uTime * 2.2);
          float bar = smoothstep(0.15, 0.35, chevron) * (1.0 - smoothstep(0.65, 0.85, chevron));
          float ends = smoothstep(0.0, 0.14, vUv.y) * (1.0 - smoothstep(0.84, 1.0, vUv.y));
          float a = (0.24 + bar * 0.48) * sideFade * ends * uOpacity;
          gl_FragColor = vec4(0.96, 0.62, 0.06, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.cutInMesh = new THREE.Mesh(this.cutInGeo, this.cutInMat);
    scene.add(this.cutInMesh);

    // 4. Crimson Crash Shockwave Ripple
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
          float d = length(vUv - 0.5) * 2.0;
          float pulse = fract(uTime * 0.85);
          float ring1 = smoothstep(0.055, 0.0, abs(d - (0.35 + pulse * 0.58)));
          float ring2 = smoothstep(0.045, 0.0, abs(d - 0.52)) * 0.65;
          float outerMask = 1.0 - smoothstep(0.82, 1.0, d);
          float a = (ring1 * (1.0 - pulse) * 0.85 + ring2) * outerMask * uOpacity;
          gl_FragColor = vec4(0.95, 0.24, 0.24, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.crashRippleMesh = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 5.6), this.crashRippleMat);
    this.crashRippleMesh.rotation.x = -Math.PI / 2;
    this.crashRippleMesh.position.set(0, 0.026, 2.38);
    scene.add(this.crashRippleMesh);

    // 5. Restrained Ground-Wave Perception Scan Ripples (QNX lane only)
    if (isQnx) {
      this.scanPlaneMat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(0x14b8a6) },
          uPhase: { value: 0.0 },
          uOpacity: { value: 0.45 },
        },
        vertexShader: `
          varying vec2 vPos;
          void main() {
            vPos = position.xy;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          varying vec2 vPos;
          uniform vec3 uColor;
          uniform float uPhase;
          uniform float uOpacity;
          void main() {
            vec2 p = vec2(vPos.x, vPos.y - 0.5); // origin near Ego sensor
            float r = length(p);
            float forwardMask = smoothstep(-0.2, 0.35, vPos.y / max(1.0, r));
            float w1 = fract(uPhase);
            float w2 = fract(uPhase + 0.5);
            float ring1 = smoothstep(0.32, 0.0, abs(r - (4.0 + w1 * 24.0))) * (1.0 - w1);
            float ring2 = smoothstep(0.32, 0.0, abs(r - (4.0 + w2 * 24.0))) * (1.0 - w2);
            float distFade = 1.0 - smoothstep(18.0, 29.0, r);
            float edgeFade = 1.0 - smoothstep(5.0, 6.2, abs(vPos.x));
            float a = (ring1 + ring2) * 0.35 * forwardMask * distFade * edgeFade * uOpacity;
            gl_FragColor = vec4(uColor, a);
          }
        `,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      this.scanPlaneMesh = new THREE.Mesh(new THREE.PlaneGeometry(12.4, 34.0), this.scanPlaneMat);
      this.scanPlaneMesh.rotation.x = -Math.PI / 2;
      this.scanPlaneMesh.position.set(0, 0.014, 16.0);
      scene.add(this.scanPlaneMesh);

      this.targetArcMat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(0x2dd4bf) },
          uOpacity: { value: 0.55 },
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
            float bar = smoothstep(0.08, 0.0, abs(vUv.y - 0.14)) * (1.0 - smoothstep(0.35, 0.5, abs(vUv.x - 0.5)));
            float glow = exp(-abs(vUv.y - 0.14) * 14.0) * 0.25 * (1.0 - smoothstep(0.35, 0.5, abs(vUv.x - 0.5)));
            gl_FragColor = vec4(uColor, (bar * 0.8 + glow) * uOpacity);
          }
        `,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      this.targetArcMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 0.36), this.targetArcMat);
      this.targetArcMesh.position.set(0, 0.96, 10.0);
      scene.add(this.targetArcMesh);
    }
  }

  setTheme(theme: 'dark' | 'light'): void {
    this.theme = theme;
    const blend = theme === 'light' ? THREE.NormalBlending : THREE.AdditiveBlending;
    for (const m of [
      this.corridorMat,
      this.safeWallMat,
      this.cutInMat,
      this.crashRippleMat,
      this.scanPlaneMat,
      this.targetArcMat,
    ]) {
      if (m && m.blending !== blend) {
        m.blending = blend;
        m.needsUpdate = true;
      }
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
    // Smoothly taper ribbon slightly narrower ahead (0.90m at bumper -> 0.76m near target)
    const baseHalfW = 0.90;
    const posAttr = this.corridorGeo.getAttribute('position') as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;

    for (let i = 0; i <= CORRIDOR_SEGMENTS; i += 1) {
      const t = i / CORRIDOR_SEGMENTS;
      const z = 2.38 + t * lengthZ;
      const cx = Math.sin(steerRad * 1.6) * (t * t) * 4.6;
      const widthHalf = baseHalfW * (1.0 - t * 0.15);
      const vIdx = i * 6;
      arr[vIdx + 0] = cx - widthHalf;
      arr[vIdx + 1] = 0.022;
      arr[vIdx + 2] = z;
      arr[vIdx + 3] = cx + widthHalf;
      arr[vIdx + 4] = 0.022;
      arr[vIdx + 5] = z;
    }
    posAttr.needsUpdate = true;

    const isLight = this.theme === 'light';
    let mainHex = this.isQnx ? (isLight ? 0x0f766e : 0x14b8a6) : (isLight ? 0x2563eb : 0x60a5fa);
    let edgeHex = this.isQnx ? (isLight ? 0x0d9488 : 0x5eead4) : (isLight ? 0x3b82f6 : 0x93c5fd);
    let opacity = isLight ? 0.78 : 0.68;

    if (collided || !alive || (!this.isQnx && brakePct === 0 && distM < 32)) {
      mainHex = isLight ? 0xdc2626 : 0xef4444;
      edgeHex = isLight ? 0xb91c1c : 0xfca5a5;
      opacity = collided ? (isLight ? 0.52 : 0.36) : 0.78;
    } else if (watchdogTripped) {
      mainHex = isLight ? 0xd97706 : 0xf59e0b;
      edgeHex = isLight ? 0xb45309 : 0xfde68a;
      opacity = 0.88;
    } else if (brakePct >= 80) {
      mainHex = isLight ? 0x0f766e : 0x14b8a6;
      edgeHex = isLight ? 0x0d9488 : 0x99f6e4;
      opacity = isLight ? 0.88 : 0.84;
    }

    this.corridorMat.uniforms.uColor.value.setHex(mainHex);
    this.corridorMat.uniforms.uEdgeColor.value.setHex(edgeHex);
    this.corridorMat.uniforms.uOpacity.value = opacity;
    this.corridorMat.uniforms.uFlowPhase.value = posM * 0.42;

    if (this.isQnx && hazard && !collided && (watchdogTripped || brakePct >= 80)) {
      const stopZ = 2.38 + lengthZ;
      const stopColorHex = watchdogTripped
        ? (isLight ? 0xd97706 : 0xf59e0b)
        : (isLight ? 0x0d9488 : 0x14b8a6);
      this.safeBarMesh.position.z = stopZ;
      this.safeBarMat.color.setHex(stopColorHex);
      this.safeBarMat.opacity = 0.90;

      this.safeWallMesh.position.z = stopZ;
      this.safeWallMat.uniforms.uColor.value.setHex(stopColorHex);
      this.safeWallMat.uniforms.uOpacity.value = watchdogTripped ? 0.50 : 0.42;
    } else {
      this.safeBarMat.opacity = 0;
      this.safeWallMat.uniforms.uOpacity.value = 0;
    }
  }

  updateCutInRibbon(tick: number, hazardZ: number, nowSec: number): void {
    if (tick >= 14 && tick <= 30) {
      const attr = this.cutInGeo.getAttribute('position') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      const widthHalf = 0.22;
      for (let i = 0; i <= CUTIN_SEGMENTS; i += 1) {
        const u = i / CUTIN_SEGMENTS;
        const mergeU = u * u * (3 - 2 * u);
        const cx = -3.7 * (1.0 - mergeU);
        const cz = hazardZ - 5.2 + u * 4.8;
        const vIdx = i * 6;
        arr[vIdx + 0] = cx - widthHalf;
        arr[vIdx + 1] = 0.028;
        arr[vIdx + 2] = cz;
        arr[vIdx + 3] = cx + widthHalf;
        arr[vIdx + 4] = 0.028;
        arr[vIdx + 5] = cz;
      }
      attr.needsUpdate = true;
      const fadeOut = tick <= 26 ? 0.82 : Math.max(0, 0.82 * (1 - (tick - 26) / 4));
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
    this.crashRippleMat.uniforms.uOpacity.value = collided ? 0.86 : 0.0;
    this.crashRippleMat.uniforms.uTime.value = nowSec;
  }

  updatePerceptionRipples(
    lidarAlive: boolean,
    hazardX: number,
    hazardZ: number,
    nowSec: number,
    respawnFlash: number,
  ): void {
    if (!this.scanPlaneMesh || !this.scanPlaneMat || !this.targetArcMesh || !this.targetArcMat) return;
    this.scanPlaneMesh.visible = lidarAlive;
    this.targetArcMesh.visible = lidarAlive;
    if (!lidarAlive) return;

    const flash = respawnFlash > 0.05;
    const isLight = this.theme === 'light';
    const baseTeal = isLight ? 0x0f766e : 0x14b8a6;
    const brightTeal = isLight ? 0x0d9488 : 0x2dd4bf;
    this.scanPlaneMat.uniforms.uPhase.value = nowSec * 0.48;
    this.scanPlaneMat.uniforms.uOpacity.value = flash ? 0.72 : (isLight ? 0.62 : 0.46);
    this.scanPlaneMat.uniforms.uColor.value.setHex(flash ? 0xd97706 : baseTeal);

    this.targetArcMesh.position.set(hazardX, 0.82, hazardZ - 2.45);
    this.targetArcMat.uniforms.uColor.value.setHex(flash ? 0xd97706 : brightTeal);
    this.targetArcMat.uniforms.uOpacity.value = flash ? 0.85 : (isLight ? 0.68 : 0.45);
  }

  dispose(): void {
    this.corridorGeo.dispose();
    this.corridorMat.dispose();
    this.cutInGeo.dispose();
    this.cutInMat.dispose();
    this.safeWallMat.dispose();
    this.crashRippleMat.dispose();
    this.scanPlaneMat?.dispose();
    this.targetArcMat?.dispose();
  }
}
