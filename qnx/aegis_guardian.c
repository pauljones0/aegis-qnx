#include <arpa/inet.h>
#include <ctype.h>
#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <secpol/secpol.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <limits.h>

extern char **environ;
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/procfs.h>
#include <sys/procmgr.h>
#include <sys/resource.h>
#include <sys/slog2.h>
#include <sys/socket.h>
#include <sys/states.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

#define PULSE_PROC_DEATH (_PULSE_CODE_MINAVAIL + 1)

typedef struct {
    const char *name;
    const char *bin;
    const char *default_secpol_type;
    pid_t pid;
    int   alive;
    int   last_signal;
    int   restarts;
    int   prio;
    int   real_prio;
    int   policy;
    int   state;
    int   respawn_at_tick;
    uid_t uid;
    gid_t gid;
    char  secpol_type[40];
} proc_entry_t;

enum {
    IDX_BRAKE = 0,
    IDX_MOTOR = 1,
    IDX_LIDAR = 2,
    IDX_PLANNER = 3,
    IDX_INFOTAINMENT = 4,
    NUM_QNX_PROCS = 5
};

static proc_entry_t g_procs[NUM_QNX_PROCS] = {
    {"brake",        "/proc/boot/aegis-brake",        "aegis_brake_t",   -1, 0, 0, 0, PRIO_BRAKE,        PRIO_BRAKE,        SCHED_FIFO,     0, -1, AEGIS_BRAKE_UID,        AEGIS_BRAKE_GID,        "aegis_brake_t"},
    {"motor",        "/proc/boot/aegis-motor",        "aegis_motor_t",   -1, 0, 0, 0, PRIO_MOTOR,        PRIO_MOTOR,        SCHED_FIFO,     0, -1, AEGIS_MOTOR_UID,        AEGIS_MOTOR_GID,        "aegis_motor_t"},
    {"lidar",        "/proc/boot/aegis-lidar",        "aegis_lidar_t",   -1, 0, 0, 0, PRIO_LIDAR,        PRIO_LIDAR,        SCHED_FIFO,     0, -1, AEGIS_LIDAR_UID,        AEGIS_LIDAR_GID,        "aegis_lidar_t"},
    {"planner",      "/proc/boot/aegis-planner",      "aegis_planner_t", -1, 0, 0, 0, PRIO_PLANNER,      PRIO_PLANNER,      SCHED_FIFO,     0, -1, AEGIS_PLANNER_UID,      AEGIS_PLANNER_GID,      "aegis_planner_t"},
    {"infotainment", "/proc/boot/aegis-infotainment", "aegis_ivi_t",     -1, 0, 0, 0, PRIO_INFOTAINMENT, PRIO_INFOTAINMENT, SCHED_SPORADIC, 0, -1, AEGIS_INFOTAINMENT_UID, AEGIS_INFOTAINMENT_GID, "aegis_ivi_t"},
};

static pid_t    g_mono_pid = -1;
static int      g_mono_alive = 0;
static int      g_mono_last_sig = 0;
static int      g_mono_in_fd = -1;
static int      g_mono_out_fd = -1;
static uint32_t g_mono_pending_fault = MONO_FAULT_NONE;
static uint32_t g_mono_has_override = 0;
static double   g_mono_override_brake = 0.0;
static double   g_mono_override_torque = 0.0;

static int      g_ivi_cmd_fd = -1;
static int      g_ivi_stat_fd = -1;
static int      g_lidar_fd = -1;
static int      g_motor_fd = -1;
static int      g_brake_fd = -1;
static uint32_t g_tick = 0;
static uint32_t g_total_respawns = 0;
static uint32_t g_prev_brake_rogue = 0;
static uint32_t g_prev_motor_rogue = 0;
static uint32_t g_prev_brake_wd = 0;
static uint32_t g_prev_motor_wd = 0;
static int      g_respawn_window = 0;

static uint32_t g_secpol_id = 0;
static int      g_secpol_active = 0;
static int      g_secpol_immutable = 0;
static uint32_t g_shm_hijack_blocks = 0;
static int32_t  g_shm_hijack_err = 0;
static int32_t  g_last_raw_devctl_err = EPERM;
static uint32_t g_raw_devctl_seq = 0;
static uint32_t g_wire_corr_seq = 1;

static inline int devctl_err(int rc) {
    return (rc == EOK) ? EOK : (rc > 0 ? rc : (errno ? errno : EPERM));
}

static inline int is_allowed_fault_sig(uint32_t sig) {
    return sig == SIGKILL || sig == SIGTERM || sig == SIGUSR1 || sig == SIGUSR2 || sig == SIGINT;
}

static int      g_brake_ability = -1;
static int      g_motor_write_ability = -1;
static int      g_lidar_write_ability = -1;
static int      g_lidar_read_ability = -1;
static int      g_status_ability = -1;
static int      g_motor_status_ability = -1;

static int      g_in_reset = 0;
static pid_t    g_tracelogger_pid = -1;
static char     g_trace_path[128] = "/dev/shmem/aegis_live.kev";
static slog2_buffer_t g_slog = NULL;

static int g_chid = -1;
static int g_notify_id = -1;
static volatile sig_atomic_t g_shutdown = 0;
static uint64_t g_crash_window_ns[NUM_QNX_PROCS];
static uint64_t g_respawn_not_before_ns[NUM_QNX_PROCS];
static uint32_t g_rapid_crashes[NUM_QNX_PROCS];
static uint64_t g_alive_since_ns[NUM_QNX_PROCS];

static void on_shutdown_signal(int sig) {
    (void)sig;
    g_shutdown = 1;
}

static uint64_t monotonic_ns(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
    return (uint64_t)now.tv_sec * 1000000000ULL + (uint64_t)now.tv_nsec;
}

#define MAX_EVENTS 16
typedef struct {
    uint32_t tick;
    char msg[192];
} event_item_t;
static event_item_t g_events[MAX_EVENTS];
static int g_event_count = 0;

#define MAX_WIRE_TAPS 24
typedef struct {
    char op[48];
    char target[40];
    int  err;
    uint32_t corr_id;
    char hex[192];
} wire_tap_t;
static wire_tap_t g_wire_taps[MAX_WIRE_TAPS];
static int g_wire_tap_count = 0;

static void set_cloexec(int fd) {
    if (fd >= 0) {
        int fl = fcntl(fd, F_GETFD);
        if (fl >= 0) (void)fcntl(fd, F_SETFD, fl | FD_CLOEXEC);
    }
}

static ssize_t read_full_retry(int fd, void *buf, size_t len) {
    size_t done = 0;
    char *p = (char *)buf;
    while (done < len) {
        ssize_t n = read(fd, p + done, len - done);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return (ssize_t)done;
        done += (size_t)n;
    }
    return (ssize_t)done;
}

static int write_full_retry(int fd, const void *buf, size_t len) {
    size_t done = 0;
    const char *p = (const char *)buf;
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

static pid_t waitpid_retry(pid_t pid, int *status, int options) {
    pid_t rc;
    do {
        rc = waitpid(pid, status, options);
    } while (rc == -1 && errno == EINTR);
    return rc;
}

static void append_fmt(char *buf, size_t cap, size_t *pos, const char *fmt, ...)
    __attribute__((format(printf, 4, 5)));
static void append_fmt(char *buf, size_t cap, size_t *pos, const char *fmt, ...) {
    if (*pos >= cap) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf + *pos, cap - *pos, fmt, ap);
    va_end(ap);
    if (n > 0) {
        size_t adv = (size_t)n;
        if (*pos + adv >= cap) {
            *pos = cap - 1;
            buf[*pos] = '\0';
        } else {
            *pos += adv;
        }
    }
}

static void append_json_escaped(char *buf, size_t cap, size_t *pos, const char *s) {
    while (*s && *pos + 2 < cap) {
        unsigned char c = (unsigned char)*s++;
        if (c == '"' || c == '\\') {
            append_fmt(buf, cap, pos, "\\%c", c);
        } else if (c >= 0x20) {
            append_fmt(buf, cap, pos, "%c", c);
        }
    }
}

static void push_event(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void push_event(const char *fmt, ...) {
    char buf[192];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);

    if (g_event_count < MAX_EVENTS) {
        g_events[g_event_count].tick = g_tick;
        snprintf(g_events[g_event_count].msg, sizeof(g_events[0].msg), "%s", buf);
        g_event_count++;
    }
    if (g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_INFO, "[tick=%u] %s", g_tick, buf);
    }
}

static void push_wire_tap(const char *op, const char *target, int err, const void *data, size_t len) {
    if (g_wire_tap_count >= MAX_WIRE_TAPS || data == NULL || len == 0) return;
    wire_tap_t *t = &g_wire_taps[g_wire_tap_count++];
    snprintf(t->op, sizeof(t->op), "%s", op);
    snprintf(t->target, sizeof(t->target), "%s", target);
    t->err = err;
    t->corr_id = g_wire_corr_seq++;
    (void)trace_logi(AEGIS_TRACE_EV_CORR, g_tick, t->corr_id);
    size_t max_bytes = len;
    if (max_bytes > 80) max_bytes = 80;
    const uint8_t *b = (const uint8_t *)data;
    size_t p = 0;
    for (size_t i = 0; i < max_bytes && p + 2 < sizeof(t->hex); i++) {
        snprintf(t->hex + p, sizeof(t->hex) - p, "%02x", b[i]);
        p += 2;
    }
    t->hex[p] = '\0';
}

static void sleep_ms(int ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
}

static void init_slog(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis-guardian";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "guardian";
    cfg.buffer_config[0].num_pages = 2;
    if (slog2_register(&cfg, &g_slog, 0) == -1) {
        g_slog = NULL;
    }
}

static int create_or_lookup_ability(const char *name) {
    int id = procmgr_ability_create(name, PROCMGR_ADN_ROOT | PROCMGR_ADN_NONROOT);
    if (id < 0) {
        id = procmgr_ability_lookup(name);
    }
    return id;
}

static int lock_std_ability(unsigned aid, int allow) {
    unsigned op = allow ? PROCMGR_AOP_ALLOW : PROCMGR_AOP_DENY;
    return procmgr_ability(0,
        PROCMGR_ADN_NONROOT | op | PROCMGR_AOP_INHERIT_YES | aid,
        PROCMGR_ADN_NONROOT | PROCMGR_AOP_LOCK | PROCMGR_AOP_INHERIT_YES | aid,
        PROCMGR_AID_EOL);
}

static int child_target_prio(uid_t uid) {
    if (uid == AEGIS_BRAKE_UID) return PRIO_BRAKE;
    if (uid == AEGIS_MOTOR_UID) return PRIO_MOTOR;
    if (uid == AEGIS_LIDAR_UID) return PRIO_LIDAR;
    if (uid == AEGIS_PLANNER_UID) return PRIO_PLANNER;
    return PRIO_INFOTAINMENT;
}

