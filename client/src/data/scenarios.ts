import type { QnxSandboxId, ScenarioId, ScenarioSpec } from '../types';

export const SCENARIOS: Record<ScenarioId, ScenarioSpec> = {
  kill_lidar: {
    id: 'kill_lidar',
    shortLabel: 'Kill LiDAR',
    triggerLabel: 'Kill LiDAR (SIGKILL)',
    title: 'Sensor Kill (SIGKILL)',
    faultTag: 'SIGKILL hits LiDAR sensor server',
    ffiAxis: 'Fault & Crash Containment',
    approachStory: 'Both vehicles cruise at 58 mph ahead of a sudden lane cut-in.',
    faultStory:
      'LiDAR killed — Monolithic dies whole; QNX 35ms brake watchdog holds 100% AEB while Guardian respawns LiDAR.',
    safeStopStory: 'QNX stopped cleanly at 12.23 m clearance after respawning LiDAR; Monolithic died on SIGKILL (0.00 m).',
    shieldTag: '35ms Watchdog Hold',
    activeSandbox: 'lidar',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'SIGKILL' },
      { tick: 24, label: 'Respawn' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['PROCMGR_EVENT_PROCESS_DEATH', 'DCMD_AEGIS_WAIT_SCAN (_RESMGR_NOREPLY)', 'timer_create watchdog'],
  },
  segv_planner: {
    id: 'segv_planner',
    shortLabel: 'Crash Planner',
    triggerLabel: 'Crash Planner (SIGSEGV)',
    title: 'Planner Fault (SIGSEGV)',
    faultTag: 'Null-pointer SIGSEGV in path planner',
    ffiAxis: 'Spatial Memory Isolation',
    approachStory: 'Both vehicles approach the merging crossover at 58 mph.',
    faultStory:
      'Memory crash in Planner — Monolithic crashes whole; QNX MMU isolates the fault and restarts Planner in 1 tick.',
    safeStopStory: 'QNX MMU contained the memory fault and stopped 12.23 m clear; Monolithic crashed on SIGSEGV (0.00 m).',
    shieldTag: 'MMU Memory Sandbox',
    activeSandbox: 'planner',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'SIGSEGV' },
      { tick: 23, label: 'Respawn' },
      { tick: 75, label: 'Safe Stop' },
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
      'Infotainment maxes CPU — Monolithic freezes on a shared lock; QNX real-time priorities keep braking un-starved.',
    safeStopStory: 'QNX fixed priorities (18/16/14 > 10) kept AEB active for a 12.04 m stop; Monolithic stalled (0.00 m).',
    shieldTag: 'Priority 18 Lock',
    activeSandbox: 'infotainment',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'CPU Flood' },
      { tick: 42, label: 'AEB Hold' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['_NTO_CHF_FIXED_PRIORITY (18/16/14 vs 10)', 'PROCMGR_AID_PRIORITY lock (1-10)', 'DCMD_PROC_TIDSTATUS'],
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
      'Compromised infotainment sends 0% brake — Monolithic obeys; QNX capability firewall blocks it (EPERM).',
    safeStopStory: 'Kernel capability blocked spoofed release (EPERM) for a 12.04 m stop; Monolithic zeroed brakes (0.00 m).',
    shieldTag: 'EPERM Ability Firewall',
    activeSandbox: 'brake',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: 'EPERM Block' },
      { tick: 45, label: 'AEB Active' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['procmgr_ability_create(4 custom abilities)', 'iofunc_client_info_able', 'slog2f EPERM audit'],
  },
  chaos_storm: {
    id: 'chaos_storm',
    shortLabel: 'Chaos Storm',
    triggerLabel: 'Chaos Storm (All 4 Faults)',
    title: 'Chaos Storm (All 4 Simultaneous Faults)',
    faultTag: 'CPU Flood + Rogue Write + SIGKILL + SIGSEGV',
    ffiAxis: 'Full ISO 26262 FFI Compound Faults',
    approachStory: 'Cruising at 58 mph — four simultaneous kernel faults armed.',
    faultStory:
      '4 simultaneous attacks — Monolithic dies; QNX blocks rogue write, holds AEB, and respawns both servers.',
    safeStopStory:
      'QNX survived 2 crashes, EPERM spoof & CPU flood — safe stop at 12.23 m; Monolithic crashed (0.00 m).',
    shieldTag: 'Full 4-Layer FFI Shield',
    activeSandbox: 'brake',
    chapters: [
      { tick: 18, label: 'Cut-In' },
      { tick: 22, label: '4-Fault Hit' },
      { tick: 26, label: '2nd Respawn' },
      { tick: 75, label: 'Safe Stop' },
    ],
    qnxApis: ['aegis/brake_write EPERM', 'PROCMGR_EVENT dual respawn', '35ms kernel timer watchdog'],
  },
};

export const SCENARIO_ORDER: ScenarioId[] = [
  'kill_lidar',
  'segv_planner',
  'cpu_flood',
  'rogue_brake',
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
    title: 'AEB Planner',
    binary: 'aegis-planner',
    defaultUid: 102,
    defaultPrio: 14,
    abilityLabel: 'aegis/brake_write RNLI',
    roleSummary: 'Sole non-root process holding aegis/brake_write (RNLI). Memory faults stay strictly inside UID 102.',
    faultScenario: 'segv_planner',
    faultButtonLabel: 'Crash Planner (SIGSEGV)',
  },
  {
    id: 'brake',
    title: 'Brake Actuator',
    binary: 'aegis-brake',
    defaultUid: 103,
    defaultPrio: 18,
    abilityLabel: 'aegis/brake_write Guard',
    roleSummary: 'Highest safety data-plane priority (18). Checks caller ability bits and holds 35ms Watchdog AEB on stall.',
    faultScenario: 'rogue_brake',
    faultButtonLabel: 'Test EPERM Firewall',
  },
  {
    id: 'infotainment',
    title: 'Infotainment',
    binary: 'aegis-infotainment',
    defaultUid: 200,
    defaultPrio: 10,
    abilityLabel: 'Priority 1-10 · R-LI Denied',
    roleSummary: 'Sandboxed untrusted workload capped at priority 10 and locked R-LI against all safety abilities.',
    faultScenario: 'cpu_flood',
    faultButtonLabel: 'Flood CPU Burst',
  },
];
