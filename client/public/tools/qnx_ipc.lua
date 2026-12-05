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
  [0] = "None / Raw Bytes",
  [1] = "aegis_scan_t",
  [2] = "aegis_cmd_t",
  [3] = "aegis_motor_cmd_t",
  [4] = "aegis_motor_status_t",
  [5] = "aegis_actuator_status_t",
  [6] = "struct _pulse",
  [7] = "QNX traceevent_t (.kev)",
  [8] = "aegis_lidar_shm_t"
}
local SOURCE_TAG_NAMES = { [1] = "wire", [2] = "kev", [3] = "crafted", [4] = "derived" }

local f_magic     = ProtoField.string("aegis_qnx.magic",      "Envelope Magic")
local f_version   = ProtoField.uint8 ("aegis_qnx.version",    "Version",       base.DEC)
local f_arch      = ProtoField.uint8 ("aegis_qnx.arch",       "Architecture",  base.DEC, ARCH_NAMES)
local f_proto     = ProtoField.uint8 ("aegis_qnx.proto",      "Trace Class",   base.DEC, PROTO_NAMES)
local f_severity  = ProtoField.uint8 ("aegis_qnx.severity",   "Severity",      base.DEC, SEV_NAMES)
local f_tick      = ProtoField.uint32("aegis_qnx.tick",       "Simulation Tick", base.DEC)
local f_cpu       = ProtoField.uint16("aegis_qnx.cpu",        "CPU",           base.DEC)
local f_src_tag   = ProtoField.uint16("aegis_qnx.source_tag", "Source Tag",    base.DEC, SOURCE_TAG_NAMES, 0x000e)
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

-- C11 struct payload fields
local f_c_tick      = ProtoField.uint32("aegis_qnx.c.tick",        "tick",             base.DEC)
local f_c_speed     = ProtoField.double("aegis_qnx.c.ego_speed",   "ego_speed_mps")
local f_c_dist      = ProtoField.double("aegis_qnx.c.obs_dist",    "obstacle_dist_m")
local f_c_rel       = ProtoField.double("aegis_qnx.c.obs_rel",     "obstacle_rel_mps")
local f_c_brake     = ProtoField.double("aegis_qnx.c.brake_pct",   "brake_pct")
local f_c_torque    = ProtoField.double("aegis_qnx.c.torque_nm",   "motor_torque_nm")
local f_c_steer     = ProtoField.double("aegis_qnx.c.steer_rad",   "steer_rad")
local f_c_rpm       = ProtoField.double("aegis_qnx.c.motor_rpm",   "motor_rpm")
local f_c_kw        = ProtoField.double("aegis_qnx.c.power_kw",    "inverter_kw")
local f_c_blocks    = ProtoField.uint32("aegis_qnx.c.rogue_blocks","rogue_blocks",     base.DEC)
local f_c_denied_u  = ProtoField.uint32("aegis_qnx.c.denied_uid",  "ability_denied_uid",base.DEC)
local f_c_shm_h     = ProtoField.uint64("aegis_qnx.c.shm_handle",  "shm_handle",       base.HEX)
local f_c_shm_rays  = ProtoField.uint32("aegis_qnx.c.ray_count",   "ray_count",        base.DEC)
local f_c_shm_bytes = ProtoField.uint32("aegis_qnx.c.byte_len",    "byte_len",         base.DEC)
local f_c_shm_tpid  = ProtoField.int32 ("aegis_qnx.c.authorized_pid","authorized_pid",  base.DEC)
local f_c_pulse_val = ProtoField.uint32("aegis_qnx.c.pulse_sival", "value.sival_int",  base.DEC)
local f_c_cycle_lsb = ProtoField.uint32("aegis_qnx.c.cycle_lsb",   "cycle_lsb",        base.HEX)

proto_qnx.fields = {
  f_magic, f_version, f_arch, f_proto, f_severity, f_tick, f_cpu, f_src_tag,
  f_src_pid, f_dst_pid, f_src_uid, f_src_prio, f_sig, f_errno, f_dcmd,
  f_kev_cls, f_kev_ev, f_struct_id, f_src, f_dst, f_op, f_ability, f_status, f_info,
  f_c_tick, f_c_speed, f_c_dist, f_c_rel, f_c_brake, f_c_torque, f_c_steer,
  f_c_rpm, f_c_kw, f_c_blocks, f_c_denied_u,
  f_c_shm_h, f_c_shm_rays, f_c_shm_bytes, f_c_shm_tpid, f_c_pulse_val, f_c_cycle_lsb
}