static int configure_child_abilities(uid_t uid) {
    int max_prio = child_target_prio(uid);

    if (procmgr_ability(0,
            PROCMGR_ADN_NONROOT | PROCMGR_AOP_ALLOW | PROCMGR_AOP_SUBRANGE |
            PROCMGR_AOP_INHERIT_YES | PROCMGR_AID_PRIORITY,
            (uint64_t)1, (uint64_t)max_prio,
            PROCMGR_AID_EOL) != 0) {
        return 1;
    }
    if (procmgr_ability(0,
            PROCMGR_ADN_NONROOT | PROCMGR_AOP_LOCK | PROCMGR_AOP_INHERIT_YES | PROCMGR_AID_PRIORITY,
            PROCMGR_AID_EOL) != 0) {
        return 2;
    }

    int is_resmgr = (uid == AEGIS_BRAKE_UID || uid == AEGIS_MOTOR_UID || uid == AEGIS_LIDAR_UID);
    if (is_resmgr) {
        if (lock_std_ability(PROCMGR_AID_PATHSPACE, 1) != 0) return 3;
        if (lock_std_ability(PROCMGR_AID_PUBLIC_CHANNEL, 1) != 0) return 4;
        if (lock_std_ability(PROCMGR_AID_XPROCESS_ABLE, 1) != 0) return 5;
        if (lock_std_ability(PROCMGR_AID_TRACE, 1) != 0) return 10;
    } else {
        if (lock_std_ability(PROCMGR_AID_PATHSPACE, 0) != 0) return 3;
        if (lock_std_ability(PROCMGR_AID_XPROCESS_ABLE, 0) != 0) return 5;
        if (lock_std_ability(PROCMGR_AID_TRACE, 0) != 0) return 10;
    }

    if (g_brake_ability >= 0 &&
        lock_std_ability((unsigned)g_brake_ability, uid == AEGIS_PLANNER_UID) != 0) {
        return 6;
    }
    if (g_motor_write_ability >= 0 &&
        lock_std_ability((unsigned)g_motor_write_ability,
                         uid == AEGIS_PLANNER_UID || uid == AEGIS_BRAKE_UID) != 0) {
        return 11;
    }
    if (g_lidar_read_ability >= 0 &&
        lock_std_ability((unsigned)g_lidar_read_ability, uid == AEGIS_PLANNER_UID) != 0) {
        return 7;
    }
    if (g_lidar_write_ability >= 0 &&
        lock_std_ability((unsigned)g_lidar_write_ability, 0) != 0) {
        return 8;
    }
    if (g_status_ability >= 0 &&
        lock_std_ability((unsigned)g_status_ability, 0) != 0) {
        return 9;
    }
    if (g_motor_status_ability >= 0 &&
        lock_std_ability((unsigned)g_motor_status_ability, 0) != 0) {
        return 12;
    }
    return 0;
}

static pid_t spawn_ecu_posix(const char *bin, uid_t uid, gid_t gid, const char *secpol_type,
                             int dup0_src, int dup0_dst, int dup1_src, int dup1_dst,
                             int close0, int close1) {
    posix_spawnattr_t attr;
    if (posix_spawnattr_init(&attr) != 0) return -1;

    int t0 = (dup0_dst >= 0 && dup0_src >= 0) ? fcntl(dup0_src, F_DUPFD_CLOEXEC, 10) : -1;
    int t1 = (dup1_dst >= 0 && dup1_src >= 0) ? fcntl(dup1_src, F_DUPFD_CLOEXEC, 10) : -1;
    if ((dup0_dst >= 0 && t0 < 0) || (dup1_dst >= 0 && t1 < 0)) {
        if (t0 >= 0) close(t0);
        if (t1 >= 0) close(t1);
        posix_spawnattr_destroy(&attr);
        return -1;
    }

    posix_spawn_file_actions_t fact;
    int use_fact = (t0 >= 0 || t1 >= 0 || close0 >= 0 || close1 >= 0);
    if (use_fact) {
        if (posix_spawn_file_actions_init(&fact) != 0) {
            if (t0 >= 0) close(t0);
            if (t1 >= 0) close(t1);
            posix_spawnattr_destroy(&attr);
            return -1;
        }
        if (t0 >= 0) (void)posix_spawn_file_actions_adddup2(&fact, t0, dup0_dst);
        if (t1 >= 0) (void)posix_spawn_file_actions_adddup2(&fact, t1, dup1_dst);
        if (dup0_src >= 0 && dup0_src != dup0_dst) (void)posix_spawn_file_actions_addclose(&fact, dup0_src);
        if (dup1_src >= 0 && dup1_src != dup1_dst) (void)posix_spawn_file_actions_addclose(&fact, dup1_src);
        if (close0 >= 0) (void)posix_spawn_file_actions_addclose(&fact, close0);
        if (close1 >= 0) (void)posix_spawn_file_actions_addclose(&fact, close1);
    }

    struct sched_param csp;
    memset(&csp, 0, sizeof(csp));
    csp.sched_priority = child_target_prio(uid);
    (void)posix_spawnattr_setschedpolicy(&attr, SCHED_FIFO);
    (void)posix_spawnattr_setschedparam(&attr, &csp);
    short fl = 0;
    (void)posix_spawnattr_getflags(&attr, &fl);
    (void)posix_spawnattr_setflags(&attr, (short)(fl | POSIX_SPAWN_SETSCHEDULER | POSIX_SPAWN_SETSCHEDPARAM));

    if (secpol_type != NULL) {
        int trc = secpol_posix_spawnattr_settypeid(NULL, &attr, secpol_type, SECPOL_TYPE_NAME);
        if (trc != 0) {
            if (g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_ERROR, "secpol_posix_spawnattr_settypeid(%s) failed rc=%d", secpol_type, trc);
            }
            if (g_secpol_active) {
                if (t0 >= 0) close(t0);
                if (t1 >= 0) close(t1);
                if (use_fact) posix_spawn_file_actions_destroy(&fact);
                posix_spawnattr_destroy(&attr);
                return -1;
            }
        }
    }
    int crc = posix_spawnattr_setcred(&attr, uid, gid);
    if (crc != 0) {
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_ERROR, "posix_spawnattr_setcred(%u:%u) failed rc=%d", (unsigned)uid, (unsigned)gid, crc);
        }
        if (t0 >= 0) close(t0);
        if (t1 >= 0) close(t1);
        if (use_fact) posix_spawn_file_actions_destroy(&fact);
        posix_spawnattr_destroy(&attr);
        return -1;
    }
    uint32_t xf = 0;
    (void)posix_spawnattr_getxflags(&attr, &xf);
    (void)posix_spawnattr_setxflags(&attr, xf | POSIX_SPAWN_SETCRED);

    pid_t pid = -1;
    char *const argv[] = {(char *)bin, NULL};
    int rc = posix_spawn(&pid, bin, use_fact ? &fact : NULL, &attr, argv, environ);
    if (t0 >= 0) close(t0);
    if (t1 >= 0) close(t1);
    if (use_fact) posix_spawn_file_actions_destroy(&fact);
    posix_spawnattr_destroy(&attr);
    if (rc != 0 && g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_ERROR, "posix_spawn(%s type=%s) failed rc=%d (%s)",
               bin, secpol_type ? secpol_type : "-", rc, strerror(rc));
    }
    return (rc == 0) ? pid : -1;
}

static void prepare_and_exec_child(const char *bin, uid_t uid, gid_t gid, const char *secpol_type) {
    (void)secpol_type;
    struct rlimit rl = { .rlim_cur = 0, .rlim_max = 0 };
    (void)setrlimit(RLIMIT_CORE, &rl);

    struct sched_param csp;
    memset(&csp, 0, sizeof(csp));
    csp.sched_priority = child_target_prio(uid);
    if (sched_setparam(0, &csp) != 0) _exit(124);

    int ab_step = configure_child_abilities(uid);
    if (ab_step != 0) _exit(100 + ab_step);
    if (gid != 0 && setgid(gid) != 0) _exit(125);
    if (uid != 0 && setuid(uid) != 0) _exit(125);

    char *const argv[] = {(char *)bin, NULL};
    execv(bin, argv);
    _exit(127);
}

static pid_t spawn_with_ivi_pipe(const char *bin, uid_t uid, gid_t gid, const char *secpol_type) {
    int p2c[2] = {-1, -1};
    int c2p[2] = {-1, -1};
    if (pipe(p2c) != 0) return -1;
    if (pipe(c2p) != 0) {
        close(p2c[0]); close(p2c[1]);
        return -1;
    }
    set_cloexec(p2c[1]);
    set_cloexec(c2p[0]);

    pid_t pid = -1;
    if (g_secpol_active) {
        pid = spawn_ecu_posix(bin, uid, gid, secpol_type,
                              p2c[0], AEGIS_IVI_CMD_FD, c2p[1], AEGIS_IVI_STAT_FD,
                              p2c[1], c2p[0]);
    } else {
        pid = fork();
        if (pid == 0) {
            if (p2c[0] != AEGIS_IVI_CMD_FD) {
                dup2(p2c[0], AEGIS_IVI_CMD_FD);
                close(p2c[0]);
            }
            if (c2p[1] != AEGIS_IVI_STAT_FD) {
                dup2(c2p[1], AEGIS_IVI_STAT_FD);
                close(c2p[1]);
            }
            close(p2c[1]);
            close(c2p[0]);
            prepare_and_exec_child(bin, uid, gid, secpol_type);
        }
    }
    if (pid < 0) {
        close(p2c[0]); close(p2c[1]);
        close(c2p[0]); close(c2p[1]);
        return -1;
    }
    close(p2c[0]);
    close(c2p[1]);
    int fl = fcntl(c2p[0], F_GETFL);
    if (fl >= 0) (void)fcntl(c2p[0], F_SETFL, fl | O_NONBLOCK);
    if (g_ivi_cmd_fd >= 0) close(g_ivi_cmd_fd);
    if (g_ivi_stat_fd >= 0) close(g_ivi_stat_fd);
    g_ivi_cmd_fd = p2c[1];
    g_ivi_stat_fd = c2p[0];
    return pid;
}

static pid_t spawn_simple(const char *bin, uid_t uid, gid_t gid, const char *secpol_type) {
    if (g_secpol_active) {
        return spawn_ecu_posix(bin, uid, gid, secpol_type, -1, -1, -1, -1, -1, -1);
    }
    pid_t pid = fork();
    if (pid == 0) {
        prepare_and_exec_child(bin, uid, gid, secpol_type);
    }
    return pid;
}

