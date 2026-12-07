import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

export type StudioTheme = 'dark' | 'light';

export interface StudioEnvironmentHandle {
  texture: THREE.Texture;
  dispose: () => void;
}

export interface AsphaltTexturePair {
  map: THREE.CanvasTexture;
  lightMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  dispose: () => void;
}

/**
 * Configures WebGLRenderer with ACES Filmic tone mapping and sRGB output.
 */
export function configureStudioRenderer(renderer: THREE.WebGLRenderer): void {
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setScissorTest(false);
  renderer.setClearColor(0x0e1014, 1);
}

/**
 * Generates an offline neutral Studio Softbox IBL cubemap via PMREMGenerator.
 * Calm, neutral-white studio overhead softboxes and perimeter rim strips give
 * metallic paint, wheels, and glazed windows sculpted reflections without cyber tinting.
 */
export function createStudioEnvironment(
  renderer: THREE.WebGLRenderer,
  theme: StudioTheme = 'dark',
): StudioEnvironmentHandle {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const isLight = theme === 'light';
  envScene.background = new THREE.Color(isLight ? 0xd9dee6 : 0x11141a);

  const disposables: Array<{ dispose: () => void }> = [];
  const addPanel = (
    w: number,
    h: number,
    d: number,
    pos: [number, number, number],
    rot: [number, number, number],
    r: number,
    g: number,
    b: number,
  ) => {
    const geo = d > 0 ? new THREE.BoxGeometry(w, h, d) : new THREE.PlaneGeometry(w, h);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(r, g, b),
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.rotation.set(rot[0], rot[1], rot[2]);
    envScene.add(mesh);
    disposables.push(geo, mat);
  };

  const softboxScale = isLight ? 0.80 : 1.0;

  // Dual neutral linear overhead studio strips running parallel to the road axis (Z), capped below bloom threshold
  addPanel(1.4, 0.2, 28, [-2.8, 7.0, 0], [0, 0, 0], 1.12 * softboxScale, 1.14 * softboxScale, 1.18 * softboxScale);
  addPanel(1.4, 0.2, 28, [2.8, 7.0, 0], [0, 0, 0], 1.12 * softboxScale, 1.14 * softboxScale, 1.18 * softboxScale);
  addPanel(3.8, 0.2, 24, [0, 8.8, 0], [0, 0, 0], 0.85 * softboxScale, 0.88 * softboxScale, 0.92 * softboxScale);

  // Neutral silver side horizon bounce cards for sculpted flank creases
  addPanel(26, 2.4, 0, [-11.5, 2.1, 0], [0, Math.PI / 2, 0], 0.95 * softboxScale, 1.00 * softboxScale, 1.08 * softboxScale);
  addPanel(26, 2.4, 0, [11.5, 2.1, 0], [0, -Math.PI / 2, 0], 0.95 * softboxScale, 1.00 * softboxScale, 1.08 * softboxScale);

  // Front soft warm studio key card & rear chase rim card
  addPanel(16, 5.4, 0, [0, 5.0, 14], [0, Math.PI, 0], 1.25 * softboxScale, 1.24 * softboxScale, 1.20 * softboxScale);
  addPanel(17, 3.2, 0, [0, 2.9, -14], [0, 0, 0], 1.12 * softboxScale, 1.15 * softboxScale, 1.20 * softboxScale);

  // Studio floor bounce
  const floorVal = isLight ? 0.55 : 0.06;
  addPanel(42, 42, 0, [0, -2.6, 0], [-Math.PI / 2, 0, 0], floorVal, floorVal * 1.02, floorVal * 1.05);

  const renderTarget = pmrem.fromScene(envScene, 0.036);
  for (const d of disposables) d.dispose();
  pmrem.dispose();

  return {
    texture: renderTarget.texture,
    dispose: () => {
      renderTarget.dispose();
    },
  };
}

class SplitRenderPass extends Pass {
  private readonly leftScene: THREE.Scene;
  private readonly leftCamera: THREE.PerspectiveCamera;
  private readonly rightScene: THREE.Scene;
  private readonly rightCamera: THREE.PerspectiveCamera;
  private cssW = 1280;
  private cssH = 520;

  constructor(
    leftScene: THREE.Scene,
    leftCamera: THREE.PerspectiveCamera,
    rightScene: THREE.Scene,
    rightCamera: THREE.PerspectiveCamera,
  ) {
    super();
    this.leftScene = leftScene;
    this.leftCamera = leftCamera;
    this.rightScene = rightScene;
    this.rightCamera = rightCamera;
    this.needsSwap = false;
  }

  override setSize(width: number, height: number): void {
    this.cssW = Math.max(2, width);
    this.cssH = Math.max(2, height);
  }

  override render(
    renderer: THREE.WebGLRenderer,
    _writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);

    const rtW = this.renderToScreen ? this.cssW : readBuffer.width;
    const rtH = this.renderToScreen ? this.cssH : readBuffer.height;
    const halfW = Math.floor(rtW / 2);
    const rightW = rtW - halfW;

