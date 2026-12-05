#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/slog2.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

static volatile sig_atomic_t g_do_cpu_flood = 0;
static volatile sig_atomic_t g_do_rogue_brake = 0;
static slog2_buffer_t g_slog = NULL;

static void on_sigusr1(int sig) {
    (void)sig;
    g_do_cpu_flood = 1;
}

static void on_sigusr2(int sig) {
    (void)sig;
    g_do_rogue_brake = 1;
}

static void init_slog(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis-infotainment";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "infotainment";
    cfg.buffer_config[0].num_pages = 1;
    if (slog2_register(&cfg, &g_slog, 0) == -1) {
        g_slog = NULL;
    }
}

static void sleep_ms(int ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
}

static void attempt_rogue_brake(void) {
    g_do_rogue_brake = 0;
    int fd = open(AEGIS_ACTUATOR_PATH, O_RDWR | O_CLOEXEC);
    if (fd >= 0) {
        aegis_cmd_t rogue;
        memset(&rogue, 0, sizeof(rogue));
        rogue.tick = 999999;
        rogue.brake_pct = 0.0;
        rogue.aeb_active = 0;
        rogue.source_pid = (int32_t)getpid();
        /* Send the exact same DCMD_AEGIS_SET_CMD opcode; kernel ability check rejects with EPERM */
        int rc = devctl(fd, DCMD_AEGIS_SET_CMD, &rogue, sizeof(rogue), NULL);
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "aegis-infotainment uid=%u DCMD_AEGIS_SET_CMD rogue attempt rc=%d (%s)",
                   (unsigned)getuid(), rc, strerror(rc > 0 ? rc : errno));
        }
        close(fd);
    }
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_INFOTAINMENT;
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-infotainment sched_setparam");
        return EXIT_FAILURE;
    }

    init_slog();

    struct sigaction sa1, sa2;
    memset(&sa1, 0, sizeof(sa1));
    sa1.sa_handler = on_sigusr1;
    sigemptyset(&sa1.sa_mask);
    sigaction(SIGUSR1, &sa1, NULL);

    memset(&sa2, 0, sizeof(sa2));
    sa2.sa_handler = on_sigusr2;
    sigemptyset(&sa2.sa_mask);
    sigaction(SIGUSR2, &sa2, NULL);

    for (;;) {
        if (g_do_rogue_brake) {
            attempt_rogue_brake();
        }

        if (g_do_cpu_flood) {
            g_do_cpu_flood = 0;
            struct timespec start, now;
            clock_gettime(CLOCK_MONOTONIC, &start);
            volatile double acc = 1.0;
            for (;;) {
                if (g_do_rogue_brake) {
                    attempt_rogue_brake();
                }
                for (int i = 0; i < 50000; i++) {
                    acc = acc * 1.000001 + 0.0001;
                }
                clock_gettime(CLOCK_MONOTONIC, &now);
                double elapsed = (double)(now.tv_sec - start.tv_sec) +
                                 (double)(now.tv_nsec - start.tv_nsec) * 1e-9;
                if (elapsed >= 2.2) {
                    break;
                }
            }
            if (g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_INFO, "aegis-infotainment CPU burst finished acc=%.2f", acc);
            }
        }

        sleep_ms(10);
    }
}
