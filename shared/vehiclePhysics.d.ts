export interface EvLanePhysicsState {
  speedMps: number;
  posM: number;
  obstacleDistM: number;
  collided: boolean;
  impactSpeedMps?: number;
  rpm: number;
  powerKw: number;
  laneX?: number;
  targetLaneX?: number;
  yawRad?: number;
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

export interface RoadHazardState {
  id: number;
  laneX: number;
  worldZ: number;
  relZ: number;
  monoRelZ?: number;
  kind: string;
}

export interface HighwayWorld {
  tick: number;
  tSec: number;
  seed: number;
  hazard: boolean;
  hazardTick: number | null;
  hazardLaneX?: number;
  faultInjected: boolean;
  cutInLeadSpeedMps: number;
  mono: EvLanePhysicsState;
  qnx: EvLanePhysicsState;
  vehicles: TrafficVehicleState[];
  roadHazards?: RoadHazardState[];
  nextHazardId?: number;
  rngState: number;
}

export function computeMotorMetrics(speedMps: number, torqueNm: number): { rpm: number; powerKw: number };

export function stepEvLane(
  lane: {
    speedMps: number;
    posM: number;
    obstacleDistM: number;
    collided: boolean;
    laneX?: number;
    targetLaneX?: number;
    yawRad?: number;
  },
  act: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number; targetLaneX?: number },
  env: { hazard: boolean; leadSpeedMps: number; dt?: number; inLaneHazardDistM?: number | null },
): EvLanePhysicsState;

export function createHighwayWorld(seed?: number): HighwayWorld;

export function placeRoadHazard(
  world: HighwayWorld,
  opts?: { laneX?: number; distM?: number; kind?: string },
): number;

export function clearRoadHazards(world: HighwayWorld): void;

export function triggerCutInHazard(world: HighwayWorld, distM?: number, leadSpeedMps?: number, laneX?: number): void;

export function stepHighwayWorld(
  world: HighwayWorld,
  qnxAct: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number; targetLaneX?: number },
  monoAct: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number; targetLaneX?: number },
  dt?: number,
  options?: {
    evasiveEnabled?: boolean;
    manualInput?: { active: boolean; throttle: number; brake: number; steer: number };
    monoManualInput?: { active: boolean; throttle: number; brake: number; steer: number } | null;
    trafficCollisions?: boolean;
    aebAssist?: boolean;
    qnxMotorAlive?: boolean;
    qnxWatchdogTripped?: boolean;
  },
): {
  tick: number;
  tSec: number;
  hazard: boolean;
  leadSpeedMps: number;
  trackCount: number;
  adjLeftDistM: number;
  adjRightDistM: number;
  laneOffsetM: number;
  effectiveQnxAct: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number; targetLaneX?: number };
  effectiveMonoAct: { torqueNm: number; brakePct: number; alive?: boolean; regenPct?: number; targetLaneX?: number };
};
