# AegisQNX

## Tagline

See whether emergency braking survives an infotainment fault, then trace the answer to a QNX kernel packet.

## Targeted Tracks

- **Selected category:** Developer Tooling & Host Tools ($4,000). The primary entry is a trace debugger for QNX 8.0 projects.
- **Alternate category fit:** Automotive & Mobility ($4,000). The rules allow one category per entry.
- **Eligible prize targets:** Grand Prize ($10,000), Best Use of QNX-Specific Technologies ($3,500), Best Codelab / Tutorial ($3,500), and Community Choice. [QNX Global Hackathon rules](https://qnx.devpost.com/rules)

## Inspiration

**Could braking still stop the car if infotainment failed on the same chip?** In a consolidated software-defined vehicle, infotainment and emergency braking can share the same SoC. Diagnosing whether a fault crossed that boundary means reconciling process logs, kernel traces, and vehicle state.

We wanted engineers to start with the stopped car, follow the exact packet that explains it, and test each of the four ISO 26262 Freedom From Interference axes on one screen.

## What it does

**Follow a fault from the road to the packet.** In Chaos Storm, the monolithic car collides with zero clearance. The car backed by five isolated controllers stops **12.76 m** short in the same QNX 8.0.0 guest.

Open Judge Tour to see the architecture. Scrub to T22, filter for `EPERM` and `ESRCH`, and click a field to highlight its bytes. AI Forensics links findings to the exact packet. Import another QNX `.kev` file to discover its process names and IPC edges without scenario configuration.

## How we built it

**Both C11 architectures execute natively on QNX 8.0.0.** We build seven binaries with `qcc -std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`, using `-Vgcc_ntox86_64` for the x86_64 QEMU target and `-Vgcc_ntoaarch64le` for the aarch64le compile check. The five ECU processes share a guest with their supervisor and the monolithic reference build.

- `secpolcompile` builds the seven-type policy. `mkqnximage --type=qemu --secpol=secure` embeds it in the secure image. `secpol -Q` reports `policy id:e98c034c (immutable)`.
- Each actuator checks its custom ability. LiDAR shares a 1,480 B, 180-ray object through a Planner-PID-scoped read-only handle. Brake and Motor have 35 ms watchdogs. Guardian receives process-death pulses and restarts failed servers.
- The host workbench fuses native `.kev` events with C11 wire taps in the built-in **AegisQNX Kernel & IPC Packet Inspector**. The browser renders vehicle state and runs the what-if experiments. `qnxshark` exports the same evidence as `.pcapng`, and a bundled extcap plugin plus `qnx_ipc.lua` dissector open it in Wireshark® for teams that already use it.

[Build and run instructions](./README.md#run-it) · [Target source](./qnx/) · [Guest verification log](./SPIKE_LOG.md)

## Challenges we ran into

**The free SDP lacked commercial Adaptive Partitioning.** We built the CPU containment case with native `SCHED_SPORADIC`, an 8 ms / 50 ms budget, and fixed-priority safety IPC channels.

A priority change alone could identify the wrong cause. The Fused Chaos Storm ledger distinguishes seven budget-exhaustion drops (first **#2385 · T7**) from seven replenishments (first **#470 · T5**).

## Accomplishments that we're proud of

**A reviewer can independently trace the stop.** We ship 14 SHA-256-verified files across seven scenarios. Chaos Storm has **118,415** raw kernel events and **50,661** Fused packets. Rogue Motor shows **EPERM** and a **12.65 m** native stop margin while the monolithic run reaches **30.50 m/s** before the collision.

- **Verified QNX target evidence.** The guest produced the checked-in `.kev` and JSONL pairs under the immutable policy. Reopen a capture to verify a vehicle outcome or packet citation.
- **Calibrated browser predictions.** In Policy Sandbox, turn off **Omit aegis/motor_write from aegis_ivi_t**. The privilege verdict flips and the simulated impact speeds are **35 mph** in the isolated lane and **73 mph** in the monolithic reference.
- **Synthetic interoperability fixture.** **Try generic .kev** loads a bundled trace with non-Aegis process names and generated events. The workbench derives the topology and prompts from the imported packets.

## What we learned

**A missing measurement deserves its own state.** Fast-mode trace records can leave priorities unrecorded. Showing those gaps and keeping device paths as IPC endpoints gives readers a defensible account of the 34 discovered processes and 46 IPC edges in the Fused capture.

A useful causal explanation makes its evidence clickable. Engineers can verify a watchdog, denial, or scheduling transition directly from the finding.

## What's next for AegisQNX

1. **Run on hardware.** Boot the aarch64le build on a Raspberry Pi 5, check the immutable policy, and record the Chaos Storm capture pair.
2. **Validate interoperability.** Import two independently captured native QNX workloads and check discovered process names, IPC edges, and packet citations against `traceprinter` output.
3. **Report regressions in CI.** Attach a capture-digest and cited-packet report to each run, covering vehicle clearance, privilege rejections, and scheduler transitions.

## Built With

QNX SDP 8.0, C11, qcc, QEMU, secpol, tracelogger, qconn, Lua, PCAPNG, Node.js, WebSocket, TypeScript, React, Three.js, Vite, Chromium DevTools Protocol, FFmpeg, NumPy, ElevenLabs, edge-tts. Interoperability: `.pcapng` export with an extcap plugin and Lua dissector for Wireshark®.

## Try it out

- [Live Web Cockpit](https://pauljones0.github.io/aegis-qnx/)
- [Interactive Codelab](https://pauljones0.github.io/aegis-qnx/codelab/)
- [GitHub Repo](https://github.com/pauljones0/aegis-qnx)
- [Demo video](./assets/aegis-qnx-demo.mp4) · [YouTube thumbnail](./assets/youtube-thumbnail.png)
<!-- TODO: add YouTube URL -->
<!-- TODO: add Devpost URL -->

## Media Gallery Checklist

| Upload | Caption |
| --- | --- |
| [01 · Hero cockpit](./assets/gallery/01-hero-cockpit.png) | Two C11 architectures, one highway, 12.76 m Chaos Storm clearance on the isolated side. |
| [02 · Packet Inspector](./assets/gallery/02-fused-wireshark-dissector.png) | Kernel events meet decoded C11 IPC fields and hex in the built-in AegisQNX Packet Inspector. |
| [03 · X-Ray and scheduler](./assets/gallery/03-chaos-storm-xray-sched.png) | Sky-docked ECU status and linked scheduler and vehicle timelines. |
| [04 · AI Forensics](./assets/gallery/04-ai-forensics-copilot.png) | Packet citations connect isolation findings to the Fused trace. |
| [05 · Build and target proof](./assets/gallery/05-codelab-wireshark-cli.png) | Immutable policy, guest process types, checksums, and build provenance. |
| [YouTube thumbnail](./assets/youtube-thumbnail.png) | 1280×720 launch-film thumbnail rendered from the real crash-versus-stop frame. Use it as the video and gallery cover. |
| [Poster crop source](./assets/hero-chaos-storm.png) | Feature image for the landing page. |
| [Launch film](./assets/aegis-qnx-demo.mp4) · [English captions](./assets/aegis-qnx-demo.vtt) | 1:57.97, 1080p at 30 fps, narrated, -16 LUFS, selectable English subtitle track. Upload to public YouTube and attach the URL in the Devpost video field. |

Use the YouTube thumbnail as the gallery cover. Paste the codelab URL into the designated tutorial field.

### Launch film beats

| Time | Beat | What the viewer sees |
| --- | --- | --- |
| 00:00 | Same bug, two cars | The cursor presses Play. The shared-program car crashes; the isolated car stops 12.76 m short. |
| 00:08 | One big program / five locked rooms | Camera pushes into the crashed car, then X-Ray opens the five isolated ECU cards. |
| 00:25 | The rulebook | One Policy Sandbox switch hands the touchscreen the motor key; the browser replay shows 35 mph vs 73 mph; restoring it brings back the denial. |
| 00:49 | A really bad day | Chaos Storm in X-Ray: crashes, forged commands, a hijacked sensor and a runaway app; watchdogs clamp brakes, cut torque and restart parts; the infotainment budget drops 10 → 2 and refills. |
| 01:12 | The receipts | 118,415 kernel events, the refused brake command, its highlighted bytes, AI Forensics citations, and a trace from a different system mapped on its own. |
| 01:43 | Rebuild it | The six-step codelab and the end card. |

## License and AI Disclosure

- **QNX Non-Commercial License §4.6(i).** The comparison covers two C11 architectures on QNX 8.0.0 and reports vehicle outcomes from the stated scenarios.
- **Project license.** [MIT License](./LICENSE). QNX SDP components follow the QNX Non-Commercial License.
- **AI disclosure.** AI assisted code, tests, and submission materials. Offline AI Forensics links its answers to parsed packets.
- **Author.** [Paul Jones · @pauljones0](https://github.com/pauljones0)
- **Trademarks.** Wireshark® is a registered trademark of the Wireshark Foundation. AegisQNX is an independent project and is not affiliated with or endorsed by the Wireshark Foundation.
