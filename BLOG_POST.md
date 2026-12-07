---
slug: qnx-8-fault-isolation-aegisqnx
title: "Tracing Emergency Braking Faults on QNX 8.0"
description: "Follow a QNX 8.0 fault from a simulated highway stop to the kernel packet that explains it, with immutable policy, shared memory, and scheduler evidence."
keywords: ["QNX 8.0", "fault isolation", "kernel tracing", "Freedom From Interference", "Wireshark"]
readingTime: "7 min"
author: "Paul Jones"
---

# Tracing Emergency Braking Faults on QNX 8.0

The brake held.

In the Chaos Storm recording, a simulated electric vehicle backed by five isolated controllers stops **12.76 m** short. The single-process car collides. Both C11 architectures run in the same QNX 8.0.0 guest. AegisQNX puts the two cars above a packet dissector, letting you start at the stop and work backward to the kernel events and application messages that explain it.

One detail bothered me in the trace: infotainment's first recorded priority transition was back **up** to 10, before the first demotion to 2. If you counted transitions as failures, how many CPU overruns would you report? [Open the verified Chaos Storm replay](https://pauljones0.github.io/aegis-qnx/?scenario=chaos_storm&tick=26&paused=1&traceSource=fused)

| Isolated stop clearance | Raw Chaos Storm events | Fused packets | Verified files |
| --- | --- | --- | --- |
| **12.76 m** | **118,415** | **50,661** | **14** |

[Target verification log](./SPIKE_LOG.md) · [Capture manifest](./captures/SHA256SUMS)

## Keep the road scene fixed

When emergency braking and infotainment share a chip, a fault has several ways to spread. It can consume CPU time, overwrite the wrong state, reach an actuator it should never control, or leave the car depending on a process that just died. A crash on the road may look the same in all four cases. The useful question is which boundary held and where that appears in the trace.

The test holds the vehicle scenario constant and gives each side its own C11 control architecture. On one side, `aegis-mono` hosts all five roles in one process. On the other, LiDAR, Planner, Brake, Motor, and Infotainment have separate identities and address spaces, supervised by Guardian. AegisQNX draws the resulting vehicle state above the packet timeline. Tick selection links the two, so a change in brake pressure and a denied command can be examined in the same window.

```mermaid
flowchart LR
    road["Shared scenario · Highway cut-in"] --> mono["Monolithic C11 process"]
    road --> ecus["Five QNX 8.0 ECU processes"]
    guardian["Guardian · Death pulses and respawn"] --> ecus
    mono --> evidence["Vehicle state and wire taps"]
    ecus --> evidence
    kernel["QNX tracelogger .kev"] --> fused["Fused evidence"]
    evidence --> fused
    fused --> workbench["3D replay and packet dissector"]
```

In the split view, keep the vehicle time fixed while moving between the Dissector, Scheduler & EV Curves, and Target & Proof. I use the timeline cursor to keep the causal question small: which command reached the actuator during this tick, and which trace can confirm it? This preserves the context that a bare packet export loses. The capture selector also makes the experiment repeatable when a teammate opens the same URL.

The Chaos Storm run exercises four ISO 26262 Freedom From Interference axes. **Spatial** isolation bounds the shared memory. **Privilege** isolation controls actuator calls. **Temporal** isolation contains CPU load. **Fault recovery** keeps outputs safe through process restarts. Each claim can be checked at a different point in the same scenario.

## Make actuator privilege visible

UID 200 represents Infotainment. Its shipped `aegis_ivi_t` allow-list omits `aegis/motor_write` and `aegis/brake_write`. Brake and Motor use `iofunc_client_info_able()` to check the caller's custom ability for the corresponding requests. In the Rogue Motor recording, a +350 N·m request returns `EPERM` on the isolated side. The vehicle stops **12.65 m** short. The monolithic run accepts the torque and reaches **30.50 m/s** before colliding. [Actuator implementation](./qnx/aegis_motor.c) · [Compiled policy source](./qnx/aegis.secpol)

```text
secpol -Q
policy id:e98c034c (immutable)
```

