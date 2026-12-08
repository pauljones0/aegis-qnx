#include <errno.h>
#include <math.h>
#include <sched.h>
#include <secpol/secpol.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/slog2.h>
#include <time.h>
#include <unistd.h>

#include "aegis_proto.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

typedef struct {
    struct _io_devctl_reply o;
    aegis_motor_status_t st;
} motor_wait_reply_t;

static slog2_buffer_t g_slog = NULL;
static int g_motor_write_ability = -1;
static int g_motor_status_ability = -1;

static uint32_t g_last_cmd_tick = 0;
static uint32_t g_torque_cut = 0;
static uint32_t g_watchdog_tripped = 0;
static uint32_t g_rogue_blocks = 0;
static int32_t  g_last_err = EOK;
static uint32_t g_denied_uid = 0;
static int32_t  g_denied_pid = 0;
static double   g_torque_nm = 17.5;
static double   g_regen_pct = 0.0;
static double   g_speed_mps = 25.5;

static rcvid_t g_wait_rcvid = 0;
static RESMGR_OCB_T *g_wait_ocb = NULL;
static aegis_motor_status_t g_wait_req;
static timer_t g_wd_timer;
static int g_wd_timer_ready = 0;
static uint64_t g_wd_deadline_ns = 0;

static uint64_t monotonic_ns(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
    return (uint64_t)now.tv_sec * 1000000000ULL + (uint64_t)now.tv_nsec;
}

static void init_slog(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis-motor";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "motor";
    cfg.buffer_config[0].num_pages = 1;
    if (slog2_register(&cfg, &g_slog, 0) == -1) {
        g_slog = NULL;
    }
}

static void arm_watchdog_timer_ns(uint64_t deadline_ns) {
    if (!g_wd_timer_ready) return;
    g_wd_deadline_ns = deadline_ns;
    struct itimerspec its;
    memset(&its, 0, sizeof(its));
    its.it_value.tv_sec = (time_t)(deadline_ns / 1000000000ULL);
    its.it_value.tv_nsec = (long)(deadline_ns % 1000000000ULL);
    timer_settime(g_wd_timer, TIMER_ABSTIME, &its, NULL);
}

static void arm_watchdog_timer_ms(int ms) {
    uint64_t now_ns = monotonic_ns();
    if (now_ns == 0) return;
    arm_watchdog_timer_ns(now_ns + (uint64_t)ms * 1000000ULL);
}

static void disarm_watchdog_timer(void) {
    if (!g_wd_timer_ready) return;
    g_wd_deadline_ns = 0;
    struct itimerspec its;
    memset(&its, 0, sizeof(its));
    timer_settime(g_wd_timer, 0, &its, NULL);
}

static void compute_drive_telemetry(double *rpm_out, double *kw_out) {
    double v = g_speed_mps < 0.0 ? 0.0 : g_speed_mps;
    double motor_omega = (v / 0.34) * 9.0;
    double rpm = (motor_omega * 60.0) / (2.0 * M_PI);
    double kw = (g_torque_nm * motor_omega) / 1000.0;
    *rpm_out = rpm;
    *kw_out = kw;
}

static void fill_status(const aegis_motor_status_t *req, aegis_motor_status_t *resp) {
    memset(resp, 0, sizeof(*resp));
    resp->current_tick = req->current_tick;
    resp->last_cmd_tick = g_last_cmd_tick;
    resp->torque_cut = g_torque_cut;
    resp->watchdog_tripped = g_watchdog_tripped;
    resp->rogue_blocks = g_rogue_blocks;
    resp->last_err = g_last_err;
    resp->pid = (int32_t)getpid();
    resp->ability_denied_uid = g_denied_uid;
    resp->ability_denied_pid = g_denied_pid;
    resp->torque_nm = g_torque_nm;
    resp->regen_pct = g_regen_pct;
    compute_drive_telemetry(&resp->rpm, &resp->power_kw);
}

