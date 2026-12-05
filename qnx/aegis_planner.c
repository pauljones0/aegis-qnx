#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/slog2.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

static volatile sig_atomic_t g_inject_segv = 0;

static void on_sigusr1(int sig) {
    (void)sig;
    g_inject_segv = 1;
}

static void sleep_ms(int ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
}

static void compute_control(const aegis_scan_t *scan, aegis_cmd_t *cmd) {
    memset(cmd, 0, sizeof(*cmd));
    cmd->tick = scan->tick;
    cmd->source_pid = (int32_t)getpid();

    /* Simple proportional lane centering */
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

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_PLANNER;
    sched_setparam(0, &sp);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigusr1;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGUSR1, &sa, NULL);

    int lidar_fd = -1;
    int brake_fd = -1;
    uint32_t last_tick = 0;

    for (;;) {
        if (g_inject_segv) {
            volatile int *bad_ptr = NULL;
            *bad_ptr = 0xDEAD; /* Authentic SIGSEGV fault */
        }

        if (lidar_fd < 0) {
            lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR);
        }
        if (brake_fd < 0) {
            brake_fd = open(AEGIS_ACTUATOR_PATH, O_RDWR);
        }

        if (lidar_fd >= 0 && brake_fd >= 0) {
            aegis_scan_t scan;
            memset(&scan, 0, sizeof(scan));
            int rc = devctl(lidar_fd, DCMD_AEGIS_GET_SCAN, &scan, sizeof(scan), NULL);
            if (rc != EOK) {
                close(lidar_fd);
                lidar_fd = -1;
                sleep_ms(5);
                continue;
            }
            if (scan.tick > 0 && scan.tick != last_tick) {
                aegis_cmd_t cmd;
                compute_control(&scan, &cmd);
                int brc = devctl(brake_fd, DCMD_AEGIS_SET_CMD, &cmd, sizeof(cmd), NULL);
                if (brc != EOK) {
                    close(brake_fd);
                    brake_fd = -1;
                } else {
                    last_tick = scan.tick;
                }
            }
        }
        sleep_ms(3);
    }
}
