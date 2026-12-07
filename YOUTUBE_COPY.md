# AegisQNX YouTube and launch copy

## Title options

1. AegisQNX Product Demo | Debugging Emergency Braking on QNX 8.0
2. AegisQNX Product Demo | Follow a QNX Fault to the Packet
3. AegisQNX Product Demo | Inside a Five-ECU Chaos Storm

## YouTube description

```text
In this video, we're diving into AegisQNX, a QNX 8.0 debugger that shows whether emergency braking survives an infotainment fault on the same chip.

Pick a highway fault and watch two C11 architectures replay it side by side. In the verified Chaos Storm run, the single-process car collides while the five-ECU car stops 12.76 m short. Open the trace beneath the road to see the denied requests, watchdog action, and scheduler events behind the stop.

Core Features

- A 3D dual-car cockpit with a five-step Judge Tour and sky-docked ECU X-Ray.
- An interactive policy sandbox with live allow-list diffs and simulated vehicle outcomes.
- A Fused dissector with 50,661 Chaos Storm packets, filters, and field-to-hex inspection.
- Packet-cited AI Forensics and auto-discovery for generic QNX .kev traces.
- A six-step codelab, qnxshark CLI, and desktop Wireshark extcap.

Chapters

00:00 When infotainment shares a chip with braking
00:24 One missing permission changes the outcome
00:52 Five controllers contain a compound fault
01:20 From one rejected request to the exact packet
01:51 Verify the target and rebuild the evidence

Drive the live cockpit at https://pauljones0.github.io/aegis-qnx/

Build the target with the codelab at https://pauljones0.github.io/aegis-qnx/codelab/

Check out the Devpost project (TODO).

And grab the source code at https://github.com/pauljones0/aegis-qnx

-------------

Follow

Follow Paul Jones on GitHub at https://github.com/pauljones0

Find me on LinkedIn (TODO).
```

<!-- TODO: add Devpost URL -->
<!-- TODO: add LinkedIn URL -->

## LinkedIn

Could emergency braking still stop the car when infotainment fails on the same chip?

I built AegisQNX to follow that question from a 3D highway replay down to individual QNX 8.0 kernel and IPC packets. In the verified Chaos Storm run, the monolithic car collides. The car backed by five isolated ECUs stops 12.76 m short.

Open the cockpit and try Judge Tour. Then toggle the motor permission in Policy Sandbox to see how one allow-list entry changes the simulated outcome.

Try it at https://pauljones0.github.io/aegis-qnx/

Rebuild the guest at https://pauljones0.github.io/aegis-qnx/codelab/

<!-- TODO: add YouTube URL -->
<!-- TODO: add Devpost URL -->

## X thread

**1/3**

What happens to emergency braking when infotainment fails on the same chip? In AegisQNX's QNX 8.0 Chaos Storm capture, one car collides. The five-ECU car stops 12.76 m short. Follow the fault from the road to the packet. https://pauljones0.github.io/aegis-qnx/

**2/3**

Find the seven budget demotions in a 50,661-packet Fused trace. The first is #2385 at T7. The first replenishment is #470 at T5, moving in the opposite direction. Both citations take you straight to the evidence in AegisQNX.

**3/3**

Try the Policy Sandbox, then rebuild the QNX 8.0 guest yourself. The six-step codelab goes from the immutable policy and PID-scoped LiDAR memory to the native traces. https://pauljones0.github.io/aegis-qnx/codelab/
