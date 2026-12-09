-- AegisQNX QNX 8.0 Microkernel IPC & Kernel Trace Dissector for Wireshark / tshark
-- Usage:
--   wireshark -X lua_script:qnx_ipc.lua capture.pcapng
--   tshark    -X lua_script:qnx_ipc.lua -r capture.pcapng -V

local proto_qnx = Proto("aegis_qnx", "QNX 8.0 Neutrino Microkernel IPC & EV Trace")

local ARCH_NAMES = { [0] = "QNX 8.0 Microkernel", [1] = "Monolithic Baseline" }
local PROTO_NAMES = {
  [0] = "RESMGR", [1] = "ABILITY", [2] = "PULSE", [3] = "SIGNAL",
  [4] = "PROCMGR", [5] = "SCHED", [6] = "MONO", [7] = "KER_CALL",
  [8] = "COMM", [9] = "SEC", [10] = "THREAD", [11] = "SYSTEM", [12] = "USER"
}
local SEV_NAMES = { [0] = "nominal", [1] = "allow", [2] = "warn", [3] = "crit" }
local STRUCT_NAMES = {
  [0] = "None / Raw Bytes", [1] = "aegis_scan_t", [2] = "aegis_cmd_t",
  [3] = "aegis_motor_cmd_t", [4] = "aegis_motor_status_t",
  [5] = "aegis_actuator_status_t", [6] = "struct _pulse",
  [7] = "QNX traceevent_t (.kev)", [8] = "aegis_lidar_shm_t"
}
local SOURCE_TAG_NAMES = { [1] = "wire", [2] = "kev", [3] = "crafted", [4] = "derived" }

local f_magic     = ProtoField.string("aegis_qnx.magic",      "Envelope Magic")
local f_version   = ProtoField.uint8 ("aegis_qnx.version",    "Version",       base.DEC)
local f_arch      = ProtoField.uint8 ("aegis_qnx.arch",       "Architecture",  base.DEC, ARCH_NAMES)
local f_proto     = ProtoField.uint8 ("aegis_qnx.proto",      "Trace Class",   base.DEC, PROTO_NAMES)
local f_severity  = ProtoField.uint8 ("aegis_qnx.severity",   "Severity",      base.DEC, SEV_NAMES)
local f_tick      = ProtoField.uint32("aegis_qnx.tick",       "Simulation Tick", base.DEC)
local f_cpu       = ProtoField.uint16("aegis_qnx.cpu",        "CPU",           base.DEC)
local f_flags     = ProtoField.uint16("aegis_qnx.flags",      "AQNX Flags",    base.HEX)
local f_src_tag   = ProtoField.uint16("aegis_qnx.source_tag", "Source Tag",    base.DEC, SOURCE_TAG_NAMES, 0x000e)
local f_corr_id   = ProtoField.uint16("aegis_qnx.corr_id",    "Correlation ID", base.DEC)
local f_src_pid   = ProtoField.int32 ("aegis_qnx.pid",        "Source PID",    base.DEC)
local f_dst_pid   = ProtoField.int32 ("aegis_qnx.dst_pid",    "Target PID",    base.DEC)
local f_src_uid   = ProtoField.uint32("aegis_qnx.uid",        "Caller UID",    base.DEC)
local f_src_prio  = ProtoField.uint16("aegis_qnx.prio",       "Real-Time Prio",base.DEC)
local f_sig       = ProtoField.uint16("aegis_qnx.sig",        "Signal",        base.DEC)
local f_errno     = ProtoField.int32 ("aegis_qnx.errno",      "Status / Errno",base.DEC)
local f_dcmd      = ProtoField.uint32("aegis_qnx.dcmd",       "devctl Opcode", base.HEX)
local f_kev_cls   = ProtoField.uint16("aegis_qnx.kev_class",  "KEV Class",     base.DEC)
local f_kev_ev    = ProtoField.uint16("aegis_qnx.kev_event",  "KEV Event",     base.DEC)
local f_struct_id = ProtoField.uint16("aegis_qnx.struct_type","Struct ABI",    base.DEC, STRUCT_NAMES)
local f_src       = ProtoField.string("aegis_qnx.src",        "Source Process")
local f_dst       = ProtoField.string("aegis_qnx.dst",        "Destination")
local f_op        = ProtoField.string("aegis_qnx.op",         "Operation")
local f_ability   = ProtoField.string("aegis_qnx.ability",    "Kernel Ability")
local f_status    = ProtoField.string("aegis_qnx.status",     "Status Name")
local f_info      = ProtoField.string("aegis_qnx.info",       "Info")

