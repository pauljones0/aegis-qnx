# AegisQNX — Demo Video & Live Judge Pitch Script (`< 2:45`)

**Target Runtime:** `2:30` (max hard cap `2:45`)  
**Narrative Spine:**  
1. Frame the safety challenge: consolidated EV perception, motor torque control, AEB braking, and infotainment require provable **ISO 26262 Freedom From Interference (FFI)**.  
2. Launch straight into live dual-car highway cruising — Monolithic Single-Process (`aegis-mono`) vs. 5-ECU QNX 8.0 Microkernel (`brake`, `motor`, `lidar`, `planner`, `infotainment`).  
3. Attack the stack interactively right inside the docked **QNX 8.0 Kernel Trace Debugger** (click, drag-and-drop, `qnx>` CLI, or Packet Crafter hex edit).  
4. Show real QNX 8.0 `.kev` traces (`50k+` virtualized packets), **7-lane IPC Flow Graph**, **EV Torque Curves**, and **Target & Proof** (`.pcapng` + `qnx_ipc.lua` + `14` `SHA256SUMS`).

---

## Timed Shot-by-Shot Choreography & Exact UI Click Path

| Time | Beat | Screen / Click Path | Spoken Script (Word-for-Word Guide) |
| --- | --- | --- | --- |
| **0:00 – 0:20** | **1. Continuous EV Highway & Docked Cockpit** | Start at `http://127.0.0.1:4173/`. Point to both cars cruising smoothly through traffic at `57 mph` above the flush 34px telemetry rails and docked debugger. | *"Both EVs are cruising right now at 57 mph under identical C11 control math on QNX 8.0. Left is a monolithic single-process binary sharing one heap and mutex; right is a least-privilege QNX 8.0 microkernel stack across five separate ECUs — LiDAR, Planner, Electric Motor, Brake, and Infotainment — with our live kernel debugger docked directly underneath."* |
| **0:20 – 0:55** | **2. Unintended EV Acceleration (`Motor +350Nm`)** | Click **`Motor +350Nm`** in the Fault Palette (or drag onto the QNX `Motor` rail pill). Watch the Monolithic car glow crimson at `+350 N·m` and slam into traffic while QNX stops cleanly. | *"Suppose compromised infotainment at UID 200 fires a rogue `DCMD_AEGIS_SET_TORQUE` command asking for +350 Newton-meters during a highway cut-in. On the left, monolithic shared memory obeys the rogue torque and surges to 30.5 m/s into a collision. On the right, `aegis-motor` calls `iofunc_client_info_able` against our custom ability `aegis/motor_write`, returns `EPERM`, cuts traction torque to 0 N·m, and halts cleanly at 12.65 meters — look at row 96 highlighted red right in the C11 hex dissector."* |
| **0:55 – 1:35** | **3. Interactive Storm, `qnx>` CLI & X-Ray Proof** | Drag **`SIGKILL LiDAR`** + **`SIGSEGV Plan`** into the **Stage Storm** tray -> click **`Ignite (2)`**, OR click **`Storm`**. Toggle **`X-Ray`** (top-right) mid-recovery (`T26`), then switch to **`IPC Flow Graph`** and **`Scheduler & EV Curves`**. | *"Instead of a fixed replay, we can compose compound failures via drag-and-drop, `qnx>` CLI commands like `kill -9 lidar`, or live hex mutations in the Packet Crafter. In full Chaos Storm — simultaneous `SIGKILL`, `SIGSEGV`, CPU flood, and brake + motor spoofs — `35ms` `CLOCK_MONOTONIC` watchdogs hold 100% AEB and zero motor torque while `aegis-guardian` respawns crashed servers via `PROCMGR_EVENT_PROCESS_DEATH`, stopping at 12.76 meters."* |
| **1:35 – 2:10** | **4. Real 50k `.kev` Traces, `.pcapng` & Target Attach** | Click **`Raw .kev`** (shows `50,000+` real QNX `tracelogger` kernel events filtered in milliseconds), then click **`Target & Proof`** -> hover **`.pcapng`**, **`qnx_ipc.lua`**, **`pidin abilities`** (`RNLI` vs `R-LI`), and **`SHA256SUMS`**. | *"Switching to `Raw .kev` decodes over fifty thousand genuine `tracelogger` kernel events right in the browser with sub-30ms filtering. And under Target & Proof, QNX engineers can attach live to QEMU, TCP Guardian, `qconn`, or SSH `tracelogger`, drop their own `.kev` traces, or export binary `.pcapng` captures with our Wireshark `qnx_ipc.lua` dissector — backed by 14 SHA-256 verified QEMU artifacts."* |
| **2:10 – 2:30** | **5. Close (`Reset` + Light Studio)** | Click **`Reset`** in the injector bar to return to clean multi-lane EV cruising, optionally toggle Light Studio (`Theme` icon). | *"Zero hardware spend, full `qcc -Werror` C11 execution on QNX 8.0.0, and an interactive Wireshark-grade debugger tied directly to EV safety physics. That is AegisQNX."* |

---

## Tough QNX Judge Q&A (Verified Facts)

1. **Q: Are UIDs, abilities, and `.kev` traces authentic QNX 8.0 execution?**  
   **A:** Yes — check `qnx/aegis_guardian.c`, `qnx/aegis_motor.c`, `qnx/aegis_brake.c`, and `SPIKE_LOG.md`. Data-plane servers run under distinct non-root UIDs (`101` lidar, `102` planner, `103` brake, `105` motor, `200` infotainment, `104` mono) with 6 custom abilities verified by `pidin abilities` and `traceprinter`-validated `.kev` files in `captures/`.
2. **Q: How are both `aegis-brake` and `aegis-motor` synchronized during a fault?**  
   **A:** Both resource managers register fixed-priority channels (`18` and `17`) and `35ms` `CLOCK_MONOTONIC` pulse watchdogs, and `aegis-brake` interlocks with `/dev/aegis/motor` via `DCMD_AEGIS_TORQUE_CUT` whenever AEB engages.
3. **Q: Why contrast Monolithic vs. Microkernel within QNX 8.0 instead of cross-OS benchmarks?**  
   **A:** Strict QNX Non-Commercial License Section 4.6(i) compliance plus clean experimental isolation: both C11 architectures share identical `aegis_compute_control()` kinematics on QNX 8.0.0, isolating process/capability boundaries as the sole variable.
