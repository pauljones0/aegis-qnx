#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/slog2.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

static volatile sig_atomic_t g_inject_segv = 0;
static slog2_buffer_t g_slog = NULL;

static void init_slog(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis-planner";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "planner";
    cfg.buffer_config[0].num_pages = 1;
    if (slog2_register(&cfg, &g_slog, 0) == -1) {
        g_slog = NULL;
    }
}

static void on_sigusr1(int sig) {
    (void)sig;
    g_inject_segv = 1;
}

static void maybe_inject_segv(void) {
    if (g_inject_segv) {
        volatile int *bad_ptr = NULL;
        *bad_ptr = 0xDEAD; /* Authentic SIGSEGV fault inside isolated planner process */
    }
}

static void wait_path_ms(int ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
}

static void release_lidar_shm(const aegis_pointcloud_t **pc_ptr, int *shm_fd) {
    if (*pc_ptr != NULL && *pc_ptr != MAP_FAILED) {
        (void)munmap((void *)(uintptr_t)*pc_ptr, sizeof(aegis_pointcloud_t));
    }
    *pc_ptr = NULL;
    if (*shm_fd >= 0) {
        close(*shm_fd);
        *shm_fd = -1;
    }
}

static void ensure_lidar_shm(int lidar_fd, const aegis_pointcloud_t **pc_ptr, int *shm_fd) {
    if (*pc_ptr != NULL || lidar_fd < 0) return;
    aegis_lidar_shm_t req;
    memset(&req, 0, sizeof(req));
    req.authorized_pid = (int32_t)getpid();
    if (devctl(lidar_fd, DCMD_AEGIS_GET_LIDAR_SHM, &req, sizeof(req), NULL) == EOK && req.shm_handle != 0) {
        int fd = shm_open_handle((shm_handle_t)req.shm_handle, O_RDONLY);
        if (fd >= 0) {
            void *p = mmap(NULL, sizeof(aegis_pointcloud_t), PROT_READ, MAP_SHARED, fd, 0);
            if (p != MAP_FAILED) {
                *shm_fd = fd;
                *pc_ptr = (const aegis_pointcloud_t *)p;
                if (g_slog != NULL) {
                    slog2f(g_slog, 0, SLOG2_INFO,
                           "aegis-planner opened zero-copy shm_handle=0x%llx (%u rays)",
                           (unsigned long long)req.shm_handle, req.ray_count);
                }
                return;
            }
            close(fd);
        }
    }
}

