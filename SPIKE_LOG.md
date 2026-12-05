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
crw-rw-rw-  1 root root 3,   1 2026-12-05 02:55 /dev/ser1
crw-rw-rw-  1 root root 3,   2 2026-12-05 02:55 /dev/ser2
#
```

## Scenario Verification Results

| Scenario | Fault Injected | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |
| --- | --- | --- | --- | --- |
| `kill_lidar` | `kill_lidar` | Crashed sig=9, collided (0.0m) | Safe stop (12.23m clearance, v=0.0m/s) | lidar PID 466964 -> 495636, watchdog=True |
| `segv_planner` | `segv_planner` | Crashed sig=11, collided (0.0m) | Safe stop (12.41m clearance, v=0.0m/s) | planner PID 524309 -> 737301, watchdog=True |
| `cpu_flood` | `cpu_flood` | Stalled ticks=39, dist=0.0m, collided=True | Safe stop (12.04m clearance, v=0.0m/s) | brake prio=14 (PI from planner 14, base 18) & lidar prio=20 (PI from guardian 20) > infotainment prio=10 |
| `rogue_brake` | `rogue_brake` | Stalled ticks=54, dist=0.0m, collided=True | Safe stop (12.04m clearance, v=0.0m/s) | rogue_blocks=1 (EPERM kernel ability) |
| `chaos_storm` | `chaos_storm` | Crashed sig=9, collided (0.0m) | Safe stop (12.23m clearance, v=0.0m/s) | respawns=2 (lidar & planner), rogue_blocks=1 (EPERM), watchdog=True |

## Real Guest `pidin` Snapshot (`pidin -f anWp | grep aegis`)
```text
421890 proc/boot/aegis-guardian                                                                  0  20r
  929808 proc/boot/aegis-brake                                                                   103  14r
  933908 proc/boot/aegis-lidar                                                                   101  14r
  938005 proc/boot/aegis-planner                                                                 102  14r
  938006 proc/boot/aegis-infotainment                                                            200  10r
  938009 proc/boot/aegis-mono                                                                    104  10r
  938009 proc/boot/aegis-mono                                                                    104  10r
```

## Real Guest Process Abilities (`pidin abilities`)
```text
pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  R-L-
          xprocess_able  R-L-
      aegis/brake_write  R-L-
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  RN--
          xprocess_able  R-L-
      aegis/brake_write  R-L-
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  --L-
          xprocess_able  --L-
      aegis/brake_write  --L-
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  ----
          xprocess_able  ----
      aegis/brake_write  ----
              pathspace  RN--
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
              pathspace  R---
          xprocess_able  R---
      aegis/brake_write  R---
```

## Real Guest `slog2info` Tail
```text
/dev/ser2 pid=421890 ability=91
Dec 05 02:55:56.452          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:56.452          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:56.552          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:56.552          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:56.552          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:56.650          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:56.651          aegis_guardian.421890             guardian      0  [tick=24] FAULT planner pid=524309 signal=11 — isolated (other servers unaffected)
Dec 05 02:55:56.652          aegis_guardian.421890             guardian      0  [tick=24] RESPAWNED planner new_pid=737301 uid=102 (restart #1)
Dec 05 02:55:56.700          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:57.552          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:55:58.990             aegis_brake.765968                brake*     0  aegis-brake online pid=765968 uid=103 prio=18 ability_id=91 (aegis/brake_write) path=/dev/aegis/actuator
Dec 05 02:55:59.004             aegis_lidar.770068                lidar*     0  aegis-lidar online pid=770068 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 02:56:00.000          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: CPU flood (prio 10 infotainment & mono worker)
Dec 05 02:56:02.204      aegis_infotainment.774166         infotainment*     0  aegis-infotainment CPU burst finished acc=15093405595353778671100000000000000000000.00
Dec 05 02:56:03.143             aegis_brake.802832                brake*     0  aegis-brake online pid=802832 uid=103 prio=18 ability_id=91 (aegis/brake_write) path=/dev/aegis/actuator
Dec 05 02:56:03.157             aegis_lidar.806932                lidar*     0  aegis-lidar online pid=806932 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 02:56:03.233          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:56:04.166          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: Rogue DCMD_AEGIS_SET_CMD from uid=200 & mono thread
Dec 05 02:56:04.166             aegis_brake.802832                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=811030 uid=200
Dec 05 02:56:04.166      aegis_infotainment.811030         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 02:56:04.223          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=811030 uid=200 (blocks=1)
Dec 05 02:56:06.692             aegis_brake.843792                brake*     0  aegis-brake online pid=843792 uid=103 prio=18 ability_id=91 (aegis/brake_write) path=/dev/aegis/actuator
Dec 05 02:56:06.704             aegis_lidar.847892                lidar*     0  aegis-lidar online pid=847892 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 02:56:06.769          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:56:07.708          aegis_guardian.421890             guardian      0  [tick=21] CHAOS STORM INJECTED: CPU flood + UID-200 rogue SET_CMD + SIGKILL lidar & mono
Dec 05 02:56:07.708             aegis_brake.843792                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=851990 uid=200
Dec 05 02:56:07.708      aegis_infotainment.851990         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 02:56:07.800             aegis_brake.843792                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 02:56:07.801          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:56:07.801          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:56:07.801          aegis_guardian.421890             guardian      0  [tick=22] FAULT lidar pid=847892 signal=9 — isolated (other servers unaffected)
Dec 05 02:56:07.822             aegis_lidar.876564                lidar*     0  aegis-lidar online pid=876564 uid=101 prio=16 path=/dev/aegis/lidar
Dec 05 02:56:07.823          aegis_guardian.421890             guardian      0  [tick=22] RESPAWNED lidar new_pid=876564 uid=101 (restart #1)
Dec 05 02:56:07.823          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=851990 uid=200 (blocks=1)
Dec 05 02:56:08.002          aegis_guardian.421890             guardian      0  [tick=25] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 02:56:08.080             aegis_brake.843792                brake      0  Watchdog pulse tripped tick=26 last_cmd_tick=25
Dec 05 02:56:09.924      aegis_infotainment.851990         infotainment      0  aegis-infotainment CPU burst finished acc=1756626966549968913921700000000000000000000000000000000000000000000000000000000.00
Dec 05 02:56:10.000          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:56:10.000          aegis_guardian.421890             guardian      0  [tick=50] FAULT planner pid=851989 signal=11 — isolated (other servers unaffected)
Dec 05 02:56:10.002          aegis_guardian.421890             guardian      0  [tick=50] RESPAWNED planner new_pid=884757 uid=102 (restart #1)
```

## Capture Checksums (`captures/SHA256SUMS`)
```text
ea18e56d2c60d833afe00182a4d6f04e4af999f705f511b45d25706fe41c3455  chaos_storm.jsonl
1b9da6e272e55fc9b268672ba73b8706b1546a5ac6b0ce071759cc9f3a52e8a7  cpu_flood.jsonl
285f7ce6ec5c753b2041bc5727f33962673cfad654bb2c62a331987814b20f6a  kill_lidar.jsonl
e5182321abec48615a4ef151f7d43485eb6dc230ef879aa8dd068617a45d89ea  rogue_brake.jsonl
8fcff645fc897712505a1f59141789683d138e37ca46fd87a5cfc9ad4cc818e6  segv_planner.jsonl
```
