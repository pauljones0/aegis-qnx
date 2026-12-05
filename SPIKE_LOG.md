# AegisQNX Stage 1 Acceptance Spike Log

- **Transport selected:** `serial` (`127.0.0.1:9101`)
- **Target:** Disposable QNX 8.0.0 x86-64 QEMU guest (zero hardware spend)
- **Compliance:** Architectural comparison only (Monolithic single-process vs. QNX Microkernel-isolated, both executing C11 on QNX 8.0; zero OS benchmarks per Section 4.6(i)).

## Guest Environment & Serial Devices
```text
QNX aegis-qnx 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
crw-rw-rw-  1 root root 3,   1 2026-12-05 03:47 /dev/ser1
crw-rw-rw-  1 root root 3,   2 2026-12-05 03:47 /dev/ser2
```

## Scenario Verification Results

| Scenario | Fault Injected | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |
| --- | --- | --- | --- | --- |
| `kill_lidar` | `kill_lidar` | Crashed sig=9, collided (0.00m) | Safe stop (12.23m clearance, v=0.00m/s) | lidar PID 466964 -> 495636, watchdog=True |
| `segv_planner` | `segv_planner` | Crashed sig=11, collided (0.00m) | Safe stop (12.23m clearance, v=0.00m/s) | planner PID 708629 -> 745493, watchdog=True |
| `cpu_flood` | `cpu_flood` | Stalled ticks=39, dist=0.00m, collided=True | Safe stop (12.04m clearance, v=0.00m/s) | _NTO_CHF_FIXED_PRIORITY brake=18, lidar=16, planner=14 > infotainment=10 (locked 1-10) |
| `rogue_brake` | `rogue_brake` | Stalled ticks=54, dist=0.00m, collided=True | Safe stop (12.04m clearance, v=0.00m/s) | rogue_blocks=1 (EPERM kernel ability) |
| `chaos_storm` | `chaos_storm` | Crashed sig=9, collided (0.00m) | Safe stop (12.23m clearance, v=0.00m/s) | respawns=2 (lidar & planner), rogue_blocks=1 (EPERM), watchdog=True |

## Real Guest `pidin` Snapshot (`pidin -f antWp | grep aegis`)
```text
421890 proc/boot/aegis-guardian                                                         Dec 05 03:47          0  20r
  929808 proc/boot/aegis-brake                                                            Dec 05 03:48        103  18r
  933908 proc/boot/aegis-lidar                                                            Dec 05 03:48        101  16r
  938005 proc/boot/aegis-planner                                                          Dec 05 03:48        102  14r
  938006 proc/boot/aegis-infotainment                                                     Dec 05 03:48        200  10r
  938007 proc/boot/aegis-mono                                                             Dec 05 03:48        104  10r
  938007 proc/boot/aegis-mono                                                             Dec 05 03:48        104  10r
```

## Real Guest Process Abilities (`pidin abilities`)
```text
pid name
  421890 proc/boot/aegis-guardian
           spawn_setuid  R---
              pathspace  R---
               priority  R---
         public_channel  RN--
          xprocess_able  R---
      aegis/brake_write  R---
      aegis/lidar_write  R---
       aegis/lidar_read  R---
  aegis/actuator_status  R---
  929808 proc/boot/aegis-brake
           spawn_setuid  R---
              pathspace  RNLI
               priority  RNLI  -N(1 - 18)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
  933908 proc/boot/aegis-lidar
           spawn_setuid  R---
              pathspace  RNLI
               priority  RNLI  -N(1 - 16)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
  938005 proc/boot/aegis-planner
           spawn_setuid  R---
              pathspace  R-LI
               priority  RNLI  -N(1 - 14)
         public_channel  RN--
          xprocess_able  R-LI
      aegis/brake_write  RNLI
      aegis/lidar_write  R-LI
       aegis/lidar_read  RNLI
  aegis/actuator_status  R-LI
  938006 proc/boot/aegis-infotainment
           spawn_setuid  R---
              pathspace  R-LI
               priority  RNLI  -N(1 - 10)
         public_channel  RN--
          xprocess_able  R-LI
      aegis/brake_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
  938007 proc/boot/aegis-mono
           spawn_setuid  R---
              pathspace  R-LI
               priority  RNLI  -N(1 - 10)
         public_channel  RN--
          xprocess_able  R-LI
      aegis/brake_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
```

