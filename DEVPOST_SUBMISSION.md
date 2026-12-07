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
- The host workbench fuses native `.kev` events with C11 wire taps. The browser renders vehicle state and runs the what-if experiments. `qnxshark` and the Wireshark extcap provide standalone paths to the same evidence.

[Build and run instructions](./README.md#run-it) · [Target source](./qnx/) · [Guest verification log](./SPIKE_LOG.md)

## Challenges we ran into

**The free SDP lacked commercial Adaptive Partitioning.** We built the CPU containment case with native `SCHED_SPORADIC`, an 8 ms / 50 ms budget, and fixed-priority safety IPC channels.

A priority change alone could identify the wrong cause. The Fused Chaos Storm ledger distinguishes seven budget-exhaustion drops (first **#2385 · T7**) from seven replenishments (first **#470 · T5**).

## Accomplishments that we're proud of

**A reviewer can independently trace the stop.** We ship 14 SHA-256-verified files across seven scenarios. Chaos Storm has **118,415** raw kernel events and **50,661** Fused packets. Rogue Motor shows **EPERM** and a **12.65 m** native stop margin while the monolithic run reaches **30.50 m/s** before the collision.

The Policy Sandbox makes the prerequisite visible. Turn off **Omit aegis/motor_write from aegis_ivi_t** and watch the simulated privilege verdict flip. The isolated lane hits at **35 mph** and the monolithic reference hits at **73 mph**. Restore the protection and inspect the native capture for the shipped outcome.

## What we learned

**A missing measurement deserves its own state.** Fast-mode trace records can leave priorities unrecorded. Showing those gaps and keeping device paths as IPC endpoints gives readers a defensible account of the 34 discovered processes and 46 IPC edges in the Fused capture.

A useful causal explanation makes its evidence clickable. Engineers can verify a watchdog, denial, or scheduling transition directly from the finding.

## What's next for AegisQNX

**Use the same workflow for other QNX projects.** We plan to validate trace discovery across a broader range of native workloads and make cited regression reports easier to share in code review. The six-step codelab already provides a reusable path from build to packet.

## Built With

QNX SDP 8.0, C11, qcc, QEMU, secpol, tracelogger, qconn, Wireshark, Lua, PCAPNG, Node.js, WebSocket, TypeScript, React, Three.js, Vite

## Try it out

- [Live Web Cockpit](https://pauljones0.github.io/aegis-qnx/)
- [Interactive Codelab](https://pauljones0.github.io/aegis-qnx/codelab/)
- [GitHub Repo](https://github.com/pauljones0/aegis-qnx)
- [Demo Video (local MP4, public URL TODO)](./assets/aegis-qnx-demo.mp4)
- Devpost project URL (TODO)
<!-- TODO: add YouTube URL -->
<!-- TODO: add Devpost URL -->

## Media Gallery Checklist

| Upload | Caption |
| --- | --- |
| [01 · Hero cockpit](./assets/gallery/01-hero-cockpit.png) | Two C11 architectures, one highway, 12.76 m Chaos Storm clearance on the isolated side. |
| [02 · Fused dissector](./assets/gallery/02-fused-wireshark-dissector.png) | Kernel events meet decoded C11 IPC fields and hex. |
| [03 · X-Ray and scheduler](./assets/gallery/03-chaos-storm-xray-sched.png) | Sky-docked ECU status and linked scheduler and vehicle timelines. |
| [04 · AI Forensics](./assets/gallery/04-ai-forensics-copilot.png) | Packet citations connect isolation findings to the Fused trace. |
| [05 · Build and target proof](./assets/gallery/05-codelab-wireshark-cli.png) | Immutable policy, guest process types, checksums, and build provenance. |
| [Poster crop source](./assets/hero-chaos-storm.png) | Feature image for the demo and landing page. |
| [Demo master](./assets/aegis-qnx-demo.mp4) · [English captions](./assets/aegis-qnx-demo.vtt) | 2:18, 1080p at 30 fps. Upload to public YouTube and attach the URL in the Devpost video field. |

Use image 01 as the gallery thumbnail. Paste the codelab URL into the designated tutorial field.

## License and AI Disclosure

- **QNX Non-Commercial License §4.6(i).** The comparison covers two C11 architectures on QNX 8.0.0 and reports vehicle outcomes from the stated scenarios.
- **Project license.** [MIT License](./LICENSE). QNX SDP components follow the QNX Non-Commercial License.
- **AI disclosure.** AI assisted code, tests, and submission materials. Native evidence comes from QNX guest captures. The browser policy experiment and generic trace fixture are simulated inputs.
- **Author.** [Paul Jones · @pauljones0](https://github.com/pauljones0)
