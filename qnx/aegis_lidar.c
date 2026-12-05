#include <errno.h>
#include <pthread.h>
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

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static aegis_scan_t g_scan;
static slog2_buffer_t g_slog;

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

static int lidar_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }
    const int dcmd = msg->i.dcmd;
    const uint32_t in_bytes = msg->i.nbytes;
    void *data = _DEVCTL_DATA(msg->i);
    uint32_t out_bytes = 0;

    if (dcmd == DCMD_AEGIS_SET_SCAN) {
        if (in_bytes < sizeof(aegis_scan_t)) {
            return EINVAL;
        }
        aegis_scan_t incoming;
        memcpy(&incoming, data, sizeof(incoming));
        pthread_mutex_lock(&g_lock);
        g_scan = incoming;
        pthread_mutex_unlock(&g_lock);
    } else if (dcmd == DCMD_AEGIS_GET_SCAN) {
        if (in_bytes < sizeof(aegis_scan_t)) {
            return EINVAL;
        }
        aegis_scan_t copy;
        pthread_mutex_lock(&g_lock);
        copy = g_scan;
        pthread_mutex_unlock(&g_lock);
        memset(&msg->o, 0, sizeof(msg->o));
        memcpy(data, &copy, sizeof(copy));
        out_bytes = (uint32_t)sizeof(copy);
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
        slog2f(g_slog, 0, SLOG2_INFO, "aegis-lidar online pid=%d prio=%d path=%s",
               (int)getpid(), PRIO_LIDAR, AEGIS_LIDAR_PATH);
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
