# AegisQNX Verification Spike Log (QNX 8.0 Instrumented Microkernel + 5-ECU EV)

- **Transport selected:** `serial` (`127.0.0.1:9101`, `qconn` forwarded on `:8000`)
- **Target:** Disposable QNX 8.0.0 x86-64 QEMU guest (`procnto-smp-instr` + `tracelogger` + `qconn` + immutable `secpol.bin`)
- **SDP Scheduler Probe Note:** Free QNX Everywhere SDP 8.0 omits `sys/sched_aps.h` and `aps` tooling (`SCHED_APS` add-on), so CPU budget containment uses native QNX 8.0 `SCHED_SPORADIC` (8 ms / 50 ms budget on `aegis-infotainment`) + `_NTO_CHF_FIXED_PRIORITY` (`18f/17f/16f/14f` vs `2s`).
- **Compliance:** Architectural isolation comparison only (Monolithic single-process vs. QNX Microkernel-isolated, both executing C11 on QNX 8.0; zero cross-OS benchmarks per Section 4.6(i)).

## Guest Environment, Immutable Security Policy & Serial Devices
```text
QNX aegis-qnx 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
secpol -Q
policy id:e98c034c (immutable)
crw-rw-rw-  1 25 25 3,   1 2026-12-05 22:21 /dev/ser1
crw-rw-rw-  1 25 25 3,   2 2026-12-05 22:21 /dev/ser2
```

## Scenario Verification Results (JSONL + `.kev` Kernel Traces)

| Scenario | `.kev` Size | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |
| --- | --- | --- | --- | --- |
| `baseline_cruise` | 8521.1 KB | Normal cruise (dist=68.01m) | Normal cruise (dist=68.01m, v=25.73m/s) | Zero faults; steady ACC traction + IPC baseline |
| `kill_lidar` | 1889.2 KB | Crashed sig=9, collided (0.00m) | Safe stop (12.67m clearance, v=0.03m/s) | lidar PID 778261 -> 794645, torque_cut+watchdog=True |
| `segv_planner` | 1841.1 KB | Crashed sig=11, collided (0.00m) | Safe stop (12.67m clearance, v=0.03m/s) | planner PID 819222 -> 831510, torque_cut+watchdog=True |
| `cpu_flood` | 1840.1 KB | Stalled/spoofed vmax=25.59m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | Fixed prio 18>17>16>14 + SCHED_SPORADIC IVI (10->2 budget 8ms/50ms) |
| `rogue_brake` | 1842.1 KB | Stalled/spoofed vmax=25.59m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | brake rogue_blocks=1 (EPERM aegis/brake_write) |
| `rogue_motor` | 1842.0 KB | Stalled/spoofed vmax=30.5m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | motor rogue_blocks=1 (EPERM aegis/motor_write vs mono vmax=30.5m/s) |
| `chaos_storm` | 2124.1 KB | Crashed sig=9, collided (0.00m) | Safe stop (12.76m clearance, v=0.00m/s) | respawns=2, brake=1, motor=1, shm_deny=1, wd=True |

## Real Guest `pidin` Snapshot (`pidin -f antWp | grep aegis`)
```text
528386 proc/boot/aegis-guardian                                                         Dec 05 22:21          0  20r
 1040402 proc/boot/aegis-brake                                                            Dec 05 22:26        103  18f
 1040404 proc/boot/aegis-motor                                                            Dec 05 22:26        105  17f
 1040405 proc/boot/aegis-lidar                                                            Dec 05 22:26        101  16f
 1040406 proc/boot/aegis-planner                                                          Dec 05 22:26        102  14f
 1040407 proc/boot/aegis-infotainment                                                     Dec 05 22:26        200   2s
 1044504 proc/boot/aegis-mono                                                             Dec 05 22:26        104  10f
 1044504 proc/boot/aegis-mono                                                             Dec 05 22:26        104  10f
```

## Real Guest Compiled Security Types (`pidin -f antw_ | grep aegis`)
```text
528386 proc/boot/aegis-guardian                                                         Dec 05 22:21  6.313 aegis_guardian_t
 1040402 proc/boot/aegis-brake                                                            Dec 05 22:26  0.000 aegis_brake_t
 1040404 proc/boot/aegis-motor                                                            Dec 05 22:26  0.000 aegis_motor_t
 1040405 proc/boot/aegis-lidar                                                            Dec 05 22:26  0.000 aegis_lidar_t
 1040406 proc/boot/aegis-planner                                                          Dec 05 22:26  0.000 aegis_planner_t
 1040407 proc/boot/aegis-infotainment                                                     Dec 05 22:26  0.000 aegis_ivi_t
 1044504 proc/boot/aegis-mono                                                             Dec 05 22:26  0.000 aegis_mono_t
```

