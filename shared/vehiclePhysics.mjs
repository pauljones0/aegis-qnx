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
 * Integrate one longitudinal EV step given electric motor shaft torque (N*m) and brake (%).
 * @param {{ speedMps: number; posM: number; obstacleDistM: number; collided: boolean }} lane
 * @param {{ torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number }} act
 * @param {{ hazard: boolean; leadSpeedMps: number; dt?: number }} env
 */
export function stepEvLane(lane, act, env) {
  const dt = env.dt ?? EV_PARAMS.dtSec;
  if (lane.collided) {
    return {
      speedMps: 0,
      posM: lane.posM,
      obstacleDistM: 0,
      collided: true,
      rpm: 0,
      powerKw: 0,
    };
  }

  let v = Math.max(0, lane.speedMps);
  const alive = act.alive !== false;
  const torqueNm = alive ? act.torqueNm : 0;
  const brakePct = alive ? Math.max(0, Math.min(100, act.brakePct)) : 0;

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

  const posM = lane.posM + v * dt;
  let obstacleDistM = lane.obstacleDistM - (v - env.leadSpeedMps) * dt;
  let collided = false;
  if (env.hazard) {
    if (obstacleDistM <= 0) {
      obstacleDistM = 0;
      collided = true;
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
    rpm: metrics.rpm,
    powerKw: metrics.powerKw,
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
    },
    qnx: {
      speedMps: 25.5,
      posM: 0,
      obstacleDistM: 68.0,
      collided: false,
      rpm: computeMotorMetrics(25.5, 42).rpm,
      powerKw: computeMotorMetrics(25.5, 42).powerKw,
    },
    vehicles,
    rngState,
  };
}

/**
 * Trigger a realistic highway cut-in hazard ahead of both vehicles (38m ahead at 4 m/s).
 */
export function triggerCutInHazard(world, distM = 38.0, leadSpeedMps = 4.0) {
  if (world.hazard) return;
  world.hazard = true;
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
 * Advance procedural background traffic relative to ego velocity for 1 tick (50 ms).
 */
export function stepHighwayWorld(world, qnxAct, monoAct, dt = EV_PARAMS.dtSec) {
  world.tick += 1;
  world.tSec = round2(world.tick * dt);

  // Determine center-lane lead vehicle speed during normal highway cruising
  let cruiseLeadSpeed = 25.6 + Math.sin(world.tick * 0.08) * 1.4;
  if (world.hazard) {
    cruiseLeadSpeed = world.cutInLeadSpeedMps;
  }

  world.qnx = stepEvLane(world.qnx, qnxAct, { hazard: world.hazard, leadSpeedMps: cruiseLeadSpeed, dt });
  world.mono = stepEvLane(world.mono, monoAct, { hazard: world.hazard, leadSpeedMps: cruiseLeadSpeed, dt });

  const qnxVel = world.qnx.speedMps;
  let adjLeft = 95.0;
  let adjRight = 95.0;
  let trackCount = 0;

  for (const v of world.vehicles) {
    if (v.isCutInTarget && world.hazard) {
      v.laneX = v.laneX + (0 - v.laneX) * 0.28;
      v.relZ = world.qnx.obstacleDistM;
      v.speedMps = world.cutInLeadSpeedMps;
    } else {
      v.relZ += (v.speedMps - qnxVel) * dt;
      // Smoothly wrap cars in side/front lanes so highway traffic feels endless
      if (v.relZ < -18) {
        v.relZ = 145 + (v.id % 4) * 18;
      } else if (v.relZ > 185) {
        v.relZ = -10;
      }
      // Subtle speed wave on adjacent cars
      if (v.laneX !== 0) {
        v.speedMps = Math.max(18.0, Math.min(31.0, v.speedMps + Math.sin(world.tick * 0.05 + v.id) * 0.04));
      } else if (!world.hazard) {
        v.relZ = Math.max(world.qnx.obstacleDistM + (v.id === 6 ? 55 : 0), 30);
      }
    }

    if (v.relZ > 0 && v.relZ <= 120) {
      trackCount += 1;
      if (v.laneX < -1.5 && v.relZ < adjLeft) adjLeft = round2(v.relZ);
      if (v.laneX > 1.5 && v.relZ < adjRight) adjRight = round2(v.relZ);
    }
  }

  return {
    tick: world.tick,
    tSec: world.tSec,
    hazard: world.hazard,
    leadSpeedMps: round2(cruiseLeadSpeed),
    trackCount: Math.max(1, trackCount),
    adjLeftDistM: round2(adjLeft),
    adjRightDistM: round2(adjRight),
    laneOffsetM: round3(Math.sin(world.tick * 0.14) * 0.06),
  };
}
