# AegisQNX — Devpost Submission

> **Track Targets:** Automotive & Mobility · Best Use of QNX-Specific Technologies  
> **Tagline:** Attachable QNX 8.0 Microkernel IPC & Kernel-Trace Debugger Paired with a Live 5-ECU Autonomous EV Simulation

---

## Inspiration

Modern software-defined EVs consolidate safety-critical perception, path planning, electric motor torque control, and AEB braking alongside untrusted infotainment apps on unified high-compute ECUs. Under **ISO 26262 Part 6 (Freedom From Interference)**, safety engineers must prove that no memory fault, mutex starvation, CPU flood, or compromised infotainment write can compromise emergency stopping or command unintended motor acceleration.

Even more importantly, kernel isolation usually stays invisible inside raw terminal text logs (`pidin`, `slog2info`, and binary `.kev` dumps) rather than giving developers a real attachable debugger tied directly to EV kinematics. We built **AegisQNX** to deliver both: a genuine Wireshark-grade **QNX 8.0 Kernel Trace Debugger** (`.kev`, `.pcapng`, `qnx_ipc.lua`, `qconn`, live fault crafting) docked beneath a dual **Autonomous EV Vector Cockpit** running competing C11 architectures side-by-side on **QNX Neutrino 8.0**.

<p align="center">
  <img src="./assets/hero-chaos-storm.png" width="95%" alt="AegisQNX docked QNX 8.0 Kernel Trace Debugger and split 3D EV lanes during Chaos Storm" />
</p>

---

## What it does

AegisQNX puts a **Monolithic Single-Process EV stack (`aegis-mono`, UID `104`, Prio `10`)** and a **Least-Privilege QNX 8.0 5-ECU Microkernel pipeline (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, supervised by `aegis-guardian`)** onto identical continuous multi-lane EV highways:

- **Continuous Live EV Playground (`Vector Chase` + Interactive Faults):** Both EVs drive smoothly through procedural multi-lane highway traffic at `25.5 m/s` (`57 mph`) until you inject faults, stage a custom **Chaos Storm**, drag-and-drop fault chips onto 3D subsystems or debugger rows, type commands into the `qnx>` CLI (`kill -9 lidar`, `devctl /dev/aegis/motor +350Nm uid 200`, `storm`, `reset`), or mutate C11 `devctl` structs in the **Packet Crafter**.
- **5-ECU Privilege & Drivetrain Torque Isolation (`6` Custom Abilities):** `aegis-guardian` registers 6 custom kernel abilities (`aegis/brake_write`, `aegis/motor_write`, `aegis/lidar_write`, `aegis/lidar_read`, `aegis/actuator_status`, `aegis/motor_status`) via `procmgr_ability_create(..., PROCMGR_ADN_ROOT)`, locking non-root `RNLI` permissions strictly to authorized safety processes while denying UID `200` (`aegis-infotainment`, `R-LI`, prio locked `1-10`) with `EPERM` inside `iofunc_client_info_able()`. In `rogue_motor`, compromised UID-`200` accelerates the Monolithic EV to **`30.5 m/s`** into a collision while QNX `aegis-motor` denies the spoof with `EPERM`, holds `0 N·m` torque cut, and stops cleanly at **`12.65 m`**.
- **Native `.kev` Kernel Parser & Virtualized 50k+ Packet Debugger:** Parses instrumented `procnto-smp-instr` / `tracelogger` `.kev` binaries in TypeScript/ESM (`shared/kevParser.mjs`) and streams virtualized `50,000+` event tables (< 100 mounted DOM rows, < 30 ms filter queries), synchronized with clickable C11 hex byte slices (`72B aegis_scan_t`, `40B aegis_cmd_t`, `40B aegis_motor_cmd_t`, `72B aegis_motor_status_t`, `64B aegis_actuator_status_t`, `24B struct _pulse`), a **7-lane IPC Flow Graph**, and **Fixed-Priority Scheduler + EV Motor Torque Curves**.
- **Attachable QNX 8.0 Tooling & `.pcapng` Portability:** Connect via **Target & Proof** to Local QEMU (`:9101`), Remote TCP Guardian, native QNX `qconn` (`:8000`), or `ssh tracelogger` (`Pull 2s .kev`), drag-and-drop any `.kev` or `.pcapng` offline in your browser, or export binary `.pcapng` (`LINKTYPE_USER0`) paired with `tools/wireshark/qnx_ipc.lua`.

<p align="center">
  <img src="./assets/aegis-qnx-demo.gif" width="95%" alt="Animated Chaos Storm replay in AegisQNX" />
</p>

---

## How we built it

