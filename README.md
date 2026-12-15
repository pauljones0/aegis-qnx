<a id="top"></a>
<div align="center">

# AegisQNX

**When infotainment fails on a shared chip, can emergency braking still stop the car?**

<a href="https://pauljones0.github.io/aegis-qnx/"><img alt="Live Cockpit" src="https://img.shields.io/badge/Live-Cockpit-2DD4BF?style=for-the-badge&amp;labelColor=0A0B0D"></a>
<a href="https://pauljones0.github.io/aegis-qnx/codelab/"><img alt="QNX Codelab" src="https://img.shields.io/badge/QNX-Codelab-68A9FF?style=for-the-badge&amp;labelColor=0A0B0D"></a>
<a href="https://github.com/pauljones0/aegis-qnx"><img alt="GitHub" src="https://img.shields.io/badge/GitHub-Source-AAB9D1?style=for-the-badge&amp;labelColor=0A0B0D"></a>
<a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-F2BC69?style=for-the-badge&amp;labelColor=0A0B0D"></a>

<p><a href="#what-it-does">Features</a> · <a href="#architecture">Architecture</a> · <a href="#build-context">Build context</a> · <a href="#run-it">Run it</a> · <a href="#verification">Verification</a></p>

<!-- TODO: replace with YouTube URL after upload -->
<a href="./assets/aegis-qnx-demo.mp4"><img src="./assets/youtube-thumbnail.png" width="490" alt="Launch film thumbnail: same bug, one car crashes, one car stops 12.76 m short. Watch the film."></a>
<img src="./assets/aegis-qnx-demo.gif" width="320" alt="Animated loop: the cursor presses Play, the shared-program car crashes while the isolated car stops 12.76 m short, then one rulebook switch flips in the Policy Sandbox.">

[Watch the 1:57.97 launch film](./assets/aegis-qnx-demo.mp4) · [English captions](./assets/aegis-qnx-demo.vtt) · [Read the engineering story](./BLOG_POST.md)

</div>

| C11 binaries | SHA-256 verified files | Largest decoded trace | Chaos Storm clearance | QNX §4.6(i) benchmarks |
| :---: | :---: | :---: | :---: | :---: |
| **7** | **14** | **470,880** `.kev` events | **12.76 m** isolated / **0.00 m** monolithic | **0** |

The same QNX 8.0.0 guest runs both C11 architectures. AegisQNX docks its own **Kernel & IPC Packet Inspector** beneath the 3D EV replay so you can follow a fault from a vehicle outcome to the IPC request, scheduler event, or process restart that explains it. The capture demonstrates the four ISO 26262 Freedom From Interference (FFI) axes in the test scenarios. [Guest verification log](./SPIKE_LOG.md) · [Capture checksums](./captures/SHA256SUMS)

### Verified QNX 8.0 evidence

| Scenario | Decoded `.kev` events | Monolithic outcome | Five-ECU outcome | Evidence |
| --- | ---: | --- | --- | --- |
| `baseline_cruise` | 470,880 | Normal cruise, 68.01 m gap | Normal cruise, 68.01 m gap | Steady ACC and baseline IPC |
| `kill_lidar` | 106,349 | SIGKILL, collision | Safe stop, 12.67 m clearance | LiDAR respawn and watchdog torque cut |
| `segv_planner` | 103,419 | SIGSEGV, collision | Safe stop, 12.67 m clearance | Planner respawn and watchdog torque cut |
| `cpu_flood` | 103,879 | Collision | Safe stop, 12.65 m clearance | Native sporadic scheduling and fixed-priority IPC |
| `rogue_brake` | 103,704 | Collision | Safe stop, 12.65 m clearance | `EPERM` on `aegis/brake_write` |
| `rogue_motor` | 103,958 | Collision, 30.50 m/s peak | Safe stop, 12.65 m clearance | `EPERM` on `aegis/motor_write` |
| `chaos_storm` | 118,415 | SIGKILL, collision | Safe stop, 12.76 m clearance | Two respawns, actuator `EPERM`, LiDAR `ESRCH`, and watchdog hold |

