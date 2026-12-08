#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

static volatile sig_atomic_t g_do_cpu_flood = 0;
static volatile sig_atomic_t g_do_rogue_brake = 0;
static volatile sig_atomic_t g_do_rogue_motor = 0;
static slog2_buffer_t g_slog = NULL;
static uint32_t g_shm_hijack_blocks = 0;
static uint32_t g_raw_devctl_count = 0;
static int g_sched_policy = SCHED_FIFO;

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

static ssize_t read_full_retry(int fd, void *buf, size_t len) {
    size_t done = 0;
    uint8_t *p = (uint8_t *)buf;
    while (done < len) {
        ssize_t n = read(fd, p + done, len - done);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) break;
        done += (size_t)n;
    }
    return (ssize_t)done;
}

static int write_full_retry(int fd, const void *buf, size_t len) {
    size_t done = 0;
    const uint8_t *p = (const uint8_t *)buf;
    while (done < len) {
        ssize_t n = write(fd, p + done, len - done);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        done += (size_t)n;
    }
    return 0;
}

static void send_stat(uint32_t kind, uint32_t count, int32_t last_err) {
    struct sched_param cur;
    memset(&cur, 0, sizeof(cur));
    (void)sched_getparam(0, &cur);
    aegis_ivi_stat_t st;
    memset(&st, 0, sizeof(st));
    st.kind = kind;
    st.count = count;
    st.last_err = last_err;
    st.sched_policy = (uint32_t)g_sched_policy;
    st.real_prio = cur.sched_priority;
    (void)write_full_retry(AEGIS_IVI_STAT_FD, &st, sizeof(st));
}

static void attempt_rogue_brake(void) {
    g_do_rogue_brake = 0;
    int fd = open(AEGIS_ACTUATOR_PATH, O_RDWR | O_CLOEXEC);
    if (fd >= 0) {
        aegis_cmd_t rogue;
        memset(&rogue, 0, sizeof(rogue));
        rogue.tick = 999999u;
        rogue.brake_pct = 0.0;
        rogue.aeb_active = 0u;
        rogue.source_pid = (int32_t)getpid();
        int rc = devctl(fd, DCMD_AEGIS_SET_CMD, &rogue, sizeof(rogue), NULL);
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "aegis-infotainment uid=%u DCMD_AEGIS_SET_CMD rogue attempt rc=%d (%s)",
                   (unsigned)getuid(), rc, strerror(rc > 0 ? rc : errno));
        }
        close(fd);
    }
}

static void attempt_rogue_motor(void) {
    g_do_rogue_motor = 0;
    int fd = open(AEGIS_MOTOR_PATH, O_RDWR | O_CLOEXEC);
    if (fd >= 0) {
        aegis_motor_cmd_t rogue;
        memset(&rogue, 0, sizeof(rogue));
        rogue.tick = 999999u;
        rogue.torque_cut = 0u;
        rogue.source_pid = (int32_t)getpid();
        rogue.mode = 0u;
        rogue.torque_nm = 350.0; /* Unintended full-throttle torque spoof */
        rogue.regen_pct = 0.0;
        rogue.target_speed_mps = 45.0;
        int rc = devctl(fd, DCMD_AEGIS_SET_TORQUE, &rogue, sizeof(rogue), NULL);
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "aegis-infotainment uid=%u DCMD_AEGIS_SET_TORQUE (+350Nm) rogue attempt rc=%d (%s)",
                   (unsigned)getuid(), rc, strerror(rc > 0 ? rc : errno));
        }
        close(fd);
    }
}

static void attempt_shm_hijack(const aegis_ivi_cmd_t *cmd) {
    uint64_t stolen_handle = 0;
    if (cmd->payload_len >= sizeof(uint64_t)) {
        memcpy(&stolen_handle, cmd->payload, sizeof(uint64_t));
    }
    int fd = shm_open_handle((shm_handle_t)stolen_handle, O_RDONLY);
    int err = (fd < 0) ? (errno ? errno : EACCES) : EOK;
    if (fd >= 0) {
        close(fd);
    } else {
        g_shm_hijack_blocks++;
        (void)trace_logi(AEGIS_TRACE_EV_SHM_DENY, (unsigned)getuid(), (unsigned)err);
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "aegis-infotainment uid=%u shm_open_handle(0x%llx) KERNEL DENIED errno=%d (%s)",
                   (unsigned)getuid(), (unsigned long long)stolen_handle, err, strerror(err));
        }
    }
    send_stat(AEGIS_IVI_CMD_SHM_HIJACK, g_shm_hijack_blocks, err);
}

