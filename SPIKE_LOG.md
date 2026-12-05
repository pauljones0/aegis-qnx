# AegisQNX Verification Spike Log (QNX 8.0 Instrumented Microkernel + 5-ECU EV)

- **Transport selected:** `serial` (`127.0.0.1:9101`, `qconn` forwarded on `:8000`)
- **Target:** Disposable QNX 8.0.0 x86-64 QEMU guest (`procnto-smp-instr` + `tracelogger` + `qconn`)
- **Compliance:** Architectural isolation comparison only (Monolithic single-process vs. QNX Microkernel-isolated, both executing C11 on QNX 8.0; zero cross-OS benchmarks per Section 4.6(i)).

## Guest Environment & Serial Devices
```text
QNX aegis-qnx 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
crw-rw-rw-  1 root root 3,   1 2026-12-05 19:14 /dev/ser1
crw-rw-rw-  1 root root 3,   2 2026-12-05 19:14 /dev/ser2
```

## Scenario Verification Results (JSONL + `.kev` Kernel Traces)

| Scenario | `.kev` Size | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |
| --- | --- | --- | --- | --- |
| `baseline_cruise` | 3996.8 KB | Normal cruise (dist=68.01m) | Normal cruise (dist=68.01m, v=25.73m/s) | Zero faults; steady ACC traction + IPC baseline |
| `kill_lidar` | 1266.9 KB | Crashed sig=9, collided (0.00m) | Safe stop (12.67m clearance, v=0.03m/s) | lidar PID 729109 -> 761877, torque_cut+watchdog=True |
| `segv_planner` | 1218.1 KB | Crashed sig=11, collided (0.00m) | Safe stop (12.67m clearance, v=0.03m/s) | planner PID 802838 -> 827414, torque_cut+watchdog=True |
| `cpu_flood` | 1221.4 KB | Stalled/spoofed vmax=25.59m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | Fixed prio 18>17>16>14 > IVI prio 10 (locked 1-10) |
| `rogue_brake` | 1210.7 KB | Stalled/spoofed vmax=25.59m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | brake rogue_blocks=1 (EPERM aegis/brake_write) |
| `rogue_motor` | 1198.2 KB | Stalled/spoofed vmax=30.5m/s, collided=True | Safe stop (12.65m clearance, v=0.03m/s) | motor rogue_blocks=1 (EPERM aegis/motor_write vs mono vmax=30.5m/s) |
| `chaos_storm` | 1605.4 KB | Crashed sig=9, collided (0.00m) | Safe stop (12.76m clearance, v=0.00m/s) | respawns=2, brake_blocks=1, motor_blocks=1, watchdog=True |

## Real Guest `pidin` Snapshot (`pidin -f antWp | grep aegis`)
```text
421890 proc/boot/aegis-guardian                                                         Dec 05 19:14          0  20r
 1171474 proc/boot/aegis-brake                                                            Dec 05 19:18        103  18r
 1175572 proc/boot/aegis-motor                                                            Dec 05 19:18        105  17r
 1179669 proc/boot/aegis-lidar                                                            Dec 05 19:18        101  16r
 1183766 proc/boot/aegis-planner                                                          Dec 05 19:18        102  14r
 1183767 proc/boot/aegis-infotainment                                                     Dec 05 19:18        200  10r
 1191960 proc/boot/aegis-mono                                                             Dec 05 19:18        104  10r
 1191960 proc/boot/aegis-mono                                                             Dec 05 19:18        104  10r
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
      aegis/motor_write  R---
      aegis/lidar_write  R---
       aegis/lidar_read  R---
  aegis/actuator_status  R---
     aegis/motor_status  R---
 1171474 proc/boot/aegis-brake
              pathspace  RNLI
               priority  RNLI  -N(1 - 18)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  R-LI
      aegis/motor_write  RNLI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
     aegis/motor_status  R-LI
 1175572 proc/boot/aegis-motor
              pathspace  RNLI
               priority  RNLI  -N(1 - 17)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  R-LI
      aegis/motor_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
     aegis/motor_status  R-LI
 1179669 proc/boot/aegis-lidar
              pathspace  RNLI
               priority  RNLI  -N(1 - 16)
         public_channel  RNLI
          xprocess_able  RNLI
      aegis/brake_write  R-LI
      aegis/motor_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
     aegis/motor_status  R-LI
 1183766 proc/boot/aegis-planner
              pathspace  R-LI
               priority  RNLI  -N(1 - 14)
         public_channel  RN--
          xprocess_able  R-LI
      aegis/brake_write  RNLI
      aegis/motor_write  RNLI
      aegis/lidar_write  R-LI
       aegis/lidar_read  RNLI
  aegis/actuator_status  R-LI
     aegis/motor_status  R-LI
 1183767 proc/boot/aegis-infotainment
              pathspace  R-LI
               priority  RNLI  -N(1 - 10)
         public_channel  RN--
          xprocess_able  R-LI
      aegis/brake_write  R-LI
      aegis/motor_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
     aegis/motor_status  R-LI
 1191960 proc/boot/aegis-mono
              pathspace  R-LI
               priority  RNLI  -N(1 - 10)
         public_channel  RN--
          xprocess_able  R-LI
      aegis/brake_write  R-LI
      aegis/motor_write  R-LI
      aegis/lidar_write  R-LI
       aegis/lidar_read  R-LI
  aegis/actuator_status  R-LI
     aegis/motor_status  R-LI
```

