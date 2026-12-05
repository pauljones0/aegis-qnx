import * as THREE from 'three';
import { createSoftGlowTexture } from './studioRenderer';

export interface LoftStation {
  z: number;
  yBottom: number;
  yRocker: number;
  yBelt: number;
  yShoulder: number;
  yCrown: number;
  wBottom: number;
  wRocker: number;
  wMax: number;
  wShoulder: number;
}

export interface WheelArchSpec {
  z: number;
  y: number;
  radius: number;
  innerHalfWidth: number;
  outerTrimWidth: number;
}

export interface WheelAssemblyRig {
  steerPivot: THREE.Group;
  spinGroup: THREE.Group;
  radius: number;
}

export interface EgoVehicleRig {
  group: THREE.Group;
  paintMat: THREE.MeshPhysicalMaterial;
  trimMat: THREE.MeshStandardMaterial;
  taillightMat: THREE.MeshStandardMaterial;
  chmslMat: THREE.MeshStandardMaterial;
  drlMat: THREE.MeshStandardMaterial;
  brakePoolMat: THREE.MeshBasicMaterial;
  headlightBeamMat: THREE.ShaderMaterial | null;
  sensorSlitMat: THREE.MeshStandardMaterial | null;
  wheels: WheelAssemblyRig[];
  shadowMesh: THREE.Mesh;
}

export interface HazardVehicleRig {
  group: THREE.Group;
  paintMat: THREE.MeshPhysicalMaterial;
  taillightMat: THREE.MeshStandardMaterial;
  blinkLeftMat: THREE.MeshStandardMaterial;
  blinkRightMat: THREE.MeshStandardMaterial;
  perceptionReticleMat: THREE.ShaderMaterial;
  perceptionSkirtMat: THREE.ShaderMaterial;
  wheels: WheelAssemblyRig[];
}

