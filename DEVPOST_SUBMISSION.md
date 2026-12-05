# AegisQNX — Devpost Submission

> **Eligible Track Alignment (per `qnx.devpost.com/rules`):** **Grand Prize ($10,000)** · **Developer Tooling & Host Tools ($4,000)** · **Automotive & Mobility ($4,000)** · **Best Use of QNX-Specific Technologies ($3,500)** · **Best Codelab / Tutorial ($3,500)** · **Community Choice**  
> **Tagline:** Attachable "Wireshark for QNX 8.0" Microkernel IPC, `.kev`, & `.pcapng` Debugger Paired with a Live 5-ECU Autonomous EV Simulation

---

## Inspiration

Consolidated software-defined EV compute nodes place perception, path planning, electric motor torque control, and autonomous emergency braking (AEB) alongside untrusted consumer infotainment on shared multi-core SoCs. Under **ISO 26262 Part 6 (Freedom From Interference — FFI)**, engineers must verify that no invalid memory access, scheduler starvation burst, cross-process shared-memory probe, or rogue infotainment `devctl()` can impair braking or trigger unintended EV acceleration.

Today, proving microkernel isolation mostly happens inside disparate terminal dumps (`pidin`, `secpol`, `slog2info`, `traceprinter` over binary `.kev` captures), detached from actual vehicle kinematics. We built **AegisQNX** to close that gap cleanly: an open-source **"Wireshark for QNX 8.0"** toolchain (`bin/qnxshark.mjs` CLI, desktop Wireshark `extcap` + `qnx_ipc.lua`, fused `.kev` + C11 wire-tap web workbench, and an offline deterministic + BYOK AI Forensics Copilot) docked directly beneath a live 2D multi-lane autonomous EV simulation comparing two real QNX Neutrino 8.0 C11 architectures side-by-side.

<p align="center">
  <img src="./assets/gallery/01-hero-cockpit.png" width="96%" alt="AegisQNX docked QNX 8.0 Kernel Trace Debugger and dual 3D autonomous EV cockpit" />
</p>

---

## What It Does

AegisQNX runs a **Monolithic Single-Process baseline (`aegis-mono`, `UID 104`, `aegis_mono_t`)** alongside a **5-ECU QNX 8.0.0 Microkernel Stack (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, supervised by `aegis-guardian`)** on matching procedural multi-lane highways:

1. **Real Confined 5-ECU QNX 8.0.0 Microkernel Stack:**
   - **Compiled Immutable `.secpol` (`qnx/aegis.secpol`):** All seven identities (`aegis_guardian_t`, `aegis_brake_t`, `aegis_motor_t`, `aegis_lidar_t`, `aegis_planner_t`, `aegis_ivi_t`, `aegis_mono_t`) transition via `secpol_transition_type()` and attach resource managers via `secpol_resmgr_attach()`; on-target `secpol -Q` confirms **`policy id:e98c034c (immutable)`**.
   - **Zero-Copy Handle-Scoped SHM LiDAR:** `aegis-lidar` populates a 180-ray (`1,480 B`) point cloud in `SHM_ANON` and grants a read-only handle (`shm_create_handle(..., planner_pid, O_RDONLY, ...)`) exclusively to `aegis-planner`; UID-200 hijack attempts fail at kernel level with **`errno=3 (ESRCH)`** (`chaos_storm.jsonl` tick 22: `DCMD_AEGIS_GET_LIDAR_SHM err=0`, `SHM_OPEN_HANDLE_DENY err=3`).
   - **`SCHED_SPORADIC` CPU Policing + Fixed-Priority Channels:** `aegis-infotainment` runs under **`SCHED_SPORADIC` (`10 -> 2`, `8ms / 50ms` replenishment budget)** while safety channels pin `_NTO_CHF_FIXED_PRIORITY` (`brake=18 > motor=17 > lidar=16 > planner=14`).
   - **Drivetrain & Brake Guard (`rogue_motor`, `chaos_storm`):** `iofunc_client_info_able()` enforces `aegis/motor_write` and `aegis/brake_write`. When compromised UID-`200` injects `+350 N·m`, Monolithic surges to **`30.50 m/s`** into a crash; QNX `aegis-motor` denies UID `200` with `EPERM`, holds `0.0 N·m` torque cut, and stops cleanly at **`12.65 m`** (`12.76 m` in compound `chaos_storm`).
