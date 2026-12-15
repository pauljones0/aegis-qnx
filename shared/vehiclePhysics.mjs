/**
 * Shared deterministic Electric Vehicle longitudinal kinematics + procedural highway traffic engine.
 * Used identically by Node (`server/bridge.mjs` live QNX loop) and Browser (`Offline Sandbox`),
 * ensuring identical EV drive, motor RPM/kW, regenerative braking, and multi-lane cut-in behavior.
 */

export const EV_PARAMS = Object.freeze({
  massKg: 1950,
  wheelRadiusM: 0.34,
  gearRatio: 9.0,
  cdA: 0.62,
  crr: 0.011,
  airDensity: 1.225,
  maxBrakeDecelMps2: 9.2,
  gravity: 9.81,
  dtSec: 0.05,
});

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Compute motor RPM and inverter electrical/mechanical power (kW) from vehicle speed & shaft torque.
 * @param {number} speedMps
 * @param {number} torqueNm
 */
export function computeMotorMetrics(speedMps, torqueNm) {
  const v = Math.max(0, speedMps);
  const wheelOmega = v / EV_PARAMS.wheelRadiusM;
  const motorOmega = wheelOmega * EV_PARAMS.gearRatio;
  const rpm = (motorOmega * 60) / (2 * Math.PI);
  const powerKw = (torqueNm * motorOmega) / 1000;
  return {
    rpm: round2(rpm),
    powerKw: round2(powerKw),
  };
}

/**
 * Integrate one longitudinal + lateral 2D EV step given motor shaft torque (N*m), brake (%), and targetLaneX.
 * @param {{ speedMps: number; posM: number; obstacleDistM: number; collided: boolean; laneX?: number; targetLaneX?: number; yawRad?: number }} lane
 * @param {{ torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number; targetLaneX?: number }} act
 * @param {{ hazard: boolean; leadSpeedMps: number; dt?: number; inLaneHazardDistM?: number | null }} env
 */
