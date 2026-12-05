#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

/* Monolithic baseline: same priority (10) as infotainment, sharing one address space & mutex
   across planning, actuation, and internal infotainment worker threads. */
static pthread_mutex_t g_mono_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_worker_cv = PTHREAD_COND_INITIALIZER;

static volatile sig_atomic_t g_inject_segv = 0;
static volatile uint32_t g_worker_cpu_flood = 0;
static volatile uint32_t g_worker_rogue_write = 0;
static volatile uint32_t g_worker_rogue_latched = 0;

/* Shared in-process actuator state (zero MMU/IPC boundary inside single process) */
static aegis_cmd_t g_shared_actuator;

static void on_sigusr1(int sig) {
    (void)sig;
    g_inject_segv = 1;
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

static void *mono_infotainment_worker(void *arg) {
    (void)arg;
    for (;;) {
        pthread_mutex_lock(&g_mono_lock);
        while (!g_worker_cpu_flood && !g_worker_rogue_write) {
            pthread_cond_wait(&g_worker_cv, &g_mono_lock);
        }
        uint32_t do_flood = g_worker_cpu_flood;
        g_worker_cpu_flood = 0;
        uint32_t do_rogue = g_worker_rogue_write;

        if (do_flood) {
            /* Temporal interference: in-process thread holds shared monolith lock during compute burst */
            struct timespec start, now;
            clock_gettime(CLOCK_MONOTONIC, &start);
            volatile double acc = 1.0;
            for (;;) {
                for (int i = 0; i < 40000; i++) {
                    acc = acc * 1.000001 + 0.0001;
                }
                clock_gettime(CLOCK_MONOTONIC, &now);
                double elapsed = (double)(now.tv_sec - start.tv_sec) +
                                 (double)(now.tv_nsec - start.tv_nsec) * 1e-9;
                if (elapsed >= 2.2) {
                    break;
                }
            }
            (void)acc;
        }

        if (do_rogue) {
            /* Spatial/privilege interference: shared address space allows worker thread to zero actuator */
            g_worker_rogue_latched = 1;
            g_shared_actuator.brake_pct = 0.0;
            g_shared_actuator.aeb_active = 0;
        }
        pthread_mutex_unlock(&g_mono_lock);

        struct timespec ts = { .tv_sec = 0, .tv_nsec = 5000000L };
        nanosleep(&ts, NULL);
    }
    return NULL;
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_MONO;
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-mono sched_setparam");
        return EXIT_FAILURE;
    }

    memset(&g_shared_actuator, 0, sizeof(g_shared_actuator));

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigusr1;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGUSR1, &sa, NULL);

    pthread_t worker;
    if (pthread_create(&worker, NULL, mono_infotainment_worker, NULL) != 0) {
        perror("aegis-mono pthread_create");
        return EXIT_FAILURE;
    }

    for (;;) {
        aegis_mono_req_t req;
        ssize_t r = read_full(STDIN_FILENO, &req, sizeof(req));
        if (r <= 0) {
            return EXIT_SUCCESS;
        }
        if (g_inject_segv) {
            volatile int *bad_ptr = NULL;
            *bad_ptr = 0xDEAD; /* Monolithic pointer fault terminates entire process */
        }

        if (req.fault_cmd & (MONO_FAULT_CPU_FLOOD | MONO_FAULT_ROGUE_BRAKE)) {
            pthread_mutex_lock(&g_mono_lock);
            if (req.fault_cmd & MONO_FAULT_CPU_FLOOD) g_worker_cpu_flood = 1;
            if (req.fault_cmd & MONO_FAULT_ROGUE_BRAKE) g_worker_rogue_write = 1;
            pthread_cond_signal(&g_worker_cv);
            pthread_mutex_unlock(&g_mono_lock);
            sched_yield();
        }

        aegis_cmd_t cmd;
        aegis_compute_control(&req.scan, (int32_t)getpid(), &cmd);

        pthread_mutex_lock(&g_mono_lock);
        if (!g_worker_rogue_latched) {
            g_shared_actuator = cmd;
        }
        aegis_cmd_t out_cmd = g_shared_actuator;
        pthread_mutex_unlock(&g_mono_lock);

        if (write_full(STDOUT_FILENO, &out_cmd, sizeof(out_cmd)) <= 0) {
            return EXIT_FAILURE;
        }
    }
}