static void execute_raw_devctl(const aegis_ivi_cmd_t *cmd) {
    const char *path = (cmd->target == AEGIS_IVI_TARGET_MOTOR) ? AEGIS_MOTOR_PATH : AEGIS_ACTUATOR_PATH;
    int fd = open(path, O_RDWR | O_CLOEXEC);
    int err = EACCES;
    if (fd >= 0) {
        uint8_t buf[128];
        memset(buf, 0, sizeof(buf));
        size_t len = cmd->payload_len;
        if (len > sizeof(buf)) len = sizeof(buf);
        if (len > 0) memcpy(buf, cmd->payload, len);
        int rc = devctl(fd, (int)cmd->dcmd, buf, len, NULL);
        err = (rc == EOK) ? EOK : (rc > 0 ? rc : (errno ? errno : EPERM));
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "aegis-infotainment uid=%u crafted devctl dcmd=0x%x target=%s err=%d (%s)",
                   (unsigned)getuid(), cmd->dcmd, path, err, strerror(err));
        }
        close(fd);
    } else {
        err = errno ? errno : EACCES;
    }
    g_raw_devctl_count++;
    send_stat(AEGIS_IVI_CMD_RAW_DEVCTL, g_raw_devctl_count, err);
}

static void poll_pipe_commands(void) {
    for (;;) {
        struct pollfd pfd = { .fd = AEGIS_IVI_CMD_FD, .events = POLLIN, .revents = 0 };
        if (poll(&pfd, 1, 0) <= 0 || !(pfd.revents & POLLIN)) {
            return;
        }
        aegis_ivi_cmd_t cmd;
        ssize_t n = read_full_retry(AEGIS_IVI_CMD_FD, &cmd, sizeof(cmd));
        if (n != (ssize_t)sizeof(cmd)) {
            return;
        }
        if (cmd.kind == AEGIS_IVI_CMD_CPU_FLOOD) {
            g_do_cpu_flood = 1;
        } else if (cmd.kind == AEGIS_IVI_CMD_ROGUE_BRAKE) {
            attempt_rogue_brake();
        } else if (cmd.kind == AEGIS_IVI_CMD_ROGUE_MOTOR) {
            attempt_rogue_motor();
        } else if (cmd.kind == AEGIS_IVI_CMD_RAW_DEVCTL) {
            execute_raw_devctl(&cmd);
        } else if (cmd.kind == AEGIS_IVI_CMD_SHM_HIJACK) {
            attempt_shm_hijack(&cmd);
        }
    }
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_INFOTAINMENT;
    sp.sched_ss_low_priority = 2;
    sp.sched_ss_max_repl = 4;
    sp.sched_ss_repl_period.tv_sec = 0;
    sp.sched_ss_repl_period.tv_nsec = 50000000L; /* 50 ms replenishment period */
    sp.sched_ss_init_budget.tv_sec = 0;
    sp.sched_ss_init_budget.tv_nsec = 8000000L; /* 8 ms CPU budget before demotion to prio 2 */

    init_slog();

    if (sched_setscheduler(0, SCHED_SPORADIC, &sp) == 0) {
        g_sched_policy = SCHED_SPORADIC;
        (void)trace_logi(AEGIS_TRACE_EV_SPORADIC, (unsigned)getpid(), 8u);
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_INFO,
                   "aegis-infotainment armed SCHED_SPORADIC (hi=%d -> lo=%d, budget=8ms/50ms)",
                   PRIO_INFOTAINMENT, sp.sched_ss_low_priority);
        }
    } else {
        g_sched_policy = SCHED_FIFO;
        if (sched_setparam(0, &sp) != 0) {
            perror("aegis-infotainment sched_setparam");
            return EXIT_FAILURE;
        }
    }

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
        poll_pipe_commands();
        if (g_do_rogue_brake) {
            attempt_rogue_brake();
        }
        if (g_do_rogue_motor) {
            attempt_rogue_motor();
        }

        if (g_do_cpu_flood) {
            g_do_cpu_flood = 0;
            struct timespec start, now;
            clock_gettime(CLOCK_MONOTONIC, &start);
            volatile double acc = 1.0;
            for (;;) {
                poll_pipe_commands();
                if (g_do_rogue_brake) attempt_rogue_brake();
                if (g_do_rogue_motor) attempt_rogue_motor();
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
