import * as THREE from 'three';

const CORRIDOR_SEGMENTS = 38;
const CUTIN_SEGMENTS = 24;
const LIDAR_RAYS = 180;
const LIDAR_RINGS = 5;
const LIDAR_RING_SLOPES = [-0.018, -0.03, -0.046, -0.068, -0.1];
const LIDAR_SIN = new Float32Array(LIDAR_RAYS);
const LIDAR_COS = new Float32Array(LIDAR_RAYS);
const SCENE_M_PER_M = 0.72;

export interface PerceptionTarget {
  visible: boolean;
  x: number;
  z: number;
  hw: number;
  hl: number;
  h: number;
  distM: number;
  closingMps: number;
  ttcSec: number | null;
  mode: 'track' | 'lost' | 'impact' | 'stopped';
}

export type GroundHaloMode = 'off' | 'respawn' | 'torquecut' | 'fault' | 'surge';

const BASIC_VERT = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const LIGHT_LIDAR = {
  corridor: new THREE.Color().setHex(0x0369a1, THREE.SRGBColorSpace),
  guardrail: new THREE.Color().setHex(0x0f766e, THREE.SRGBColorSpace),
  obstacle: new THREE.Color().setHex(0xea580c, THREE.SRGBColorSpace),
  peripheral: new THREE.Color().setHex(0xd97706, THREE.SRGBColorSpace),
  frozen: new THREE.Color().setHex(0xa72c21, THREE.SRGBColorSpace),
};

