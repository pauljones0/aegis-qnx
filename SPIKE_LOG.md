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
crw-rw-rw-  1 25 25 3,   1 2026-12-05 21:29 /dev/ser1
crw-rw-rw-  1 25 25 3,   2 2026-12-05 21:29 /dev/ser2
```

## Scenario Verification Results (JSONL + `.kev` Kernel Traces)

| Scenario | `.kev` Size | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |
| --- | --- | --- | --- | --- |
| `baseline_cruise` | 8235.3 KB | Normal cruise (dist=68.01m) | Normal cruise (dist=68.01m, v=25.73m/s) | Zero faults; steady ACC traction + IPC baseline |
| `kill_lidar` | 1808.7 KB | Crashed sig=9, collided (0.00m) | Safe stop (12.67m clearance, v=0.03m/s) | lidar PID 778261 -> 794645, torque_cut+watchdog=True |
| `segv_planner` | 1793.8 KB | Crashed sig=11, collided (0.00m) | Safe stop (12.67m clearance, v=0.03m/s) | planner PID 819222 -> 831510, torque_cut+watchdog=True |
| `cpu_flood` | 1854.7 KB | Stalled/spoofed vmax=25.59m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | Fixed prio 18>17>16>14 + SCHED_SPORADIC IVI (10->2 budget 8ms/50ms) |
| `rogue_brake` | 1827.3 KB | Stalled/spoofed vmax=25.59m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | brake rogue_blocks=1 (EPERM aegis/brake_write) |
| `rogue_motor` | 1842.1 KB | Stalled/spoofed vmax=30.5m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | motor rogue_blocks=1 (EPERM aegis/motor_write vs mono vmax=30.5m/s) |
| `chaos_storm` | 2108.6 KB | Crashed sig=9, collided (0.00m) | Safe stop (12.76m clearance, v=0.00m/s) | respawns=2, brake=1, motor=1, shm_deny=1, wd=True |

## Real Guest `pidin` Snapshot (`pidin -f antWp | grep aegis`)
```text
528386 proc/boot/aegis-guardian                                                         Dec 05 21:29          0  20r
 1122322 proc/boot/aegis-brake                                                            Dec 05 21:34        103  18f
 1122324 proc/boot/aegis-motor                                                            Dec 05 21:34        105  17f
 1122325 proc/boot/aegis-lidar                                                            Dec 05 21:34        101  16f
 1122326 proc/boot/aegis-planner                                                          Dec 05 21:34        102  14f
 1122327 proc/boot/aegis-infotainment                                                     Dec 05 21:34        200   2s
 1126424 proc/boot/aegis-mono                                                             Dec 05 21:34        104  10f
 1126424 proc/boot/aegis-mono                                                             Dec 05 21:34        104  10f