## Real Guest `slog2info` Tail
```text
Dec 05 03:48:00.764          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=659481)
Dec 05 03:48:00.764          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=659482)
Dec 05 03:48:00.808          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=659483)
Dec 05 03:48:01.694          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 03:48:01.773             aegis_brake.700432                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 03:48:01.774          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=708629)
Dec 05 03:48:01.774          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=708631)
Dec 05 03:48:01.774          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=659484)
Dec 05 03:48:01.774          aegis_guardian.421890             guardian      0  [tick=22] FAULT planner pid=708629 signal=11 — isolated (other servers unaffected)
Dec 05 03:48:01.776          aegis_guardian.421890             guardian      0  [tick=22] RESPAWNED planner new_pid=745493 uid=102 (restart #1)
Dec 05 03:48:04.181             aegis_brake.765968                brake*     0  aegis-brake online pid=765968 uid=103 prio=18 brake_able=91 status_able=94 path=/dev/aegis/actuator
Dec 05 03:48:04.194             aegis_lidar.770068                lidar*     0  aegis-lidar online pid=770068 uid=101 prio=16 write_able=92 read_able=93 path=/dev/aegis/lidar
Dec 05 03:48:05.201          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: CPU flood (prio 10 infotainment & mono worker)
Dec 05 03:48:07.402      aegis_infotainment.774166         infotainment*     0  aegis-infotainment CPU burst finished acc=9623982477193833633500000000000000000000.00
Dec 05 03:48:08.321             aegis_brake.802832                brake*     0  aegis-brake online pid=802832 uid=103 prio=18 brake_able=91 status_able=94 path=/dev/aegis/actuator
Dec 05 03:48:08.334             aegis_lidar.806932                lidar*     0  aegis-lidar online pid=806932 uid=101 prio=16 write_able=92 read_able=93 path=/dev/aegis/lidar
Dec 05 03:48:08.399          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=774167)
Dec 05 03:48:09.345          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: Rogue DCMD_AEGIS_SET_CMD from uid=200 & mono thread
Dec 05 03:48:09.346             aegis_brake.802832                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=811030 uid=200
Dec 05 03:48:09.346      aegis_infotainment.811030         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 03:48:09.391          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=811030 uid=200 (blocks=1)
Dec 05 03:48:11.962             aegis_brake.843792                brake*     0  aegis-brake online pid=843792 uid=103 prio=18 brake_able=91 status_able=94 path=/dev/aegis/actuator
Dec 05 03:48:11.974             aegis_lidar.847892                lidar*     0  aegis-lidar online pid=847892 uid=101 prio=16 write_able=92 read_able=93 path=/dev/aegis/lidar
Dec 05 03:48:12.039          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=819223)
Dec 05 03:48:12.969          aegis_guardian.421890             guardian      0  [tick=21] CHAOS STORM INJECTED: CPU flood + UID-200 rogue SET_CMD + SIGKILL lidar & mono
Dec 05 03:48:12.972             aegis_brake.843792                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=851990 uid=200
Dec 05 03:48:12.972      aegis_infotainment.851990         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 03:48:13.048             aegis_brake.843792                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 03:48:13.048          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=851990 uid=200 (blocks=1)
Dec 05 03:48:13.049          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=847892)
Dec 05 03:48:13.049          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=860183)
Dec 05 03:48:13.049          aegis_guardian.421890             guardian      0  [tick=22] FAULT lidar pid=847892 signal=9 — isolated (other servers unaffected)
Dec 05 03:48:13.084             aegis_lidar.876564                lidar*     0  aegis-lidar online pid=876564 uid=101 prio=16 write_able=92 read_able=93 path=/dev/aegis/lidar
Dec 05 03:48:13.087          aegis_guardian.421890             guardian      0  [tick=22] RESPAWNED lidar new_pid=876564 uid=101 (restart #1)
Dec 05 03:48:13.264          aegis_guardian.421890             guardian      0  [tick=25] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 03:48:13.343             aegis_brake.843792                brake      0  Watchdog pulse tripped tick=26 last_cmd_tick=25
Dec 05 03:48:13.344          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=851989)
Dec 05 03:48:13.344          aegis_guardian.421890             guardian      0  [tick=26] FAULT planner pid=851989 signal=11 — isolated (other servers unaffected)
Dec 05 03:48:13.346          aegis_guardian.421890             guardian      0  [tick=26] RESPAWNED planner new_pid=884757 uid=102 (restart #1)
Dec 05 03:48:15.175      aegis_infotainment.851990         infotainment      0  aegis-infotainment CPU burst finished acc=48371523482253461502520000000000000000000000000000000000000000000000000000.00
```

## Capture Checksums (`captures/SHA256SUMS`)
```text
39c3fd996be66deec8acecc51eb6caa8bd7f9d79fbc62f54a69a7503a3ed03b6  chaos_storm.jsonl
cec44ca63855f3e03aaf926970e786d3f5090e88efb7c4a4aafb021095e4f164  cpu_flood.jsonl
feb58007f1c7f09a2e4efa7695aea3705b17c8e7c05c313828bf96d1ccb0248d  kill_lidar.jsonl
c132e1a64bcae8b872e09b8ade305da6645e64d53b12d1a9e114302ec18e8aae  rogue_brake.jsonl
a2106d720b73c891048ac10138d75fdab8c942f60883e365d4e7c9152e63b787  segv_planner.jsonl
```
