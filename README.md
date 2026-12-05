<div align="center">

# AegisQNX

### Attachable QNX 8.0 Microkernel IPC & Kernel-Trace Debugger Paired with a Live 5-ECU Autonomous EV Simulation

`QNX SDP 8.0.0 x86-64` · `C11 (qcc -Werror)` · `Native .kev & .pcapng` · `Wireshark qnx_ipc.lua` · `React 19 + Three.js` · `MIT License`

<br /><br />

<img src="./assets/hero-chaos-storm.png" width="100%" alt="AegisQNX docked QNX 8.0 Kernel Trace Debugger and dual 3D autonomous EV vector cockpit contrasting Monolithic collision vs QNX Microkernel safe stop" />

</div>

---

Consolidated automotive compute platforms run safety-critical perception, path planning, EV drivetrain inverter torque control, and emergency braking alongside untrusted infotainment workloads. **Under ISO 26262 Part 6 (Freedom From Interference — FFI)**, engineers must verify that no pointer crash, blocked mutex, CPU saturation burst, or unauthorized infotainment write can compromise vehicle safety.

**AegisQNX** combines two native QNX Neutrino 8.0 software architectures with an attachable **QNX 8.0 Microkernel IPC & Kernel-Trace Debugger**:
- **Monolithic Single-Process Baseline (`aegis-mono`, UID `104`, Prio `10`):** Runs perception, planning, EV traction torque, braking, and infotainment in one shared address space & mutex.
- **Least-Privilege QNX 8.0 Microkernel 5-ECU Pipeline:** Runs five isolated C11 processes (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`) supervised by `aegis-guardian` (`UID 0`) using **6 custom kernel abilities**, fixed-priority channels, `35ms` `CLOCK_MONOTONIC` pulse watchdogs, and live `tracelogger` kernel instrumentation.

Both vehicles cruise continuously through multi-lane procedural EV highway traffic until you inject faults, build a custom Chaos Storm, run `qnx>` debugger commands, mutate binary `devctl` structs in the Packet Crafter, or attach directly to your own QNX 8.0 target (`QEMU`, `TCP Guardian`, `qconn`, `SSH tracelogger`, or raw `.kev`/`.pcapng` traces).

<div align="center">

<img src="./assets/aegis-qnx-demo.gif" width="96%" alt="Animated QNX 8.0 Chaos Storm replay showing live dual 3D EV lanes synchronized with the docked QNX Kernel Trace Dissector" />

<sub>Real Chaos Storm capture from QNX 8.0.0 x86-64 QEMU (<a href="./assets/aegis-qnx-demo.mp4">full MP4 clip</a>). Zero synthetic QNX data.</sub>

</div>

---

## Live 5-ECU Architecture (All C11 Executing on QNX 8.0.0)

```mermaid
flowchart LR
  UI["Docked 3D Vector + QNX KernelTrace Cockpit (React 19 + Three.js)"] <-->|"WebSocket /ws & REST /api/*"| BR["Host Bridge & QNX Connector (server/bridge.mjs, qnxConnector.mjs)"]
  BR <-->|"/dev/ser2 · TCP · qconn · ssh tracelogger"| G["aegis-guardian (UID 0 · Prio 20 · PROCMGR_EVENT + .kev fetch)"]

  G -->|"Spawn + Custom Abilities & Prio Locks"| L["/dev/aegis/lidar (UID 101 · Prio 16 · _RESMGR_NOREPLY)"]
  L -->|"Blocking WAIT_SCAN + MsgReply"| P["aegis-planner (UID 102 · Prio 14 · brake_write + motor_write RNLI)"]
  P -->|"Verified DCMD_AEGIS_SET_CMD"| B["/dev/aegis/actuator (UID 103 · Prio 18 · 35ms Watchdog)"]
  P -->|"Verified SET_TORQUE / TORQUE_CUT"| MDRV["/dev/aegis/motor (UID 105 · Prio 17 · 35ms Watchdog)"]
  B <-->|"Interlock TORQUE_CUT"| MDRV
  I["aegis-infotainment (UID 200 · Prio 10 Locked · R-LI)"] -.->|"Rogue Brake 0% / Motor +350Nm -> EPERM"| B
  I -.->|"Rogue +350Nm -> EPERM"| MDRV

  G <-->|"Same step + fault trigger"| MONO["aegis-mono Baseline (UID 104 · Prio 10 Locked · Shared Heap + Mutex)"]
```

---

## Debugger Capabilities & Attachable QNX Tooling

- **Native `.kev` Binary Parser (`shared/kevParser.mjs`):** Decodes instrumented `procnto-smp-instr` / `tracelogger` event streams (`TRACE_HEADER_BEGIN::` / `64-bit` SMP cycle clocks / `CB`/`CC`/`CE` combine events / `PID` name tracking / `SEC:ABLE` / `USER` `trace_logi` / `SIGNAL` / `PROCDESTROY`) and handles `50,000+` frame captures at 60 FPS using fixed-24px DOM row virtualization.
- **Bi-Directional `.pcapng` & Wireshark Dissector (`shared/pcapngCodec.mjs`, `tools/wireshark/qnx_ipc.lua`):** Encodes and decodes RFC `.pcapng` files (`LINKTYPE_USER0` / `DLT 147`, 60-byte `AQNX` wire headers) preserving full C11 payload structs (`72B aegis_scan_t`, `40B aegis_cmd_t`, `40B aegis_motor_cmd_t`, `72B aegis_motor_status_t`, `64B aegis_actuator_status_t`, `24B struct _pulse`), plus a downloadable Wireshark Lua dissector (`qnx_ipc.lua`).
- **Interactive Fault Injection & Packet Crafter:** Click or drag fault chips (`SIGKILL LiDAR`, `SIGSEGV Plan`, `Motor +350Nm`, `Brake 0%`, `CPU P10`, `Cut-In 38m`) onto the **Stage Storm** tray, onto the **3D EV lanes / subsystems**, onto the **5 ECU bottom-rail pills**, or onto **IPC Flow Graph** swimlanes — or type `kill -9 lidar`, `segv planner`, `devctl /dev/aegis/motor +350Nm uid 200`, `storm`, or `reset` directly in the `qnx>` CLI bar, or edit live C11 hex bytes in **Packet Crafter**.
- **Target Attach Modes (`server/qnxConnector.mjs`):** Verified Offline Sandbox (`SHA-256` QEMU captures), Local QEMU (`:9101`), Remote TCP Guardian, native QNX `qconn` (`:8000` process/sysinfo inspection), `ssh tracelogger` live `.kev` pulls, and 100% browser-local `.kev`/`.pcapng` drag-and-drop.

---

## Verified Fault-Injection Proof (Real QNX 8.0.0 QEMU Captures)

Every fault scenario cruises at `25.5 m/s` (`57 mph`), encounters an SUV cut-in at `38.0 m` (`tick 18`), and injects live faults (`tick 22`), recorded directly from QNX 8.0.0 x86-64 QEMU (`scripts/spike-verify.py`, untruncated `.jsonl` + `.kev` verified in `captures/SHA256SUMS`):

| Scenario | ISO 26262 FFI Axis | Monolithic Baseline (`aegis-mono`) | QNX 8.0 5-ECU Microkernel | Kernel Proof Mechanism |
| --- | --- | --- | --- | --- |
| `baseline_cruise` | Nominal Closed-Loop | Clean cruise (`68.01m`, `25.73 m/s`) | Clean cruise (`68.01m`, `25.73 m/s`) | Steady ACC traction + blocking `_RESMGR_NOREPLY` IPC |
| `kill_lidar` | Crash Containment | Killed (`sig=9`), collided (`0.00m`) | Safe stop (**`12.67m`**, `0.03 m/s`) | `35ms` watchdogs cut torque & hold AEB; `PROCMGR_EVENT` respawns `lidar` |
| `segv_planner` | Spatial MMU Isolation | Killed (`sig=11`), collided (`0.00m`) | Safe stop (**`12.67m`**, `0.03 m/s`) | MMU isolates `SIGSEGV` inside UID `102`; Guardian respawns cleanly |
| `cpu_flood` | Fixed-Priority Scheduling | Stalled, collided (`0.00m`, `vmax=25.59 m/s`) | Safe stop (**`12.65m`**, `0.03 m/s`) | `_NTO_CHF_FIXED_PRIORITY` (`18>17>16>14 > IVI 10` locked `1-10`) |
| `rogue_brake` | Privilege Ability Guard | Spoofed `brake_pct=0%`, collided (`0.00m`) | Safe stop (**`12.65m`**, `0.03 m/s`) | `iofunc_client_info_able("aegis/brake_write")` rejects UID `200` (`EPERM`) |
| `rogue_motor` | EV Drivetrain Torque Guard | Spoofed `+350 N·m` surge (**`30.5 m/s`**), collided | Safe stop (**`12.65m`**, `0.03 m/s`) | `aegis/motor_write` rejects UID `200` (`EPERM`) + AEB interlock cuts torque |
| `chaos_storm` | Compound Multi-ECU Storm | Killed (`sig=9`), collided (`0.00m`) | Safe stop (**`12.76m`**, `0.00 m/s`) | `2` server respawns + `EPERM` on brake & motor + 35ms watchdog hold |

> Full guest `uname -a`, non-root `pidin -f antWp` UIDs (`101/102/103/105/200/104`), per-PID `pidin abilities` masks (`6` custom abilities), `slog2info` tails, and `14` SHA-256 digests live in **[SPIKE_LOG.md](./SPIKE_LOG.md)** and **[captures/SHA256SUMS](./captures/SHA256SUMS)**.

---

## Visual Walkthrough

<table>
  <tr>
    <td width="33%"><img src="./assets/hero-rogue-motor.png" alt="Rogue +350 Nm EV motor spoof blocked by QNX aegis/motor_write while monolithic car surges forward" /><br/><sub><b>Drivetrain Torque Guard:</b> Monolithic surges at <code>+350 N·m</code> (63 mph); QNX <code>aegis-motor</code> denies UID-200 with <code>EPERM</code> and holds torque cut.</sub></td>
    <td width="33%"><img src="./assets/hero-watchdog-hold.png" alt="5-ECU Kernel X-Ray Overlay and Watchdog AEB hold" /><br/><sub><b>5-ECU X-Ray &amp; Watchdog Hold:</b> 35ms kernel pulse timers preserve braking &amp; torque cut across sensor/planner respawn.</sub></td>
    <td width="33%"><img src="./assets/hero-flow-graph.png" alt="7-lane QNX IPC Sequence Flow Graph with EPERM and torque-cut interlocks" /><br/><sub><b>5-ECU IPC Flow Graph:</b> Interactive swimlane causality linking <code>aegis-motor</code>, <code>aegis-brake</code>, <code>EPERM</code> blocks, and Guardian respawns.</sub></td>
  </tr>
</table>

---

## QNX 8.0-Specific Technologies Used

| QNX 8.0 API / Mechanism | Role in AegisQNX | Implementation File |
| --- | --- | --- |
| `procmgr_ability_create` + `procmgr_ability` | Registers 6 custom abilities (`aegis/brake_write`, `motor_write`, `lidar_write`, `lidar_read`, `actuator_status`, `motor_status`) and locks `PROCMGR_AID_PRIORITY` ranges (`1-18/17/16/14/10`) | [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `iofunc_client_info_able` + `iofunc_client_info_ext_free` | Kernel-verified caller ability inspection in `/dev/aegis/actuator`, `/dev/aegis/motor`, and `/dev/aegis/lidar` (`EPERM` for UID `200`) | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_motor.c](./qnx/aegis_motor.c) |
| `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)` + `dispatch_create_channel` | Pins safety server thread priorities (`brake=18`, `motor=17`, `lidar=16`, `planner=14`) against priority-`10` starvation | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_motor.c](./qnx/aegis_motor.c) |
| `_RESMGR_NOREPLY` + `MsgReply` + `unblock` / `close_ocb` | Blocking event-driven IPC (`WAIT_SCAN`, `WAIT_STATUS`, `WAIT_MOTOR_STATUS`) with zero polling loops | [qnx/aegis_lidar.c](./qnx/aegis_lidar.c), [qnx/aegis_motor.c](./qnx/aegis_motor.c) |
| `pulse_attach` + `timer_create(CLOCK_MONOTONIC)` | `35ms` kernel pulse watchdogs clamping 100% AEB and `0.0 N·m` EV torque cut during upstream stalls | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_motor.c](./qnx/aegis_motor.c) |
| `MsgRegisterEvent` + `procmgr_event_notify_add` | `PROCMGR_EVENT_PROCESS_DEATH` kernel pulses delivering dead PID for same-tick respawn | [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `DCMD_PROC_TIDSTATUS`, `slog2f`, `TraceEvent` (`trace_logi`) | Live thread state matrix, syslog evidence, and custom `USER` kernel trace records captured via `tracelogger` (`.kev`) | [qnx/aegis_guardian.c](./qnx/aegis_guardian.c), [shared/kevParser.mjs](./shared/kevParser.mjs) |
| `secpol_resmgr_attach` | Security-policy-aware resource manager attachment (`libsecpol`) | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_motor.c](./qnx/aegis_motor.c) |

---

## One-Command Quickstart

> **Prerequisites:** **Option A** requires only `Node.js >= 20`. **Option B (Live QNX QEMU)** requires a Linux x86-64 host with **QNX SDP 8.0** (`qnxsdp-env.sh`), `qemu-system-x86_64`, and `Python >= 3.10`.

### Option A — Instant Verified Sandbox & Offline Debugger (Zero QNX SDK Required)

```bash
cd aegis-qnx
npm install && npm run build && npm start
```

Open **`http://127.0.0.1:4173`** to drive both EVs on the continuous autonomous highway, inject/drag faults or run `qnx>` commands, inspect all `7` SHA-256-verified `.jsonl` and `50k+` event `.kev` captures, drop your own `.kev`/`.pcapng` files into **Target & Proof**, and export Wireshark `.pcapng` + `qnx_ipc.lua`.