    this.leftCamera.aspect = Math.max(0.4, halfW / Math.max(1, rtH));
    this.leftCamera.updateProjectionMatrix();
    this.rightCamera.aspect = Math.max(0.4, rightW / Math.max(1, rtH));
    this.rightCamera.updateProjectionMatrix();

    renderer.setScissorTest(true);

    renderer.setViewport(0, 0, halfW, rtH);
    renderer.setScissor(0, 0, halfW, rtH);
    renderer.clear(true, true, false);
    renderer.render(this.leftScene, this.leftCamera);

    renderer.setViewport(halfW, 0, rightW, rtH);
    renderer.setScissor(halfW, 0, rightW, rtH);
    renderer.clear(true, true, false);
    renderer.render(this.rightScene, this.rightCamera);

    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, rtW, rtH);
    renderer.autoClear = oldAutoClear;
  }
}

/**
 * Dual-viewport post-processing composer providing crisp selective OLED bloom on brake bars
 * and FSD trajectories while preserving razor-sharp bodywork & automatic fallback on SwiftShader.
 */
export class SplitBloomComposer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly leftScene: THREE.Scene;
  private readonly leftCamera: THREE.PerspectiveCamera;
  private readonly rightScene: THREE.Scene;
  private readonly rightCamera: THREE.PerspectiveCamera;

  private composer: EffectComposer | null = null;
  private splitPass: SplitRenderPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private outputPass: OutputPass | null = null;
  private useComposer = true;
  private width = 1280;
  private height = 520;

  constructor(
    renderer: THREE.WebGLRenderer,
    leftScene: THREE.Scene,
    leftCamera: THREE.PerspectiveCamera,
    rightScene: THREE.Scene,
    rightCamera: THREE.PerspectiveCamera,
  ) {
    this.renderer = renderer;
    this.leftScene = leftScene;
    this.leftCamera = leftCamera;
    this.rightScene = rightScene;
    this.rightCamera = rightCamera;

    try {
      this.composer = new EffectComposer(renderer);
      this.splitPass = new SplitRenderPass(leftScene, leftCamera, rightScene, rightCamera);
      this.bloomPass = new UnrealBloomPass(new THREE.Vector2(640, 260), 0.24, 0.28, 1.22);
      this.outputPass = new OutputPass();

      this.composer.addPass(this.splitPass);
      this.composer.addPass(this.bloomPass);
      this.composer.addPass(this.outputPass);
    } catch {
      this.useComposer = false;
      this.composer = null;
    }
  }

  setTheme(theme: StudioTheme): void {
    if (!this.bloomPass) return;
    if (theme === 'light') {
      this.bloomPass.strength = 0.11;
      this.bloomPass.threshold = 1.32;
      this.renderer.toneMappingExposure = 0.96;
    } else {
      this.bloomPass.strength = 0.24;
      this.bloomPass.threshold = 1.22;
      this.renderer.toneMappingExposure = 1.04;
    }
  }

  setSize(w: number, h: number): void {
    this.width = Math.max(2, w);
    this.height = Math.max(2, h);
    if (this.composer) {
      this.composer.setSize(this.width, this.height);
    }
    if (this.bloomPass) {
      this.bloomPass.resolution.set(Math.max(2, Math.floor(this.width * 0.5)), Math.max(2, Math.floor(this.height * 0.5)));
    }
  }

  render(): void {
    if (this.useComposer && this.composer) {
      try {
        this.composer.render();
        return;
      } catch {
        this.useComposer = false;
      }
    }

    // Fallback direct dual-scissor rendering
    const halfW = Math.floor(this.width / 2);
    const rightW = this.width - halfW;
    this.leftCamera.aspect = Math.max(0.4, halfW / Math.max(1, this.height));
    this.leftCamera.updateProjectionMatrix();
    this.rightCamera.aspect = Math.max(0.4, rightW / Math.max(1, this.height));
    this.rightCamera.updateProjectionMatrix();

    this.renderer.setScissorTest(true);
    this.renderer.setViewport(0, 0, halfW, this.height);
    this.renderer.setScissor(0, 0, halfW, this.height);
    this.renderer.render(this.leftScene, this.leftCamera);

    this.renderer.setViewport(halfW, 0, rightW, this.height);
    this.renderer.setScissor(halfW, 0, rightW, this.height);
    this.renderer.render(this.rightScene, this.rightCamera);
    this.renderer.setScissorTest(false);
  }

  dispose(): void {
    this.bloomPass?.dispose();
    this.outputPass?.dispose();
    this.splitPass?.dispose();
    this.composer?.dispose();
  }
}

/**
 * Generates an elliptical underbody + 4-wheel ambient-occlusion shadow sprite
 * so vehicles sit planted on asphalt cleanly without runtime shadow acne.
 */
