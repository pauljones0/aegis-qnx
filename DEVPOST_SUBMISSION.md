# AegisQNX — Devpost Submission

> **Track Targets:** Automotive & Mobility · Best Use of QNX-Specific Technologies  
> **Tagline:** ISO 26262 Freedom-From-Interference Chaos Engineering & Cryptographic Safety-Evidence Harness for QNX 8.0 ADAS

---

## Inspiration

Modern software-defined vehicles consolidate safety-critical ADAS emergency braking and untrusted cockpit infotainment onto unified high-compute ECUs. Under **ISO 26262 Part 6**, engineers must prove **Freedom From Interference (FFI)** across four distinct failure boundaries — spatial memory corruption, temporal CPU starvation, privilege escalation, and crash recovery.

In a traditional monolithic single-process ADAS pipeline, **one uncontained `SIGSEGV`, one blocked mutex, or one rogue infotainment thread zeros out emergency braking** while a vehicle barrels into a cut-in hazard. Most kernel isolation demonstrations stay trapped inside dry terminal logs (`pidin` and `slog2info`) that fail to connect real microkernel primitives to tangible vehicle physics. We built **AegisQNX** to close that gap: run real fault injection on **QNX Neutrino 8.0** inside QEMU, drive two competing C11 software architectures side by side down an identical 3D highway, and produce cryptographically hashed ISO 26262 audit artifacts straight from the running kernel.

<p align="center">
  <img src="./assets/hero-chaos-storm.png" width="95%" alt="AegisQNX split-screen FSD cockpit contrasting Monolithic collision vs QNX Microkernel safe stop during Chaos Storm" />
</p>

---

## What it does

AegisQNX puts a **Monolithic Single-Process controller (`aegis-mono`)** and a **Least-Privilege QNX 8.0 Microkernel pipeline (`aegis-lidar`, `aegis-planner`, `aegis-brake`, `aegis-infotainment`, `aegis-guardian`)** on identical `26.0 m/s` (`58 MPH`) autonomous test tracks facing a sudden `38.0 m` cut-in vehicle (`tick 18`) followed by live fault injection (`tick 22`).

- **Live Kernel Chaos Engineering Across 5 Scenarios (`Kill LiDAR`, `SEGV Planner`, `CPU Flood`, `Rogue Brake`, `Chaos Storm`):** Inject real `SIGKILL`, null-pointer `SIGSEGV` (`signal 11`), equal priority-`10` CPU saturation bursts, unauthorized UID-`200` `/dev/aegis/actuator` writes, or all four faults simultaneously (`chaos_storm`) while live physics integrates every tick.
- **Custom Kernel Ability Access Control (`aegis/brake_write`):** `aegis-guardian` defines `"aegis/brake_write"` via `procmgr_ability_create(..., PROCMGR_ADN_ROOT)` and locks non-root allowance exclusively to UID `102` (`aegis-planner`, `RNLI`), while UID `200` (`aegis-infotainment`, `R-LI`) is denied with `EPERM` inside `aegis-brake`'s `iofunc_client_info_able()` handler.
- **35ms Kernel Pulse Watchdog & Instant Guardian Respawn:** When sensor or planner IPC drops during a crash, `aegis-brake` triggers an internal `timer_create` pulse (`pulse_attach` / `message_connect`) holding 100% Watchdog AEB while `aegis-guardian` receives `PROCMGR_EVENT_PROCESS_DEATH` (`MsgRegisterEvent(&ev, SYSMGR_COID)`) and respawns failed servers under fresh PIDs.
- **Dual-Mode 3D WebGL FSD Cockpit & Audit Export:** Renders sculpted aerodynamic fastbacks, a dynamic 480-point 3D LiDAR scan cloud, animated `MsgReply` IPC packet flow, `DCMD_PROC_TIDSTATUS` priority-inheritance telemetry, interactive SVG braking curves, and one-click downloadable `/api/audit-bundle` JSON evidence packages backed by SHA-256 checksums (`captures/SHA256SUMS`).

<p align="center">
  <img src="./assets/aegis-qnx-demo.gif" width="95%" alt="Animated Chaos Storm fault containment replay on QNX 8.0" />
</p>

---

## How we built it