static int wait_and_open_server(const char *path, pid_t child_pid) {
    for (int i = 0; i < 160; i++) {
        int fd = open(path, O_RDWR | O_CLOEXEC);
        if (fd >= 0) return fd;
        int wst = 0;
        if (waitpid_retry(child_pid, &wst, WNOHANG) == child_pid) {
            int code = WIFEXITED(wst) ? WEXITSTATUS(wst) : -1;
            int sig = WIFSIGNALED(wst) ? WTERMSIG(wst) : 0;
            fprintf(stderr, "Child pid=%d exited early before opening %s (code=%d sig=%d)\n",
                    (int)child_pid, path, code, sig);
            if (g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_ERROR,
                       "Child pid=%d exited early before opening %s (code=%d sig=%d)",
                       (int)child_pid, path, code, sig);
            }
            return -1;
        }
        sleep_ms(5);
    }
    return -1;
}

static void start_qnx_proc(int idx, int is_respawn) {
    proc_entry_t *p = &g_procs[idx];
    pid_t pid = (idx == IDX_INFOTAINMENT)
                    ? spawn_with_ivi_pipe(p->bin, p->uid, p->gid, p->default_secpol_type)
                    : spawn_simple(p->bin, p->uid, p->gid, p->default_secpol_type);
    if (pid > 0) {
        p->pid = pid;
        p->alive = 1;
        p->respawn_at_tick = -1;
        g_alive_since_ns[idx] = monotonic_ns();
        g_respawn_not_before_ns[idx] = 0;
        if (is_respawn) {
            p->restarts++;
            g_total_respawns++;
        }
        if (idx == IDX_BRAKE) {
            if (g_brake_fd >= 0) close(g_brake_fd);
            g_brake_fd = wait_and_open_server(AEGIS_ACTUATOR_PATH, pid);
        } else if (idx == IDX_MOTOR) {
            if (g_motor_fd >= 0) close(g_motor_fd);
            g_motor_fd = wait_and_open_server(AEGIS_MOTOR_PATH, pid);
        } else if (idx == IDX_LIDAR) {
            if (g_lidar_fd >= 0) close(g_lidar_fd);
            g_lidar_fd = wait_and_open_server(AEGIS_LIDAR_PATH, pid);
        }
        if (is_respawn) {
            push_event("RESPAWNED %s new_pid=%d uid=%u (restart #%d)",
                       p->name, (int)pid, (unsigned)p->uid, p->restarts);
        } else {
            push_event("STARTED %s pid=%d uid=%u prio=%d",
                       p->name, (int)pid, (unsigned)p->uid, p->prio);
        }
    }
}

static void start_mono(void) {
    if (g_mono_alive && g_mono_pid > 0) {
        kill(g_mono_pid, SIGKILL);
        waitpid_retry(g_mono_pid, NULL, 0);
    }
    if (g_mono_in_fd >= 0) { close(g_mono_in_fd); g_mono_in_fd = -1; }
    if (g_mono_out_fd >= 0) { close(g_mono_out_fd); g_mono_out_fd = -1; }

    int p2c[2] = {-1, -1}, c2p[2] = {-1, -1};
    if (pipe(p2c) != 0) return;
    if (pipe(c2p) != 0) {
        close(p2c[0]); close(p2c[1]);
        return;
    }
    set_cloexec(p2c[1]);
    set_cloexec(c2p[0]);

    pid_t pid = -1;
    if (g_secpol_active) {
        pid = spawn_ecu_posix("/proc/boot/aegis-mono", AEGIS_MONO_UID, AEGIS_MONO_GID, "aegis_mono_t",
                              p2c[0], STDIN_FILENO, c2p[1], STDOUT_FILENO,
                              p2c[1], c2p[0]);
    } else {
        pid = fork();
        if (pid == 0) {
            dup2(p2c[0], STDIN_FILENO);
            dup2(c2p[1], STDOUT_FILENO);
            close(p2c[0]); close(p2c[1]);
            close(c2p[0]); close(c2p[1]);
            prepare_and_exec_child("/proc/boot/aegis-mono", AEGIS_MONO_UID, AEGIS_MONO_GID, "aegis_mono_t");
        }
    }
    if (pid < 0) {
        close(p2c[0]); close(p2c[1]);
        close(c2p[0]); close(c2p[1]);
        return;
    }
    close(p2c[0]);
    close(c2p[1]);
    g_mono_in_fd = p2c[1];
    g_mono_out_fd = c2p[0];
    g_mono_pid = pid;
    g_mono_alive = 1;
    g_mono_last_sig = 0;
    g_mono_pending_fault = MONO_FAULT_NONE;
    g_mono_has_override = 0;
    push_event("STARTED mono pid=%d uid=%u prio=%d", (int)pid, AEGIS_MONO_UID, PRIO_MONO);
}

static void query_tid_status(pid_t pid, int *prio, int *real_prio, int *policy, int *state,
                             char *secpol_type, size_t secpol_cap) {
    if (pid <= 0) return;
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/as", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    procfs_status st;
    memset(&st, 0, sizeof(st));
    st.tid = 1;
    if (devctl(fd, DCMD_PROC_TIDSTATUS, &st, sizeof(st), NULL) == EOK) {
        *prio = (int)st.priority;
        *real_prio = (int)st.real_priority;
        if (policy) *policy = (int)st.policy;
        *state = (int)st.state;
    }
    if (secpol_type != NULL && secpol_cap > 0) {
        procfs_info pinfo;
        memset(&pinfo, 0, sizeof(pinfo));
        if (devctl(fd, DCMD_PROC_INFO, &pinfo, sizeof(pinfo), NULL) == EOK) {
            const char *tname = secpol_get_type_name(NULL, pinfo.type_id);
            if (tname != NULL && tname[0] != '\0') {
                snprintf(secpol_type, secpol_cap, "%s", tname);
            }
        }
    }
    close(fd);
}

static const char *policy_name(int pol) {
    switch (pol) {
    case SCHED_FIFO:     return "FIFO";
    case SCHED_RR:       return "RR";
    case SCHED_SPORADIC: return "SPORADIC";
    default:             return "OTHER";
    }
}

static const char *state_name(int alive, int st) {
    if (!alive) return "DEAD";
    switch ((unsigned)st) {
    case STATE_RUNNING:   return "RUNNING";
    case STATE_READY:     return "READY";
    case STATE_RECEIVE:   return "RECEIVE";
    case STATE_SEND:      return "SEND";
    case STATE_REPLY:     return "REPLY";
    case STATE_NANOSLEEP: return "SLEEP";
    case STATE_MUTEX:     return "MUTEX";
    case STATE_CONDVAR:   return "COND";
    case STATE_SEM:       return "SEM";
    default:              return "ACTIVE";
    }
}

static void drain_pulses_and_reap(int allow_respawn) {
    if (g_chid >= 0) {
        struct _pulse pulse;
        for (int i = 0; i < 64; i++) {
            TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, NULL, NULL);
            if (MsgReceivePulse(g_chid, &pulse, sizeof(pulse), NULL) == -1) break;
            if (!g_in_reset && pulse.code == PULSE_PROC_DEATH && g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_INFO,
                       "PROCMGR_EVENT_PROCESS_DEATH pulse received (pid=%d)",
                       pulse.value.sival_int);
            }
        }
    }

    int st = 0;
    pid_t dead;
    while ((dead = waitpid_retry(-1, &st, WNOHANG)) > 0) {
        int sig = WIFSIGNALED(st) ? WTERMSIG(st) : 0;
        int ex = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
        if (dead == g_tracelogger_pid) {
            g_tracelogger_pid = -1;
            continue;
        }
        if (dead == g_mono_pid) {
            g_mono_alive = 0;
            g_mono_last_sig = sig;
            if (!g_in_reset) {
                push_event("CRASH mono pid=%d signal=%d exit=%d (single-process control lost)", (int)dead, sig, ex);
            }
            continue;
        }
        for (int i = 0; i < NUM_QNX_PROCS; i++) {
            if (g_procs[i].pid == dead) {
                g_procs[i].alive = 0;
                g_procs[i].last_signal = sig;
                g_procs[i].respawn_at_tick = (int)g_tick + g_respawn_window;
                g_respawn_not_before_ns[i] = 0;
                uint64_t now_ns = monotonic_ns();
                uint64_t stable_ns = (now_ns > 0 && g_alive_since_ns[i] > 0 && now_ns >= g_alive_since_ns[i])
                                         ? now_ns - g_alive_since_ns[i]
                                         : 0;
                if (g_rapid_crashes[i] > 0 && stable_ns >= 30000000000ULL &&
                    (g_crash_window_ns[i] == 0 || now_ns - g_crash_window_ns[i] >= 30000000000ULL)) {
                    g_rapid_crashes[i] = 0;
                }
                g_crash_window_ns[i] = now_ns;
                g_rapid_crashes[i]++;
                if (!g_in_reset && g_rapid_crashes[i] > 4u && now_ns > 0) {
                    uint32_t shift = g_rapid_crashes[i] - 5u;
                    if (shift > 3u) shift = 3u;
                    uint64_t backoff_ms = 250ULL << shift;
                    g_respawn_not_before_ns[i] = now_ns + backoff_ms * 1000000ULL;
                    if (g_procs[i].respawn_at_tick < (int)g_tick + 2) {
                        g_procs[i].respawn_at_tick = (int)g_tick + 2;
                    }
                    push_event("CRASH-LOOP BACKOFF %s rapid_crashes=%u delay_ms=%llu",
                               g_procs[i].name, g_rapid_crashes[i], (unsigned long long)backoff_ms);
                }
                if (i == IDX_LIDAR && g_lidar_fd >= 0) {
                    close(g_lidar_fd); g_lidar_fd = -1;
                } else if (i == IDX_MOTOR && g_motor_fd >= 0) {
                    close(g_motor_fd); g_motor_fd = -1;
                } else if (i == IDX_BRAKE && g_brake_fd >= 0) {
                    close(g_brake_fd); g_brake_fd = -1;
                } else if (i == IDX_INFOTAINMENT) {
                    if (g_ivi_cmd_fd >= 0) { close(g_ivi_cmd_fd); g_ivi_cmd_fd = -1; }
                    if (g_ivi_stat_fd >= 0) { close(g_ivi_stat_fd); g_ivi_stat_fd = -1; }
                }
                if (!g_in_reset) {
                    if (sig != 0) {
                        push_event("FAULT %s pid=%d signal=%d — isolated (other servers unaffected)",
                                   g_procs[i].name, (int)dead, sig);
                    } else {
                        push_event("FAULT %s pid=%d exit=%d — isolated",
                                   g_procs[i].name, (int)dead, ex);
                    }
                }
                break;
            }
        }
    }

    if (!allow_respawn || g_in_reset || g_shutdown) return;

    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        uint64_t now_ns = monotonic_ns();
        if (!g_procs[i].alive && g_procs[i].respawn_at_tick >= 0 &&
            (int)g_tick >= g_procs[i].respawn_at_tick &&
            (g_respawn_not_before_ns[i] == 0 || (now_ns > 0 && now_ns >= g_respawn_not_before_ns[i]))) {
            start_qnx_proc(i, 1);
        }
    }
}

