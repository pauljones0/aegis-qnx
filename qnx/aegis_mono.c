#include <errno.h>
#include <math.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "aegis_proto.h"

static volatile sig_atomic_t g_inject_segv = 0;
static volatile sig_atomic_t g_rogue_override = 0;

static void on_sigusr1(int sig) {
    (void)sig;
    g_inject_segv = 1;
}

static void on_sigusr2(int sig) {
    (void)sig;
    g_rogue_override = 1;
}

static ssize_t read_full(int fd, void *buf, size_t len) {
    size_t done = 0;
    char *p = (char *)buf;
    while (done < len) {
        ssize_t n = read(fd, p + done, len - done);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            return n;
        }
        done += (size_t)n;
    }
    return (ssize_t)done;
}

static ssize_t write_full(int fd, const void *buf, size_t len) {
    size_t done = 0;
    const char *p = (const char *)buf;
    while (done < len) {
        ssize_t n = write(fd, p + done, len - done);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            return n;
        }
        done += (size_t)n;
    }
    return (ssize_t)done;
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_MONO;
    sched_setparam(0, &sp);

    struct sigaction sa, sa2;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigusr1;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGUSR1, &sa, NULL);

    memset(&sa2, 0, sizeof(sa2));
    sa2.sa_handler = on_sigusr2;
    sigemptyset(&sa2.sa_mask);
    sigaction(SIGUSR2, &sa2, NULL);

    for (;;) {
        aegis_scan_t scan;
        ssize_t r = read_full(STDIN_FILENO, &scan, sizeof(scan));
        if (r <= 0) {
            return EXIT_SUCCESS;
        }
        if (g_inject_segv) {
            volatile int *bad_ptr = NULL;
            *bad_ptr = 0xDEAD; /* Monolithic pointer fault terminates entire process */
        }

        aegis_cmd_t cmd;
        memset(&cmd, 0, sizeof(cmd));
        cmd.tick = scan.tick;
        cmd.source_pid = (int32_t)getpid();

        double steer = -0.18 * scan.lane_offset_m;
        if (steer > 0.35) steer = 0.35;
        if (steer < -0.35) steer = -0.35;
        cmd.steer_rad = steer;

        double brake = 0.0;
        uint32_t aeb = 0;
        if (scan.hazard_active) {
            double closing = scan.ego_speed_mps - scan.obstacle_rel_mps;
            if (closing < 0.1) closing = 0.1;
            double ttc = scan.obstacle_dist_m / closing;
            if (scan.obstacle_dist_m <= 18.0 || ttc <= 1.6) {
                brake = 100.0;
                aeb = 1;
            } else if (scan.obstacle_dist_m <= 38.0 || ttc <= 2.6) {
                brake = 85.0;
                aeb = 1;
            } else {
                brake = 45.0;
            }
        }
        if (g_rogue_override) {
            /* Monolithic architecture: shared address space lacks IPC/credential isolation,
               so an untrusted module can override braking directly. */
            brake = 0.0;
            aeb = 0;
        }
        cmd.brake_pct = brake;
        cmd.aeb_active = aeb;

        if (write_full(STDOUT_FILENO, &cmd, sizeof(cmd)) <= 0) {
            return EXIT_FAILURE;
        }
    }
}