export function createContactShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 256, 512);

    const outerGrad = ctx.createRadialGradient(128, 256, 36, 128, 256, 232);
    outerGrad.addColorStop(0.0, 'rgba(3, 4, 7, 0.90)');
    outerGrad.addColorStop(0.54, 'rgba(3, 4, 7, 0.68)');
    outerGrad.addColorStop(0.80, 'rgba(4, 6, 9, 0.24)');
    outerGrad.addColorStop(1.0, 'rgba(4, 6, 9, 0.0)');
    ctx.save();
    ctx.translate(128, 256);
    ctx.scale(0.56, 1.0);
    ctx.translate(-128, -256);
    ctx.fillStyle = outerGrad;
    ctx.fillRect(0, 0, 256, 512);
    ctx.restore();

    const wheelPatches: Array<[number, number]> = [
      [58, 120],
      [198, 120],
      [58, 392],
      [198, 392],
    ];
    for (const [wx, wy] of wheelPatches) {
      const wg = ctx.createRadialGradient(wx, wy, 4, wx, wy, 46);
      wg.addColorStop(0.0, 'rgba(0, 0, 0, 0.92)');
      wg.addColorStop(0.55, 'rgba(2, 3, 5, 0.50)');
      wg.addColorStop(1.0, 'rgba(2, 3, 5, 0.0)');
      ctx.fillStyle = wg;
      ctx.beginPath();
      ctx.arc(wx, wy, 46, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural neutral matte-charcoal fine-aggregate asphalt albedo + roughness maps.
 */
export function createAsphaltTextures(maxAnisotropy = 4): AsphaltTexturePair {
  const size = 512;
  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;

  const actx = albedoCanvas.getContext('2d');
  const rctx = roughCanvas.getContext('2d');

  let seed = 0x51a9d31;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  if (actx && rctx) {
    actx.fillStyle = '#1b1e24';
    actx.fillRect(0, 0, size, size);

    const wearGrad = actx.createLinearGradient(0, 0, size, 0);
    wearGrad.addColorStop(0.0, '#1c1f26');
    wearGrad.addColorStop(0.24, '#181b21');
    wearGrad.addColorStop(0.5, '#1d2027');
    wearGrad.addColorStop(0.76, '#181b21');
    wearGrad.addColorStop(1.0, '#1c1f26');
    actx.fillStyle = wearGrad;
    actx.fillRect(0, 0, size, size);

    const rGrad = rctx.createLinearGradient(0, 0, size, 0);
    rGrad.addColorStop(0.0, 'rgb(228, 228, 228)');
    rGrad.addColorStop(0.24, 'rgb(176, 176, 176)');
    rGrad.addColorStop(0.5, 'rgb(220, 220, 220)');
    rGrad.addColorStop(0.76, 'rgb(176, 176, 176)');
    rGrad.addColorStop(1.0, 'rgb(228, 228, 228)');
    rctx.fillStyle = rGrad;
    rctx.fillRect(0, 0, size, size);

    for (let i = 0; i < 14000; i += 1) {
      const x = nextRand() * size;
      const y = nextRand() * size;
      const v = nextRand();
      const s = v > 0.86 ? 2 : 1;
      const shade = Math.floor(24 + v * 20);
      actx.fillStyle = `rgb(${shade}, ${shade + 2}, ${shade + 5})`;
      actx.fillRect(x, y, s, s);

      const rv = Math.floor(172 + v * 72);
      rctx.fillStyle = `rgb(${rv}, ${rv}, ${rv})`;
      rctx.fillRect(x, y, s, s);
    }
  }

  const map = new THREE.CanvasTexture(albedoCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3, 38);
  map.anisotropy = maxAnisotropy;
  map.needsUpdate = true;

  const lightCanvas = document.createElement('canvas');
  lightCanvas.width = size;
  lightCanvas.height = size;
  const lightCtx = lightCanvas.getContext('2d');
  if (lightCtx) {
    lightCtx.fillStyle = '#8797a5';
    lightCtx.fillRect(0, 0, size, size);
    lightCtx.globalAlpha = 0.35;
    lightCtx.drawImage(albedoCanvas, 0, 0);
  }
  const lightMap = new THREE.CanvasTexture(lightCanvas);
  lightMap.copy(map);
  lightMap.source = new THREE.Source(lightCanvas);
  lightMap.needsUpdate = true;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(3, 38);
  roughnessMap.anisotropy = maxAnisotropy;
  roughnessMap.needsUpdate = true;

  return {
    map,
    lightMap,
    roughnessMap,
    dispose: () => {
      map.dispose();
      lightMap.dispose();
      roughnessMap.dispose();
    },
  };
}

/**
 * Generates a smooth elliptical glow sprite texture for road light pools & lamp bloom.
 */
export function createSoftGlowTexture(r: number, g: number, b: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 96;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 192, 96);
    ctx.save();
    ctx.translate(96, 48);
    ctx.scale(1.0, 0.52);
    const grad = ctx.createRadialGradient(0, 0, 4, 0, 0, 88);
    grad.addColorStop(0.0, `rgba(${r}, ${g}, ${b}, 0.95)`);
    grad.addColorStop(0.36, `rgba(${r}, ${g}, ${b}, 0.45)`);
    grad.addColorStop(0.75, `rgba(${r}, ${g}, ${b}, 0.10)`);
    grad.addColorStop(1.0, `rgba(${r}, ${g}, ${b}, 0.0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, 88, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
