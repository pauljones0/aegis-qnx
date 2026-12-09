# AegisQNX YouTube and launch copy

Upload [aegis-qnx-demo.mp4](./assets/aegis-qnx-demo.mp4) with [youtube-thumbnail.png](./assets/youtube-thumbnail.png) as the custom thumbnail and [aegis-qnx-demo.vtt](./assets/aegis-qnx-demo.vtt) as the English subtitle track.

## Title options

1. Same Bug, Two Cars: Can the Brakes Survive a Touchscreen Crash? (QNX 8.0)
2. AegisQNX: Follow a Car Crash Down to the Exact Kernel Packet on QNX 8.0
3. One Missing Key Keeps the Car Safe: Fault Isolation on QNX 8.0

## YouTube description

```text
Your touchscreen and your emergency brakes can share one computer. If the touchscreen goes haywire during a highway cut-in, can the car still stop?

AegisQNX replays the same fault on two software designs running in the same QNX 8.0 guest. The single-program car crashes. The car built from five isolated parts stops 12.76 m short. Then the film follows the fault from the road down to the exact message the kernel refused.

What you will see

- Same bug, two cars: a verified QNX 8.0 capture, side by side in 3D.
- The rulebook: every part gets a key list. Hand the touchscreen the motor key in the browser Policy Sandbox and the weakened 3D replay shows COLLIDED (POLICY WEAKENED), Hijacked +350, and 35 mph versus 73 mph predicted impacts. Take the key back and the motor refuses the order.
- A really bad day: two crashes, two forged commands, a hijacked sensor and a runaway app at once. Watchdogs clamp the brakes and cut the motor while a supervisor restarts what crashed; the runaway app's time budget drops it to the back of the line.
- The receipts: the built-in AegisQNX Kernel & IPC Packet Inspector logs 118,415 kernel events from one run, highlights the refused brake command byte by byte, and AI Forensics links every claim to the packet that proves it.
- Any trace: load a trace from a different system and the workbench maps its processes on its own.
- Rebuild it: real QNX 8.0.0 target execution in Target & Proof, 14/14 verified capture files, and a free six-step codelab.

QNX Non-Commercial License §4.6(i). The comparison is limited to vehicle scenario outcomes for two C11 application architectures running in the same QNX 8.0.0 guest. The 35 mph / 73 mph figures are calibrated browser predictions; the crash and the 12.76 m stop replay verified QNX captures.

Capture provenance: the checked-in captures and SPIKE_LOG.md record policy id:e98c034c (immutable). Rebuilding the current hardened qnx/aegis.secpol yields policy id:a550b69f (immutable). secpolcompile hashes policy contents per build, so these IDs refer to different policy builds.

Chapters

00:00 Same bug, two cars
00:25 One missing key keeps the car safe
00:49 Lifeguards and time budgets
01:12 From the crash to the exact packet
01:43 Real recordings and a six-step codelab

Open the cockpit https://pauljones0.github.io/aegis-qnx/
Build the target https://pauljones0.github.io/aegis-qnx/codelab/
Read the source https://github.com/pauljones0/aegis-qnx
Follow Paul Jones https://github.com/pauljones0

Narration: ElevenLabs studio voice (Eleven v4, Liam). Music and sound effects: synthesized for this film, no third-party samples.
Wireshark® is a registered trademark of the Wireshark Foundation. AegisQNX is an independent project and is not affiliated with or endorsed by the Wireshark Foundation. AegisQNX exports standard .pcapng files and ships an optional extcap plugin and Lua dissector for teams that open captures in Wireshark®.
```

<!-- TODO: add Devpost URL -->
<!-- TODO: add LinkedIn URL -->

## Tags

QNX, QNX 8.0, fault isolation, automotive software, software-defined vehicle, ISO 26262, kernel tracing, packet inspector, secpol, watchdog, SCHED_SPORADIC, autonomous EV, hackathon

## LinkedIn

Your touchscreen and your emergency brakes can share one computer. What happens to the brakes when the touchscreen crashes mid cut-in?

I built AegisQNX to answer that on screen and then prove it. In the verified QNX 8.0 Chaos Storm capture, the single-program car crashes. The car built from five isolated parts stops 12.76 m short. The built-in Packet Inspector then shows the exact brake command the kernel refused, byte by byte.

Watch the two-minute launch film, then hand the touchscreen the motor key yourself in the Policy Sandbox: https://pauljones0.github.io/aegis-qnx/

Rebuild the guest with the six-step codelab: https://pauljones0.github.io/aegis-qnx/codelab/

<!-- TODO: add YouTube URL -->
<!-- TODO: add Devpost URL -->

## X thread

**1/3**

Same bug, two cars. In AegisQNX's verified QNX 8.0 capture, the single-program car crashes and the car built from five isolated parts stops 12.76 m short. Follow the fault from the road to the packet. https://pauljones0.github.io/aegis-qnx/

**2/3**

Every part gets a key list. Hand the touchscreen the motor key in the browser sandbox and the replay hits at 35 mph. Take it back and the motor refuses the order, and the Packet Inspector shows the refused bytes.

**3/3**

Rebuild it yourself: 14 verified capture files and a free six-step codelab, from the immutable policy to your first traced fault. https://pauljones0.github.io/aegis-qnx/codelab/
