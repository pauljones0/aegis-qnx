import type { FaultChipId, QnxSandboxId, ScenarioId, ScenarioSpec } from '../types';

export const SCENARIOS: Record<ScenarioId, ScenarioSpec> = {
  baseline_cruise: {
    id: 'baseline_cruise',
    shortLabel: 'Highway Cruise',
    triggerLabel: 'Resume Autonomous Highway',
    title: 'Continuous Highway ACC + EV Drive',
    faultTag: 'Nominal multi-lane cruising (0 injected faults)',
    ffiAxis: 'Nominal Parity Baseline',
    approachStory: 'Cruising at 57 mph — Single-process car runs 5 tasks in 1 shared heap; QNX 8.0 isolates 5 ECUs with kernel abilities. Click or drag any fault below!',
    faultStory: 'Normal ACC traction + LiDAR/Motor/Brake IPC operating smoothly.',
    safeStopStory: 'Continuous autonomous cruising nominal.',
    shieldTag: '5 Isolated ECU Processes',
    activeSandbox: 'lidar',
    chapters: [],
    qnxApis: ['DCMD_AEGIS_WAIT_SCAN (_RESMGR_NOREPLY)', 'DCMD_AEGIS_SET_TORQUE', 'DCMD_AEGIS_SET_CMD'],
  },
  kill_lidar: {
    id: 'kill_lidar',
    shortLabel: 'Kill LiDAR',
    triggerLabel: 'Kill LiDAR (SIGKILL)',
    title: 'Sensor Kill (SIGKILL)',
    faultTag: 'SIGKILL hits LiDAR sensor server',
    ffiAxis: 'Fault & Crash Containment',
    approachStory: 'Both vehicles cruise at 57 mph ahead of a sudden lane cut-in.',
    faultStory:
      'LiDAR killed — Single-process car dies whole; QNX Motor & Brake 35ms watchdogs cut torque and hold 100% AEB while Guardian respawns LiDAR.',
    safeStopStory: 'QNX stopped cleanly after respawning LiDAR; the single-process car died on SIGKILL (0.00 m).',
    shieldTag: '35ms Watchdog Hold',
    activeSandbox: 'lidar',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'SIGKILL' },
      { tick: 24, label: 'Respawn' },
      { tick: 74, label: 'Safe Stop' },
    ],
    qnxApis: ['PROCMGR_EVENT_PROCESS_DEATH', 'DCMD_AEGIS_WAIT_SCAN (_RESMGR_NOREPLY)', 'DCMD_AEGIS_TORQUE_CUT'],
  },
  segv_planner: {
    id: 'segv_planner',
    shortLabel: 'Crash Planner',
    triggerLabel: 'Crash Planner (SIGSEGV)',
    title: 'Planner Fault (SIGSEGV)',
    faultTag: 'Null-pointer SIGSEGV in path planner',
    ffiAxis: 'Spatial Memory Isolation',
    approachStory: 'Both vehicles approach the merging crossover at 57 mph.',
    faultStory:
      'Memory crash in Planner — Single-process car crashes whole; QNX MMU isolates the fault, cuts motor torque, and restarts Planner.',
    safeStopStory: 'QNX MMU contained the memory fault and stopped cleanly; the single-process car crashed on SIGSEGV (0.00 m).',
    shieldTag: 'MMU Memory Sandbox',
    activeSandbox: 'planner',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'SIGSEGV' },
      { tick: 23, label: 'Respawn' },
      { tick: 74, label: 'Safe Stop' },
    ],
    qnxApis: ['MMU address-space isolation', 'PROCMGR_EVENT_PROCESS_DEATH', 'MsgRegisterEvent'],
  },
  cpu_flood: {
    id: 'cpu_flood',
    shortLabel: 'CPU Flood',
    triggerLabel: 'Flood CPU (Priority Starvation)',
    title: 'CPU Saturation (Priority & Lock Contention)',
    faultTag: 'Unprivileged infotainment floods CPU at prio 10',
    ffiAxis: 'Temporal / Scheduling Isolation',
    approachStory: 'Both infotainment workloads prepare a high-load compute burst.',
    faultStory:
      'Infotainment maxes CPU — Single-process car freezes on a shared lock; QNX fixed priorities (18/17/16/14 > 10) keep braking & motor responsive.',
    safeStopStory: 'QNX fixed priorities kept AEB active for a clean safe stop; the single-process car stalled (0.00 m).',
    shieldTag: 'Priority 18>17 Lock',
    activeSandbox: 'infotainment',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'CPU Flood' },
      { tick: 42, label: 'AEB Hold' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['_NTO_CHF_FIXED_PRIORITY (18/17/16/14 vs 10)', 'PROCMGR_AID_PRIORITY lock (1-10)', 'DCMD_PROC_TIDSTATUS'],
  },
  rogue_brake: {
    id: 'rogue_brake',
    shortLabel: 'Rogue Brake',
    triggerLabel: 'Spoof Brake Release (EPERM)',
    title: 'Rogue Brake Release (Kernel Ability EPERM)',
    faultTag: 'Compromised UID-200 sends brake_pct = 0%',
    ffiAxis: 'Privilege & Capability Isolation',
    approachStory: 'Compromised infotainment prepares an unauthorized actuator write.',
    faultStory:
      'Compromised infotainment sends 0% brake — Single-process obeys; QNX capability firewall blocks it (EPERM).',
    safeStopStory: 'Kernel capability blocked spoofed release (EPERM) for a safe stop; the single-process car zeroed brakes (0.00 m).',
    shieldTag: 'EPERM Brake Firewall',
    activeSandbox: 'brake',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'EPERM Block' },
      { tick: 45, label: 'AEB Active' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['procmgr_ability_create(6 custom abilities)', 'iofunc_client_info_able', 'slog2f EPERM audit'],
  },
  rogue_motor: {
    id: 'rogue_motor',
    shortLabel: 'Rogue Motor +350Nm',
    triggerLabel: 'Spoof Motor +350 N·m (EPERM)',
    title: 'Rogue Electric Motor Surge (Kernel Ability EPERM)',
    faultTag: 'Compromised UID-200 sends +350 N·m traction torque',
    ffiAxis: 'Privilege & Drivetrain Isolation',
    approachStory: 'Compromised infotainment attempts an unauthorized inverter torque command.',
    faultStory:
      'Compromised UID-200 commands +350 N·m — Single-process car surges forward into hazard; QNX aegis-motor rejects with EPERM & AEB holds torque cut.',
    safeStopStory: 'aegis-motor enforced aegis/motor_write (EPERM) & stopped safely while Single-process car accelerated to impact.',
    shieldTag: 'EPERM Motor Firewall',
    activeSandbox: 'motor',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'Motor EPERM' },
      { tick: 45, label: 'Torque Cut' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['aegis/motor_write (iofunc_client_info_able)', 'DCMD_AEGIS_TORQUE_CUT', 'slog2f + TraceEvent'],
  },
  chaos_storm: {
    id: 'chaos_storm',
    shortLabel: 'Chaos Storm',
    triggerLabel: 'Chaos Storm (All Faults)',
    title: 'Chaos Storm (All Simultaneous Faults)',
    faultTag: 'CPU Flood + Rogue Brake & Motor + SIGKILL + SIGSEGV',
    ffiAxis: 'Full ISO 26262 FFI Compound Faults',
    approachStory: 'Cruising at 57 mph — multi-ECU Chaos Storm armed.',
    faultStory:
      'Simultaneous attacks — Single-process dies; QNX blocks brake & motor spoofs, cuts torque, holds AEB, and respawns servers.',
    safeStopStory:
      'QNX survived 2 crashes, 2 EPERM spoofs & CPU flood — safe stop at 12.76 m; the single-process car crashed (0.00 m).',
    shieldTag: 'Full 4-Layer FFI Shield',
    activeSandbox: 'brake',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'Storm Hit' },
      { tick: 26, label: 'Respawn' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['aegis/brake_write & motor_write EPERM', 'PROCMGR_EVENT dual respawn', '35ms kernel watchdogs'],
  },
};

