# Product Requirements Document — AegisQNX

## What Is This?
AegisQNX is a split-screen autonomous driving fault-isolation cockpit running real C11 control loops and resource managers on QNX 8.0 inside QEMU, paired with a Tesla FSD v15-inspired 3D vector ADAS web HUD. It visually contrasts a **Monolithic Single-Process Architecture** against a **QNX 8.0 Microkernel-Isolated Architecture** when live faults (`SIGKILL`, `SIGSEGV`, CPU saturation, and unauthorized actuator access) are injected mid-hazard.

**Target Prizes:**
- Category: **Automotive & Mobility** ($4,000, Grand Prize $10,000 shot)
- Bonus: **Best Use of QNX-Specific Technologies** ($3,500)

## Target User
- Autonomous vehicle / ADAS systems engineers and QNX evaluators who want immediate visual proof of QNX microkernel fault containment, priority scheduling, resource manager isolation, and supervisor recovery.
- Hackathon judges evaluating live interactive demos on YouTube or in a browser (via zero-install Verified QNX Replay mode or Live QNX 8.0 QEMU mode).

## Core Flow
```text
INPUT:  Scenario selection (kill_lidar | segv_planner | cpu_flood | rogue_brake) + Fault Trigger
PROCESS: Host physics steps dual lanes -> streams vehicle scan to real QNX 8.0 QEMU guest
         -> QNX processes execute real IPC (devctl/MsgSend), fault handlers, watchdog AEB, & guardian respawn
         -> Guardian returns real PIDs, DCMD_PROC_TIDSTATUS thread priorities/states, brake %, steer, EPERM count
OUTPUT:  Split-screen 3D WebGL FSD HUD renders Monolithic crash/collision vs. QNX Microkernel safe stop,
         live PID lifecycle badges, IPC message telemetry, and SHA-256-verifiable session capture
```

## Core Features (MVP)
1. **QNX 8.0 Microkernel Process Pipeline (C11, `qcc`):**
   - `aegis-lidar`: QNX resource manager (`/dev/aegis/lidar`, priority `18`).
   - `aegis-brake`: High-priority QNX resource manager (`/dev/aegis/actuator`, priority `25`) with deterministic fail-safe AEB watchdog and explicit caller UID/PID authorization blocking untrusted processes with `EPERM`.
   - `aegis-planner`: Isolated lane-keep + TTC AEB planner (priority `15`) with intentional `SIGSEGV` trigger (`SIGUSR1`).
   - `aegis-infotainment`: Non-privileged low-priority (`10`, UID `200`) workload capable of bounded CPU saturation (`SIGUSR1`) and unauthorized brake-release injection (`SIGUSR2`).
   - `aegis-guardian`: Supervisor (priority `28`) using `PROCMGR_EVENT_PROCESS_DEATH`, `DCMD_PROC_TIDSTATUS`, `slog2f`, automatic microkernel service respawn, and JSON bridge (`--port 9100` TCP or `--serial /dev/ser2`).
   - `aegis-mono`: Single-process baseline implementing the identical lane-keep + TTC braking math for architectural comparison.
2. **4 Live Fault-Injection Scenarios:**
   - `kill_lidar`: `SIGKILL` kills `aegis-lidar` & `aegis-mono`; monolithic car collides while `aegis-brake` holds AEB and `aegis-guardian` respawns `aegis-lidar` with a new PID so QNX car stops with positive clearance.
   - `segv_planner`: Real null-pointer `SIGSEGV` (`signal 11`) kills `aegis-planner` & `aegis-mono`; monolithic car collides while QNX car stops safely and respawns `aegis-planner`.
   - `cpu_flood`: Low-priority (`10`) CPU burn runs inside `aegis-infotainment`; QNX preemptive scheduling keeps priority-`25` `aegis-brake` responsive and avoids collision.
   - `rogue_brake`: Untrusted UID-`200` `aegis-infotainment` attempts to zero braking via `/dev/aegis/actuator`; `aegis-brake` rejects with `EPERM` (`rogue_blocks >= 1`) and holds AEB.
3. **Dual-Mode 3D ADAS Cockpit:**
   - **LIVE QNX 8.0 QEMU** mode over host WebSocket bridge.
   - **VERIFIED QNX REPLAY** mode replaying verbatim SHA-256-verified JSONL captures from real QNX 8.0 QEMU runs.