2. **"Wireshark for QNX 8.0" Tooling Suite:**
   - **Fused Dissector (`shared/kevParser.mjs`):** Correlates `103,419–470,880` genuine `tracelogger` `.kev` events with `MAX_WIRE_TAPS 24` C11 wire structs inside a fixed-`24px` virtualized table (`< 100` mounted DOM rows), featuring **Filter Autocomplete**, **Packet Diff**, **Follow IPC Stream**, **Scheduler Tick Brush**, and a live-injecting **Packet Crafter**.
   - **`qnxshark` CLI & Desktop Wireshark Plugin:** Standalone `bin/qnxshark.mjs` (`inspect`, `convert`, `attach`, `diagnose`) plus POSIX-FIFO `tools/wireshark/qnxshark_extcap.py` and `tools/wireshark/qnx_ipc.lua` (`PCAPNG LINKTYPE_USER0 / AQNX` with struct ID `8` `aegis_lidar_shm_t`) tested cleanly in automated `luac`/`lua` runs.
3. **100% Offline Deterministic + BYOK AI Kernel Forensics Copilot (`shared/aiForensics.mjs`):**
   - Produces cited `#pkt` root-cause chains across raw `.kev` captures (`#33500 SIGKILL`, `#34136 EPERM`, `#33376 ESRCH SHM`, `#37225 35ms watchdog`, `#39994 Guardian respawn`), compiles natural language queries into Wireshark display filters, scores all 4 ISO 26262 FFI axes, and generates copyable `aegis.secpol` + C11 remediation patches.
4. **Interactable 2D EV Playground & Reproducible QNX Codelab:**
   - Live highway cruise with steering evasion (`steer_rad`), `WASD`/Arrow manual override, clickable road hazards, drag-and-drop storm builder, 180-ray 3D LiDAR point cloud, 3D ECU picking, and an offline GitHub Pages + **QNX Codelab** (`docs/` + `docs/codelab/index.html`) verified verbatim against QNX 8.0.0 QEMU.

<p align="center">
  <img src="./assets/aegis-qnx-demo.gif" width="96%" alt="Animated QNX 8.0 Chaos Storm replay in AegisQNX" />
</p>

---

## How We Built It

- **Dual-Architecture QNX 8.0 C11 Binaries (`qcc -std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`):** Verified cleanly for both **`x86_64`** (QEMU) and **`aarch64le`** (Raspberry Pi 5) via `./scripts/build-qnx.sh --check-aarch64`.
- **Attachable Live QNX Connector (`server/qnxConnector.mjs`):** Supports Offline SHA-256 Sandbox, Local QEMU (`:9101`), Remote TCP Guardian, native QNX `qconn` (`:8000` `Info` + `service sinfo` + `get pids` -> `13` live processes), and `ssh tracelogger` live `.kev` pulls.
- **Reproducible Captures (`captures/SHA256SUMS`):** Seven QEMU scenarios producing **14 SHA-256 verified artifacts** (`7 .jsonl` + `7 .kev` up to `470,880` `.kev` packets).

---

## Challenges & How We Solved Them

