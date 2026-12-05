export interface EvLanePhysicsState {
  speedMps: number;
  posM: number;
  obstacleDistM: number;
  collided: boolean;
  rpm: number;
  powerKw: number;
}

export interface TrafficVehicleState {
  id: number;
  kind: 'sedan' | 'suv';
  laneX: number;
  relZ: number;
  speedMps: number;
  isCutInTarget: boolean;
  hazardSignaled: boolean;
}

export interface HighwayWorld {
  tick: number;
  tSec: number;
  seed: number;
  hazard: boolean;
  hazardTick: number | null;
  faultInjected: boolean;
  cutInLeadSpeedMps: number;
  mono: EvLanePhysicsState;
  qnx: EvLanePhysicsState;
  vehicles: TrafficVehicleState[];
  rngState: number;
}

export function computeMotorMetrics(speedMps: number, torqueNm: number): { rpm: number; powerKw: number };

export function stepEvLane(
  lane: { speedMps: number; posM: number; obstacleDistM: number; collided: boolean },
  act: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number },
  env: { hazard: boolean; leadSpeedMps: number; dt?: number },
): EvLanePhysicsState;

export function createHighwayWorld(seed?: number): HighwayWorld;

export function triggerCutInHazard(world: HighwayWorld, distM?: number, leadSpeedMps?: number): void;

export function stepHighwayWorld(
  world: HighwayWorld,
  qnxAct: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number },
  monoAct: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number },
  dt?: number,
): {
  tick: number;
  tSec: number;
  hazard: boolean;
  leadSpeedMps: number;
  trackCount: number;
  adjLeftDistM: number;
  adjRightDistM: number;
  laneOffsetM: number;
};