## Pages / Screens
| Page | Purpose | Key Elements |
| --- | --- | --- |
| `/` (Cockpit View) | Split-screen live simulation & QNX process HUD | Mode switch (`LIVE` / `REPLAY`), Scenario selector, Chaos trigger button, Dual 3D Three.js FSD vector viewports (Monolithic Left vs. QNX Microkernel Right), live PID/priority/IPC inspector, kernel event ticker, and safety outcome banner. |
| `/evidence` (Modal / Drawer) | Judge verification & reproducibility view | Capture SHA-256 digest table, `DCMD_PROC_TIDSTATUS` snapshot proof, QNX API usage map, and quickstart commands. |

## Data Model & Wire Protocol
Newline-delimited JSON between host bridge and `aegis-guardian`:
- **Host -> QNX:**
  - `{"type":"step","tick":N,"ego_speed":V,"obstacle_dist":D,"obstacle_rel":R,"lane_offset":L,"hazard":bool}`
  - `{"type":"chaos","fault":"kill_lidar"|"segv_planner"|"cpu_flood"|"rogue_brake"}`
  - `{"type":"reset"}`
- **QNX -> Host:**
  - `tick`, `mono` (`alive`, `pid`, `last_signal`, `brake_pct`, `steer_rad`, `aeb_active`, `prio`), `qnx` (`brake_pct`, `steer_rad`, `aeb_active`, `watchdog_tripped`, `rogue_blocks`, `respawn_count`, `procs`: map of `{lidar, planner, brake, infotainment}` with `alive`, `pid`, `prio`, `real_prio`, `state`, `restarts`), and `events` array (`tick`, `msg`).

## Backend Needed?
**Yes — thin local host bridge only (no database, no accounts, no cloud secrets).** Bridges browser WebSocket frames to the live QNX 8.0 QEMU TCP (`127.0.0.1:9100`) or serial socket (`127.0.0.1:9101`) and serves verified static captures.

## Domain Constraints
1. **QNX Non-Commercial License Section 4.6(i):** NEVER compare QNX OS against Linux/other OSes and NEVER publish raw QNX OS latency, throughput, or performance benchmarks. Frame every metric around *architectural fault isolation* (Monolithic Single-Process vs. QNX Microkernel-Isolated, both running our C11 code on QNX 8.0) and functional safety outcomes (PID death/respawn, `EPERM` blocks, obstacle clearance).
2. **Zero Hardware Spend:** Must compile with QNX SDP 8.0 (`qcc`) and execute end-to-end on QEMU x86-64.
3. **Zero Synthetic QNX Telemetry:** Frontend replay captures must be byte-for-byte SHA-256-verified outputs from real QNX 8.0 QEMU execution.

## Success Criteria
1. All 6 C11 binaries build cleanly under `qcc -Vgcc_ntox86_64 -std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`.
2. `scripts/spike-verify.py` passes all 4 scenarios live on QEMU, recording new respawned PIDs, `DCMD_PROC_TIDSTATUS` priorities (`25`/`18`/`15`/`10`), `EPERM` blocks, and safe stops (`clearance > 0m`) on all 4 QNX runs vs. collisions on Monolithic `kill_lidar`/`segv_planner`.
3. Interactive 3D split-screen web app runs smoothly in headless Chromium & desktop browsers with clean zero-overlap layout and instant replay fallback.

## What This Is NOT
- Not a production ISO 26262 certified ADAS stack or sensor perception model.
- Not an OS performance benchmark tool.

## Out of Scope (Save for Later)
- Multi-vehicle intersection simulation, real CAN hardware drivers, user accounts, cloud telemetry databases, or secpol editing tools.

## Risk Areas
- **QEMU TCG speed & watchdog timing:** Tune watchdog ticks deterministically on simulation tick counters + wall fallback so QEMU TCG emulation jitter never triggers spurious watchdogs before faults occur.
- **QNX networking inside user-mode QEMU:** Provide both `--port 9100` (`io-sock` TCP) and `--serial /dev/ser2` (TCP-backed `isa-serial` at `127.0.0.1:9101`) so host-to-QNX telemetry cannot get blocked by `vtnet0` DHCP issues.
