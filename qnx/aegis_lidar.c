#include <errno.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>
#include <unistd.h>

#include "aegis_proto.h"

typedef struct {
    struct _io_devctl_reply o;
    aegis_scan_t scan;
} lidar_wait_reply_t;

static aegis_scan_t g_scan;
static slog2_buffer_t g_slog = NULL;

static rcvid_t g_wait_rcvid = 0;
static RESMGR_OCB_T *g_wait_ocb = NULL;
static uint32_t g_wait_after_tick = 0;

static void init_slog(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.num_buffers = 1;
    cfg.buffer_set_name = "aegis-lidar";
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "lidar";
    cfg.buffer_config[0].num_pages = 1;
    if (slog2_register(&cfg, &g_slog, 0) == -1) {
        g_slog = NULL;
    }
}

static void clear_waiter_err(int err) {
    if (g_wait_rcvid != 0) {
        rcvid_t r = g_wait_rcvid;
        g_wait_rcvid = 0;
        g_wait_ocb = NULL;
        MsgError(r, err);
    }
}

static int lidar_unblock(resmgr_context_t *ctp, io_pulse_t *msg, RESMGR_OCB_T *ocb) {
    if (g_wait_rcvid != 0 && (ctp->rcvid == g_wait_rcvid || ocb == g_wait_ocb)) {
        clear_waiter_err(EINTR);
    }
    return iofunc_unblock_default(ctp, msg, (iofunc_ocb_t *)ocb);
}

static int lidar_close_ocb(resmgr_context_t *ctp, void *reserved, RESMGR_OCB_T *ocb) {
    if (g_wait_rcvid != 0 && ocb == g_wait_ocb) {
        clear_waiter_err(ECANCELED);
    }
    return iofunc_close_ocb_default(ctp, reserved, (iofunc_ocb_t *)ocb);
}

static int lidar_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }
    const int dcmd = msg->i.dcmd;
    const uint32_t in_bytes = msg->i.nbytes;
    void *data = _DEVCTL_DATA(msg->i);

    if (dcmd == DCMD_AEGIS_SET_SCAN) {
        if (in_bytes < sizeof(aegis_scan_t)) {
            return EINVAL;
        }
        memcpy(&g_scan, data, sizeof(g_scan));

        /* Immediately wake planner waiting in blocking DCMD_AEGIS_WAIT_SCAN via MsgReply */
        if (g_wait_rcvid != 0 && g_scan.tick > g_wait_after_tick) {
            lidar_wait_reply_t rep;
            memset(&rep, 0, sizeof(rep));
            rep.o.ret_val = EOK;
            rep.o.nbytes = (uint32_t)sizeof(aegis_scan_t);
            rep.scan = g_scan;
            rcvid_t r = g_wait_rcvid;
            g_wait_rcvid = 0;
            g_wait_ocb = NULL;
            MsgReply(r, EOK, &rep, sizeof(rep));
        }

        memset(&msg->o, 0, sizeof(msg->o));
        msg->o.ret_val = EOK;
        msg->o.nbytes = 0;
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }

    if (dcmd == DCMD_AEGIS_GET_SCAN || dcmd == DCMD_AEGIS_WAIT_SCAN) {
        if (in_bytes < sizeof(aegis_scan_t)) {
            return EINVAL;
        }
        aegis_scan_t req;
        memcpy(&req, data, sizeof(req));

        if (dcmd == DCMD_AEGIS_WAIT_SCAN && g_scan.tick <= req.tick) {
            if (g_wait_rcvid != 0) {
                clear_waiter_err(EINTR);
            }
            g_wait_rcvid = ctp->rcvid;
            g_wait_ocb = ocb;
            g_wait_after_tick = req.tick;
            return _RESMGR_NOREPLY;
        }

        aegis_scan_t copy = g_scan;
        memset(&msg->o, 0, sizeof(msg->o));
        memcpy(data, &copy, sizeof(copy));
        msg->o.ret_val = EOK;
        msg->o.nbytes = (uint32_t)sizeof(copy);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(copy));
    }

    return ENOSYS;
}

int main(void) {
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = PRIO_LIDAR;
    sched_setparam(0, &sp);

    init_slog();
    memset(&g_scan, 0, sizeof(g_scan));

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
    iofunc_attr_init(&ioattr, S_IFCHR | 0666, NULL, NULL);
    ifuncs.devctl = lidar_devctl;
    ifuncs.unblock = lidar_unblock;
    ifuncs.close_ocb = lidar_close_ocb;

    if (resmgr_attach(dpp, &attr, AEGIS_LIDAR_PATH, _FTYPE_ANY, 0,
                      &cfuncs, &ifuncs, &ioattr) == -1) {
        perror("resmgr_attach lidar");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    if (g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_INFO, "aegis-lidar online pid=%d uid=%u prio=%d path=%s",
               (int)getpid(), (unsigned)getuid(), PRIO_LIDAR, AEGIS_LIDAR_PATH);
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
