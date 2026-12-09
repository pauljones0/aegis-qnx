id: qnx8-aegis-ev-fault-isolation
title: Building & Debugging a 5-ECU Autonomous EV Pipeline on QNX 8.0 with AegisQNX
summary: Hands-on QNX SDP 8.0 codelab: compile immutable secpol policies, scope zero-copy LiDAR shared memory handles, enforce SCHED_SPORADIC CPU budgets and 35 ms watchdogs, and dissect live .kev microkernel traces with qnxshark and the AegisQNX Kernel & IPC Packet Inspector.
categories: automotive,developer-tooling
tags: qnx8,secpol,kernel-trace,ipc,iso26262,autonomous-ev
platforms: Web
published: 2026-12-07
status: published
authors: Paul Jones
feedback link: https://github.com/pauljones0/aegis-qnx/issues

## Overview & ISO 26262 Freedom From Interference Goals
Duration: 03:00

Autonomous vehicle controllers combine safety-critical loops (**LiDAR ingestion**, **Path Planning**, **Electric Traction Inverter / Motor**, and **Brake Actuator**) with untrusted consumer subsystems (**Infotainment / IVI**). Under **ISO 26262 Freedom From Interference (FFI)**, faults must remain strictly bounded across four axes:

1. **Spatial (MMU & Shared Memory):** A crash or illegal pointer dereference in one process must never corrupt or inspect memory owned by safety servers.
2. **Temporal (Scheduling):** CPU bursts in untrusted infotainment workloads must never starve higher-priority braking, motor, LiDAR, or planning loops.
3. **Privilege (Security Policies & Kernel Abilities):** Untrusted UIDs cannot hijack actuator `devctl()` commands, forge `setuid`, or impersonate safety identities.
4. **Fault & Recovery (Watchdogs & Guardian Respawn):** Upstream sensor or planner failures must trigger bounded fail-safe holds while `procmgr` death pulses respawn clean servers.

In this codelab, you build and inspect **AegisQNX**, a C11 QNX 8.0 microkernel ADAS + EV pipeline compared strictly side-by-side against a **Monolithic Single-Process** C11 baseline. Both compile with `qcc` and run natively inside the same QNX 8.0.0 x86-64 guest. This exercise examines four FFI axes in the recorded scenarios.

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

## Confining 7 Process Identities with Immutable secpol
Duration: 05:00

Rather than running resource managers under default root types, `qnx/aegis.secpol` defines dedicated least-privilege types (`aegis_guardian_t`, `aegis_brake_t`, `aegis_motor_t`, `aegis_lidar_t`, `aegis_planner_t`, `aegis_ivi_t`, `aegis_mono_t`) plus 6 custom abilities (`aegis/brake_write`, `aegis/motor_write`, `aegis/lidar_write`, `aegis/lidar_read`, `aegis/actuator_status`, `aegis/motor_status`).

Inside `qnx/aegis_guardian.c`, each child process is spawned using `posix_spawnattr_setcred()` and `secpol_posix_spawnattr_settypeid()` rather than post-fork `setuid()`, preserving strict parent/child type isolation without granting `nonroot` self-promotion.

Inside a live QEMU guest or verification log, verify the active immutable security policy and process types:

```text
secpol -Q
# Expected: policy id:<hex> (immutable), e.g. e98c034c in checked-in captures

pidin -f antw_ | grep aegis
# Shows distinct confined types: aegis_brake_t .. aegis_ivi_t

pidin abilities
# Confirms UID-200 infotainment lacks aegis/brake_write & aegis/motor_write
```

Inside `qnx/aegis_brake.c` and `qnx/aegis_motor.c`, every `DCMD_AEGIS_SET_CMD` / `DCMD_AEGIS_SET_TORQUE` call runs `iofunc_client_info_able()`. When compromised UID-200 infotainment sends a spoofed `+350 N*m` acceleration command or `0%` brake release, the QNX kernel rejects the request with `EPERM`, logs it to `slog2f`, and increments `rogue_blocks`.

## Zero-Copy 180-Ray SHM LiDAR & SCHED_SPORADIC Containment
Duration: 05:00

Instead of copying full point clouds over small `devctl()` structs, `qnx/aegis_lidar.c` allocates an anonymous `SHM_ANON` object holding **180 LiDAR rays (`1,480 B`, rendered as 900 vertices across five rings)** and mints a handle scoped **exclusively** to `aegis-planner`'s PID:

```c
/* qnx/aegis_lidar.c */
shm_handle_t handle = 0;
if (shm_create_handle(g_shm_fd, scope_pid, O_RDONLY, &handle, 0) != 0) {
  return errno ? errno : EACCES;
}
```

In the Chaos Storm fixture at T22, find `DCMD_AEGIS_GET_LIDAR_SHM` with `err=0` and `SHM_OPEN_HANDLE_DENY` with `err=3 (ESRCH)`. The first is a successful handle lookup. The second is the kernel rejecting a handle open by the unrelated UID-200 process.

Meanwhile, `qnx/aegis_infotainment.c` configures `SCHED_SPORADIC` (`hi=10 -> lo=2`, `8 ms / 50 ms` replenishment budget). When `cpu_flood` runs at full CPU load, the QNX Neutrino kernel demotes infotainment to priority **2 (`2s`)** while safety servers remain pinned on `_NTO_CHF_FIXED_PRIORITY` channels (`18f > 17f > 16f > 14f`).

