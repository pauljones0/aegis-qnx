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
    {"brake",        "/proc/boot/aegis-brake",        -1, 0, 0, 0, PRIO_BRAKE,        PRIO_BRAKE,        0, -1, 0, 0},
    {"lidar",        "/proc/boot/aegis-lidar",        -1, 0, 0, 0, PRIO_LIDAR,        PRIO_LIDAR,        0, -1, 0, 0},
    {"planner",      "/proc/boot/aegis-planner",      -1, 0, 0, 0, PRIO_PLANNER,      PRIO_PLANNER,      0, -1, 0, 0},
    {"infotainment", "/proc/boot/aegis-infotainment", -1, 0, 0, 0, PRIO_INFOTAINMENT, PRIO_INFOTAINMENT, 0, -1, AEGIS_INFOTAINMENT_UID, AEGIS_INFOTAINMENT_GID},
};

static pid_t g_mono_pid = -1;
static int   g_mono_alive = 0;
static int   g_mono_last_sig = 0;
static int   g_mono_in_fd = -1;
static int   g_mono_out_fd = -1;

static int   g_lidar_fd = -1;
static int   g_brake_fd = -1;
static uint32_t g_tick = 0;
static uint32_t g_total_respawns = 0;
static uint32_t g_prev_rogue_blocks = 0;
static slog2_buffer_t g_slog = NULL;

static int g_chid = -1;
static int g_notify_id = -1;

#define MAX_EVENTS 12
typedef struct {
    uint32_t tick;
    char msg[160];
} event_item_t;
static event_item_t g_events[MAX_EVENTS];
static int g_event_count = 0;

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

static pid_t spawn_simple(const char *bin, uid_t uid, gid_t gid) {
    pid_t pid = fork();
    if (pid == 0) {
        if (gid != 0) setgid(gid);
        if (uid != 0) setuid(uid);
        char *const argv[] = {(char *)bin, NULL};
        execv(bin, argv);
        _exit(127);
    }
    return pid;
}

static void wait_for_path(const char *path) {
    for (int i = 0; i < 100; i++) {
        if (access(path, F_OK) == 0) return;
        sleep_ms(5);
    }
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
            wait_for_path(AEGIS_ACTUATOR_PATH);
            if (g_brake_fd >= 0) close(g_brake_fd);
            g_brake_fd = open(AEGIS_ACTUATOR_PATH, O_RDWR);
        } else if (idx == IDX_LIDAR) {
            wait_for_path(AEGIS_LIDAR_PATH);
            if (g_lidar_fd >= 0) close(g_lidar_fd);
            g_lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR);
        }
        if (is_respawn) {
            push_event("RESPAWNED %s new_pid=%d (restart #%d)", p->name, (int)pid, p->restarts);
        } else {
            push_event("STARTED %s pid=%d prio=%d", p->name, (int)pid, p->prio);
        }
    }
}

static void start_mono(void) {
    if (g_mono_alive && g_mono_pid > 0) {
        kill(g_mono_pid, SIGKILL);
        waitpid(g_mono_pid, NULL, 0);
    }
    if (g_mono_in_fd >= 0) { close(g_mono_in_fd); g_mono_in_fd = -1; }
    if (g_mono_out_fd >= 0) { close(g_mono_out_fd); g_mono_out_fd = -1; }

    int p2c[2], c2p[2];
    if (pipe(p2c) != 0 || pipe(c2p) != 0) return;

    pid_t pid = fork();
    if (pid == 0) {
        dup2(p2c[0], STDIN_FILENO);
        dup2(c2p[1], STDOUT_FILENO);
        close(p2c[0]); close(p2c[1]);
        close(c2p[0]); close(c2p[1]);
        char *const argv[] = {"/proc/boot/aegis-mono", NULL};
        execv("/proc/boot/aegis-mono", argv);
        _exit(127);
    }
    close(p2c[0]);
    close(c2p[1]);
    g_mono_in_fd = p2c[1];
    g_mono_out_fd = c2p[0];
    g_mono_pid = pid;
    g_mono_alive = 1;
    g_mono_last_sig = 0;
    push_event("STARTED mono pid=%d prio=%d", (int)pid, PRIO_MONO);
}

