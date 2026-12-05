# AegisQNX — Demo Video & Live Judge Pitch Script (`02:04` / `124.0s`)

**Exact Video Asset:** [`assets/aegis-qnx-demo.mp4`](./assets/aegis-qnx-demo.mp4) (`1920x1080`, `30 fps`, H.264 + AAC)  
**Captions & Teleprompter:** [`assets/aegis-qnx-demo.vtt`](./assets/aegis-qnx-demo.vtt) · [`assets/teleprompter.html`](./assets/teleprompter.html) · Voiceover Muxer: [`scripts/mux-voiceover.sh`](./scripts/mux-voiceover.sh)

---

## Synced 5-Chapter Shot-by-Shot Script (1:1 Match with `.vtt` & `build-demo-video.mjs`)

| Timestamp | Chapter | UI Route / Capture Source | Spoken Narration (Word-for-Word Teleprompter Match) |
| --- | --- | --- | --- |
| **00:00 – 00:22** (`22s`) | **01 · Live 5-ECU EV Highway & 3D LiDAR** | `/` (Interactive Sandbox live continuous highway, `C11 Wire`, `T170+`) | *"AegisQNX pairs a live multi-lane autonomous EV simulation directly with a docked Wireshark-grade QNX 8.0 kernel trace debugger. Right now both EVs cruise through highway traffic under identical C11 control math: monolithic single-process on the left, five least-privilege QNX 8.0 microkernel resource managers on the right with a live 180-ray 3D LiDAR point cloud."* |
| **00:22 – 00:46** (`24s`) | **02 · Unintended Torque Spoof Blocked (`EPERM`)** | `/?scenario=rogue_motor` (`T14 -> T74`) | *"Suppose compromised UID-200 infotainment fires an unauthorized plus-350 Newton-meter traction torque command during a highway cut-in. Monolithic shared state obeys the rogue torque and surges to 30.5 meters per second into a collision. On QNX 8.0, aegis-motor rejects UID 200 with EPERM via iofunc_client_info_able, clamps 0 Newton-meters, and stops safely at 12.65 meters."* |
| **00:46 – 01:14** (`28s`) | **03 · Compound Chaos Storm & `SCHED_SPORADIC`** | `/?scenario=chaos_storm` + `X-Ray` + `Scheduler` + `IPC Flow Graph` | *"In a compound Chaos Storm — simultaneous LiDAR SIGKILL, Planner SIGSEGV, brake and motor EPERM spoofs, unauthorized shared-memory handle hijack, and CPU flood — 35 millisecond CLOCK_MONOTONIC watchdogs hold 100% braking and zero traction torque while SCHED_SPORADIC demotes infotainment from priority 10 down to 2 and Guardian respawns crashed servers cleanly."* |
| **01:14 – 01:42** (`28s`) | **04 · Fused Wireshark Dissector & AI Copilot** | `/?scenario=chaos_storm&traceSource=fused` filter `err == EPERM \|\| err == ESRCH \|\| op contains SHM_OPEN` -> `traceView=copilot` -> `#33500` jump | *"Switch to Fused mode to inspect C11 wire structs side-by-side with raw tracelogger kernel events, filter by EPERM or ESRCH with live autocomplete, and dissect clickable hex slices. Then open AI Forensics to review the cited ISO 26262 root-cause chain, copyable secpol patches, and one-click jumps back to exact packet rows."* |
| **01:42 – 02:04** (`22s`) | **05 · Immutable `secpol`, `qconn`, CLI & QNX Codelab** | `/?traceView=proof` -> `/codelab/index.html` -> End Card | *"Every trace is backed by an immutable QNX security policy, live qconn inspection, standalone qnxshark CLI, Wireshark extcap and Lua dissector, 14 SHA-256 verified QEMU captures, and our reproducible QNX 8.0 Codelab. That is AegisQNX — Wireshark for QNX 8.0."* |

---

## Tough QNX Judge Q&A (Verified Facts)

1. **Q: Are `.secpol`, UIDs, SHM handles, and `.kev` traces authentic QNX 8.0 execution?**  
   **A:** Yes — `qnx/aegis.secpol` compiles via `secpolcompile` and boots `--secpol=secure`, confirmed by target `secpol -Q -> policy id:e98c034c (immutable)`. `aegis-lidar` transfers its 180-ray (`1,480 B`) `SHM_ANON` cloud via `shm_create_handle(..., O_RDONLY)` scoped to `aegis-planner`, and UID-200 `shm_open_handle()` hijacks fail with `errno=3 (ESRCH)` inside `captures/chaos_storm.jsonl` tick 22 (`DCMD_AEGIS_GET_LIDAR_SHM err=0`, `SHM_OPEN_HANDLE_DENY err=3`).
2. **Q: Why does `SCHED_SPORADIC` handle CPU policing instead of `sched_aps`?**  
   **A:** We probed QNX Everywhere SDP 8.0 (`SPIKE_LOG.md`) and confirmed commercial Adaptive Partitioning (`sys/sched_aps.h`) is omitted in the free SDK. AegisQNX configures genuine kernel `SCHED_SPORADIC` (`10 -> 2`, `8ms / 50ms` replenishment budget) on `aegis-infotainment` alongside fixed-priority channels (`18 > 17 > 16 > 14`).
3. **Q: How is Section 4.6(i) respected?**  
   **A:** Zero cross-OS comparisons and zero raw OS latency, throughput, or performance benchmarks appear anywhere; every comparison contrasts **Monolithic Single-Process (`aegis-mono`)** vs. **QNX 8.0 Microkernel-Isolated** C11 code inside QNX 8.0.0.