static const char *skip_json_string(const char *p) {
    if (*p != '"') return NULL;
    p++;
    while (*p != '\0') {
        if (*p == '\\') {
            p++;
            if (*p == '\0') return NULL;
            if (*p == 'u') {
                for (int i = 0; i < 4; i++) {
                    p++;
                    if (!isxdigit((unsigned char)*p)) return NULL;
                }
            }
            p++;
        } else if (*p == '"') {
            return p + 1;
        } else {
            p++;
        }
    }
    return NULL;
}

static const char *find_json_value(const char *line, const char *key) {
    const char *p = line;
    while (isspace((unsigned char)*p)) p++;
    if (*p != '{') return NULL;
    p++;

    int depth = 1;
    int expect_key = 1;
    size_t key_len = strlen(key);
    while (*p != '\0' && depth > 0) {
        while (isspace((unsigned char)*p)) p++;
        if (*p == '\0') return NULL;
        if (depth == 1 && expect_key) {
            if (*p == '}') return NULL;
            if (*p == ',') {
                p++;
                continue;
            }
            if (*p != '"') return NULL;
            const char *key_start = p + 1;
            const char *key_end = skip_json_string(p);
            if (key_end == NULL) return NULL;
            size_t raw_len = (size_t)(key_end - key_start - 1);
            int matches = raw_len == key_len && memcmp(key_start, key, key_len) == 0;
            p = key_end;
            while (isspace((unsigned char)*p)) p++;
            if (*p != ':') return NULL;
            p++;
            while (isspace((unsigned char)*p)) p++;
            if (matches) return p;
            expect_key = 0;
            continue;
        }

        if (*p == '"') {
            const char *end = skip_json_string(p);
            if (end == NULL) return NULL;
            p = end;
        } else if (*p == '{' || *p == '[') {
            depth++;
            p++;
        } else if (*p == '}' || *p == ']') {
            depth--;
            if (depth < 0) return NULL;
            p++;
        } else {
            if (*p == ',' && depth == 1) expect_key = 1;
            p++;
        }
    }
    return NULL;
}

static int is_value_delimiter(char c) {
    return c == '\0' || c == ',' || c == '}' || c == ']' || isspace((unsigned char)c);
}

static int parse_double(const char *line, const char *key, double *out) {
    const char *start = find_json_value(line, key);
    if (start == NULL) return 0;
    const char *p = start;
    if (*p == '-') p++;
    if (*p == '0') {
        p++;
    } else if (*p >= '1' && *p <= '9') {
        do { p++; } while (*p >= '0' && *p <= '9');
    } else {
        return 0;
    }
    if (*p == '.') {
        p++;
        if (*p < '0' || *p > '9') return 0;
        do { p++; } while (*p >= '0' && *p <= '9');
    }
    if (*p == 'e' || *p == 'E') {
        p++;
        if (*p == '-' || *p == '+') p++;
        if (*p < '0' || *p > '9') return 0;
        do { p++; } while (*p >= '0' && *p <= '9');
    }
    if (!is_value_delimiter(*p)) return 0;
    char *endp = NULL;
    errno = 0;
    double v = strtod(start, &endp);
    if (endp != p || errno == ERANGE || !aegis_isfinite(v)) return 0;
    *out = v;
    return 1;
}

static int parse_uint(const char *line, const char *key, uint32_t *out) {
    const char *p = find_json_value(line, key);
    if (p == NULL) return 0;
    if (strncmp(p, "true", 4) == 0 && is_value_delimiter(p[4])) { *out = 1; return 1; }
    if (strncmp(p, "false", 5) == 0 && is_value_delimiter(p[5])) { *out = 0; return 1; }
    if (*p == '-' || *p == '+') return 0;
    char *endp = NULL;
    errno = 0;
    unsigned long v = strtoul(p, &endp, 10);
    if (endp == p || errno == ERANGE || v > UINT32_MAX || !is_value_delimiter(*endp)) return 0;
    *out = (uint32_t)v;
    return 1;
}

static int parse_string(const char *line, const char *key, char *out, size_t cap) {
    if (cap == 0) return 0;
    out[0] = '\0';
    const char *p = find_json_value(line, key);
    if (p == NULL || *p != '"') return 0;
    p++;
    size_t i = 0;
    while (*p && *p != '"') {
        if (*p == '\\') {
            p++;
            if (*p == '\0') {
                out[0] = '\0';
                return 0;
            }
        }
        if (i + 1 >= cap) {
            out[0] = '\0';
            return 0;
        }
        out[i++] = *p++;
    }
    if (*p != '"') {
        out[0] = '\0';
        return 0;
    }
    out[i] = '\0';
    return 1;
}

static int hex_nibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}

static size_t decode_hex_bytes(const char *hex, uint8_t *out, size_t max_len) {
    size_t n = 0;
    while (hex[0] && hex[1] && n < max_len) {
        if (hex[0] == ' ' || hex[0] == ':') { hex++; continue; }
        int hi = hex_nibble(hex[0]);
        int lo = hex_nibble(hex[1]);
        if (hi < 0 || lo < 0) break;
        out[n++] = (uint8_t)((hi << 4) | lo);
        hex += 2;
    }
    return n;
}

static void send_ivi_cmd(const aegis_ivi_cmd_t *cmd) {
    if (g_ivi_cmd_fd >= 0) {
        (void)write_full_retry(g_ivi_cmd_fd, cmd, sizeof(*cmd));
    }
}

static void drain_ivi_stats(void) {
    if (g_ivi_stat_fd < 0) return;
    aegis_ivi_stat_t st;
    while (read(g_ivi_stat_fd, &st, sizeof(st)) == (ssize_t)sizeof(st)) {
        if (st.kind == AEGIS_IVI_CMD_SHM_HIJACK) {
            if (st.count > g_shm_hijack_blocks) {
                g_shm_hijack_blocks = st.count;
                g_shm_hijack_err = st.last_err;
                push_event("KERNEL SHM DENY: aegis-infotainment (uid=200) shm_open_handle() blocked errno=%d (%s)",
                           st.last_err, strerror(st.last_err));
                push_wire_tap("SHM_OPEN_HANDLE_DENY", AEGIS_LIDAR_PATH, st.last_err, &st, sizeof(st));
            }
        } else if (st.kind == AEGIS_IVI_CMD_RAW_DEVCTL) {
            g_raw_devctl_seq = st.count;
            g_last_raw_devctl_err = st.last_err;
        }
    }
}

static void attempt_shm_hijack_test(void) {
    if (!g_procs[IDX_LIDAR].alive || !g_procs[IDX_PLANNER].alive || !g_procs[IDX_INFOTAINMENT].alive) {
        return;
    }
    if (g_lidar_fd < 0) g_lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR | O_CLOEXEC);
    if (g_lidar_fd < 0) return;
    aegis_lidar_shm_t req;
    memset(&req, 0, sizeof(req));
    req.authorized_pid = (int32_t)g_procs[IDX_PLANNER].pid;
    if (devctl(g_lidar_fd, DCMD_AEGIS_GET_LIDAR_SHM, &req, sizeof(req), NULL) == EOK && req.shm_handle != 0) {
        push_wire_tap("DCMD_AEGIS_GET_LIDAR_SHM", AEGIS_LIDAR_PATH, 0, &req, sizeof(req));
        aegis_ivi_cmd_t hcmd;
        memset(&hcmd, 0, sizeof(hcmd));
        hcmd.kind = AEGIS_IVI_CMD_SHM_HIJACK;
        hcmd.payload_len = (uint32_t)sizeof(uint64_t);
        memcpy(hcmd.payload, &req.shm_handle, sizeof(uint64_t));
        uint32_t before = g_shm_hijack_blocks;
        send_ivi_cmd(&hcmd);
        for (int w = 0; w < 6; w++) {
            sleep_ms(3);
            drain_ivi_stats();
            if (g_shm_hijack_blocks != before) break;
        }
        (void)shm_delete_handle((shm_handle_t)req.shm_handle);
    }
}

static void handle_chaos(const char *line) {
    char fault[32] = {0};
    if (!parse_string(line, "fault", fault, sizeof(fault))) return;
    if (strcmp(fault, "kill_lidar") == 0) {
        push_event("CHAOS INJECTED: SIGKILL -> lidar & mono");
        if (g_procs[IDX_LIDAR].alive) kill(g_procs[IDX_LIDAR].pid, SIGKILL);
        if (g_mono_alive) kill(g_mono_pid, SIGKILL);
    } else if (strcmp(fault, "kill_motor") == 0) {
        push_event("CHAOS INJECTED: SIGKILL -> motor & mono");
        if (g_procs[IDX_MOTOR].alive) kill(g_procs[IDX_MOTOR].pid, SIGKILL);
        if (g_mono_alive) kill(g_mono_pid, SIGKILL);
    } else if (strcmp(fault, "segv_planner") == 0) {
        push_event("CHAOS INJECTED: SIGSEGV fault -> planner & mono");
        if (g_procs[IDX_PLANNER].alive) kill(g_procs[IDX_PLANNER].pid, SIGUSR1);
        if (g_mono_alive) kill(g_mono_pid, SIGUSR1);
    } else if (strcmp(fault, "cpu_flood") == 0) {
        push_event("CHAOS INJECTED: CPU flood (prio %d infotainment & mono worker)", PRIO_INFOTAINMENT);
        aegis_ivi_cmd_t icmd = { .kind = AEGIS_IVI_CMD_CPU_FLOOD };
        send_ivi_cmd(&icmd);
        g_mono_pending_fault |= MONO_FAULT_CPU_FLOOD;
    } else if (strcmp(fault, "rogue_brake") == 0) {
        push_event("CHAOS INJECTED: Rogue DCMD_AEGIS_SET_CMD from uid=%u & mono thread",
                   AEGIS_INFOTAINMENT_UID);
        aegis_ivi_cmd_t icmd = { .kind = AEGIS_IVI_CMD_ROGUE_BRAKE };
        send_ivi_cmd(&icmd);
        g_mono_pending_fault |= MONO_FAULT_ROGUE_BRAKE;
    } else if (strcmp(fault, "rogue_motor") == 0) {
        push_event("CHAOS INJECTED: Rogue DCMD_AEGIS_SET_TORQUE (+350 N*m) from uid=%u & mono thread",
                   AEGIS_INFOTAINMENT_UID);
        aegis_ivi_cmd_t icmd = { .kind = AEGIS_IVI_CMD_ROGUE_MOTOR };
        send_ivi_cmd(&icmd);
        g_mono_pending_fault |= MONO_FAULT_ROGUE_MOTOR;
    } else if (strcmp(fault, "shm_hijack") == 0) {
        push_event("CHAOS INJECTED: UID-200 shm_open_handle() hijack attempt on planner LiDAR handle");
        attempt_shm_hijack_test();
    } else if (strcmp(fault, "chaos_storm") == 0) {
        push_event("CHAOS STORM INJECTED: CPU flood (SCHED_SPORADIC) + UID-200 brake/motor spoofs + SHM hijack + SIGKILL lidar & mono");
        attempt_shm_hijack_test();
        aegis_ivi_cmd_t bcmd = { .kind = AEGIS_IVI_CMD_ROGUE_BRAKE };
        aegis_ivi_cmd_t mcmd = { .kind = AEGIS_IVI_CMD_ROGUE_MOTOR };
        aegis_ivi_cmd_t ccmd = { .kind = AEGIS_IVI_CMD_CPU_FLOOD };
        send_ivi_cmd(&bcmd);
        send_ivi_cmd(&mcmd);
        send_ivi_cmd(&ccmd);
        if (g_procs[IDX_LIDAR].alive) kill(g_procs[IDX_LIDAR].pid, SIGKILL);
        g_mono_pending_fault |= (MONO_FAULT_CPU_FLOOD | MONO_FAULT_ROGUE_BRAKE | MONO_FAULT_ROGUE_MOTOR);
        if (g_mono_alive) kill(g_mono_pid, SIGKILL);
    }
}