export interface AmbientVehicleRig {
  group: THREE.Group;
  wheels: WheelAssemblyRig[];
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerpStation(a: LoftStation, b: LoftStation, t: number): LoftStation {
  const mix = (u: number, v: number) => u + (v - u) * t;
  return {
    z: mix(a.z, b.z),
    yBottom: mix(a.yBottom, b.yBottom),
    yRocker: mix(a.yRocker, b.yRocker),
    yBelt: mix(a.yBelt, b.yBelt),
    yShoulder: mix(a.yShoulder, b.yShoulder),
    yCrown: mix(a.yCrown, b.yCrown),
    wBottom: mix(a.wBottom, b.wBottom),
    wRocker: mix(a.wRocker, b.wRocker),
    wMax: mix(a.wMax, b.wMax),
    wShoulder: mix(a.wShoulder, b.wShoulder),
  };
}

function sampleStationsAtZ(stations: LoftStation[], targetZ: number): LoftStation {
  if (targetZ <= stations[0].z) return stations[0];
  const last = stations[stations.length - 1];
  if (targetZ >= last.z) return last;
  for (let i = 0; i < stations.length - 1; i += 1) {
    const a = stations[i];
    const b = stations[i + 1];
    if (targetZ >= a.z && targetZ <= b.z) {
      const span = Math.max(1e-5, b.z - a.z);
      return lerpStation(a, b, (targetZ - a.z) / span);
    }
  }
  return last;
}

/**
 * Inserts dense Z-slices right across every wheel arch envelope so the indented
 * cylindrical-arch cutouts have silky smooth perimeter edges without diagonal sawtooths.
 */
function refineStationsForArchesAndCaps(
  baseStations: LoftStation[],
  arches: WheelArchSpec[],
  roundedCaps: boolean,
): LoftStation[] {
  const zSet: number[] = baseStations.map((s) => s.z);
  const zMin = baseStations[0].z;
  const zMax = baseStations[baseStations.length - 1].z;

  if (arches.length > 0) {
    const archFracs = [-1.08, -1.00, -0.92, -0.82, -0.66, -0.42, -0.18, 0.0, 0.18, 0.42, 0.66, 0.82, 0.92, 1.00, 1.08];
    for (const arch of arches) {
      for (const f of archFracs) {
        const z = arch.z + f * arch.radius;
        if (z > zMin + 0.04 && z < zMax - 0.04) {
          zSet.push(z);
        }
      }
    }
  }

  zSet.sort((a, b) => a - b);
  const uniqueZ: number[] = [];
  for (const z of zSet) {
    if (uniqueZ.length === 0 || z - uniqueZ[uniqueZ.length - 1] > 0.035) {
      uniqueZ.push(z);
    }
  }

  const sampled = uniqueZ.map((z) => sampleStationsAtZ(baseStations, z));
  if (!roundedCaps || sampled.length < 2) {
    return sampled;
  }

  // Add subtle rounded bumper end bevels so rear & front end caps never form flat X triangles
  const first = sampled[0];
  const firstMidY = (first.yBottom + first.yCrown) * 0.5;
  const rearBevel: LoftStation = {
    z: first.z - 0.035,
    yBottom: first.yBottom + (firstMidY - first.yBottom) * 0.24,
    yRocker: first.yRocker + (firstMidY - first.yRocker) * 0.20,
    yBelt: first.yBelt,
    yShoulder: first.yShoulder - (first.yShoulder - firstMidY) * 0.16,
    yCrown: first.yCrown - (first.yCrown - firstMidY) * 0.20,
    wBottom: first.wBottom * 0.76,
    wRocker: first.wRocker * 0.78,
    wMax: first.wMax * 0.80,
    wShoulder: first.wShoulder * 0.76,
  };

  const last = sampled[sampled.length - 1];
  const lastMidY = (last.yBottom + last.yCrown) * 0.5;
  const frontBevel: LoftStation = {
    z: last.z + 0.035,
    yBottom: last.yBottom + (lastMidY - last.yBottom) * 0.24,
    yRocker: last.yRocker + (lastMidY - last.yRocker) * 0.20,
    yBelt: last.yBelt,
    yShoulder: last.yShoulder - (last.yShoulder - lastMidY) * 0.18,
    yCrown: last.yCrown - (last.yCrown - lastMidY) * 0.22,
    wBottom: last.wBottom * 0.74,
    wRocker: last.wRocker * 0.76,
    wMax: last.wMax * 0.78,
    wShoulder: last.wShoulder * 0.74,
  };

  return [rearBevel, ...sampled, frontBevel];
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Smooth cubic Catmull-Rom longitudinal station resampling so hoods, glass canopies,
 * and rear quarters have zero crease hinges under sharp studio clearcoat reflections.
 */
function sampleStationsSmooth(stations: LoftStation[], subdivsPerSpan = 2): LoftStation[] {
  if (subdivsPerSpan <= 1 || stations.length < 3) return stations;
  const out: LoftStation[] = [];
  const n = stations.length;
  for (let i = 0; i < n - 1; i += 1) {
    const a = stations[Math.max(0, i - 1)];
    const b = stations[i];
    const c = stations[i + 1];
    const d = stations[Math.min(n - 1, i + 2)];
    for (let s = 0; s < subdivsPerSpan; s += 1) {
      const t = s / subdivsPerSpan;
      if (t === 0) {
        out.push(b);
      } else {
        out.push({
          z: b.z + (c.z - b.z) * t,
          yBottom: catmullRom(a.yBottom, b.yBottom, c.yBottom, d.yBottom, t),
          yRocker: catmullRom(a.yRocker, b.yRocker, c.yRocker, d.yRocker, t),
          yBelt: catmullRom(a.yBelt, b.yBelt, c.yBelt, d.yBelt, t),
          yShoulder: catmullRom(a.yShoulder, b.yShoulder, c.yShoulder, d.yShoulder, t),
          yCrown: catmullRom(a.yCrown, b.yCrown, c.yCrown, d.yCrown, t),
          wBottom: Math.max(0.05, catmullRom(a.wBottom, b.wBottom, c.wBottom, d.wBottom, t)),
          wRocker: Math.max(0.05, catmullRom(a.wRocker, b.wRocker, c.wRocker, d.wRocker, t)),
          wMax: Math.max(0.05, catmullRom(a.wMax, b.wMax, c.wMax, d.wMax, t)),
          wShoulder: Math.max(0.04, catmullRom(a.wShoulder, b.wShoulder, c.wShoulder, d.wShoulder, t)),
        });
      }
    }
  }
  out.push(stations[n - 1]);
  return out;
}

/**
 * Evaluates a smooth symmetric 17-point half-perimeter cross section (top-center -> +X -> bottom-center)
 * then mirrors cleanly around X=0 with C1 dome crown and wheel-arch cutouts.
 */
function evalCrossSectionRing(
  st: LoftStation,
  arches: WheelArchSpec[],
): Array<[number, number, number]> {
  const halfPts: Array<[number, number]> = [];

  for (let i = 0; i <= 4; i += 1) {
    const t = i / 4;
    const x = st.wShoulder * t;
    const y = st.yCrown - (st.yCrown - st.yShoulder) * (t * t);
    halfPts.push([x, y]);
  }

  for (let i = 1; i <= 4; i += 1) {
    const t = i / 4;
    const bulge = Math.sin(t * Math.PI * 0.5);
    const x = st.wShoulder + (st.wMax - st.wShoulder) * bulge;
    const y = st.yShoulder - (st.yShoulder - st.yBelt) * (t * t * (1.35 - 0.35 * t));
    halfPts.push([x, y]);
  }

  for (let i = 1; i <= 4; i += 1) {
    const t = i / 4;
    const tuck = Math.pow(t, 1.35);
    const belly = Math.sin(t * Math.PI) * 0.022;
    const x = st.wMax + (st.wRocker - st.wMax) * tuck + belly;
    const y = st.yBelt - (st.yBelt - st.yRocker) * t;
    halfPts.push([x, y]);
  }

  for (let i = 1; i <= 3; i += 1) {
    const t = i / 3;
    const s = Math.sin(t * Math.PI * 0.5);
    const x = st.wRocker + (st.wBottom - st.wRocker) * s;
    const y = st.yRocker - (st.yRocker - st.yBottom) * Math.pow(t, 0.72);
    halfPts.push([x, y]);
  }

  halfPts.push([0, st.yBottom]);

  const applyArchIndent = (px: number, py: number, pz: number): number => {
    const signX = px >= 0 ? 1 : -1;
    let absX = Math.abs(px);
    if (absX < 0.35) return px;
    for (const arch of arches) {
      const dy = Math.max(0, py - arch.y);
      const d = Math.hypot(pz - arch.z, dy);
      if (d < arch.radius && py < arch.y + arch.radius) {
        const lip = smoothstep(arch.radius * 0.68, arch.radius * 1.04, d);
        const target = Math.min(absX, arch.innerHalfWidth);
        absX = target + (absX - target) * lip;
      }
    }
    return signX * absX;
  };

  const ring: Array<[number, number, number]> = [];
  for (let i = 0; i < halfPts.length; i += 1) {
    const [hx, hy] = halfPts[i];
    ring.push([applyArchIndent(hx, hy, st.z), hy, st.z]);
  }
  for (let i = halfPts.length - 2; i >= 0; i -= 1) {
    const [hx, hy] = halfPts[i];
    ring.push([applyArchIndent(-hx, hy, st.z), hy, st.z]);
  }
  return ring;
}

/**
 * Generates a closed compound-curvature lofted BufferGeometry with strictly verified
 * outward winding, rounded bumper end bevels, and seam-averaged top centerline normals.
 */
function buildLoftedHullGeometry(
  rawStations: LoftStation[],
  arches: WheelArchSpec[] = [],
  subdivsPerSpan = 2,
  roundedCaps = true,
): THREE.BufferGeometry {
  const prepped = refineStationsForArchesAndCaps(rawStations, arches, roundedCaps);
  const stations = sampleStationsSmooth(prepped, subdivsPerSpan);
  const rings = stations.map((st) => evalCrossSectionRing(st, arches));
  const numS = rings.length;
  const ringCols = rings[0].length;

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let s = 0; s < numS; s += 1) {
    const v = s / Math.max(1, numS - 1);
    for (let j = 0; j < ringCols; j += 1) {
      const [px, py, pz] = rings[s][j];
      positions.push(px, py, pz);
      uvs.push(j / Math.max(1, ringCols - 1), v);
    }
  }

  for (let s = 0; s < numS - 1; s += 1) {
    for (let j = 0; j < ringCols - 1; j += 1) {
      const v00 = s * ringCols + j;
      const v10 = (s + 1) * ringCols + j;
      const v11 = (s + 1) * ringCols + (j + 1);
      const v01 = s * ringCols + (j + 1);
      indices.push(v00, v10, v11);
      indices.push(v00, v11, v01);
    }
  }

  const st0 = stations[0];
  const rearCenterIdx = positions.length / 3;
  positions.push(0, (st0.yBottom + st0.yCrown) * 0.5, st0.z - 0.015);
  uvs.push(0.5, 0);
  for (let j = 0; j < ringCols - 1; j += 1) {
    indices.push(rearCenterIdx, j, j + 1);
  }

  const stN = stations[numS - 1];
  const frontCenterIdx = positions.length / 3;
  positions.push(0, (stN.yBottom + stN.yCrown) * 0.5, stN.z + 0.015);
  uvs.push(0.5, 1);
  const lastBase = (numS - 1) * ringCols;
  for (let j = 0; j < ringCols - 1; j += 1) {
    indices.push(frontCenterIdx, lastBase + j + 1, lastBase + j);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  // Average seam col 0 and col (ringCols - 1) to eliminate any centerline shading crease
  const normAttr = geo.getAttribute('normal') as THREE.BufferAttribute;
  for (let s = 0; s < numS; s += 1) {
    const iA = s * ringCols;
    const iB = s * ringCols + (ringCols - 1);
    const nx = normAttr.getX(iA) + normAttr.getX(iB);
    const ny = normAttr.getY(iA) + normAttr.getY(iB);
    const nz = normAttr.getZ(iA) + normAttr.getZ(iB);
    const len = Math.hypot(nx, ny, nz) || 1;
    normAttr.setXYZ(iA, nx / len, ny / len, nz / len);
    normAttr.setXYZ(iB, nx / len, ny / len, nz / len);
  }
  normAttr.needsUpdate = true;

  return geo;
}

/**
 * Adds strictly upper-semicircle dark wheelhouse arch liners (never extending below axle height!)
 * and optional satin-black crossover eyebrow trim flush along the fender arch lip.
 */
function addWheelWellLiners(
  group: THREE.Group,
  arches: WheelArchSpec[],
  eyebrowColor: number,
  eyebrowThickness: number,
): void {
  const linerMat = new THREE.MeshStandardMaterial({
    color: 0x05080d,
    roughness: 0.94,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });
  const browMat = new THREE.MeshStandardMaterial({
    color: eyebrowColor,
    roughness: 0.52,
    metalness: 0.16,
  });

  for (const arch of arches) {
    // openEnded=true ensures ZERO flat black circle covers over our alloy wheel rims!
    const tubGeo = new THREE.CylinderGeometry(
      arch.radius * 0.94,
      arch.radius * 0.94,
      0.26,
      24,
      1,
      true,
      0.08,
      Math.PI - 0.16,
    );
    tubGeo.rotateZ(Math.PI / 2);

    const backPlateGeo = new THREE.CircleGeometry(arch.radius * 0.92, 20, 0.08, Math.PI - 0.16);
    backPlateGeo.rotateY(Math.PI / 2);

    const browGeo = new THREE.TorusGeometry(
      arch.radius * 0.99,
      eyebrowThickness,
      8,
      26,
      Math.PI * 0.92,
    );
    browGeo.rotateY(Math.PI / 2);
    browGeo.rotateX(Math.PI * 0.04);

    for (const side of [-1, 1]) {
      const liner = new THREE.Mesh(tubGeo, linerMat);
      liner.position.set(side * (arch.innerHalfWidth + 0.11), arch.y, arch.z);
      group.add(liner);

      const backPlate = new THREE.Mesh(backPlateGeo, linerMat);
      backPlate.position.set(side * (arch.innerHalfWidth - 0.01), arch.y, arch.z);
      group.add(backPlate);

      if (eyebrowThickness > 0) {
        const brow = new THREE.Mesh(browGeo, browMat);
        brow.position.set(side * arch.outerTrimWidth, arch.y, arch.z);
        group.add(brow);
      }
    }
  }
}

/**
 * Builds an articulated multi-spoke wheel assembly with rounded LatheGeometry tire,
 * concave alloy spokes, ventilated metallic rotor, and stationary brake caliper.
 */
function buildWheelAssembly(
  side: -1 | 1,
  posX: number,
  posZ: number,
  tireRadius: number,
  tireWidth: number,
  rimRadius: number,
  spokeColor: number,
  caliperColor: number,
  spokeCount = 10,
): WheelAssemblyRig {
  const steerPivot = new THREE.Group();
  steerPivot.position.set(posX, tireRadius, posZ);

  const spinGroup = new THREE.Group();
  steerPivot.add(spinGroup);

  const hw = tireWidth * 0.5;
  const midR = rimRadius + (tireRadius - rimRadius) * 0.55;
  const lathePts = [
    new THREE.Vector2(rimRadius - 0.01, -hw * 0.84),
    new THREE.Vector2(midR, -hw * 1.03),
    new THREE.Vector2(tireRadius * 0.985, -hw * 0.84),
    new THREE.Vector2(tireRadius, 0),
    new THREE.Vector2(tireRadius * 0.985, hw * 0.84),
    new THREE.Vector2(midR, hw * 1.03),
    new THREE.Vector2(rimRadius - 0.01, hw * 0.84),
  ];
  const tireGeo = new THREE.LatheGeometry(lathePts, 28);
  tireGeo.rotateZ(Math.PI / 2);
  const tireMat = new THREE.MeshStandardMaterial({
    color: 0x11151e,
    roughness: 0.84,
    metalness: 0.06,
    side: THREE.DoubleSide,
  });
  spinGroup.add(new THREE.Mesh(tireGeo, tireMat));

  const barrelGeo = new THREE.CylinderGeometry(rimRadius * 0.96, rimRadius * 0.96, hw * 1.55, 24, 1, true);
  barrelGeo.rotateZ(Math.PI / 2);
  const barrelMat = new THREE.MeshStandardMaterial({
    color: 0x0c1018,
    roughness: 0.5,
    metalness: 0.65,
    side: THREE.DoubleSide,
  });
  spinGroup.add(new THREE.Mesh(barrelGeo, barrelMat));

  const rotorGeo = new THREE.CylinderGeometry(rimRadius * 0.72, rimRadius * 0.72, 0.025, 22);
  rotorGeo.rotateZ(Math.PI / 2);
  const rotorMat = new THREE.MeshStandardMaterial({
    color: 0x738296,
    roughness: 0.34,
    metalness: 0.86,
  });
  const rotor = new THREE.Mesh(rotorGeo, rotorMat);
  rotor.position.x = -side * 0.025;
  spinGroup.add(rotor);

  const alloyMat = new THREE.MeshStandardMaterial({
    color: spokeColor,
    roughness: 0.22,
    metalness: 0.88,
  });
  const rimLipGeo = new THREE.TorusGeometry(rimRadius * 0.97, 0.017, 8, 28);
  rimLipGeo.rotateY(Math.PI / 2);
  const rimLip = new THREE.Mesh(rimLipGeo, alloyMat);
  rimLip.position.x = side * (hw * 0.82);
  spinGroup.add(rimLip);

  const hubGeo = new THREE.CylinderGeometry(0.058, 0.072, 0.045, 16);
  hubGeo.rotateZ(Math.PI / 2);
  const hub = new THREE.Mesh(hubGeo, alloyMat);
  hub.position.x = side * (hw * 0.68);
  spinGroup.add(hub);

  const spokeLen = rimRadius * 0.82;
  const spokeGeo = new THREE.BoxGeometry(0.018, spokeLen, 0.022);
  for (let i = 0; i < spokeCount; i += 1) {
    const theta = (i / spokeCount) * Math.PI * 2;
    const spokeHolder = new THREE.Group();
    spokeHolder.rotation.x = theta;
    const spoke = new THREE.Mesh(spokeGeo, alloyMat);
    spoke.position.set(side * (hw * 0.74), spokeLen * 0.56, 0);
    spoke.rotation.z = side * -0.11;
    spoke.rotation.x = 0.22;
    spokeHolder.add(spoke);
    spinGroup.add(spokeHolder);
  }

  const caliperGeo = new THREE.BoxGeometry(0.055, rimRadius * 0.42, rimRadius * 0.28);
  const caliperMat = new THREE.MeshStandardMaterial({
    color: caliperColor,
    roughness: 0.3,
    metalness: 0.45,
  });
  const caliper = new THREE.Mesh(caliperGeo, caliperMat);
  caliper.position.set(-side * 0.015, rimRadius * 0.42, posZ > 0 ? -rimRadius * 0.36 : rimRadius * 0.36);
  steerPivot.add(caliper);

  return {
    steerPivot,
    spinGroup,
    radius: tireRadius,
  };
}

function addWingMirrors(
  group: THREE.Group,
  posX: number,
  posY: number,
  posZ: number,
  paintMat: THREE.Material,
  darkMat: THREE.Material,
): void {
  const stalkGeo = new THREE.BoxGeometry(0.11, 0.028, 0.055);
  const capGeo = new THREE.SphereGeometry(0.08, 14, 10);
  capGeo.scale(1.25, 0.72, 0.92);
  const glassGeo = new THREE.PlaneGeometry(0.13, 0.075);

  for (const side of [-1, 1]) {
    const stalk = new THREE.Mesh(stalkGeo, darkMat);
    stalk.position.set(side * (posX - 0.03), posY - 0.02, posZ);
    stalk.rotation.z = side * 0.32;
    group.add(stalk);

    const cap = new THREE.Mesh(capGeo, paintMat);
    cap.position.set(side * (posX + 0.045), posY + 0.012, posZ);
    group.add(cap);

    const mirrorFace = new THREE.Mesh(
      glassGeo,
      new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.9, roughness: 0.1 }),
    );
    mirrorFace.position.set(side * (posX + 0.045), posY + 0.012, posZ - 0.068);
    mirrorFace.rotation.y = Math.PI;
    group.add(mirrorFace);
  }
}