local f_c_tick       = ProtoField.uint32("aegis_qnx.c.tick",             "tick", base.DEC)
local f_c_hazard     = ProtoField.uint32("aegis_qnx.c.hazard_active",    "hazard_active", base.DEC)
local f_c_track      = ProtoField.uint32("aegis_qnx.c.track_count",      "track_count", base.DEC)
local f_c_lane       = ProtoField.uint32("aegis_qnx.c.target_lane",      "target_lane", base.DEC)
local f_c_speed      = ProtoField.double("aegis_qnx.c.ego_speed",        "ego_speed_mps")
local f_c_dist       = ProtoField.double("aegis_qnx.c.obs_dist",         "obstacle_dist_m")
local f_c_rel        = ProtoField.double("aegis_qnx.c.obs_rel",          "obstacle_rel_mps")
local f_c_lane_off   = ProtoField.double("aegis_qnx.c.lane_offset",      "lane_offset_m")
local f_c_target_spd = ProtoField.double("aegis_qnx.c.target_speed",     "target_speed_mps")
local f_c_adj_left   = ProtoField.double("aegis_qnx.c.adj_left",         "adj_left_dist_m")
local f_c_adj_right  = ProtoField.double("aegis_qnx.c.adj_right",        "adj_right_dist_m")
local f_c_aeb        = ProtoField.uint32("aegis_qnx.c.aeb_active",       "aeb_active", base.DEC)
local f_c_source_pid = ProtoField.int32 ("aegis_qnx.c.source_pid",       "source_pid", base.DEC)
local f_c_cflags     = ProtoField.uint32("aegis_qnx.c.cmd_flags",        "flags", base.HEX)
local f_c_brake      = ProtoField.double("aegis_qnx.c.brake_pct",        "brake_pct")
local f_c_motor_nm   = ProtoField.double("aegis_qnx.c.motor_torque_nm",  "motor_torque_nm")
local f_c_steer      = ProtoField.double("aegis_qnx.c.steer_rad",        "steer_rad")
local f_c_torque_cut = ProtoField.uint32("aegis_qnx.c.torque_cut",       "torque_cut", base.DEC)
local f_c_mode       = ProtoField.uint32("aegis_qnx.c.mode",             "mode", base.DEC)
local f_c_torque_nm  = ProtoField.double("aegis_qnx.c.torque_nm",        "torque_nm")
local f_c_regen      = ProtoField.double("aegis_qnx.c.regen_pct",        "regen_pct")
local f_c_current    = ProtoField.uint32("aegis_qnx.c.current_tick",     "current_tick", base.DEC)
local f_c_last_cmd   = ProtoField.uint32("aegis_qnx.c.last_cmd_tick",    "last_cmd_tick", base.DEC)
local f_c_watchdog   = ProtoField.uint32("aegis_qnx.c.watchdog_tripped", "watchdog_tripped", base.DEC)
local f_c_blocks     = ProtoField.uint32("aegis_qnx.c.rogue_blocks",     "rogue_blocks", base.DEC)
local f_c_last_err   = ProtoField.int32 ("aegis_qnx.c.last_err",         "last_err", base.DEC)
local f_c_pid        = ProtoField.int32 ("aegis_qnx.c.pid",              "pid", base.DEC)
local f_c_denied_u   = ProtoField.uint32("aegis_qnx.c.denied_uid",       "ability_denied_uid", base.DEC)
local f_c_denied_p   = ProtoField.int32 ("aegis_qnx.c.denied_pid",       "ability_denied_pid", base.DEC)
local f_c_reserved   = ProtoField.uint32("aegis_qnx.c.reserved",         "reserved", base.HEX)
local f_c_rpm        = ProtoField.double("aegis_qnx.c.motor_rpm",        "rpm")
local f_c_kw         = ProtoField.double("aegis_qnx.c.power_kw",         "power_kw")
local f_c_motor_cut  = ProtoField.uint32("aegis_qnx.c.motor_cut",        "motor_cut_requested", base.DEC)
local f_c_pulse_type = ProtoField.uint16("aegis_qnx.c.pulse_type",       "type", base.DEC)
local f_c_pulse_sub  = ProtoField.uint16("aegis_qnx.c.pulse_subtype",    "subtype", base.DEC)
local f_c_pulse_code = ProtoField.int8  ("aegis_qnx.c.pulse_code",       "code", base.DEC)
local f_c_pulse_zero = ProtoField.bytes ("aegis_qnx.c.pulse_zero",       "zero[3]")
local f_c_pulse_val  = ProtoField.int32 ("aegis_qnx.c.pulse_sival",      "value.sival_int", base.DEC)
local f_c_pulse_ptr  = ProtoField.uint64("aegis_qnx.c.pulse_sival_ptr",  "value.sival_ptr", base.HEX)
local f_c_scoid      = ProtoField.int32 ("aegis_qnx.c.scoid",            "scoid", base.DEC)
local f_c_kev_header = ProtoField.uint32("aegis_qnx.c.traceevent_header","traceevent_header", base.HEX)
local f_c_cycle_lsb  = ProtoField.uint32("aegis_qnx.c.cycle_lsb",        "cycle_lsb", base.HEX)
local f_c_kev_data1  = ProtoField.uint32("aegis_qnx.c.kev_data1",        "data[1]", base.HEX)
local f_c_kev_data2  = ProtoField.uint32("aegis_qnx.c.kev_data2",        "data[2]", base.HEX)
local f_c_shm_h      = ProtoField.uint64("aegis_qnx.c.shm_handle",       "shm_handle", base.HEX)
local f_c_shm_rays   = ProtoField.uint32("aegis_qnx.c.ray_count",        "ray_count", base.DEC)
local f_c_shm_bytes  = ProtoField.uint32("aegis_qnx.c.byte_len",         "byte_len", base.DEC)
local f_c_shm_tpid   = ProtoField.int32 ("aegis_qnx.c.authorized_pid",   "authorized_pid", base.DEC)

