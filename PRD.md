# Product Requirements Document — AegisQNX

## What Is This?
AegisQNX is a split-screen autonomous driving fault-isolation cockpit running real C11 control loops and resource managers on QNX 8.0 inside QEMU, paired with an FSD-style 3D vector ADAS web HUD. It visually contrasts a **Monolithic Single-Process Architecture** against a **QNX 8.0 Microkernel-Isolated Architecture** when live faults (`SIGKILL`, `SIGSEGV`, CPU saturation, and unauthorized actuator access) are injected mid-hazard.

## Target User
- Autonomous vehicle / ADAS systems engineers and QNX evaluators who want immediate visual proof of QNX microkernel fault containment, priority scheduling, resource manager isolation, and supervisor recovery.
- Hackathon judges evaluating live interactive demos on YouTube or in a browser (via zero-install Verified QNX Replay mode or Live QNX 8.0 QEMU mode).

## Core Flow
```text
INPUT:  Scenario selection (kill_lidar | segv_planner | cpu_flood | rogue_brake | chaos_storm) + Fault Trigger
PROCESS: Host physics steps dual lanes independently -> streams dual vehicle states to real QNX 8.0 QEMU guest
         -> QNX processes execute event-driven blocking IPC (devctl _RESMGR_NOREPLY/MsgReply), custom ability
            checks (iofunc_client_info_able on aegis/brake_write), 35ms timer-pulse watchdog AEB, & Guardian respawn
         -> Guardian returns real PIDs, UIDs, DCMD_PROC_TIDSTATUS thread priorities/states, brake %, steer, EPERM count
OUTPUT:  Split-screen 3D WebGL FSD HUD renders Monolithic crash/collision vs. QNX Microkernel safe stop,
         animated IPC packet flow, live PID/UID/ability badges, SVG telemetry chart, & ISO 26262 audit bundle
```

## Core Features (MVP)
1. **QNX 8.0 Microkernel Process Pipeline (C11, `qcc`, Least-Privilege Non-Root UIDs):**
   - `aegis-lidar`: Fixed-priority QNX resource manager (`/dev/aegis/lidar`, UID `101`, fixed priority `16`, `_NTO_CHF_FIXED_PRIORITY`, locked `PROCMGR_AID_PRIORITY` `1-16`), holding `aegis/lidar_write` (`RNLI`) and enforcing `aegis/lidar_write` / `aegis/lidar_read` on `DCMD_AEGIS_SET_SCAN`, `DCMD_AEGIS_GET_SCAN`, and blocking `DCMD_AEGIS_WAIT_SCAN` (`_RESMGR_NOREPLY` + `MsgReply` + `unblock`/`close_ocb`).
   - `aegis-brake`: High-priority fixed-priority QNX resource manager (`/dev/aegis/actuator`, UID `103`, fixed priority `18`, `_NTO_CHF_FIXED_PRIORITY`, locked `PROCMGR_AID_PRIORITY` `1-18`), enforcing custom QNX kernel abilities `aegis/brake_write` (`SET_CMD`) and `aegis/actuator_status` (`WAIT_STATUS`/`GET_STATUS`) (`EPERM` for unauthorized callers) plus an `RLIMIT_CORE=0`-safe 35ms `CLOCK_MONOTONIC` `TIMER_ABSTIME` kernel timer Watchdog AEB hold (`pulse_attach` + `message_connect` + `timer_create`).
   - `aegis-planner`: Isolated lane-keep + TTC AEB planner (UID `102`, priority `14`, locked `1-14`), sole non-root holder of `aegis/brake_write` (`RNLI`) and `aegis/lidar_read` (`RNLI`), blocked event-driven on `DCMD_AEGIS_WAIT_SCAN`, with `RLIMIT_CORE=0` and intentional `SIGSEGV` fault injection (`SIGUSR1`).
   - `aegis-infotainment`: Unprivileged low-priority (`10`, UID `200`, locked `1-10`) workload denied all 4 custom safety abilities (`R-LI`), capable of bounded CPU saturation (`SIGUSR1`) and rogue `DCMD_AEGIS_SET_CMD` injection (`SIGUSR2`).
   - `aegis-guardian`: Supervisor (UID `0`, priority `20`) registering `aegis/brake_write`, `aegis/lidar_write`, `aegis/lidar_read`, and `aegis/actuator_status` (`procmgr_ability_create(..., PROCMGR_ADN_ROOT)` + per-UID locked `procmgr_ability()` allow/deny masks), listening for `PROCMGR_EVENT_PROCESS_DEATH` pulses (`MsgRegisterEvent(&ev, SYSMGR_COID)`), polling `DCMD_PROC_TIDSTATUS`, respawning crashed safety servers, and exposing JSON control over `--port 9100` or `--serial /dev/ser2`.
   - `aegis-mono`: Single-process baseline (UID `104`, equal baseline priority `10`, locked `1-10`) running identical `aegis_compute_control()` C11 logic with internal mutex contention (`MONO_FAULT_CPU_FLOOD`) and unsandboxed shared actuator state (`MONO_FAULT_ROGUE_BRAKE`).
