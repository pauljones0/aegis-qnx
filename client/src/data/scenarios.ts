import type { ScenarioId, ScenarioSpec } from '../types';

export const SCENARIOS: Record<ScenarioId, ScenarioSpec> = {
  kill_lidar: {
    id: 'kill_lidar',
    shortLabel: 'Kill LiDAR',
    title: 'Sensor Kill (SIGKILL)',
    faultTag: 'SIGKILL -> lidar & mono',
    monoFailureLabel: 'SIGKILL TERMINATES PROCESS · COLLISION 0.0m',
    qnxMechanismLabel: 'WATCHDOG AEB HOLD + GUARDIAN RESPAWNS LIDAR',
    qnxApis: ['PROCMGR_EVENT_PROCESS_DEATH', 'DCMD_AEGIS_GET_STATUS watchdog', 'resmgr_attach(/dev/aegis/lidar)'],
  },
  segv_planner: {
    id: 'segv_planner',
    shortLabel: 'SEGV Planner',
    title: 'Planner Fault (SIGSEGV)',
    faultTag: 'SIGSEGV (11) -> planner & mono',
    monoFailureLabel: 'SIGNAL 11 SIGSEGV · COLLISION 0.0m',
    qnxMechanismLabel: 'FAULT CONTAINED TO PLANNER · GUARDIAN RESPAWN',
    qnxApis: ['SIGSEGV containment', 'PROCMGR_EVENT_PROCESS_DEATH', 'DCMD_PROC_TIDSTATUS'],
  },
  cpu_flood: {
    id: 'cpu_flood',
    shortLabel: 'CPU Flood',
    title: 'CPU Saturation (Priority Starvation)',
    faultTag: 'PRIO-10 CPU flood in infotainment',
    monoFailureLabel: 'PRIO-9 STARVED BEHIND INFOTAINMENT · COLLISION 0.0m',
    qnxMechanismLabel: 'PREEMPTIVE PRIO SCHEDULING + MSGSEND PI (PRIO 20)',
    qnxApis: ['sched_setparam(18/20 vs 10)', 'MsgSend priority inheritance', 'DCMD_PROC_TIDSTATUS'],
  },
  rogue_brake: {
    id: 'rogue_brake',
    shortLabel: 'Rogue Brake',
    title: 'Rogue Brake Release (EPERM)',
    faultTag: 'UID-200 DCMD_AEGIS_ROGUE_RELEASE',
    monoFailureLabel: 'IN-PROCESS OVERRIDE DROPS BRAKES · COLLISION 0.0m',
    qnxMechanismLabel: 'EPERM CREDENTIAL GUARD BLOCKS UID-200 RELEASE',
    qnxApis: ['iofunc_client_info(euid==0)', 'EPERM rejection in devctl', 'slog2f audit'],
  },
};

export const SCENARIO_ORDER: ScenarioId[] = [
  'kill_lidar',
  'segv_planner',
  'cpu_flood',
  'rogue_brake',
];
