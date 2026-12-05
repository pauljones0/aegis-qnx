# AegisQNX Stage 1 Acceptance Spike Log

- **Transport selected:** `serial` (`127.0.0.1:9101`)
- **Target:** Disposable QNX 8.0.0 x86-64 QEMU guest (zero hardware spend)
- **Compliance:** Architectural comparison only (Monolithic single-process vs. QNX Microkernel-isolated, both executing C11 on QNX 8.0; zero OS benchmarks per Section 4.6(i)).

## Guest Environment & Serial Devices
```text
uname -a
QNX aegis-qnx 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
#
ls -l /dev/ser*
crw-rw-rw-  1 root root 3,   1 2026-12-05 03:02 /dev/ser1
crw-rw-rw-  1 root root 3,   2 2026-12-05 03:02 /dev/ser2
#
```

## Scenario Verification Results

| Scenario | Fault Injected | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |
| --- | --- | --- | --- | --- |
| `kill_lidar` | `kill_lidar` | Crashed sig=9, collided (0.0m) | Safe stop (12.23m clearance, v=0.0m/s) | lidar PID 466964 -> 495636, watchdog=True |
| `segv_planner` | `segv_planner` | Crashed sig=11, collided (0.0m) | Safe stop (12.4m clearance, v=0.0m/s) | planner PID 720917 -> 741397, watchdog=True |
| `cpu_flood` | `cpu_flood` | Stalled ticks=39, dist=0.0m, collided=True | Safe stop (12.04m clearance, v=0.0m/s) | brake prio=14 (PI from planner 14, base 18) & lidar prio=20 (PI from guardian 20) > infotainment prio=10 |
| `rogue_brake` | `rogue_brake` | Stalled ticks=54, dist=0.0m, collided=True | Safe stop (12.04m clearance, v=0.0m/s) | rogue_blocks=1 (EPERM kernel ability) |
| `chaos_storm` | `chaos_storm` | Crashed sig=9, collided (0.0m) | Safe stop (12.23m clearance, v=0.0m/s) | respawns=2 (lidar & planner), rogue_blocks=1 (EPERM), watchdog=True |

## Real Guest `pidin` Snapshot (`pidin -f anWp | grep aegis`)
```text
421890 proc/boot/aegis-guardian                                                                  0  20r
  929810 proc/boot/aegis-brake                                                                   103  14r
  933908 proc/boot/aegis-lidar                                                                   101  14r
  938005 proc/boot/aegis-planner                                                                 102  14r
  938006 proc/boot/aegis-infotainment                                                            200  10r
  938009 proc/boot/aegis-mono                                                                    104  10r
  938009 proc/boot/aegis-mono                                                                    104  10r
```

## Real Guest Process Abilities (`pidin abilities`)
```text
pid name
  421890 proc/boot/aegis-guardian
              pathspace  R---
               priority  R---
         public_channel  RN--
          xprocess_able  R---
      aegis/brake_write  R---
     pid name
  929810 proc/boot/aegis-brake
              pathspace  RN-I
               priority  RN-I  -N(1 - 25)
         public_channel  RN-I
          xprocess_able  RN-I
      aegis/brake_write  R-LI
     pid name
  933908 proc/boot/aegis-lidar
              pathspace  RN-I
               priority  RN-I  -N(1 - 25)
         public_channel  RN-I
          xprocess_able  R---
      aegis/brake_write  R-LI
     pid name
  938005 proc/boot/aegis-planner
              pathspace  R---
               priority  RN-I  -N(1 - 25)
         public_channel  RN--
          xprocess_able  R---
      aegis/brake_write  RNLI
     pid name
  938006 proc/boot/aegis-infotainment
              pathspace  R---
               priority  RN-I  -N(1 - 25)
         public_channel  RN--
          xprocess_able  R---
      aegis/brake_write  R-LI
     pid name
  938009 proc/boot/aegis-mono
              pathspace  R---
               priority  RN-I  -N(1 - 25)
         public_channel  RN--
          xprocess_able  R---
      aegis/brake_write  R-LI
```