static void handle_inject(const char *line) {
    char action[32] = {0};
    char proc[32] = {0};
    char target[32] = {0};
    char hex_buf[280] = {0};
    uint32_t sig = 9;
    uint32_t uid = AEGIS_INFOTAINMENT_UID;
    double brake_pct = 0.0;
    double torque_nm = 350.0;
    uint32_t aeb_active = 0;

    if (!parse_string(line, "action", action, sizeof(action))) return;
    if (find_json_value(line, "proc") != NULL && !parse_string(line, "proc", proc, sizeof(proc))) return;
    if (find_json_value(line, "target") != NULL && !parse_string(line, "target", target, sizeof(target))) return;
    if (find_json_value(line, "hex") != NULL && !parse_string(line, "hex", hex_buf, sizeof(hex_buf))) return;
    parse_uint(line, "signal", &sig);
    parse_uint(line, "uid", &uid);
    parse_uint(line, "aeb_active", &aeb_active);
    (void)parse_double(line, "brake_pct", &brake_pct);
    (void)parse_double(line, "torque_nm", &torque_nm);

    if (strcmp(action, "kill") == 0) {
        if (!is_allowed_fault_sig(sig)) {
            push_event("DEBUGGER INJECT: signal %u rejected by fault allowlist", sig);
            return;
        }
        if (strcmp(proc, "mono") == 0 && g_mono_alive) {
            push_event("DEBUGGER INJECT: kill -%u mono pid=%d", sig, (int)g_mono_pid);
            kill(g_mono_pid, (int)sig);
            return;
        }
        for (int i = 0; i < NUM_QNX_PROCS; i++) {
            if (strcmp(proc, g_procs[i].name) == 0 && g_procs[i].alive) {
                push_event("DEBUGGER INJECT: kill -%u %s pid=%d (mono mirrored)",
                           sig, g_procs[i].name, (int)g_procs[i].pid);
                kill(g_procs[i].pid, (int)sig);
                if ((strcmp(proc, "lidar") == 0 || strcmp(proc, "planner") == 0 || strcmp(proc, "motor") == 0) && g_mono_alive) {
                    kill(g_mono_pid, (int)sig);
                }
                return;
            }
        }
    } else if (strcmp(action, "segv") == 0) {
        push_event("DEBUGGER INJECT: SIGSEGV -> planner & mono");
        if (g_procs[IDX_PLANNER].alive) kill(g_procs[IDX_PLANNER].pid, SIGUSR1);
        if (g_mono_alive) kill(g_mono_pid, SIGUSR1);
    } else if (strcmp(action, "hog") == 0) {
        push_event("DEBUGGER INJECT: prio-%d CPU hog", PRIO_INFOTAINMENT);
        aegis_ivi_cmd_t ccmd = { .kind = AEGIS_IVI_CMD_CPU_FLOOD };
        send_ivi_cmd(&ccmd);
        g_mono_pending_fault |= MONO_FAULT_CPU_FLOOD;
    } else if (strcmp(action, "storm") == 0) {
        handle_chaos("{\"fault\":\"chaos_storm\"}");
    } else if (strcmp(action, "devctl") == 0) {
        int is_motor = (strcmp(target, "motor") == 0);
        uint8_t raw[128];
        memset(raw, 0, sizeof(raw));
        size_t rlen = 0;
        if (hex_buf[0] != '\0') {
            rlen = decode_hex_bytes(hex_buf, raw, sizeof(raw));
        }

        if (!aegis_isfinite(torque_nm)) torque_nm = 0.0;
        if (!aegis_isfinite(brake_pct)) brake_pct = 0.0;

        if (is_motor) {
            aegis_motor_cmd_t mcmd;
            memset(&mcmd, 0, sizeof(mcmd));
            if (rlen >= sizeof(mcmd)) {
                memcpy(&mcmd, raw, sizeof(mcmd));
            } else {
                mcmd.tick = g_tick + 1;
                mcmd.torque_cut = 0;
                mcmd.source_pid = (int32_t)(uid == AEGIS_INFOTAINMENT_UID ? g_procs[IDX_INFOTAINMENT].pid : getpid());
                mcmd.mode = 0;
                mcmd.torque_nm = torque_nm;
                mcmd.regen_pct = 0.0;
                mcmd.target_speed_mps = 40.0;
            }
            if (!aegis_isfinite(mcmd.torque_nm)) mcmd.torque_nm = 0.0;
            int authorized_uid = (uid == 0 || uid == AEGIS_PLANNER_UID || uid == AEGIS_BRAKE_UID);
            if (!authorized_uid) {
                aegis_ivi_cmd_t icmd;
                memset(&icmd, 0, sizeof(icmd));
                icmd.kind = AEGIS_IVI_CMD_RAW_DEVCTL;
                icmd.target = AEGIS_IVI_TARGET_MOTOR;
                icmd.dcmd = DCMD_AEGIS_SET_TORQUE;
                icmd.payload_len = (uint32_t)sizeof(mcmd);
                memcpy(icmd.payload, &mcmd, sizeof(mcmd));
                uint32_t before_seq = g_raw_devctl_seq;
                send_ivi_cmd(&icmd);
                for (int w = 0; w < 6; w++) {
                    sleep_ms(3);
                    drain_ivi_stats();
                    if (g_raw_devctl_seq != before_seq) break;
                }
                int err = (g_raw_devctl_seq != before_seq) ? g_last_raw_devctl_err : EPERM;
                g_mono_pending_fault |= MONO_FAULT_ROGUE_MOTOR;
                g_mono_has_override = 1u;
                g_mono_override_torque = mcmd.torque_nm;
                g_mono_override_brake = 0.0;
                push_wire_tap("CRAFTED_SET_TORQUE", "/dev/aegis/motor", err, &mcmd, sizeof(mcmd));
                push_event("PACKET CRAFTER: uid=%u sent DCMD_AEGIS_SET_TORQUE (%.1f N*m) -> /dev/aegis/motor err=%d",
                           uid, mcmd.torque_nm, err);
            } else if (g_motor_fd >= 0) {
                int rc = devctl(g_motor_fd, DCMD_AEGIS_SET_TORQUE, &mcmd, sizeof(mcmd), NULL);
                int err = devctl_err(rc);
                push_wire_tap("DIRECT_SET_TORQUE", "/dev/aegis/motor", err, &mcmd, sizeof(mcmd));
                push_event("PACKET CRAFTER: uid=%u DCMD_AEGIS_SET_TORQUE (%.1f N*m) err=%d", uid, mcmd.torque_nm, err);
            }
        } else {
            aegis_cmd_t bcmd;
            memset(&bcmd, 0, sizeof(bcmd));
            if (rlen >= sizeof(bcmd)) {
                memcpy(&bcmd, raw, sizeof(bcmd));
            } else {
                bcmd.tick = g_tick + 1;
                bcmd.aeb_active = aeb_active;
                bcmd.source_pid = (int32_t)(uid == AEGIS_INFOTAINMENT_UID ? g_procs[IDX_INFOTAINMENT].pid : getpid());
                bcmd.brake_pct = brake_pct;
                bcmd.motor_torque_nm = 0.0;
                bcmd.steer_rad = 0.0;
            }
            if (!aegis_isfinite(bcmd.brake_pct)) bcmd.brake_pct = 0.0;
            int authorized_uid = (uid == 0 || uid == AEGIS_PLANNER_UID);
            if (!authorized_uid) {
                aegis_ivi_cmd_t icmd;
                memset(&icmd, 0, sizeof(icmd));
                icmd.kind = AEGIS_IVI_CMD_RAW_DEVCTL;
                icmd.target = AEGIS_IVI_TARGET_BRAKE;
                icmd.dcmd = DCMD_AEGIS_SET_CMD;
                icmd.payload_len = (uint32_t)sizeof(bcmd);
                memcpy(icmd.payload, &bcmd, sizeof(bcmd));
                uint32_t before_seq = g_raw_devctl_seq;
                send_ivi_cmd(&icmd);
                for (int w = 0; w < 6; w++) {
                    sleep_ms(3);
                    drain_ivi_stats();
                    if (g_raw_devctl_seq != before_seq) break;
                }
                int err = (g_raw_devctl_seq != before_seq) ? g_last_raw_devctl_err : EPERM;
                g_mono_pending_fault |= MONO_FAULT_ROGUE_BRAKE;
                g_mono_has_override = 1u;
                g_mono_override_brake = bcmd.brake_pct;
                g_mono_override_torque = 0.0;
                push_wire_tap("CRAFTED_SET_CMD", "/dev/aegis/actuator", err, &bcmd, sizeof(bcmd));
                push_event("PACKET CRAFTER: uid=%u sent DCMD_AEGIS_SET_CMD (brake=%.1f%%) -> /dev/aegis/actuator err=%d",
                           uid, bcmd.brake_pct, err);
            } else if (g_brake_fd >= 0) {
                int rc = devctl(g_brake_fd, DCMD_AEGIS_SET_CMD, &bcmd, sizeof(bcmd), NULL);
                int err = devctl_err(rc);
                push_wire_tap("DIRECT_SET_CMD", "/dev/aegis/actuator", err, &bcmd, sizeof(bcmd));
                push_event("PACKET CRAFTER: uid=%u DCMD_AEGIS_SET_CMD (brake=%.1f%%) err=%d", uid, bcmd.brake_pct, err);
            }
        }
    }
}

