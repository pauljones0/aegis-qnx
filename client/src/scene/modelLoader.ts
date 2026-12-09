import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export type ModelAssetKey = 'ego' | 'suv' | 'traffic';

interface NormalizedAsset {
  template: THREE.Group;
}

const MODEL_PATHS: Record<ModelAssetKey, { url: string; targetLengthM: number }> = {
  ego: { url: './models/ego-ev.glb', targetLengthM: 4.72 },
  suv: { url: './models/hazard-suv.glb', targetLengthM: 4.78 },
  traffic: { url: './models/traffic-sedan.glb', targetLengthM: 4.66 },
};

const assetPromises = new Map<ModelAssetKey, Promise<NormalizedAsset>>();

function normalizeGlbScene(sceneRoot: THREE.Group, targetLengthM: number): THREE.Group {
  sceneRoot.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(sceneRoot);
  const rawSize = new THREE.Vector3();
  rawBox.getSize(rawSize);

  const scale = targetLengthM / Math.max(0.01, rawSize.z);
  sceneRoot.scale.setScalar(scale);
  sceneRoot.updateMatrixWorld(true);

  const scaledBox = new THREE.Box3().setFromObject(sceneRoot);
  const center = new THREE.Vector3();
  scaledBox.getCenter(center);

  // Center X/Z at 0 and sit lowest tire vertices cleanly on Y = 0
  sceneRoot.position.set(-center.x, -scaledBox.min.y, -center.z);
  sceneRoot.updateMatrixWorld(true);

  sceneRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      if (obj.geometry) {
        obj.geometry.userData.__sharedModelAsset = true;
      }
      const mat = obj.material;
      const mats = Array.isArray(mat) ? mat : [mat];
      for (const m of mats) {
        if (m && typeof m === 'object') {
          if ('map' in m && m.map instanceof THREE.Texture) {
            m.map.userData.__sharedModelAsset = true;
          }
          if ('normalMap' in m && m.normalMap instanceof THREE.Texture) {
            m.normalMap.userData.__sharedModelAsset = true;
          }
          if ('roughnessMap' in m && m.roughnessMap instanceof THREE.Texture) {
            m.roughnessMap.userData.__sharedModelAsset = true;
          }
          if ('metalnessMap' in m && m.metalnessMap instanceof THREE.Texture) {
            m.metalnessMap.userData.__sharedModelAsset = true;
          }
        }
      }
    }
  });

  const wrapper = new THREE.Group();
  wrapper.add(sceneRoot);
  return wrapper;
}

function buildFallbackBox(targetLengthM: number, isSuv: boolean): THREE.Group {
  const g = new THREE.Group();
  const h = isSuv ? 1.55 : 1.32;
  const w = 1.92;
  const geo = new THREE.BoxGeometry(w, h * 0.72, targetLengthM);
  geo.userData.__sharedModelAsset = true;
  const mat = new THREE.MeshPhysicalMaterial({
    color: 0xd1d5db,
    roughness: 0.3,
    metalness: 0.2,
    clearcoat: 0.8,
  });
  const m = new THREE.Mesh(geo, mat);
  m.position.y = (h * 0.72) * 0.5 + 0.2;
  g.add(m);
  return g;
}

function loadAssetOnce(key: ModelAssetKey): Promise<NormalizedAsset> {
  const existing = assetPromises.get(key);
  if (existing) return existing;

  const spec = MODEL_PATHS[key];
  const loader = new GLTFLoader();
  const promise = new Promise<NormalizedAsset>((resolve) => {
    const attemptLoad = (retriesLeft: number): void => {
      loader.load(
        spec.url,
        (gltf) => {
          const normalized = normalizeGlbScene(gltf.scene, spec.targetLengthM);
          resolve({ template: normalized });
        },
        undefined,
        (err) => {
          if (retriesLeft > 0) {
            setTimeout(() => attemptLoad(retriesLeft - 1), 250);
            return;
          }
          console.warn(`[AegisQNX] Fallback mesh for ${key}:`, err);
          assetPromises.delete(key);
          resolve({ template: buildFallbackBox(spec.targetLengthM, key === 'suv') });
        },
      );
    };
    attemptLoad(1);
  });

  assetPromises.set(key, promise);
  return promise;
}