## Real Guest `slog2info` Tail
```text
/dev/ser2 pid=421890 ability=91
Dec 05 03:02:49.137          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:02:49.200             aegis_brake.712722                brake*     0  aegis-brake online pid=712722 uid=103 prio=18 ability_id=91 (aegis/brake_write) path=/dev/aegis/actuator
Dec 05 03:02:49.215             aegis_lidar.716820                lidar*     0  aegis-lidar online pid=716820 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 03:02:50.146          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:02:50.235          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 03:02:50.424             aegis_brake.712722                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 03:02:50.523          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:02:50.523          aegis_guardian.421890             guardian      0  [tick=23] FAULT planner pid=720917 signal=11 — isolated (other servers unaffected)
Dec 05 03:02:50.525          aegis_guardian.421890             guardian      0  [tick=23] RESPAWNED planner new_pid=741397 uid=102 (restart #1)
Dec 05 03:02:50.574          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:02:52.993             aegis_brake.765970                brake*     0  aegis-brake online pid=765970 uid=103 prio=18 ability_id=91 (aegis/brake_write) path=/dev/aegis/actuator
Dec 05 03:02:53.006             aegis_lidar.770068                lidar*     0  aegis-lidar online pid=770068 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 03:02:54.019          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: CPU flood (prio 10 infotainment & mono worker)
Dec 05 03:02:56.224      aegis_infotainment.774166         infotainment*     0  aegis-infotainment CPU burst finished acc=23671166588852614185600000000000000000000.00
Dec 05 03:02:57.163             aegis_brake.802834                brake*     0  aegis-brake online pid=802834 uid=103 prio=18 ability_id=91 (aegis/brake_write) path=/dev/aegis/actuator
Dec 05 03:02:57.177             aegis_lidar.806932                lidar*     0  aegis-lidar online pid=806932 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 03:02:57.246          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:02:58.186          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: Rogue DCMD_AEGIS_SET_CMD from uid=200 & mono thread
Dec 05 03:02:58.187             aegis_brake.802834                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=811030 uid=200
Dec 05 03:02:58.187      aegis_infotainment.811030         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 03:02:58.244          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=811030 uid=200 (blocks=1)
Dec 05 03:03:00.706             aegis_brake.843794                brake*     0  aegis-brake online pid=843794 uid=103 prio=18 ability_id=91 (aegis/brake_write) path=/dev/aegis/actuator
Dec 05 03:03:00.720             aegis_lidar.847892                lidar*     0  aegis-lidar online pid=847892 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 03:03:00.787          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:03:01.719          aegis_guardian.421890             guardian      0  [tick=21] CHAOS STORM INJECTED: CPU flood + UID-200 rogue SET_CMD + SIGKILL lidar & mono
Dec 05 03:03:01.720             aegis_brake.843794                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=851990 uid=200
Dec 05 03:03:01.720      aegis_infotainment.851990         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 03:03:01.819             aegis_brake.843794                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 03:03:01.819          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:03:01.819          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:03:01.820          aegis_guardian.421890             guardian      0  [tick=22] FAULT lidar pid=847892 signal=9 — isolated (other servers unaffected)
Dec 05 03:03:01.871             aegis_lidar.876564                lidar*     0  aegis-lidar online pid=876564 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 03:03:01.876          aegis_guardian.421890             guardian      0  [tick=22] RESPAWNED lidar new_pid=876564 uid=101 (restart #1)
Dec 05 03:03:01.876          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=851990 uid=200 (blocks=1)
Dec 05 03:03:02.080          aegis_guardian.421890             guardian      0  [tick=25] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 03:03:02.182             aegis_brake.843794                brake      0  Watchdog pulse tripped tick=26 last_cmd_tick=25
Dec 05 03:03:03.936      aegis_infotainment.851990         infotainment      0  aegis-infotainment CPU burst finished acc=41347673751204712637200000000000000000.00
Dec 05 03:03:04.029          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 03:03:04.030          aegis_guardian.421890             guardian      0  [tick=46] FAULT planner pid=851989 signal=11 — isolated (other servers unaffected)
Dec 05 03:03:04.032          aegis_guardian.421890             guardian      0  [tick=46] RESPAWNED planner new_pid=884757 uid=102 (restart #1)
```

## Capture Checksums (`captures/SHA256SUMS`)
```text
d701362b138692647b87e4df899ae01cc349819be04f181164e6779daac8d8e8  chaos_storm.jsonl
bf32efb57b7a9bbffcdda9d19b51d6089b8ce40b13ebc206d2ec4f1669ad44ee  cpu_flood.jsonl
9d80af2ec45ced9fa20f37212215f347a986be9e9415f908acc0bef34084418b  kill_lidar.jsonl
23462b057b8a6595826168c8e1f12138d1c98cf0b3a3c16750c72c9bae907ce6  rogue_brake.jsonl
17b3100ce9f2cd51b5a8db161eac4b2bbb26c264c2f5887dc57668faa7544961  segv_planner.jsonl
```