1. **Closing Real Microkernel & Wire-Tap Gaps Under Red-Team Audit:** Early wire taps cleared per-tick buffers mid-step, hiding `SHM_OPEN_HANDLE_DENY` (`ESRCH`) and `DCMD_AEGIS_GET_LIDAR_SHM` on `chaos_storm` tick 22. Preserving cross-IPC taps across `handle_step()` and fixing `devctl()` return extraction aligned `C11 Wire`, `Raw .kev`, and `Fused` views down to exact `errno` codes (`EPERM=1`, `ESRCH=3`, `EBADF=9`).
2. **Supporting Free QNX Everywhere SDP 8.0 Transparently:** Because commercial `sched_aps` is absent from free QNX Everywhere SDP 8.0, we verified `procnto-smp-instr` capabilities directly in `SPIKE_LOG.md` and enforced genuine `SCHED_SPORADIC` (`10 -> 2`, `8ms / 50ms`) policing on `aegis-infotainment` alongside fixed-priority safety channels (`18 > 17 > 16 > 14`).
3. **Keeping Dual 3D WebGL Smooth Above 470,880 Kernel Events:** Fixed-`24px` virtualized row slicing (`< 100` DOM nodes mounted at once), single-pass filter compilation, and static bundle assets keep every mode responsive offline from `1280×800` up to `1920×1080` with zero external CDN fetches.

---

## Devpost Image & Video Gallery (`1920×1080`)

| File | Description |
| --- | --- |
| [`assets/gallery/01-hero-cockpit.png`](./assets/gallery/01-hero-cockpit.png) | **01 · Docked EV + QNX 8.0 Kernel Trace Cockpit** (`chaos_storm` safe `12.76m` stop vs. Monolithic crash) |
| [`assets/gallery/02-fused-wireshark-dissector.png`](./assets/gallery/02-fused-wireshark-dissector.png) | **02 · Fused Wireshark C11 + `.kev` Packet Dissector** (`EPERM`, `ESRCH`, & C11 hex byte slices) |
| [`assets/gallery/03-chaos-storm-xray-sched.png`](./assets/gallery/03-chaos-storm-xray-sched.png) | **03 · 5-ECU Isolation X-Ray & `SCHED_SPORADIC` (`10 -> 2`) Matrix** |
| [`assets/gallery/04-ai-forensics-copilot.png`](./assets/gallery/04-ai-forensics-copilot.png) | **04 · Deterministic AI Forensics Copilot** (`118,415` `.kev` events, cited causal chain & secpol patches) |
| [`assets/gallery/05-codelab-wireshark-cli.png`](./assets/gallery/05-codelab-wireshark-cli.png) | **05 · Immutable `secpol -Q`, `qconn`, 14 `SHA256SUMS`, `qnxshark` & QNX Codelab** |
| [`assets/aegis-qnx-demo.mp4`](./assets/aegis-qnx-demo.mp4) | **Captioned 1080p@30fps Demo Video (`2:04` / `124.0s`)** + [`aegis-qnx-demo.vtt`](./assets/aegis-qnx-demo.vtt) & [`scripts/mux-voiceover.sh`](./scripts/mux-voiceover.sh) |

---

## QNX Non-Commercial License Section 4.6(i) Compliance, License & AI Disclosure

- **Section 4.6(i) Architectural Boundary:** AegisQNX never compares QNX OS against Linux or any other OS and never publishes raw OS latency, throughput, or performance benchmarks. All comparisons contrast **Monolithic Single-Process (`aegis-mono`)** vs. **QNX 8.0 Microkernel-Isolated (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, `aegis-guardian`)** C11 code executing natively on QNX Neutrino 8.0.0.
- **Open-Source License:** Application code licensed under [MIT License](./LICENSE) (QNX SDP 8.0 components subject to BlackBerry/QNX Non-Commercial License).
- **AI Disclosure:** AI pair-programming assistance helped author tests, frontend dissection views, and documentation; every QNX C11 binary, `.secpol` policy, `.kev` capture, `SHA256SUMS` digest, Wireshark Lua/extcap test, and QNX QEMU codelab step was compiled and verified directly by our local toolchains with zero synthetic telemetry.
