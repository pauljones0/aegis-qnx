#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <secpol/secpol.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>
#include <unistd.h>

#include "aegis_proto.h"

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static slog2_buffer_t g_slog;

static uint32_t g_last_cmd_tick = 0;
static uint32_t g_aeb_active = 0;
static uint32_t g_watchdog_tripped = 0;
static uint32_t g_rogue_blocks = 0;
static int32_t  g_last_err = EOK;
static double   g_brake_pct = 0.0;
static double   g_steer_rad = 0.0;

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

static int caller_is_privileged(resmgr_context_t *ctp, RESMGR_OCB_T *ocb, uid_t *uid_out, pid_t *pid_out) {
    const iofunc_ocb_t *io_ocb = (const iofunc_ocb_t *)ocb;
    struct _client_info cinfo;
    memset(&cinfo, 0, sizeof(cinfo));
    if (iofunc_client_info(ctp, io_ocb->ioflag, &cinfo) != EOK) {
        if (uid_out) *uid_out = (uid_t)-1;
        if (pid_out) *pid_out = -1;
        return 0;
    }
    if (uid_out) *uid_out = cinfo.cred.euid;
    if (pid_out) *pid_out = cinfo.pid;
    return cinfo.cred.euid == 0;
}

static int actuator_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }

    const int dcmd = msg->i.dcmd;
    const uint32_t in_bytes = msg->i.nbytes;
    void *data = _DEVCTL_DATA(msg->i);
    uint32_t out_bytes = 0;

    if (dcmd == DCMD_AEGIS_SET_CMD || dcmd == DCMD_AEGIS_ROGUE_RELEASE) {
        if (in_bytes < sizeof(aegis_cmd_t)) {
            return EINVAL;
        }
        aegis_cmd_t cmd;
        memcpy(&cmd, data, sizeof(cmd));

        uid_t caller_uid = (uid_t)-1;
        pid_t caller_pid = -1;
        if (!caller_is_privileged(ctp, ocb, &caller_uid, &caller_pid) ||
            dcmd == DCMD_AEGIS_ROGUE_RELEASE) {
            pthread_mutex_lock(&g_lock);
            g_rogue_blocks++;
            g_last_err = EPERM;
            pthread_mutex_unlock(&g_lock);
            if (g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_WARNING,
                       "EPERM blocked rogue actuator command from pid=%d uid=%u",
                       (int)caller_pid, (unsigned)caller_uid);
            }
            return EPERM;
        }

        pthread_mutex_lock(&g_lock);
        g_last_cmd_tick = cmd.tick;
        g_brake_pct = cmd.brake_pct;
        g_steer_rad = cmd.steer_rad;
        g_aeb_active = cmd.aeb_active;
        g_watchdog_tripped = 0;
        g_last_err = EOK;
        pthread_mutex_unlock(&g_lock);
    } else if (dcmd == DCMD_AEGIS_GET_STATUS) {
        if (in_bytes < sizeof(aegis_actuator_status_t)) {
            return EINVAL;
        }
        aegis_actuator_status_t req;
        memcpy(&req, data, sizeof(req));

        aegis_actuator_status_t resp;
        memset(&resp, 0, sizeof(resp));

        pthread_mutex_lock(&g_lock);
        /* Deterministic fail-safe watchdog: if upstream planner/lidar stops advancing
           heartbeat ticks while driving or under hazard, engage full AEB hold. */
        if (req.current_tick > 0 && req.current_tick > g_last_cmd_tick + 1 &&
            (req.hazard_active || g_aeb_active || g_watchdog_tripped || g_last_cmd_tick > 0)) {
            if (!g_watchdog_tripped && g_slog != NULL) {
                slog2f(g_slog, 0, SLOG2_WARNING,
                       "Watchdog hold tripped tick=%u last_cmd_tick=%u",
                       req.current_tick, g_last_cmd_tick);
            }
            g_watchdog_tripped = 1;
            if (req.hazard_active || g_aeb_active) {
                g_brake_pct = 100.0;
                g_aeb_active = 1;
            }
        }
        resp.current_tick = req.current_tick;
        resp.hazard_active = req.hazard_active;
        resp.last_cmd_tick = g_last_cmd_tick;
        resp.aeb_active = g_aeb_active;
        resp.watchdog_tripped = g_watchdog_tripped;
        resp.rogue_blocks = g_rogue_blocks;
        resp.last_err = g_last_err;
        resp.pid = (int32_t)getpid();
        resp.brake_pct = g_brake_pct;
        resp.steer_rad = g_steer_rad;
        pthread_mutex_unlock(&g_lock);

        memset(&msg->o, 0, sizeof(msg->o));
        memcpy(data, &resp, sizeof(resp));
        out_bytes = (uint32_t)sizeof(resp);
        msg->o.ret_val = EOK;
        msg->o.nbytes = out_bytes;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + out_bytes);
    } else {
        return ENOSYS;
    }

    memset(&msg->o, 0, sizeof(msg->o));
    msg->o.ret_val = EOK;
    msg->o.nbytes = out_bytes;
    return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + out_bytes);
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_BRAKE;
    sched_setparam(0, &sp);

    init_slog();

    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("dispatch_create");
        return EXIT_FAILURE;
    }

    resmgr_attr_t attr;
    memset(&attr, 0, sizeof(attr));
    attr.nparts_max = 1;
    attr.msg_max_size = 2048;

    resmgr_connect_funcs_t cfuncs;
    resmgr_io_funcs_t ifuncs;
    iofunc_attr_t ioattr;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &ifuncs);
    /* Mode 0666 allows untrusted processes to connect so MAC/credential rejection in devctl
       returns authentic EPERM rather than POSIX DAC EACCES. */
    iofunc_attr_init(&ioattr, S_IFCHR | 0666, NULL, NULL);
    ifuncs.devctl = actuator_devctl;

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
        slog2f(g_slog, 0, SLOG2_INFO, "aegis-brake online pid=%d prio=%d path=%s",
               (int)getpid(), PRIO_BRAKE, AEGIS_ACTUATOR_PATH);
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