export async function preloadVehicleAssets(): Promise<void> {
  await Promise.all([
    loadAssetOnce('ego'),
    loadAssetOnce('suv'),
    loadAssetOnce('traffic'),
  ]);
}

export async function instantiateHeroVehicleMesh(
  key: 'ego' | 'suv',
  options: {
    tintHex: number;
    clearcoat: number;
    clearcoatRoughness: number;
    envMapIntensity: number;
  },
): Promise<{ root: THREE.Group; materials: THREE.MeshPhysicalMaterial[] }> {
  const { template } = await loadAssetOnce(key);
  const clone = template.clone(true);
  const materials: THREE.MeshPhysicalMaterial[] = [];

  clone.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      const srcMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      const std = srcMat as THREE.MeshStandardMaterial | undefined;
      const tintUniform = { value: new THREE.Color(options.tintHex) };
      const phys = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(std?.map ? 0xffffff : options.tintHex),
        map: std?.map ?? null,
        normalMap: std?.normalMap ?? null,
        normalScale: new THREE.Vector2(0.05, 0.05),
        roughnessMap: std?.roughnessMap ?? null,
        metalnessMap: std?.metalnessMap ?? null,
        aoMap: std?.roughnessMap ?? null,
        aoMapIntensity: 0.12,
        roughness: key === 'ego' ? 0.58 : 0.72,
        metalness: 0.58,
        clearcoat: options.clearcoat,
        clearcoatRoughness: options.clearcoatRoughness,
        envMapIntensity: options.envMapIntensity,
      });
      phys.userData.aegisTintUniform = tintUniform;
      phys.customProgramCacheKey = () => `hero-paint-${key}`;
      phys.onBeforeCompile = (shader) => {
        shader.uniforms.uAegisPaintTint = tintUniform;
        if (key === 'ego') {
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying float vPaintHeight;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPaintHeight = position.y;');
        }
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>
uniform vec3 uAegisPaintTint;
${key === 'ego' ? 'varying float vPaintHeight;' : ''}`)
          .replace(
            'diffuseColor *= sampledDiffuseColor;',
            `
            float aegisLuma = dot(sampledDiffuseColor.rgb, vec3(0.299, 0.587, 0.114));
            float aegisChroma = max(sampledDiffuseColor.r, max(sampledDiffuseColor.g, sampledDiffuseColor.b)) - min(sampledDiffuseColor.r, min(sampledDiffuseColor.g, sampledDiffuseColor.b));
            float aegisPaintMask = smoothstep(0.46, 0.68, aegisLuma) * (1.0 - smoothstep(0.08, 0.22, aegisChroma));
            vec3 aegisCleanPanel = mix(sampledDiffuseColor.rgb, vec3(0.76, 0.80, 0.85), aegisPaintMask * 0.82);
            sampledDiffuseColor.rgb = mix(aegisCleanPanel, aegisCleanPanel * uAegisPaintTint, aegisPaintMask);
            ${key === 'ego' ? `
              float graphiteRoof = smoothstep(0.217, 0.232, vPaintHeight) * aegisPaintMask;
              sampledDiffuseColor.rgb = mix(sampledDiffuseColor.rgb, vec3(0.055, 0.078, 0.115), graphiteRoof * 0.9);
            ` : ''}
            diffuseColor *= sampledDiffuseColor;
            `,
          );
      };
      obj.material = phys;
      materials.push(phys);
    }
  });

  return { root: clone, materials };
}

export async function instantiateCeramicTrafficMesh(
  key: 'traffic' | 'suv',
  colorHex: number,
): Promise<{ root: THREE.Group; material: THREE.MeshPhysicalMaterial }> {
  const { template } = await loadAssetOnce(key);
  const clone = template.clone(true);
  const ceramicMat = new THREE.MeshPhysicalMaterial({
    color: colorHex,
    roughness: 0.62,
    metalness: 0.05,
    clearcoat: 0.16,
    clearcoatRoughness: 0.42,
    envMapIntensity: 0.72,
  });

  clone.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.material = ceramicMat;
    }
  });

  return { root: clone, material: ceramicMat };
}
