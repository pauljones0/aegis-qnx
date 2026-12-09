#ifndef AEGIS_PROTO_H
#define AEGIS_PROTO_H

#include <devctl.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/trace.h>

#define AEGIS_LIDAR_PATH              "/dev/aegis/lidar"
#define AEGIS_MOTOR_PATH              "/dev/aegis/motor"
#define AEGIS_ACTUATOR_PATH           "/dev/aegis/actuator"

#define AEGIS_ABILITY_BRAKE_WRITE     "aegis/brake_write"
#define AEGIS_ABILITY_MOTOR_WRITE     "aegis/motor_write"
#define AEGIS_ABILITY_LIDAR_WRITE     "aegis/lidar_write"
#define AEGIS_ABILITY_LIDAR_READ      "aegis/lidar_read"
#define AEGIS_ABILITY_ACTUATOR_STATUS "aegis/actuator_status"
#define AEGIS_ABILITY_MOTOR_STATUS    "aegis/motor_status"

/* QNX real-time microkernel priority hierarchy (equal base prio 10 for mono vs infotainment) */
#define PRIO_GUARDIAN     20
#define PRIO_BRAKE        18
#define PRIO_MOTOR        17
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
#define AEGIS_MOTOR_UID        105u
#define AEGIS_MOTOR_GID        105u
#define AEGIS_INFOTAINMENT_UID 200u
#define AEGIS_INFOTAINMENT_GID 200u

#define MONO_FAULT_NONE        0u
#define MONO_FAULT_CPU_FLOOD   1u
#define MONO_FAULT_ROGUE_BRAKE 2u
#define MONO_FAULT_ROGUE_MOTOR 4u
#define MONO_FAULT_RAW_ACT     8u

/* User trace events recorded natively into QNX .kev streams when tracelogger is running */
#define AEGIS_TRACE_EV_EPERM      10u
#define AEGIS_TRACE_EV_WATCHDOG   11u
#define AEGIS_TRACE_EV_TORQUE_CUT 12u
#define AEGIS_TRACE_EV_CMD_OK     13u
#define AEGIS_TRACE_EV_SHM_GRANT  14u
#define AEGIS_TRACE_EV_SHM_DENY   15u
#define AEGIS_TRACE_EV_SPORADIC   16u
#define AEGIS_TRACE_EV_CORR       17u

#define AEGIS_LIDAR_RAYS 180u

/* Inherited pipe descriptors between guardian <-> infotainment for live debugger commands */
#define AEGIS_IVI_CMD_FD  3
#define AEGIS_IVI_STAT_FD 4

#define AEGIS_IVI_CMD_CPU_FLOOD   1u
#define AEGIS_IVI_CMD_ROGUE_BRAKE 2u
#define AEGIS_IVI_CMD_ROGUE_MOTOR 3u
#define AEGIS_IVI_CMD_RAW_DEVCTL  4u
#define AEGIS_IVI_CMD_SHM_HIJACK  5u

#define AEGIS_IVI_TARGET_BRAKE 1u
#define AEGIS_IVI_TARGET_MOTOR 2u

typedef struct {
    uint32_t kind;
    uint32_t target;
    uint32_t dcmd;
    uint32_t payload_len;
    uint8_t  payload[128];
} aegis_ivi_cmd_t;

typedef struct {
    uint32_t tick;
    uint32_t hazard_active;
    uint32_t track_count;
    uint32_t target_lane;
    double   ego_speed_mps;
    double   obstacle_dist_m;
    double   obstacle_rel_mps;
    double   lane_offset_m;
    double   target_speed_mps;
    double   adj_left_dist_m;
    double   adj_right_dist_m;
} aegis_scan_t;

typedef struct {
    aegis_scan_t scan;
    uint32_t     fault_cmd;
    uint32_t     has_override;
    double       override_brake_pct;
    double       override_torque_nm;
} aegis_mono_req_t;

typedef struct {
    uint32_t tick;
    uint32_t aeb_active;
    int32_t  source_pid;
    uint32_t flags; /* bit 0 = torque_cut */
    double   brake_pct;
    double   motor_torque_nm;
    double   steer_rad;
} aegis_cmd_t;