export const SCENARIO_ORDER: ScenarioId[] = [
  'kill_lidar',
  'segv_planner',
  'cpu_flood',
  'rogue_brake',
  'rogue_motor',
  'chaos_storm',
];

export interface SandboxDescriptor {
  id: QnxSandboxId;
  title: string;
  binary: string;
  defaultUid: number;
  defaultPrio: number;
  abilityLabel: string;
  roleSummary: string;
  faultScenario: ScenarioId;
  faultButtonLabel: string;
}

export const QNX_SANDBOX_SPECS: SandboxDescriptor[] = [
  {
    id: 'lidar',
    title: 'LiDAR Sensor',
    binary: 'aegis-lidar',
    defaultUid: 101,
    defaultPrio: 16,
    abilityLabel: 'aegis/lidar_write RNLI',
    roleSummary: 'Runs in isolated UID 101 address space at fixed priority 16; serves blocking scans via _RESMGR_NOREPLY.',
    faultScenario: 'kill_lidar',
    faultButtonLabel: 'Kill LiDAR (SIGKILL)',
  },
  {
    id: 'planner',
    title: 'EV/AEB Planner',
    binary: 'aegis-planner',
    defaultUid: 102,
    defaultPrio: 14,
    abilityLabel: 'aegis/brake+motor RNLI',
    roleSummary: 'Holds aegis/brake_write and motor_write (RNLI). Pointer faults stay isolated inside UID 102.',
    faultScenario: 'segv_planner',
    faultButtonLabel: 'Crash Planner (SIGSEGV)',
  },
  {
    id: 'motor',
    title: 'Electric Motor',
    binary: 'aegis-motor',
    defaultUid: 105,
    defaultPrio: 17,
    abilityLabel: 'aegis/motor_write Guard',
    roleSummary: 'Isolated UID 105 Prio 17 drivetrain ECU on /dev/aegis/motor. Blocks UID-200 +350 N·m spoofs with EPERM & enforces 35ms torque-cut.',
    faultScenario: 'rogue_motor',
    faultButtonLabel: 'Test Motor EPERM',
  },
  {
    id: 'brake',
    title: 'Brake Actuator',
    binary: 'aegis-brake',
    defaultUid: 103,
    defaultPrio: 18,
    abilityLabel: 'aegis/brake_write Guard',
    roleSummary: 'Highest safety data-plane priority (18). Checks caller ability bits, holds 35ms Watchdog AEB, and commands motor torque-cut.',
    faultScenario: 'rogue_brake',
    faultButtonLabel: 'Test Brake EPERM',
  },
  {
    id: 'infotainment',
    title: 'Infotainment',
    binary: 'aegis-infotainment',
    defaultUid: 200,
    defaultPrio: 10,
    abilityLabel: 'Priority 1-10 · R-LI Denied',
    roleSummary: 'Sandboxed untrusted domain capped at priority 10 and locked R-LI against all safety write abilities.',
    faultScenario: 'cpu_flood',
    faultButtonLabel: 'Flood CPU Burst',
  },
];