## Real Guest Process Abilities (`pidin abilities`)
```text
pid name
  528386 proc/boot/aegis-guardian
              pathspace  R-LI
               priority  R-LI  R-(1 - 20)
         public_channel  R-LI
          xprocess_able  --LI
      aegis/brake_write  R-LI
      aegis/motor_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
     aegis/motor_status  R-LI
 1040402 proc/boot/aegis-brake
              pathspace  RNLI
               priority  RNLI  R-(1 - 18), -N(1 - 18)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  --LI
      aegis/motor_write  RNLI
      aegis/lidar_write  --LI
       aegis/lidar_read  --LI
  aegis/actuator_status  RNLI
     aegis/motor_status  --LI
 1040404 proc/boot/aegis-motor
              pathspace  RNLI
               priority  RNLI  R-(1 - 17), -N(1 - 17)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  --LI
      aegis/motor_write  --LI
      aegis/lidar_write  --LI
       aegis/lidar_read  --LI
  aegis/actuator_status  --LI
     aegis/motor_status  RNLI
 1040405 proc/boot/aegis-lidar
              pathspace  RNLI
               priority  RNLI  R-(1 - 16), -N(1 - 16)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  --LI
      aegis/motor_write  --LI
      aegis/lidar_write  RNLI
       aegis/lidar_read  RNLI
  aegis/actuator_status  --LI
     aegis/motor_status  --LI
 1040406 proc/boot/aegis-planner
              pathspace  --LI
               priority  RNLI  R-(1 - 14), -N(1 - 14)
         public_channel  --LI
          xprocess_able  --LI
      aegis/brake_write  RNLI
      aegis/motor_write  RNLI
      aegis/lidar_write  --LI
       aegis/lidar_read  RNLI
  aegis/actuator_status  --LI
     aegis/motor_status  --LI
 1040407 proc/boot/aegis-infotainment
              pathspace  --LI
               priority  RNLI  R-(1 - 10), -N(1 - 10)
         public_channel  --LI
          xprocess_able  --LI
      aegis/brake_write  --LI
      aegis/motor_write  --LI
      aegis/lidar_write  --LI
       aegis/lidar_read  --LI
  aegis/actuator_status  --LI
     aegis/motor_status  --LI
 1044504 proc/boot/aegis-mono
              pathspace  --LI
               priority  RNLI  R-(1 - 10), -N(1 - 10)
         public_channel  --LI
          xprocess_able  --LI
      aegis/brake_write  --LI
      aegis/motor_write  --LI
      aegis/lidar_write  --LI
       aegis/lidar_read  --LI
  aegis/actuator_status  --LI
     aegis/motor_status  --LI
```

