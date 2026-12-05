#include <arpa/inet.h>
#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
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
    pid_t pid;
    int   alive;
    int   last_signal;
    int   restarts;
    int   prio;
    int   real_prio;
    int   state;
    int   respawn_at_tick;
    uid_t uid;
    gid_t gid;
} proc_entry_t;

enum {
    IDX_BRAKE = 0,
    IDX_LIDAR = 1,
    IDX_PLANNER = 2,
    IDX_INFOTAINMENT = 3,
    NUM_QNX_PROCS = 4
};

static proc_entry_t g_procs[NUM_QNX_PROCS] = {
    {"brake",        "/proc/boot/aegis-brake",        -1, 0, 0, 0, PRIO_BRAKE,        PRIO_BRAKE,        0, -1, AEGIS_BRAKE_UID,        AEGIS_BRAKE_GID},
    {"lidar",        "/proc/boot/aegis-lidar",        -1, 0, 0, 0, PRIO_LIDAR,        PRIO_LIDAR,        0, -1, AEGIS_LIDAR_UID,        AEGIS_LIDAR_GID},
    {"planner",      "/proc/boot/aegis-planner",      -1, 0, 0, 0, PRIO_PLANNER,      PRIO_PLANNER,      0, -1, AEGIS_PLANNER_UID,      AEGIS_PLANNER_GID},
    {"infotainment", "/proc/boot/aegis-infotainment", -1, 0, 0, 0, PRIO_INFOTAINMENT, PRIO_INFOTAINMENT, 0, -1, AEGIS_INFOTAINMENT_UID, AEGIS_INFOTAINMENT_GID},
};

static pid_t    g_mono_pid = -1;
static int      g_mono_alive = 0;
static int      g_mono_last_sig = 0;
static int      g_mono_in_fd = -1;
static int      g_mono_out_fd = -1;
static uint32_t g_mono_pending_fault = MONO_FAULT_NONE;

static int      g_lidar_fd = -1;
static int      g_brake_fd = -1;
static uint32_t g_tick = 0;
static uint32_t g_total_respawns = 0;
static uint32_t g_prev_rogue_blocks = 0;
static uint32_t g_prev_watchdog = 0;
static int      g_respawn_window = 0;
static int      g_brake_ability = -1;
static int      g_lidar_write_ability = -1;
static int      g_lidar_read_ability = -1;
static int      g_status_ability = -1;
static int      g_in_reset = 0;
static slog2_buffer_t g_slog = NULL;

static int g_chid = -1;
static int g_notify_id = -1;

#define MAX_EVENTS 16
typedef struct {
    uint32_t tick;
    char msg[160];
} event_item_t;
static event_item_t g_events[MAX_EVENTS];
static int g_event_count = 0;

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
    char buf[160];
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
    int id = procmgr_ability_create(name, PROCMGR_ADN_ROOT);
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

    int is_resmgr = (uid == AEGIS_BRAKE_UID || uid == AEGIS_LIDAR_UID);
    if (is_resmgr) {
        if (lock_std_ability(PROCMGR_AID_PATHSPACE, 1) != 0) return 3;
        if (lock_std_ability(PROCMGR_AID_PUBLIC_CHANNEL, 1) != 0) return 4;
        if (lock_std_ability(PROCMGR_AID_XPROCESS_ABLE, 1) != 0) return 5;
    } else {
        /* Non-resmgr workers keep PATHSPACE & XPROCESS_ABLE locked denied (non-root default),
           while retaining PUBLIC_CHANNEL needed by libc/runtime startup across execv() */
        if (lock_std_ability(PROCMGR_AID_PATHSPACE, 0) != 0) return 3;
        if (lock_std_ability(PROCMGR_AID_XPROCESS_ABLE, 0) != 0) return 5;
    }

    if (g_brake_ability >= 0 &&
        lock_std_ability((unsigned)g_brake_ability, uid == AEGIS_PLANNER_UID) != 0) {
        return 6;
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
    return 0;
}