proto_qnx.fields = {
  f_magic, f_version, f_arch, f_proto, f_severity, f_tick, f_cpu, f_flags, f_src_tag, f_corr_id,
  f_src_pid, f_dst_pid, f_src_uid, f_src_prio, f_sig, f_errno, f_dcmd,
  f_kev_cls, f_kev_ev, f_struct_id, f_src, f_dst, f_op, f_ability, f_status, f_info,
  f_c_tick, f_c_hazard, f_c_track, f_c_lane, f_c_speed, f_c_dist, f_c_rel, f_c_lane_off,
  f_c_target_spd, f_c_adj_left, f_c_adj_right, f_c_aeb, f_c_source_pid, f_c_cflags,
  f_c_brake, f_c_motor_nm, f_c_steer, f_c_torque_cut, f_c_mode, f_c_torque_nm, f_c_regen,
  f_c_current, f_c_last_cmd, f_c_watchdog, f_c_blocks, f_c_last_err, f_c_pid,
  f_c_denied_u, f_c_denied_p, f_c_reserved, f_c_rpm, f_c_kw, f_c_motor_cut,
  f_c_pulse_type, f_c_pulse_sub, f_c_pulse_code, f_c_pulse_zero, f_c_pulse_val, f_c_pulse_ptr,
  f_c_scoid, f_c_kev_header, f_c_cycle_lsb, f_c_kev_data1, f_c_kev_data2,
  f_c_shm_h, f_c_shm_rays, f_c_shm_bytes, f_c_shm_tpid
}

local function add_pay(tree, field, pay, offset, len)
  if offset < 0 or len <= 0 then return false end
  if offset + len <= pay:len() then
    if field == f_c_pulse_zero then
      tree:add(field, pay(offset, len))
    else
      tree:add_le(field, pay(offset, len))
    end
    return true
  end
  return false
end