static void reply_status_waiter(void) {
    if (g_wait_rcvid == 0) return;
    motor_wait_reply_t rep;
    memset(&rep, 0, sizeof(rep));
    rep.o.ret_val = EOK;
    rep.o.nbytes = (uint32_t)sizeof(aegis_motor_status_t);
    fill_status(&g_wait_req, &rep.st);
    rcvid_t r = g_wait_rcvid;
    g_wait_rcvid = 0;
    g_wait_ocb = NULL;
    MsgReply(r, EOK, &rep, sizeof(rep));
}

static int on_watchdog_pulse(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)ctp;
    (void)code;
    (void)flags;
    (void)handle;
    if (g_wait_rcvid == 0 || g_wd_deadline_ns == 0) return 0;

    uint64_t now_ns = monotonic_ns();
    if (now_ns > 0 && now_ns < g_wd_deadline_ns) {
        arm_watchdog_timer_ns(g_wd_deadline_ns);
        return 0;
    }

    if (g_wait_req.current_tick > 0 && g_last_cmd_tick < g_wait_req.current_tick && g_last_cmd_tick > 0) {
        if (!g_watchdog_tripped && g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "Motor watchdog torque-cut tick=%u last_cmd_tick=%u",
                   g_wait_req.current_tick, g_last_cmd_tick);
        }
        (void)trace_logi(AEGIS_TRACE_EV_WATCHDOG, g_wait_req.current_tick, g_last_cmd_tick);
        g_watchdog_tripped = 1;
        g_torque_cut = 1;
        g_torque_nm = 0.0;
        g_regen_pct = 35.0;
    }
    g_wd_deadline_ns = 0;
    reply_status_waiter();
    return 0;
}

static int caller_has_ability(resmgr_context_t *ctp, RESMGR_OCB_T *ocb, int ability_id,
                              uid_t *uid_out, pid_t *pid_out) {
    const iofunc_ocb_t *io_ocb = (const iofunc_ocb_t *)ocb;
    struct _client_info *cinfo = NULL;
    struct _client_able ab;
    memset(&ab, 0, sizeof(ab));
    ab.ability = (ability_id >= 0) ? (uint32_t)ability_id : PROCMGR_AID_EOL;

    int rc = iofunc_client_info_able(ctp, io_ocb->ioflag, &cinfo, 0, &ab, (ability_id >= 0) ? 1 : 0);
    if (rc != EOK || cinfo == NULL) {
        if (uid_out) *uid_out = (uid_t)-1;
        if (pid_out) *pid_out = -1;
        if (cinfo) iofunc_client_info_ext_free(&cinfo);
        return 0;
    }
    if (uid_out) *uid_out = cinfo->cred.euid;
    if (pid_out) *pid_out = cinfo->pid;
    int allowed = (ability_id >= 0) && ((cinfo->flags & _NTO_CI_UNABLE) == 0) && (ab.flags != 0);
    iofunc_client_info_ext_free(&cinfo);
    return allowed;
}

static int motor_unblock(resmgr_context_t *ctp, io_pulse_t *msg, RESMGR_OCB_T *ocb) {
    int st = iofunc_unblock_default(ctp, msg, (iofunc_ocb_t *)ocb);
    if (st != _RESMGR_DEFAULT) return st;
    struct _msg_info info;
    if (MsgInfo(ctp->rcvid, &info) != -1 && (info.flags & _NTO_MI_UNBLOCK_REQ) != 0 &&
        g_wait_rcvid != 0 && ctp->rcvid == g_wait_rcvid) {
        rcvid_t r = g_wait_rcvid;
        g_wait_rcvid = 0;
        g_wait_ocb = NULL;
        disarm_watchdog_timer();
        MsgError(r, EINTR);
        return _RESMGR_NOREPLY;
    }
    return _RESMGR_DEFAULT;
}

static int motor_close_ocb(resmgr_context_t *ctp, void *reserved, RESMGR_OCB_T *ocb) {
    if (g_wait_rcvid != 0 && ocb == g_wait_ocb) {
        rcvid_t r = g_wait_rcvid;
        g_wait_rcvid = 0;
        g_wait_ocb = NULL;
        disarm_watchdog_timer();
        MsgError(r, ECANCELED);
    }
    return iofunc_close_ocb_default(ctp, reserved, (iofunc_ocb_t *)ocb);
}

