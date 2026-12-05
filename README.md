<div align="center">

# AegisQNX

### ISO 26262 Freedom-From-Interference Chaos Engineering & Cryptographic Safety-Evidence Harness for QNX 8.0 ADAS

`QNX SDP 8.0.0 x86-64` · `C11 (qcc -Werror)` · `ISO 26262 FFI Verified` · `React 19 + Three.js` · `QEMU x86-64` · `MIT License`

<br /><br />

<img src="./assets/hero-chaos-storm.png" width="100%" alt="AegisQNX split-screen FSD telemetry cockpit contrasting Monolithic collision vs QNX 8.0 Microkernel safe stop during Chaos Storm" />

</div>

---

Consolidated automotive ECUs run safety-critical ADAS braking alongside untrusted infotainment workloads on a single compute module. **Under ISO 26262 Part 6 (Freedom From Interference — FFI)**, engineers must prove that no memory fault, crashed sensor driver, CPU saturation burst, or compromised infotainment thread can silence emergency braking — yet monolithic verification lacks kernel-level chaos injection paired with auditable cryptographic proof.

**AegisQNX** is an ISO 26262 FFI fault-injection and safety-evidence harness built natively for **QNX Neutrino 8.0**. On the same QNX 8.0 x86-64 microkernel inside QEMU, AegisQNX drives identical C11 lane-keep and time-to-collision (TTC) braking math across two contrasting software architectures — a **Monolithic Single-Process (`aegis-mono`)** and a **Least-Privilege Microkernel Pipeline (`aegis-lidar`, `aegis-planner`, `aegis-brake`, `aegis-infotainment`, `aegis-guardian`)** — and streams live kernel telemetry into a split-screen 3D WebGL cockpit plus exportable ISO 26262 JSON audit bundles.

<div align="center">

<img src="./assets/aegis-qnx-demo.gif" width="96%" alt="Animated QNX 8.0 Chaos Storm replay showing live Watchdog AEB hold, EPERM denial, and dual PID respawn" />

<sub>Real Chaos Storm capture from QNX 8.0.0 x86-64 QEMU (<a href="./assets/aegis-qnx-demo.mp4">full MP4 clip</a>). Zero synthetic QNX data.</sub>

</div>

---

## Live Architecture (All C11 Executing on QNX 8.0.0)

```mermaid
flowchart LR
  UI["3D FSD WebGL Cockpit (React 19 + Three.js)"] <-->|"WebSocket /ws & REST /api/*"| BR["Host Bridge (server/bridge.mjs)"]
  BR <-->|"NDJSON over /dev/ser2"| G["aegis-guardian (UID 0 - Prio 20 - PROCMGR_EVENT + TIDSTATUS)"]

  G -->|"Spawn + Non-Root Ability & Prio Locks"| L["/dev/aegis/lidar (UID 101 - Fixed Prio 16 - _RESMGR_NOREPLY)"]
  L -->|"Blocking devctl WAIT_SCAN + MsgReply"| P["aegis-planner (UID 102 - Prio 14 - brake_write + lidar_read RNLI)"]
  P -->|"Verified DCMD_AEGIS_SET_CMD"| B["/dev/aegis/actuator (UID 103 - Fixed Prio 18 - 35ms TIMER_ABSTIME Watchdog)"]
  B -->|"DCMD_AEGIS_WAIT_STATUS"| G
  I["aegis-infotainment (UID 200 - Prio 10 Locked - Abilities R-LI)"] -.->|"Rogue SET_CMD -> EPERM"| B

  G <-->|"Same step + fault trigger"| M["aegis-mono Baseline (UID 104 - Prio 10 Locked - Shared Memory + Mutex)"]
```

<details>
<summary>How QNX 8.0 Enforces All Four ISO 26262 FFI Axes in This Pipeline</summary>