function addRoofCantRails(
  group: THREE.Group,
  pts: Array<[number, number, number]>,
  radius: number,
  mat: THREE.Material,
): void {
  const avgY = pts.reduce((acc, p) => acc + p[1], 0) / Math.max(1, pts.length);
  for (const side of [-1, 1]) {
    const curve = new THREE.CatmullRomCurve3(pts.map(([x, y, z]) => new THREE.Vector3(side * x, y, z)));
    const railGeo = new THREE.TubeGeometry(curve, 24, radius, 8, false);
    railGeo.translate(0, -avgY, 0);
    railGeo.scale(1.0, 0.75, 1.0);
    railGeo.translate(0, avgY, 0);
    group.add(new THREE.Mesh(railGeo, mat));
  }
}

/**
 * Creates a smooth surface-hugging curved LED blade / lightbar along arbitrary 3D points,
 * flattening tube cross-section around its vertical centroid without shifting world Y height.
 */
function createContouredLightBar(
  pts: Array<[number, number, number]>,
  radius: number,
  mat: THREE.Material,
  scaleY = 0.68,
): THREE.Mesh {
  const avgY = pts.reduce((acc, p) => acc + p[1], 0) / Math.max(1, pts.length);
  const curve = new THREE.CatmullRomCurve3(pts.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  const geo = new THREE.TubeGeometry(curve, 24, radius, 8, false);
  geo.translate(0, -avgY, 0);
  geo.scale(1.0, scaleY, 1.0);
  geo.translate(0, avgY, 0);
  return new THREE.Mesh(geo, mat);
}

function createHeadlightBeamMesh(): { mesh: THREE.Mesh; mat: THREE.ShaderMaterial } {
  const geo = new THREE.PlaneGeometry(5.8, 16.5, 1, 16);
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, 0.016, 2.38 + 8.25);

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
        float longFade = smoothstep(0.0, 0.08, vUv.y) * pow(1.0 - smoothstep(0.08, 1.0, vUv.y), 1.55);
        float spread = mix(0.19, 0.44, vUv.y);
        float leftBeam = exp(-pow((vUv.x - (0.5 - mix(0.12, 0.17, vUv.y))) / spread, 2.0) * 3.8);
        float rightBeam = exp(-pow((vUv.x - (0.5 + mix(0.12, 0.17, vUv.y))) / spread, 2.0) * 3.8);
        float beam = clamp(leftBeam + rightBeam, 0.0, 1.0) * longFade;
        vec3 col = mix(vec3(0.72, 0.88, 1.0), vec3(0.95, 0.98, 1.0), beam);
        gl_FragColor = vec4(col, beam * 0.24 * uIntensity);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  return { mesh: new THREE.Mesh(geo, mat), mat };
}

