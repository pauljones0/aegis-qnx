# Product Requirements Document · AegisQNX v2

> **Prize Target Matrix:** Grand Prize ($10,000) · Developer Tooling & Host Tools ($4,000) · Automotive & Mobility ($4,000) · Best Use of QNX-Specific Technologies ($3,500) · Best Codelab / Tutorial ($3,500) · Community Choice  
> **Note:** Per `qnx.devpost.com/rules`, submissions may win one Overall/Category award + one Bonus award + Community Choice. Every pillar of the judging rubric (*Technological Implementation*, *Design*, *Potential Impact*, *Innovation & AI Creativity*) is engineered to flagship standard.

## What Is This?
AegisQNX is an attachable, zero-facade **QNX 8.0 Microkernel IPC & Kernel-Trace Debugger + Real Interactable 5-ECU Autonomous EV Platform**.

It pairs:
1. **Real QNX 8.0.0 Microkernel Stack (C11, `qcc` for `x86_64` QEMU & `aarch64le` Raspberry Pi 5):**
   - **Compiled Immutable QNX Security Policy (`qnx/aegis.secpol`):** Custom least-privilege security types (`aegis_guardian_t`, `aegis_brake_t`, `aegis_motor_t`, `aegis_lidar_t`, `aegis_planner_t`, `aegis_ivi_t`, `aegis_mono_t`) compiled with `secpolcompile`, loaded immutably (`secpol -Q (immutable)`), transitioned via `secpol_transition_type()`, and bound to channel resource managers via `secpol_resmgr_attach()`.
   - **Zero-Copy Handle-Scoped LiDAR Point Cloud IPC (`shm_create_handle` / `shm_open_handle`):** `aegis-lidar` populates a 180-ray 360° point cloud in QNX shared memory (`SHM_ANON`) and mints PID-scoped handles (`shm_create_handle(shm_fd, planner_pid, O_RDONLY, ...)`), while unauthorized attempts by `aegis-infotainment` (`UID 200`) to open stolen handles fail at kernel level (`EACCES`/`ESRCH`/`EINVAL`).
   - **CPU Budget Policing (`SCHED_SPORADIC`):** `aegis-infotainment` executes under `SCHED_SPORADIC` (budget `8 ms / 50 ms`, demoting `10 -> 2` when saturated) alongside fixed-priority safety resource managers (`brake=18`, `motor=17`, `lidar=16`, `planner=14`), contrasting against single-process `aegis-mono` (`UID 104`, locked `1-10`). *(Probe note: QNX `sched_aps` commercial add-on is absent in free QNX Everywhere SDP 8.0; documented transparently in `SPIKE_LOG.md`.)*
   - **6 Custom Kernel Abilities + Dual Watchdogs:** `aegis/brake_write`, `aegis/motor_write`, `aegis/lidar_write`, `aegis/lidar_read`, `aegis/actuator_status`, `aegis/motor_status` enforced via `iofunc_client_info_able()`, `35 ms` `CLOCK_MONOTONIC` timer pulses inside `aegis-brake` and `aegis-motor`, `PROCMGR_EVENT_PROCESS_DEATH` supervisor respawns, and `TraceEvent(_NTO_TRACE_INSERTCUSEREVENT, ...)` correlation IDs fusing `.kev` kernel events with raw `MAX_WIRE_TAPS` C11 wire structs.
2. **Developer Tooling and Packet Inspection:**
   - Standalone **`qnxshark` CLI** (`bin/qnxshark.mjs`): inspect, filter, diagnose, convert `.kev -> .pcapng`, and live-attach (`--qemu`, `--qconn`, `--ssh`).
   - Desktop interoperability with Wireshark® via an **`extcap` live capture plugin** (`tools/wireshark/qnxshark_extcap.py`) + **Lua dissector** (`tools/wireshark/qnx_ipc.lua`) validated automatically over `PCAPNG LINKTYPE_USER0 (147 / AQNX)`.
   - Docked Web Debugger (`PacketDissectorView`, `IpcFlowGraphView`, `SchedulerTimelineView`, `CryptographicProofView`) featuring unified `.kev` + C11 wire-tap fusion, Filter Autocomplete, Packet Diff, Follow Stream modal, Time-Range brush selection, live-injecting Packet Crafter, and **AI Kernel Forensics Copilot** (100% deterministic offline analyzer + optional BYOK LLM enhancement).
3. **Real Interactable 2D EV Playground (`client/` + `shared/vehiclePhysics.mjs`):**
   - Continuous 3-lane highway kinematics with steering (`steer_rad` autonomous lane-change evasion vs. AEB when boxed in), manual `WASD`/Arrow drive override, clickable road hazard spawning, live composable fault sandbox (distinctly badged vs. Verified SHA-256 Raw Capture Replay), 180-ray 3D LiDAR point-cloud rendering, and 3D ECU picking.
4. **Submission, Tutorial & Media Ecosystem:**
   - Official `qnx/codelabs`-format hands-on tutorial (`codelab/markdown/automotive/qnx8-aegis-wireshark-ev.md`) + static HTML Codelab & web demo exported in `docs/` for GitHub Pages.
   - Automated 1080p@30fps `<3:00` demo video (`assets/aegis-qnx-demo.mp4`), `.vtt` captions, teleprompter, `-16 LUFS` voiceover muxer, and 5 annotated 16:9 gallery PNGs.

## Hard Constraints
1. **QNX Non-Commercial License Section 4.6(i):** NEVER compare QNX OS against Linux or any other OS, and NEVER publish raw QNX OS latency, throughput, or performance benchmarks.
2. **Zero Automaker Trademarks:** Never include consumer EV or robotaxi brand/model names in code, assets, or docs.
3. **100% Offline Static Bundle:** Zero runtime CDN/network fetches.
4. **Zero Fake QNX Evidence:** All `.kev`/`.jsonl`/`pidin`/`secpol -Q`/`slog2info` claims originate strictly from real QNX 8.0.0 QEMU runs with SHA-256 verification.

Wireshark® is a registered trademark of the Wireshark Foundation. AegisQNX is an independent project and is not affiliated with or endorsed by the Wireshark Foundation.
