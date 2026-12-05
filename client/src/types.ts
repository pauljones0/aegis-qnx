export type ScenarioId = 'kill_lidar' | 'segv_planner' | 'cpu_flood' | 'rogue_brake' | 'chaos_storm';

export type TransportMode = 'replay' | 'live';

export type QnxSandboxId = 'lidar' | 'planner' | 'brake' | 'infotainment';

export interface QnxProcInfo {
  alive: boolean;
  pid: number;
  uid?: number;
  prio: number;
  real_prio: number;
  state: string;
  restarts: number;
  last_signal: number;
}

export interface MonoState {
  alive: boolean;
  pid: number;
  uid?: number;
  last_signal: number;
  brake_pct: number;
  steer_rad: number;
  aeb_active: boolean;
  prio: number;
  state: string;
}

export interface WorldLaneState {
  speed_mps: number;
  obstacle_dist_m: number;
  pos_m: number;
  collided: boolean;
}

export interface TelemetryEvent {
  tick: number;
  msg: string;
}

export interface TelemetryFrame {
  scenario: ScenarioId;
  tick: number;
  t_sec: number;
  hazard: boolean;
  fault_injected: boolean;
  mono_world: WorldLaneState;
  qnx_world: WorldLaneState;
  mono: MonoState;
  qnx: {
    brake_pct: number;
    steer_rad: number;
    aeb_active: boolean;
    watchdog_tripped: boolean;
    rogue_blocks: number;
    respawn_count: number;
    last_cmd_tick: number;
    ability?: string;
    procs: {
      brake: QnxProcInfo;
      lidar: QnxProcInfo;
      planner: QnxProcInfo;
      infotainment: QnxProcInfo;
    };
  };
  events: TelemetryEvent[];
}

export interface ScenarioChapter {
  tick: number;
  label: string;
}

export interface ScenarioSpec {
  id: ScenarioId;
  shortLabel: string;
  triggerLabel: string;
  title: string;
  faultTag: string;
  ffiAxis: string;
  approachStory: string;
  faultStory: string;
  safeStopStory: string;
  shieldTag: string;
  activeSandbox: QnxSandboxId;
  chapters: ScenarioChapter[];
  qnxApis: string[];
}

export interface CaptureChecksum {
  file: string;
  sha256: string;
  verified?: boolean;
}

export interface EvidenceData {
  uname: string;
  pidin: string;
  abilities?: string;
  slog2info: string;
  checksums: CaptureChecksum[];
}