function buildCornerBracketGeometry(): THREE.BufferGeometry {
  const pts: number[] = [];
  const L = 0.24;
  for (const sx of [-0.5, 0.5]) {
    for (const sy of [0, 1]) {
      for (const sz of [-0.5, 0.5]) {
        const dx = sx > 0 ? -L : L;
        const dy = sy > 0 ? -L : L;
        const dz = sz > 0 ? -L : L;
        pts.push(sx, sy, sz, sx + dx, sy, sz);
        pts.push(sx, sy, sz, sx, sy + dy, sz);
        pts.push(sx, sy, sz, sx, sy, sz + dz);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  return g;
}
const LIDAR_POINT_COUNT = LIDAR_RAYS * LIDAR_RINGS;

export interface LidarObstacleBox {
  x: number;
  z: number;
  hw: number;
  hl: number;
  h: number;
}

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
  private readonly lidarCloudGeo: THREE.BufferGeometry | null = null;
  private readonly lidarCloudMat: THREE.PointsMaterial | null = null;
  private readonly lidarCloudPoints: THREE.Points | null = null;
  private readonly lidarDotTex: THREE.Texture | null = null;
  private hasInitializedLidarCloud = false;

  // Perception range rings (QNX), tracked-target bracket box + TTC callout (both lanes)
  private readonly rangeRingMesh: THREE.Mesh | null = null;
  private readonly rangeRingMat: THREE.ShaderMaterial | null = null;
  private readonly targetBox: THREE.LineSegments;
  private readonly targetBoxMat: THREE.LineBasicMaterial;
  private readonly ttcSprite: THREE.Sprite;
  private readonly ttcMat: THREE.SpriteMaterial;
  private readonly ttcCanvas: HTMLCanvasElement | null = null;
  private readonly ttcTex: THREE.CanvasTexture | null = null;
  private lastTtcKey = '';
  private lastTtcMode: PerceptionTarget['mode'] | '' = '';
  private lastTtcDrawAt = 0;

  // QNX emerald containment corridor walls, Monolithic crash shockwave + fault light, ground halo
  private readonly containWalls: THREE.Mesh[] = [];
  private readonly containMat: THREE.ShaderMaterial;
  private readonly shockMesh: THREE.Mesh;
  private readonly shockMat: THREE.ShaderMaterial;
  private readonly faultLight: THREE.PointLight;
  private readonly haloMesh: THREE.Mesh;
  private readonly haloMat: THREE.ShaderMaterial;
  private haloStart = -10;
  private lastHaloMode: GroundHaloMode = 'off';

  private static createRoundDotTexture(): THREE.CanvasTexture | null {
    if (typeof document === 'undefined') return null;
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    const grad = ctx.createRadialGradient(16, 16, 2, 16, 16, 15);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.65, 'rgba(255,255,255,0.92)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 32, 32);
    const tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    return tex;
  }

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
        uLight: { value: 0.0 },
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
        uniform float uLight;

        void main() {
          float distCenter = abs(vUv.x - 0.5) * 2.0;
          float body = exp(-distCenter * distCenter * 2.4) * mix(0.34, 0.22, uLight);
          float rail = smoothstep(mix(0.86, 0.80, uLight), 0.93, distCenter) * (1.0 - smoothstep(0.97, 1.0, distCenter));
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
            vec2 p = vec2(vPos.x, 15.68 - vPos.y);
            float r = length(p);
            float forwardMask = smoothstep(-0.2, 0.35, p.y / max(1.0, r));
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

      // 6. 180-ray x 3-ring Zero-Copy SHM LiDAR Point Cloud (single draw call)
      this.lidarCloudGeo = new THREE.BufferGeometry();
      const cloudPos = new Float32Array(LIDAR_POINT_COUNT * 3);
      const cloudCol = new Float32Array(LIDAR_POINT_COUNT * 3);
      this.lidarCloudGeo.setAttribute('position', new THREE.BufferAttribute(cloudPos, 3));
      this.lidarCloudGeo.setAttribute('color', new THREE.BufferAttribute(cloudCol, 3));
      this.lidarDotTex = FsdOverlays.createRoundDotTexture();
      this.lidarCloudMat = new THREE.PointsMaterial({
        size: 0.17,
        map: this.lidarDotTex ?? undefined,
        alphaTest: 0.14,
        vertexColors: true,
        transparent: true,
        opacity: 0.88,
        sizeAttenuation: true,
        depthWrite: false,
      });
      this.lidarCloudPoints = new THREE.Points(this.lidarCloudGeo, this.lidarCloudMat);
      this.lidarCloudPoints.frustumCulled = false;
      scene.add(this.lidarCloudPoints);

      // 7. Subtle perception range rings every 10 m (forward hemisphere, fades with range)
      this.rangeRingMat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(0x2dd4bf) },
          uOpacity: { value: 0.32 },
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
          uniform float uOpacity;
          void main() {
            float r = length(vPos);
            float dM = (r - 2.06) / ${SCENE_M_PER_M.toFixed(2)};
            float m = mod(dM, 10.0);
            float near = min(m, 10.0 - m);
            float ring = 1.0 - smoothstep(0.10, 0.34, near);
            float inRange = smoothstep(4.0, 8.0, dM) * (1.0 - smoothstep(38.0, 46.0, dM));
            float forward = smoothstep(-1.5, 3.0, -vPos.y);
            float a = ring * inRange * forward * uOpacity;
            gl_FragColor = vec4(uColor, a);
          }
        `,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      this.rangeRingMesh = new THREE.Mesh(new THREE.PlaneGeometry(70, 70), this.rangeRingMat);
      this.rangeRingMesh.rotation.x = -Math.PI / 2;
      this.rangeRingMesh.position.set(0, 0.012, 0.32);
      scene.add(this.rangeRingMesh);
    }

    // 8. Tracked-target corner-bracket bounding box + TTC callout sprite
    this.targetBoxMat = new THREE.LineBasicMaterial({ color: 0x2dd4bf, transparent: true, opacity: 0.95, depthTest: false, toneMapped: false, fog: false });
    this.targetBox = new THREE.LineSegments(buildCornerBracketGeometry(), this.targetBoxMat);
    this.targetBox.renderOrder = 6;
    this.targetBox.visible = false;
    scene.add(this.targetBox);
    if (typeof document !== 'undefined') {
      this.ttcCanvas = document.createElement('canvas');
      this.ttcCanvas.width = 512;
      this.ttcCanvas.height = 132;
      this.ttcTex = new THREE.CanvasTexture(this.ttcCanvas);
      this.ttcTex.colorSpace = THREE.SRGBColorSpace;
      this.ttcTex.anisotropy = 4;
    }
    // Constant screen-size callout (readable at any range)
    this.ttcMat = new THREE.SpriteMaterial({
      map: this.ttcTex ?? undefined,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      sizeAttenuation: false,
      toneMapped: false,
      fog: false,
    });
    this.ttcSprite = new THREE.Sprite(this.ttcMat);
    this.ttcSprite.scale.set(0.3, 0.0775, 1);
    this.ttcSprite.center.set(0.5, 0.0);
    this.ttcSprite.renderOrder = 7;
    this.ttcSprite.visible = false;
    scene.add(this.ttcSprite);

    // 9. Emerald-cyan containment corridor walls (QNX safe stop envelope)
    this.containMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0x10b981) },
        uEdge: { value: new THREE.Color(0x67e8f9) },
        uOpacity: { value: 0.0 },
        uTime: { value: 0.0 },
      },
      vertexShader: BASIC_VERT,
      fragmentShader: `
        varying vec2 vUv;
        uniform vec3 uColor;
        uniform vec3 uEdge;
        uniform float uOpacity;
        uniform float uTime;
        void main() {
          float up = pow(1.0 - vUv.y, 1.8);
          float base = smoothstep(0.12, 0.0, vUv.y);
          float ends = smoothstep(0.0, 0.08, vUv.x) * (1.0 - smoothstep(0.9, 1.0, vUv.x));
          float scan = 0.75 + 0.25 * sin(vUv.x * 40.0 - uTime * 5.0);
          vec3 col = mix(uColor, uEdge, base);
          float a = (up * 0.32 * scan + base * 0.75) * ends * uOpacity;
          gl_FragColor = vec4(col, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    for (let i = 0; i < 2; i += 1) {
      const wall = new THREE.Mesh(new THREE.PlaneGeometry(1, 0.62), this.containMat);
      wall.rotation.y = Math.PI / 2;
      wall.visible = false;
      scene.add(wall);
      this.containWalls.push(wall);
    }

    // 10. Monolithic crash shockwave (expanding crimson cylinder) + red fault light
    this.shockMat = new THREE.ShaderMaterial({
      uniforms: { uOpacity: { value: 0.0 }, uLife: { value: 0.0 } },
      vertexShader: BASIC_VERT,
      fragmentShader: `
        varying vec2 vUv;
        uniform float uOpacity;
        uniform float uLife;
        void main() {
          float fadeUp = pow(1.0 - vUv.y, 2.2);
          float band = 0.65 + 0.35 * sin(vUv.x * 62.83);
          float a = fadeUp * band * (1.0 - uLife) * uOpacity;
          gl_FragColor = vec4(1.0, 0.22 + 0.25 * (1.0 - vUv.y), 0.18, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.shockMesh = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1.5, 48, 1, true), this.shockMat);
    this.shockMesh.position.set(0, 0.75, 2.6);
    this.shockMesh.visible = false;
    scene.add(this.shockMesh);
    this.faultLight = new THREE.PointLight(0xff2a2a, 0, 14, 1.6);
    this.faultLight.position.set(0, 1.6, 3.2);
    scene.add(this.faultLight);

    // 11. Ground halo under ego: respawn (cyan pulse), torque-cut (amber dashes), fault (red), surge (red dashes)
    this.haloMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0x22d3ee) },
        uOpacity: { value: 0.0 },
        uTime: { value: 0.0 },
        uExpand: { value: 0.0 },
        uDash: { value: 0.0 },
      },
      vertexShader: BASIC_VERT,
      fragmentShader: `
        varying vec2 vUv;
        uniform vec3 uColor;
        uniform float uOpacity;
        uniform float uTime;
        uniform float uExpand;
        uniform float uDash;
        void main() {
          vec2 p = (vUv - 0.5) * 2.0;
          float r = length(p);
          float radius = mix(0.66, 0.97, uExpand);
          float ring = smoothstep(0.035, 0.0, abs(r - radius));
          float glow = exp(-abs(r - radius) * 18.0) * 0.35;
          float ang = atan(p.y, p.x);
          float dash = mix(1.0, step(0.45, fract(ang * 3.183 + uTime * 0.8)), uDash);
          float a = (ring * dash + glow) * uOpacity * (1.0 - uExpand * 0.85);
          gl_FragColor = vec4(uColor, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.haloMesh = new THREE.Mesh(new THREE.PlaneGeometry(5.2, 8.4), this.haloMat);
    this.haloMesh.rotation.x = -Math.PI / 2;
    this.haloMesh.position.set(0, 0.03, 0.0);
    this.haloMesh.visible = false;
    scene.add(this.haloMesh);
  }

  /** Draw the TTC callout once per distinct (rounded) value — never per frame. */
  private drawTtcLabel(t: PerceptionTarget): void {
    if (!this.ttcCanvas || !this.ttcTex) return;
    const isLight = this.theme === 'light';
    const ttcTxt = t.mode === 'lost' ? 'NO PERCEPTION' : t.mode === 'impact' ? 'IMPACT' : t.mode === 'stopped' ? 'HELD · 0 m/s' : t.ttcSec === null ? 'TTC ∞' : `TTC ${t.ttcSec.toFixed(1)} s`;
    const key = `${this.theme}|${t.mode}|${t.distM.toFixed(1)}|${ttcTxt}|${t.closingMps.toFixed(1)}`;
    if (key === this.lastTtcKey) return;
    const now = performance.now();
    const forceDraw = this.lastTtcKey === '' || t.mode !== this.lastTtcMode;
    if (!forceDraw && now - this.lastTtcDrawAt < 100) return;
    this.lastTtcDrawAt = now;
    this.lastTtcKey = key;
    this.lastTtcMode = t.mode;
    const ctx = this.ttcCanvas.getContext('2d');
    if (!ctx) return;
    const sev =
      t.mode === 'lost' || t.mode === 'impact' ? 'crit' : t.mode === 'stopped' ? 'ok' : t.ttcSec !== null && t.ttcSec < 2.0 ? 'crit' : t.ttcSec !== null && t.ttcSec < 4.0 ? 'warn' : 'ok';
    const accent = sev === 'crit' ? '#f87171' : sev === 'warn' ? '#fbbf24' : '#2dd4bf';
    const accentLightBorder = sev === 'crit' ? '#ef4444' : sev === 'warn' ? '#f59e0b' : '#14b8a6';
    const accentLightText = sev === 'crit' ? '#fca5a5' : sev === 'warn' ? '#fde047' : '#5eead4';
    const boxLightHex = sev === 'crit' ? '#b91c1c' : sev === 'warn' ? '#b45309' : '#0f766e';
    ctx.clearRect(0, 0, 512, 132);
    const r = 22;
    ctx.beginPath();
    ctx.moveTo(r, 5);
    ctx.arcTo(507, 5, 507, 118, r);
    ctx.arcTo(507, 118, 5, 118, r);
    ctx.arcTo(5, 118, 5, 5, r);
    ctx.arcTo(5, 5, 507, 5, r);
    ctx.closePath();
    // High-contrast dark-slate pill in Light mode (>= 9:1 contrast against bright studio sky)
    ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.96)' : 'rgba(10, 14, 20, 0.86)';
    ctx.fill();
    ctx.lineWidth = isLight ? 5 : 4;
    ctx.strokeStyle = isLight ? accentLightBorder : accent;
    ctx.stroke();
    ctx.fillStyle = isLight ? accentLightText : accent;
    ctx.font = '700 44px "JetBrains Mono", ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillText(ttcTxt, 24, 42);
    ctx.fillStyle = isLight ? '#f1f5f9' : '#cbd5e1';
    ctx.font = '600 30px "JetBrains Mono", ui-monospace, Menlo, monospace';
    const closing = t.closingMps > 0.05 ? `closing ${t.closingMps.toFixed(1)} m/s` : 'opening';
    ctx.fillText(`${t.distM.toFixed(1)} m · ${closing}`, 24, 88);
    this.ttcTex.needsUpdate = true;
    this.targetBoxMat.color.set(isLight ? boxLightHex : accent);
  }

  updatePerceptionTarget(t: PerceptionTarget, showCallout = true, xrayOpen = false): void {
    this.targetBox.visible = t.visible;
    this.ttcSprite.visible = t.visible && showCallout;
    if (!t.visible) return;
    this.targetBox.position.set(t.x, 0.02, t.z);
    this.targetBox.scale.set(t.hw * 2 + 0.24, t.h + 0.12, t.hl * 2 + 0.24);
    this.targetBoxMat.opacity = t.mode === 'lost' ? 0.55 : 0.95;
    if (xrayOpen) {
      this.ttcSprite.position.set(t.x, Math.max(1.02, t.h - 0.46), t.z - t.hl * 0.6);
      this.ttcSprite.scale.set(0.24, 0.062, 1);
    } else {
      this.ttcSprite.position.set(t.x, t.h + 0.35, t.z - t.hl * 0.6);
      this.ttcSprite.scale.set(0.30, 0.0775, 1);
    }
    this.drawTtcLabel(t);
  }

  hideAll(): void {
    this.safeBarMat.opacity = 0;
    this.safeWallMat.uniforms.uOpacity.value = 0;
    this.cutInMesh.visible = false;
    this.crashRippleMesh.visible = false;
    if (this.scanPlaneMesh) this.scanPlaneMesh.visible = false;
    if (this.targetArcMesh) this.targetArcMesh.visible = false;
    if (this.lidarCloudPoints) this.lidarCloudPoints.visible = false;
    if (this.rangeRingMesh) this.rangeRingMesh.visible = false;
    this.targetBox.visible = false;
    this.ttcSprite.visible = false;
    for (const wall of this.containWalls) wall.visible = false;
    this.shockMesh.visible = false;
    this.faultLight.intensity = 0;
    this.haloMesh.visible = false;
  }

  updateContainment(active: boolean, egoX: number, lengthZ: number, nowSec: number, watchdog: boolean): void {
    const isLight = this.theme === 'light';
    const show = this.isQnx && active;
    for (let i = 0; i < this.containWalls.length; i += 1) {
      const w = this.containWalls[i];
      w.visible = show;
      if (!show) continue;
      const len = Math.max(0.6, lengthZ);
      w.scale.set(len, 1, 1);
      w.position.set(egoX + (i === 0 ? -1.06 : 1.06), 0.31, 2.38 + len / 2);
    }
    if (!show) {
      this.containMat.uniforms.uOpacity.value = 0;
      return;
    }
    this.containMat.uniforms.uColor.value.setHex(watchdog ? (isLight ? 0xb45309 : 0xf59e0b) : isLight ? 0x047857 : 0x10b981);
    this.containMat.uniforms.uEdge.value.setHex(watchdog ? (isLight ? 0xd97706 : 0xfde68a) : isLight ? 0x0e7490 : 0x67e8f9);
    this.containMat.uniforms.uOpacity.value = isLight ? 0.85 : 0.75;
    this.containMat.uniforms.uTime.value = nowSec;
  }

  updateShockwave(collided: boolean, faulted: boolean, nowSec: number, egoX = 0): void {
    const isLight = this.theme === 'light';
    this.shockMesh.position.x = egoX;
    this.faultLight.position.x = egoX;
    if (collided) {
      const life = (nowSec * 0.8) % 1;
      const rad = 0.8 + life * 6.2;
      this.shockMesh.visible = true;
      this.shockMesh.scale.set(rad, 1, rad * 0.8);
      this.shockMat.uniforms.uLife.value = life;
      this.shockMat.uniforms.uOpacity.value = isLight ? 0.75 : 0.95;
      this.faultLight.intensity = (isLight ? 2.5 : 5.5) * (0.6 + 0.4 * Math.abs(Math.sin(nowSec * 7)));
    } else {
      this.shockMesh.visible = false;
      this.shockMat.uniforms.uOpacity.value = 0;
      this.faultLight.intensity = faulted && !this.isQnx ? (isLight ? 1.2 : 2.6) * (0.55 + 0.45 * Math.abs(Math.sin(nowSec * 5))) : 0;
    }
  }

  updateGroundHalo(mode: GroundHaloMode, egoX: number, nowSec: number): void {
    const isLight = this.theme === 'light';
    if (mode !== this.lastHaloMode) {
      if (mode === 'respawn') this.haloStart = nowSec;
      this.lastHaloMode = mode;
    }
    this.haloMesh.visible = mode !== 'off';
    if (mode === 'off') return;
    this.haloMesh.position.x = egoX;
    const u = this.haloMat.uniforms;
    u.uTime.value = nowSec;
    if (mode === 'respawn') {
      u.uColor.value.setHex(isLight ? 0x0e7490 : 0x22d3ee);
      u.uExpand.value = ((nowSec - this.haloStart) * 0.9) % 1;
      u.uDash.value = 0;
      u.uOpacity.value = isLight ? 1.0 : 0.95;
    } else if (mode === 'torquecut') {
      u.uColor.value.setHex(isLight ? 0xb45309 : 0xfbbf24);
      u.uExpand.value = 0.0;
      u.uDash.value = 1;
      u.uOpacity.value = isLight ? 0.95 : 0.85;
    } else {
      u.uColor.value.setHex(isLight ? 0xb91c1c : 0xef4444);
      u.uExpand.value = mode === 'fault' ? 0.12 * (0.5 + 0.5 * Math.sin(nowSec * 6)) : 0;
      u.uDash.value = mode === 'surge' ? 1 : 0;
      u.uOpacity.value = isLight ? 0.95 : 0.9;
    }
  }

  updateRangeRings(visible: boolean, egoX: number): void {
    if (!this.rangeRingMesh || !this.rangeRingMat) return;
    this.rangeRingMesh.visible = visible;
    if (!visible) return;
    this.rangeRingMesh.position.x = egoX;
    const isLight = this.theme === 'light';
    this.rangeRingMat.uniforms.uColor.value.setHex(isLight ? 0x0b5d56 : 0x2dd4bf);
    this.rangeRingMat.uniforms.uOpacity.value = isLight ? 0.68 : 0.24;
  }

  setTheme(theme: 'dark' | 'light'): void {
    this.theme = theme;
    this.lastTtcKey = '';
    this.lastTtcMode = '';
    this.lastTtcDrawAt = 0;
    this.corridorMat.uniforms.uLight.value = theme === 'light' ? 1 : 0;
    if (this.lidarCloudMat) {
      this.lidarCloudMat.size = theme === 'light' ? 0.38 : 0.18;
      this.lidarCloudMat.fog = theme !== 'light';
      this.lidarCloudMat.toneMapped = theme !== 'light';
      this.lidarCloudMat.needsUpdate = true;
    }
    const blend = theme === 'light' ? THREE.NormalBlending : THREE.AdditiveBlending;
    for (const m of [
      this.corridorMat,
      this.safeWallMat,
      this.cutInMat,
      this.crashRippleMat,
      this.scanPlaneMat,
      this.targetArcMat,
      this.rangeRingMat,
      this.containMat,
      this.shockMat,
      this.haloMat,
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
    egoLaneX = 0,
  ): void {
    const lengthZ = Math.max(0.45, Math.min(24.5, distM * 0.72 - 0.16));
    // Smoothly taper ribbon slightly narrower ahead (0.90m at bumper -> 0.76m near target)
    const baseHalfW = 0.90;
    const posAttr = this.corridorGeo.getAttribute('position') as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;

    for (let i = 0; i <= CORRIDOR_SEGMENTS; i += 1) {
      const t = i / CORRIDOR_SEGMENTS;
      const z = 2.38 + t * lengthZ;
      const cx = egoLaneX + Math.sin(steerRad * 1.6) * (t * t) * 4.6;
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
    let mainHex = this.isQnx ? (isLight ? 0x0d7a70 : 0x14b8a6) : (isLight ? 0x1d4ed8 : 0x60a5fa);
    let edgeHex = this.isQnx ? (isLight ? 0x0f9f92 : 0x5eead4) : (isLight ? 0x2563eb : 0x93c5fd);
    let opacity = isLight ? 0.92 : 0.68;

    if (collided || !alive || (!this.isQnx && brakePct === 0 && distM < 32)) {
      mainHex = isLight ? 0xb91c1c : 0xef4444;
      edgeHex = isLight ? 0x991b1b : 0xfca5a5;
      opacity = collided ? (isLight ? 0.68 : 0.36) : isLight ? 0.92 : 0.78;
    } else if (watchdogTripped) {
      mainHex = isLight ? 0xb45309 : 0xf59e0b;
      edgeHex = isLight ? 0x92400e : 0xfde68a;
      opacity = isLight ? 0.94 : 0.88;
    } else if (brakePct >= 80) {
      mainHex = isLight ? 0x0d7a70 : 0x14b8a6;
      edgeHex = isLight ? 0x0f9f92 : 0x99f6e4;
      opacity = isLight ? 0.95 : 0.84;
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
      this.safeBarMesh.position.set(egoLaneX, 0.028, stopZ);
      this.safeBarMat.color.setHex(stopColorHex);
      this.safeBarMat.opacity = 0.90;

      this.safeWallMesh.position.set(egoLaneX, 0.25, stopZ);
      this.safeWallMat.uniforms.uColor.value.setHex(stopColorHex);
      this.safeWallMat.uniforms.uOpacity.value = watchdogTripped ? 0.50 : 0.42;
    } else {
      this.safeBarMat.opacity = 0;
      this.safeWallMat.uniforms.uOpacity.value = 0;
    }
  }

  updateCutInRibbon(hazard: boolean, cutInProgress: number, hazardZ: number, nowSec: number): void {
    if (hazard && cutInProgress < 0.99) {
      const attr = this.cutInGeo.getAttribute('position') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      const widthHalf = 0.22;
      for (let i = 0; i <= CUTIN_SEGMENTS; i += 1) {
        const u = i / CUTIN_SEGMENTS;
        const mergeU = u * u * (3 - 2 * u);
        const cx = -3.8 * (1.0 - mergeU);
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
      const fadeOut = Math.max(0, 0.82 * (1 - cutInProgress * 0.72));
      this.cutInMat.uniforms.uOpacity.value = fadeOut;
      this.cutInMat.uniforms.uTime.value = nowSec;
      this.cutInMesh.visible = fadeOut > 0.01;
    } else {
      this.cutInMat.uniforms.uOpacity.value = 0;
      this.cutInMesh.visible = false;
    }
  }

  updateCrashRipple(collided: boolean, nowSec: number, egoX = 0): void {
    this.crashRippleMesh.visible = collided;
    this.crashRippleMesh.position.x = egoX;
    this.crashRippleMat.uniforms.uOpacity.value = collided ? 0.86 : 0.0;
    this.crashRippleMat.uniforms.uTime.value = nowSec;
  }

  updatePerceptionRipples(
    lidarAlive: boolean,
    hazardX: number,
    hazardZ: number,
    nowSec: number,
    respawnFlash: number,
    egoX = 0,
  ): void {
    if (!this.scanPlaneMesh || !this.scanPlaneMat || !this.targetArcMesh || !this.targetArcMat) return;
    this.scanPlaneMesh.position.x = egoX;
    this.scanPlaneMesh.visible = lidarAlive;
    this.targetArcMesh.visible = lidarAlive;
    if (!lidarAlive) return;

    const flash = respawnFlash > 0.05;
    const isLight = this.theme === 'light';
    const baseTeal = isLight ? 0x0b5d56 : 0x14b8a6;
    const brightTeal = isLight ? 0x0d7a70 : 0x2dd4bf;
    const flashHex = isLight ? 0xb45309 : 0xf59e0b;
    this.scanPlaneMat.uniforms.uPhase.value = nowSec * 0.48;
    this.scanPlaneMat.uniforms.uOpacity.value = flash ? 0.82 : (isLight ? 0.80 : 0.46);
    this.scanPlaneMat.uniforms.uColor.value.setHex(flash ? flashHex : baseTeal);

    this.targetArcMesh.position.set(hazardX, 0.82, hazardZ - 2.45);
    this.targetArcMat.uniforms.uColor.value.setHex(flash ? flashHex : brightTeal);
    this.targetArcMat.uniforms.uOpacity.value = flash ? 0.90 : (isLight ? 0.84 : 0.45);
  }

  updateLidarPointCloud(
    visible: boolean,
    lidarAlive: boolean,
    egoX: number,
    obstacles: LidarObstacleBox[],
    nowSec: number,
  ): void {
    if (!this.lidarCloudGeo || !this.lidarCloudMat || !this.lidarCloudPoints) return;
    this.lidarCloudPoints.visible = visible;
    if (!visible) return;

    const colAttr = this.lidarCloudGeo.getAttribute('color') as THREE.BufferAttribute;
    const colArr = colAttr.array as Float32Array;
    const isLight = this.theme === 'light';
    if (!lidarAlive && this.hasInitializedLidarCloud) {
      // Freeze point positions on SIGKILL while pulsing crimson-amber alert hue
      this.lidarCloudMat.opacity = (isLight ? 0.62 : 0.45) + 0.3 * Math.abs(Math.sin(nowSec * 6.0));
      for (let i = 0; i < LIDAR_POINT_COUNT; i += 1) {
        if (isLight) LIGHT_LIDAR.frozen.toArray(colArr, i * 3);
        else {
          colArr[i * 3] = 0.94;
          colArr[i * 3 + 1] = 0.28;
          colArr[i * 3 + 2] = 0.24;
        }
      }
      colAttr.needsUpdate = true;
      return;
    }

    this.hasInitializedLidarCloud = true;
    this.lidarCloudMat.opacity = !lidarAlive
      ? 0.45 + 0.35 * Math.abs(Math.sin(nowSec * 6.0))
      : this.theme === 'light'
        ? 0.98
        : 0.86;
    const posAttr = this.lidarCloudGeo.getAttribute('position') as THREE.BufferAttribute;
    const posArr = posAttr.array as Float32Array;
    const ox = egoX;
    const oy = 1.56;
    const oz = 0.32;
    const maxRange = 64.0;
    const ringSlopes = LIDAR_RING_SLOPES;
    const sweepSpin = nowSec * 1.4;
    for (let r = 0; r < LIDAR_RAYS; r += 1) {
      const theta = ((r / LIDAR_RAYS) * Math.PI * 2 + sweepSpin) % (Math.PI * 2);
      LIDAR_COS[r] = Math.cos(theta);
      LIDAR_SIN[r] = Math.sin(theta);
    }

    let ptIdx = 0;
    for (let ring = 0; ring < LIDAR_RINGS; ring += 1) {
      const dySlope = ringSlopes[ring];
      for (let r = 0; r < LIDAR_RAYS; r += 1) {
        const dx = LIDAR_SIN[r];
        const dz = LIDAR_COS[r];

        let bestT = maxRange;
        let hitKind = 0; // 0=sky/far, 1=ground, 2=rail, 3=vehicle/hazard

        // Ground intersection y = 0.04
        if (dySlope < -0.001) {
          const tg = (0.04 - oy) / dySlope;
          if (tg > 2.0 && tg < bestT) {
            bestT = tg;
            hitKind = 1;
          }
        }

        // Guardrail intersections |x| = 5.70 (aligned to outer road edges)
        if (Math.abs(dx) > 0.05) {
          const rx = dx > 0 ? 5.7 : -5.7;
          const tr = (rx - ox) / dx;
          const hy = oy + tr * dySlope;
          if (tr > 2.0 && tr < bestT && hy >= 0.04 && hy <= 1.55) {
            bestT = tr;
            hitKind = 2;
          }
        }

        // Dynamic AABB vehicle & road hazard intersections
        for (let k = 0; k < obstacles.length; k += 1) {
          const ob = obstacles[k];
          const minX = ob.x - ob.hw;
          const maxX = ob.x + ob.hw;
          const minZ = ob.z - ob.hl;
          const maxZ = ob.z + ob.hl;

          const invDx = Math.abs(dx) > 1e-5 ? 1 / dx : 1e5;
          const invDz = Math.abs(dz) > 1e-5 ? 1 / dz : 1e5;
          const tx1 = (minX - ox) * invDx;
          const tx2 = (maxX - ox) * invDx;
          const tz1 = (minZ - oz) * invDz;
          const tz2 = (maxZ - oz) * invDz;

          const tNear = Math.max(Math.min(tx1, tx2), Math.min(tz1, tz2));
          const tFar = Math.min(Math.max(tx1, tx2), Math.max(tz1, tz2));
          if (tFar >= tNear && tNear > 1.8 && tNear < bestT) {
            const hy = oy + tNear * dySlope;
            if (hy >= 0.0 && hy <= ob.h) {
              bestT = tNear;
              hitKind = 3;
            }
          }
        }

        const hx = ox + dx * bestT;
        const hy = Math.max(0.05, oy + dySlope * bestT);
        const hz = oz + dz * bestT;
        posArr[ptIdx * 3 + 0] = hx;
        posArr[ptIdx * 3 + 1] = hy;
        posArr[ptIdx * 3 + 2] = hz;

        if (isLight) {
          // Separate the lower rings at the shoulder from the upper guardrail returns.
          const peripheral = Math.abs(hx) > 3.9 && (hitKind !== 2 || ring >= 3);
          let color = LIGHT_LIDAR.corridor;
          if (!lidarAlive) color = LIGHT_LIDAR.frozen;
          else if (hitKind === 3) color = LIGHT_LIDAR.obstacle;
          else if (peripheral) color = LIGHT_LIDAR.peripheral;
          else if (hitKind === 2) color = LIGHT_LIDAR.guardrail;
          color.toArray(colArr, ptIdx * 3);
        } else if (!lidarAlive) {
          colArr[ptIdx * 3] = 0.94;
          colArr[ptIdx * 3 + 1] = 0.28;
          colArr[ptIdx * 3 + 2] = 0.24;
        } else if (hitKind === 3) {
          colArr[ptIdx * 3] = bestT < 18 ? 0.98 : 0.22;
          colArr[ptIdx * 3 + 1] = bestT < 18 ? 0.42 : 0.95;
          colArr[ptIdx * 3 + 2] = bestT < 18 ? 0.16 : 0.85;
        } else if (hitKind === 2) {
          colArr[ptIdx * 3] = 0.28;
          colArr[ptIdx * 3 + 1] = 0.65;
          colArr[ptIdx * 3 + 2] = 0.94;
        } else {
          const k = Math.max(0, 1 - bestT / maxRange);
          colArr[ptIdx * 3] = 0.05 + 0.10 * k;
          colArr[ptIdx * 3 + 1] = 0.42 + 0.40 * k;
          colArr[ptIdx * 3 + 2] = 0.44 + 0.34 * k;
        }
        ptIdx += 1;
      }
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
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
    this.lidarCloudGeo?.dispose();
    this.lidarCloudMat?.dispose();
    this.lidarDotTex?.dispose();
    this.rangeRingMat?.dispose();
    this.targetBox.geometry.dispose();
    this.targetBoxMat.dispose();
    this.ttcMat.dispose();
    this.ttcTex?.dispose();
    this.containMat.dispose();
    this.shockMat.dispose();
    this.haloMat.dispose();
  }
}