static int valid_trace_path(const char *path) {
    static const char prefix[] = "/dev/shmem/";
    size_t prefix_len = sizeof(prefix) - 1;
    if (strncmp(path, prefix, prefix_len) != 0) return 0;
    const char *name = path + prefix_len;
    if (*name == '\0' || strcmp(name, ".") == 0 || strstr(name, "..") != NULL) return 0;
    for (const unsigned char *p = (const unsigned char *)name; *p; p++) {
        if (!(isalnum(*p) || *p == '.' || *p == '_' || *p == '-')) return 0;
    }
    return 1;
}

static void handle_trace_stop(void);

static int handle_trace_start(const char *line) {
    char pbuf[128] = {0};
    const char *path_value = find_json_value(line, "path");
    if (path_value != NULL) {
        if (!parse_string(line, "path", pbuf, sizeof(pbuf)) || !valid_trace_path(pbuf)) return -1;
        snprintf(g_trace_path, sizeof(g_trace_path), "%s", pbuf);
    } else if (!valid_trace_path(g_trace_path)) {
        return 0;
    }
    if (g_tracelogger_pid > 0) handle_trace_stop();
    unlink(g_trace_path);

    pid_t pid = fork();
    if (pid < 0) return 0;
    if (pid == 0) {
        char *const argv[] = {
            "/system/bin/tracelogger",
            "-a", "-F", "2", "-k", "4", "-b", "16", "-n", "0", "-f", g_trace_path, NULL
        };
        execv("/system/bin/tracelogger", argv);
        _exit(127);
    }
    g_tracelogger_pid = pid;
    return 1;
}

static void handle_trace_stop(void) {
    if (g_tracelogger_pid > 0) {
        pid_t pid = g_tracelogger_pid;
        kill(pid, SIGINT);
        for (int i = 0; i < 100; i++) {
            if (waitpid_retry(pid, NULL, WNOHANG) == pid) {
                g_tracelogger_pid = -1;
                return;
            }
            sleep_ms(5);
        }
        kill(pid, SIGKILL);
        (void)waitpid_retry(pid, NULL, 0);
        g_tracelogger_pid = -1;
    }
}

static void shutdown_children(void) {
    g_in_reset = 1;
    if (g_notify_id >= 0) {
        (void)procmgr_event_notify_delete(g_notify_id);
        g_notify_id = -1;
    }
    handle_trace_stop();
    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (g_procs[i].alive && g_procs[i].pid > 0) kill(g_procs[i].pid, SIGTERM);
    }
    if (g_mono_alive && g_mono_pid > 0) kill(g_mono_pid, SIGTERM);
    for (int i = 0; i < 40; i++) {
        drain_pulses_and_reap(0);
        int alive = g_mono_alive ? 1 : 0;
        for (int j = 0; j < NUM_QNX_PROCS; j++) alive += g_procs[j].alive ? 1 : 0;
        if (alive == 0) break;
        sleep_ms(5);
    }
    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (g_procs[i].alive && g_procs[i].pid > 0) {
            kill(g_procs[i].pid, SIGKILL);
            (void)waitpid_retry(g_procs[i].pid, NULL, 0);
            g_procs[i].alive = 0;
        }
    }
    if (g_mono_alive && g_mono_pid > 0) {
        kill(g_mono_pid, SIGKILL);
        (void)waitpid_retry(g_mono_pid, NULL, 0);
        g_mono_alive = 0;
    }
    if (g_lidar_fd >= 0) close(g_lidar_fd);
    if (g_motor_fd >= 0) close(g_motor_fd);
    if (g_brake_fd >= 0) close(g_brake_fd);
    if (g_ivi_cmd_fd >= 0) close(g_ivi_cmd_fd);
    if (g_ivi_stat_fd >= 0) close(g_ivi_stat_fd);
    if (g_mono_in_fd >= 0) close(g_mono_in_fd);
    if (g_mono_out_fd >= 0) close(g_mono_out_fd);
    g_lidar_fd = g_motor_fd = g_brake_fd = g_ivi_cmd_fd = g_ivi_stat_fd = -1;
    g_mono_in_fd = g_mono_out_fd = -1;
    g_in_reset = 0;
}

static void write_kev_chunk_reply(int fd, uint32_t offset, uint32_t req_len) {
    static const char b64_tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (req_len == 0 || req_len > 3072) req_len = 3072;
    req_len -= (req_len % 3);
    if (req_len < 3) req_len = 3;

    uint8_t raw[3072];
    char b64[4200];
    ssize_t got = 0;
    int eof = 1;

    int kfd = open(g_trace_path, O_RDONLY | O_CLOEXEC);
    if (kfd >= 0) {
        if (lseek(kfd, (off_t)offset, SEEK_SET) >= 0) {
            got = read_full_retry(kfd, raw, req_len);
            if (got > 0) {
                off_t cur = lseek(kfd, 0, SEEK_CUR);
                off_t end = lseek(kfd, 0, SEEK_END);
                eof = ((size_t)got < req_len || cur < 0 || end < 0 || cur >= end) ? 1 : 0;
            } else {
                got = 0;
                eof = 1;
            }
        }
        close(kfd);
    }

    size_t i = 0, o = 0;
    size_t ugot = (size_t)got;
    while (i < ugot && o + 4 < sizeof(b64)) {
        size_t avail = ugot - i;
        uint32_t a = raw[i++];
        uint32_t b = (avail >= 2) ? raw[i++] : 0;
        uint32_t c = (avail >= 3) ? raw[i++] : 0;
        uint32_t tr = (a << 16) | (b << 8) | c;
        b64[o++] = b64_tbl[(tr >> 18) & 0x3F];
        b64[o++] = b64_tbl[(tr >> 12) & 0x3F];
        b64[o++] = (avail >= 2) ? b64_tbl[(tr >> 6) & 0x3F] : '=';
        b64[o++] = (avail >= 3) ? b64_tbl[tr & 0x3F] : '=';
    }
    b64[o] = '\0';

    char resp[4600];
    int n = snprintf(resp, sizeof(resp),
                     "{\"ack\":\"fetch_kev\",\"offset\":%u,\"next_offset\":%u,\"eof\":%s,\"bytes\":%zu,\"data\":\"%s\"}\n",
                     offset, (unsigned)(offset + ugot), eof ? "true" : "false", ugot, b64);
    if (n >= 0 && (size_t)n < sizeof(resp)) {
        (void)write_full_retry(fd, resp, (size_t)n);
    } else {
        static const char overflow_reply[] = "{\"error\":\"fetch_kev_overflow\"}\n";
        (void)write_full_retry(fd, overflow_reply, sizeof(overflow_reply) - 1);
    }
}

static void handle_reset(void) {
    static const int k_base_prios[NUM_QNX_PROCS] = {
        PRIO_BRAKE, PRIO_MOTOR, PRIO_LIDAR, PRIO_PLANNER, PRIO_INFOTAINMENT
    };
    g_in_reset = 1;
    g_tick = 0;
    g_total_respawns = 0;
    g_prev_brake_rogue = 0;
    g_prev_motor_rogue = 0;
    g_prev_brake_wd = 0;
    g_prev_motor_wd = 0;
    g_shm_hijack_blocks = 0;
    g_shm_hijack_err = 0;
    g_last_raw_devctl_err = EPERM;
    g_raw_devctl_seq = 0;
    g_event_count = 0;
    g_wire_tap_count = 0;
    g_mono_pending_fault = MONO_FAULT_NONE;
    g_mono_has_override = 0;
    memset(g_crash_window_ns, 0, sizeof(g_crash_window_ns));
    memset(g_respawn_not_before_ns, 0, sizeof(g_respawn_not_before_ns));
    memset(g_rapid_crashes, 0, sizeof(g_rapid_crashes));
    memset(g_alive_since_ns, 0, sizeof(g_alive_since_ns));

    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (g_procs[i].alive && g_procs[i].pid > 0) {
            if (kill(g_procs[i].pid, SIGKILL) == 0) {
                waitpid_retry(g_procs[i].pid, NULL, 0);
            }
        }
        g_procs[i].alive = 0;
        g_procs[i].last_signal = 0;
        g_procs[i].restarts = 0;
        g_procs[i].prio = k_base_prios[i];
        g_procs[i].real_prio = k_base_prios[i];
        g_procs[i].policy = (i == IDX_INFOTAINMENT) ? SCHED_SPORADIC : SCHED_FIFO;
        g_procs[i].state = 0;
        g_procs[i].respawn_at_tick = -1;
        snprintf(g_procs[i].secpol_type, sizeof(g_procs[i].secpol_type), "%s", g_procs[i].default_secpol_type);
    }
    if (g_lidar_fd >= 0) { close(g_lidar_fd); g_lidar_fd = -1; }
    if (g_motor_fd >= 0) { close(g_motor_fd); g_motor_fd = -1; }
    if (g_brake_fd >= 0) { close(g_brake_fd); g_brake_fd = -1; }
    if (g_ivi_cmd_fd >= 0) { close(g_ivi_cmd_fd); g_ivi_cmd_fd = -1; }
    if (g_ivi_stat_fd >= 0) { close(g_ivi_stat_fd); g_ivi_stat_fd = -1; }

    drain_pulses_and_reap(0);
    g_in_reset = 0;

    start_qnx_proc(IDX_BRAKE, 0);
    start_qnx_proc(IDX_MOTOR, 0);
    start_qnx_proc(IDX_LIDAR, 0);
    start_qnx_proc(IDX_PLANNER, 0);
    start_qnx_proc(IDX_INFOTAINMENT, 0);
    start_mono();
    push_event("RESET COMPLETE — QNX 5-ECU EV pipeline & Monolithic baseline armed");
}