static int read_pointcloud_snapshot(const aegis_pointcloud_t *src, aegis_pointcloud_t *out) {
    if (src == NULL) return 0;
    for (unsigned attempt = 0; attempt < 8u; attempt++) {
        unsigned before = atomic_load_explicit(&src->seq, memory_order_acquire);
        if ((before & 1u) != 0u) {
            sched_yield();
            continue;
        }
        atomic_thread_fence(memory_order_acquire);
#define COPY_POINTCLOUD_SCALAR(member) \
        atomic_store_explicit(&out->member, atomic_load_explicit(&src->member, memory_order_relaxed), memory_order_relaxed)
        COPY_POINTCLOUD_SCALAR(tick);
        COPY_POINTCLOUD_SCALAR(ray_count);
        COPY_POINTCLOUD_SCALAR(hazard_active);
        COPY_POINTCLOUD_SCALAR(flags);
        COPY_POINTCLOUD_SCALAR(min_front_m);
        COPY_POINTCLOUD_SCALAR(left_gap_m);
        COPY_POINTCLOUD_SCALAR(right_gap_m);
#undef COPY_POINTCLOUD_SCALAR
        for (uint32_t i = 0; i < AEGIS_LIDAR_RAYS; i++) {
            atomic_store_explicit(&out->ranges_m[i],
                                  atomic_load_explicit(&src->ranges_m[i], memory_order_relaxed), memory_order_relaxed);
            atomic_store_explicit(&out->intensities[i],
                                  atomic_load_explicit(&src->intensities[i], memory_order_relaxed), memory_order_relaxed);
        }
        atomic_thread_fence(memory_order_acquire);
        unsigned after = atomic_load_explicit(&src->seq, memory_order_acquire);
        if (before == after && (after & 1u) == 0u) return 1;
        sched_yield();
    }
    return 0;
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_PLANNER;
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-planner sched_setparam");
        return EXIT_FAILURE;
    }

    init_slog();

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigusr1;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGUSR1, &sa, NULL);

    int lidar_fd = -1;
    int brake_fd = -1;
    int motor_fd = -1;
    int shm_fd = -1;
    const aegis_pointcloud_t *shm_pc = NULL;
    uint32_t last_tick = 0;

    for (;;) {
        maybe_inject_segv();

        if (lidar_fd < 0) {
            lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR | O_CLOEXEC);
            if (lidar_fd >= 0) {
                ensure_lidar_shm(lidar_fd, &shm_pc, &shm_fd);
            }
        }
        if (brake_fd < 0) brake_fd = open(AEGIS_ACTUATOR_PATH, O_RDWR | O_CLOEXEC);
        if (motor_fd < 0) motor_fd = open(AEGIS_MOTOR_PATH, O_RDWR | O_CLOEXEC);

        if (lidar_fd >= 0 && brake_fd >= 0) {
            /* Blocking QNX Neutrino IPC: blocks in kernel RECEIVE until lidar replies with new scan */
            aegis_scan_t scan;
            memset(&scan, 0, sizeof(scan));
            scan.tick = last_tick;
            int rc = devctl(lidar_fd, DCMD_AEGIS_WAIT_SCAN, &scan, sizeof(scan), NULL);
            maybe_inject_segv();
            if (rc != EOK) {
                release_lidar_shm(&shm_pc, &shm_fd);
                close(lidar_fd);
                lidar_fd = -1;
                wait_path_ms(5);
                continue;
            }
            if (shm_pc == NULL) {
                ensure_lidar_shm(lidar_fd, &shm_pc, &shm_fd);
            }
            if (scan.tick > last_tick) {
                aegis_pointcloud_t pc_snapshot;
                int pc_valid = read_pointcloud_snapshot(shm_pc, &pc_snapshot);
                if (pc_valid && atomic_load_explicit(&pc_snapshot.tick, memory_order_relaxed) == scan.tick &&
                    atomic_load_explicit(&pc_snapshot.ray_count, memory_order_relaxed) == AEGIS_LIDAR_RAYS) {
                    double min_front = atomic_load_explicit(&pc_snapshot.min_front_m, memory_order_relaxed);
                    if (min_front < scan.obstacle_dist_m) {
                        scan.obstacle_dist_m = min_front;
                    }
                }
                aegis_cmd_t cmd;
                aegis_compute_control(&scan, (int32_t)getpid(), &cmd);

                if (motor_fd >= 0) {
                    aegis_motor_cmd_t mcmd;
                    memset(&mcmd, 0, sizeof(mcmd));
                    mcmd.tick = cmd.tick;
                    mcmd.source_pid = (int32_t)getpid();
                    mcmd.torque_cut = (cmd.aeb_active || (cmd.flags & 1u)) ? 1u : 0u;
                    mcmd.mode = mcmd.torque_cut ? 2u : (cmd.motor_torque_nm < 0.0 ? 1u : 0u);
                    mcmd.torque_nm = mcmd.torque_cut ? 0.0 : cmd.motor_torque_nm;
                    mcmd.regen_pct = mcmd.torque_cut
                                         ? 35.0
                                         : (mcmd.torque_nm < 0.0 ? (-mcmd.torque_nm / 140.0) * 100.0 : 0.0);
                    mcmd.target_speed_mps = scan.ego_speed_mps;
                    int mrc = devctl(motor_fd, DCMD_AEGIS_SET_TORQUE, &mcmd, sizeof(mcmd), NULL);
                    if (mrc != EOK) {
                        close(motor_fd);
                        motor_fd = -1;
                    }
                }

                int brc = devctl(brake_fd, DCMD_AEGIS_SET_CMD, &cmd, sizeof(cmd), NULL);
                if (brc != EOK) {
                    close(brake_fd);
                    brake_fd = -1;
                    wait_path_ms(5);
                } else {
                    last_tick = scan.tick;
                }
            }
        } else {
            wait_path_ms(5);
        }
    }
}
