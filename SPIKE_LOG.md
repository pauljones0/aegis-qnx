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
crw-rw-rw-  1 25 25 3,   1 2026-12-05 02:09 /dev/ser1
crw-rw-rw-  1 25 25 3,   2 2026-12-05 02:09 /dev/ser2
#
```

## Scenario Verification Results

| Scenario | Fault Injected | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |
| --- | --- | --- | --- | --- |
| `kill_lidar` | `kill_lidar` | Crashed sig=9, collided (0.0m) | Safe stop (12.22m clearance, v=0.0m/s) | lidar PID 684053 -> 712725, watchdog=True |
| `segv_planner` | `segv_planner` | Crashed sig=11, collided (0.0m) | Safe stop (12.4m clearance, v=0.0m/s) | planner PID 942102 -> 962582, watchdog=True |
| `cpu_flood` | `cpu_flood` | Stalled ticks=36, dist=0.0m, collided=True | Safe stop (12.04m clearance, v=0.0m/s) | brake prio=20 (base 18 + MsgSend PI) vs infotainment prio=10 |
| `rogue_brake` | `rogue_brake` | Stalled ticks=54, dist=0.0m, collided=True | Safe stop (12.04m clearance, v=0.0m/s) | rogue_blocks=1 (EPERM) |

## Real Guest `pidin` Snapshot (`pidin -f an_p | grep aegis`)
```text
ev=/dev/ser2 pid=638978
pidin -f an_p | grep aegis
  638978 proc/boot/aegis-guardian                                                         console_t         20r 
 1019923 proc/boot/aegis-brake                                                            console_t         20r 
 1024021 proc/boot/aegis-lidar                                                            console_t         14r 
 1028118 proc/boot/aegis-planner                                                          console_t         14r 
 1028119 proc/boot/aegis-infotainment                                                     console_t         10r 
 1040408 proc/boot/aegis-mono                                                             console_t          9r 
#
```

## Real Guest `slog2info` Tail
```text
slog2info | grep -E 'aegis-|EPERM|Watchdog|CHAOS|FAULT|RESPAWNED|PROCMGR' | tail -n 30
Dec 05 02:09:07.900             aegis_lidar.938005                lidar*     0  aegis-lidar online pid=938005 prio=16 path=/dev/aegis/lidar
Dec 05 02:09:07.962          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:07.962          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:07.962          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:07.962          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:09.006          aegis_guardian.638978             guardian      0  [tick=21] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 02:09:09.141          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:09.141          aegis_guardian.638978             guardian      0  [tick=23] FAULT planner pid=942102 signal=11 — isolated (other servers unaffected)
Dec 05 02:09:09.164             aegis_brake.933907                brake      0  Watchdog hold tripped tick=23 last_cmd_tick=21
Dec 05 02:09:09.228          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:09.364          aegis_guardian.638978             guardian      0  [tick=26] RESPAWNED planner new_pid=962582 (restart #1)
Dec 05 02:09:11.814             aegis_brake.983059                brake*     0  aegis-brake online pid=983059 prio=18 path=/dev/aegis/actuator
Dec 05 02:09:11.826             aegis_lidar.987157                lidar*     0  aegis-lidar online pid=987157 prio=16 path=/dev/aegis/lidar
Dec 05 02:09:11.881          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:11.881          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:11.881          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:11.881          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:12.943          aegis_guardian.638978             guardian      0  [tick=21] CHAOS INJECTED: CPU flood (prio 10 infotainment)
Dec 05 02:09:15.144      aegis_infotainment.991255         infotainment*     0  aegis-infotainment CPU burst finished acc=684651505390971525144920000000000000000000000000000000000000000000000000000.00
Dec 05 02:09:16.287            aegis_brake.1019923                brake*     0  aegis-brake online pid=1019923 prio=18 path=/dev/aegis/actuator
Dec 05 02:09:16.300            aegis_lidar.1024021                lidar*     0  aegis-lidar online pid=1024021 prio=16 path=/dev/aegis/lidar
Dec 05 02:09:16.372          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:16.372          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:16.372          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:16.372          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:16.372          aegis_guardian.638978             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (value=0)
Dec 05 02:09:17.423          aegis_guardian.638978             guardian      0  [tick=21] CHAOS INJECTED: Rogue brake release from uid=200 & mono plugin
Dec 05 02:09:17.424            aegis_brake.1019923                brake      0  EPERM blocked rogue actuator command from pid=1028119 uid=200
Dec 05 02:09:17.424     aegis_infotainment.1028119         infotainment*     0  aegis-infotainment rogue brake release rc=1 errno=4
Dec 05 02:09:17.490          aegis_guardian.638978             guardian      0  [tick=22] EPERM BLOCKED rogue brake release from uid=200 (total_blocks=1)
#
```

## Capture Checksums (`captures/SHA256SUMS`)
```text
49039c2c7a318921e56e7816ea069f8d67011ecbe84c2161c118aad7f4f74405  cpu_flood.jsonl
02723b1e1209b3106ecd69513f9c73fc13a21f7debfeec2eb98015ba8ffaafff  kill_lidar.jsonl
d8bab3484462fd0728cc88be4a55e1611c2b7810905b2d3af2a6a8632d28f90b  rogue_brake.jsonl
fc007f5b563e36ce1086cfa93c511fc72bc98cccb49ba804db8b6c41bbcbceb3  segv_planner.jsonl
```
