import * as THREE from 'three';

export interface StudioEnvironmentHandle {
  texture: THREE.Texture;
  dispose: () => void;
}

export interface AsphaltTexturePair {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  dispose: () => void;
}

/**
 * Configures WebGLRenderer with filmic tone mapping and sRGB output calibration
 * tuned for metallic paint, tinted automotive glass, and emissive LED arrays.
 */
export function configureStudioRenderer(renderer: THREE.WebGLRenderer): void {
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.24;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setScissorTest(true);
  renderer.setClearColor(0x070c14, 1);
}

/**
 * Generates an offline procedural Studio Softbox IBL cubemap using PMREMGenerator.
 * Linear overhead softboxes + horizon rim cards carve crisp specular creases along
 * compound-curvature fenders, roofs, and panoramic glass without any network fetch.
 */
export function createStudioEnvironment(renderer: THREE.WebGLRenderer): StudioEnvironmentHandle {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x09111d);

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

  // Dual overhead studio light strips running parallel to the road axis (Z)
  addPanel(1.35, 0.25, 28, [-2.9, 6.9, 0], [0, 0, 0], 3.3, 3.6, 4.1);
  addPanel(1.35, 0.25, 28, [2.9, 6.9, 0], [0, 0, 0], 3.3, 3.6, 4.1);
  // Subtle top zenith fill band for panoramic roof sheen
  addPanel(3.4, 0.2, 24, [0, 8.6, 0], [0, 0, 0], 1.15, 1.45, 1.9);

  // Side horizon bounce cards giving unmistakable lower-door & haunch highlights
  addPanel(26, 2.2, 0, [-11.5, 2.1, 0], [0, Math.PI / 2, 0], 1.1, 1.75, 2.45);
  addPanel(26, 2.2, 0, [11.5, 2.1, 0], [0, -Math.PI / 2, 0], 1.45, 1.75, 2.15);

  // Front key softbox (for front hood & 3/4 front inspect views)
  addPanel(15, 5.2, 0, [0, 5.0, 14], [0, Math.PI, 0], 2.35, 2.3, 2.25);

  // Rear chase rim light bar (catches fastback ducktail, rear glass & SUV hatch)
  addPanel(17, 3.2, 0, [0, 2.9, -14], [0, 0, 0], 1.65, 2.0, 2.55);

  // Deep studio floor bounce card for crisp dark rocker contrast
  addPanel(40, 40, 0, [0, -2.6, 0], [-Math.PI / 2, 0, 0], 0.04, 0.06, 0.09);

  const renderTarget = pmrem.fromScene(envScene, 0.032);
  for (const d of disposables) d.dispose();
  pmrem.dispose();

  return {
    texture: renderTarget.texture,
    dispose: () => {
      renderTarget.dispose();
    },
  };
}

/**
 * Generates an elliptical underbody + 4-wheel ambient-occlusion shadow sprite
 * so vehicles sit planted heavily on asphalt without expensive runtime shadow passes.
 */
export function createContactShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 256, 512);

    // Outer ambient skirt falloff
    const outerGrad = ctx.createRadialGradient(128, 256, 36, 128, 256, 232);
    outerGrad.addColorStop(0.0, 'rgba(2, 5, 10, 0.90)');
    outerGrad.addColorStop(0.52, 'rgba(2, 5, 10, 0.72)');
    outerGrad.addColorStop(0.78, 'rgba(3, 7, 13, 0.30)');
    outerGrad.addColorStop(1.0, 'rgba(3, 7, 13, 0.0)');
    ctx.save();
    ctx.translate(128, 256);
    ctx.scale(0.56, 1.0);
    ctx.translate(-128, -256);
    ctx.fillStyle = outerGrad;
    ctx.fillRect(0, 0, 256, 512);
    ctx.restore();

    // Extra dense tire contact patches near front & rear axles
    const wheelPatches: Array<[number, number]> = [
      [56, 118],
      [200, 118],
      [56, 392],
      [200, 392],
    ];
    for (const [wx, wy] of wheelPatches) {
      const wg = ctx.createRadialGradient(wx, wy, 4, wx, wy, 44);
      wg.addColorStop(0.0, 'rgba(0, 0, 0, 0.94)');
      wg.addColorStop(0.55, 'rgba(1, 3, 7, 0.55)');
      wg.addColorStop(1.0, 'rgba(1, 3, 7, 0.0)');
      ctx.fillStyle = wg;
      ctx.beginPath();
      ctx.arc(wx, wy, 44, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural micro-grain asphalt albedo + calibrated tire-track roughness maps.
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

  // Deterministic LCG PRNG for crisp aggregate grain
  let seed = 0x51a9d31;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  if (actx && rctx) {
    actx.fillStyle = '#121a26';
    actx.fillRect(0, 0, size, size);

    // Subtle dark longitudinal wheel wear polish bands
    const wearGrad = actx.createLinearGradient(0, 0, size, 0);
    wearGrad.addColorStop(0.0, '#121a26');
    wearGrad.addColorStop(0.24, '#0f1722');
    wearGrad.addColorStop(0.5, '#131d2a');
    wearGrad.addColorStop(0.76, '#0f1722');
    wearGrad.addColorStop(1.0, '#121a26');
    actx.fillStyle = wearGrad;
    actx.fillRect(0, 0, size, size);

    // Base roughness canvas (bright = rough, dark = subtle wet-sheen tire track polish)
    const rGrad = rctx.createLinearGradient(0, 0, size, 0);
    rGrad.addColorStop(0.0, 'rgb(218, 218, 218)');
    rGrad.addColorStop(0.24, 'rgb(154, 154, 154)');
    rGrad.addColorStop(0.5, 'rgb(206, 206, 206)');
    rGrad.addColorStop(0.76, 'rgb(154, 154, 154)');
    rGrad.addColorStop(1.0, 'rgb(218, 218, 218)');
    rctx.fillStyle = rGrad;
    rctx.fillRect(0, 0, size, size);

    // Micro aggregate stones
    for (let i = 0; i < 18000; i += 1) {
      const x = nextRand() * size;
      const y = nextRand() * size;
      const v = nextRand();
      const s = v > 0.85 ? 2 : 1;
      const shade = Math.floor(16 + v * 28);
      actx.fillStyle = `rgb(${shade}, ${shade + 6}, ${shade + 14})`;
      actx.fillRect(x, y, s, s);

      const rv = Math.floor(150 + v * 92);
      rctx.fillStyle = `rgb(${rv}, ${rv}, ${rv})`;
      rctx.fillRect(x, y, s, s);
    }

    // Subtle horizontal micro-brushed tarmac striations
    for (let i = 0; i < 240; i += 1) {
      const y = nextRand() * size;
      actx.fillStyle = nextRand() > 0.5 ? 'rgba(255,255,255,0.015)' : 'rgba(0,0,0,0.035)';
      actx.fillRect(0, y, size, 1);
    }
  }

  const map = new THREE.CanvasTexture(albedoCanvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(3, 38);
  map.anisotropy = maxAnisotropy;
  map.needsUpdate = true;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(3, 38);
  roughnessMap.anisotropy = maxAnisotropy;
  roughnessMap.needsUpdate = true;

  return {
    map,
    roughnessMap,
    dispose: () => {
      map.dispose();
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
