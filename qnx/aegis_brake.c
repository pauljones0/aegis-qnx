#include <errno.h>
#include <sched.h>
#include <secpol/secpol.h>
#include <signal.h>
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

typedef struct {
    struct _io_devctl_reply o;
    aegis_actuator_status_t st;
} brake_wait_reply_t;

static slog2_buffer_t g_slog = NULL;
static int g_brake_ability = -1;

static uint32_t g_last_cmd_tick = 0;
static uint32_t g_aeb_active = 0;
static uint32_t g_watchdog_tripped = 0;
static uint32_t g_rogue_blocks = 0;
static int32_t  g_last_err = EOK;
static uint32_t g_denied_uid = 0;
static int32_t  g_denied_pid = 0;
static double   g_brake_pct = 0.0;
static double   g_steer_rad = 0.0;

static rcvid_t g_wait_rcvid = 0;
static RESMGR_OCB_T *g_wait_ocb = NULL;
static aegis_actuator_status_t g_wait_req;
static timer_t g_wd_timer;
static int g_wd_timer_ready = 0;

static void init_slog(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis-brake";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "brake";
    cfg.buffer_config[0].num_pages = 1;
    if (slog2_register(&cfg, &g_slog, 0) == -1) {
        g_slog = NULL;
    }
}

static void arm_watchdog_timer_ms(int ms) {
    if (!g_wd_timer_ready) return;
    struct itimerspec its;
    memset(&its, 0, sizeof(its));
    its.it_value.tv_sec = ms / 1000;
    its.it_value.tv_nsec = (long)(ms % 1000) * 1000000L;
    timer_settime(g_wd_timer, 0, &its, NULL);
}

static void disarm_watchdog_timer(void) {
    if (!g_wd_timer_ready) return;
    struct itimerspec its;
    memset(&its, 0, sizeof(its));
    timer_settime(g_wd_timer, 0, &its, NULL);
}

static void fill_status(const aegis_actuator_status_t *req, aegis_actuator_status_t *resp) {
    memset(resp, 0, sizeof(*resp));
    resp->current_tick = req->current_tick;
    resp->hazard_active = req->hazard_active;
    resp->last_cmd_tick = g_last_cmd_tick;
    resp->aeb_active = g_aeb_active;
    resp->watchdog_tripped = g_watchdog_tripped;
    resp->rogue_blocks = g_rogue_blocks;
    resp->last_err = g_last_err;
    resp->pid = (int32_t)getpid();
    resp->ability_denied_uid = g_denied_uid;
    resp->ability_denied_pid = g_denied_pid;
    resp->brake_pct = g_brake_pct;
    resp->steer_rad = g_steer_rad;
}

static void reply_status_waiter(void) {
    if (g_wait_rcvid == 0) return;
    brake_wait_reply_t rep;
    memset(&rep, 0, sizeof(rep));
    rep.o.ret_val = EOK;
    rep.o.nbytes = (uint32_t)sizeof(aegis_actuator_status_t);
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
    if (g_wait_rcvid == 0) return 0;

    if (g_wait_req.current_tick > 0 && g_last_cmd_tick < g_wait_req.current_tick &&
        (g_wait_req.hazard_active || g_aeb_active || g_watchdog_tripped || g_last_cmd_tick > 0)) {
        if (!g_watchdog_tripped && g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "Watchdog pulse tripped tick=%u last_cmd_tick=%u",
                   g_wait_req.current_tick, g_last_cmd_tick);
        }
        g_watchdog_tripped = 1;
        if (g_wait_req.hazard_active || g_aeb_active) {
            g_brake_pct = 100.0;
            g_aeb_active = 1;
        }
    }
    reply_status_waiter();
    return 0;
}

/* Genuine QNX kernel custom-ability check via iofunc_client_info_able() */
static int caller_has_brake_ability(resmgr_context_t *ctp, RESMGR_OCB_T *ocb,
                                    uid_t *uid_out, pid_t *pid_out) {
    const iofunc_ocb_t *io_ocb = (const iofunc_ocb_t *)ocb;
    struct _client_info *cinfo = NULL;
    struct _client_able ab;
    memset(&ab, 0, sizeof(ab));
    ab.ability = (g_brake_ability >= 0) ? (uint32_t)g_brake_ability : PROCMGR_AID_EOL;

    int rc = iofunc_client_info_able(ctp, io_ocb->ioflag, &cinfo, 0, &ab, (g_brake_ability >= 0) ? 1 : 0);
    if (rc != EOK || cinfo == NULL) {
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_WARNING,
                   "iofunc_client_info_able failed rc=%d (%s) g_brake_ability=%d",
                   rc, strerror(rc > 0 ? rc : errno), g_brake_ability);
        }
        if (uid_out) *uid_out = (uid_t)-1;
        if (pid_out) *pid_out = -1;
        if (cinfo) iofunc_client_info_ext_free(&cinfo);
        return 0;
    }
    if (uid_out) *uid_out = cinfo->cred.euid;
    if (pid_out) *pid_out = cinfo->pid;
    int allowed = (g_brake_ability >= 0) && ((cinfo->flags & _NTO_CI_UNABLE) == 0) && (ab.flags != 0);
    iofunc_client_info_ext_free(&cinfo);
    return allowed;
}

