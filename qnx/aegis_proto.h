#ifndef AEGIS_PROTO_H
#define AEGIS_PROTO_H

#include <devctl.h>
#include <stdint.h>
#include <string.h>

#define AEGIS_LIDAR_PATH              "/dev/aegis/lidar"
#define AEGIS_ACTUATOR_PATH           "/dev/aegis/actuator"
#define AEGIS_ABILITY_BRAKE_WRITE     "aegis/brake_write"
#define AEGIS_ABILITY_LIDAR_WRITE     "aegis/lidar_write"
#define AEGIS_ABILITY_LIDAR_READ      "aegis/lidar_read"
#define AEGIS_ABILITY_ACTUATOR_STATUS "aegis/actuator_status"

/* QNX real-time microkernel priority hierarchy (equal base prio 10 for mono vs infotainment) */
#define PRIO_GUARDIAN     20
#define PRIO_BRAKE        18
#define PRIO_LIDAR        16
#define PRIO_PLANNER      14
#define PRIO_INFOTAINMENT 10
#define PRIO_MONO         10

/* Distinct non-root least-privilege UID/GID domains */
#define AEGIS_LIDAR_UID        101u
#define AEGIS_LIDAR_GID        101u
#define AEGIS_PLANNER_UID      102u
#define AEGIS_PLANNER_GID      102u
#define AEGIS_BRAKE_UID        103u
#define AEGIS_BRAKE_GID        103u
#define AEGIS_MONO_UID         104u
#define AEGIS_MONO_GID         104u
#define AEGIS_INFOTAINMENT_UID 200u
#define AEGIS_INFOTAINMENT_GID 200u

#define MONO_FAULT_NONE        0u
#define MONO_FAULT_CPU_FLOOD   1u
#define MONO_FAULT_ROGUE_BRAKE 2u

typedef struct {
    uint32_t tick;
    uint32_t hazard_active;
    double   ego_speed_mps;
    double   obstacle_dist_m;
    double   obstacle_rel_mps;
    double   lane_offset_m;
} aegis_scan_t;

typedef struct {
    aegis_scan_t scan;
    uint32_t     fault_cmd;
    uint32_t     reserved;
} aegis_mono_req_t;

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
    uint32_t ability_denied_uid;
    int32_t  ability_denied_pid;
    double   brake_pct;
    double   steer_rad;
} aegis_actuator_status_t;

#define DCMD_AEGIS_SET_SCAN    __DIOT(_DCMD_MISC, 1, aegis_scan_t)
#define DCMD_AEGIS_GET_SCAN    __DIOF(_DCMD_MISC, 2, aegis_scan_t)
#define DCMD_AEGIS_SET_CMD     __DIOT(_DCMD_MISC, 3, aegis_cmd_t)
#define DCMD_AEGIS_GET_STATUS  __DIOTF(_DCMD_MISC, 4, aegis_actuator_status_t)
#define DCMD_AEGIS_WAIT_SCAN   __DIOTF(_DCMD_MISC, 6, aegis_scan_t)
#define DCMD_AEGIS_WAIT_STATUS __DIOTF(_DCMD_MISC, 7, aegis_actuator_status_t)

static inline int aegis_isfinite(double x) {
    return (x == x) && ((x - x) == 0.0);
}

/* Shared deterministic lane-keep + TTC AEB control law used identically by both architectures */
static inline void aegis_compute_control(const aegis_scan_t *scan, int32_t pid, aegis_cmd_t *cmd) {
    memset(cmd, 0, sizeof(*cmd));
    cmd->tick = scan->tick;
    cmd->source_pid = pid;

    if (!aegis_isfinite(scan->ego_speed_mps) || !aegis_isfinite(scan->obstacle_dist_m) ||
        !aegis_isfinite(scan->obstacle_rel_mps) || !aegis_isfinite(scan->lane_offset_m) ||
        scan->obstacle_dist_m < 0.0) {
        cmd->brake_pct = 100.0;
        cmd->aeb_active = 1;
        return;
    }

    double steer = -0.18 * scan->lane_offset_m;
    if (steer > 0.35) steer = 0.35;
    if (steer < -0.35) steer = -0.35;
    cmd->steer_rad = steer;

    double brake = 0.0;
    uint32_t aeb = 0;
    if (scan->hazard_active) {
        double closing = scan->ego_speed_mps - scan->obstacle_rel_mps;
        if (closing < 0.1) closing = 0.1;
        double ttc = scan->obstacle_dist_m / closing;
        if (scan->obstacle_dist_m <= 18.0 || ttc <= 1.6) {
            brake = 100.0;
            aeb = 1;
        } else if (scan->obstacle_dist_m <= 38.0 || ttc <= 2.6) {
            brake = 85.0;
            aeb = 1;
        } else {
            brake = 45.0;
        }
    }
    cmd->brake_pct = brake;
    cmd->aeb_active = aeb;
}

#endif /* AEGIS_PROTO_H */