```mermaid
flowchart LR
  C["Three.js + React 19 Cockpit"] <-->|"WebSocket /ws & REST /api/*"| B["Node Bridge (server/bridge.mjs)"]
  B <-->|"NDJSON /dev/ser2"| G["aegis-guardian (UID 0 · Prio 20)"]
  G --> L["aegis-lidar (UID 101 · Prio 16 · Blocking devctl)"]
  L --> P["aegis-planner (UID 102 · Prio 14 · aegis/brake_write RNLI)"]
  P --> A["aegis-brake (UID 103 · Prio 18 · 35ms Timer Watchdog)"]
  I["aegis-infotainment (UID 200 · Prio 10 · R-LI Denied)"] -.->|"EPERM"| A
  G <--> M["aegis-mono Baseline (UID 104 · Prio 10)"]
```

- **QNX 8.0 Target Services (C11, `qcc -Vgcc_ntox86_64 -std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`):** Six independent C11 executables running natively on QNX 8.0.0 x86-64 QEMU without any root execution for data-plane workers (`UID 101/102/103/104/200`), sharing deterministic lane-keep and TTC braking math (`aegis_compute_control()` in `qnx/aegis_proto.h`) across both architectures.
- **QNX-Specific Kernel APIs Exercised:**
  - `procmgr_ability_create`, `procmgr_ability`, `procmgr_ability_lookup`, `iofunc_client_info_able`, `iofunc_client_info_ext_free` (custom ability creation and kernel-verified actuator enforcement).
  - `_RESMGR_NOREPLY`, `MsgReply`, `unblock`, and `close_ocb` callbacks (blocking event-driven resource-manager IPC on `/dev/aegis/lidar` and `/dev/aegis/actuator`).
  - `pulse_attach`, `message_connect`, `timer_create(CLOCK_MONOTONIC)` (failsafe 35ms Watchdog AEB pulse timer).
  - `MsgRegisterEvent(&ev, SYSMGR_COID)` + `procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH)` (supervisor crash notifications).
  - `DCMD_PROC_TIDSTATUS` via `/proc/<pid>/as` (live priority-inheritance introspection showing `aegis-brake` inheriting prio `14` from `planner` and `aegis-lidar` inheriting prio `20` from `guardian`).
  - `slog2_register` + `slog2f` (structured kernel logging) and `secpol_resmgr_attach`.
- **Host Bridge & 3D WebGL Cockpit:** Node.js `http` + `ws` bridge driving disposable QEMU x86-64 instances over `isa-serial` (`/dev/ser2`), React 19 + TypeScript + Three.js scissor-split dual viewports (`SplitFsdCanvas`), custom SVG multi-series telemetry plots, and a zero-install Verified QNX Replay mode serving verbatim `SHA256SUMS`-checked QEMU captures.

---

## Challenges we ran into

1. **Dynamic Custom Abilities vs. Static `secpol` Build Defaults:** Enabling `secpol` generation in `mkqnximage` caused `procmgr_ability_create()` under dynamic process spawning to clash with static startup security rules. Disabling automatic boot-image policy generation (`--secpol=no`) while keeping `libsecpol.so.1` for `secpol_resmgr_attach()` cleanly unlocked custom `aegis/brake_write` creation by `aegis-guardian` and exact `RNLI` / `R-LI` kernel lock masks verified via `pidin -p <pid> abilities`.
2. **Eliminating Polling & Handling Client Death Cleanly Under `_RESMGR_NOREPLY`:** Switching `aegis-lidar` and `aegis-planner` from sleep-polling loops to blocking `DCMD_AEGIS_WAIT_SCAN` IPC meant stale blocked client `rcvid` handles had to be explicitly replied with `EINTR`/`ECANCELED` inside `io_unblock` and `io_close_ocb` whenever a client process crashed via `SIGKILL` or `SIGSEGV`, allowing respawned processes to re-attach cleanly without deadlocking the resource manager.
3. **Deterministic Serial Telemetry Under User-Mode QEMU Network & CPU Contention:** Early TCP-only host-to-guest channels suffered timing fragility during user-mode DHCP initialization and CPU-saturation chaos runs. Switching the primary control plane to `isa-serial` (`127.0.0.1:9101` -> `/dev/ser2`) eliminated host-guest jitter completely across all 5 verification scenarios.
4. **Headless Software-WebGL Modal Compositing & Responsive `1280×800` Layout:** A full-viewport `backdrop-filter: blur(4px)` behind the Evidence Drawer forced expensive software readbacks over the live WebGL canvas in Chromium SwiftShader, and 5 scenario pills overflowed laptop-width `1280px` viewports. Removing modal backdrop blur and tuning `@media (max-width: 1400px)` rules eliminated runtime stalls and achieved zero clipping across `1280×800`, `1440×900`, and `1920×1080`.

---

## Accomplishments that we're proud of