The what-if run starts with a specific missing permission: the sandbox toggle labeled **Omit aegis/motor_write from aegis_ivi_t**. Turn it off and the preview shows an allow-list addition, the privilege verdict flips, and the simulated isolated lane hits at **35 mph** after **47 ticks**. The monolithic reference reaches **73 mph** after **31 ticks**. Restore the shipped protections and the same browser physics stops at **13.97 m** after **57 ticks**. The guest’s compiled policy stays immutable. Its recorded 12.65 m clearance comes from its own run. [Policy Sandbox](https://pauljones0.github.io/aegis-qnx/?scenario=chaos_storm&tick=32&paused=1&trace=1&traceView=policy&traceLayout=split)

## Two calls tell the story at tick 22

LiDAR stores **180 rays in 1,480 bytes** of anonymous shared memory. The browser renders the rays across five rings for **900 vertices**. Planner receives a read-only handle minted for its PID. The call in the resource manager makes both the recipient and access mode explicit. [LiDAR resource manager](./qnx/aegis_lidar.c)

```c
shm_handle_t handle = 0;
if (shm_create_handle(g_shm_fd, scope_pid, O_RDONLY, &handle, 0) != 0) {
    return errno ? errno : EACCES;
}
```

At T22, a successful `DCMD_AEGIS_GET_LIDAR_SHM` appears alongside `SHM_OPEN_HANDLE_DENY`. A reviewer looking only at the lookup would see `err=0`. The separate open tells the rest of the story: QNX returns **`ESRCH` (errno 3)** when the unrelated process tries to open the scoped handle. In Fused mode, inspect the two records, then select a decoded field to see exactly which bytes carry its value.

The same moment also tests recovery. Brake and Motor use 35 ms monotonic pulse watchdogs to hold full braking and cut torque when upstream messages stop arriving. Guardian handles process-death notifications and respawns LiDAR and Planner. Their new PIDs make the recovery visible in the guest log. [Guest trace and recovery log](./SPIKE_LOG.md)

## A priority increase is a different event

The free QNX Everywhere SDP 8.0 installation omitted `sys/sched_aps.h` and the commercial Adaptive Partitioning tooling. Native `SCHED_SPORADIC` covered the case we wanted to test. Infotainment runs at priority 10 with an 8 ms execution budget and a 50 ms replenishment interval. It drops to priority 2 when it consumes the budget. Fixed-priority safety channels retain their configured 18, 17, 16, and 14 priorities. [Scheduler implementation](./qnx/aegis_infotainment.c) · [SDK probe](./SPIKE_LOG.md)

The apparent reversal in the intro comes from two different scheduler operations. **#470 · T5** is the first recorded replenishment, from 2 to 10. **#2385 · T7** is the first recorded budget-exhaustion demotion, from 10 to 2. Chaos Storm contains **seven of each**. Counting both directions as overruns would turn seven budget events into fourteen. Give each direction its own label and the timeline becomes something an engineer can audit. [Fused AI Forensics](https://pauljones0.github.io/aegis-qnx/?scenario=chaos_storm&tick=75&paused=1&traceSource=fused&traceLayout=full&traceView=copilot)

> **Keep missing observations visible.** The Chaos Storm priority bands explicitly show 31 processes with unrecorded fast-mode priority values and three with other unrecorded events. The topology still contains 34 discovered processes and 46 IPC edges. Device paths remain IPC endpoints and are excluded from the process count.

## Take the same workflow to another trace

The offline forensic path derives its answers from the parsed packets and links back to packet numbers. Try a free-form question about the scheduler, open the cited packet, then ask what changed at T22. On import, the topology and example questions are rebuilt from the observed process names and events. **Try generic .kev** demonstrates that with a synthetic fixture containing `sensor_hub`, `nav_daemon`, and `rogue_app`.

For desktop analysis, `qnxshark` can inspect, diagnose, convert, or attach. The extcap and `qnx_ipc.lua` dissector use USER0 (DLT 147), including struct ID 8 for `aegis_lidar_shm_t`. The same capture can travel from the cockpit to a command-line review or a saved desktop session with the evidence intact. [CLI implementation](./bin/qnxshark.mjs) · [Desktop integration](./tools/wireshark/)

For a guest build, start with **Target & Proof**. It gives the immutable policy ID, process identities, and capture hashes in one view. The codelab shows how to reproduce those checks with `secpol -Q`, `pidin`, and `sha256sum`. Save the hash with the packet number when you cite a finding. A packet number can be reused by another run or assigned differently when the trace source changes. The hash and the source selection help a teammate reopen the same evidence.

The next experiment I want to make easier is a review of two traces from someone else's QNX application. Start with a stable capture, run one controlled fault, and link the first observable change in the review. The six-step codelab gets you from the secure guest build to that first checkable packet. [Build the guest and trace your first fault](https://pauljones0.github.io/aegis-qnx/codelab/)