static void prepare_and_exec_child(const char *bin, uid_t uid, gid_t gid) {
    struct rlimit rl = { .rlim_cur = 0, .rlim_max = 0 };
    (void)setrlimit(RLIMIT_CORE, &rl);

    /* Drop priority from guardian's PRIO_GUARDIAN (20) BEFORE tightening PROCMGR_AID_PRIORITY cap */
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

static pid_t spawn_simple(const char *bin, uid_t uid, gid_t gid) {
    pid_t pid = fork();
    if (pid == 0) {
        prepare_and_exec_child(bin, uid, gid);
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
    pid_t pid = spawn_simple(p->bin, p->uid, p->gid);
    if (pid > 0) {
        p->pid = pid;
        p->alive = 1;
        p->respawn_at_tick = -1;
        if (is_respawn) {
            p->restarts++;
            g_total_respawns++;
        }
        if (idx == IDX_BRAKE) {
            if (g_brake_fd >= 0) close(g_brake_fd);
            g_brake_fd = wait_and_open_server(AEGIS_ACTUATOR_PATH, pid);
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

    pid_t pid = fork();
    if (pid < 0) {
        close(p2c[0]); close(p2c[1]);
        close(c2p[0]); close(c2p[1]);
        return;
    }
    if (pid == 0) {
        dup2(p2c[0], STDIN_FILENO);
        dup2(c2p[1], STDOUT_FILENO);
        close(p2c[0]); close(p2c[1]);
        close(c2p[0]); close(c2p[1]);
        prepare_and_exec_child("/proc/boot/aegis-mono", AEGIS_MONO_UID, AEGIS_MONO_GID);
    }
    close(p2c[0]);
    close(c2p[1]);
    g_mono_in_fd = p2c[1];
    g_mono_out_fd = c2p[0];
    g_mono_pid = pid;
    g_mono_alive = 1;
    g_mono_last_sig = 0;
    g_mono_pending_fault = MONO_FAULT_NONE;
    push_event("STARTED mono pid=%d uid=%u prio=%d", (int)pid, AEGIS_MONO_UID, PRIO_MONO);
}

static void query_tid_status(pid_t pid, int *prio, int *real_prio, int *state) {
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
        *state = (int)st.state;
    }
    close(fd);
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
                if (i == IDX_LIDAR && g_lidar_fd >= 0) {
                    close(g_lidar_fd);
                    g_lidar_fd = -1;
                } else if (i == IDX_BRAKE && g_brake_fd >= 0) {
                    close(g_brake_fd);
                    g_brake_fd = -1;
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

    if (!allow_respawn || g_in_reset) return;

    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (!g_procs[i].alive && g_procs[i].respawn_at_tick >= 0 &&
            (int)g_tick >= g_procs[i].respawn_at_tick) {
            start_qnx_proc(i, 1);
        }
    }
}

static int parse_double(const char *line, const char *key, double *out) {
    char pat[48];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) return 0;
    *out = strtod(p + strlen(pat), NULL);
    return 1;
}

static int parse_uint(const char *line, const char *key, uint32_t *out) {
    char pat[48];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(line, pat);
    if (!p) return 0;
    p += strlen(pat);
    while (*p == ' ') p++;
    if (strncmp(p, "true", 4) == 0) { *out = 1; return 1; }
    if (strncmp(p, "false", 5) == 0) { *out = 0; return 1; }
    *out = (uint32_t)strtoul(p, NULL, 10);
    return 1;
}

static void handle_chaos(const char *line) {
    if (strstr(line, "\"kill_lidar\"")) {
        push_event("CHAOS INJECTED: SIGKILL -> lidar & mono");
        if (g_procs[IDX_LIDAR].alive) kill(g_procs[IDX_LIDAR].pid, SIGKILL);
        if (g_mono_alive) kill(g_mono_pid, SIGKILL);
    } else if (strstr(line, "\"segv_planner\"")) {
        push_event("CHAOS INJECTED: SIGSEGV fault -> planner & mono");
        if (g_procs[IDX_PLANNER].alive) kill(g_procs[IDX_PLANNER].pid, SIGUSR1);
        if (g_mono_alive) kill(g_mono_pid, SIGUSR1);
    } else if (strstr(line, "\"cpu_flood\"")) {
        push_event("CHAOS INJECTED: CPU flood (prio %d infotainment & mono worker)", PRIO_INFOTAINMENT);
        if (g_procs[IDX_INFOTAINMENT].alive) kill(g_procs[IDX_INFOTAINMENT].pid, SIGUSR1);
        g_mono_pending_fault |= MONO_FAULT_CPU_FLOOD;
    } else if (strstr(line, "\"rogue_brake\"")) {
        push_event("CHAOS INJECTED: Rogue DCMD_AEGIS_SET_CMD from uid=%u & mono thread",
                   AEGIS_INFOTAINMENT_UID);
        if (g_procs[IDX_INFOTAINMENT].alive) kill(g_procs[IDX_INFOTAINMENT].pid, SIGUSR2);
        g_mono_pending_fault |= MONO_FAULT_ROGUE_BRAKE;
    } else if (strstr(line, "\"chaos_storm\"")) {
        push_event("CHAOS STORM INJECTED: CPU flood + UID-200 rogue SET_CMD + SIGKILL lidar & mono");
        if (g_procs[IDX_INFOTAINMENT].alive) {
            kill(g_procs[IDX_INFOTAINMENT].pid, SIGUSR2);
            kill(g_procs[IDX_INFOTAINMENT].pid, SIGUSR1);
        }
        if (g_procs[IDX_LIDAR].alive) kill(g_procs[IDX_LIDAR].pid, SIGKILL);
        g_mono_pending_fault |= (MONO_FAULT_CPU_FLOOD | MONO_FAULT_ROGUE_BRAKE);
        if (g_mono_alive) kill(g_mono_pid, SIGKILL);
    }
}

static void handle_reset(void) {
    static const int k_base_prios[NUM_QNX_PROCS] = {
        PRIO_BRAKE, PRIO_LIDAR, PRIO_PLANNER, PRIO_INFOTAINMENT
    };
    g_in_reset = 1;
    g_tick = 0;
    g_total_respawns = 0;
    g_prev_rogue_blocks = 0;
    g_prev_watchdog = 0;
    g_event_count = 0;
    g_mono_pending_fault = MONO_FAULT_NONE;

    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (g_procs[i].alive && g_procs[i].pid > 0) {
            kill(g_procs[i].pid, SIGKILL);
            waitpid_retry(g_procs[i].pid, NULL, 0);
        }
        g_procs[i].alive = 0;
        g_procs[i].last_signal = 0;
        g_procs[i].restarts = 0;
        g_procs[i].prio = k_base_prios[i];
        g_procs[i].real_prio = k_base_prios[i];
        g_procs[i].state = 0;
        g_procs[i].respawn_at_tick = -1;
    }
    if (g_lidar_fd >= 0) { close(g_lidar_fd); g_lidar_fd = -1; }
    if (g_brake_fd >= 0) { close(g_brake_fd); g_brake_fd = -1; }

    drain_pulses_and_reap(0);
    g_in_reset = 0;

    start_qnx_proc(IDX_BRAKE, 0);
    start_qnx_proc(IDX_LIDAR, 0);
    start_qnx_proc(IDX_PLANNER, 0);
    start_qnx_proc(IDX_INFOTAINMENT, 0);
    start_mono();
    push_event("RESET COMPLETE — QNX least-privilege pipeline & Monolithic baseline armed");
}

static void handle_step(const char *line, int reply_fd) {
    aegis_scan_t qnx_scan;
    memset(&qnx_scan, 0, sizeof(qnx_scan));
    parse_uint(line, "tick", &qnx_scan.tick);
    parse_uint(line, "hazard", &qnx_scan.hazard_active);
    parse_double(line, "ego_speed", &qnx_scan.ego_speed_mps);
    parse_double(line, "obstacle_dist", &qnx_scan.obstacle_dist_m);
    parse_double(line, "obstacle_rel", &qnx_scan.obstacle_rel_mps);
    parse_double(line, "lane_offset", &qnx_scan.lane_offset_m);

    /* Independent world observation for Monolithic lane (identical before divergence) */
    aegis_scan_t mono_scan = qnx_scan;
    double m_speed = mono_scan.ego_speed_mps;
    double m_dist = mono_scan.obstacle_dist_m;
    if (parse_double(line, "mono_speed", &m_speed)) mono_scan.ego_speed_mps = m_speed;
    if (parse_double(line, "mono_dist", &m_dist)) mono_scan.obstacle_dist_m = m_dist;

    g_tick = qnx_scan.tick;

    /* 1. Step Monolithic baseline with its own scan */
    aegis_cmd_t mono_cmd;
    memset(&mono_cmd, 0, sizeof(mono_cmd));
    if (g_mono_alive && g_mono_in_fd >= 0 && g_mono_out_fd >= 0) {
        aegis_mono_req_t req;
        memset(&req, 0, sizeof(req));
        req.scan = mono_scan;
        req.fault_cmd = g_mono_pending_fault;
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

    /* 2. Step QNX Microkernel pipeline via blocking event-driven IPC */
    if (g_procs[IDX_LIDAR].alive) {
        if (g_lidar_fd < 0) g_lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR | O_CLOEXEC);
        if (g_lidar_fd >= 0) {
            if (devctl(g_lidar_fd, DCMD_AEGIS_SET_SCAN, &qnx_scan, sizeof(qnx_scan), NULL) != EOK) {
                close(g_lidar_fd);
                g_lidar_fd = -1;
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
            if (devctl(g_brake_fd, DCMD_AEGIS_WAIT_STATUS, &st, sizeof(st), NULL) != EOK) {
                close(g_brake_fd);
                g_brake_fd = -1;
            }
        }
    }

    if (st.watchdog_tripped && !g_prev_watchdog) {
        push_event("WATCHDOG AEB HOLD tripped tick=%u last_cmd_tick=%u (brake=100%%)",
                   qnx_scan.tick, st.last_cmd_tick);
    } else if (!st.watchdog_tripped && g_prev_watchdog) {
        push_event("WATCHDOG CLEARED — planner/lidar IPC loop restored tick=%u", qnx_scan.tick);
    }
    g_prev_watchdog = st.watchdog_tripped;

    if (st.rogue_blocks > g_prev_rogue_blocks) {
        push_event("EPERM kernel ability '%s' denied pid=%d uid=%u (blocks=%u)",
                   AEGIS_ABILITY_BRAKE_WRITE, (int)st.ability_denied_pid,
                   (unsigned)st.ability_denied_uid, st.rogue_blocks);
        g_prev_rogue_blocks = st.rogue_blocks;
    }

    int mono_prio = PRIO_MONO, mono_rprio = PRIO_MONO, mono_state = 0;
    if (g_mono_alive) query_tid_status(g_mono_pid, &mono_prio, &mono_rprio, &mono_state);
    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (g_procs[i].alive) {
            query_tid_status(g_procs[i].pid, &g_procs[i].prio, &g_procs[i].real_prio, &g_procs[i].state);
        }
    }

    char out[4096];
    size_t pos = 0;
    append_fmt(out, sizeof(out), &pos,
        "{\"tick\":%u,"
        "\"mono\":{\"alive\":%s,\"pid\":%d,\"uid\":%u,\"last_signal\":%d,\"brake_pct\":%.1f,"
        "\"steer_rad\":%.4f,\"aeb_active\":%s,\"prio\":%d,\"state\":\"%s\"},"
        "\"qnx\":{\"brake_pct\":%.1f,\"steer_rad\":%.4f,\"aeb_active\":%s,"
        "\"watchdog_tripped\":%s,\"rogue_blocks\":%u,\"respawn_count\":%u,\"last_cmd_tick\":%u,"
        "\"ability\":\"%s\",\"procs\":{",
        qnx_scan.tick,
        g_mono_alive ? "true" : "false", (int)g_mono_pid, AEGIS_MONO_UID, g_mono_last_sig,
        mono_cmd.brake_pct, mono_cmd.steer_rad, mono_cmd.aeb_active ? "true" : "false",
        mono_prio, state_name(g_mono_alive, mono_state),
        st.brake_pct, st.steer_rad, st.aeb_active ? "true" : "false",
        st.watchdog_tripped ? "true" : "false", st.rogue_blocks, g_total_respawns, st.last_cmd_tick,
        AEGIS_ABILITY_BRAKE_WRITE);

    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        proc_entry_t *p = &g_procs[i];
        append_fmt(out, sizeof(out), &pos,
            "%s\"%s\":{\"alive\":%s,\"pid\":%d,\"uid\":%u,\"prio\":%d,\"real_prio\":%d,"
            "\"state\":\"%s\",\"restarts\":%d,\"last_signal\":%d}",
            i > 0 ? "," : "",
            p->name, p->alive ? "true" : "false", (int)p->pid, (unsigned)p->uid,
            p->prio, p->real_prio, state_name(p->alive, p->state),
            p->restarts, p->last_signal);
    }

    append_fmt(out, sizeof(out), &pos, "}},\"events\":[");
    for (int i = 0; i < g_event_count; i++) {
        append_fmt(out, sizeof(out), &pos, "%s{\"tick\":%u,\"msg\":\"",
                   i > 0 ? "," : "", g_events[i].tick);
        append_json_escaped(out, sizeof(out), &pos, g_events[i].msg);
        append_fmt(out, sizeof(out), &pos, "\"}");
    }
    append_fmt(out, sizeof(out), &pos, "]}\n");
    g_event_count = 0;

    /* Reap death notifications & respawn recovery AFTER emitting telemetry snapshot cleanly */
    drain_pulses_and_reap(1);

    (void)write_full_retry(reply_fd, out, pos);
}