/**
 * Builds the flagship aerodynamic fastback EV ego vehicle (4.74m L x 1.94m W x 1.39m H)
 * with smooth wheel wells, seamless panoramic glass, contoured C-blade LEDs, and flush roofline sensor.
 */
export function buildEgoFastback(isQnx: boolean, shadowTex: THREE.Texture): EgoVehicleRig {
  const group = new THREE.Group();

  const paintMat = new THREE.MeshPhysicalMaterial({
    color: isQnx ? 0xd8e4f0 : 0xb8c5d4,
    metalness: 0.38,
    roughness: 0.24,
    clearcoat: 0.94,
    clearcoatRoughness: 0.11,
    envMapIntensity: 1.72,
  });

  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x050b14,
    metalness: 0.12,
    roughness: 0.045,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    envMapIntensity: 2.65,
  });

  const trimMat = new THREE.MeshStandardMaterial({
    color: 0x0d131d,
    metalness: 0.35,
    roughness: 0.48,
  });

  const arches: WheelArchSpec[] = [
    { z: 1.40, y: 0.35, radius: 0.41, innerHalfWidth: 0.68, outerTrimWidth: 0.905 },
    { z: -1.36, y: 0.35, radius: 0.415, innerHalfWidth: 0.67, outerTrimWidth: 0.935 },
  ];

  const bodyStations: LoftStation[] = [
    { z: -2.35, yBottom: 0.27, yRocker: 0.38, yBelt: 0.72, yShoulder: 0.87, yCrown: 0.91, wBottom: 0.62, wRocker: 0.77, wMax: 0.84, wShoulder: 0.68 },
    { z: -2.25, yBottom: 0.23, yRocker: 0.34, yBelt: 0.76, yShoulder: 0.91, yCrown: 0.96, wBottom: 0.68, wRocker: 0.83, wMax: 0.92, wShoulder: 0.75 },
    { z: -1.96, yBottom: 0.17, yRocker: 0.26, yBelt: 0.77, yShoulder: 0.90, yCrown: 0.94, wBottom: 0.72, wRocker: 0.88, wMax: 0.975, wShoulder: 0.80 },
    { z: -1.42, yBottom: 0.16, yRocker: 0.25, yBelt: 0.76, yShoulder: 0.89, yCrown: 0.93, wBottom: 0.74, wRocker: 0.89, wMax: 0.99, wShoulder: 0.81 },
    { z: -0.88, yBottom: 0.16, yRocker: 0.24, yBelt: 0.73, yShoulder: 0.87, yCrown: 0.90, wBottom: 0.74, wRocker: 0.88, wMax: 0.97, wShoulder: 0.80 },
    { z: -0.10, yBottom: 0.16, yRocker: 0.24, yBelt: 0.69, yShoulder: 0.83, yCrown: 0.86, wBottom: 0.74, wRocker: 0.87, wMax: 0.945, wShoulder: 0.79 },
    { z: 0.68, yBottom: 0.16, yRocker: 0.24, yBelt: 0.67, yShoulder: 0.81, yCrown: 0.85, wBottom: 0.73, wRocker: 0.87, wMax: 0.955, wShoulder: 0.78 },
    { z: 1.38, yBottom: 0.16, yRocker: 0.25, yBelt: 0.64, yShoulder: 0.77, yCrown: 0.82, wBottom: 0.71, wRocker: 0.87, wMax: 0.96, wShoulder: 0.76 },
    { z: 1.94, yBottom: 0.17, yRocker: 0.27, yBelt: 0.56, yShoulder: 0.68, yCrown: 0.73, wBottom: 0.67, wRocker: 0.82, wMax: 0.90, wShoulder: 0.70 },
    { z: 2.26, yBottom: 0.18, yRocker: 0.28, yBelt: 0.45, yShoulder: 0.56, yCrown: 0.60, wBottom: 0.58, wRocker: 0.73, wMax: 0.80, wShoulder: 0.58 },
    { z: 2.38, yBottom: 0.20, yRocker: 0.29, yBelt: 0.38, yShoulder: 0.46, yCrown: 0.49, wBottom: 0.48, wRocker: 0.61, wMax: 0.67, wShoulder: 0.46 },
  ];

  group.add(new THREE.Mesh(buildLoftedHullGeometry(bodyStations, arches, 2, true), paintMat));
  // Recessed dark upper wheelhouse tubs + sleek slim satin arch lip molding eliminating cutout steps
  addWheelWellLiners(group, arches, 0x151e2b, 0.015);

  // Monotonically inward-tapering panoramic glass cabin (zero diagonal glass wrinkles!)
  const glassStations: LoftStation[] = [
    { z: -1.84, yBottom: 0.89, yRocker: 0.91, yBelt: 0.93, yShoulder: 0.95, yCrown: 0.97, wBottom: 0.72, wRocker: 0.71, wMax: 0.69, wShoulder: 0.58 },
    { z: -1.34, yBottom: 0.88, yRocker: 0.96, yBelt: 1.08, yShoulder: 1.15, yCrown: 1.19, wBottom: 0.74, wRocker: 0.71, wMax: 0.67, wShoulder: 0.55 },
    { z: -0.78, yBottom: 0.86, yRocker: 0.98, yBelt: 1.19, yShoulder: 1.30, yCrown: 1.36, wBottom: 0.76, wRocker: 0.73, wMax: 0.67, wShoulder: 0.54 },
    { z: -0.15, yBottom: 0.83, yRocker: 0.96, yBelt: 1.21, yShoulder: 1.33, yCrown: 1.39, wBottom: 0.77, wRocker: 0.74, wMax: 0.68, wShoulder: 0.55 },
    { z: 0.42, yBottom: 0.81, yRocker: 0.94, yBelt: 1.14, yShoulder: 1.25, yCrown: 1.31, wBottom: 0.76, wRocker: 0.73, wMax: 0.68, wShoulder: 0.55 },
    { z: 0.96, yBottom: 0.79, yRocker: 0.86, yBelt: 0.94, yShoulder: 0.99, yCrown: 1.03, wBottom: 0.74, wRocker: 0.72, wMax: 0.69, wShoulder: 0.57 },
    { z: 1.12, yBottom: 0.78, yRocker: 0.80, yBelt: 0.84, yShoulder: 0.86, yCrown: 0.88, wBottom: 0.72, wRocker: 0.70, wMax: 0.67, wShoulder: 0.55 },
  ];
  group.add(new THREE.Mesh(buildLoftedHullGeometry(glassStations, [], 3, false), glassMat));

  // Painted structural A/roof/C cant rails tucked cleanly into cowl & deck seams
  addRoofCantRails(
    group,
    [
      [0.66, 0.81, 1.05],
      [0.64, 1.29, 0.42],
      [0.62, 1.37, -0.15],
      [0.63, 1.32, -0.78],
      [0.68, 1.11, -1.34],
      [0.69, 0.89, -1.78],
    ],
    0.028,
    paintMat,
  );

  const pillarGeo = new THREE.BoxGeometry(0.024, 0.34, 0.08);
  for (const side of [-1, 1]) {
    const bp = new THREE.Mesh(pillarGeo, trimMat);
    bp.position.set(side * 0.70, 1.06, -0.12);
    bp.rotation.z = side * 0.42;
    group.add(bp);
  }

  addWingMirrors(group, 0.84, 0.86, 0.58, paintMat, trimMat);

  const wheels: WheelAssemblyRig[] = [
    buildWheelAssembly(-1, -0.83, 1.40, 0.34, 0.24, 0.245, isQnx ? 0x9ab0c8 : 0x7c8a9d, isQnx ? 0xe11d48 : 0x64748b, 10),
    buildWheelAssembly(1, 0.83, 1.40, 0.34, 0.24, 0.245, isQnx ? 0x9ab0c8 : 0x7c8a9d, isQnx ? 0xe11d48 : 0x64748b, 10),
    buildWheelAssembly(-1, -0.84, -1.36, 0.345, 0.26, 0.245, isQnx ? 0x9ab0c8 : 0x7c8a9d, isQnx ? 0xe11d48 : 0x64748b, 10),
    buildWheelAssembly(1, 0.84, -1.36, 0.345, 0.26, 0.245, isQnx ? 0x9ab0c8 : 0x7c8a9d, isQnx ? 0xe11d48 : 0x64748b, 10),
  ];
  for (const w of wheels) group.add(w.steerPivot);

  // Subtle recessed lower rear aero diffuser (flush beneath bumper)
  const diffuser = new THREE.Mesh(new THREE.BoxGeometry(1.30, 0.11, 0.08), trimMat);
  diffuser.position.set(0, 0.27, -2.31);
  group.add(diffuser);
  for (const fx of [-0.42, -0.14, 0.14, 0.42]) {
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.09, 0.07), trimMat);
    fin.position.set(fx, 0.26, -2.32);
    group.add(fin);
  }
  const platePocket = new THREE.Mesh(
    new THREE.BoxGeometry(0.44, 0.11, 0.025),
    new THREE.MeshStandardMaterial({ color: 0x162130, roughness: 0.5, metalness: 0.2 }),
  );
  platePocket.position.set(0, 0.56, -2.365);
  group.add(platePocket);

  // Contoured curved smoked bezel + crimson rear C-blade LED bar & CHMSL strip
  const taillightMat = new THREE.MeshStandardMaterial({
    color: 0xff243d,
    emissive: 0xff162e,
    emissiveIntensity: 0.9,
    roughness: 0.15,
  });
  const chmslMat = new THREE.MeshStandardMaterial({
    color: 0xff243d,
    emissive: 0xff162e,
    emissiveIntensity: 0.2,
    roughness: 0.18,
  });

  const rearBezel = createContouredLightBar(
    [
      [-0.78, 0.80, -2.20],
      [-0.64, 0.805, -2.34],
      [0.0, 0.81, -2.388],
      [0.64, 0.805, -2.34],
      [0.78, 0.80, -2.20],
    ],
    0.026,
    trimMat,
    0.9,
  );
  const rearLedBar = createContouredLightBar(
    [
      [-0.795, 0.80, -2.215],
      [-0.64, 0.805, -2.374],
      [0.0, 0.81, -2.426],
      [0.64, 0.805, -2.374],
      [0.795, 0.80, -2.215],
    ],
    0.017,
    taillightMat,
    0.68,
  );
  group.add(rearBezel, rearLedBar);

  // Outer lower C-hooks cleanly contoured proud of rear shoulder corner
  for (const side of [-1, 1]) {
    const cBlade = createContouredLightBar(
      [
        [side * 0.72, 0.745, -2.355],
        [side * 0.78, 0.77, -2.305],
        [side * 0.795, 0.80, -2.215],
      ],
      0.016,
      taillightMat,
      0.7,
    );
    group.add(cBlade);
  }

  // CHMSL tucked cleanly inside upper rear glass header
  const chmslStrip = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.020, 0.03), chmslMat);
  chmslStrip.position.set(0, 1.215, -1.28);
  group.add(chmslStrip);

  // Asphalt crimson brake reflection pool behind rear bumper
  const brakePoolMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    map: createSoftGlowTexture(255, 42, 68),
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const brakePool = new THREE.Mesh(new THREE.PlaneGeometry(2.65, 1.75), brakePoolMat);
  brakePool.rotation.x = -Math.PI / 2;
  brakePool.position.set(0, 0.015, -3.05);
  group.add(brakePool);

  // Contoured front LED DRL eyebrows hugging the curved fender nose cleanly
  const drlMat = new THREE.MeshStandardMaterial({
    color: 0xf0f9ff,
    emissive: 0xdbeafe,
    emissiveIntensity: 1.55,
    roughness: 0.12,
  });
  for (const side of [-1, 1]) {
    const drl = createContouredLightBar(
      [
        [side * 0.44, 0.495, 2.335],
        [side * 0.65, 0.515, 2.245],
        [side * 0.79, 0.545, 2.065],
      ],
      0.016,
      drlMat,
      0.58,
    );
    group.add(drl);
  }

  const frontIntake = new THREE.Mesh(new THREE.BoxGeometry(1.10, 0.075, 0.08), trimMat);
  frontIntake.position.set(0, 0.25, 2.34);
  group.add(frontIntake);

  const { mesh: beamMesh, mat: headlightBeamMat } = createHeadlightBeamMesh();
  group.add(beamMesh);

  // QNX-only flush aerodynamic roofline optical sensor brow smoothly tapered into header
  let sensorSlitMat: THREE.MeshStandardMaterial | null = null;
  if (isQnx) {
    const podMat = new THREE.MeshPhysicalMaterial({
      color: 0x0b121c,
      metalness: 0.42,
      roughness: 0.20,
      clearcoat: 0.92,
    });
    const podStations: LoftStation[] = [
      { z: 0.22, yBottom: 1.27, yRocker: 1.28, yBelt: 1.29, yShoulder: 1.295, yCrown: 1.30, wBottom: 0.30, wRocker: 0.30, wMax: 0.29, wShoulder: 0.22 },
      { z: 0.36, yBottom: 1.23, yRocker: 1.245, yBelt: 1.275, yShoulder: 1.295, yCrown: 1.31, wBottom: 0.40, wRocker: 0.40, wMax: 0.39, wShoulder: 0.32 },
      { z: 0.49, yBottom: 1.18, yRocker: 1.195, yBelt: 1.22, yShoulder: 1.235, yCrown: 1.245, wBottom: 0.36, wRocker: 0.35, wMax: 0.34, wShoulder: 0.27 },
    ];
    group.add(new THREE.Mesh(buildLoftedHullGeometry(podStations, [], 2, true), podMat));

    sensorSlitMat = new THREE.MeshStandardMaterial({
      color: 0x00e5c8,
      emissive: 0x00e5c8,
      emissiveIntensity: 1.9,
      roughness: 0.1,
    });
    const sensorWindow = createContouredLightBar(
      [
        [-0.31, 1.225, 0.498],
        [0.0, 1.23, 0.534],
        [0.31, 1.225, 0.498],
      ],
      0.008,
      sensorSlitMat,
      0.6,
    );
    group.add(sensorWindow);
  }

  const shadowMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(2.56, 5.26),
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.95,
    }),
  );
  shadowMesh.rotation.x = -Math.PI / 2;
  shadowMesh.position.set(0, 0.008, 0.02);
  group.add(shadowMesh);

  return {
    group,
    paintMat,
    trimMat,
    taillightMat,
    chmslMat,
    drlMat,
    brakePoolMat,
    headlightBeamMat,
    sensorSlitMat,
    wheels,
    shadowMesh,
  };
}

