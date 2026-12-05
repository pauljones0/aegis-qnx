#ifndef AEGIS_PROTO_H
#define AEGIS_PROTO_H

#include <devctl.h>
#include <stdint.h>

#define AEGIS_LIDAR_PATH    "/dev/aegis/lidar"
#define AEGIS_ACTUATOR_PATH "/dev/aegis/actuator"

/* QNX real-time microkernel priority hierarchy (strictly below kernel/driver IRQs) */
#define PRIO_GUARDIAN     20
#define PRIO_BRAKE        18
#define PRIO_LIDAR        16
#define PRIO_PLANNER      14
#define PRIO_INFOTAINMENT 10
#define PRIO_MONO          9

#define AEGIS_INFOTAINMENT_UID 200
#define AEGIS_INFOTAINMENT_GID 200

typedef struct {
    uint32_t tick;
    uint32_t hazard_active;
    double   ego_speed_mps;
    double   obstacle_dist_m;
    double   obstacle_rel_mps;
    double   lane_offset_m;
} aegis_scan_t;

typedef struct {
    uint32_t tick;
    uint32_t aeb_active;
    int32_t  source_pid;
    uint32_t reserved;
    double   brake_pct;
    double   steer_rad;
} aegis_cmd_t;

typedef struct {
    uint32_t current_tick;
    uint32_t hazard_active;
    uint32_t last_cmd_tick;
    uint32_t aeb_active;
    uint32_t watchdog_tripped;
    uint32_t rogue_blocks;
    int32_t  last_err;
    int32_t  pid;
    double   brake_pct;
    double   steer_rad;
} aegis_actuator_status_t;

#define DCMD_AEGIS_SET_SCAN      __DIOT(_DCMD_MISC, 1, aegis_scan_t)
#define DCMD_AEGIS_GET_SCAN      __DIOF(_DCMD_MISC, 2, aegis_scan_t)
#define DCMD_AEGIS_SET_CMD       __DIOT(_DCMD_MISC, 3, aegis_cmd_t)
#define DCMD_AEGIS_GET_STATUS    __DIOTF(_DCMD_MISC, 4, aegis_actuator_status_t)
#define DCMD_AEGIS_ROGUE_RELEASE __DIOT(_DCMD_MISC, 5, aegis_cmd_t)

#endif /* AEGIS_PROTO_H */