static void query_tid_status(pid_t pid, int *prio, int *real_prio, int *state) {
    if (pid <= 0) return;
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/as", (int)pid);
    int fd = open(path, O_RDONLY);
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
    case STATE_NANOSLEEP: return "SLEEP";
    default:              return "ACTIVE";
    }
}

static void drain_pulses_and_reap(void) {
    if (g_chid >= 0) {
        struct _pulse pulse;
        for (int i = 0; i < 8; i++) {
            TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, NULL, NULL);
            if (MsgReceivePulse(g_chid, &pulse, sizeof(pulse), NULL) == -1) break;
            if (pulse.code == PULSE_PROC_DEATH && g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_INFO,
                       "PROCMGR_EVENT_PROCESS_DEATH pulse received (value=%d)",
                       pulse.value.sival_int);
            }
        }
    }

    int st = 0;
    pid_t dead;
    while ((dead = waitpid(-1, &st, WNOHANG)) > 0) {
        int sig = WIFSIGNALED(st) ? WTERMSIG(st) : 0;
        if (dead == g_mono_pid) {
            g_mono_alive = 0;
            g_mono_last_sig = sig;
            push_event("CRASH mono pid=%d signal=%d (single-process control lost)", (int)dead, sig);
            continue;
        }
        for (int i = 0; i < NUM_QNX_PROCS; i++) {
            if (g_procs[i].pid == dead) {
                g_procs[i].alive = 0;
                g_procs[i].last_signal = sig;
                /* Hold brief 3-tick window so HUD + brake watchdog hold are unmistakably observable,
                   then respawn cleanly with a new PID. */
                g_procs[i].respawn_at_tick = (int)g_tick + 3;
                if (i == IDX_LIDAR && g_lidar_fd >= 0) {
                    close(g_lidar_fd);
                    g_lidar_fd = -1;
                }
                push_event("FAULT %s pid=%d signal=%d — isolated (other servers unaffected)",
                           g_procs[i].name, (int)dead, sig);
                break;
            }
        }
    }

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
        push_event("CHAOS INJECTED: CPU flood (prio %d infotainment)", PRIO_INFOTAINMENT);
        if (g_procs[IDX_INFOTAINMENT].alive) kill(g_procs[IDX_INFOTAINMENT].pid, SIGUSR1);
    } else if (strstr(line, "\"rogue_brake\"")) {
        push_event("CHAOS INJECTED: Rogue brake release from uid=%d & mono plugin", AEGIS_INFOTAINMENT_UID);
        if (g_procs[IDX_INFOTAINMENT].alive) kill(g_procs[IDX_INFOTAINMENT].pid, SIGUSR2);
        if (g_mono_alive) kill(g_mono_pid, SIGUSR2);
        sleep_ms(12);
    }
    sleep_ms(6);
    drain_pulses_and_reap();
}