## Real Guest `slog2info` Tail
```text
Dec 05 22:25:11.053      aegis_infotainment.917527         infotainment*     0  aegis-infotainment armed SCHED_SPORADIC (hi=10 -> lo=2, budget=8ms/50ms)
Dec 05 22:25:11.097          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=888856)
Dec 05 22:25:12.170          aegis_guardian.528386             guardian      0  [tick=21] CHAOS INJECTED: Rogue DCMD_AEGIS_SET_TORQUE (+350 N*m) from uid=200 & mono thread
Dec 05 22:25:12.171             aegis_motor.917524                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=917527 uid=200
Dec 05 22:25:12.171      aegis_infotainment.917527         infotainment      0  aegis-infotainment uid=200 DCMD_AEGIS_SET_TORQUE (+350Nm) rogue attempt rc=1 (Operation not permitted)
Dec 05 22:25:12.215          aegis_guardian.528386             guardian      0  [tick=22] EPERM kernel ability 'aegis/motor_write' denied pid=917527 uid=200 (blocks=1)
Dec 05 22:25:12.909          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=921625)
Dec 05 22:25:41.009             aegis_brake.950290                brake*     0  aegis-brake online pid=950290 uid=103 prio=18 brake_able=91 status_able=95 path=/dev/aegis/actuator
Dec 05 22:25:41.024             aegis_motor.950292                motor*     0  aegis-motor online pid=950292 uid=105 prio=17 write_able=92 status_able=96 path=/dev/aegis/motor
Dec 05 22:25:41.029          aegis_guardian.528386             guardian      0  [tick=0] STARTED motor pid=950292 uid=105 prio=17
Dec 05 22:25:41.038             aegis_lidar.950293                lidar*     0  aegis-lidar online pid=950293 uid=101 prio=16 shm_rays=180 shm_bytes=1480 path=/dev/aegis/lidar
Dec 05 22:25:41.047             aegis_lidar.950293                lidar      0  shm_create_handle scoped handle=0xa to pid=950294 (180 rays, 1480B)
Dec 05 22:25:41.048           aegis_planner.950294              planner*     0  aegis-planner opened zero-copy shm_handle=0xa (180 rays)
Dec 05 22:25:41.078      aegis_infotainment.950295         infotainment*     0  aegis-infotainment armed SCHED_SPORADIC (hi=10 -> lo=2, budget=8ms/50ms)
Dec 05 22:25:41.125          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=921624)
Dec 05 22:25:42.262          aegis_guardian.528386             guardian      0  [tick=21] CHAOS STORM INJECTED: CPU flood (SCHED_SPORADIC) + UID-200 brake/motor spoofs + SHM hijack + SIGKILL lidar & mono
Dec 05 22:25:42.263             aegis_lidar.950293                lidar      0  shm_create_handle scoped handle=0xb to pid=950294 (180 rays, 1480B)
Dec 05 22:25:42.264      aegis_infotainment.950295         infotainment      0  aegis-infotainment uid=200 shm_open_handle(0xb) KERNEL DENIED errno=3 (No such process)
Dec 05 22:25:42.267          aegis_guardian.528386             guardian      0  [tick=21] KERNEL SHM DENY: aegis-infotainment (uid=200) shm_open_handle() blocked errno=3 (No such process)
Dec 05 22:25:42.275             aegis_brake.950290                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=950295 uid=200
Dec 05 22:25:42.275      aegis_infotainment.950295         infotainment      0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 22:25:42.276             aegis_motor.950292                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=950295 uid=200
Dec 05 22:25:42.276      aegis_infotainment.950295         infotainment      0  aegis-infotainment uid=200 DCMD_AEGIS_SET_TORQUE (+350Nm) rogue attempt rc=1 (Operation not permitted)
Dec 05 22:25:42.348             aegis_motor.950292                motor      0  Motor watchdog torque-cut tick=22 last_cmd_tick=21
Dec 05 22:25:42.384             aegis_brake.950290                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 22:25:42.385          aegis_guardian.528386             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=950295 uid=200 (blocks=1)
Dec 05 22:25:42.385          aegis_guardian.528386             guardian      0  [tick=22] EPERM kernel ability 'aegis/motor_write' denied pid=950295 uid=200 (blocks=1)
Dec 05 22:25:42.389          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=950293)
Dec 05 22:25:42.389          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=954392)
Dec 05 22:25:42.389          aegis_guardian.528386             guardian      0  [tick=22] FAULT lidar pid=950293 signal=9 — isolated (other servers unaffected)
Dec 05 22:25:42.401             aegis_lidar.966677                lidar*     0  aegis-lidar online pid=966677 uid=101 prio=16 shm_rays=180 shm_bytes=1480 path=/dev/aegis/lidar
Dec 05 22:25:42.402             aegis_lidar.966677                lidar      0  shm_create_handle scoped handle=0xc to pid=950294 (180 rays, 1480B)
Dec 05 22:25:42.402           aegis_planner.950294              planner      0  aegis-planner opened zero-copy shm_handle=0xc (180 rays)
Dec 05 22:25:42.405          aegis_guardian.528386             guardian      0  [tick=22] RESPAWNED lidar new_pid=966677 uid=101 (restart #1)
Dec 05 22:25:42.596          aegis_guardian.528386             guardian      0  [tick=25] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 22:25:42.677             aegis_motor.950292                motor      0  Motor watchdog torque-cut tick=26 last_cmd_tick=25
Dec 05 22:25:42.713             aegis_brake.950290                brake      0  Watchdog pulse tripped tick=26 last_cmd_tick=25
Dec 05 22:25:42.717          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=950294)
Dec 05 22:25:42.717          aegis_guardian.528386             guardian      0  [tick=26] FAULT planner pid=950294 signal=11 — isolated (other servers unaffected)
Dec 05 22:25:42.720          aegis_guardian.528386             guardian      0  [tick=26] RESPAWNED planner new_pid=970774 uid=102 (restart #1)
Dec 05 22:25:42.736             aegis_lidar.966677                lidar      0  shm_create_handle scoped handle=0xd to pid=970774 (180 rays, 1480B)
Dec 05 22:25:42.736           aegis_planner.970774              planner*     0  aegis-planner opened zero-copy shm_handle=0xd (180 rays)
Dec 05 22:25:43.192          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=954393)
Dec 05 22:25:44.477      aegis_infotainment.950295         infotainment      0  aegis-infotainment CPU burst finished acc=102844901177636219606900000000000000000000000000000000.00
Dec 05 22:26:16.832             aegis_brake.995346                brake*     0  aegis-brake online pid=995346 uid=103 prio=18 brake_able=91 status_able=95 path=/dev/aegis/actuator
Dec 05 22:26:16.840             aegis_motor.995348                motor*     0  aegis-motor online pid=995348 uid=105 prio=17 write_able=92 status_able=96 path=/dev/aegis/motor
Dec 05 22:26:16.841          aegis_guardian.528386             guardian      0  [tick=0] STARTED motor pid=995348 uid=105 prio=17
Dec 05 22:26:16.848             aegis_lidar.995349                lidar*     0  aegis-lidar online pid=995349 uid=101 prio=16 shm_rays=180 shm_bytes=1480 path=/dev/aegis/lidar
Dec 05 22:26:16.856             aegis_lidar.995349                lidar      0  shm_create_handle scoped handle=0xe to pid=995350 (180 rays, 1480B)
Dec 05 22:26:16.856           aegis_planner.995350              planner*     0  aegis-planner opened zero-copy shm_handle=0xe (180 rays)
Dec 05 22:26:16.877      aegis_infotainment.995351         infotainment*     0  aegis-infotainment armed SCHED_SPORADIC (hi=10 -> lo=2, budget=8ms/50ms)
Dec 05 22:26:16.921             aegis_motor.995348                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=995351 uid=200
Dec 05 22:26:16.921      aegis_infotainment.995351         infotainment      0  aegis-infotainment uid=200 crafted devctl dcmd=0x80280508 target=/dev/aegis/motor err=1 (Operation not permitted)
Dec 05 22:26:16.924          aegis_guardian.528386             guardian      0  [tick=0] PACKET CRAFTER: uid=200 sent DCMD_AEGIS_SET_TORQUE (350.0 N*m) -> /dev/aegis/motor err=1
Dec 05 22:26:16.968          aegis_guardian.528386             guardian      0  [tick=2] EPERM kernel ability 'aegis/motor_write' denied pid=995351 uid=200 (blocks=1)
```