typedef struct {
    uint32_t tick;
    uint32_t torque_cut;
    int32_t  source_pid;
    uint32_t mode; /* 0=cruise/acc, 1=regen, 2=aeb_cut */
    double   torque_nm;
    double   regen_pct;
    double   target_speed_mps;
} aegis_motor_cmd_t;

typedef struct {
    uint32_t current_tick;
    uint32_t last_cmd_tick;
    uint32_t torque_cut;
    uint32_t watchdog_tripped;
    uint32_t rogue_blocks;
    int32_t  last_err;
    int32_t  pid;
    uint32_t ability_denied_uid;
    int32_t  ability_denied_pid;
    uint32_t reserved;
    double   torque_nm;
    double   rpm;
    double   power_kw;
    double   regen_pct;
} aegis_motor_status_t;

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
    uint32_t motor_cut_requested;
    uint32_t reserved;
    double   brake_pct;
    double   steer_rad;
} aegis_actuator_status_t;

typedef struct {
    atomic_uint seq;
    atomic_uint tick;
    atomic_uint ray_count;
    atomic_uint hazard_active;
    atomic_uint flags;
    _Atomic double   min_front_m;
    _Atomic double   left_gap_m;
    _Atomic double   right_gap_m;
    _Atomic float    ranges_m[AEGIS_LIDAR_RAYS];
    _Atomic float    intensities[AEGIS_LIDAR_RAYS];
} aegis_pointcloud_t;

typedef struct {
    uint64_t shm_handle;
    uint32_t tick;
    uint32_t ray_count;
    int32_t  authorized_pid;
    uint32_t byte_len;
} aegis_lidar_shm_t;

typedef struct {
    uint32_t kind;
    uint32_t count;
    int32_t  last_err;
    uint32_t sched_policy;
    int32_t  real_prio;
    uint32_t reserved;
} aegis_ivi_stat_t;

#define AEGIS_ASSERT_OFFSET(type, field, expected) \
    _Static_assert(offsetof(type, field) == (expected), #type "." #field " wire offset changed")

_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "aegis seqlock requires always-lock-free atomic int");
_Static_assert(sizeof(atomic_uint) == sizeof(uint32_t), "aegis seqlock sequence must be 32-bit");
_Static_assert(sizeof(_Atomic double) == sizeof(uint64_t), "aegis pointcloud doubles must be 64-bit");
_Static_assert(sizeof(_Atomic float) == sizeof(uint32_t), "aegis pointcloud floats must be 32-bit");
_Static_assert(__atomic_always_lock_free(sizeof(_Atomic double), 0),
               "aegis pointcloud requires lock-free atomic doubles");
_Static_assert(__atomic_always_lock_free(sizeof(_Atomic float), 0),
               "aegis pointcloud requires lock-free atomic floats");
_Static_assert(sizeof(aegis_pointcloud_t) == 1488, "aegis_pointcloud_t shared-memory layout changed");
_Static_assert(_Alignof(aegis_pointcloud_t) == _Alignof(uint64_t),
               "aegis_pointcloud_t alignment changed");
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, seq, 0);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, tick, 4);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, ray_count, 8);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, hazard_active, 12);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, flags, 16);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, min_front_m, 24);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, left_gap_m, 32);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, right_gap_m, 40);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, ranges_m, 48);
AEGIS_ASSERT_OFFSET(aegis_pointcloud_t, intensities, 768);

_Static_assert(sizeof(aegis_scan_t) == 72, "aegis_scan_t size must remain 72B");
AEGIS_ASSERT_OFFSET(aegis_scan_t, tick, 0);
AEGIS_ASSERT_OFFSET(aegis_scan_t, hazard_active, 4);
AEGIS_ASSERT_OFFSET(aegis_scan_t, track_count, 8);
AEGIS_ASSERT_OFFSET(aegis_scan_t, target_lane, 12);
AEGIS_ASSERT_OFFSET(aegis_scan_t, ego_speed_mps, 16);
AEGIS_ASSERT_OFFSET(aegis_scan_t, obstacle_dist_m, 24);
AEGIS_ASSERT_OFFSET(aegis_scan_t, obstacle_rel_mps, 32);
AEGIS_ASSERT_OFFSET(aegis_scan_t, lane_offset_m, 40);
AEGIS_ASSERT_OFFSET(aegis_scan_t, target_speed_mps, 48);
AEGIS_ASSERT_OFFSET(aegis_scan_t, adj_left_dist_m, 56);
AEGIS_ASSERT_OFFSET(aegis_scan_t, adj_right_dist_m, 64);