export function stepEvLane(lane, act, env) {
  const dt = Number.isFinite(env.dt) && env.dt > 0 ? env.dt : EV_PARAMS.dtSec;
  const curLaneX = Number.isFinite(lane.laneX) ? lane.laneX : 0;
  const rawTargetX = act.targetLaneX ?? lane.targetLaneX ?? curLaneX;
  const curTargetLaneX = Number.isFinite(rawTargetX) ? rawTargetX : curLaneX;
  if (lane.collided) {
    return {
      speedMps: 0,
      posM: Number.isFinite(lane.posM) ? lane.posM : 0,
      obstacleDistM: 0,
      collided: true,
      rpm: 0,
      powerKw: 0,
      laneX: round3(curLaneX),
      targetLaneX: round3(curTargetLaneX),
      yawRad: 0,
    };
  }

  let v = Math.max(0, Number.isFinite(lane.speedMps) ? lane.speedMps : 0);
  const alive = act.alive !== false;
  const rawTorque = Number.isFinite(act.torqueNm) ? act.torqueNm : 0;
  const rawBrake = Number.isFinite(act.brakePct) ? act.brakePct : 0;
  const torqueNm = alive ? rawTorque : 0;
  const brakePct = alive ? Math.max(0, Math.min(100, rawBrake)) : 0;

  // F_drive from electric motor through single-speed reduction gear (9.0:1)
  const fDrive = (torqueNm * EV_PARAMS.gearRatio) / EV_PARAMS.wheelRadiusM;
  // Aero drag + tire rolling resistance (zeroed when stationary)
  const fResist =
    v > 0.01
      ? 0.5 * EV_PARAMS.airDensity * EV_PARAMS.cdA * v * v + EV_PARAMS.crr * EV_PARAMS.massKg * EV_PARAMS.gravity
      : 0;
  // Friction brake force
  const fBrake = (brakePct / 100) * EV_PARAMS.massKg * EV_PARAMS.maxBrakeDecelMps2;

  let accel = (fDrive - fResist - fBrake) / EV_PARAMS.massKg;
  if (v <= 0.05 && fDrive <= fResist + fBrake && torqueNm <= 15) {
    v = 0;
    accel = 0;
  } else {
    v = Math.max(0, Math.min(46.0, v + accel * dt));
  }

  const clampedTargetX = Math.max(-3.8, Math.min(3.8, curTargetLaneX));
  const latDiff = clampedTargetX - curLaneX;
  const maxLatStep = alive && v > 0.4 ? Math.min(4.2, 1.4 + v * 0.14) * dt : 0;
  const nextLaneX = Math.abs(latDiff) <= maxLatStep ? clampedTargetX : curLaneX + Math.sign(latDiff) * maxLatStep;
  const yawRad =
    alive && v > 0.5
      ? round3(Math.max(-0.24, Math.min(0.24, ((nextLaneX - curLaneX) / (v * dt)) * 0.45)))
      : 0;

  const posM = (Number.isFinite(lane.posM) ? lane.posM : 0) + v * dt;
  const prevDist = Number.isFinite(lane.obstacleDistM) ? lane.obstacleDistM : 68;
  const leadV = Number.isFinite(env.leadSpeedMps) ? env.leadSpeedMps : 0;
  let obstacleDistM = env.fresh ? 110 : prevDist - (v - leadV) * dt;
  const hasInLaneRoadHazard = typeof env.inLaneHazardDistM === 'number' && Number.isFinite(env.inLaneHazardDistM);
  let roadHazCrossed = false;
  if (hasInLaneRoadHazard) {
    const hazSpeed = typeof env.inLaneHazardSpeedMps === 'number' && Number.isFinite(env.inLaneHazardSpeedMps) ? env.inLaneHazardSpeedMps : 0;
    const postHazDist = env.inLaneHazardDistM - (v - hazSpeed) * dt;
    if (env.inLaneHazardDistM > -2.5 && postHazDist <= 0) {
      roadHazCrossed = true;
    }
    obstacleDistM = Math.min(obstacleDistM, postHazDist);
  }
  const hazardLaneX = Number.isFinite(env.hazardLaneX) ? env.hazardLaneX : 0;
  const sameCenterAsCutIn = !env.hazard || Math.abs(nextLaneX - hazardLaneX) < 1.35;
  let collided = false;
  let impactSpeedMps = 0;
  if ((env.hazard && sameCenterAsCutIn) || hasInLaneRoadHazard) {
    if (obstacleDistM <= 0 || roadHazCrossed) {
      obstacleDistM = 0;
      collided = true;
      impactSpeedMps = round3(v);
      v = 0;
    }
  } else {
    // Normal highway ACC car-following bounds (keep flowing smoothly through traffic)
    obstacleDistM = Math.max(24, Math.min(110, obstacleDistM));
  }

  const metrics = computeMotorMetrics(v, torqueNm);
  return {
    speedMps: round3(v),
    posM: round3(posM),
    obstacleDistM: round3(obstacleDistM),
    collided,
    ...(collided ? { impactSpeedMps } : {}),
    rpm: metrics.rpm,
    powerKw: metrics.powerKw,
    laneX: round3(nextLaneX),
    targetLaneX: round3(clampedTargetX),
    yawRad,
  };
}

/**
 * Create a deterministic procedural multi-lane highway traffic world.
 * Cars drive smoothly through traffic continuously until a cut-in hazard is triggered.
 */
export function createHighwayWorld(seed = 2026) {
  let rngState = seed >>> 0;
  const nextRand = () => {
    rngState = (rngState * 1664525 + 1013904223) >>> 0;
    return rngState / 0x100000000;
  };

  const vehicles = [];
  const laneOffsets = [-3.6, 0, 3.6, 3.6, -3.6, 0, 3.6, -3.6];
  for (let i = 0; i < laneOffsets.length; i += 1) {
    const lane = laneOffsets[i];
    const baseDist = lane === 0 ? (i === 1 ? 68 : 132) : 22 + i * 19 + nextRand() * 11;
    const baseSpeed = lane === 0 ? 25.5 : 22.0 + nextRand() * 6.5;
    vehicles.push({
      id: i + 1,
      kind: i === 2 ? 'suv' : i % 3 === 0 ? 'suv' : 'sedan',
      laneX: lane,
      relZ: baseDist,
      speedMps: round2(baseSpeed),
      isCutInTarget: false,
      hazardSignaled: false,
    });
  }

  return {
    tick: 0,
    tSec: 0,
    seed,
    hazard: false,
    hazardTick: null,
    faultInjected: false,
    cutInLeadSpeedMps: 4.0,
    mono: {
      speedMps: 25.5,
      posM: 0,
      obstacleDistM: 68.0,
      collided: false,
      rpm: computeMotorMetrics(25.5, 42).rpm,
      powerKw: computeMotorMetrics(25.5, 42).powerKw,
      laneX: 0,
      targetLaneX: 0,
      yawRad: 0,
    },
    qnx: {
      speedMps: 25.5,
      posM: 0,
      obstacleDistM: 68.0,
      collided: false,
      rpm: computeMotorMetrics(25.5, 42).rpm,
      powerKw: computeMotorMetrics(25.5, 42).powerKw,
      laneX: 0,
      targetLaneX: 0,
      yawRad: 0,
    },
    vehicles,
    roadHazards: [],
    nextHazardId: 1,
    rngState,
  };
}