/**
 * Builds the tracked mid-size crossover SUV hazard (4.80m L x 2.04m W x 1.66m H)
 * with smooth wheel-well cutouts, monotonic panoramic glass, flush rear lightbar, and FSD floor reticle.
 */
export function buildHazardCrossoverSuv(shadowTex: THREE.Texture): HazardVehicleRig {
  const group = new THREE.Group();

  const paintMat = new THREE.MeshPhysicalMaterial({
    color: 0x708094,
    metalness: 0.32,
    roughness: 0.33,
    clearcoat: 0.65,
    clearcoatRoughness: 0.16,
    envMapIntensity: 1.45,
  });

  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x060c15,
    metalness: 0.12,
    roughness: 0.05,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    envMapIntensity: 2.35,
  });

  const claddingMat = new THREE.MeshStandardMaterial({
    color: 0x101620,
    roughness: 0.68,
    metalness: 0.12,
  });

  const arches: WheelArchSpec[] = [
    { z: 1.42, y: 0.39, radius: 0.465, innerHalfWidth: 0.72, outerTrimWidth: 0.995 },
    { z: -1.42, y: 0.39, radius: 0.465, innerHalfWidth: 0.72, outerTrimWidth: 1.00 },
  ];

  const suvStations: LoftStation[] = [
    { z: -2.40, yBottom: 0.32, yRocker: 0.48, yBelt: 0.92, yShoulder: 1.04, yCrown: 1.06, wBottom: 0.68, wRocker: 0.85, wMax: 0.91, wShoulder: 0.78 },
    { z: -2.26, yBottom: 0.25, yRocker: 0.38, yBelt: 0.96, yShoulder: 1.08, yCrown: 1.11, wBottom: 0.76, wRocker: 0.92, wMax: 0.985, wShoulder: 0.84 },
    { z: -1.55, yBottom: 0.23, yRocker: 0.34, yBelt: 0.96, yShoulder: 1.09, yCrown: 1.12, wBottom: 0.78, wRocker: 0.94, wMax: 1.02, wShoulder: 0.86 },
    { z: -0.75, yBottom: 0.23, yRocker: 0.33, yBelt: 0.93, yShoulder: 1.06, yCrown: 1.09, wBottom: 0.78, wRocker: 0.93, wMax: 1.005, wShoulder: 0.85 },
    { z: 0.15, yBottom: 0.23, yRocker: 0.33, yBelt: 0.90, yShoulder: 1.04, yCrown: 1.07, wBottom: 0.78, wRocker: 0.93, wMax: 1.005, wShoulder: 0.85 },
    { z: 0.95, yBottom: 0.23, yRocker: 0.34, yBelt: 0.89, yShoulder: 1.03, yCrown: 1.07, wBottom: 0.77, wRocker: 0.93, wMax: 1.015, wShoulder: 0.84 },
    { z: 1.68, yBottom: 0.24, yRocker: 0.36, yBelt: 0.85, yShoulder: 0.98, yCrown: 1.02, wBottom: 0.75, wRocker: 0.91, wMax: 0.995, wShoulder: 0.81 },
    { z: 2.18, yBottom: 0.26, yRocker: 0.38, yBelt: 0.76, yShoulder: 0.88, yCrown: 0.92, wBottom: 0.68, wRocker: 0.84, wMax: 0.91, wShoulder: 0.73 },
    { z: 2.40, yBottom: 0.29, yRocker: 0.40, yBelt: 0.62, yShoulder: 0.74, yCrown: 0.77, wBottom: 0.58, wRocker: 0.73, wMax: 0.79, wShoulder: 0.62 },
  ];

  group.add(new THREE.Mesh(buildLoftedHullGeometry(suvStations, arches, 2, true), paintMat));
  addWheelWellLiners(group, arches, 0x101620, 0.020);

  // Smooth monotonically narrowing SUV panoramic greenhouse
  const suvGlassStations: LoftStation[] = [
    { z: -2.14, yBottom: 1.05, yRocker: 1.14, yBelt: 1.32, yShoulder: 1.46, yCrown: 1.50, wBottom: 0.78, wRocker: 0.75, wMax: 0.71, wShoulder: 0.60 },
    { z: -1.78, yBottom: 1.06, yRocker: 1.20, yBelt: 1.44, yShoulder: 1.56, yCrown: 1.60, wBottom: 0.80, wRocker: 0.76, wMax: 0.71, wShoulder: 0.59 },
    { z: -0.95, yBottom: 1.05, yRocker: 1.22, yBelt: 1.48, yShoulder: 1.60, yCrown: 1.65, wBottom: 0.81, wRocker: 0.77, wMax: 0.71, wShoulder: 0.59 },
    { z: 0.05, yBottom: 1.03, yRocker: 1.20, yBelt: 1.45, yShoulder: 1.58, yCrown: 1.63, wBottom: 0.81, wRocker: 0.77, wMax: 0.71, wShoulder: 0.59 },
    { z: 0.62, yBottom: 1.02, yRocker: 1.15, yBelt: 1.34, yShoulder: 1.44, yCrown: 1.49, wBottom: 0.80, wRocker: 0.76, wMax: 0.71, wShoulder: 0.60 },
    { z: 1.18, yBottom: 1.00, yRocker: 1.04, yBelt: 1.09, yShoulder: 1.12, yCrown: 1.14, wBottom: 0.78, wRocker: 0.75, wMax: 0.72, wShoulder: 0.61 },
  ];
  group.add(new THREE.Mesh(buildLoftedHullGeometry(suvGlassStations, [], 3, false), glassMat));

  addRoofCantRails(
    group,
    [
      [0.72, 1.03, 1.09],
      [0.69, 1.50, 0.58],
      [0.67, 1.605, -0.05],
      [0.68, 1.595, -0.95],
      [0.70, 1.54, -1.78],
      [0.72, 1.40, -2.10],
    ],
    0.030,
    paintMat,
  );
  const hatchSpoiler = new THREE.Mesh(new THREE.BoxGeometry(1.26, 0.048, 0.20), paintMat);
  hatchSpoiler.position.set(0, 1.525, -2.06);
  hatchSpoiler.rotation.x = 0.12;
  group.add(hatchSpoiler);

  const bPillar = new THREE.BoxGeometry(0.024, 0.42, 0.10);
  for (const side of [-1, 1]) {
    const bp = new THREE.Mesh(bPillar, claddingMat);
    bp.position.set(side * 0.74, 1.30, -0.05);
    bp.rotation.z = side * 0.34;
    group.add(bp);
  }
  addWingMirrors(group, 0.89, 1.05, 0.72, paintMat, claddingMat);

  const wheels: WheelAssemblyRig[] = [
    buildWheelAssembly(-1, -0.88, 1.42, 0.39, 0.255, 0.27, 0x8292a8, 0x475569, 10),
    buildWheelAssembly(1, 0.88, 1.42, 0.39, 0.255, 0.27, 0x8292a8, 0x475569, 10),
    buildWheelAssembly(-1, -0.88, -1.42, 0.39, 0.265, 0.27, 0x8292a8, 0x475569, 10),
    buildWheelAssembly(1, 0.88, -1.42, 0.39, 0.265, 0.27, 0x8292a8, 0x475569, 10),
  ];
  for (const w of wheels) group.add(w.steerPivot);

  const rearSkid = new THREE.Mesh(new THREE.BoxGeometry(1.52, 0.17, 0.09), claddingMat);
  rearSkid.position.set(0, 0.36, -2.375);
  group.add(rearSkid);

  // Contoured curved SUV crimson rear lightbar & amber corner hazard strips
  const taillightMat = new THREE.MeshStandardMaterial({
    color: 0xff2b45,
    emissive: 0xe11d48,
    emissiveIntensity: 1.05,
    roughness: 0.15,
  });
  const suvRearBar = createContouredLightBar(
    [
      [-0.85, 0.985, -2.25],
      [-0.68, 0.99, -2.41],
      [0.0, 0.995, -2.45],
      [0.68, 0.99, -2.41],
      [0.85, 0.985, -2.25],
    ],
    0.022,
    taillightMat,
    0.72,
  );
  group.add(suvRearBar);

  const blinkLeftMat = new THREE.MeshStandardMaterial({
    color: 0xfbbf24,
    emissive: 0xf59e0b,
    emissiveIntensity: 1.4,
    roughness: 0.15,
  });
  const blinkRightMat = new THREE.MeshStandardMaterial({
    color: 0xfbbf24,
    emissive: 0xf59e0b,
    emissiveIntensity: 1.4,
    roughness: 0.15,
  });
  const bLeft = createContouredLightBar(
    [
      [-0.82, 0.915, -2.28],
      [-0.66, 0.92, -2.41],
      [-0.50, 0.92, -2.435],
    ],
    0.015,
    blinkLeftMat,
    0.65,
  );
  const bRight = createContouredLightBar(
    [
      [0.50, 0.92, -2.435],
      [0.66, 0.92, -2.41],
      [0.82, 0.915, -2.28],
    ],
    0.015,
    blinkRightMat,
    0.65,
  );
  group.add(bLeft, bRight);

  // Contoured white front DRL eyebrows for SUV
  const frontLightMat = new THREE.MeshStandardMaterial({
    color: 0xf0f9ff,
    emissive: 0xdbeafe,
    emissiveIntensity: 1.35,
  });
  for (const side of [-1, 1]) {
    const fbar = createContouredLightBar(
      [
        [side * 0.48, 0.785, 2.345],
        [side * 0.69, 0.80, 2.255],
        [side * 0.84, 0.825, 2.065],
      ],
      0.018,
      frontLightMat,
      0.62,
    );
    group.add(fbar);
  }

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.74, 5.42),
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.95,
    }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0, 0.008, 0.0);
  group.add(shadow);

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
        float ring = smoothstep(0.045, 0.015, abs(boxDist)) * (1.0 - smoothstep(0.05, 0.12, abs(boxDist)));
        float cornerMask = step(0.42, p.x) + step(0.56, p.y);
        float edge = clamp(ring * mix(0.48, 1.0, clamp(cornerMask, 0.0, 1.0)), 0.0, 1.0);
        float fill = (1.0 - smoothstep(0.0, 0.14, max(boxDist, 0.0))) * 0.08;
        float glow = edge * (0.85 + 0.15 * sin(uPulse * 4.0)) + fill;
        gl_FragColor = vec4(uColor, glow * uOpacity);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const reticleMesh = new THREE.Mesh(new THREE.PlaneGeometry(2.74, 5.50), reticleMat);
  reticleMesh.rotation.x = -Math.PI / 2;
  reticleMesh.position.set(0, 0.024, 0);
  group.add(reticleMesh);

  const skirtGeo = new THREE.CylinderGeometry(1.42, 1.48, 0.28, 36, 1, true);
  skirtGeo.scale(0.95, 1.0, 1.94);
  const skirtMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0xf59e0b) },
      uOpacity: { value: 0.42 },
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
        float fade = pow(1.0 - vUv.y, 2.2) * smoothstep(0.0, 0.08, vUv.y);
        gl_FragColor = vec4(uColor, fade * uOpacity);
      }
    `,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const skirtMesh = new THREE.Mesh(skirtGeo, skirtMat);
  skirtMesh.position.set(0, 0.14, 0);
  group.add(skirtMesh);

  return {
    group,
    paintMat,
    taillightMat,
    blinkLeftMat,
    blinkRightMat,
    perceptionReticleMat: reticleMat,
    perceptionSkirtMat: skirtMat,
    wheels,
  };
}

/**
 * Builds sculpted matte-ceramic neighboring traffic cars with rounded end bevels
 * and wrinkle-free glass greenhouses (zero boxy/faceted caps).
 */
export function buildAmbientTrafficVehicle(
  kind: 'sedan' | 'suv',
  shadowTex: THREE.Texture,
): AmbientVehicleRig {
  const group = new THREE.Group();

  const clayMat = new THREE.MeshPhysicalMaterial({
    color: 0x8797aa,
    metalness: 0.08,
    roughness: 0.56,
    clearcoat: 0.25,
    clearcoatRoughness: 0.35,
    envMapIntensity: 0.9,
  });

  const darkGlassMat = new THREE.MeshPhysicalMaterial({
    color: 0x16202e,
    metalness: 0.1,
    roughness: 0.18,
    clearcoat: 0.8,
  });

  const wheels: WheelAssemblyRig[] = [];

  if (kind === 'sedan') {
    const stations: LoftStation[] = [
      { z: -2.20, yBottom: 0.24, yRocker: 0.36, yBelt: 0.72, yShoulder: 0.86, yCrown: 0.90, wBottom: 0.62, wRocker: 0.77, wMax: 0.85, wShoulder: 0.68 },
      { z: -1.42, yBottom: 0.17, yRocker: 0.25, yBelt: 0.73, yShoulder: 0.86, yCrown: 0.90, wBottom: 0.70, wRocker: 0.84, wMax: 0.93, wShoulder: 0.76 },
      { z: 0.0, yBottom: 0.17, yRocker: 0.25, yBelt: 0.69, yShoulder: 0.82, yCrown: 0.86, wBottom: 0.70, wRocker: 0.83, wMax: 0.91, wShoulder: 0.75 },
      { z: 1.36, yBottom: 0.17, yRocker: 0.25, yBelt: 0.64, yShoulder: 0.76, yCrown: 0.80, wBottom: 0.68, wRocker: 0.82, wMax: 0.90, wShoulder: 0.72 },
      { z: 2.24, yBottom: 0.20, yRocker: 0.29, yBelt: 0.42, yShoulder: 0.50, yCrown: 0.53, wBottom: 0.50, wRocker: 0.63, wMax: 0.69, wShoulder: 0.50 },
    ];
    group.add(new THREE.Mesh(buildLoftedHullGeometry(stations, [], 3, true), clayMat));

    const cabin: LoftStation[] = [
      { z: -1.70, yBottom: 0.88, yRocker: 0.91, yBelt: 0.94, yShoulder: 0.96, yCrown: 0.98, wBottom: 0.71, wRocker: 0.68, wMax: 0.64, wShoulder: 0.54 },
      { z: -0.75, yBottom: 0.85, yRocker: 0.97, yBelt: 1.16, yShoulder: 1.28, yCrown: 1.34, wBottom: 0.73, wRocker: 0.69, wMax: 0.63, wShoulder: 0.52 },
      { z: 0.35, yBottom: 0.81, yRocker: 0.94, yBelt: 1.13, yShoulder: 1.24, yCrown: 1.30, wBottom: 0.73, wRocker: 0.69, wMax: 0.63, wShoulder: 0.52 },
      { z: 1.05, yBottom: 0.77, yRocker: 0.80, yBelt: 0.84, yShoulder: 0.86, yCrown: 0.88, wBottom: 0.70, wRocker: 0.67, wMax: 0.63, wShoulder: 0.53 },
    ];
    group.add(new THREE.Mesh(buildLoftedHullGeometry(cabin, [], 3, false), darkGlassMat));
  } else {
    const stations: LoftStation[] = [
      { z: -2.26, yBottom: 0.28, yRocker: 0.42, yBelt: 0.90, yShoulder: 1.02, yCrown: 1.05, wBottom: 0.66, wRocker: 0.83, wMax: 0.89, wShoulder: 0.76 },
      { z: -1.35, yBottom: 0.23, yRocker: 0.34, yBelt: 0.92, yShoulder: 1.04, yCrown: 1.07, wBottom: 0.74, wRocker: 0.89, wMax: 0.96, wShoulder: 0.80 },
      { z: 0.20, yBottom: 0.23, yRocker: 0.34, yBelt: 0.88, yShoulder: 1.00, yCrown: 1.03, wBottom: 0.74, wRocker: 0.88, wMax: 0.95, wShoulder: 0.80 },
      { z: 1.50, yBottom: 0.24, yRocker: 0.35, yBelt: 0.82, yShoulder: 0.94, yCrown: 0.98, wBottom: 0.71, wRocker: 0.85, wMax: 0.92, wShoulder: 0.76 },
      { z: 2.26, yBottom: 0.28, yRocker: 0.39, yBelt: 0.62, yShoulder: 0.72, yCrown: 0.75, wBottom: 0.56, wRocker: 0.69, wMax: 0.75, wShoulder: 0.58 },
    ];
    group.add(new THREE.Mesh(buildLoftedHullGeometry(stations, [], 3, true), clayMat));

    const cabin: LoftStation[] = [
      { z: -2.02, yBottom: 1.02, yRocker: 1.12, yBelt: 1.28, yShoulder: 1.42, yCrown: 1.46, wBottom: 0.74, wRocker: 0.71, wMax: 0.66, wShoulder: 0.55 },
      { z: -1.45, yBottom: 1.01, yRocker: 1.16, yBelt: 1.38, yShoulder: 1.52, yCrown: 1.56, wBottom: 0.75, wRocker: 0.72, wMax: 0.66, wShoulder: 0.55 },
      { z: -0.55, yBottom: 1.00, yRocker: 1.18, yBelt: 1.42, yShoulder: 1.55, yCrown: 1.60, wBottom: 0.76, wRocker: 0.72, wMax: 0.67, wShoulder: 0.55 },
      { z: 0.45, yBottom: 0.98, yRocker: 1.13, yBelt: 1.32, yShoulder: 1.44, yCrown: 1.49, wBottom: 0.75, wRocker: 0.71, wMax: 0.67, wShoulder: 0.55 },
      { z: 1.12, yBottom: 0.96, yRocker: 1.00, yBelt: 1.05, yShoulder: 1.08, yCrown: 1.10, wBottom: 0.73, wRocker: 0.70, wMax: 0.66, wShoulder: 0.55 },
    ];
    group.add(new THREE.Mesh(buildLoftedHullGeometry(cabin, [], 3, false), darkGlassMat));
  }

  const tailMat = new THREE.MeshBasicMaterial({ color: 0x9f1239 });
  const ty = kind === 'suv' ? 0.94 : 0.78;
  const tz = kind === 'suv' ? -2.29 : -2.23;
  for (const side of [-1, 1]) {
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.04, 0.04), tailMat);
    tl.position.set(side * 0.56, ty, tz);
    group.add(tl);
  }

  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x0f141d, roughness: 0.85 });
  const r = kind === 'suv' ? 0.36 : 0.32;
  const wheelGeo = new THREE.CylinderGeometry(r, r, 0.22, 18);
  wheelGeo.rotateZ(Math.PI / 2);
  for (const [wx, wz] of [
    [-0.78, 1.32],
    [0.78, 1.32],
    [-0.78, -1.32],
    [0.78, -1.32],
  ]) {
    const wm = new THREE.Mesh(wheelGeo, wheelMat);
    wm.position.set(wx, r, wz);
    group.add(wm);
  }

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.42, 4.95),
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.set(0, 0.008, 0);
  group.add(shadow);

  return { group, wheels };
}