_Static_assert(sizeof(aegis_cmd_t) == 40, "aegis_cmd_t size must remain 40B");
AEGIS_ASSERT_OFFSET(aegis_cmd_t, tick, 0);
AEGIS_ASSERT_OFFSET(aegis_cmd_t, aeb_active, 4);
AEGIS_ASSERT_OFFSET(aegis_cmd_t, source_pid, 8);
AEGIS_ASSERT_OFFSET(aegis_cmd_t, flags, 12);
AEGIS_ASSERT_OFFSET(aegis_cmd_t, brake_pct, 16);
AEGIS_ASSERT_OFFSET(aegis_cmd_t, motor_torque_nm, 24);
AEGIS_ASSERT_OFFSET(aegis_cmd_t, steer_rad, 32);

_Static_assert(sizeof(aegis_motor_cmd_t) == 40, "aegis_motor_cmd_t size must remain 40B");
AEGIS_ASSERT_OFFSET(aegis_motor_cmd_t, tick, 0);
AEGIS_ASSERT_OFFSET(aegis_motor_cmd_t, torque_cut, 4);
AEGIS_ASSERT_OFFSET(aegis_motor_cmd_t, source_pid, 8);
AEGIS_ASSERT_OFFSET(aegis_motor_cmd_t, mode, 12);
AEGIS_ASSERT_OFFSET(aegis_motor_cmd_t, torque_nm, 16);
AEGIS_ASSERT_OFFSET(aegis_motor_cmd_t, regen_pct, 24);
AEGIS_ASSERT_OFFSET(aegis_motor_cmd_t, target_speed_mps, 32);

_Static_assert(sizeof(aegis_motor_status_t) == 72, "aegis_motor_status_t size must remain 72B");
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, current_tick, 0);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, last_cmd_tick, 4);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, torque_cut, 8);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, watchdog_tripped, 12);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, rogue_blocks, 16);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, last_err, 20);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, pid, 24);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, ability_denied_uid, 28);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, ability_denied_pid, 32);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, reserved, 36);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, torque_nm, 40);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, rpm, 48);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, power_kw, 56);
AEGIS_ASSERT_OFFSET(aegis_motor_status_t, regen_pct, 64);

_Static_assert(sizeof(aegis_actuator_status_t) == 64, "aegis_actuator_status_t size must remain 64B");
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, current_tick, 0);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, hazard_active, 4);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, last_cmd_tick, 8);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, aeb_active, 12);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, watchdog_tripped, 16);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, rogue_blocks, 20);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, last_err, 24);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, pid, 28);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, ability_denied_uid, 32);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, ability_denied_pid, 36);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, motor_cut_requested, 40);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, reserved, 44);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, brake_pct, 48);
AEGIS_ASSERT_OFFSET(aegis_actuator_status_t, steer_rad, 56);

_Static_assert(sizeof(aegis_lidar_shm_t) == 24, "aegis_lidar_shm_t size must remain 24B");
AEGIS_ASSERT_OFFSET(aegis_lidar_shm_t, shm_handle, 0);
AEGIS_ASSERT_OFFSET(aegis_lidar_shm_t, tick, 8);
AEGIS_ASSERT_OFFSET(aegis_lidar_shm_t, ray_count, 12);
AEGIS_ASSERT_OFFSET(aegis_lidar_shm_t, authorized_pid, 16);
AEGIS_ASSERT_OFFSET(aegis_lidar_shm_t, byte_len, 20);