1. **Spatial Memory Isolation (`SIGSEGV` Containment):** `aegis-planner` (UID `102`, `RLIMIT_CORE=0`) executes in its own MMU-protected address space. A null-pointer dereference (`SIGSEGV`, signal `11`) terminates only `aegis-planner`, never corrupting `aegis-brake` or `aegis-lidar`, and `aegis-guardian` receives a `SIGEV_MAKE_UPDATEABLE` `PROCMGR_EVENT_PROCESS_DEATH` pulse (`MsgRegisterEvent(&ev, SYSMGR_COID)`) carrying the exact dead PID for 1-tick respawn.
2. **Temporal Scheduling & Fixed-Priority Channels (`CPU Flood`):** `aegis-infotainment` (UID `200`) and `aegis-mono` (UID `104`) both run at priority `10` with locked `PROCMGR_AID_PRIORITY` ranges (`1-10`). Under CPU saturation, `aegis-mono`'s internal infotainment worker contends on `g_mono_lock` and starves braking (`39` stalled ticks), whereas QNX preemptive scheduling + `_NTO_CHF_FIXED_PRIORITY` resource manager channels (`aegis-brake=18`, `aegis-lidar=16`, `aegis-planner=14` > `infotainment=10`) guarantee uninterrupted sensor/actuator execution.
3. **Privilege & Custom Kernel Ability Enforcement (`Rogue Brake`):** `aegis-guardian` registers 4 custom abilities (`aegis/brake_write`, `aegis/lidar_write`, `aegis/lidar_read`, `aegis/actuator_status`) via `procmgr_ability_create(..., PROCMGR_ADN_ROOT)`, grants+locks `RNLI` strictly to authorized roles (e.g., only UID `102` `aegis-planner` holds `aegis/brake_write RNLI`), and locks `R-LI` deny for all other non-root UIDs. Both `/dev/aegis/actuator` and `/dev/aegis/lidar` verify callers via `iofunc_client_info_able()`, rejecting UID `200` with `EPERM` and logging to `slog2info`.
4. **Fault & Deterministic Failsafe Recovery (`Kill LiDAR` & `Chaos Storm`):** Blocking `_RESMGR_NOREPLY` / `MsgReply` IPC eliminates polling loops while a 35ms `CLOCK_MONOTONIC` `TIMER_ABSTIME` kernel pulse timer (`pulse_attach` + `message_connect` + `timer_create`) engages 100% Watchdog AEB hold whenever upstream sensor/planner updates stall across a respawn boundary.

</details>

---

## Verified Fault-Injection Proof (Real QNX 8.0.0 QEMU Captures)

Every scenario begins at `26.0 m/s` (`58 MPH`) with a sudden cut-in obstacle at `38.0 m` (`tick 18`) followed by live fault injection (`tick 22`), streamed verbatim from C11 binaries running inside QNX 8.0.0 x86-64 QEMU (`scripts/spike-verify.py`):

| Scenario | ISO 26262 FFI Dimension | Monolithic Single-Process (`aegis-mono`) | QNX 8.0 Microkernel Pipeline | Kernel Proof Mechanism |
| --- | --- | --- | --- | --- |
| `kill_lidar` | Fault & Crash Containment | Crashed (`sig=9`), collided (`0.00m`) | Safe stop (`12.23m` clearance, `0.00 m/s`) | `35ms` `TIMER_ABSTIME` Watchdog AEB hold + `PROCMGR_EVENT_PROCESS_DEATH` lidar respawn |
| `segv_planner` | Spatial Memory Isolation | Crashed (`sig=11`), collided (`0.00m`) | Safe stop (`12.23m` clearance, `0.00 m/s`) | MMU containment isolates planner crash + `RLIMIT_CORE=0` 1-tick respawn + Watchdog AEB |
| `cpu_flood` | Temporal / Scheduling FFI | Stalled `39` ticks (`g_mono_lock`), collided (`0.00m`) | Safe stop (`12.04m` clearance, `0.00 m/s`) | `_NTO_CHF_FIXED_PRIORITY` (`brake=18, lidar=16, planner=14 > infotainment=10`, locked `1-10`) |
| `rogue_brake` | Privilege & Ability FFI | Shared state overwritten (`54` ticks stalled), collided (`0.00m`) | Safe stop (`12.04m` clearance, `0.00 m/s`) | `iofunc_client_info_able("aegis/brake_write")` rejects UID `200` with `EPERM` |
| `chaos_storm` | Compound 4-Fault Storm | Crashed (`sig=9`), collided (`0.00m`) | Safe stop (`12.23m` clearance, `0.00 m/s`) | `2` server respawns (`lidar` & `planner`), `EPERM` block (`1`), Watchdog AEB hold |

