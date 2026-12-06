id: qnx8-aegis-wireshark-ev
title: Building & Debugging a 5-ECU Autonomous EV Pipeline on QNX 8.0 with Wireshark & AegisQNX
summary: Hands-on QNX SDP 8.0 codelab: compile immutable secpol policies, scope zero-copy LiDAR shared memory handles, enforce SCHED_SPORADIC CPU budgets and 35 ms watchdogs, and dissect live .kev microkernel traces with qnxshark and Wireshark.
categories: automotive,developer-tooling
tags: qnx8,secpol,wireshark,ipc,iso26262,autonomous-ev
platforms: Web
published: 2026-12-05
status: published
authors: AegisQNX Authors
feedback link: https://github.com/pauljones0/aegis-qnx/issues

## Overview & ISO 26262 Freedom From Interference Goals
Duration: 03:00

Autonomous vehicle controllers combine safety-critical loops (**LiDAR ingestion**, **Path Planning**, **Electric Traction Inverter / Motor**, and **Brake Actuator**) with untrusted consumer subsystems (**Infotainment / IVI**). Under **ISO 26262 Freedom From Interference (FFI)**, faults must remain strictly bounded across four axes:

1. **Spatial (MMU & Shared Memory):** A crash or illegal pointer dereference in one process must never corrupt or inspect memory owned by safety servers.
2. **Temporal (Scheduling):** CPU bursts in untrusted infotainment workloads must never starve higher-priority braking, motor, LiDAR, or planning loops.
3. **Privilege (Security Policies & Kernel Abilities):** Untrusted UIDs cannot hijack actuator `devctl()` commands, forge `setuid`, or impersonate safety identities.
4. **Fault & Recovery (Watchdogs & Guardian Respawn):** Upstream sensor or planner failures must trigger bounded fail-safe holds while `procmgr` death pulses respawn clean servers.

In this codelab, you build and inspect **AegisQNX**, a C11 QNX 8.0 microkernel ADAS + EV pipeline compared strictly side-by-side against a **Monolithic Single-Process** C11 baseline—both compiled with `qcc` and running natively inside QNX 8.0.0 x86-64 (architectural isolation comparison only; zero cross-OS comparisons or raw OS benchmarks).

Positive
: Everything in this codelab works with free **QNX Everywhere SDP 8.0** (`$HOME/qnx800`). Where optional commercial APS (`sched_aps`) is absent from SDP 8.0, AegisQNX demonstrates native `SCHED_SPORADIC` replenishment policing cleanly supported by `procnto-smp-instr`.

## Environment & Dual-Architecture QNX 8.0 Build
Duration: 04:00