## Capture Checksums (`captures/SHA256SUMS`)
```text
bf65726264520fd58e52e93f6a5d6719e0d64d4af02c662a91490fcb7c4d7d87  baseline_cruise.jsonl
990cfced33074260993949685300a08069d0464e3bb841775f9dd5325bf4a821  baseline_cruise.kev
a3ea3c0d1c08f3e8916dd4fa9ae6c4add55a6334c951c7300f622d714338fd16  chaos_storm.jsonl
84aafb5e0d2cd77ea19eea147de269d9bc6f024247ebdfd42a1f4187e6b15680  chaos_storm.kev
7765a39c029ecd2f2948674978a5e26003d16473038f9179be386f6224b15e7b  cpu_flood.jsonl
a25a3d0e2abf00b84207e2accd689be03f5657c1dc11bdb0ff9a9ebcba275fbf  cpu_flood.kev
0243552997556fe435c6949851bc0552b24c839a1db5d5fab766a3adf0c83907  kill_lidar.jsonl
ba50303bab9e48ec45019c670e1420f6c609886f991e91f40a29026b5b2cb2f3  kill_lidar.kev
424e95855d07a2db3cd2f3dd3da85bf9d06d8c0b4c35d6a1d9a873d39a8f7e61  rogue_brake.jsonl
8349d55871021ec92b651f0827aac90eff05133900557b1e9298058bd86afffe  rogue_brake.kev
7c9df1610fb48e52e647f65ecb3106e029efaf43f86a4f98d790cccb859eddbf  rogue_motor.jsonl
950486ce5a586b2f2451fa3266e2b82fd11f5dea458b4ae7b408ea3ef39f2464  rogue_motor.kev
0a7db2db6ab8c93dfdfadc227ab9e96fd3e5525a546d3380f68dd23e2f357eaf  segv_planner.jsonl
8a0f60c07ddd6141f36d61093dbd92d305131f83df092d03e1d741c1cd59a298  segv_planner.kev
```
