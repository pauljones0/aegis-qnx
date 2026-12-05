# AegisQNX — Demo Video & Live Judge Pitch Script (`< 2:45`)

**Target Runtime:** `2:30` (max hard cap `2:45`)  
**Narrative Spine (Andy Raskin 5-Part Shift):**  
1. Name the big shift (consolidated ADAS + infotainment ECUs demand provable **ISO 26262 Freedom From Interference**).  
2. Show the fatal flaw in monolithic pipelines (identical C11 control math still kills emergency braking when one thread starves a mutex, corrupts shared state, or crashes).  
3. Reveal the QNX 8.0 microkernel-isolated alternative as a live, interactive chaos harness — **zero OS comparisons, zero raw benchmarks, pure architectural proof running on QNX 8.0.0**.  
4. Deliver dramatic live visual proof (`Chaos Storm` + `Rogue Brake` `EPERM` + cryptographic Evidence Drawer).

---

## Timed Shot-by-Shot Script & Exact Click Path

| Time | Beat | Screen / Click Path | Spoken Script (Word-for-Word Guide) |
| --- | --- | --- | --- |
| **0:00 – 0:18** | **1. Stakes & Architectural Shift** | Start at `http://127.0.0.1:4173` on **Chaos Storm**, paused at `T1`, pointing cursor across the left/right viewport headers (`MONOLITHIC SINGLE-PROCESS` vs `QNX 8.0 MICROKERNEL`). | *"Modern software-defined vehicles run emergency braking and cockpit infotainment on shared ECUs. Under ISO 26262, you have to prove Freedom From Interference across crashes, CPU floods, and rogue writes. Here are two identical C11 ADAS stacks both running right now on real QNX 8.0 in QEMU: monolithic single-process on the left, least-privilege microkernel pipeline on the right."* |
| **0:18 – 0:58** | **2. Dramatic Live Proof (`Chaos Storm`)** | Click **Play** (or **Live QNX QEMU** -> **Chaos Storm** if live QEMU is warm). Pause briefly or hover at **`T22–T26`** as `Watchdog AEB Hold` flashes amber, then play through **`T75`**. | *"Both cars cruise at 58 miles per hour when a vehicle cuts in 38 meters ahead at tick 18. Four ticks later, we inject a simultaneous Chaos Storm: CPU saturation on infotainment, a spoofed brake-release command from UID 200, a `SIGKILL` hitting the LiDAR server, and a `SIGSEGV` into the planner. Look left: the monolithic process dies on signal 9 and collides at zero meters. Look right: `aegis-brake`'s 35-millisecond kernel timer watchdog holds 100% emergency braking, `aegis-guardian` respawns both failed servers under new PIDs via `PROCMGR_EVENT_PROCESS_DEATH`, and the QNX car stops cleanly with **12.23 meters** of clearance."* |
| **0:58 – 1:35** | **3. Kernel Privilege Deep Dive (`Rogue Brake`)** | Click **Rogue Brake** pill -> let run to `T75`. Point cursor to the top-right **IPC Strip** (`PLANNER u102 ✓ -> BRAKE u103 p14 \| INFO u200 EPERM!`) and the bottom-left **QNX Process Matrix**. | *"Even without a crash, compromised infotainment shouldn't touch the brakes. When UID 200 sends the exact same `DCMD_AEGIS_SET_CMD` devctl with zero brake pressure, `aegis-brake` calls `iofunc_client_info_able` against our custom kernel ability `aegis/brake_write`. Because only `aegis-planner` at UID 102 holds that locked ability, the kernel rejects UID 200 with `EPERM`, holds AEB, and stops with **12.04 meters** clearance — while the monolithic shared-state thread overwrites braking and crashes."* |
| **1:35 – 2:08** | **4. Cryptographic Evidence & QNX APIs** | Click **Evidence** button (top-right). Show **Kernel Proof & Digests** tab (`SHA-256 VERIFIED` traces, `pidin -f anWp`, `pidin abilities` `RNLI` vs `R-LI`, `slog2info`), click **QNX 8.0 API Code Map**, and hover **Export Audit (.json)**. | *"Zero mocked telemetry: open the Evidence Drawer and every replay trace is verified by `SHA256SUMS` from real QNX 8.0 QEMU execution. Right here in `pidin abilities`, you see `aegis-planner` locked with `RNLI` while `aegis-infotainment` carries `R-LI` — non-root write denied. Judges or safety auditors can inspect all 8 QNX 8.0 APIs and export a structured ISO 26262 JSON audit bundle in one click."* |
| **2:08 – 2:30** | **5. Close & Reproducibility** | Close drawer (`× Close`) back to split view showing `SAFE STOP · 12.23m` vs `COLLISION 0.0m`. | *"One repo, zero hardware spend, verified end-to-end on real QNX SDP 8.0 with `qcc -Werror`, headless Chromium WebGL, and one-command verified replay for judges. AegisQNX turns QNX microkernel isolation into visible, auditable ISO 26262 evidence."* |