In the **Chaos Storm → Fused** capture, confirm seven `10 → 2` budget-exhaustion demotions (first **#2385 · T7**) and seven `2 → 10` replenishments (first **#470 · T5**) in AI Forensics. Compare their direction before attributing a priority change to the CPU flood.

Both **Brake (`aegis-brake`)** and **Motor (`aegis-motor`)** also attach 35 ms `CLOCK_MONOTONIC` kernel pulse timers (`SIGEV_PULSE_INIT`). Any upstream `SIGKILL` (LiDAR) or `SIGSEGV` (Planner) trips hardware-like AEB clamping (`100%` brake, `0.0 N*m` motor torque cut) while `aegis-guardian` handles `PROCMGR_EVENT_PROCESS_DEATH` pulses and respawns clean servers.

## Dissecting .kev Traces with the qnxshark CLI & PCAPNG Export
Duration: 06:00

Verify the 14 checked-in artifacts (seven scenario pairs of `.jsonl` wire taps and native `.kev` traces). Then inspect or convert the Chaos Storm trace on your workstation:

```bash
# 1. Verify the checked-in SHA-256 digests
(cd captures && sha256sum -c SHA256SUMS)

# 2. Query kernel security denials & signals from the CLI
node bin/qnxshark.mjs inspect captures/chaos_storm.kev \
  --filter "err == EPERM || err == ESRCH || proto == SIGNAL"

# 3. Run deterministic root-cause AI forensics diagnosis
node bin/qnxshark.mjs diagnose captures/chaos_storm.kev

# 4. Export RFC PCAPNG (LINKTYPE_USER0 = 147) for desktop analysis with qnx_ipc.lua
node bin/qnxshark.mjs convert captures/chaos_storm.kev --out /tmp/aegis-chaos.pcapng
```

To regenerate the captures, run `/usr/bin/python3 scripts/spike-verify.py` after Step 2. Regeneration replaces the scenario files and their digests.

Optional interoperability: if your team already uses Wireshark®, the bundled extcap plugin streams the same trace into it:
1. Symlink `tools/wireshark/qnxshark_extcap.py` into `~/.config/wireshark/extcap/` (or copy with `AEGIS_QNX_ROOT` set to your repo path):
   ```bash
   mkdir -p ~/.config/wireshark/extcap ~/.config/wireshark/plugins
   ln -sf "$(pwd)/tools/wireshark/qnxshark_extcap.py" ~/.config/wireshark/extcap/qnxshark_extcap.py
   cp tools/wireshark/qnx_ipc.lua ~/.config/wireshark/plugins/qnx_ipc.lua
   ```
2. Launch Wireshark® and select the **QNX 8.0 Kernel & IPC Trace (AegisQNX)** capture interface.

## Launch the 3D Autonomous EV Cockpit & Packet Inspector
Duration: 04:00

Start the interactive Node/WebSocket bridge + React 19 + Three.js cockpit (or attach to live QEMU):

```bash
npm install
npm run build
npm run live   # Boots disposable QNX 8.0 QEMU + attaches Cockpit at http://127.0.0.1:4173
```

For the recorded evidence, open the [hosted cockpit](https://pauljones0.github.io/aegis-qnx/). It replays the guest captures and runs the calibrated browser sandbox. Use the local bridge above to attach to a live QNX guest.

1. **Orient with Judge Tour.** Open **Judge Tour** and advance through five stops. Open **X-Ray** for the sky-docked ECU cards. Choose **Wheel & Brake Detail** for a close-up. The 3D LiDAR displays **180 rays (900 vertices)**.
2. **Change one permission.** Select **Policy Sandbox**, use **Split** layout, then turn off **Omit aegis/motor_write from aegis_ivi_t**. Check the allow-list addition, the privilege axis, and the simulated impact speeds of 35 mph in the weakened isolated lane and 73 mph in the monolithic reference. Use **Test Policy in Live Sandbox** to play the counterfactual and **Restore Secure** to restore the defaults. The immutable guest image retains its compiled policy.
3. **Trace the stopped vehicle.** Select the verified **Chaos Storm** capture, **Fused**, then **Scheduler & EV Curves**. Brush T1 to T75 and compare velocity, braking, and torque. Switch to the **Packet Dissector** at T22 and apply `err == EPERM || err == ESRCH || op contains SHM_OPEN`. Select a row and a decoded field to find the corresponding hex bytes.
4. **Check the diagnoses.** Open **AI Forensics** and find **#2385 · T7** and **#470 · T5** in the scheduling explanation. Select a citation to return to its packet. Then select **Try generic .kev**. In the synthetic fixture, find `sensor_hub` → `nav_daemon`, `nav_daemon` → `log_sink`, and `watchdogd` → `rogue_app`. Check the five trace-derived prompts, then return to **Chaos Storm** for the verified guest capture.

Positive
: You can now compile the image, verify its policy, reproduce the architecture comparison, and trace a vehicle outcome to an individual QNX packet. The two-minute [AegisQNX launch film](https://github.com/pauljones0/aegis-qnx/blob/main/assets/aegis-qnx-demo.mp4) walks the same path from the crash to the packet.

Wireshark® is a registered trademark of the Wireshark Foundation. AegisQNX is an independent project and is not affiliated with or endorsed by the Wireshark Foundation.