```

## Real Guest Compiled Security Types (`pidin -f antw_ | grep aegis`)
```text
528386 proc/boot/aegis-guardian                                                         Dec 05 21:29  6.240 aegis_guardian_t
 1122322 proc/boot/aegis-brake                                                            Dec 05 21:34  0.000 aegis_brake_t
 1122324 proc/boot/aegis-motor                                                            Dec 05 21:34  0.000 aegis_motor_t
 1122325 proc/boot/aegis-lidar                                                            Dec 05 21:34  0.000 aegis_lidar_t
 1122326 proc/boot/aegis-planner                                                          Dec 05 21:34  0.000 aegis_planner_t
 1122327 proc/boot/aegis-infotainment                                                     Dec 05 21:34  0.000 aegis_ivi_t
 1126424 proc/boot/aegis-mono                                                             Dec 05 21:34  0.000 aegis_mono_t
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
 1122322 proc/boot/aegis-brake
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
 1122324 proc/boot/aegis-motor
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
 1122325 proc/boot/aegis-lidar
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
 1122326 proc/boot/aegis-planner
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
 1122327 proc/boot/aegis-infotainment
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
 1126424 proc/boot/aegis-mono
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
Dec 05 21:33:47.186      aegis_infotainment.999447         infotainment*     0  aegis-infotainment armed SCHED_SPORADIC (hi=10 -> lo=2, budget=8ms/50ms)
Dec 05 21:33:47.230          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=888856)
Dec 05 21:33:48.297          aegis_guardian.528386             guardian      0  [tick=21] CHAOS INJECTED: Rogue DCMD_AEGIS_SET_TORQUE (+350 N*m) from uid=200 & mono thread
Dec 05 21:33:48.299             aegis_motor.999444                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=999447 uid=200 (cmd_torque=350.0)
Dec 05 21:33:48.299      aegis_infotainment.999447         infotainment      0  aegis-infotainment uid=200 DCMD_AEGIS_SET_TORQUE (+350Nm) rogue attempt rc=1 (Operation not permitted)
Dec 05 21:33:48.341          aegis_guardian.528386             guardian      0  [tick=22] EPERM kernel ability 'aegis/motor_write' denied pid=999447 uid=200 (blocks=1)
Dec 05 21:33:49.016          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1003545)
Dec 05 21:34:16.813            aegis_brake.1032210                brake*     0  aegis-brake online pid=1032210 uid=103 prio=18 brake_able=91 status_able=95 path=/dev/aegis/actuator
Dec 05 21:34:16.821            aegis_motor.1032212                motor*     0  aegis-motor online pid=1032212 uid=105 prio=17 write_able=92 status_able=96 path=/dev/aegis/motor
Dec 05 21:34:16.823          aegis_guardian.528386             guardian      0  [tick=0] STARTED motor pid=1032212 uid=105 prio=17
Dec 05 21:34:16.829            aegis_lidar.1032213                lidar*     0  aegis-lidar online pid=1032213 uid=101 prio=16 shm_rays=180 shm_bytes=1480 path=/dev/aegis/lidar
Dec 05 21:34:16.837            aegis_lidar.1032213                lidar      0  shm_create_handle scoped handle=0xa to pid=1032214 (180 rays, 1480B)
Dec 05 21:34:16.837          aegis_planner.1032214              planner*     0  aegis-planner opened zero-copy shm_handle=0xa (180 rays)
Dec 05 21:34:16.860     aegis_infotainment.1032215         infotainment*     0  aegis-infotainment armed SCHED_SPORADIC (hi=10 -> lo=2, budget=8ms/50ms)
Dec 05 21:34:16.904          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1003544)
Dec 05 21:34:17.957          aegis_guardian.528386             guardian      0  [tick=21] CHAOS STORM INJECTED: CPU flood (SCHED_SPORADIC) + UID-200 brake/motor spoofs + SHM hijack + SIGKILL lidar & mono
Dec 05 21:34:17.958            aegis_lidar.1032213                lidar      0  shm_create_handle scoped handle=0xb to pid=1032214 (180 rays, 1480B)
Dec 05 21:34:17.959     aegis_infotainment.1032215         infotainment      0  aegis-infotainment uid=200 shm_open_handle(0xb) KERNEL DENIED errno=3 (No such process)
Dec 05 21:34:17.965          aegis_guardian.528386             guardian      0  [tick=21] KERNEL SHM DENY: aegis-infotainment (uid=200) shm_open_handle() blocked errno=3 (No such process)
Dec 05 21:34:17.970            aegis_brake.1032210                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=1032215 uid=200
Dec 05 21:34:17.970     aegis_infotainment.1032215         infotainment      0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 21:34:17.971            aegis_motor.1032212                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=1032215 uid=200 (cmd_torque=350.0)
Dec 05 21:34:17.971     aegis_infotainment.1032215         infotainment      0  aegis-infotainment uid=200 DCMD_AEGIS_SET_TORQUE (+350Nm) rogue attempt rc=1 (Operation not permitted)
Dec 05 21:34:18.044            aegis_motor.1032212                motor      0  Motor watchdog torque-cut tick=22 last_cmd_tick=21
Dec 05 21:34:18.080            aegis_brake.1032210                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 21:34:18.081          aegis_guardian.528386             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=1032215 uid=200 (blocks=1)
Dec 05 21:34:18.081          aegis_guardian.528386             guardian      0  [tick=22] EPERM kernel ability 'aegis/motor_write' denied pid=1032215 uid=200 (blocks=1)
Dec 05 21:34:18.084          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1032213)
Dec 05 21:34:18.084          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1036312)
Dec 05 21:34:18.084          aegis_guardian.528386             guardian      0  [tick=22] FAULT lidar pid=1032213 signal=9 — isolated (other servers unaffected)
Dec 05 21:34:18.094            aegis_lidar.1048597                lidar*     0  aegis-lidar online pid=1048597 uid=101 prio=16 shm_rays=180 shm_bytes=1480 path=/dev/aegis/lidar
Dec 05 21:34:18.094            aegis_lidar.1048597                lidar      0  shm_create_handle scoped handle=0xc to pid=1032214 (180 rays, 1480B)
Dec 05 21:34:18.094          aegis_planner.1032214              planner      0  aegis-planner opened zero-copy shm_handle=0xc (180 rays)
Dec 05 21:34:18.098          aegis_guardian.528386             guardian      0  [tick=22] RESPAWNED lidar new_pid=1048597 uid=101 (restart #1)
Dec 05 21:34:18.280          aegis_guardian.528386             guardian      0  [tick=25] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 21:34:18.359            aegis_motor.1032212                motor      0  Motor watchdog torque-cut tick=26 last_cmd_tick=25
Dec 05 21:34:18.395            aegis_brake.1032210                brake      0  Watchdog pulse tripped tick=26 last_cmd_tick=25
Dec 05 21:34:18.398          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1032214)
Dec 05 21:34:18.398          aegis_guardian.528386             guardian      0  [tick=26] FAULT planner pid=1032214 signal=11 — isolated (other servers unaffected)
Dec 05 21:34:18.400          aegis_guardian.528386             guardian      0  [tick=26] RESPAWNED planner new_pid=1052694 uid=102 (restart #1)
Dec 05 21:34:18.417            aegis_lidar.1048597                lidar      0  shm_create_handle scoped handle=0xd to pid=1052694 (180 rays, 1480B)
Dec 05 21:34:18.417          aegis_planner.1052694              planner*     0  aegis-planner opened zero-copy shm_handle=0xd (180 rays)
Dec 05 21:34:18.867          aegis_guardian.528386             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1036313)
Dec 05 21:34:20.172     aegis_infotainment.1032215         infotainment      0  aegis-infotainment CPU burst finished acc=435050703852703449309000000000000000000000000000000000000.00
Dec 05 21:34:50.415            aegis_brake.1077266                brake*     0  aegis-brake online pid=1077266 uid=103 prio=18 brake_able=91 status_able=95 path=/dev/aegis/actuator
Dec 05 21:34:50.427            aegis_motor.1077268                motor*     0  aegis-motor online pid=1077268 uid=105 prio=17 write_able=92 status_able=96 path=/dev/aegis/motor
Dec 05 21:34:50.429          aegis_guardian.528386             guardian      0  [tick=0] STARTED motor pid=1077268 uid=105 prio=17
Dec 05 21:34:50.436            aegis_lidar.1077269                lidar*     0  aegis-lidar online pid=1077269 uid=101 prio=16 shm_rays=180 shm_bytes=1480 path=/dev/aegis/lidar
Dec 05 21:34:50.444            aegis_lidar.1077269                lidar      0  shm_create_handle scoped handle=0xe to pid=1077270 (180 rays, 1480B)
Dec 05 21:34:50.444          aegis_planner.1077270              planner*     0  aegis-planner opened zero-copy shm_handle=0xe (180 rays)
Dec 05 21:34:50.466     aegis_infotainment.1077271         infotainment*     0  aegis-infotainment armed SCHED_SPORADIC (hi=10 -> lo=2, budget=8ms/50ms)
Dec 05 21:34:50.504          aegis_guardian.528386             guardian      0  [tick=0] PACKET CRAFTER: uid=200 sent DCMD_AEGIS_SET_TORQUE (350.0 N*m) -> /dev/aegis/motor
Dec 05 21:34:50.511            aegis_motor.1077268                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=1077271 uid=200 (cmd_torque=350.0)
Dec 05 21:34:50.511     aegis_infotainment.1077271         infotainment      0  aegis-infotainment uid=200 crafted devctl dcmd=0x80280508 target=/dev/aegis/motor rc=1 (Operation not permitted)
Dec 05 21:34:50.549          aegis_guardian.528386             guardian      0  [tick=2] EPERM kernel ability 'aegis/motor_write' denied pid=1077271 uid=200 (blocks=1)
```

## Capture Checksums (`captures/SHA256SUMS`)
```text
2b7081461830604e8939c762cd60d5e2e48757b9577723a878421f96d2190700  baseline_cruise.jsonl
ea4e8a158320615562e68995ca204e020cae8416dfd9c2f289b7ebd32dc62550  baseline_cruise.kev
f52b5812d2919214589bf08c00cfe3dfeaface9c8215ca05329515ff8f3dd5de  chaos_storm.jsonl
71927e8294e75386ff80e2268ebca8e1bc8d7043b518e2a95c2ed04fbb30694c  chaos_storm.kev
e9498eb9eb5cdf55667deb85522525d5f6716fe9726a975c69c29ef7e365e12f  cpu_flood.jsonl
3d6d828eb854b46b30eb0aae86aeb443800fc4d5e89427836ba6ef14aedea38e  cpu_flood.kev
2eadeb68dce4430aa06fb13a9926b76111ebae7dacbc7d946bfde751600ad63e  kill_lidar.jsonl
ab6bfe5fa1f8a52c8413b97a3d58477fe5119005d26fed9a05bb1faa19e79c2b  kill_lidar.kev
92790e5cedea7deab9f7869449ebbfb4f47359075636df8f365e7c16517ece35  rogue_brake.jsonl
87961db8fe09566ebf8e2f0052d64d61bd1bfd0cc002e1750914566cdfede28b  rogue_brake.kev
1ff916279b323ef433f9ea626f9deec5b328d207d6d56fe9be854cbe8bed4dfc  rogue_motor.jsonl
67ced7e4459c07d2cca846b61f0bc5a188dff3cf91c332ea9cb11395b7a02349  rogue_motor.kev
75d766d3ecef8b93cb83bd9c5b489e2f6a895aaf3f46e89e714330dd5d4447a1  segv_planner.jsonl
188033a8ca691091493e3915d2bf2a74e24caff804490341ba56e9f85afd45e2  segv_planner.kev
```