export interface FaultChipSpec {
  id: FaultChipId;
  label: string;
  shortTag: string;
  tone: 'crit' | 'warn' | 'allow';
  targetHint: QnxSandboxId | 'highway';
  description: string;
}

export const FAULT_CHIPS: FaultChipSpec[] = [
  {
    id: 'kill_lidar',
    label: 'SIGKILL LiDAR',
    shortTag: 'SIGKILL (9)',
    tone: 'crit',
    targetHint: 'lidar',
    description: 'Terminate /dev/aegis/lidar (PID) with signal 9 & identical fault to monolith',
  },
  {
    id: 'segv_planner',
    label: 'SIGSEGV Planner',
    shortTag: 'SIGSEGV (11)',
    tone: 'crit',
    targetHint: 'planner',
    description: 'Null-pointer crash in path planner address space',
  },
  {
    id: 'rogue_motor',
    label: 'Spoof Motor +350 N·m',
    shortTag: 'EPERM Torque',
    tone: 'crit',
    targetHint: 'motor',
    description: 'UID-200 unauthorized DCMD_AEGIS_SET_TORQUE (+350 N·m unintended acceleration)',
  },
  {
    id: 'rogue_brake',
    label: 'Spoof Brake 0%',
    shortTag: 'EPERM Brake',
    tone: 'crit',
    targetHint: 'brake',
    description: 'UID-200 unauthorized DCMD_AEGIS_SET_CMD brake release spoof',
  },
  {
    id: 'cpu_flood',
    label: 'CPU Flood P10',
    shortTag: 'Prio-10 Hog',
    tone: 'warn',
    targetHint: 'infotainment',
    description: 'Saturate CPU & monolith shared mutex at Priority 10',
  },
  {
    id: 'cutin_hazard',
    label: 'Cut-In Hazard',
    shortTag: 'SUV 38m',
    tone: 'warn',
    targetHint: 'highway',
    description: 'Trigger slow-moving crossover cut-in at 38 m ahead',
  },
];