> Raw session logs, live `pidin -f antWp` non-root UIDs (`101/102/103/104/200`), per-PID `pidin abilities` lock masks (`RNLI` vs `R-LI`), `slog2info` tails, and exact SHA-256 verification digests live in **[SPIKE_LOG.md](./SPIKE_LOG.md)** and **[captures/SHA256SUMS](./captures/SHA256SUMS)**.

---

## Visual Walkthrough

<table>
  <tr>
    <td width="33%"><img src="./assets/hero-watchdog-hold.png" alt="Watchdog AEB Hold active mid-fault" /><br/><sub><b>Watchdog AEB Hold:</b> 35ms kernel pulse timer locks 100% emergency braking during sensor/planner respawn.</sub></td>
    <td width="33%"><img src="./assets/hero-eperm-block.png" alt="Kernel EPERM ability denial on UID 200" /><br/><sub><b>Privilege FFI (EPERM):</b> <code>aegis-brake</code> rejects spoofed UID-200 brake release while holding 12.04m clearance.</sub></td>
    <td width="33%"><img src="./assets/hero-evidence.png" alt="Evidence and Audit Export Drawer" /><br/><sub><b>Cryptographic Audit Drawer:</b> SHA-256 verification, <code>pidin abilities</code>, <code>slog2info</code>, & JSON bundle export.</sub></td>
  </tr>
</table>

---

## QNX 8.0-Specific Technologies Used