---

## Tough QNX Judge Q&A (Pre-Verified Answers)

1. **Q: Isn't `euid == 0` checks or fake hardcoded PIDs what most hackathons actually do under the hood?**  
   **A:** No — check `qnx/aegis_guardian.c` and `qnx/aegis_brake.c`. All data-plane servers run under distinct non-root UIDs (`101` lidar, `102` planner, `103` brake, `104` mono, `200` infotainment). `aegis-guardian` registers `"aegis/brake_write"` via `procmgr_ability_create(..., PROCMGR_ADN_ROOT)` and applies locked non-root allow/deny rules (`procmgr_ability`). `aegis-brake` inspects the caller via `iofunc_client_info_able()` on every `DCMD_AEGIS_SET_CMD`, rejecting UID `200` with `EPERM`. `SPIKE_LOG.md` captures verbatim `pidin -p <pid> abilities` showing `RNLI` on planner vs `R-LI` on infotainment.

2. **Q: How does IPC work without tight polling loops burning QEMU CPU?**  
   **A:** `aegis-lidar` implements blocking `DCMD_AEGIS_WAIT_SCAN` using `_RESMGR_NOREPLY` and `MsgReply()` (with cleanup in `io_unblock` and `io_close_ocb`), and `aegis-brake` implements blocking `DCMD_AEGIS_WAIT_STATUS` the same way. `aegis-planner` blocks on the devctl and wakes strictly when fresh scans arrive.

3. **Q: Why does QNX hold braking during the `~50ms–100ms` gap while Guardian respawns a crashed server?**  
   **A:** Inside `aegis-brake`, every valid planner command resets a `35ms` `CLOCK_MONOTONIC` kernel timer (`timer_create`) routed to an internal `pulse_attach` / `message_connect` handler. If the upstream pipeline misses a deadline during a hazard, the kernel timer pulse trips `g_watchdog_tripped` directly inside `aegis-brake`, locking 100% emergency brake output until `aegis-guardian` respawns the crashed server (`MsgRegisterEvent` + `PROCMGR_EVENT_PROCESS_DEATH`) and IPC resumes.

4. **Q: Why compare two C11 architectures on QNX 8.0 instead of comparing QNX against Linux?**  
   **A:** Two reasons: (1) Strict compliance with QNX Non-Commercial License Section 4.6(i), which prohibits cross-OS comparisons and OS benchmarks; and (2) Scientific control — running identical `aegis_compute_control()` C11 logic on the same QNX 8.0 kernel isolates *software architecture* (shared-memory monolith vs. capability-isolated microkernel processes) as the sole variable.

5. **Q: Notice `msg prio` on `aegis-brake` shows `14 PI` while base is `18`. Why?**  
   **A:** Real QNX Neutrino `MsgSend` priority inheritance! Single-threaded resource manager `aegis-brake` (base `18`) serves `aegis-planner` (priority `14`), and `DCMD_PROC_TIDSTATUS` honestly reports the live inherited thread priority (`14`) alongside `aegis-lidar` inheriting `20` from `aegis-guardian` — both strictly above `aegis-infotainment`'s priority `10`.

---

## Live Demo Backup Plan (Zero-Latency Failover)

- **Primary Live Path:** Start `npm run live` 60 seconds before judging (`QEMU` already booted cleanly on serial port `9101` before screen-share starts; click **Live QNX QEMU** -> **Chaos Storm** + manual **Live Fault Stack** buttons).
- **Zero-Latency Instant Fallback:** If host QEMU lags or drops during screen sharing, toggle immediately to **Verified Replay** (`npm start`, zero QEMU dependency). Both `Live QNX QEMU` and `Verified Replay` stream identical telemetry schemas captured from verified QNX 8.0.0 runs (`captures/*.jsonl` + `captures/SHA256SUMS`), keeping every 3D scene, IPC bead, `pidin` metric, and Evidence Drawer workflow 100% intact.
