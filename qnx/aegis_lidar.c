#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <sched.h>
#include <secpol/secpol.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/dispatch.h>
#include <sys/iofunc.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/slog2.h>
#include <unistd.h>

#include "aegis_proto.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

typedef struct {
    struct _io_devctl_reply o;
    aegis_scan_t scan;
} lidar_wait_reply_t;

static aegis_scan_t g_scan;
static slog2_buffer_t g_slog = NULL;
static int g_lidar_write_ability = -1;
static int g_lidar_read_ability = -1;

static int g_shm_fd = -1;
static aegis_pointcloud_t *g_shm_pc = NULL;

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

static int init_pointcloud_shm(void) {
    int fd = shm_open(SHM_ANON, O_RDWR | O_CREAT, 0600);
    if (fd < 0) return -1;
    if (ftruncate(fd, (off_t)sizeof(aegis_pointcloud_t)) != 0) {
        close(fd);
        return -1;
    }
    void *ptr = mmap(NULL, sizeof(aegis_pointcloud_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (ptr == MAP_FAILED) {
        close(fd);
        return -1;
    }
    memset(ptr, 0, sizeof(aegis_pointcloud_t));
    g_shm_fd = fd;
    g_shm_pc = (aegis_pointcloud_t *)ptr;
    return 0;
}

static void synthesize_pointcloud_shm(const aegis_scan_t *s) {
    if (g_shm_pc == NULL) return;
    unsigned seq = atomic_load_explicit(&g_shm_pc->seq, memory_order_relaxed);
    atomic_store_explicit(&g_shm_pc->seq, seq + 1u, memory_order_release);
    atomic_thread_fence(memory_order_release);
    atomic_store_explicit(&g_shm_pc->tick, s->tick, memory_order_relaxed);
    atomic_store_explicit(&g_shm_pc->ray_count, AEGIS_LIDAR_RAYS, memory_order_relaxed);
    atomic_store_explicit(&g_shm_pc->hazard_active, s->hazard_active, memory_order_relaxed);
    atomic_store_explicit(&g_shm_pc->flags, (uint32_t)s->target_lane, memory_order_relaxed);
    atomic_store_explicit(&g_shm_pc->min_front_m, s->obstacle_dist_m, memory_order_relaxed);
    atomic_store_explicit(&g_shm_pc->left_gap_m, s->adj_left_dist_m, memory_order_relaxed);
    atomic_store_explicit(&g_shm_pc->right_gap_m, s->adj_right_dist_m, memory_order_relaxed);

    for (uint32_t i = 0; i < AEGIS_LIDAR_RAYS; i++) {
        double deg = (double)i * (360.0 / (double)AEGIS_LIDAR_RAYS);
        if (deg > 180.0) deg -= 360.0;
        double rad = deg * (M_PI / 180.0);
        float dist = 92.0f;
        float inten = 0.25f;

        if (fabs(deg) <= 14.0) {
            double cos_a = cos(rad);
            double d = s->obstacle_dist_m / (cos_a > 0.2 ? cos_a : 0.2);
            if (d < (double)dist) {
                dist = (float)d;
                inten = s->hazard_active ? 0.98f : 0.78f;
            }
        } else if (deg < -15.0 && deg > -95.0) {
            double d = s->adj_left_dist_m + fabs(deg + 40.0) * 0.18;
            if (d < (double)dist) {
                dist = (float)d;
                inten = 0.52f;
            }
        } else if (deg > 15.0 && deg < 95.0) {
            double d = s->adj_right_dist_m + fabs(deg - 40.0) * 0.18;
            if (d < (double)dist) {
                dist = (float)d;
                inten = 0.52f;
            }
        } else if (fabs(fabs(deg) - 90.0) < 28.0) {
            /* Side highway barriers at ~6.2 m */
            dist = 10.5f;
            inten = 0.35f;
        }
        atomic_store_explicit(&g_shm_pc->ranges_m[i], dist, memory_order_relaxed);
        atomic_store_explicit(&g_shm_pc->intensities[i], inten, memory_order_relaxed);
    }
    atomic_store_explicit(&g_shm_pc->seq, seq + 2u, memory_order_release);
}

static int caller_has_ability(resmgr_context_t *ctp, RESMGR_OCB_T *ocb, int ability_id, pid_t *pid_out) {
    if (ability_id < 0) return 0;
    const iofunc_ocb_t *io_ocb = (const iofunc_ocb_t *)ocb;
    struct _client_info *cinfo = NULL;
    struct _client_able ab;
    memset(&ab, 0, sizeof(ab));
    ab.ability = (uint32_t)ability_id;

    int rc = iofunc_client_info_able(ctp, io_ocb->ioflag, &cinfo, 0, &ab, 1);
    if (rc != EOK || cinfo == NULL) {
        if (pid_out) *pid_out = -1;
        if (cinfo) iofunc_client_info_ext_free(&cinfo);
        return 0;
    }
    if (pid_out) *pid_out = cinfo->pid;
    int allowed = ((cinfo->flags & _NTO_CI_UNABLE) == 0) && (ab.flags != 0);
    iofunc_client_info_ext_free(&cinfo);
    return allowed;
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
    int st = iofunc_unblock_default(ctp, msg, (iofunc_ocb_t *)ocb);
    if (st != _RESMGR_DEFAULT) {
        return st;
    }
    struct _msg_info info;
    if (MsgInfo(ctp->rcvid, &info) != -1 && (info.flags & _NTO_MI_UNBLOCK_REQ) != 0 &&
        g_wait_rcvid != 0 && ctp->rcvid == g_wait_rcvid) {
        clear_waiter_err(EINTR);
        return _RESMGR_NOREPLY;
    }
    return _RESMGR_DEFAULT;
}

static int lidar_close_ocb(resmgr_context_t *ctp, void *reserved, RESMGR_OCB_T *ocb) {
    if (g_wait_rcvid != 0 && ocb == g_wait_ocb) {
        clear_waiter_err(ECANCELED);
    }
    return iofunc_close_ocb_default(ctp, reserved, (iofunc_ocb_t *)ocb);
}

static int check_devctl_in_bytes(const resmgr_context_t *ctp, const io_devctl_t *msg, size_t need) {
    if (msg->i.nbytes < need) return 0;
    if (ctp->info.srcmsglen < 0) return 0;
    if ((uint64_t)ctp->info.srcmsglen < (uint64_t)ctp->offset + sizeof(msg->i) + need) return 0;
    return 1;
}

static int lidar_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }
    const int dcmd = msg->i.dcmd;
    void *data = _DEVCTL_DATA(msg->i);

    if (dcmd == DCMD_AEGIS_SET_SCAN) {
        if (!caller_has_ability(ctp, ocb, g_lidar_write_ability, NULL)) {
            return EPERM;
        }
        if (!check_devctl_in_bytes(ctp, msg, sizeof(aegis_scan_t))) {
            return EINVAL;
        }
        aegis_scan_t incoming;
        memcpy(&incoming, data, sizeof(incoming));
        if (incoming.tick >= (UINT32_MAX - 1024u) ||
            (incoming.tick <= g_scan.tick && g_scan.tick != 0) ||
            !aegis_isfinite(incoming.ego_speed_mps) || incoming.ego_speed_mps < 0.0 ||
            !aegis_isfinite(incoming.obstacle_dist_m) || incoming.obstacle_dist_m < 0.0 ||
            !aegis_isfinite(incoming.obstacle_rel_mps) ||
            !aegis_isfinite(incoming.lane_offset_m) ||
            !aegis_isfinite(incoming.target_speed_mps) ||
            !aegis_isfinite(incoming.adj_left_dist_m) ||
            !aegis_isfinite(incoming.adj_right_dist_m)) {
            return EINVAL;
        }
        g_scan = incoming;
        synthesize_pointcloud_shm(&g_scan);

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

    if (dcmd == DCMD_AEGIS_GET_LIDAR_SHM) {
        pid_t caller_pid = -1;
        int can_write = caller_has_ability(ctp, ocb, g_lidar_write_ability, &caller_pid);
        int can_read = caller_has_ability(ctp, ocb, g_lidar_read_ability, &caller_pid);
        if (!can_write && !can_read) {
            (void)trace_logi(AEGIS_TRACE_EV_SHM_DENY, (unsigned)caller_pid, (unsigned)EPERM);
            return EPERM;
        }
        if (g_shm_fd < 0) {
            return ENODEV;
        }
        aegis_lidar_shm_t req;
        memset(&req, 0, sizeof(req));
        if (check_devctl_in_bytes(ctp, msg, sizeof(req))) {
            memcpy(&req, data, sizeof(req));
        }
        /* Allow guardian (write holder) to specify target authorized_pid; otherwise scope strictly to caller PID */
        pid_t scope_pid = (can_write && req.authorized_pid > 0) ? (pid_t)req.authorized_pid : caller_pid;
        shm_handle_t handle = 0;
        if (shm_create_handle(g_shm_fd, scope_pid, O_RDONLY, &handle, 0) != 0) {
            return errno ? errno : EACCES;
        }
        req.shm_handle = (uint64_t)handle;
        req.tick = g_scan.tick;
        req.ray_count = AEGIS_LIDAR_RAYS;
        req.authorized_pid = (int32_t)scope_pid;
        req.byte_len = (uint32_t)sizeof(aegis_pointcloud_t);

        (void)trace_logi(AEGIS_TRACE_EV_SHM_GRANT, (unsigned)scope_pid, (unsigned)req.tick);
        if (g_slog != NULL) {
            slog2f(g_slog, 0, SLOG2_INFO,
                   "shm_create_handle scoped handle=0x%llx to pid=%d (%u rays, %uB)",
                   (unsigned long long)req.shm_handle, (int)scope_pid, req.ray_count, req.byte_len);
        }

        memset(&msg->o, 0, sizeof(msg->o));
        memcpy(data, &req, sizeof(req));
        msg->o.ret_val = EOK;
        msg->o.nbytes = (uint32_t)sizeof(req);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(req));
    }

    if (dcmd == DCMD_AEGIS_WAIT_SCAN) {
        if (!caller_has_ability(ctp, ocb, g_lidar_read_ability, NULL) &&
            !caller_has_ability(ctp, ocb, g_lidar_write_ability, NULL)) {
            return EPERM;
        }
        if (!check_devctl_in_bytes(ctp, msg, sizeof(aegis_scan_t))) {
            return EINVAL;
        }
        aegis_scan_t req;
        memcpy(&req, data, sizeof(req));

        if (g_scan.tick <= req.tick) {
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

    if (dcmd == DCMD_AEGIS_GET_SCAN) {
        if (!caller_has_ability(ctp, ocb, g_lidar_read_ability, NULL) &&
            !caller_has_ability(ctp, ocb, g_lidar_write_ability, NULL)) {
            return EPERM;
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
    if (sched_setparam(0, &sp) != 0) {
        perror("aegis-lidar sched_setparam");
        return EXIT_FAILURE;
    }

    init_slog();
    if (init_pointcloud_shm() != 0) {
        perror("init_pointcloud_shm");
        return EXIT_FAILURE;
    }
    memset(&g_scan, 0, sizeof(g_scan));
    g_lidar_write_ability = procmgr_ability_lookup(AEGIS_ABILITY_LIDAR_WRITE);
    g_lidar_read_ability = procmgr_ability_lookup(AEGIS_ABILITY_LIDAR_READ);
    if (g_lidar_write_ability < 0 || g_lidar_read_ability < 0) {
        perror("procmgr_ability_lookup lidar");
        return EXIT_FAILURE;
    }

    int chid = ChannelCreate(_NTO_CHF_UNBLOCK | _NTO_CHF_DISCONNECT | _NTO_CHF_FIXED_PRIORITY);
    if (chid == -1) {
        perror("ChannelCreate lidar");
        return EXIT_FAILURE;
    }
    dispatch_t *dpp = dispatch_create_channel(chid, 0);
    if (dpp == NULL) {
        perror("dispatch_create_channel lidar");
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

    if (secpol_resmgr_attach(NULL, dpp, &attr, AEGIS_LIDAR_PATH, _FTYPE_ANY, 0,
                             &cfuncs, &ifuncs, &ioattr, NULL) == -1) {
        perror("secpol_resmgr_attach lidar");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    if (g_slog != NULL) {
        slog2f(g_slog, 0, SLOG2_INFO,
               "aegis-lidar online pid=%d uid=%u prio=%d shm_rays=%u shm_bytes=%zu path=%s",
               (int)getpid(), (unsigned)getuid(), PRIO_LIDAR,
               AEGIS_LIDAR_RAYS, sizeof(aegis_pointcloud_t), AEGIS_LIDAR_PATH);
    }

    for (;;) {
        dispatch_context_t *next_ctp = dispatch_block(ctp);
        if (next_ctp == NULL) {
            if (errno == EINTR) continue;
            perror("dispatch_block");
            return EXIT_FAILURE;
        }
        ctp = next_ctp;
        dispatch_handler(ctp);
    }
}
