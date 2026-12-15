export interface JudgeTourStep {
  kicker: string;
  title: string;
  body: string[];
  target: string;
}

export const JUDGE_TOUR_STEPS: JudgeTourStep[] = [
  {
    kicker: 'Architecture',
    title: 'Single-process vs. 5 isolated processes (same QNX 8.0 guest)',
    body: [
      'Left: aegis-mono runs LiDAR, Planner, Motor, Brake & IVI in ONE address space (UID 104).',
      'Right: 5 isolated QNX 8.0 processes, each with its own MMU space, UID, fixed priority & secpol type.',
      'Kernel X-Ray is ON — every ECU card is clickable and accepts dragged fault chips.',
    ],
    target: '.split-stage',
  },
  {
    kicker: 'Compound chaos_storm',
    title: 'Single-process crash vs. 12.76 m QNX safe stop',
    body: [
      'SHA-256 verified QEMU capture: SIGKILL LiDAR + SIGSEGV Planner + UID-200 brake & +350 N·m motor spoofs + CPU flood.',
      'Single-process: one fault kills every ADAS role → no AEB → collision shockwave.',
      'QNX: EPERM/ESRCH denials, 35 ms watchdog AEB hold, torque cut and Guardian respawn → stops 12.76 m short.',
    ],
    target: '.split-stage',
  },
  {
    kicker: 'Packet Dissector',
    title: 'Filtered EPERM / ESRCH + C11 struct bytes',
    body: [
      'Display filter `err == EPERM || err == ESRCH` isolates every kernel-rejected spoof & SHM hijack.',
      'Selecting a row decodes the exact 40-byte aegis_*_cmd_t C11 payload with field-to-hex highlighting.',
      'Right-click any row: Follow IPC Stream, Diff Base, Copy Hex, apply PID/channel filters.',
    ],
    target: '.ws-3pane',
  },
  {
    kicker: 'Scheduler & EV Curves',
    title: 'SCHED_SPORADIC (10 → 2) & Guardian respawn',
    body: [
      'aegis-infotainment (UID 200) is a sporadic server: prio 10 for 8 ms / 50 ms, then demoted to 2.',
      'White dots mark PROCMGR_EVENT_PROCESS_DEATH respawns of LiDAR & Planner by aegis-guardian.',
      'Velocity / AEB and motor-torque curves show QNX braking to 0 while the Single-process lane keeps speed.',
    ],
    target: '.trace-wb-body',
  },
  {
    kicker: 'Policy Sandbox',
    title: 'Interactive .secpol & FFI what-if sandbox',
    body: [
      'Weakening any secpol rule updates the live allow-list diff, 4-axis FFI verdict, and physics preview.',
      'Press “Test Policy in Live Sandbox” to replay the weakened outcome directly on the 3D EVs.',
      'Switch to the adjacent AI Forensics tab anytime for automated trace topology and packet citations.',
    ],
    target: '.trace-wb-body',
  },
  {
    kicker: 'Drive mode',
    title: 'Now drive it yourself',
    body: [
      'Press W or ↑ after the tour: you steer both cars at once through traffic.',
      'After 8 s a random software fault hits. The single-process car stops obeying you; the QNX car keeps your inputs.',
      'Crashing into traffic counts, so the QNX car can still be wrecked by its driver.',
    ],
    target: '.split-stage',
  },
];
