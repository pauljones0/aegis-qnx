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
   across planning, motor drive, brake actuation, and internal infotainment worker threads. */
static pthread_mutex_t g_mono_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_worker_cv = PTHREAD_COND_INITIALIZER;

static volatile sig_atomic_t g_inject_segv = 0;
static volatile uint32_t g_worker_cpu_flood = 0;
static volatile uint32_t g_worker_rogue_brake = 0;
static volatile uint32_t g_worker_rogue_motor = 0;
static volatile uint32_t g_worker_rogue_brake_latched = 0;
static volatile uint32_t g_worker_rogue_motor_latched = 0;

/* Shared in-process actuator & motor inverter state (zero MMU/IPC boundary) */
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
        while (!g_worker_cpu_flood && !g_worker_rogue_brake && !g_worker_rogue_motor) {
            pthread_cond_wait(&g_worker_cv, &g_mono_lock);
        }
        uint32_t do_flood = g_worker_cpu_flood;
        g_worker_cpu_flood = 0;
        uint32_t do_rogue_brake = g_worker_rogue_brake;
        uint32_t do_rogue_motor = g_worker_rogue_motor;
        g_worker_rogue_brake = 0;
        g_worker_rogue_motor = 0;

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

        if (do_rogue_brake) {
            /* Spatial/privilege interference: shared address space lets worker zero AEB */
            g_worker_rogue_brake_latched = 1;
            g_shared_actuator.brake_pct = 0.0;
            g_shared_actuator.aeb_active = 0;
        }
        if (do_rogue_motor) {
            /* Spatial/privilege interference: shared address space injects +350 N*m full throttle */
            g_worker_rogue_motor_latched = 1;
            g_shared_actuator.motor_torque_nm = 350.0;
            g_shared_actuator.brake_pct = 0.0;
            g_shared_actuator.aeb_active = 0;
            g_shared_actuator.flags = 0;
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

        if (req.fault_cmd & (MONO_FAULT_CPU_FLOOD | MONO_FAULT_ROGUE_BRAKE | MONO_FAULT_ROGUE_MOTOR)) {
            pthread_mutex_lock(&g_mono_lock);
            if (req.fault_cmd & MONO_FAULT_CPU_FLOOD) g_worker_cpu_flood = 1;
            if (req.fault_cmd & MONO_FAULT_ROGUE_BRAKE) g_worker_rogue_brake = 1;
            if (req.fault_cmd & MONO_FAULT_ROGUE_MOTOR) g_worker_rogue_motor = 1;
            pthread_cond_signal(&g_worker_cv);
            pthread_mutex_unlock(&g_mono_lock);
            sched_yield();
        }

        aegis_cmd_t cmd;
        aegis_compute_control(&req.scan, (int32_t)getpid(), &cmd);

        pthread_mutex_lock(&g_mono_lock);
        if (req.has_override) {
            g_shared_actuator = cmd;
            double ob = aegis_isfinite(req.override_brake_pct) ? req.override_brake_pct : 0.0;
            double ot = aegis_isfinite(req.override_torque_nm) ? req.override_torque_nm : 0.0;
            if (ob < 0.0) ob = 0.0;
            if (ob > 100.0) ob = 100.0;
            if (ot < -600.0) ot = -600.0;
            if (ot > 600.0) ot = 600.0;
            g_shared_actuator.brake_pct = ob;
            g_shared_actuator.motor_torque_nm = ot;
            if (ob < 1.0) g_shared_actuator.aeb_active = 0;
        } else {
            if (!g_worker_rogue_brake_latched && !g_worker_rogue_motor_latched) {
                g_shared_actuator = cmd;
            } else if (g_worker_rogue_motor_latched) {
                g_shared_actuator.tick = cmd.tick;
                g_shared_actuator.motor_torque_nm = 350.0;
                g_shared_actuator.brake_pct = 0.0;
                g_shared_actuator.aeb_active = 0;
            } else {
                g_shared_actuator.tick = cmd.tick;
                g_shared_actuator.motor_torque_nm = cmd.motor_torque_nm;
                g_shared_actuator.brake_pct = 0.0;
                g_shared_actuator.aeb_active = 0;
            }
        }
        aegis_cmd_t out_cmd = g_shared_actuator;
        pthread_mutex_unlock(&g_mono_lock);

        if (write_full(STDOUT_FILENO, &out_cmd, sizeof(out_cmd)) <= 0) {
            return EXIT_FAILURE;
        }
    }
}