static void serve_stream(int fd) {
    char buf[2048];
    size_t used = 0;
    int skipping_overflow = 0;
    for (;;) {
        ssize_t n = read(fd, buf + used, sizeof(buf) - 1 - used);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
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
                if (strstr(start, "\"step\"")) {
                    handle_step(start, fd);
                } else if (strstr(start, "\"chaos\"")) {
                    handle_chaos(start);
                    const char *ack = "{\"ack\":\"chaos\"}\n";
                    (void)write_full_retry(fd, ack, strlen(ack));
                } else if (strstr(start, "\"reset\"")) {
                    handle_reset();
                    const char *ack = "{\"ack\":\"reset\"}\n";
                    (void)write_full_retry(fd, ack, strlen(ack));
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

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_GUARDIAN;
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-guardian sched_setparam");
        return EXIT_FAILURE;
    }

    init_slog();

    g_brake_ability = create_or_lookup_ability(AEGIS_ABILITY_BRAKE_WRITE);
    g_lidar_write_ability = create_or_lookup_ability(AEGIS_ABILITY_LIDAR_WRITE);
    g_lidar_read_ability = create_or_lookup_ability(AEGIS_ABILITY_LIDAR_READ);
    g_status_ability = create_or_lookup_ability(AEGIS_ABILITY_ACTUATOR_STATUS);

    if (g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_INFO,
               "Abilities ready brake_write=%d lidar_write=%d lidar_read=%d actuator_status=%d",
               g_brake_ability, g_lidar_write_ability, g_lidar_read_ability, g_status_ability);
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

    if (serial_dev != NULL) {
        int sfd = open_serial_raw(serial_dev);
        if (sfd < 0) {
            perror("open serial");
            return EXIT_FAILURE;
        }
        printf("AEGIS_GUARDIAN_READY transport=serial dev=%s pid=%d ability=%d\n",
               serial_dev, (int)getpid(), g_brake_ability);
        fflush(stdout);
        serve_stream(sfd);
        close(sfd);
        return EXIT_SUCCESS;
    }

    int srv = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (srv < 0) {
        perror("socket");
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
        return EXIT_FAILURE;
    }
    printf("AEGIS_GUARDIAN_READY transport=tcp port=%d pid=%d ability=%d\n",
           tcp_port, (int)getpid(), g_brake_ability);
    fflush(stdout);
    for (;;) {
        int cli = accept(srv, NULL, NULL);
        if (cli < 0) {
            if (errno == EINTR) continue;
            break;
        }
        set_cloexec(cli);
        int nodelay = 1;
        setsockopt(cli, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
        serve_stream(cli);
        close(cli);
    }
    close(srv);
    return EXIT_SUCCESS;
}