static void handle_step(const char *line, int reply_fd) {
    aegis_scan_t qnx_scan;
    memset(&qnx_scan, 0, sizeof(qnx_scan));
    qnx_scan.track_count = 4u;
    qnx_scan.target_speed_mps = 25.8;
    qnx_scan.adj_left_dist_m = 42.0;
    qnx_scan.adj_right_dist_m = 58.0;

    parse_uint(line, "tick", &qnx_scan.tick);
    parse_uint(line, "hazard", &qnx_scan.hazard_active);
    parse_uint(line, "track_count", &qnx_scan.track_count);
    parse_uint(line, "target_lane", &qnx_scan.target_lane);
    parse_double(line, "ego_speed", &qnx_scan.ego_speed_mps);
    parse_double(line, "obstacle_dist", &qnx_scan.obstacle_dist_m);
    parse_double(line, "obstacle_rel", &qnx_scan.obstacle_rel_mps);
    parse_double(line, "lane_offset", &qnx_scan.lane_offset_m);
    parse_double(line, "target_speed", &qnx_scan.target_speed_mps);
    parse_double(line, "adj_left", &qnx_scan.adj_left_dist_m);
    parse_double(line, "adj_right", &qnx_scan.adj_right_dist_m);

    aegis_scan_t mono_scan = qnx_scan;
    double m_speed = mono_scan.ego_speed_mps;
    double m_dist = mono_scan.obstacle_dist_m;
    if (parse_double(line, "mono_speed", &m_speed)) mono_scan.ego_speed_mps = m_speed;
    if (parse_double(line, "mono_dist", &m_dist)) mono_scan.obstacle_dist_m = m_dist;

    g_tick = qnx_scan.tick;
    /* Preserve wire taps queued before handle_step (SHM hijack, crafted devctls); cleared after JSON emit. */

    /* 1. Step Monolithic baseline */
    aegis_cmd_t mono_cmd;
    memset(&mono_cmd, 0, sizeof(mono_cmd));
    if (g_mono_alive && g_mono_in_fd >= 0 && g_mono_out_fd >= 0) {
        aegis_mono_req_t req;
        memset(&req, 0, sizeof(req));
        req.scan = mono_scan;
        req.fault_cmd = g_mono_pending_fault;
        req.has_override = g_mono_has_override;
        req.override_brake_pct = g_mono_override_brake;
        req.override_torque_nm = g_mono_override_torque;
        g_mono_pending_fault = MONO_FAULT_NONE;

        if (write_full_retry(g_mono_in_fd, &req, sizeof(req)) != 0) {
            g_mono_alive = 0;
        } else {
            for (int tries = 0; tries < 8; tries++) {
                struct pollfd pfd = { .fd = g_mono_out_fd, .events = POLLIN, .revents = 0 };
                int pr = poll(&pfd, 1, tries == 0 ? 18 : 2);
                if (pr > 0 && (pfd.revents & POLLIN)) {
                    aegis_cmd_t tmp;
                    if (read_full_retry(g_mono_out_fd, &tmp, sizeof(tmp)) != (ssize_t)sizeof(tmp)) {
                        g_mono_alive = 0;
                        memset(&mono_cmd, 0, sizeof(mono_cmd));
                        break;
                    }
                    if (tmp.tick == mono_scan.tick) {
                        mono_cmd = tmp;
                        break;
                    }
                } else {
                    if (pr > 0 && (pfd.revents & (POLLHUP | POLLERR))) {
                        g_mono_alive = 0;
                    }
                    break;
                }
            }
        }
    }

    /* 2. Step QNX Microkernel pipeline via blocking event-driven IPC + full per-tick wire taps */
    if (g_procs[IDX_LIDAR].alive) {
        if (g_lidar_fd < 0) g_lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR | O_CLOEXEC);
        if (g_lidar_fd >= 0) {
            int lrc = devctl(g_lidar_fd, DCMD_AEGIS_SET_SCAN, &qnx_scan, sizeof(qnx_scan), NULL);
            push_wire_tap("DCMD_AEGIS_SET_SCAN", AEGIS_LIDAR_PATH, devctl_err(lrc),
                          &qnx_scan, sizeof(qnx_scan));
            if (lrc != EOK) {
                close(g_lidar_fd);
                g_lidar_fd = -1;
            }
        }
    }

    aegis_motor_status_t mst;
    memset(&mst, 0, sizeof(mst));
    if (g_procs[IDX_MOTOR].alive) {
        if (g_motor_fd < 0) g_motor_fd = open(AEGIS_MOTOR_PATH, O_RDWR | O_CLOEXEC);
        if (g_motor_fd >= 0) {
            mst.current_tick = qnx_scan.tick;
            mst.rpm = qnx_scan.ego_speed_mps;
            int mrc = devctl(g_motor_fd, DCMD_AEGIS_WAIT_MOTOR_STATUS, &mst, sizeof(mst), NULL);
            push_wire_tap("DCMD_AEGIS_WAIT_MOTOR", AEGIS_MOTOR_PATH, devctl_err(mrc),
                          &mst, sizeof(mst));
            if (mrc != EOK) {
                close(g_motor_fd);
                g_motor_fd = -1;
            }
        }
    }

    aegis_actuator_status_t st;
    memset(&st, 0, sizeof(st));
    if (g_procs[IDX_BRAKE].alive) {
        if (g_brake_fd < 0) g_brake_fd = open(AEGIS_ACTUATOR_PATH, O_RDWR | O_CLOEXEC);
        if (g_brake_fd >= 0) {
            st.current_tick = qnx_scan.tick;
            st.hazard_active = qnx_scan.hazard_active;
            int brc = devctl(g_brake_fd, DCMD_AEGIS_WAIT_STATUS, &st, sizeof(st), NULL);
            push_wire_tap("DCMD_AEGIS_WAIT_STATUS", AEGIS_ACTUATOR_PATH, devctl_err(brc),
                          &st, sizeof(st));
            if (brc != EOK) {
                close(g_brake_fd);
                g_brake_fd = -1;
            }
        }
    }
    drain_ivi_stats();

    if (st.watchdog_tripped && !g_prev_brake_wd) {
        push_event("WATCHDOG AEB HOLD tripped tick=%u last_cmd_tick=%u (brake=100%%, torque_cut=1)",
                   qnx_scan.tick, st.last_cmd_tick);
    } else if (!st.watchdog_tripped && g_prev_brake_wd) {
        push_event("WATCHDOG CLEARED — planner/lidar IPC loop restored tick=%u", qnx_scan.tick);
    }
    g_prev_brake_wd = st.watchdog_tripped;

    if (mst.watchdog_tripped && !g_prev_motor_wd) {
        push_event("MOTOR WATCHDOG TORQUE-CUT tripped tick=%u (torque=0.0 N*m)", qnx_scan.tick);
    }
    g_prev_motor_wd = mst.watchdog_tripped;

    if (st.rogue_blocks > g_prev_brake_rogue) {
        push_event("EPERM kernel ability '%s' denied pid=%d uid=%u (blocks=%u)",
                   AEGIS_ABILITY_BRAKE_WRITE, (int)st.ability_denied_pid,
                   (unsigned)st.ability_denied_uid, st.rogue_blocks);
        g_prev_brake_rogue = st.rogue_blocks;
    }

    if (mst.rogue_blocks > g_prev_motor_rogue) {
        push_event("EPERM kernel ability '%s' denied pid=%d uid=%u (blocks=%u)",
                   AEGIS_ABILITY_MOTOR_WRITE, (int)mst.ability_denied_pid,
                   (unsigned)mst.ability_denied_uid, mst.rogue_blocks);
        g_prev_motor_rogue = mst.rogue_blocks;
    }

    int mono_prio = PRIO_MONO, mono_rprio = PRIO_MONO, mono_policy = SCHED_FIFO, mono_state = 0;
    char mono_secpol[40] = "aegis_mono_t";
    if (g_mono_alive) {
        query_tid_status(g_mono_pid, &mono_prio, &mono_rprio, &mono_policy, &mono_state,
                         mono_secpol, sizeof(mono_secpol));
    }
    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (g_procs[i].alive) {
            query_tid_status(g_procs[i].pid, &g_procs[i].prio, &g_procs[i].real_prio,
                             &g_procs[i].policy, &g_procs[i].state,
                             g_procs[i].secpol_type, sizeof(g_procs[i].secpol_type));
        }
    }

    char out[16384];
    size_t pos = 0;
    append_fmt(out, sizeof(out), &pos,
        "{\"tick\":%u,"
        "\"mono\":{\"alive\":%s,\"pid\":%d,\"uid\":%u,\"last_signal\":%d,\"brake_pct\":%.1f,"
        "\"motor_torque_nm\":%.1f,\"steer_rad\":%.4f,\"aeb_active\":%s,\"prio\":%d,\"real_prio\":%d,"
        "\"sched_policy\":\"%s\",\"secpol_type\":\"%s\",\"state\":\"%s\"},"
        "\"qnx\":{\"brake_pct\":%.1f,\"steer_rad\":%.4f,\"aeb_active\":%s,"
        "\"watchdog_tripped\":%s,\"rogue_blocks\":%u,\"respawn_count\":%u,\"last_cmd_tick\":%u,"
        "\"ability\":\"%s\","
        "\"secpol_active\":%s,\"secpol_immutable\":%s,\"secpol_id\":\"0x%08x\","
        "\"shm_rays\":%u,\"shm_hijack_blocks\":%u,\"shm_hijack_err\":%d,"
        "\"motor\":{\"torque_nm\":%.1f,\"rpm\":%.1f,\"power_kw\":%.2f,\"regen_pct\":%.1f,"
        "\"torque_cut\":%s,\"watchdog_tripped\":%s,\"rogue_blocks\":%u,\"last_err\":%d,"
        "\"ability_denied_uid\":%u,\"ability_denied_pid\":%d},"
        "\"procs\":{",
        qnx_scan.tick,
        g_mono_alive ? "true" : "false", (int)g_mono_pid, AEGIS_MONO_UID, g_mono_last_sig,
        mono_cmd.brake_pct, mono_cmd.motor_torque_nm, mono_cmd.steer_rad,
        mono_cmd.aeb_active ? "true" : "false", mono_prio, mono_rprio,
        policy_name(mono_policy), mono_secpol, state_name(g_mono_alive, mono_state),
        st.brake_pct, st.steer_rad, st.aeb_active ? "true" : "false",
        st.watchdog_tripped ? "true" : "false", st.rogue_blocks, g_total_respawns, st.last_cmd_tick,
        AEGIS_ABILITY_BRAKE_WRITE,
        g_secpol_active ? "true" : "false", g_secpol_immutable ? "true" : "false", (unsigned)g_secpol_id,
        AEGIS_LIDAR_RAYS, g_shm_hijack_blocks, g_shm_hijack_err,
        mst.torque_nm, mst.rpm, mst.power_kw, mst.regen_pct,
        mst.torque_cut ? "true" : "false", mst.watchdog_tripped ? "true" : "false",
        mst.rogue_blocks, mst.last_err, mst.ability_denied_uid, mst.ability_denied_pid);

    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        proc_entry_t *p = &g_procs[i];
        append_fmt(out, sizeof(out), &pos,
            "%s\"%s\":{\"alive\":%s,\"pid\":%d,\"uid\":%u,\"prio\":%d,\"real_prio\":%d,"
            "\"sched_policy\":\"%s\",\"secpol_type\":\"%s\",\"state\":\"%s\",\"restarts\":%d,\"last_signal\":%d}",
            i > 0 ? "," : "",
            p->name, p->alive ? "true" : "false", (int)p->pid, (unsigned)p->uid,
            p->prio, p->real_prio, policy_name(p->policy), p->secpol_type,
            state_name(p->alive, p->state), p->restarts, p->last_signal);
    }

    append_fmt(out, sizeof(out), &pos, "}},\"events\":[");
    for (int i = 0; i < g_event_count; i++) {
        append_fmt(out, sizeof(out), &pos, "%s{\"tick\":%u,\"msg\":\"",
                   i > 0 ? "," : "", g_events[i].tick);
        append_json_escaped(out, sizeof(out), &pos, g_events[i].msg);
        append_fmt(out, sizeof(out), &pos, "\"}");
    }
    append_fmt(out, sizeof(out), &pos, "],\"wire_taps\":[");
    for (int i = 0; i < g_wire_tap_count; i++) {
        append_fmt(out, sizeof(out), &pos,
                   "%s{\"op\":\"%s\",\"target\":\"%s\",\"err\":%d,\"corr_id\":%u,\"hex\":\"%s\"}",
                   i > 0 ? "," : "", g_wire_taps[i].op, g_wire_taps[i].target,
                   g_wire_taps[i].err, g_wire_taps[i].corr_id, g_wire_taps[i].hex);
    }
    append_fmt(out, sizeof(out), &pos, "]}\n");
    g_event_count = 0;
    g_wire_tap_count = 0;

    drain_pulses_and_reap(1);
    (void)write_full_retry(reply_fd, out, pos);
}

