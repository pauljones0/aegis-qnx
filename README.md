<div align="center">

# AegisQNX

### Attachable "Wireshark for QNX 8.0" Microkernel IPC & Kernel-Trace Debugger Paired with a Live 5-ECU Autonomous EV Platform

`QNX SDP 8.0.0 x86-64 + aarch64le` · `C11 (qcc -Werror)` · `Immutable secpol (id:e98c034c)` · `Native .kev & .pcapng` · `Wireshark extcap + qnx_ipc.lua` · `qnxshark CLI` · `AI Kernel Forensics` · `MIT License`

**[Launch Live Web Cockpit (GitHub Pages)](https://pauljones0.github.io/aegis-qnx/)** · **[Interactive QNX 8.0 Codelab](https://pauljones0.github.io/aegis-qnx/codelab/)** · **[Devpost Architecture & Evidence](./DEVPOST_SUBMISSION.md)**

<br /><br />

<img src="./assets/hero-chaos-storm.png" width="100%" alt="AegisQNX docked QNX 8.0 Kernel Trace Debugger and split 3D autonomous EV vector cockpit contrasting Monolithic collision vs QNX Microkernel safe stop" />

</div>

---

Consolidated automotive compute platforms run safety-critical perception, path planning, EV traction inverter torque control, and emergency braking alongside untrusted infotainment workloads. Under **ISO 26262 Part 6 (Freedom From Interference — FFI)**, safety engineers must prove that no invalid pointer fault, CPU burst, shared-memory probe, or spoofed infotainment `devctl()` can compromise braking or command unintended EV acceleration.

**AegisQNX** pairs two C11 architectures running natively on **QNX Neutrino 8.0.0** directly with an open-source **"Wireshark for QNX 8.0"** debugging ecosystem:

- **Monolithic Single-Process Baseline (`aegis-mono`, `UID 104`, Prio `10`, `aegis_mono_t`):** Runs perception, planning, EV traction torque, braking, and infotainment in one shared address space & mutex.
- **Least-Privilege QNX 8.0 Microkernel 5-ECU Pipeline:** Runs five confined C11 resource managers (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`) supervised by `aegis-guardian` (`UID 0`) under an **immutable QNX security policy (`policy id:e98c034c`)**, **6 custom kernel abilities**, **`SCHED_SPORADIC` CPU policing (`10 -> 2`, `8ms / 50ms`)**, **180-ray zero-copy handle-scoped `SHM_ANON` LiDAR**, **`35ms` `CLOCK_MONOTONIC` pulse watchdogs**, and instrumented **`tracelogger` `.kev` kernel capture**.

Both vehicles cruise continuously across multi-lane EV highway traffic with autonomous swerve evasion, `WASD`/Arrow drive override, clickable road hazards, drag-and-drop fault staging, live `qnx>` debugger CLI, inline C11 struct hex mutation (**Packet Crafter**), standalone **`qnxshark` CLI**, desktop **Wireshark `extcap` + `qnx_ipc.lua`**, **AI Kernel Forensics Copilot**, and a static **QNX 8.0 Codelab** (`docs/codelab/`).

<div align="center">

<img src="./assets/aegis-qnx-demo.gif" width="96%" alt="Animated QNX 8.0 Chaos Storm replay showing live dual 3D EV lanes synchronized with the docked QNX Kernel Trace Dissector" />

<sub>Captioned 1920x1080@30fps walkthrough (<a href="./assets/aegis-qnx-demo.mp4">aegis-qnx-demo.mp4</a> · <a href="./assets/aegis-qnx-demo.vtt">WebVTT script</a> · <a href="./assets/teleprompter.html">teleprompter</a> · <a href="./scripts/mux-voiceover.sh">voiceover muxer</a>). Zero synthetic QNX claims.</sub>

</div>

---

## Live 5-ECU Architecture (All C11 Executing on QNX 8.0.0)

```mermaid
flowchart LR
  UI["Docked 2D EV + QNX Kernel Trace Cockpit (React 19 + Three.js)"] <-->|"WebSocket /ws & REST /api/*"| BR["Host Bridge & QnxTargetConnector (server/)"]
  WS["Desktop Wireshark extcap + qnx_ipc.lua / qnxshark CLI"] <-->|"PCAPNG LINKTYPE_USER0 & .kev"| BR
  BR <-->|"/dev/ser2 · TCP · qconn (:8000) · ssh tracelogger"| G["aegis-guardian (UID 0 · Prio 20 · aegis_guardian_t)"]

  G -->|"Immutable secpol id:e98c034c + PROCMGR_EVENT_PROCESS_DEATH"| L["/dev/aegis/lidar (UID 101 · Prio 16 · aegis_lidar_t · 180-Ray SHM_ANON)"]
  L -->|"shm_create_handle(O_RDONLY) + Blocking WAIT_SCAN"| P["aegis-planner (UID 102 · Prio 14 · aegis_planner_t · RNLI)"]
  P -->|"Verified DCMD_AEGIS_SET_CMD"| B["/dev/aegis/actuator (UID 103 · Prio 18 · aegis_brake_t · 35ms Watchdog)"]
  P -->|"Verified SET_TORQUE / TORQUE_CUT"| MDRV["/dev/aegis/motor (UID 105 · Prio 17 · aegis_motor_t · 35ms Watchdog)"]
  B <-->|"Interlock TORQUE_CUT"| MDRV
  I["aegis-infotainment (UID 200 · SCHED_SPORADIC 10->2 · aegis_ivi_t)"] -.->|"Spoof -> EPERM · Stolen SHM -> ESRCH"| B
  I -.->|"Spoof -> EPERM"| MDRV

  G <-->|"Identical kinematics + fault trigger"| MONO["aegis-mono Baseline (UID 104 · Prio 10 · aegis_mono_t)"]
```

---

## Five-Pillar Developer & EV Ecosystem

1. **Fused `.kev` + C11 Wire-Tap Wireshark Workbench (`shared/kevParser.mjs`, `client/src/components/trace/`):**
   - Decodes genuine instrumented `procnto-smp-instr` / `tracelogger` `.kev` binaries (`103,419–470,880` kernel events per capture, `maxEvents: 500,000`) and correlates them via `TraceEvent` (`_NTO_TRACE_INSERTCUSEREVENT`) IDs against raw `MAX_WIRE_TAPS 24` C11 wire taps (`3–5` taps/tick in QEMU JSONL) in one unified **Fused** timeline (switchable across `Fused`, `C11 Wire`, and `Raw .kev`).
   - Virtualized fixed-`24px` table rendering keeps fewer than `100` DOM rows mounted at all times alongside full **Display Filter Autocomplete**, **Packet Diff** modal, **Follow IPC Stream** modal, interactive **Scheduler Tick Brush**, clickable C11 hex byte slices, and live **Packet Crafter** injection.
2. **Standalone `qnxshark` CLI & Desktop Wireshark `extcap` (`bin/qnxshark.mjs`, `tools/wireshark/`):**
   - Run `inspect` (with `--filter`), `diagnose`, `convert`, or `attach` live QEMU/qconn/SSH targets from the terminal (`node bin/qnxshark.mjs inspect captures/chaos_storm.kev`).
   - Stream live or replay captures straight into **Wireshark** via `tools/wireshark/qnxshark_extcap.py` and `tools/wireshark/qnx_ipc.lua` (`LINKTYPE_USER0` / `DLT 147` `AQNX` encapsulation decoding C11 structs including **struct ID `8`**, 5-field `aegis_lidar_shm_t` `24 B`).
3. **100% Offline Deterministic + BYOK AI Kernel Forensics Copilot (`shared/aiForensics.mjs`, `AiForensicsView.tsx`):**
   - Synthesizes a cited ISO 26262 causal root-cause chain (`#pkt · Ttick` deep-links jumping straight to dissected hex bytes), natural-language-to-Wireshark display filter compiler, 4-axis FFI scorecard (`Spatial`, `Temporal`, `Privilege`, `Fault`), and copyable `aegis.secpol` / `shm_create_handle` / `SCHED_SPORADIC` remediation patches — with optional browser-session BYOK LLM enhancement.
4. **Interactable 2D Multi-Lane Autonomous EV Simulation (`shared/vehiclePhysics.mjs`, `client/src/engine/`):**
   - True 2D highway kinematics (`steer_rad` autonomous lane-change evasion vs. AEB stopping when adjacent lanes are boxed in), continuous live traffic loop, manual `WASD`/Arrow drive override, click-to-drop road hazards, **180-ray** 3D LiDAR point cloud (`900` vertices: 180 rays × 5 rings with range-graded intensity), 10 m perception range rings, tracked-target corner-bracket boxes with live **TTC callouts**, speed-proportional wheel spin, emissive **100% AEB** brake-light strobe, crisp low-beam headlights, Monolithic crash shockwave + red fault light vs. QNX emerald containment corridor, Guardian respawn halo and amber torque-cut ring, 3D ECU subsystem picking, and clear mode distinction between **Interactive Sandbox (Calibrated)** and **Verified QNX 8.0 Capture (SHA-256)**.
5. **Reproducible QNX 8.0 Codelab & Offline GitHub Pages (`codelab/`, `docs/`):**
   - Step-by-step hands-on tutorial following QNX Codelabs conventions ([codelab/markdown/automotive/qnx8-aegis-wireshark-ev.md](./codelab/markdown/automotive/qnx8-aegis-wireshark-ev.md)), exported cleanly to `docs/codelab/index.html` alongside the static offline web cockpit in `docs/`.

### Judge & Developer Power Features

- **60-second Guided Judge Tour** (header → `Judge Tour`): a non-blocking 5-step walkthrough (`1/5 .. 5/5`, Prev/Next/Exit, `Esc`) that *drives the live cockpit* — Monolithic vs. 5-ECU X-Ray, the SHA-256 `chaos_storm` crash vs. `12.76 m` QNX safe stop, `err == EPERM || err == ESRCH` with decoded C11 bytes, `SCHED_SPORADIC (10 → 2)` + Guardian respawns, and AI Forensics + the Policy Sandbox.
- **Interactive `.secpol` Policy Sandbox** (`Policy Sandbox` tab, [shared/policySandbox.mjs](./shared/policySandbox.mjs)): toggle `deny aegis_ivi_t aegis/motor_write`, `deny aegis_ivi_t aegis/brake_write`, `shm_create_handle` PID-scoping, the `SCHED_SPORADIC 10→2` budget or the `35ms CLOCK_MONOTONIC` watchdog and instantly get the live `aegis.secpol` / C11 diff, the 4-axis ISO 26262 FFI verdict and the per-attack IPC flip (e.g. `EPERM → EOK`, `+350 N·m` runaway). The vehicle outcome is replayed through the same `shared/vehiclePhysics.mjs` engine and control law as the browser sandbox, and **Test Policy in Live Sandbox** reproduces it on the 3D EVs (press `R` to restore the immutable policy).
- **Zero-config generic `.kev` auto-discovery** (`discoverTraceTopology()` in [shared/aiForensics.mjs](./shared/aiForensics.mjs)): drop *any* QNX trace and get process topology, top IPC hot edges, priority bands, signal/errno bursts and run-queue starvation risk (`THREADY → THRUNNING` wait) without hardcoded process names. The AI Forensics card can synthesize a byte-deterministic non-Aegis `.kev` (`sensor_hub`, `nav_daemon`, `rogue_app`, `log_sink`, `watchdogd`; [shared/kevSynth.mjs](./shared/kevSynth.mjs)) and parse it with the real `parseKev()` to prove it.
- **Decluttered cockpit:** one compact Command Deck (qnx> CLI + fault palette + storm tray + trace source) and an inline display-filter/quick-chip toolbar give ≥ 12 visible dissector rows at 1920×1080 split view; the Scheduler view pairs a crisp HTML-gutter thread matrix with stacked Velocity/AEB and Motor Torque curves above the fold.

---

## Verified QNX 8.0.0 Fault-Injection Evidence (14 SHA-256 Artifacts)

Every fault scenario cruises at `25.5 m/s` (`57 mph`), encounters an SUV cut-in at `38.0 m` (`tick 18`), and injects faults at `tick 22` inside real **QNX 8.0.0 x86-64 QEMU** (`scripts/spike-verify.py`, verified by `sha256sum -c captures/SHA256SUMS`):

| Scenario | `.kev` Packets | ISO 26262 FFI Axis | Monolithic (`aegis-mono`) | QNX 8.0 5-ECU Microkernel | Verified Kernel Mechanism |
| --- | --- | --- | --- | --- | --- |
| `baseline_cruise` | `470,880` | Nominal Closed-Loop | Clean cruise (`68.01m`, `25.73 m/s`) | Clean cruise (`68.01m`, `25.73 m/s`) | Blocking `_RESMGR_NOREPLY` IPC + 180-ray zero-copy SHM |
| `chaos_storm` | `118,415` | Multi-ECU Compound Storm | Killed (`sig=9`), collided (`0.00m`) | Safe stop (**`12.76m`**, `0.00 m/s`) | `2` respawns + `EPERM` (brake & motor) + `ESRCH` SHM + `SCHED_SPORADIC` (`10->2`) + `35ms` watchdogs |
| `rogue_motor` | `103,958` | EV Traction Torque Guard | Surged to **`30.50 m/s`**, collided | Safe stop (**`12.65m`**, `0.03 m/s`) | `iofunc_client_info_able("aegis/motor_write")` rejects UID `200` (`EPERM`) |
| `cpu_flood` | `103,879` | Temporal CPU Budget | Starved, collided (`0.00m`) | Safe stop (**`12.65m`**, `0.03 m/s`) | `SCHED_SPORADIC` (`8ms/50ms`, `10->2`) + `_NTO_CHF_FIXED_PRIORITY` (`18>17>16>14`) |
| `rogue_brake` | `103,704` | Privilege Ability Guard | Spoofed `brake=0%`, collided (`0.00m`) | Safe stop (**`12.65m`**, `0.03 m/s`) | `iofunc_client_info_able("aegis/brake_write")` rejects UID `200` (`EPERM`) |
| `kill_lidar` | `106,349` | Fault Containment & Respawn | Killed (`sig=9`), collided (`0.00m`) | Safe stop (**`12.67m`**, `0.03 m/s`) | `35ms` watchdog AEB + `PROCMGR_EVENT_PROCESS_DEATH` respawn (`EBADF` during restart) |
| `segv_planner` | `103,419` | Spatial MMU Isolation | Killed (`sig=11`), collided (`0.00m`) | Safe stop (**`12.67m`**, `0.03 m/s`) | MMU isolates `SIGSEGV` inside `aegis_planner_t` (`UID 102`); Guardian respawns cleanly |

---

## Devpost Showcase Gallery (`1920x1080`)

| Docked EV + Kernel Trace Cockpit | Fused Wireshark C11 + `.kev` Dissector |
| --- | --- |
| <img src="./assets/gallery/01-hero-cockpit.png" alt="Docked EV + QNX 8.0 Kernel Trace Cockpit" /> | <img src="./assets/gallery/02-fused-wireshark-dissector.png" alt="Correlated C11 Wire Taps & Raw .kev Packet Dissector" /> |
| **Chaos Storm X-Ray & `SCHED_SPORADIC` Matrix** | **AI Kernel Forensics Copilot (`#pkt` Citations)** |
| <img src="./assets/gallery/03-chaos-storm-xray-sched.png" alt="5-ECU Isolation X-Ray and SCHED_SPORADIC Matrix" /> | <img src="./assets/gallery/04-ai-forensics-copilot.png" alt="Deterministic AI Forensics Copilot" /> |
| **Target Proof (`secpol -Q`), `qconn` & Codelab** | **7-Lane QNX IPC Sequence Flow Graph** |
| <img src="./assets/gallery/05-codelab-wireshark-cli.png" alt="Cryptographic Target Proof and Codelab" /> | <img src="./assets/hero-flow-graph.png" alt="Interactive 7-Column QNX IPC Flow Graph" /> |

---

## Evidence of QNX 8.0-Specific Technologies

| QNX 8.0 API / Subsystem | Verified Implementation in AegisQNX | Source |
| --- | --- | --- |
| `secpolcompile` + `--secpol=secure` + `secpol_transition_type()` + `secpol_resmgr_attach()` | Confines all 7 identities (`aegis_guardian_t` .. `aegis_mono_t`); verified on target via `secpol -Q` -> **`policy id:e98c034c (immutable)`** | [qnx/aegis.secpol](./qnx/aegis.secpol), [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `shm_create_handle(..., O_RDONLY)` + `shm_open_handle()` (`SHM_ANON`) | Transfers 180-ray (`1,480 B`) zero-copy LiDAR cloud exclusively to planner PID; UID-200 hijack denied by QNX kernel (`errno=3 ESRCH` at T22) | [qnx/aegis_lidar.c](./qnx/aegis_lidar.c), [qnx/aegis_planner.c](./qnx/aegis_planner.c) |
| `SCHED_SPORADIC` (`10 -> 2`, `8ms / 50ms`) + `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)` | Demotes CPU-flooding `aegis-infotainment` while keeping safety channels (`18 > 17 > 16 > 14`) preemptive *(Note: commercial `sched_aps` is omitted in free QNX Everywhere SDP 8.0; see `SPIKE_LOG.md`)* | [qnx/aegis_infotainment.c](./qnx/aegis_infotainment.c), [qnx/aegis_brake.c](./qnx/aegis_brake.c) |
| `procmgr_ability_create` + `iofunc_client_info_able` | Enforces 6 custom abilities (`aegis/brake_write`, `motor_write`, `lidar_write`, `lidar_read`, `actuator_status`, `motor_status`) | [qnx/aegis_guardian.c](./qnx/aegis_guardian.c), [qnx/aegis_motor.c](./qnx/aegis_motor.c) |
| `pulse_attach` + `timer_create(CLOCK_MONOTONIC)` + `PROCMGR_EVENT_PROCESS_DEATH` | `35ms` kernel pulse watchdogs clamp 100% AEB + `0.0 N·m` torque cut while Guardian respawns dead servers | [qnx/aegis_brake.c](./qnx/aegis_brake.c), [qnx/aegis_guardian.c](./qnx/aegis_guardian.c) |
| `qconn` (`:8000` `Info`, `service sinfo`, `get pids`) + `tracelogger` `.kev` + `TraceEvent` | Live 13-process snapshot inspection & full `x86_64` + `aarch64le` `qcc -Werror` dual-architecture build | [server/qnxConnector.mjs](./server/qnxConnector.mjs), [scripts/build-qnx.sh](./scripts/build-qnx.sh) |

---

## One-Command Quickstart

### Option A — Instant Offline Cockpit, `qnxshark` CLI & Static Codelab (Zero QNX SDK Required)

```bash
cd aegis-qnx
npm install && npm run build && npm start
# Inspect any .kev/.pcapng directly in your terminal:
node bin/qnxshark.mjs diagnose captures/chaos_storm.kev
# Export RFC Wireshark .pcapng:
node bin/qnxshark.mjs convert captures/chaos_storm.kev --out /tmp/chaos.pcapng
```

Open **`http://127.0.0.1:4173`** (or serve static GitHub Pages bundle locally via `npm run build:pages && npx serve docs`, or `python3 -m http.server -d docs 4173`).

### Option B — Live QNX 8.0.0 QEMU Execution (`x86_64` & `aarch64le` Cross-Check)

```bash
source "$HOME/qnx800/qnxsdp-env.sh"
cd aegis-qnx
./scripts/build-qnx.sh --check-aarch64
npm install && npm run build && npm run live
```

<details>
<summary>Automated Verification Suite (QNX Build, 14 SHA-256 Digests, CLI, Wireshark Extcap, AI Forensics, QEMU Codelab & Headless Chromium)</summary>

```bash
source "$HOME/qnx800/qnxsdp-env.sh"
./scripts/build-qnx.sh --check-aarch64
(cd captures && sha256sum -c SHA256SUMS)
npm run typecheck && npm run build && npm run build:pages
npm run test:trace && npm run test:cli && npm run test:extcap && npm run test:ai
node scripts/verify-stage2.mjs
python3 scripts/verify-codelab-qemu.py
npm run capture:assets
```

</details>

---

## QNX Non-Commercial License Section 4.6(i), AI Disclosure & License

> [!IMPORTANT]
> **Section 4.6(i) Compliance Boundary:** AegisQNX never compares QNX OS against Linux or any other operating system and never publishes raw QNX OS latency, throughput, or performance benchmarks. Every measurement contrasts **Monolithic Single-Process (`aegis-mono`)** vs. **QNX 8.0 Microkernel-Isolated (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, `aegis-guardian`)** C11 architectures executing natively on QNX 8.0.0 under ISO 26262 FFI.

- **AI Tooling Disclosure:** AI coding assistance was used during iterative development and automated red-team test authoring; every QNX C11 binary, `.secpol` compilation, `tracelogger` `.kev` capture, `SHA256SUMS` digest, Wireshark `lua`/`extcap` harness, and headless Chromium verification gate ran natively and deterministically on local tools without synthetic data.
- **Repository Documentation:** [DEVPOST_SUBMISSION.md](./DEVPOST_SUBMISSION.md) · [DEMO_SCRIPT.md](./DEMO_SCRIPT.md) · [SPIKE_LOG.md](./SPIKE_LOG.md) · [FACADE_AUDIT.md](./FACADE_AUDIT.md) · [codelab/markdown/automotive/qnx8-aegis-wireshark-ev.md](./codelab/markdown/automotive/qnx8-aegis-wireshark-ev.md)
- **License:** [MIT License](./LICENSE) (QNX SDP 8.0 components subject to BlackBerry/QNX Non-Commercial License).