/**
 * Place a static 2D asphalt hazard (construction cone / barrier) ahead in the selected lane.
 */
export function placeRoadHazard(world, { laneX = 0, distM = 42.0, kind = 'cone' } = {}) {
  world.roadHazards = world.roadHazards ?? [];
  const clampedDist = Math.max(12, Math.min(95, Number(distM) || 42));
  const id = world.nextHazardId ?? world.roadHazards.length + 1;
  world.nextHazardId = id + 1;
  const qnxWorldZ = (world.qnx?.posM ?? 0) + clampedDist;
  const monoWorldZ = (world.mono?.posM ?? 0) + clampedDist;
  world.roadHazards.push({
    id,
    laneX: Math.max(-3.8, Math.min(3.8, Number(laneX) || 0)),
    worldZ: qnxWorldZ,
    qnxWorldZ,
    monoWorldZ,
    relZ: clampedDist,
    monoRelZ: clampedDist,
    kind,
  });
  return id;
}

export function clearRoadHazards(world) {
  world.roadHazards = [];
}

/**
 * Trigger a realistic highway cut-in hazard ahead of both vehicles (38m ahead at 4 m/s).
 */
export function triggerCutInHazard(world, distM = 38.0, leadSpeedMps = 4.0, laneX = 0) {
  if (world.hazard) return;
  world.hazard = true;
  // Lane the SUV merges into (centre by default; Drive mode targets the player's lane)
  world.hazardLaneX = Number.isFinite(laneX) ? Math.max(-3.8, Math.min(3.8, laneX)) : 0;
  world.hazardTick = world.tick;
  world.cutInLeadSpeedMps = leadSpeedMps;
  world.mono.obstacleDistM = distM;
  world.qnx.obstacleDistM = distM;

  // Promote an adjacent-lane SUV to merge visibly into the center lane
  let cutInVeh = world.vehicles.find((v) => v.isCutInTarget) ?? world.vehicles[2] ?? world.vehicles[0];
  if (cutInVeh) {
    cutInVeh.isCutInTarget = true;
    cutInVeh.hazardSignaled = true;
    cutInVeh.relZ = distM;
    cutInVeh.speedMps = leadSpeedMps;
  }
}

/**
 * Advance procedural background traffic + 2D EV lanes relative to ego velocity for 1 tick (50 ms).
 */