### Option B — Live QNX 8.0 QEMU Execution & Remote Target Attach

```bash
cd aegis-qnx
./scripts/build-qnx.sh
npm install && npm run build && npm run live
```

Attach directly in the UI (**Target & Proof**) to Local QEMU (`:9101`), a remote TCP Guardian, QNX `qconn` (`:8000`), or `ssh tracelogger` (`Pull 2s .kev`).

<details>
<summary>Automated Verification Commands (Round-Trip Codecs, Checksums, Live QEMU & Capture Rebuild)</summary>

```bash
# 1. Verify all 14 capture checksums (7 .jsonl + 7 .kev)
(cd captures && sha256sum -c SHA256SUMS)

# 2. Verify .kev parser (vs QNX traceprinter), .pcapng round-trip & EV physics
node scripts/test-trace-roundtrip.mjs

# 3. Rebuild QNX 8.0 C11 binaries + QEMU image and re-capture all 7 scenarios + SPIKE_LOG.md
source "$HOME/qnx800/qnxsdp-env.sh"
./scripts/build-qnx.sh
python3 scripts/spike-verify.py

# 4. Typecheck, bundle, run live QEMU WS verification & headless Chromium QA
npm run typecheck && npm run build
node scripts/verify-stage2.mjs
node scripts/capture-assets.mjs
```