## Real Guest `slog2info` Tail
```text
Dec 05 19:17:23.594             aegis_brake.966674                brake*     0  aegis-brake online pid=966674 uid=103 prio=18 brake_able=91 status_able=95 path=/dev/aegis/actuator
Dec 05 19:17:23.609             aegis_motor.970772                motor*     0  aegis-motor online pid=970772 uid=105 prio=17 write_able=92 status_able=96 path=/dev/aegis/motor
Dec 05 19:17:23.613          aegis_guardian.421890             guardian      0  [tick=0] STARTED motor pid=970772 uid=105 prio=17
Dec 05 19:17:23.621             aegis_lidar.974869                lidar*     0  aegis-lidar online pid=974869 uid=101 prio=16 write_able=93 read_able=94 path=/dev/aegis/lidar
Dec 05 19:17:23.685          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=925720)
Dec 05 19:17:24.699          aegis_guardian.421890             guardian      0  [tick=21] CHAOS INJECTED: Rogue DCMD_AEGIS_SET_TORQUE (+350 N*m) from uid=200 & mono thread
Dec 05 19:17:24.708             aegis_motor.970772                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=978967 uid=200 (cmd_torque=350.0)
Dec 05 19:17:24.708      aegis_infotainment.978967         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_TORQUE (+350Nm) rogue attempt rc=1 (Operation not permitted)
Dec 05 19:17:24.744          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/motor_write' denied pid=978967 uid=200 (blocks=1)
Dec 05 19:17:25.390          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=995353)
Dec 05 19:17:44.164            aegis_brake.1024018                brake*     0  aegis-brake online pid=1024018 uid=103 prio=18 brake_able=91 status_able=95 path=/dev/aegis/actuator
Dec 05 19:17:44.182            aegis_motor.1028116                motor*     0  aegis-motor online pid=1028116 uid=105 prio=17 write_able=92 status_able=96 path=/dev/aegis/motor
Dec 05 19:17:44.184          aegis_guardian.421890             guardian      0  [tick=0] STARTED motor pid=1028116 uid=105 prio=17
Dec 05 19:17:44.197            aegis_lidar.1032213                lidar*     0  aegis-lidar online pid=1032213 uid=101 prio=16 write_able=93 read_able=94 path=/dev/aegis/lidar
Dec 05 19:17:44.262          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=983064)
Dec 05 19:17:45.292          aegis_guardian.421890             guardian      0  [tick=21] CHAOS STORM INJECTED: CPU flood + UID-200 brake/motor spoofs + SIGKILL lidar & mono
Dec 05 19:17:45.302            aegis_brake.1024018                brake      0  EPERM kernel ability 'aegis/brake_write' denied for pid=1036311 uid=200
Dec 05 19:17:45.302     aegis_infotainment.1036311         infotainment*     0  aegis-infotainment uid=200 DCMD_AEGIS_SET_CMD rogue attempt rc=1 (Operation not permitted)
Dec 05 19:17:45.314            aegis_motor.1028116                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=1036311 uid=200 (cmd_torque=350.0)
Dec 05 19:17:45.314     aegis_infotainment.1036311         infotainment      0  aegis-infotainment uid=200 DCMD_AEGIS_SET_TORQUE (+350Nm) rogue attempt rc=1 (Operation not permitted)
Dec 05 19:17:45.372            aegis_motor.1028116                motor      0  Motor watchdog torque-cut tick=22 last_cmd_tick=21
Dec 05 19:17:45.408            aegis_brake.1024018                brake      0  Watchdog pulse tripped tick=22 last_cmd_tick=21
Dec 05 19:17:45.409          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/brake_write' denied pid=1036311 uid=200 (blocks=1)
Dec 05 19:17:45.409          aegis_guardian.421890             guardian      0  [tick=22] EPERM kernel ability 'aegis/motor_write' denied pid=1036311 uid=200 (blocks=1)
Dec 05 19:17:45.411          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1032213)
Dec 05 19:17:45.411          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1040408)
Dec 05 19:17:45.411          aegis_guardian.421890             guardian      0  [tick=22] FAULT lidar pid=1032213 signal=9 — isolated (other servers unaffected)
Dec 05 19:17:45.429            aegis_lidar.1064981                lidar*     0  aegis-lidar online pid=1064981 uid=101 prio=16 write_able=93 read_able=94 path=/dev/aegis/lidar
Dec 05 19:17:45.432          aegis_guardian.421890             guardian      0  [tick=22] RESPAWNED lidar new_pid=1064981 uid=101 (restart #1)
Dec 05 19:17:45.615          aegis_guardian.421890             guardian      0  [tick=25] CHAOS INJECTED: SIGSEGV fault -> planner & mono
Dec 05 19:17:45.694            aegis_motor.1028116                motor      0  Motor watchdog torque-cut tick=26 last_cmd_tick=25
Dec 05 19:17:45.730            aegis_brake.1024018                brake      0  Watchdog pulse tripped tick=26 last_cmd_tick=25
Dec 05 19:17:45.732          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1036310)
Dec 05 19:17:45.732          aegis_guardian.421890             guardian      0  [tick=26] FAULT planner pid=1036310 signal=11 — isolated (other servers unaffected)
Dec 05 19:17:45.735          aegis_guardian.421890             guardian      0  [tick=26] RESPAWNED planner new_pid=1073174 uid=102 (restart #1)
Dec 05 19:17:46.189          aegis_guardian.421890             guardian      0  PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=1052697)
Dec 05 19:17:47.526     aegis_infotainment.1036311         infotainment      0  aegis-infotainment CPU burst finished acc=78252906767671518715410000000000000000000000000000000000000000.00
Dec 05 19:18:10.590            aegis_brake.1101842                brake*     0  aegis-brake online pid=1101842 uid=103 prio=18 brake_able=91 status_able=95 path=/dev/aegis/actuator
Dec 05 19:18:10.604            aegis_motor.1105940                motor*     0  aegis-motor online pid=1105940 uid=105 prio=17 write_able=92 status_able=96 path=/dev/aegis/motor
Dec 05 19:18:10.608          aegis_guardian.421890             guardian      0  [tick=0] STARTED motor pid=1105940 uid=105 prio=17
Dec 05 19:18:10.617            aegis_lidar.1110037                lidar*     0  aegis-lidar online pid=1110037 uid=101 prio=16 write_able=93 read_able=94 path=/dev/aegis/lidar
Dec 05 19:18:10.674          aegis_guardian.421890             guardian      0  [tick=0] PACKET CRAFTER: uid=200 sent DCMD_AEGIS_SET_TORQUE (350.0 N*m) -> /dev/aegis/motor
Dec 05 19:18:10.678            aegis_motor.1105940                motor      0  EPERM kernel ability 'aegis/motor_write' denied for pid=1114135 uid=200 (cmd_torque=350.0)
Dec 05 19:18:10.678     aegis_infotainment.1114135         infotainment*     0  aegis-infotainment uid=200 crafted devctl dcmd=0x80280508 target=/dev/aegis/motor rc=1 (Operation not permitted)
Dec 05 19:18:10.719          aegis_guardian.421890             guardian      0  [tick=2] EPERM kernel ability 'aegis/motor_write' denied pid=1114135 uid=200 (blocks=1)
```