static void handle_reset(void) {
    static const int k_base_prios[NUM_QNX_PROCS] = {
        PRIO_BRAKE, PRIO_LIDAR, PRIO_PLANNER, PRIO_INFOTAINMENT
    };
    g_tick = 0;
    g_total_respawns = 0;
    g_prev_rogue_blocks = 0;
    g_event_count = 0;
    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        if (g_procs[i].alive && g_procs[i].pid > 0) {
            kill(g_procs[i].pid, SIGKILL);
            waitpid(g_procs[i].pid, NULL, 0);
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

    start_qnx_proc(IDX_BRAKE, 0);
    start_qnx_proc(IDX_LIDAR, 0);
    start_qnx_proc(IDX_PLANNER, 0);
    start_qnx_proc(IDX_INFOTAINMENT, 0);
    start_mono();
    push_event("RESET COMPLETE — Monolithic and QNX Microkernel lanes armed");
}

static void handle_step(const char *line, int reply_fd) {
    aegis_scan_t scan;
    memset(&scan, 0, sizeof(scan));
    parse_uint(line, "tick", &scan.tick);
    parse_uint(line, "hazard", &scan.hazard_active);
    parse_double(line, "ego_speed", &scan.ego_speed_mps);
    parse_double(line, "obstacle_dist", &scan.obstacle_dist_m);
    parse_double(line, "obstacle_rel", &scan.obstacle_rel_mps);
    parse_double(line, "lane_offset", &scan.lane_offset_m);
    g_tick = scan.tick;

    drain_pulses_and_reap();

    /* 1. Step Monolithic baseline */
    aegis_cmd_t mono_cmd;
    memset(&mono_cmd, 0, sizeof(mono_cmd));
    if (g_mono_alive && g_mono_in_fd >= 0 && g_mono_out_fd >= 0) {
        if (write(g_mono_in_fd, &scan, sizeof(scan)) != (ssize_t)sizeof(scan)) {
            g_mono_alive = 0;
        } else {
            for (int tries = 0; tries < 8; tries++) {
                struct pollfd pfd = { .fd = g_mono_out_fd, .events = POLLIN, .revents = 0 };
                if (poll(&pfd, 1, tries == 0 ? 18 : 2) > 0 && (pfd.revents & POLLIN)) {
                    aegis_cmd_t tmp;
                    if (read(g_mono_out_fd, &tmp, sizeof(tmp)) != (ssize_t)sizeof(tmp)) {
                        g_mono_alive = 0;
                        memset(&mono_cmd, 0, sizeof(mono_cmd));
                        break;
                    }
                    if (tmp.tick == scan.tick) {
                        mono_cmd = tmp;
                        break;
                    }
                } else {
                    drain_pulses_and_reap();
                    break;
                }
            }
        }
    }

    /* 2. Step QNX Microkernel pipeline via /dev/aegis/lidar -> planner -> /dev/aegis/actuator */
    if (g_procs[IDX_LIDAR].alive) {
        if (g_lidar_fd < 0) g_lidar_fd = open(AEGIS_LIDAR_PATH, O_RDWR);
        if (g_lidar_fd >= 0) {
            if (devctl(g_lidar_fd, DCMD_AEGIS_SET_SCAN, &scan, sizeof(scan), NULL) != EOK) {
                close(g_lidar_fd);
                g_lidar_fd = -1;
            }
        }
    }

    aegis_actuator_status_t st;
    memset(&st, 0, sizeof(st));
    for (int wait_iter = 0; wait_iter < 6; wait_iter++) {
        sleep_ms(3);
        if (g_brake_fd < 0) g_brake_fd = open(AEGIS_ACTUATOR_PATH, O_RDWR);
        if (g_brake_fd >= 0) {
            st.current_tick = scan.tick;
            st.hazard_active = scan.hazard_active;
            if (devctl(g_brake_fd, DCMD_AEGIS_GET_STATUS, &st, sizeof(st), NULL) == EOK) {
                if (st.last_cmd_tick == scan.tick) break;
            } else {
                close(g_brake_fd);
                g_brake_fd = -1;
            }
        }
    }

    /* Refresh real DCMD_PROC_TIDSTATUS kernel metrics */
    if (st.rogue_blocks > g_prev_rogue_blocks) {
        push_event("EPERM BLOCKED rogue brake release from uid=%d (total_blocks=%u)",
                   AEGIS_INFOTAINMENT_UID, st.rogue_blocks);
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
    int pos = 0;
    pos += snprintf(out + pos, sizeof(out) - (size_t)pos,
        "{\"tick\":%u,"
        "\"mono\":{\"alive\":%s,\"pid\":%d,\"last_signal\":%d,\"brake_pct\":%.1f,"
        "\"steer_rad\":%.4f,\"aeb_active\":%s,\"prio\":%d,\"state\":\"%s\"},"
        "\"qnx\":{\"brake_pct\":%.1f,\"steer_rad\":%.4f,\"aeb_active\":%s,"
        "\"watchdog_tripped\":%s,\"rogue_blocks\":%u,\"respawn_count\":%u,\"last_cmd_tick\":%u,"
        "\"procs\":{",
        scan.tick,
        g_mono_alive ? "true" : "false", (int)g_mono_pid, g_mono_last_sig,
        mono_cmd.brake_pct, mono_cmd.steer_rad, mono_cmd.aeb_active ? "true" : "false",
        mono_prio, state_name(g_mono_alive, mono_state),
        st.brake_pct, st.steer_rad, st.aeb_active ? "true" : "false",
        st.watchdog_tripped ? "true" : "false", st.rogue_blocks, g_total_respawns, st.last_cmd_tick);

    for (int i = 0; i < NUM_QNX_PROCS; i++) {
        proc_entry_t *p = &g_procs[i];
        pos += snprintf(out + pos, sizeof(out) - (size_t)pos,
            "%s\"%s\":{\"alive\":%s,\"pid\":%d,\"prio\":%d,\"real_prio\":%d,"
            "\"state\":\"%s\",\"restarts\":%d,\"last_signal\":%d}",
            i > 0 ? "," : "",
            p->name, p->alive ? "true" : "false", (int)p->pid,
            p->prio, p->real_prio, state_name(p->alive, p->state),
            p->restarts, p->last_signal);
    }

    pos += snprintf(out + pos, sizeof(out) - (size_t)pos, "}},\"events\":[");
    for (int i = 0; i < g_event_count; i++) {
        pos += snprintf(out + pos, sizeof(out) - (size_t)pos,
            "%s{\"tick\":%u,\"msg\":\"%s\"}",
            i > 0 ? "," : "", g_events[i].tick, g_events[i].msg);
    }
    pos += snprintf(out + pos, sizeof(out) - (size_t)pos, "]}\n");
    g_event_count = 0;

    size_t sent = 0;
    while (sent < (size_t)pos) {
        ssize_t n = write(reply_fd, out + sent, (size_t)pos - sent);
        if (n <= 0) break;
        sent += (size_t)n;
    }
}

static void serve_stream(int fd) {
    char buf[2048];
    size_t used = 0;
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
            if (*start) {
                if (strstr(start, "\"step\"")) {
                    handle_step(start, fd);
                } else if (strstr(start, "\"chaos\"")) {
                    handle_chaos(start);
                    const char *ack = "{\"ack\":\"chaos\"}\n";
                    (void)write(fd, ack, strlen(ack));
                } else if (strstr(start, "\"reset\"")) {
                    handle_reset();
                    const char *ack = "{\"ack\":\"reset\"}\n";
                    (void)write(fd, ack, strlen(ack));
                }
            }
            start = nl + 1;
        }
        size_t rem = strlen(start);
        if (rem > 0 && start != buf) memmove(buf, start, rem);
        used = rem;
        if (used >= sizeof(buf) - 1) used = 0;
    }
}