export function stepHighwayWorld(world, qnxAct, monoAct, rawDt = EV_PARAMS.dtSec, options = {}) {
  const dt = Number.isFinite(rawDt) && rawDt > 0 ? rawDt : EV_PARAMS.dtSec;
  world.tick += 1;
  world.tSec = round2(world.tick * dt);

  // Determine center-lane lead vehicle speed during normal highway cruising
  let cruiseLeadSpeed = 25.6 + Math.sin(world.tick * 0.08) * 1.4;
  if (world.hazard) {
    cruiseLeadSpeed = world.cutInLeadSpeedMps;
  }

  world.roadHazards = (world.roadHazards ?? []).filter(
    (h) => (h.qnxWorldZ ?? h.worldZ) - world.qnx.posM > -14 || (h.monoWorldZ ?? h.worldZ) - world.mono.posM > -14,
  );

  const manualRaw = options.manualInput;
  const manual = manualRaw
    ? {
        active: Boolean(manualRaw.active),
        throttle: Number.isFinite(manualRaw.throttle) ? Math.max(0, Math.min(1, manualRaw.throttle)) : 0,
        brake: Number.isFinite(manualRaw.brake) ? Math.max(0, Math.min(1, manualRaw.brake)) : 0,
        steer: Number.isFinite(manualRaw.steer) ? Math.max(-1, Math.min(1, manualRaw.steer)) : 0,
      }
    : undefined;
  const manualBraking = Boolean(manual?.active && (world.qnx.speedMps < 1.5 || manual.brake > 0));
  const hazLaneX = Number.isFinite(world.hazardLaneX) ? world.hazardLaneX : 0;
  // Drive mode: the cut-in SUV is a real car with its own position (not tied to the ego gap)
  const driveMode = Boolean(options.trafficCollisions);
  const scriptedHazard = world.hazard && !driveMode;
  const inHazLane = (x) => Math.abs((x ?? 0) - hazLaneX) < 1.35;
  const monoManualRaw = options.monoManualInput;
  const monoManual = monoManualRaw && monoManualRaw.active
    ? {
        throttle: Number.isFinite(monoManualRaw.throttle) ? Math.max(0, Math.min(1, monoManualRaw.throttle)) : 0,
        brake: Number.isFinite(monoManualRaw.brake) ? Math.max(0, Math.min(1, monoManualRaw.brake)) : 0,
        steer: Number.isFinite(monoManualRaw.steer) ? Math.max(-1, Math.min(1, monoManualRaw.steer)) : 0,
      }
    : null;

  const findInLaneRoadHazard = (laneObj, isMono) => {
    const lx = laneObj.laneX ?? 0;
    let best = null;
    for (const h of world.roadHazards) {
      if (Math.abs(h.laneX - lx) < 1.35) {
        const wz = isMono ? (h.monoWorldZ ?? h.worldZ) : (h.qnxWorldZ ?? h.worldZ);
        const d = wz - laneObj.posM;
        if (d > -2.5 && (best === null || d < best.distM)) {
          best = { distM: d, speedMps: 0 };
        }
      }
    }
    for (const v of world.vehicles) {
      if (v.isCutInTarget && world.hazard && !driveMode) continue;
      if (isMono && manualBraking && Math.abs(v.laneX) < 1.35) continue;
      if (Math.abs(v.laneX - lx) < 1.35) {
        const d = isMono ? v.relZ + (world.qnx.posM - laneObj.posM) : v.relZ;
        if (d > -2.5 && d < (driveMode ? 120 : 32.0) && (best === null || d < best.distM)) {
          best = { distM: d, speedMps: v.speedMps };
        }
      }
    }
    return best;
  };

  let qnxAdjLeft = 95.0;
  let qnxAdjRight = 95.0;
  for (const v of world.vehicles) {
    if (v.relZ > -6 && v.relZ <= 120) {
      const clearD = Math.max(0, v.relZ);
      if (v.laneX < -1.5 && clearD < qnxAdjLeft) qnxAdjLeft = round2(clearD);
      if (v.laneX > 1.5 && clearD < qnxAdjRight) qnxAdjRight = round2(clearD);
    }
  }
  for (const h of world.roadHazards) {
    const hd = (h.qnxWorldZ ?? h.worldZ) - world.qnx.posM;
    if (hd > -4 && hd <= 120) {
      const clearD = Math.max(0, hd);
      if (h.laneX < -1.5 && clearD < qnxAdjLeft) qnxAdjLeft = round2(clearD);
      if (h.laneX > 1.5 && clearD < qnxAdjRight) qnxAdjRight = round2(clearD);
    }
  }

  let effectiveQnxAct = { ...qnxAct };
  let effectiveMonoAct = { ...monoAct };

  const motorFunctional = options.qnxMotorAlive !== false && !options.qnxWatchdogTripped;
  if (manual?.active) {
    const steerDelta = (manual.steer ?? 0) * 4.5 * dt;
    const baseTarget = Math.max(-3.8, Math.min(3.8, (world.qnx.targetLaneX ?? 0) + steerDelta));
    effectiveQnxAct.targetLaneX = baseTarget;
    if (!motorFunctional) {
      effectiveQnxAct.torqueNm = 0;
      effectiveQnxAct.brakePct = 100;
    } else if (manual.brake > 0) {
      effectiveQnxAct.torqueNm = -45;
      effectiveQnxAct.brakePct = Math.max(effectiveQnxAct.brakePct ?? 0, manual.brake * 100);
    } else if (manual.throttle > 0) {
      effectiveQnxAct.torqueNm = 165 * manual.throttle;
      effectiveQnxAct.brakePct = 0;
    } else if (options.trafficCollisions && world.qnx.speedMps >= 0.8) {
      // Drive mode: no pedal = cruise control (planner holds speed), so you only steer through traffic
    } else {
      // Neutral coast/hold when no pedal key is pressed so braking to 0 stays stopped
      effectiveQnxAct.torqueNm = 0;
      effectiveQnxAct.brakePct = world.qnx.speedMps < 0.8 ? 35 : 0;
    }
    const qnxRoadHazard = findInLaneRoadHazard(world.qnx, false);
    const inLaneThreat =
      (scriptedHazard && inHazLane(world.qnx.laneX) && world.qnx.obstacleDistM < 22) ||
      (qnxRoadHazard !== null && qnxRoadHazard.distM < 22);
    // Drive mode: last-ditch AEB only (time-to-collision based) so a human can still crash by steering
    const closing = world.qnx.speedMps - (scriptedHazard && inHazLane(world.qnx.laneX) ? (world.cutInLeadSpeedMps ?? 4) : (qnxRoadHazard?.speedMps ?? 0));
    const threatDist = Math.min(
      scriptedHazard && inHazLane(world.qnx.laneX) ? world.qnx.obstacleDistM : Infinity,
      qnxRoadHazard ? qnxRoadHazard.distM : Infinity,
    );
    // Brake when the remaining gap is about the stopping distance at full braking (plus a 5 m margin)
    const lastDitch = threatDist < Math.max(7, (Math.max(0, closing) ** 2) / (2 * EV_PARAMS.maxBrakeDecelMps2 * 0.85) + 5);
    if (options.trafficCollisions ? (options.aebAssist !== false && lastDitch) : inLaneThreat) {
      // QNX safety actuator envelope holds AEB down to 0.0 m/s when obstacle is imminent
      effectiveQnxAct.torqueNm = 0;
      effectiveQnxAct.brakePct = 100;
    }
  } else if (options.evasiveEnabled && motorFunctional) {
    const qnxRoadHazard = findInLaneRoadHazard(world.qnx, false);
    const blockedHere =
      (world.hazard && inHazLane(world.qnx.laneX) && world.qnx.obstacleDistM < 42) ||
      (qnxRoadHazard !== null && qnxRoadHazard.distM < 42);
    if (blockedHere && Math.abs(world.qnx.laneX ?? 0) < 1.2) {
      if (qnxAdjLeft >= 36) effectiveQnxAct.targetLaneX = -3.8;
      else if (qnxAdjRight >= 36) effectiveQnxAct.targetLaneX = 3.8;
    }
  }

  // Same human driving the single-process car: inputs only reach the wheels while its one process is alive
  if (monoManual && effectiveMonoAct.alive !== false) {
    effectiveMonoAct.targetLaneX = Math.max(-3.8, Math.min(3.8, (world.mono.targetLaneX ?? 0) + monoManual.steer * 4.5 * dt));
    const surging = (effectiveMonoAct.torqueNm ?? 0) >= 200;
    if (!surging) {
      const plannerBrake = effectiveMonoAct.brakePct ?? 0;
      if (monoManual.brake > 0) {
        effectiveMonoAct.torqueNm = -45;
        effectiveMonoAct.brakePct = Math.max(plannerBrake, monoManual.brake * 100);
      } else if (monoManual.throttle > 0) {
        effectiveMonoAct.torqueNm = 165 * monoManual.throttle;
        effectiveMonoAct.brakePct = 0;
      } else if (world.mono.speedMps < 0.8) {
        effectiveMonoAct.torqueNm = 0;
        effectiveMonoAct.brakePct = 35;
      }
    }
  }

  const qnxRoadDist = findInLaneRoadHazard(world.qnx, false);
  const monoRoadDist = findInLaneRoadHazard(world.mono, true);

  world.qnx = stepEvLane(world.qnx, effectiveQnxAct, {
    hazardLaneX: hazLaneX,
    hazard: scriptedHazard,
    fresh: driveMode,
    leadSpeedMps: cruiseLeadSpeed,
    dt,
    inLaneHazardDistM: qnxRoadDist?.distM ?? null,
    inLaneHazardSpeedMps: qnxRoadDist?.speedMps ?? 0,
  });
  world.mono = stepEvLane(world.mono, effectiveMonoAct, {
    hazardLaneX: hazLaneX,
    hazard: scriptedHazard,
    fresh: driveMode,
    leadSpeedMps: cruiseLeadSpeed,
    dt,
    inLaneHazardDistM: monoRoadDist?.distM ?? null,
    inLaneHazardSpeedMps: monoRoadDist?.speedMps ?? 0,
  });

  for (const h of world.roadHazards) {
    h.relZ = round2((h.qnxWorldZ ?? h.worldZ) - world.qnx.posM);
    h.monoRelZ = round2((h.monoWorldZ ?? h.worldZ) - world.mono.posM);
  }

  const qnxVel = world.qnx.speedMps;
  let adjLeft = 95.0;
  let adjRight = 95.0;
  let trackCount = 0;

  for (const v of world.vehicles) {
    if (v.isCutInTarget && world.hazard && driveMode) {
      v.laneX = v.laneX + (hazLaneX - v.laneX) * 0.28;
      v.speedMps = world.cutInLeadSpeedMps;
      v.relZ += (v.speedMps - qnxVel) * dt;
    } else if (v.isCutInTarget && world.hazard) {
      v.laneX = v.laneX + (hazLaneX - v.laneX) * 0.28;
      v.relZ = world.qnx.obstacleDistM;
      v.speedMps = world.cutInLeadSpeedMps;
    } else {
      v.relZ += (v.speedMps - qnxVel) * dt;
      // Smoothly wrap cars in side/front lanes ahead of ego (never teleport behind stopped car)
      if (v.relZ < -18) {
        v.relZ = 145 + (v.id % 4) * 18;
      } else if (v.relZ > 185) {
        v.relZ = 155 + (v.id % 4) * 14;
      }
      // Subtle speed wave on adjacent cars
      if (v.laneX !== 0) {
        v.speedMps = Math.max(18.0, Math.min(31.0, v.speedMps + Math.sin(world.tick * 0.05 + v.id) * 0.04));
      } else if (!world.hazard && !driveMode) {
        v.relZ = Math.max(world.qnx.obstacleDistM + (v.id === 6 ? 55 : 0), 30);
      }
    }

    if (v.relZ > 0 && v.relZ <= 120) {
      trackCount += 1;
      if (v.laneX < -1.5 && v.relZ < adjLeft) adjLeft = round2(v.relZ);
      if (v.laneX > 1.5 && v.relZ < adjRight) adjRight = round2(v.relZ);
    }
  }

  // Drive mode: side-swipes and rear-ends against any traffic car count as crashes
  if (options.trafficCollisions) {
    const swipe = (car, isMono) => {
      if (car.collided) return;
      for (const v of world.vehicles) {
        const dz = isMono ? v.relZ + (world.qnx.posM - car.posM) : v.relZ;
        if (Math.abs(v.laneX - (car.laneX ?? 0)) < 1.8 && dz > -4.4 && dz < 4.4) {
          car.impactSpeedMps = round3(car.speedMps);
          car.collided = true;
          car.speedMps = 0;
          car.obstacleDistM = 0;
          car.rpm = 0;
          car.powerKw = 0;
          car.yawRad = 0;
          return;
        }
      }
    };
    swipe(world.qnx, false);
    swipe(world.mono, true);
  }

  return {
    tick: world.tick,
    tSec: world.tSec,
    hazard: world.hazard || world.roadHazards.length > 0,
    leadSpeedMps: round2(cruiseLeadSpeed),
    trackCount: Math.max(1, trackCount + world.roadHazards.length),
    adjLeftDistM: round2(Math.min(adjLeft, qnxAdjLeft)),
    adjRightDistM: round2(Math.min(adjRight, qnxAdjRight)),
    laneOffsetM: round3(world.qnx.laneX ?? Math.sin(world.tick * 0.14) * 0.06),
    effectiveQnxAct,
    effectiveMonoAct,
  };
}