```mermaid
flowchart LR
  C["Three.js + React 19 Docked Cockpit"] <-->|"WebSocket /ws & REST /api/*"| B["Node Bridge & QnxTargetConnector"]
  B <-->|"/dev/ser2 · TCP · qconn · ssh"| G["aegis-guardian (UID 0 · Prio 20)"]
  G --> L["aegis-lidar (UID 101 · Prio 16 · Blocking WAIT_SCAN)"]
  L --> P["aegis-planner (UID 102 · Prio 14 · brake_write + motor_write RNLI)"]
  P --> A["aegis-brake (UID 103 · Prio 18 · 35ms Watchdog)"]
  P --> M["aegis-motor (UID 105 · Prio 17 · 35ms Watchdog)"]
  A <-->|"TORQUE_CUT"| M
  I["aegis-infotainment (UID 200 · Prio 10 Locked · R-LI Denied)"] -.->|"EPERM"| A
  I -.->|"EPERM"| M
  G <--> MONO["aegis-mono Baseline (UID 104 · Prio 10 Locked)"]
```

- **QNX 8.0 Target Binaries (`qcc -Vgcc_ntox86_64 -std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`):** Seven C11 binaries (`aegis-guardian`, `aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, `aegis-mono`) running identically deterministic `aegis_compute_control()` kinematics on QNX 8.0.0 x86-64 QEMU.
- **Zero-Install Verified Sandbox (`14` SHA-256 Artifacts):** All 7 scenarios (`baseline_cruise`, `kill_lidar`, `segv_planner`, `cpu_flood`, `rogue_brake`, `rogue_motor`, `chaos_storm`) bundle both `.jsonl` telemetry and untruncated `.kev` `tracelogger` traces verified by `sha256sum -c captures/SHA256SUMS`.

---

## Challenges we ran into

1. **Multi-ECU Watchdog Coupling Between `aegis-planner` and `aegis-motor`:** Early QEMU captures showed `DCMD_AEGIS_TORQUE_CUT` during nominal AEB braking failing to advance `g_last_cmd_tick` inside `aegis-motor`, causing premature watchdog trips at T18 before fault injection. Updating command-tick tracking cleanly inside the torque-cut branch aligned motor and brake watchdogs across all 7 scenarios.
2. **Capturing Untruncated Fault-Window `.kev` Traces Over Serial Control Channels:** Standard full-run `tracelogger` output easily exceeds fixed chunk read loops, truncating `.kev` captures before the `T22` chaos window. Triggering `tracelogger` across the fault window and pulling until `eof` over `fetch_kev` preserves complete, uncorrupted kernel event traces (`1.2–1.6 MB` fault captures, `4.0 MB` cruise trace) verified directly against QNX `traceprinter`.
3. **50,000-Event Browser Rendering at 60 FPS Alongside Two WebGL Scenes:** Mounting 50,391 HTML table rows locks browser layout. Implementing fixed-24px DOM window virtualization (~28 rendered rows), pre-compiled display-filter predicates (~27 ms over 50k frames), and scroll-safe virtual slicing keeps both 3D WebGL viewports and hex dissection responsive down to `1280×800`.

---

## Accomplishments that we're proud of

- **100% Authentic QNX 8.0.0 5-ECU Proof Across 7 Scenarios & 14 SHA-256 Artifacts:** Verified in QEMU with real non-root UIDs (`101/102/103/105/200/104`), fixed-priority channels (`18/17/16/14/10`), `EPERM` denials on both `/dev/aegis/actuator` and `/dev/aegis/motor` (stopping cleanly at **`12.76 m`** in `chaos_storm` and **`12.65 m`** in `rogue_motor` vs Monolithic's **`30.5 m/s`** unintended surge crash).
- **Wireshark-Grade Interoperability:** Seamless `.kev` parsing (exact QNX `traceprinter` event parity), RFC `.pcapng` (`LINKTYPE_USER0` / `AQNX`) export & round-trip decoding, `qnx_ipc.lua`, interactive CLI/Packet Crafter injection, and live QNX `qconn`/`ssh tracelogger` attachment.

| Drivetrain Torque Guard (`rogue_motor`) | 5-ECU IPC Sequence Flow Graph | Ev Curves & Fixed-Priority Matrix |
| --- | --- | --- |
| <img src="./assets/hero-rogue-motor.png" alt="Rogue Motor EPERM Block" /> | <img src="./assets/hero-flow-graph.png" alt="7-Column QNX IPC Flow Graph" /> | <img src="./assets/hero-watchdog-hold.png" alt="5-ECU X-Ray Watchdog Hold" /> |

---

## QNX Non-Commercial License Section 4.6(i) Notice

AegisQNX strictly complies with QNX Non-Commercial License Section 4.6(i): it never compares QNX OS against Linux or any other operating system and publishes zero raw OS latency/throughput benchmarks. All evidence contrasts **Monolithic Single-Process** vs. **QNX Microkernel-Isolated** software architectures executing C11 on QNX 8.0.0.