static int open_serial_raw(const char *dev) {
    int fd = open(dev, O_RDWR | O_NOCTTY);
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
        }
    }
    if (tcp_port <= 0 && serial_dev == NULL) {
        fprintf(stderr, "Usage: %s --port PORT | --serial /dev/ser2\n", argv[0]);
        return EXIT_FAILURE;
    }

    signal(SIGPIPE, SIG_IGN);

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_GUARDIAN;
    sched_setparam(0, &sp);

    init_slog();

    g_chid = ChannelCreate(_NTO_CHF_PRIVATE);
    if (g_chid >= 0) {
        int coid = ConnectAttach(0, 0, g_chid, _NTO_SIDE_CHANNEL, 0);
        if (coid >= 0) {
            struct sigevent ev;
            SIGEV_PULSE_INIT(&ev, coid, PRIO_GUARDIAN, PULSE_PROC_DEATH, 0);
            MsgRegisterEvent(&ev, SYSMGR_COID);
            g_notify_id = procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH, &ev);
        }
    }

    handle_reset();

    if (serial_dev != NULL) {
        int sfd = open_serial_raw(serial_dev);
        if (sfd < 0) {
            perror("open serial");
            return EXIT_FAILURE;
        }
        printf("AEGIS_GUARDIAN_READY transport=serial dev=%s pid=%d\n", serial_dev, (int)getpid());
        fflush(stdout);
        serve_stream(sfd);
        close(sfd);
        return EXIT_SUCCESS;
    }

    int srv = socket(AF_INET, SOCK_STREAM, 0);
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
    printf("AEGIS_GUARDIAN_READY transport=tcp port=%d pid=%d\n", tcp_port, (int)getpid());
    fflush(stdout);
    for (;;) {
        int cli = accept(srv, NULL, NULL);
        if (cli < 0) continue;
        int nodelay = 1;
        setsockopt(cli, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
        serve_stream(cli);
        close(cli);
    }
}
