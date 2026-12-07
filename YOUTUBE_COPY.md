# AegisQNX YouTube and launch copy

## Title options

1. AegisQNX: Trace Emergency Braking on QNX 8.0 with Wireshark
2. AegisQNX: Blocking a 350 N*m Rogue Motor Command on QNX 8.0
3. AegisQNX: Find the Fault in a 50,661-Packet QNX 8.0 Trace

## YouTube description

```text
Can emergency braking stop the car when infotainment fails on the same chip? AegisQNX lets you follow the answer from a 3D highway replay to a QNX 8.0 kernel packet.

Pick a highway fault and watch two C11 architectures replay it side by side. In the verified Chaos Storm run, the single-process car collides while the five-ECU car stops 12.76 m short. Open the trace beneath the road to see the denied requests, watchdog action, and scheduler events behind the stop.

Core Features

- A 3D dual-car cockpit with a five-step Judge Tour and sky-docked ECU X-Ray.
- A calibrated browser Policy Sandbox with allow-list diffs and simulated impacts at 35 mph and 73 mph.
- A Fused dissector with 50,661 Chaos Storm packets, filters, and field-to-hex inspection.
- Packet-cited AI Forensics and auto-discovery demonstrated with a synthetic generic .kev interoperability fixture.
- A six-step codelab, qnxshark CLI, and desktop Wireshark extcap.

QNX Non-Commercial License §4.6(i). The comparison is limited to vehicle scenario outcomes for two C11 application architectures running in the same QNX 8.0.0 guest.

Chapters

00:00 When infotainment shares a chip with braking
00:24 One missing permission changes the outcome
00:52 Five controllers contain a compound fault
01:20 From one rejected request to the exact packet
01:51 Verify the target and rebuild the evidence

Open the cockpit https://pauljones0.github.io/aegis-qnx/
Build the target https://pauljones0.github.io/aegis-qnx/codelab/
Read the source https://github.com/pauljones0/aegis-qnx
Follow Paul Jones https://github.com/pauljones0
```

<!-- TODO: add Devpost URL -->
<!-- TODO: add LinkedIn URL -->

## LinkedIn

Could emergency braking still stop the car when infotainment fails on the same chip?

I built AegisQNX to follow that question from a 3D highway replay down to individual QNX 8.0 kernel and IPC packets. In the verified Chaos Storm run, the monolithic car collides. The car backed by five isolated ECUs stops 12.76 m short.

Open Judge Tour, then toggle the motor permission in Policy Sandbox. One allow-list entry changes the simulated outcome to a 35 mph impact in the isolated lane.

Try it at https://pauljones0.github.io/aegis-qnx/

Rebuild the guest at https://pauljones0.github.io/aegis-qnx/codelab/

<!-- TODO: add YouTube URL -->
<!-- TODO: add Devpost URL -->

## X thread

**1/3**

What happens to emergency braking when infotainment fails on the same chip? In AegisQNX's QNX 8.0 Chaos Storm capture, one car collides. The five-ECU car stops 12.76 m short. Follow the fault from the road to the packet. https://pauljones0.github.io/aegis-qnx/

**2/3**

Two packets explain a scheduler puzzle. In AegisQNX, #470 at T5 restores priority, and #2385 at T7 drops it when the budget runs out. Follow the citations in the 50,661-packet Fused trace.

**3/3**

Try the Policy Sandbox, then rebuild the QNX 8.0 guest yourself. The six-step codelab goes from the immutable policy and PID-scoped LiDAR memory to the native traces. https://pauljones0.github.io/aegis-qnx/codelab/