**QNX Global Hackathon category.** Developer Tooling & Host Tools is the selected submission category. The project also targets the Best Use of QNX-Specific Technologies and Best Codelab / Tutorial bonus prizes. [Official rules](https://qnx.devpost.com/rules)

## What it does

<table>
<tr>
<td valign="top" width="50%"><strong>Drive it yourself.</strong><br>Press <kbd>W</kbd> or an arrow key to steer both cars through traffic; a random software fault hits after eight seconds. The single-process car stops responding, while the QNX car keeps your inputs. Traffic crashes count (browser simulation calibrated from the recordings).<br><br><strong>Replay a fault from the driver's seat.</strong><br>Run the five-step Judge Tour, inspect the sky-docked ECU X-Ray, and scrub velocity, AEB, and torque from T1 to T75. Switch to Wheel &amp; Brake Detail for the brake assembly.</td>
<td valign="top" width="50%"><strong>Make one policy change and see the consequence.</strong><br>Turn off <code>Omit aegis/motor_write from aegis_ivi_t</code> in the Policy Sandbox. Watch the allow-list diff, the privilege verdict, and the isolated lane’s simulated 35 mph impact alongside the monolithic lane’s 73 mph impact.</td>
</tr>
<tr>
<td valign="top"><strong>Cross from the road to the bytes.</strong><br>Filter 50,661 Fused Chaos Storm packets, follow an IPC stream, or select a field to highlight its C11 hex slice. Reopen a packet cited by AI Forensics.</td>
<td valign="top"><strong>Bring a trace from another QNX project.</strong><br>Discover processes and IPC edges from imported <code>.kev</code>. Use <code>qnxshark</code> to inspect or export <code>.pcapng</code>, or stream a live capture into Wireshark® through the bundled extcap plugin.</td>
</tr>
</table>

### Screenshots and submission media

[Devpost 3:2 thumbnail](./assets/devpost-thumbnail.png) · [YouTube 16:9 thumbnail](./assets/youtube-thumbnail.png) · [Complete Devpost answers](./DEVPOST_SUBMISSION.md)

Gallery: [01 Cockpit](./assets/gallery/01-hero-cockpit.png) · [02 Packet Inspector](./assets/gallery/02-fused-wireshark-dissector.png) · [03 X-Ray and scheduler](./assets/gallery/03-chaos-storm-xray-sched.png) · [04 AI Forensics](./assets/gallery/04-ai-forensics-copilot.png) · [05 Target & Proof](./assets/gallery/05-codelab-wireshark-cli.png) · [06 Weakened policy](./assets/gallery/06-policy-sandbox-weakened.png) · [07 Six-step codelab](./assets/gallery/07-codelab-six-steps.png)

## Architecture

```mermaid
flowchart LR
    subgraph target["QNX 8.0.0 · Instrumented QEMU guest"]
        mono["aegis-mono · 5 roles in one process"]
        lidar["LiDAR"]
        planner["Planner"]
        brake["Brake"]
        motor["Motor"]
        ivi["Infotainment"]
        guardian["Guardian · spawn and recovery"]
        trace["tracelogger .kev + C11 wire taps"]
        lidar -->|PID-scoped read-only SHM| planner
        planner --> brake
        planner --> motor
        brake -->|Torque cut| motor
        guardian -->|Supervises| lidar & planner & brake & motor & ivi
        ivi -.->|Brake spoof · EPERM| brake
        ivi -.->|Motor spoof · EPERM| motor
        ivi -.->|Stolen SHM · ESRCH| lidar
        mono --> trace
        guardian --> trace
    end
    trace --> bridge["Node bridge or verified capture files"]
    bridge --> cockpit["3D cockpit + Packet Inspector"]
    bridge --> cli["qnxshark CLI + .pcapng export"]
    classDef evidence fill:#123349,stroke:#4da1a8,color:#f3fcff
    class trace,bridge,cockpit,cli evidence
```

The immutable `.secpol` confines seven process types and six custom abilities. The LiDAR shares 180 rays in a **1,488 B** anonymous object in the current C11 ABI (`_Static_assert(sizeof(aegis_pointcloud_t) == 1488)` at `qnx/aegis_proto.h:201`), rendered as 900 vertices across five rings. Its handle is read-only and scoped to the Planner PID. Brake and Motor hold a fail-safe actuator state when their 35 ms watchdogs fire. [QNX policy](./qnx/aegis.secpol) · [QNX sources](./qnx/)

**Policy provenance.** The checked-in captures and [SPIKE_LOG.md](./SPIKE_LOG.md) record `policy id:e98c034c (immutable)`. Rebuilding the current hardened policy yields `policy id:a550b69f (immutable)`. `secpolcompile` hashes policy contents per build, so these IDs refer to different policy builds and must not be conflated.

## Tech stack

| Layer | Tools and interfaces |
| --- | --- |
| Target | QNX SDP 8.0, C11, `qcc`, QEMU x86_64, aarch64le compile check |
| Isolation | Resource managers, immutable `secpol`, `SHM_ANON`, native `SCHED_SPORADIC`, kernel pulses |
| Evidence | `tracelogger`, `.kev`, C11 wire taps, SHA-256, `qconn`, SSH |
| Workbench | Node.js, WebSocket, TypeScript, React, Three.js, Vite |
| Desktop analysis | `qnxshark`, PCAPNG (USER0 / DLT 147), interoperability with Wireshark® via `tools/wireshark/qnx_ipc.lua` and `qnxshark_extcap.py` |

## Build context

| Execution mode | What is running |
| --- | --- |
| **Live QNX 8.0** | Both C11 architectures execute in the guest. The host bridge receives native telemetry and can attach to a local QEMU guest, query `qconn` on port 8000, or retrieve traces via SSH and `tracelogger`. |
| **Verified QEMU replay** | The hosted cockpit renders checked-in native target captures. Seven scenarios each include a `.kev` file and a JSONL wire-tap record. |
| **Interactive Sandbox** | The browser runs EV physics and policy counterfactuals. With the shipped policy, the browser predicts 13.97 m of clearance in Chaos Storm (13.966 m before rounding) and 13.86 m in Rogue Motor. The verified QNX Rogue Motor capture records 12.65 m. The generic import button uses a labeled synthetic `.kev` fixture. |

The free QNX Everywhere SDP 8.0 installation omits the commercial Adaptive Partitioning headers and tooling. The project uses native `SCHED_SPORADIC` with an 8 ms budget per 50 ms replenishment interval and fixed-priority safety channels. The Chaos Storm Fused trace records seven demotions and seven replenishments. [SDK probe and guest evidence](./SPIKE_LOG.md)

<details>
<summary><b>Repository tree</b></summary>

```text
aegis-qnx/
├── qnx/          C11 target binaries and kernel security policy
├── bin/          qnxshark CLI
├── tools/        Extcap plugin and Lua dissector for opening captures in Wireshark®
├── shared/       Trace formats, forensics and EV physics
├── server/       Target connection and WebSocket bridge
├── client/       3D cockpit and trace workbench
├── captures/     Native QEMU artifacts and SHA256SUMS
├── codelab/      Six-step tutorial source
├── docs/         Static cockpit and rendered codelab
├── scripts/      Build, verification and media automation
└── assets/       Demo, captions and screenshot gallery
```

</details>

## Run it

<details>
<summary><b>One-command quickstart · offline cockpit</b></summary>

From the repository root with Node.js 20 or later:

```bash
npm ci && npm run build && npm start
```

Open [the local cockpit](http://127.0.0.1:4173) and pick **Chaos Storm** from the verified capture selector. The hosted version also opens directly on the [verified Chaos Storm replay](https://pauljones0.github.io/aegis-qnx/?scenario=chaos_storm&tick=26&paused=1).

```bash
node bin/qnxshark.mjs diagnose captures/chaos_storm.kev
node bin/qnxshark.mjs convert captures/chaos_storm.kev --out /tmp/chaos.pcapng
```

</details>

<details>
<summary><b>One-command quickstart · live QNX 8.0.0 in QEMU</b></summary>

From the repository root with QNX Everywhere SDP 8.0, QEMU and Node.js installed:

```bash
source "$HOME/qnx800/qnxsdp-env.sh" && ./scripts/build-qnx.sh --check-aarch64 && npm ci && npm run build && npm run live
```

Open [the local cockpit](http://127.0.0.1:4173) and look for **Live QNX 8.0**. The [six-step codelab](https://pauljones0.github.io/aegis-qnx/codelab/) walks through the guest and offline trace workflows.

</details>

## Verification

<details>
<summary><b>Verification suite</b></summary>

```bash
(cd captures && sha256sum -c SHA256SUMS)
npm run typecheck && npm run build && npm run build:pages
npm run test:trace && npm run test:cli && npm run test:extcap && npm run test:ai
npm run test:ui
source "$HOME/qnx800/qnxsdp-env.sh" && ./scripts/build-qnx.sh --check-aarch64
python3 scripts/verify-codelab-qemu.py
```

[Target proof](./SPIKE_LOG.md) · [Demo timing and shot list](./DEMO_SCRIPT.md) · [Devpost media and form answers](./DEVPOST_SUBMISSION.md)

**Rebuild the launch film.** `npm run build:pages && npm run build:video` films the real cockpit frame by frame under a virtual clock, then mixes narration, synthesized SFX and music to -16 LUFS. Swap in studio narration with `AEGIS_VOICE_DIR=/path/to/takes npm run build:video` (`beat-01.mp3` … `beat-16.mp3`); every beat start, click, camera move, SFX cue, ducking envelope and caption is re-timed from the measured takes. Beats live in [demo-beats.json](./assets/demo-beats.json).

</details>

## Author

<table><tr>
<td><img src="https://github.com/pauljones0.png?size=128" width="72" alt="Paul Jones"></td>
<td><strong>Paul Jones</strong><br>Creator · <a href="https://github.com/pauljones0">@pauljones0</a></td>
</tr></table>

<!-- TODO: add LinkedIn URL -->

## License and disclosure

- **QNX Non-Commercial License §4.6(i).** Published comparisons cover the monolithic single-process and five-ECU isolated C11 architectures executing on QNX 8.0.0. Reported outcomes are scenario evidence.
- **Repository license.** AegisQNX is released under the [MIT License](./LICENSE). QNX SDP components are governed by the QNX Non-Commercial License.
- **AI disclosure.** AI assisted development, verification tooling, and submission editing. The native evidence comes from QNX guest execution. The offline forensic path cites parsed packets, and the optional bring-your-own-key assistant uses the same trace context.
- **Launch film audio.** The checked-in master uses ElevenLabs `Eleven v4` narration with the Liam voice for all 16 beats, supplied through `AEGIS_VOICE_DIR`; `edge-tts` is the reproducible fallback. The music bed and every sound effect are synthesized by `scripts/demo-studio-audio.py`, with no third-party samples.
- **Trademarks.** Wireshark® is a registered trademark of the Wireshark Foundation. AegisQNX is an independent project and is not affiliated with or endorsed by the Wireshark Foundation.

<div align="center"><a href="#top">↑ Back to top</a></div>
