export type ScenarioId =
  | 'baseline_cruise'
  | 'kill_lidar'
  | 'segv_planner'
  | 'cpu_flood'
  | 'rogue_brake'
  | 'rogue_motor'
  | 'chaos_storm';

export type TransportMode = 'replay' | 'live';

export type TargetConnectionMode =
  | 'offline'
  | 'qemu'
  | 'tcp_guardian'
  | 'qconn'
  | 'ssh_tracelogger'
  | 'trace_file';

export type QnxSandboxId = 'lidar' | 'planner' | 'motor' | 'brake' | 'infotainment';

export type FaultChipId =
  | 'kill_lidar'
  | 'segv_planner'
  | 'cpu_flood'
  | 'rogue_brake'
  | 'rogue_motor'
  | 'kill_motor'
  | 'cutin_hazard';

export type HighwayPhase = 'cruising' | 'hazard' | 'panic' | 'safe_stop' | 'collided';

export interface QnxProcInfo {
  alive: boolean;
  pid: number;
  uid?: number;
  prio: number;
  real_prio: number;
  sched_policy?: string;
  secpol_type?: string;
  state: string;
  restarts: number;
  last_signal: number;
}

export interface QnxMotorState {
  torque_nm: number;
  rpm: number;
  power_kw: number;
  regen_pct: number;
  torque_cut: boolean;
  watchdog_tripped: boolean;
  rogue_blocks: number;
  last_err?: number;
  ability_denied_uid?: number;
  ability_denied_pid?: number;
}

export interface MonoState {
  alive: boolean;
  pid: number;
  uid?: number;
  last_signal: number;
  brake_pct: number;
  motor_torque_nm?: number;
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
  lane_x?: number;
  target_lane?: number;
  rpm?: number;
  power_kw?: number;
}

export interface TrafficSnapshotItem {
  id: number;
  kind: 'sedan' | 'suv';
  laneX: number;
  relZ: number;
  speedMps: number;
  hazardSignaled?: boolean;
}

export interface RoadHazardSnapshotItem {
  id: number;
  laneX: number;
  relZ: number;
  monoRelZ?: number;
  kind: string;
}

export interface ManualDriveInput {
  active: boolean;
  throttle: number;
  brake: number;
  steer: number;
}

export interface TelemetryEvent {
  tick: number;
  msg: string;
}

export interface WireTapRecord {
  op: string;
  target: string;
  err: number;
  corr_id?: number;
  hex: string;
  simulated?: boolean;
  source_role?: 'infotainment' | 'planner' | 'guardian' | 'motor' | 'brake';
}

export interface TelemetryFrame {
  scenario: ScenarioId;
  tick: number;
  t_sec: number;
  hazard: boolean;
  fault_injected: boolean;
  lead_speed_mps?: number;
  traffic?: TrafficSnapshotItem[];
  road_hazards?: RoadHazardSnapshotItem[];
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
    secpol_active?: boolean;
    secpol_immutable?: boolean;
    secpol_id?: string;
    shm_rays?: number;
    shm_hijack_blocks?: number;
    shm_hijack_err?: number;
    motor?: QnxMotorState;
    procs: {
      brake: QnxProcInfo;
      motor?: QnxProcInfo;
      lidar: QnxProcInfo;
      planner: QnxProcInfo;
      infotainment: QnxProcInfo;
    };
  };
  events: TelemetryEvent[];
  wire_taps?: WireTapRecord[];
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
  secpolTypes?: string;
  abilities?: string;
  slog2info: string;
  checksums: CaptureChecksum[];
}

export interface TargetConnectionStatus {
  ok: boolean;
  mode: TargetConnectionMode;
  host: string;
  port: number;
  qemuConnected: boolean;
  qemuBooting: boolean;
  sshStreaming?: boolean;
  transport: string;
  qnxRelease: string;
  targetMeta?: {
    protocol?: string;
    banner?: string;
    services?: string;
    sysinfo?: string;
    target?: string;
    snapshot?: string;
  } | null;
  error?: string | null;
}

export interface InjectedCommandSpec {
  action: 'kill' | 'segv' | 'hog' | 'devctl' | 'storm' | 'hazard' | 'reset';
  proc?: 'brake' | 'motor' | 'lidar' | 'planner' | 'infotainment' | 'mono';
  signal?: number;
  target?: 'brake' | 'motor';
  uid?: number;
  dcmd?: number;
  brake_pct?: number;
  torque_nm?: number;
  aeb_active?: number;
  hex?: string;
  summary?: string;
}