static int actuator_unblock(resmgr_context_t *ctp, io_pulse_t *msg, RESMGR_OCB_T *ocb) {
    if (g_wait_rcvid != 0 && (ctp->rcvid == g_wait_rcvid || ocb == g_wait_ocb)) {
        rcvid_t r = g_wait_rcvid;
        g_wait_rcvid = 0;
        g_wait_ocb = NULL;
        disarm_watchdog_timer();
        MsgError(r, EINTR);
    }
    return iofunc_unblock_default(ctp, msg, (iofunc_ocb_t *)ocb);
}

static int actuator_close_ocb(resmgr_context_t *ctp, void *reserved, RESMGR_OCB_T *ocb) {
    if (g_wait_rcvid != 0 && ocb == g_wait_ocb) {
        rcvid_t r = g_wait_rcvid;
        g_wait_rcvid = 0;
        g_wait_ocb = NULL;
        disarm_watchdog_timer();
        MsgError(r, ECANCELED);
    }
    return iofunc_close_ocb_default(ctp, reserved, (iofunc_ocb_t *)ocb);
}

static int actuator_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    const int dcmd = msg->i.dcmd;
    const uint32_t in_bytes = msg->i.nbytes;
    void *data = _DEVCTL_DATA(msg->i);

    if (dcmd == DCMD_AEGIS_SET_CMD) {
        if (in_bytes < sizeof(aegis_cmd_t)) {
            return EINVAL;
        }
        aegis_cmd_t cmd;
        memcpy(&cmd, data, sizeof(cmd));

        uid_t caller_uid = (uid_t)-1;
        pid_t caller_pid = -1;
        if (!caller_has_brake_ability(ctp, ocb, &caller_uid, &caller_pid)) {
            g_rogue_blocks++;
            g_denied_uid = (uint32_t)caller_uid;
            g_denied_pid = (int32_t)caller_pid;
            g_last_err = EPERM;
            if (g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_WARNING,
                       "EPERM kernel ability '%s' denied for pid=%d uid=%u",
                       AEGIS_ABILITY_BRAKE_WRITE, (int)caller_pid, (unsigned)caller_uid);
            }
            return EPERM;
        }

        g_last_cmd_tick = cmd.tick;
        g_brake_pct = cmd.brake_pct;
        g_steer_rad = cmd.steer_rad;
        g_aeb_active = cmd.aeb_active;
        g_watchdog_tripped = 0;
        g_last_err = EOK;

        if (g_wait_rcvid != 0 && cmd.tick >= g_wait_req.current_tick) {
            disarm_watchdog_timer();
            reply_status_waiter();
        }

        memset(&msg->o, 0, sizeof(msg->o));
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    if (dcmd == DCMD_AEGIS_GET_STATUS || dcmd == DCMD_AEGIS_WAIT_STATUS) {
        if (in_bytes < sizeof(aegis_actuator_status_t)) {
            return EINVAL;
        }
        aegis_actuator_status_t req;
        memcpy(&req, data, sizeof(req));

        if (dcmd == DCMD_AEGIS_WAIT_STATUS && req.current_tick > 0 && g_last_cmd_tick < req.current_tick) {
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

        aegis_actuator_status_t resp;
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
    sp.sched_priority = PRIO_BRAKE;
    sched_setparam(0, &sp);

    init_slog();
    g_brake_ability = procmgr_ability_lookup(AEGIS_ABILITY_BRAKE_WRITE);

    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("dispatch_create");
        return EXIT_FAILURE;
    }

    int wd_code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, on_watchdog_pulse, NULL);
    int wd_coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);
    if (wd_code >= 0 && wd_coid >= 0) {
        struct sigevent ev;
        SIGEV_PULSE_INIT(&ev, wd_coid, PRIO_BRAKE, wd_code, 0);
        if (timer_create(CLOCK_MONOTONIC, &ev, &g_wd_timer) == 0) {
            g_wd_timer_ready = 1;
        }
    }

    resmgr_attr_t attr;
    memset(&attr, 0, sizeof(attr));
    attr.nparts_max = 1;
    attr.msg_max_size = 2048;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t ioattr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    /* Mode 0666 allows unprivileged clients to connect so kernel ability denial in devctl returns EPERM */
    iofunc_attr_init(&ioattr, S_IFCHR | 0666, NULL, NULL);
    ifuncs.devctl = actuator_devctl;
    ifuncs.unblock = actuator_unblock;
    ifuncs.close_ocb = actuator_close_ocb;

    if (secpol_resmgr_attach(NULL, dpp, &attr, AEGIS_ACTUATOR_PATH, _FTYPE_ANY, 0,
                             &cfuncs, &ifuncs, &ioattr, NULL) == -1) {
        perror("secpol_resmgr_attach actuator");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    if (g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_INFO,
               "aegis-brake online pid=%d uid=%u prio=%d ability_id=%d (%s) path=%s",
               (int)getpid(), (unsigned)getuid(), PRIO_BRAKE,
               g_brake_ability, AEGIS_ABILITY_BRAKE_WRITE, AEGIS_ACTUATOR_PATH);
    }

    for (;;) {
        ctp = dispatch_block(ctp);
        if (ctp == NULL) {
            perror("dispatch_block");
            return EXIT_FAILURE;
        }
        dispatch_handler(ctp);
    }
}