</details>

---

## QNX Non-Commercial License Section 4.6(i) Compliance & Docs

> [!IMPORTANT]
> **Section 4.6(i) Architectural Boundary:** AegisQNX NEVER compares QNX OS against Linux or any other operating system, and NEVER publishes raw QNX OS latency, throughput, or performance benchmarks. All comparisons strictly contrast **Monolithic Single-Process (`aegis-mono`)** vs. **QNX 8.0 Microkernel-Isolated (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, `aegis-guardian`)** software architectures executing our own C11 code on QNX 8.0.0.

- **[DEVPOST_SUBMISSION.md](./DEVPOST_SUBMISSION.md)** — Full Devpost submission write-up, challenges, and accomplishments.
- **[DEMO_SCRIPT.md](./DEMO_SCRIPT.md)** — Timed `<2:45` live pitch script, interactive debugger choreography, and judge Q&A.
- **[SPIKE_LOG.md](./SPIKE_LOG.md)** — Verbatim QNX 8.0.0 guest outputs (`uname -a`, `pidin -f antWp`, `pidin abilities`, `slog2info`) and SHA-256 digests.
- **[tools/wireshark/qnx_ipc.lua](./tools/wireshark/qnx_ipc.lua)** — Standalone Wireshark Lua dissector for `AQNX` (`LINKTYPE_USER0`) exports.
- **[LICENSE](./LICENSE)** — MIT License for AegisQNX application code (QNX SDP 8.0 subject to BlackBerry/QNX Non-Commercial License).