function proto_qnx.dissector(tvb, pinfo, tree)
  local len = tvb:len()
  if len < 60 then return 0 end
  if tvb(0, 4):string() ~= "AQNX" then return 0 end

  pinfo.cols.protocol = "QNX8-" .. (PROTO_NAMES[tvb(6, 1):uint()] or "IPC")

  local subtree = tree:add(proto_qnx, tvb(), "QNX 8.0 Neutrino Trace Packet")
  subtree:add(f_magic, tvb(0, 4))
  subtree:add_le(f_version, tvb(4, 1))
  subtree:add_le(f_arch, tvb(5, 1))
  subtree:add_le(f_proto, tvb(6, 1))
  subtree:add_le(f_severity, tvb(7, 1))
  subtree:add_le(f_tick, tvb(8, 4))
  subtree:add_le(f_cpu, tvb(12, 2))
  subtree:add_le(f_src_tag, tvb(14, 2))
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
    if struct_id == 1 and pay_len >= 72 then -- aegis_scan_t (72B LE)
      ptree:add_le(f_c_tick,  pay(0, 4))
      ptree:add_le(f_c_speed, pay(16, 8))
      ptree:add_le(f_c_dist,  pay(24, 8))
      ptree:add_le(f_c_rel,   pay(32, 8))
    elseif struct_id == 2 and pay_len >= 40 then -- aegis_cmd_t (40B LE)
      ptree:add_le(f_c_tick,   pay(0, 4))
      ptree:add_le(f_c_brake,  pay(16, 8))
      ptree:add_le(f_c_torque, pay(24, 8))
      ptree:add_le(f_c_steer,  pay(32, 8))
    elseif struct_id == 3 and pay_len >= 40 then -- aegis_motor_cmd_t (40B LE)
      ptree:add_le(f_c_tick,   pay(0, 4))
      ptree:add_le(f_c_torque, pay(16, 8))
    elseif struct_id == 4 and pay_len >= 72 then -- aegis_motor_status_t (72B LE)
      ptree:add_le(f_c_blocks,   pay(16, 4))
      ptree:add_le(f_c_denied_u, pay(28, 4))
      ptree:add_le(f_c_torque,   pay(40, 8))
      ptree:add_le(f_c_rpm,      pay(48, 8))
      ptree:add_le(f_c_kw,       pay(56, 8))
    elseif struct_id == 5 and pay_len >= 64 then -- aegis_actuator_status_t (64B LE)
      ptree:add_le(f_c_blocks,   pay(20, 4))
      ptree:add_le(f_c_denied_u, pay(32, 4))
      ptree:add_le(f_c_brake,    pay(48, 8))
      ptree:add_le(f_c_steer,    pay(56, 8))
    elseif struct_id == 6 and pay_len >= 24 then -- QNX x86_64 struct _pulse (24B LE)
      ptree:add_le(f_c_pulse_val, pay(8, 4)):set_text(string.format("value.sival_int: %u", pay(8, 4):le_uint()))
    elseif struct_id == 7 and pay_len >= 16 then -- QNX traceevent_t (16B+ LE)
      ptree:add_le(f_c_cycle_lsb, pay(4, 4)):set_text(string.format("cycle_lsb: 0x%08x", pay(4, 4):le_uint()))
    elseif struct_id == 8 and pay_len >= 24 then -- aegis_lidar_shm_t (24B LE matching qnx/aegis_proto.h)
      ptree:add_le(f_c_shm_h,     pay(0, 8))
      ptree:add_le(f_c_tick,      pay(8, 4))
      ptree:add_le(f_c_shm_rays,  pay(12, 4))
      ptree:add_le(f_c_shm_tpid,  pay(16, 4))
      ptree:add_le(f_c_shm_bytes, pay(20, 4))
    end
  end
  return len
end

local wtap_table = DissectorTable.get("wtap_encap")
wtap_table:add(wtap.USER0, proto_qnx)