2. **5 Live Fault-Injection Scenarios:**
   - `kill_lidar`: `SIGKILL` kills `aegis-lidar` & `aegis-mono`; monolithic car collides (`0.00m`) while `aegis-brake` timer watchdog holds 100% AEB and `aegis-guardian` respawns `aegis-lidar` with a new PID so QNX stops with `12.23m` clearance.
   - `segv_planner`: Real null-pointer `SIGSEGV` (`signal 11`) kills `aegis-planner` & `aegis-mono`; monolithic car collides (`0.00m`) while `RLIMIT_CORE=0` lets QNX respawn `aegis-planner` in 1 tick under Watchdog AEB hold and stop with `12.23m` clearance.
   - `cpu_flood`: Priority-`10` CPU burn runs inside `aegis-infotainment` vs internal mutex contention in `aegis-mono`; `_NTO_CHF_FIXED_PRIORITY` scheduling (`brake=18`, `lidar=16`, `planner=14` > `infotainment=10`, locked `1-10`) keeps QNX responsive (`12.04m` clearance) while `aegis-mono` stalls (`0.00m`).
   - `rogue_brake`: Untrusted UID-`200` `aegis-infotainment` sends standard `DCMD_AEGIS_SET_CMD` (`brake_pct=0`) to `/dev/aegis/actuator`; `aegis-brake` denies via `aegis/brake_write` ability check (`EPERM`, `rogue_blocks=1`) while `aegis-mono` latches rogue overwrite (`0.00m`).
   - `chaos_storm`: Compound simultaneous attack — CPU flood + UID-`200` rogue brake attempt + `SIGKILL` (`aegis-lidar`) + delayed `SIGSEGV` (`aegis-planner`); Monolithic crashes (`sig=9`, `0.00m`), while QNX survives 2 respawns (`1-tick` planner recovery), blocks rogue `EPERM`, trips Watchdog AEB hold, and stops safely (`12.23m` clearance).
3. **Dual-Mode 3D ADAS Cockpit & Audit Export:**
   - **LIVE QNX 8.0 QEMU** mode over host WebSocket bridge (`/ws`) with live Fault Stack injection buttons (`kill_lidar`, `segv_planner`, `cpu_flood`, `rogue_brake`).
   - **VERIFIED QNX REPLAY** mode replaying verbatim SHA-256-verified JSONL captures from real QNX 8.0 QEMU runs, plus downloadable `/api/audit-bundle` (`aegis-qnx-iso26262-audit-bundle.json`).

## Pages / Screens
| Page | Purpose | Key Elements |
| --- | --- | --- |
| `/` (Cockpit View) | Split-screen live simulation & QNX process HUD | Mode switch (`VERIFIED QNX REPLAY` / `LIVE QNX QEMU`), 5-scenario selector, Live Fault Stack Bar, Dual 3D Three.js FSD vector viewports (sculpted fastbacks, 480-point 3D LiDAR cloud, animated IPC packet beads), SVG velocity/clearance/AEB chart with hover crosshair, live PID/UID/ability inspector, kernel event ticker, and safety outcome banner. |
| Evidence & Audit Drawer | Judge verification & ISO 26262 reproducibility modal | Tabbed drawer (`Kernel Proof & Digests`, `QNX 8.0 API Code Map`) with SHA-256 capture digests, `pidin -f antWp` & per-PID `pidin abilities` proofs, `slog2info` log tail, and `Export Audit (.json)` button (`/api/audit-bundle`). |