- **100% Authentic QNX 8.0.0 Fault Containment Proof Across All 5 Scenarios:** Zero synthetic telemetry — every PID, UID (`101/102/103/104/200`), signal (`SIGKILL`/`SIGSEGV`), `EPERM` block, priority-inheritance transition, and clearance (`12.23m` in `kill_lidar` and `chaos_storm`, `12.40m` in `segv_planner`, `12.04m` in `cpu_flood` and `rogue_brake`) comes straight from live QNX 8.0 QEMU execution, verified by `sha256sum -c captures/SHA256SUMS`.
- **Least-Privilege Separation Down to Kernel Ability Bits:** Proved with `pidin abilities` that `aegis-planner` (`u102`) holds `aegis/brake_write RNLI` while compromised `aegis-infotainment` (`u200`) holds `aegis/brake_write R-LI` — blocked by the kernel/resource-manager interface even when sending the exact same `DCMD_AEGIS_SET_CMD` struct.
- **Compound `Chaos Storm` Resilience:** Even when simultaneous CPU starvation, UID-`200` brake-release spoofing, `SIGKILL` sensor destruction, and delayed `SIGSEGV` planner faulting strike within a 5-tick window, the QNX 8.0 pipeline trips its 35ms Watchdog AEB hold, denies `EPERM`, respawns both failed servers, and halts `12.23m` clear of the cut-in vehicle while the monolithic baseline crashes (`sig=9`, `0.0m`).

| Watchdog AEB Hold Mid-Fault | Kernel `EPERM` Privilege Block | Cryptographic Evidence & Audit Drawer |
| --- | --- | --- |
| <img src="./assets/hero-watchdog-hold.png" alt="Watchdog AEB Hold" /> | <img src="./assets/hero-eperm-block.png" alt="Kernel EPERM Block" /> | <img src="./assets/hero-evidence.png" alt="Evidence Drawer" /> |

---

## What we learned

- **Architectural Isolation Must Pair Capability Boundaries with Deterministic Watchdogs:** Respawning a crashed sensor process quickly is not enough if braking drops to `0%` during process recovery; pairing `PROCMGR_EVENT_PROCESS_DEATH` supervisor recovery with a self-contained `timer_create` pulse watchdog inside `aegis-brake` preserves continuous 100% AEB through double faults.
- **`pidin abilities` and `DCMD_PROC_TIDSTATUS` Make ISO 26262 Evidence Concrete:** Reading live locked masks (`RNLI` vs `R-LI`) and `MsgSend` priority inheritance directly off the running microkernel turns abstract safety principles into verifiable kernel receipts.

---

## What's next for AegisQNX

- **Physical Hardware Target Verification:** Port the QNX image build script from x86-64 QEMU to an ARM64 embedded evaluation target (e.g., Raspberry Pi 4 / NXP i.MX8 QNX BSP) while keeping zero-hardware QEMU simulation as the CI regression gate.
- **Continuous CI Safety Regression Gate:** Integrate `scripts/spike-verify.py` and `/api/audit-bundle` exports into automated pull-request checks that enforce minimum FFI clearance thresholds and zero unexpected `aegis/brake_write` grants.
- **Multi-Sensor Fusion Extension:** Add redundant radar and wheel-speed resource managers so `aegis-planner` cross-checks sensor disagreement before commanding actuator hold.

---

## Built With

`QNX SDP 8.0` · `C11 (qcc)` · `QNX Resource Managers (iofunc/dispatch)` · `procmgr_ability` · `slog2` · `QEMU x86-64` · `Node.js` · `WebSocket` · `React 19` · `TypeScript` · `Three.js (WebGL)` · `Vite`

---

## QNX Non-Commercial License Section 4.6(i) Compliance Statement

All execution traces, telemetry captures, and metrics strictly compare **Monolithic Single-Process (`aegis-mono`)** vs. **QNX 8.0 Microkernel-Isolated** software architectures, both written in our own C11 code and executing on QNX Neutrino 8.0.0. Zero comparisons against Linux or other operating systems and zero raw OS latency, throughput, or performance benchmarks are included or published anywhere in this project.

## AI Tools Disclosure

Generative AI coding and documentation assistants (Claude / Antigravity / Gemini) were used alongside human engineering direction to iterate on C11 QNX system calls, Three.js WebGL rendering, TypeScript cockpit components, verification harnesses, and documentation copy. Every QNX kernel behavior, compilation flag, QEMU execution trace, `pidin` / `slog2info` capture, SHA-256 digest, and browser screenshot was executed, inspected, and verified end-to-end against real QNX 8.0.0 x86-64 QEMU runs (`scripts/spike-verify.py`, `scripts/verify-stage2.mjs`, and `scripts/capture-assets.mjs`).