| QNX 8.0 API / Mechanism | Role in AegisQNX | Implementation File |
| --- | --- | --- |
| `procmgr_ability_create` + `procmgr_ability` | Registers 4 custom abilities (`aegis/brake_write`, `aegis/lidar_write`, `aegis/lidar_read`, `aegis/actuator_status`) and locks per-UID `RNLI`/`R-LI` & `PROCMGR_AID_PRIORITY` ranges (`1-18/16/14/10`) | [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `procmgr_ability_lookup` + `iofunc_client_info_able` | Kernel-verified caller ability inspection on actuator & LiDAR `devctl`s, rejecting unauthorized writers/readers with `EPERM` | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_lidar.c](./qnx/aegis_lidar.c) |
| `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)` + `dispatch_create_channel` | Pins safety resource-manager thread priorities (`brake=18`, `lidar=16`) against priority-`10` `cpu_flood` preemption | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_lidar.c](./qnx/aegis_lidar.c) |
| `_RESMGR_NOREPLY` + `MsgReply` + `unblock` / `close_ocb` | Event-driven blocking `devctl` IPC (`DCMD_AEGIS_WAIT_SCAN`, `DCMD_AEGIS_WAIT_STATUS`) with zero polling loops | [qnx/aegis_lidar.c](./qnx/aegis_lidar.c), [qnx/aegis_brake.c](./qnx/aegis_brake.c) |
| `pulse_attach` + `message_connect` + `timer_create` (`TIMER_ABSTIME`) | Deterministic 35ms `CLOCK_MONOTONIC` kernel pulse Watchdog driving 100% AEB hold if planner IPC stalls | [qnx/aegis_brake.c](./qnx/aegis_brake.c) |
| `MsgRegisterEvent` + `procmgr_event_notify_add` + `SIGEV_MAKE_UPDATEABLE` | Receives `PROCMGR_EVENT_PROCESS_DEATH` kernel pulses carrying exact dead PID for immediate respawn | [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `DCMD_PROC_TIDSTATUS` (`/proc/<pid>/as`) | Live Neutrino thread state & fixed-priority telemetry (`brake=18`, `lidar=16`, `planner=14`, `info=10`) streaming to HUD | [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `slog2_register` + `slog2f` | Structured kernel system logs capturing ability denials (`EPERM`), Watchdog trips, and respawns | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `secpol_resmgr_attach` | Resource manager device attachment compatible with QNX security policy APIs (`libsecpol.so.1`) | [qnx/aegis_brake.c](./qnx/aegis_brake.c) |

---

## One-Command Quickstart

> **Prerequisites:** **Option A** requires only `Node.js >= 20`. **Option B (Live QNX QEMU)** additionally requires a Linux x86-64 host with **QNX SDP 8.0** (sourced via `qnxsdp-env.sh`), `qemu-system-x86_64`, and `Python >= 3.10`.

### Option A — Instant Verified QNX Replay (Zero QNX SDK or QEMU Install Required)

```bash
cd aegis-qnx
npm install && npm run build && npm start
```

Open **`http://127.0.0.1:4173`** to explore all 5 SHA-256-verified QNX 8.0 captures, 3D FSD viewports, interactive timeline scrubber, and `/api/audit-bundle` ISO 26262 audit export immediately.

### Option B — Live QNX 8.0 QEMU Execution (QNX SDP 8.0 + `qemu-system-x86_64`)

```bash
cd aegis-qnx
./scripts/build-qnx.sh
npm install && npm run build && npm run live
```

Open **`http://127.0.0.1:4173`**, toggle **Live QNX QEMU**, pick any scenario or click the **Live Fault Stack** buttons (`+SIGKILL LiDAR`, `+SIGSEGV Planner`, `+CPU Flood`, `+Rogue Brake`) to inject live faults inside the running QNX 8.0 kernel.

<details>
<summary>Automated Verification Commands (Host Bridge, Checksums & Fresh QNX Image Re-Capture)</summary>

```bash
# 1. Verify all 5 JSONL capture checksums
(cd captures && (sha256sum -c SHA256SUMS || shasum -a 256 -c SHA256SUMS))

# 2. Rebuild QNX 8.0 C11 binaries + disposable QEMU image and re-run all 5 QEMU scenarios + SPIKE_LOG.md
./scripts/build-qnx.sh
python3 scripts/spike-verify.py

# 3. Typecheck, build web assets, and run live WebSocket + REST end-to-end verification against QEMU
npm run typecheck && npm run build
node scripts/verify-stage2.mjs
```

</details>

---

## QNX Non-Commercial License Section 4.6(i) Compliance & Project Docs

> [!IMPORTANT]
> **Section 4.6(i) Architectural Boundary:** AegisQNX NEVER compares QNX OS against Linux or any other operating system, and NEVER publishes raw QNX OS latency, throughput, or performance benchmarks. All comparisons strictly contrast **Monolithic Single-Process (`aegis-mono`)** vs. **QNX 8.0 Microkernel-Isolated (`aegis-lidar`, `aegis-planner`, `aegis-brake`, `aegis-infotainment`, `aegis-guardian`)** software architectures executing our own C11 code on QNX 8.0.0.

- **[DEVPOST_SUBMISSION.md](./DEVPOST_SUBMISSION.md)** — Full Devpost write-up, challenges, accomplishments, and transparent AI tools disclosure.
- **[DEMO_SCRIPT.md](./DEMO_SCRIPT.md)** — Timed `<2:45` live/video pitch script, click choreography, judge Q&A, and backup plan.
- **[SPIKE_LOG.md](./SPIKE_LOG.md)** — Verbatim QNX 8.0.0 guest outputs (`uname -a`, `pidin -f antWp`, `pidin abilities`, `slog2info`) and SHA-256 digests.
- **[PRD.md](./PRD.md)** — Full product and protocol specification.
- **[LICENSE](./LICENSE)** — MIT License for AegisQNX application code (QNX Neutrino SDP 8.0 subject to BlackBerry/QNX Non-Commercial License).