#define DCMD_AEGIS_SET_SCAN          __DIOT(_DCMD_MISC, 1, aegis_scan_t)
#define DCMD_AEGIS_GET_SCAN          __DIOF(_DCMD_MISC, 2, aegis_scan_t)
#define DCMD_AEGIS_SET_CMD           __DIOT(_DCMD_MISC, 3, aegis_cmd_t)
#define DCMD_AEGIS_GET_STATUS        __DIOTF(_DCMD_MISC, 4, aegis_actuator_status_t)
#define DCMD_AEGIS_WAIT_SCAN         __DIOTF(_DCMD_MISC, 6, aegis_scan_t)
#define DCMD_AEGIS_WAIT_STATUS       __DIOTF(_DCMD_MISC, 7, aegis_actuator_status_t)
#define DCMD_AEGIS_SET_TORQUE        __DIOT(_DCMD_MISC, 8, aegis_motor_cmd_t)
#define DCMD_AEGIS_GET_MOTOR_STATUS  __DIOTF(_DCMD_MISC, 9, aegis_motor_status_t)
#define DCMD_AEGIS_WAIT_MOTOR_STATUS __DIOTF(_DCMD_MISC, 10, aegis_motor_status_t)
#define DCMD_AEGIS_TORQUE_CUT        __DIOT(_DCMD_MISC, 11, aegis_motor_cmd_t)
#define DCMD_AEGIS_GET_LIDAR_SHM     __DIOTF(_DCMD_MISC, 12, aegis_lidar_shm_t)

static inline int aegis_isfinite(double x) {
    return (x == x) && ((x - x) == 0.0);
}

/* Shared deterministic ACC + Electric Motor Torque + TTC AEB control law */
static inline void aegis_compute_control(const aegis_scan_t *scan, int32_t pid, aegis_cmd_t *cmd) {
    memset(cmd, 0, sizeof(*cmd));
    cmd->tick = scan->tick;
    cmd->source_pid = pid;

    if (!aegis_isfinite(scan->ego_speed_mps) || !aegis_isfinite(scan->obstacle_dist_m) ||
        !aegis_isfinite(scan->obstacle_rel_mps) || !aegis_isfinite(scan->lane_offset_m) ||
        scan->obstacle_dist_m < 0.0) {
        cmd->brake_pct = 100.0;
        cmd->aeb_active = 1;
        cmd->motor_torque_nm = 0.0;
        cmd->flags = 1u;
        return;
    }

    double target_lane_x = 0.0;
    if (scan->target_lane == 1u) target_lane_x = -3.6;
    else if (scan->target_lane == 3u) target_lane_x = 3.6;
    double steer = 0.22 * (target_lane_x - scan->lane_offset_m);
    if (steer > 0.35) steer = 0.35;
    if (steer < -0.35) steer = -0.35;
    cmd->steer_rad = steer;

    double brake = 0.0;
    uint32_t aeb = 0;
    double torque = 0.0;
    uint32_t flags = 0;

    int can_evade_lane = (scan->target_lane == 1u || scan->target_lane == 3u) &&
                         (scan->obstacle_dist_m > 16.5) &&
                         ((scan->target_lane == 1u && scan->adj_left_dist_m > 32.0) ||
                          (scan->target_lane == 3u && scan->adj_right_dist_m > 32.0));

    if (scan->hazard_active && !can_evade_lane) {
        double closing = scan->ego_speed_mps - scan->obstacle_rel_mps;
        if (closing < 0.1) closing = 0.1;
        double ttc = scan->obstacle_dist_m / closing;
        flags = 1u; /* Emergency torque cut */
        torque = 0.0;
        if (scan->obstacle_dist_m <= 18.0 || ttc <= 1.6) {
            brake = 100.0;
            aeb = 1;
        } else if (scan->obstacle_dist_m <= 38.0 || ttc <= 2.6) {
            brake = 85.0;
            aeb = 1;
        } else {
            brake = 45.0;
        }
    } else {
        double v_ref = (scan->target_speed_mps > 1.0 && aegis_isfinite(scan->target_speed_mps))
                           ? scan->target_speed_mps
                           : 25.8;
        if (scan->obstacle_dist_m < 56.0) {
            v_ref -= (56.0 - scan->obstacle_dist_m) * 0.14;
            if (v_ref < 14.0) v_ref = 14.0;
        }
        double dv = v_ref - scan->ego_speed_mps;
        /* Road-load feedforward at ~25.5 m/s (~17.3 N*m) + proportional speed trim */
        torque = 17.5 + dv * 28.0;
        if (torque > 180.0) torque = 180.0;
        if (torque < -140.0) torque = -140.0;
    }

    cmd->brake_pct = brake;
    cmd->aeb_active = aeb;
    cmd->motor_torque_nm = torque;
    cmd->flags = flags;
}

#endif /* AEGIS_PROTO_H */