function proto_qnx.dissector(tvb, pinfo, tree)
  local len = tvb:len()
  if len < 60 then return 0 end
  if tvb(0, 4):string() ~= "AQNX" then return 0 end

  local version = tvb(4, 1):uint()
  pinfo.cols.protocol = "QNX8-" .. (PROTO_NAMES[tvb(6, 1):uint()] or "IPC")
  local subtree = tree:add(proto_qnx, tvb(), "QNX 8.0 Neutrino Trace Packet")
  subtree:add(f_magic, tvb(0, 4))
  subtree:add_le(f_version, tvb(4, 1))
  if version ~= 1 then
    pinfo.cols.info = "Unsupported AQNX version " .. tostring(version)
    return len
  end

  subtree:add_le(f_arch, tvb(5, 1))
  subtree:add_le(f_proto, tvb(6, 1))
  subtree:add_le(f_severity, tvb(7, 1))
  subtree:add_le(f_tick, tvb(8, 4))
  subtree:add_le(f_cpu, tvb(12, 2))
  local aq_flags = tvb(14, 2):le_uint()
  subtree:add_le(f_flags, tvb(14, 2))
  subtree:add_le(f_src_tag, tvb(14, 2))
  subtree:add_le(f_corr_id, tvb(14, 2), math.floor(aq_flags / 16))
  subtree:add_le(f_src_pid, tvb(16, 4))
  subtree:add_le(f_dst_pid, tvb(20, 4))
  subtree:add_le(f_src_uid, tvb(24, 4))
  subtree:add_le(f_src_prio, tvb(28, 2))
  subtree:add_le(f_sig, tvb(30, 2))
  subtree:add_le(f_errno, tvb(32, 4))
  subtree:add_le(f_dcmd, tvb(36, 4))
  subtree:add_le(f_kev_cls, tvb(40, 2))
  subtree:add_le(f_kev_ev, tvb(42, 2))

  local src_len = tvb(44, 2):le_uint()
  local dst_len = tvb(46, 2):le_uint()
  local op_len  = tvb(48, 2):le_uint()
  local ab_len  = tvb(50, 2):le_uint()
  local err_len = tvb(52, 2):le_uint()
  local inf_len = tvb(54, 2):le_uint()
  local struct_id = tvb(56, 2):le_uint()
  local pay_len = tvb(58, 2):le_uint()
  subtree:add_le(f_struct_id, tvb(56, 2))

  local pos = 60
  local src_str = ""
  if src_len > 0 then
    if pos + src_len > len then return len end
    src_str = tvb(pos, src_len):string(); subtree:add(f_src, tvb(pos, src_len)); pos = pos + src_len
  end
  local dst_str = ""
  if dst_len > 0 then
    if pos + dst_len > len then return len end
    dst_str = tvb(pos, dst_len):string(); subtree:add(f_dst, tvb(pos, dst_len)); pos = pos + dst_len
  end
  if op_len  > 0 then if pos + op_len  > len then return len end subtree:add(f_op,      tvb(pos, op_len));  pos = pos + op_len  end
  if ab_len  > 0 then if pos + ab_len  > len then return len end subtree:add(f_ability, tvb(pos, ab_len));  pos = pos + ab_len  end
  if err_len > 0 then if pos + err_len > len then return len end subtree:add(f_status,  tvb(pos, err_len)); pos = pos + err_len end
  local info_str = ""
  if inf_len > 0 then
    if pos + inf_len > len then return len end
    info_str = tvb(pos, inf_len):string(); subtree:add(f_info, tvb(pos, inf_len)); pos = pos + inf_len
  end

  pinfo.cols.src = src_str
  pinfo.cols.dst = dst_str
  pinfo.cols.info = info_str

  if pay_len > 0 and pos + pay_len <= len then
    local pay = tvb(pos, pay_len)
    local ptree = subtree:add(pay, string.format("Binary C11 Struct / Kernel Payload (%d bytes)", pay_len))
    if struct_id == 1 then
      add_pay(ptree, f_c_tick, pay, 0, 4)
      add_pay(ptree, f_c_hazard, pay, 4, 4)
      add_pay(ptree, f_c_track, pay, 8, 4)
      add_pay(ptree, f_c_lane, pay, 12, 4)
      add_pay(ptree, f_c_speed, pay, 16, 8)
      add_pay(ptree, f_c_dist, pay, 24, 8)
      add_pay(ptree, f_c_rel, pay, 32, 8)
      add_pay(ptree, f_c_lane_off, pay, 40, 8)
      add_pay(ptree, f_c_target_spd, pay, 48, 8)
      add_pay(ptree, f_c_adj_left, pay, 56, 8)
      add_pay(ptree, f_c_adj_right, pay, 64, 8)
    elseif struct_id == 2 then
      add_pay(ptree, f_c_tick, pay, 0, 4)
      add_pay(ptree, f_c_aeb, pay, 4, 4)
      add_pay(ptree, f_c_source_pid, pay, 8, 4)
      add_pay(ptree, f_c_cflags, pay, 12, 4)
      add_pay(ptree, f_c_brake, pay, 16, 8)
      add_pay(ptree, f_c_motor_nm, pay, 24, 8)
      add_pay(ptree, f_c_steer, pay, 32, 8)
    elseif struct_id == 3 then
      add_pay(ptree, f_c_tick, pay, 0, 4)
      add_pay(ptree, f_c_torque_cut, pay, 4, 4)
      add_pay(ptree, f_c_source_pid, pay, 8, 4)
      add_pay(ptree, f_c_mode, pay, 12, 4)
      add_pay(ptree, f_c_torque_nm, pay, 16, 8)
      add_pay(ptree, f_c_regen, pay, 24, 8)
      add_pay(ptree, f_c_target_spd, pay, 32, 8)
    elseif struct_id == 4 then
      add_pay(ptree, f_c_current, pay, 0, 4)
      add_pay(ptree, f_c_last_cmd, pay, 4, 4)
      add_pay(ptree, f_c_torque_cut, pay, 8, 4)
      add_pay(ptree, f_c_watchdog, pay, 12, 4)
      add_pay(ptree, f_c_blocks, pay, 16, 4)
      add_pay(ptree, f_c_last_err, pay, 20, 4)
      add_pay(ptree, f_c_pid, pay, 24, 4)
      add_pay(ptree, f_c_denied_u, pay, 28, 4)
      add_pay(ptree, f_c_denied_p, pay, 32, 4)
      add_pay(ptree, f_c_reserved, pay, 36, 4)
      add_pay(ptree, f_c_torque_nm, pay, 40, 8)
      add_pay(ptree, f_c_rpm, pay, 48, 8)
      add_pay(ptree, f_c_kw, pay, 56, 8)
      add_pay(ptree, f_c_regen, pay, 64, 8)
    elseif struct_id == 5 then
      add_pay(ptree, f_c_current, pay, 0, 4)
      add_pay(ptree, f_c_hazard, pay, 4, 4)
      add_pay(ptree, f_c_last_cmd, pay, 8, 4)
      add_pay(ptree, f_c_aeb, pay, 12, 4)
      add_pay(ptree, f_c_watchdog, pay, 16, 4)
      add_pay(ptree, f_c_blocks, pay, 20, 4)
      add_pay(ptree, f_c_last_err, pay, 24, 4)
      add_pay(ptree, f_c_pid, pay, 28, 4)
      add_pay(ptree, f_c_denied_u, pay, 32, 4)
      add_pay(ptree, f_c_denied_p, pay, 36, 4)
      add_pay(ptree, f_c_motor_cut, pay, 40, 4)
      add_pay(ptree, f_c_reserved, pay, 44, 4)
      add_pay(ptree, f_c_brake, pay, 48, 8)
      add_pay(ptree, f_c_steer, pay, 56, 8)
    elseif struct_id == 6 then
      add_pay(ptree, f_c_pulse_type, pay, 0, 2)
      add_pay(ptree, f_c_pulse_sub, pay, 2, 2)
      add_pay(ptree, f_c_pulse_code, pay, 4, 1)
      add_pay(ptree, f_c_pulse_zero, pay, 5, 3)
      add_pay(ptree, f_c_pulse_val, pay, 8, 4)
      add_pay(ptree, f_c_pulse_ptr, pay, 8, 8)
      add_pay(ptree, f_c_scoid, pay, 16, 4)
    elseif struct_id == 7 then
      add_pay(ptree, f_c_kev_header, pay, 0, 4)
      add_pay(ptree, f_c_cycle_lsb, pay, 4, 4)
      add_pay(ptree, f_c_kev_data1, pay, 8, 4)
      add_pay(ptree, f_c_kev_data2, pay, 12, 4)
    elseif struct_id == 8 then
      add_pay(ptree, f_c_shm_h, pay, 0, 8)
      add_pay(ptree, f_c_tick, pay, 8, 4)
      add_pay(ptree, f_c_shm_rays, pay, 12, 4)
      add_pay(ptree, f_c_shm_tpid, pay, 16, 4)
      add_pay(ptree, f_c_shm_bytes, pay, 20, 4)
    end
  end
  return len
end

local wtap_table = DissectorTable.get("wtap_encap")
wtap_table:add(wtap.USER0, proto_qnx)