## Capture Checksums (`captures/SHA256SUMS`)
```text
6e955ec4c55255d9776a851d896db7784eaa797aab6fb0484d83645cf1837b47  baseline_cruise.jsonl
06699ed36303841252cdc6f699bd2ba86e04cee6611e9096d6e5ffa27d756115  baseline_cruise.kev
3436c1710107102f13c73c0fadf22aa29c7abe408b996f3c049866a021369e1a  chaos_storm.jsonl
cca830427996e294b427981bf5a3f4aee5c69bf28e424b73d3e702c6f4b2cc6b  chaos_storm.kev
9f719231e3e60be338578f3efc708b88219f489f885691d8d17fd3aa143b2e66  cpu_flood.jsonl
7a1eac79e8e2e9c03ecc635fcec887c77575367398d60cd1b4c44a5a72057a1a  cpu_flood.kev
694356c3ea4901b2fcfc77a8b614eeb6f01df0ebf4e8047dbda961af21e052cc  kill_lidar.jsonl
4b7cbf6535f69a0db0ab0cc8be773e701b419448f6bea422382a74842071e657  kill_lidar.kev
a7da7f3f65d3b1e6ef77783a06c2636978206c47e83780b1ffce52b949df9070  rogue_brake.jsonl
8d6a1898000b9d4c0f011d8092d6d21eda2b5c560af0c626fc8480ae8ad629d2  rogue_brake.kev
b6dd9bb5bedc5967c42a8dcbec805a4ced02a5ed26fe02e5e2891e2fb1c708b3  rogue_motor.jsonl
b95b63c0aa1854f656adb582599cc231979865b533413120cbaa2888a739b197  rogue_motor.kev
aa5b9ef252d9557e8b6a3a3c1028a8209cd7e7df083585b3de1273316a812f27  segv_planner.jsonl
55bca71b20f9deb7bafbafada17f429446d4ea9427dbc4d17e72e93ded2d426b  segv_planner.kev
```
