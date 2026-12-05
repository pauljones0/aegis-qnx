import type { ScenarioId, ScenarioSpec } from '../types';

export const SCENARIOS: Record<ScenarioId, ScenarioSpec> = {
  kill_lidar: {
    id: 'kill_lidar',
    shortLabel: 'Kill LiDAR',
    title: 'Sensor Kill (SIGKILL)',
    faultTag: 'SIGKILL -> lidar (uid=101) & mono',
    ffiAxis: 'Fault & Crash Containment',
    monoFailureLabel: 'SIGKILL TERMINATES PROCESS · COLLISION 0.00m',
    qnxMechanismLabel: '35MS WATCHDOG AEB + PROCMGR_EVENT RESPAWN',
    qnxApis: ['PROCMGR_EVENT_PROCESS_DEATH', 'DCMD_AEGIS_WAIT_SCAN (_RESMGR_NOREPLY)', 'timer_create watchdog'],
  },
  segv_planner: {
    id: 'segv_planner',
    shortLabel: 'SEGV Planner',
    title: 'Planner Fault (SIGSEGV)',
    faultTag: 'SIGSEGV (11) -> planner (uid=102) & mono',
    ffiAxis: 'Spatial Memory Isolation',
    monoFailureLabel: 'SIGNAL 11 SIGSEGV · COLLISION 0.00m',
    qnxMechanismLabel: 'FAULT CONTAINED TO PLANNER · GUARDIAN RESPAWN',
    qnxApis: ['MMU address-space isolation', 'PROCMGR_EVENT_PROCESS_DEATH', 'MsgRegisterEvent'],
  },
  cpu_flood: {
    id: 'cpu_flood',
    shortLabel: 'CPU Flood',
    title: 'CPU Saturation (Priority & Lock Contention)',
    faultTag: 'Equal Prio-10 CPU flood -> infotainment vs mono thread',
    ffiAxis: 'Temporal / Scheduling Isolation',
    monoFailureLabel: 'SHARED MUTEX & PRIO-10 CONTENTION · COLLISION 0.00m',
    qnxMechanismLabel: 'FIXED PRIORITIES (_NTO_CHF_FIXED_PRIORITY 18/16/14 > 10)',
    qnxApis: ['_NTO_CHF_FIXED_PRIORITY (18/16/14 vs 10)', 'PROCMGR_AID_PRIORITY lock (1-10)', 'DCMD_PROC_TIDSTATUS'],
  },
  rogue_brake: {
    id: 'rogue_brake',
    shortLabel: 'Rogue Brake',
    title: 'Rogue Brake Release (Kernel Ability EPERM)',
    faultTag: 'UID-200 unauthorized DCMD_AEGIS_SET_CMD',
    ffiAxis: 'Privilege & Capability Isolation',
    monoFailureLabel: 'IN-PROCESS THREAD OVERWRITES BRAKE · COLLISION 0.00m',
    qnxMechanismLabel: 'EPERM KERNEL ABILITY DENIES UID-200 RELEASE',
    qnxApis: ['procmgr_ability_create(4 custom abilities)', 'iofunc_client_info_able', 'slog2f EPERM audit'],
  },
  chaos_storm: {
    id: 'chaos_storm',
    shortLabel: 'Chaos Storm',
    title: 'Chaos Storm (All 4 Simultaneous Faults)',
    faultTag: 'CPU Flood + UID-200 SET_CMD + SIGKILL LiDAR + SIGSEGV Planner',
    ffiAxis: 'Full ISO 26262 FFI Compound Faults',
    monoFailureLabel: 'COMPOUND MONOLITHIC FAILURE · COLLISION 0.00m',
    qnxMechanismLabel: 'EPERM + WATCHDOG + DUAL PID RESPAWN',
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