static void serve_stream(int fd) {
    char buf[4096];
    size_t used = 0;
    int skipping_overflow = 0;
    while (!g_shutdown) {
        ssize_t n = read(fd, buf + used, sizeof(buf) - 1 - used);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) {
                if (g_shutdown) break;
                continue;
            }
            break;
        }
        used += (size_t)n;
        buf[used] = '\0';

        char *start = buf;
        char *nl;
        while ((nl = strchr(start, '\n')) != NULL) {
            *nl = '\0';
            if (nl > start && *(nl - 1) == '\r') *(nl - 1) = '\0';
            if (skipping_overflow) {
                skipping_overflow = 0;
            } else if (*start) {
                char cmd_type[32] = {0};
                if (!parse_string(start, "type", cmd_type, sizeof(cmd_type))) {
                    const char *err = "{\"error\":\"unknown_command\"}\n";
                    (void)write_full_retry(fd, err, strlen(err));
                } else if (strcmp(cmd_type, "step") == 0) {
                    handle_step(start, fd);
                } else if (strcmp(cmd_type, "chaos") == 0) {
                    handle_chaos(start);
                    const char *ack = "{\"ack\":\"chaos\"}\n";
                    (void)write_full_retry(fd, ack, strlen(ack));
                } else if (strcmp(cmd_type, "inject") == 0) {
                    handle_inject(start);
                    const char *ack = "{\"ack\":\"inject\"}\n";
                    (void)write_full_retry(fd, ack, strlen(ack));
                } else if (strcmp(cmd_type, "trace_start") == 0) {
                    int trc = handle_trace_start(start);
                    const char *reply = trc > 0
                        ? "{\"ack\":\"trace_start\"}\n"
                        : trc < 0 ? "{\"error\":\"invalid_trace_path\"}\n" : "{\"error\":\"trace_start_failed\"}\n";
                    (void)write_full_retry(fd, reply, strlen(reply));
                } else if (strcmp(cmd_type, "trace_stop") == 0) {
                    handle_trace_stop();
                    const char *ack = "{\"ack\":\"trace_stop\"}\n";
                    (void)write_full_retry(fd, ack, strlen(ack));
                } else if (strcmp(cmd_type, "fetch_kev") == 0) {
                    uint32_t offset = 0, len = 3072;
                    parse_uint(start, "offset", &offset);
                    parse_uint(start, "len", &len);
                    write_kev_chunk_reply(fd, offset, len);
                } else if (strcmp(cmd_type, "reset") == 0) {
                    handle_reset();
                    const char *ack = "{\"ack\":\"reset\"}\n";
                    (void)write_full_retry(fd, ack, strlen(ack));
                } else {
                    const char *err = "{\"error\":\"unknown_command\"}\n";
                    (void)write_full_retry(fd, err, strlen(err));
                }
            }
            start = nl + 1;
        }
        size_t rem = strlen(start);
        if (rem > 0 && start != buf) memmove(buf, start, rem);
        used = rem;
        if (used >= sizeof(buf) - 1) {
            used = 0;
            skipping_overflow = 1;
        }
    }
}

static int open_serial_raw(const char *dev) {
    int fd = open(dev, O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (fd < 0) return -1;
    struct termios tio;
    if (tcgetattr(fd, &tio) == 0) {
        cfmakeraw(&tio);
        cfsetispeed(&tio, B115200);
        cfsetospeed(&tio, B115200);
        tio.c_cflag |= (CS8 | CREAD | CLOCAL);
        tio.c_cc[VMIN] = 1;
        tio.c_cc[VTIME] = 0;
        tcsetattr(fd, TCSANOW, &tio);
    }
    return fd;
}

int main(int argc, char *argv[]) {
    int tcp_port = 0;
    const char *serial_dev = NULL;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            tcp_port = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--serial") == 0 && i + 1 < argc) {
            serial_dev = argv[++i];
        } else if (strcmp(argv[i], "--respawn-window") == 0 && i + 1 < argc) {
            g_respawn_window = atoi(argv[++i]);
            if (g_respawn_window < 0) g_respawn_window = 0;
        }
    }
    if (tcp_port <= 0 && serial_dev == NULL) {
        fprintf(stderr, "Usage: %s --port PORT | --serial /dev/ser2 [--respawn-window N]\n", argv[0]);
        return EXIT_FAILURE;
    }

    signal(SIGPIPE, SIG_IGN);
    struct sigaction shutdown_sa;
    memset(&shutdown_sa, 0, sizeof(shutdown_sa));
    shutdown_sa.sa_handler = on_shutdown_signal;
    sigemptyset(&shutdown_sa.sa_mask);
    if (sigaction(SIGINT, &shutdown_sa, NULL) != 0 || sigaction(SIGTERM, &shutdown_sa, NULL) != 0) {
        perror("sigaction shutdown");
        return EXIT_FAILURE;
    }

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_GUARDIAN;
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-guardian sched_setparam");
        return EXIT_FAILURE;
    }

    struct rlimit rl = { .rlim_cur = 0, .rlim_max = 0 };
    (void)setrlimit(RLIMIT_CORE, &rl);

    init_slog();

    if (secpol_get_policy_id(&g_secpol_id) == 0 && g_secpol_id != SECPOL_POLICY_ID_NO_POLICY) {
        g_secpol_active = 1;
        g_secpol_immutable = ((g_secpol_id & SECPOL_POLICY_ID_IMMUTABLE) != 0) ? 1 : 0;
        if (secpol_transition_type(NULL, "aegis_guardian_t", SECPOL_TYPE_NAME) != 0) {
            if (g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_ERROR, "secpol_transition_type(aegis_guardian_t) failed: %s", strerror(errno));
            }
            fprintf(stderr, "secpol_transition_type(aegis_guardian_t) failed: %s\n", strerror(errno));
            return EXIT_FAILURE;
        }
    }

    g_brake_ability = create_or_lookup_ability(AEGIS_ABILITY_BRAKE_WRITE);
    g_motor_write_ability = create_or_lookup_ability(AEGIS_ABILITY_MOTOR_WRITE);
    g_lidar_write_ability = create_or_lookup_ability(AEGIS_ABILITY_LIDAR_WRITE);
    g_lidar_read_ability = create_or_lookup_ability(AEGIS_ABILITY_LIDAR_READ);
    g_status_ability = create_or_lookup_ability(AEGIS_ABILITY_ACTUATOR_STATUS);
    g_motor_status_ability = create_or_lookup_ability(AEGIS_ABILITY_MOTOR_STATUS);

    if (g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_INFO,
               "Abilities ready brake=%d motor=%d lidar_w=%d lidar_r=%d act_st=%d mot_st=%d",
               g_brake_ability, g_motor_write_ability, g_lidar_write_ability,
               g_lidar_read_ability, g_status_ability, g_motor_status_ability);
    }

    g_chid = ChannelCreate(_NTO_CHF_PRIVATE);
    if (g_chid < 0) {
        perror("ChannelCreate guardian");
        return EXIT_FAILURE;
    }
    int coid = ConnectAttach(0, 0, g_chid, _NTO_SIDE_CHANNEL, 0);
    if (coid < 0) {
        perror("ConnectAttach guardian");
        return EXIT_FAILURE;
    }
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, PRIO_GUARDIAN, PULSE_PROC_DEATH, 0);
    SIGEV_MAKE_UPDATEABLE(&ev);
    if (MsgRegisterEvent(&ev, SYSMGR_COID) != 0) {
        perror("MsgRegisterEvent");
        return EXIT_FAILURE;
    }
    g_notify_id = procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH, &ev);
    if (g_notify_id == -1) {
        perror("procmgr_event_notify_add");
        return EXIT_FAILURE;
    }

    handle_reset();
    if (g_shutdown) {
        shutdown_children();
        return EXIT_SUCCESS;
    }

    if (serial_dev != NULL) {
        int sfd = open_serial_raw(serial_dev);
        if (sfd < 0) {
            perror("open serial");
            shutdown_children();
            return EXIT_FAILURE;
        }
        printf("AEGIS_GUARDIAN_READY transport=serial dev=%s pid=%d ability=%d motor_ability=%d\n",
               serial_dev, (int)getpid(), g_brake_ability, g_motor_write_ability);
        fflush(stdout);
        serve_stream(sfd);
        close(sfd);
        shutdown_children();
        return EXIT_SUCCESS;
    }

    int srv = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (srv < 0) {
        perror("socket");
        shutdown_children();
        return EXIT_FAILURE;
    }
    int yes = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)tcp_port);
    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(srv, 4) != 0) {
        perror("bind/listen");
        close(srv);
        shutdown_children();
        return EXIT_FAILURE;
    }
    printf("AEGIS_GUARDIAN_READY transport=tcp port=%d pid=%d ability=%d motor_ability=%d\n",
           tcp_port, (int)getpid(), g_brake_ability, g_motor_write_ability);
    fflush(stdout);
    while (!g_shutdown) {
        int cli = accept(srv, NULL, NULL);
        if (cli < 0) {
            if (errno == EINTR) {
                if (g_shutdown) break;
                continue;
            }
            break;
        }
        set_cloexec(cli);
        int nodelay = 1;
        setsockopt(cli, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
        serve_stream(cli);
        close(cli);
    }
    close(srv);
    shutdown_children();
    return EXIT_SUCCESS;
}