## Data Model & Wire Protocol
Newline-delimited JSON between host bridge and `aegis-guardian`:
- **Host -> QNX:**
  - `{"type":"step","tick":N,"ego_speed":V,"obstacle_dist":D,"mono_speed":MV,"mono_dist":MD,"obstacle_rel":R,"lane_offset":L,"hazard":bool}`
  - `{"type":"chaos","fault":"kill_lidar"|"segv_planner"|"cpu_flood"|"rogue_brake"|"chaos_storm"}`
  - `{"type":"reset"}`
- **QNX -> Host:**
  - `tick`, `mono` (`alive`, `pid`, `uid`, `last_signal`, `brake_pct`, `steer_rad`, `aeb_active`, `prio`, `state`), `qnx` (`brake_pct`, `steer_rad`, `aeb_active`, `watchdog_tripped`, `rogue_blocks`, `respawn_count`, `last_cmd_tick`, `ability`, `procs`: map of `{lidar, planner, brake, infotainment}` with `alive`, `pid`, `uid`, `prio`, `real_prio`, `state`, `restarts`, `last_signal`), and `events` array (`tick`, `msg`).

## Backend Needed?
**Yes — thin local host bridge only (no database, no accounts, no cloud secrets).** Bridges browser WebSocket frames (`/ws`) to the live QNX 8.0 QEMU serial socket (`127.0.0.1:9101`) or TCP (`127.0.0.1:9100`), serves verified static captures (`/api/captures`), kernel proofs (`/api/evidence`), and ISO 26262 audit bundles (`/api/audit-bundle`).

## Domain Constraints
1. **QNX Non-Commercial License Section 4.6(i):** NEVER compare QNX OS against Linux/other OSes and NEVER publish raw QNX OS latency, throughput, or performance benchmarks. Frame every metric around *architectural fault isolation* (Monolithic Single-Process vs. QNX Microkernel-Isolated, both running our C11 code on QNX 8.0) and ISO 26262 Freedom From Interference (PID death/respawn, `EPERM` ability denials, Watchdog AEB hold, obstacle clearance).
2. **Zero Hardware Spend:** Must compile with QNX SDP 8.0 (`qcc`) and execute end-to-end on QEMU x86-64.
3. **Zero Synthetic QNX Telemetry:** Frontend replay captures must be byte-for-byte SHA-256-verified outputs from real QNX 8.0 QEMU execution.

## Success Criteria
1. All 6 C11 binaries build cleanly under `qcc -Vgcc_ntox86_64 -std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror` and `./scripts/build-qnx.sh` builds a bootable QEMU image.
2. `python3 scripts/spike-verify.py` passes all **5** scenarios live on QEMU, recording new respawned PIDs, non-root UIDs (`101/102/103/104/200`), all 4 custom abilities (`aegis/brake_write`, `aegis/lidar_write`, `aegis/lidar_read`, `aegis/actuator_status` with `RNLI` vs `R-LI`), per-UID locked priority caps (`1-18/16/14/10`), `DCMD_PROC_TIDSTATUS` `_NTO_CHF_FIXED_PRIORITY` priorities (`20/18/16/14/10`), `EPERM` blocks, and safe stops (`clearance > 0m`) on all 5 QNX runs vs. collisions on all 5 Monolithic runs.
3. `node scripts/verify-stage2.mjs` passes all 5 verified captures, `/api/evidence`, `/api/audit-bundle`, and live `chaos_storm` over WebSocket against real QEMU.
4. Interactive 3D split-screen web app + hero PNGs/GIF/MP4 in `assets/` render cleanly in headless Chromium (`1280×800`, `1440×900`, `1920×1080`) with zero console errors.

## What This Is NOT
- Not a production ISO 26262 certified ADAS stack or sensor perception model.
- Not an OS performance benchmark tool.

## Out of Scope (Save for Later)
- Multi-vehicle intersection simulation, real CAN hardware drivers, user accounts, cloud telemetry databases, or secpol editing tools.

## Risk Areas
- **QEMU TCG speed & watchdog timing:** Tune watchdog ticks deterministically on simulation tick counters + wall fallback so QEMU TCG emulation jitter never triggers spurious watchdogs before faults occur.
- **QNX networking inside user-mode QEMU:** Provide both `--port 9100` (`io-sock` TCP) and `--serial /dev/ser2` (TCP-backed `isa-serial` at `127.0.0.1:9101`) so host-to-QNX telemetry cannot get blocked by `vtnet0` DHCP issues.