Verify your QNX SDP 8.0 environment and compile all 7 C11 QNX targets (`aegis-guardian`, `aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, and `aegis-mono`) for both **x86_64** (QEMU verification) and **aarch64le** (embedded ARM64 EV compute targets) with `-Wall -Wextra -Werror`.

```bash
source "$HOME/qnx800/qnxsdp-env.sh"
cd aegis-qnx
./scripts/build-qnx.sh --check-aarch64
```

What `build-qnx.sh --check-aarch64` performs:
1. Compiles every binary in `qnx/` using `qcc -Vgcc_ntox86_64` and `qcc -Vgcc_ntoaarch64le`.
2. Compiles `qnx/aegis.secpol` into a binary kernel security policy via `secpolcompile`.
3. Builds an immutable QNX 8.0 QEMU image via `mkqnximage --secpol=secure --policy=qnx/aegis.secpol`.

## Confining 7 ECU Identities with Immutable secpol
Duration: 05:00

Rather than running resource managers under default root types, `qnx/aegis.secpol` defines dedicated least-privilege types (`aegis_guardian_t`, `aegis_brake_t`, `aegis_motor_t`, `aegis_lidar_t`, `aegis_planner_t`, `aegis_ivi_t`, `aegis_mono_t`) plus 6 custom abilities (`aegis/brake_write`, `aegis/motor_write`, `aegis/lidar_write`, `aegis/lidar_read`, `aegis/actuator_status`, `aegis/motor_status`).

Inside `qnx/aegis_guardian.c`, each child process is spawned using `posix_spawnattr_setcred()` and `secpol_posix_spawnattr_settypeid()` rather than post-fork `setuid()`, preserving strict parent/child type isolation without granting `nonroot` self-promotion.

Inside a live QEMU guest or verification log, verify the active immutable security policy and process types:

```text
secpol -Q
# Expected: policy id:e98c034c (immutable)

pidin -f antw_ | grep aegis
# Shows distinct confined types: aegis_brake_t .. aegis_ivi_t

pidin abilities
# Confirms UID-200 infotainment lacks aegis/brake_write & aegis/motor_write
```

Inside `qnx/aegis_brake.c` and `qnx/aegis_motor.c`, every `DCMD_AEGIS_SET_CMD` / `DCMD_AEGIS_SET_TORQUE` call runs `iofunc_client_info_able()`. When compromised UID-200 infotainment sends a spoofed `+350 N*m` acceleration command or `0%` brake release, the QNX kernel rejects the request with `EPERM`, logs it to `slog2f`, and increments `rogue_blocks`.

## Zero-Copy 180-Ray SHM LiDAR & SCHED_SPORADIC Containment
Duration: 05:00

Instead of copying full point clouds over small `devctl()` structs, `qnx/aegis_lidar.c` allocates an anonymous `SHM_ANON` object holding **180 LiDAR rays (`1,480 B`)** and mints a handle scoped **exclusively** to `aegis-planner`'s PID:

```c
/* qnx/aegis_lidar.c */
shm_handle_t handle = 0;
if (shm_create_handle(g_shm_fd, scope_pid, O_RDONLY, &handle, 0) != 0) {
  return errno ? errno : EACCES;
}
```

When `aegis-infotainment` (`uid=200`) calls `shm_open_handle(stolen_handle)` during a Chaos Storm, QNX rejects the handle open with **`ESRCH` (`errno=3`)** and records `AEGIS_SHM_HIJACK_DENIED` into `tracelogger`.

Meanwhile, `qnx/aegis_infotainment.c` configures `SCHED_SPORADIC` (`hi=10 -> lo=2`, `8 ms / 50 ms` replenishment budget). When `cpu_flood` runs at full CPU load, the QNX Neutrino kernel demotes infotainment to priority **2 (`2s`)** while safety servers remain pinned on `_NTO_CHF_FIXED_PRIORITY` channels (`18f > 17f > 16f > 14f`).

Both **Brake (`aegis-brake`)** and **Motor (`aegis-motor`)** also attach 35 ms `CLOCK_MONOTONIC` kernel pulse timers (`SIGEV_PULSE_INIT`). Any upstream `SIGKILL` (LiDAR) or `SIGSEGV` (Planner) trips hardware-like AEB clamping (`100%` brake, `0.0 N*m` motor torque cut) while `aegis-guardian` handles `PROCMGR_EVENT_PROCESS_DEATH` pulses and respawns clean servers.

## Dissecting .kev Traces with qnxshark CLI & Wireshark Extcap
Duration: 06:00

Generate all 7 SHA-256-verified `.jsonl` + native `.kev` traces directly inside QNX 8.0 QEMU, then inspect and convert them on your workstation:

```bash
# 1. Run end-to-end QEMU kernel verification (generates captures/*.kev + SHA256SUMS)
/usr/bin/python3 scripts/spike-verify.py

# 2. Verify SHA-256 provenance digests
(cd captures && sha256sum -c SHA256SUMS)

# 3. Query kernel security denials & signals from the CLI
node bin/qnxshark.mjs inspect captures/chaos_storm.kev \
  --filter "err == EPERM || err == ESRCH || proto == SIGNAL"

# 4. Run deterministic root-cause AI forensics diagnosis
node bin/qnxshark.mjs diagnose captures/chaos_storm.kev

# 5. Export RFC PCAPNG (LINKTYPE_USER0 = 147) for desktop Wireshark + qnx_ipc.lua
node bin/qnxshark.mjs convert captures/chaos_storm.kev /tmp/aegis-chaos.pcapng
```

To stream directly into desktop Wireshark:
1. Symlink `tools/wireshark/qnxshark_extcap.py` into `~/.config/wireshark/extcap/` (or copy with `AEGIS_QNX_ROOT` set to your repo path):
   ```bash
   mkdir -p ~/.config/wireshark/extcap ~/.config/wireshark/plugins
   ln -sf "$(pwd)/tools/wireshark/qnxshark_extcap.py" ~/.config/wireshark/extcap/qnxshark_extcap.py
   cp tools/wireshark/qnx_ipc.lua ~/.config/wireshark/plugins/qnx_ipc.lua
   ```
2. Launch Wireshark and select the **QNX 8.0 Kernel & IPC Trace (AegisQNX)** capture interface.

## Launch the 3D Autonomous EV & Wireshark Cockpit
Duration: 04:00

Start the interactive Node/WebSocket bridge + React 19 + Three.js cockpit (or attach to live QEMU):

```bash
npm install
npm run build
npm run live   # Boots disposable QNX 8.0 QEMU + attaches Cockpit at http://127.0.0.1:4173
```

Inside the browser workbench:
- **Drive & Drop Hazards:** Toggle **WASD** to steer across 3 highway lanes (the QNX AEB envelope protects against impacts), toggle **Swerve** for autonomous lane changes, or click highway asphalt to place cones while viewing the live **540-point 3D LiDAR point cloud**.
- **Fuse Kernel + Wire Taps:** Click **Fused** in the debugger bar to interleave real C11 `wire_taps` with correlated `.kev` kernel records, drag across the **Scheduler & EV Curves** matrix to brush ticks, right-click any row for **Packet Diff** or **Follow IPC Stream**, or edit 40B structs live in **Packet Crafter**.
- **AI Kernel Forensics:** Open the **AI Forensics** tab to translate natural-language queries into validated Wireshark filters, inspect cited `#packet` causal chains, and copy `.secpol` / C11 remediation patches.

[Open Live AegisQNX Static Web App](../index.html) (when viewing source on GitHub rather than `docs/codelab/`, run `npm run build:pages && npx serve docs` locally).
