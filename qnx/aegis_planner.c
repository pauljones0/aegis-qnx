#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

static volatile sig_atomic_t g_inject_segv = 0;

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

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_PLANNER;
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-planner sched_setparam");
        return EXIT_FAILURE;
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigusr1;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGUSR1, &sa, NULL);

    int lidar_fd = -1;
    int brake_fd = -1;
    int motor_fd = -1;
    uint32_t last_tick = 0;

    for (;;) {
        maybe_inject_segv();

        if (lidar_fd < 0) lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR | O_CLOEXEC);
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
                close(lidar_fd);
                lidar_fd = -1;
                wait_path_ms(5);
                continue;
            }
            if (scan.tick > last_tick) {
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