static int check_devctl_in_bytes(const resmgr_context_t *ctp, const io_devctl_t *msg, size_t need) {
    if (msg->i.nbytes < need) return 0;
    if (ctp->info.srcmsglen < 0) return 0;
    if ((uint64_t)ctp->info.srcmsglen < (uint64_t)ctp->offset + sizeof(msg->i) + need) return 0;
    return 1;
}

static int motor_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) return status;

    const int dcmd = msg->i.dcmd;
    void *data = _DEVCTL_DATA(msg->i);

    if (dcmd == DCMD_AEGIS_SET_TORQUE || dcmd == DCMD_AEGIS_TORQUE_CUT) {
        uid_t caller_uid = (uid_t)-1;
        pid_t caller_pid = -1;
        if (!caller_has_ability(ctp, ocb, g_motor_write_ability, &caller_uid, &caller_pid)) {
            g_rogue_blocks++;
            g_denied_uid = (uint32_t)caller_uid;
            g_denied_pid = (int32_t)caller_pid;
            g_last_err = EPERM;
            if (g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_WARNING,
                       "EPERM kernel ability '%s' denied for pid=%d uid=%u",
                       AEGIS_ABILITY_MOTOR_WRITE, (int)caller_pid, (unsigned)caller_uid);
            }
            (void)trace_logi(AEGIS_TRACE_EV_EPERM, (unsigned)caller_uid, (unsigned)caller_pid);
            return EPERM;
        }
        if (!check_devctl_in_bytes(ctp, msg, sizeof(aegis_motor_cmd_t))) {
            return EINVAL;
        }
        aegis_motor_cmd_t cmd;
        memcpy(&cmd, data, sizeof(cmd));

        if (!aegis_isfinite(cmd.torque_nm) || cmd.torque_nm < -250.0 || cmd.torque_nm > 400.0 ||
            !aegis_isfinite(cmd.regen_pct) || cmd.regen_pct < 0.0 || cmd.regen_pct > 100.0 ||
            cmd.tick >= (UINT32_MAX - 1024u)) {
            return EINVAL;
        }

        if (dcmd == DCMD_AEGIS_TORQUE_CUT || cmd.torque_cut) {
            if (cmd.tick > g_last_cmd_tick) {
                g_last_cmd_tick = cmd.tick;
            }
            g_torque_cut = 1;
            g_torque_nm = 0.0;
            g_regen_pct = cmd.regen_pct > 0.0 ? cmd.regen_pct : 35.0;
            g_watchdog_tripped = 0;
            (void)trace_logi(AEGIS_TRACE_EV_TORQUE_CUT, cmd.tick, (unsigned)caller_pid);
        } else {
            if (cmd.tick < g_last_cmd_tick && g_last_cmd_tick != 0) {
                return EINVAL;
            }
            g_last_cmd_tick = cmd.tick;
            g_torque_cut = 0;
            g_torque_nm = cmd.torque_nm;
            g_regen_pct = cmd.regen_pct;
            g_watchdog_tripped = 0;
            if (aegis_isfinite(cmd.target_speed_mps) && cmd.target_speed_mps >= 0.0) {
                g_speed_mps = cmd.target_speed_mps;
            }
        }
        g_last_err = EOK;

        if (g_wait_rcvid != 0 && g_last_cmd_tick >= g_wait_req.current_tick) {
            disarm_watchdog_timer();
            reply_status_waiter();
        }

        memset(&msg->o, 0, sizeof(msg->o));
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    if (dcmd == DCMD_AEGIS_GET_MOTOR_STATUS || dcmd == DCMD_AEGIS_WAIT_MOTOR_STATUS) {
        uid_t caller_uid = (uid_t)-1;
        pid_t caller_pid = -1;
        if (!caller_has_ability(ctp, ocb, g_motor_status_ability, &caller_uid, &caller_pid)) {
            return EPERM;
        }
        if (!check_devctl_in_bytes(ctp, msg, sizeof(aegis_motor_status_t))) {
            return EINVAL;
        }
        aegis_motor_status_t req;
        memcpy(&req, data, sizeof(req));
        if (aegis_isfinite(req.rpm) && req.rpm >= 0.0 && req.rpm <= 60.0) {
            /* Guardian passes current world velocity via req.rpm slot on WAIT_MOTOR_STATUS */
            g_speed_mps = req.rpm;
        }

        if (dcmd == DCMD_AEGIS_WAIT_MOTOR_STATUS && req.current_tick > 0 && g_last_cmd_tick < req.current_tick) {
            if (g_wait_rcvid != 0) {
                rcvid_t old = g_wait_rcvid;
                g_wait_rcvid = 0;
                g_wait_ocb = NULL;
                MsgError(old, EINTR);
            }
            g_wait_rcvid = ctp->rcvid;
            g_wait_ocb = ocb;
            g_wait_req = req;
            arm_watchdog_timer_ms(35);
            return _RESMGR_NOREPLY;
        }

        aegis_motor_status_t resp;
        fill_status(&req, &resp);
        memset(&msg->o, 0, sizeof(msg->o));
        memcpy(data, &resp, sizeof(resp));
        msg->o.ret_val = EOK;
        msg->o.nbytes = (uint32_t)sizeof(resp);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(resp));
    }

    return ENOSYS;
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_MOTOR;
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-motor sched_setparam");
        return EXIT_FAILURE;
    }

    init_slog();
    g_motor_write_ability = procmgr_ability_lookup(AEGIS_ABILITY_MOTOR_WRITE);
    g_motor_status_ability = procmgr_ability_lookup(AEGIS_ABILITY_MOTOR_STATUS);
    if (g_motor_write_ability < 0 || g_motor_status_ability < 0) {
        perror("procmgr_ability_lookup motor");
        return EXIT_FAILURE;
    }

    int chid = ChannelCreate(_NTO_CHF_UNBLOCK | _NTO_CHF_DISCONNECT | _NTO_CHF_FIXED_PRIORITY);
    if (chid == -1) {
        perror("ChannelCreate motor");
        return EXIT_FAILURE;
    }
    dispatch_t *dpp = dispatch_create_channel(chid, 0);
    if (dpp == NULL) {
        perror("dispatch_create_channel motor");
        return EXIT_FAILURE;
    }

    int wd_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_watchdog_pulse, NULL);
    int wd_coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);
    if (wd_code < 0 || wd_coid < 0) {
        perror("motor watchdog pulse/connect");
        return EXIT_FAILURE;
    }
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, wd_coid, PRIO_MOTOR, wd_code, 0);
    if (timer_create(CLOCK_MONOTONIC, &ev, &g_wd_timer) != 0) {
        perror("timer_create motor watchdog");
        return EXIT_FAILURE;
    }
    g_wd_timer_ready = 1;

    resmgr_attr_t attr;
    memset(&attr, 0, sizeof(attr));
    attr.nparts_max = 1;
    attr.msg_max_size = 2048;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t ioattr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    iofunc_attr_init(&ioattr, S_IFCHR | 0666, NULL, NULL);
    ifuncs.devctl = motor_devctl;
    ifuncs.unblock = motor_unblock;
    ifuncs.close_ocb = motor_close_ocb;

    if (secpol_resmgr_attach(NULL, dpp, &attr, AEGIS_MOTOR_PATH, _FTYPE_ANY, 0,
                             &cfuncs, &ifuncs, &ioattr, NULL) == -1) {
        perror("secpol_resmgr_attach motor");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    if (g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_INFO,
               "aegis-motor online pid=%d uid=%u prio=%d write_able=%d status_able=%d path=%s",
               (int)getpid(), (unsigned)getuid(), PRIO_MOTOR,
               g_motor_write_ability, g_motor_status_ability, AEGIS_MOTOR_PATH);
    }

    for (;;) {
        dispatch_context_t *next_ctp = dispatch_block(ctp);
        if (next_ctp == NULL) {
            if (errno == EINTR) continue;
            perror("dispatch_block motor");
            return EXIT_FAILURE;
        }
        ctp = next_ctp;
        dispatch_handler(ctp);
    }
}
