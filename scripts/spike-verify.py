#!/usr/bin/env python3
"""Real QNX 8.0 QEMU Verification & Capture Generator (JSONL + .kev + SHA256SUMS + SPIKE_LOG.md)."""

from __future__ import annotations

import base64
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import pty
import re
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import tty

ROOT = Path(__file__).resolve().parent.parent
IMG_OUT = ROOT / ".run" / "image" / "output"
CAPTURES_DIR = ROOT / "captures"
PROMPT_RE = re.compile(rb"(?m)^# [ \t]*$")

MASS_KG = 1950.0
WHEEL_RADIUS_M = 0.34
GEAR_RATIO = 9.0
CDA = 0.62
CRR = 0.011
AIR_DENSITY = 1.225
MAX_BRAKE_DECEL = 9.2
GRAVITY = 9.81


def fmt2(val: float) -> str:
    return f"{math.floor(val * 100.0 + 0.5000001) / 100.0:.2f}"


def compute_motor_metrics(speed_mps: float, torque_nm: float) -> tuple[float, float]:
    v = max(0.0, speed_mps)
    motor_omega = (v / WHEEL_RADIUS_M) * GEAR_RATIO
    rpm = (motor_omega * 60.0) / (2.0 * math.pi)
    power_kw = (torque_nm * motor_omega) / 1000.0
    return round(rpm, 2), round(power_kw, 2)


def step_ev_lane(
    speed_mps: float,
    pos_m: float,
    dist_m: float,
    collided: bool,
    torque_nm: float,
    brake_pct: float,
    alive: bool,
    hazard: bool,
    lead_speed_mps: float,
    dt: float = 0.05,
) -> tuple[float, float, float, bool, float, float]:
    if collided:
        return 0.0, pos_m, 0.0, True, 0.0, 0.0

    v = max(0.0, speed_mps)
    tq = torque_nm if alive else 0.0
    bp = max(0.0, min(100.0, brake_pct)) if alive else 0.0

    f_drive = (tq * GEAR_RATIO) / WHEEL_RADIUS_M
    f_resist = 0.5 * AIR_DENSITY * CDA * v * v + CRR * MASS_KG * GRAVITY if v > 0.01 else 0.0
    f_brake = (bp / 100.0) * MASS_KG * MAX_BRAKE_DECEL

    if v <= 0.05 and f_drive <= f_resist + f_brake and tq <= 15.0:
        v = 0.0
    else:
        accel = (f_drive - f_resist - f_brake) / MASS_KG
        v = max(0.0, min(46.0, v + accel * dt))

    new_pos = pos_m + v * dt
    new_dist = dist_m - (v - lead_speed_mps) * dt
    new_col = False
    if hazard:
        if new_dist <= 0.0:
            new_dist = 0.0
            new_col = True
            v = 0.0
    else:
        new_dist = max(24.0, min(110.0, new_dist))

    rpm, kw = compute_motor_metrics(v, tq)
    return round(v, 3), round(new_pos, 3), round(new_dist, 3), new_col, rpm, kw


def qemu_command() -> list[str]:
    env_bin = os.environ.get("AEGIS_QEMU_BIN", "").strip()
    if env_bin:
        cmd = [env_bin]
    elif shutil.which("qemu-system-x86_64"):
        cmd = ["qemu-system-x86_64"]
    else:
        rt_dir = os.environ.get("AEGIS_QEMU_RUNTIME_DIR", "").strip()
        if not rt_dir:
            env_file = ROOT / ".run" / "qemu.env"
            if env_file.exists():
                for line in env_file.read_text(encoding="utf-8").splitlines():
                    if line.startswith("AEGIS_QEMU_RUNTIME_DIR="):
                        rt_dir = line.split("=", 1)[1].strip()
                        break
        if not rt_dir:
            raise RuntimeError(
                "qemu-system-x86_64 not found in PATH; install QEMU x86-64, set AEGIS_QEMU_BIN, "
                "or use Option A Verified Replay (npm start)"
            )
        rt = Path(rt_dir)
        loader = (rt / "loader.path").read_text(encoding="utf-8").strip()
        cmd = [
            loader,
            "--library-path",
            f"{rt}/toolchain/usr/lib:{rt}/toolchain/lib64",
            str(rt / "toolchain/usr/bin/qemu-system-x86_64"),
            "-L",
            str(rt / "toolchain/usr/share/qemu"),
        ]
    if os.access("/dev/kvm", os.R_OK | os.W_OK):
        cmd += ["-enable-kvm", "-cpu", "host"]
    else:
        cmd += ["-accel", "tcg,thread=single", "-cpu", "max"]
    return cmd + [
        "-smp", "1", "-m", "512",
        "-drive", "file=disk-qemu.vmdk,format=vmdk,if=ide", "-snapshot",
        "-kernel", "ifs.bin", "-display", "none", "-monitor", "none",
        "-serial", "stdio",
        "-chardev", "socket,id=tele,host=127.0.0.1,port=9101,server=on,wait=off",
        "-device", "isa-serial,chardev=tele",
        "-netdev", "user,id=n0,hostfwd=tcp:127.0.0.1:9100-:9100,hostfwd=tcp:127.0.0.1:8000-:8000",
        "-device", "virtio-net-pci,netdev=n0",
        "-object", "rng-random,filename=/dev/urandom,id=rng0",
        "-device", "virtio-rng-pci,rng=rng0",
    ]


class QemuSession:
    def __init__(self, boot_dir: Path, console_log: Path):
        self.boot_dir = boot_dir
        self.console_log = console_log
        self.proc = None
        self.master = -1
        self.transcript = bytearray()

    def __enter__(self) -> "QemuSession":
        master, slave = pty.openpty()
        tty.setraw(slave)
        self.master = master
        self.logf = self.console_log.open("wb")
        self.proc = subprocess.Popen(
            qemu_command(), cwd=self.boot_dir, stdin=slave, stdout=slave, stderr=slave
        )
        os.close(slave)
        return self

    def __exit__(self, *args) -> None:
        if self.proc is not None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        if self.master >= 0:
            os.close(self.master)
        self.logf.close()

    def wait_for(self, pattern: bytes, timeout: float = 150.0, start: int = 0) -> bytes:
        deadline = time.monotonic() + timeout
        rx = re.compile(pattern)
        while True:
            chunk = self.transcript[start:].replace(b"\r", b"")
            if rx.search(chunk):
                return bytes(chunk)
            rem = deadline - time.monotonic()
            if rem <= 0:
                tail = chunk[-1200:].decode("utf-8", errors="replace")
                raise TimeoutError(f"Timed out waiting for {pattern!r}. Tail:\n{tail}")
            ready, _, _ = select.select([self.master], [], [], rem)
            if ready:
                data = os.read(self.master, 8192)
                if not data:
                    raise RuntimeError("QEMU exited unexpectedly")
                self.transcript.extend(data)
                self.logf.write(data)
                self.logf.flush()

    def drain(self, wait_s: float = 0.08) -> None:
        deadline = time.monotonic() + wait_s
        while True:
            rem = max(0.0, deadline - time.monotonic())
            ready, _, _ = select.select([self.master], [], [], rem)
            if not ready:
                break
            data = os.read(self.master, 8192)
            if not data:
                break
            self.transcript.extend(data)
            self.logf.write(data)
            self.logf.flush()
            deadline = time.monotonic() + 0.03

    def cmd(self, line: str, expect: bytes, timeout: float = 30.0) -> bytes:
        self.drain(0.05)
        start = len(self.transcript)
        os.write(self.master, line.encode("ascii") + b"\r")
        out = self.wait_for(expect, timeout=timeout, start=start)
        self.drain(0.05)
        return out


class JsonChannel:
    def __init__(self, host: str, port: int):
        self.sock = socket.create_connection((host, port), timeout=12.0)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.buf = b""

    def close(self) -> None:
        self.sock.close()

    def request(self, payload: dict) -> dict:
        raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("ascii")
        self.sock.sendall(raw)
        while b"\n" not in self.buf:
            chunk = self.sock.recv(16384)
            if not chunk:
                raise EOFError("QNX guardian stream closed")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line.decode("utf-8"))


def pull_kev_via_channel(chan: JsonChannel, out_path: Path) -> bytes:
    chunks: list[str] = []
    offset = 0
    for _ in range(4000):
        res = chan.request({"type": "fetch_kev", "offset": offset, "len": 3072})
        assert res.get("ack") == "fetch_kev", res
        if res.get("data"):
            chunks.append(res["data"])
        offset = int(res.get("next_offset", offset))
        if res.get("eof") or not res.get("data"):
            break
    else:
        raise RuntimeError(f"pull_kev_via_channel exceeded max chunks without eof at offset={offset}")
    raw = base64.b64decode("".join(chunks))
    out_path.write_bytes(raw)
    return raw


def run_scenario(chan: JsonChannel, scenario: str, capture_kev: bool = True) -> dict:
    ack = chan.request({"type": "reset"})
    assert ack.get("ack") == "reset", ack

    kev_path = CAPTURES_DIR / f"{scenario}.kev"
    is_baseline = scenario == "baseline_cruise"
    kev_started = False
    kev_stopped = False
    if capture_kev and is_baseline:
        t_ack = chan.request({"type": "trace_start", "path": f"/dev/shmem/{scenario}.kev"})
        assert t_ack.get("ack") == "trace_start", t_ack
        kev_started = True
        time.sleep(0.08)

    dt = 0.05
    mono_speed = 25.5
    mono_dist = 68.0
    mono_x = 0.0
    mono_rpm, mono_kw = compute_motor_metrics(mono_speed, 17.5)

    qnx_speed = 25.5
    qnx_dist = 68.0
    qnx_x = 0.0
    qnx_rpm, qnx_kw = compute_motor_metrics(qnx_speed, 17.5)

    mono_collided = False
    qnx_collided = False

    trace_path = CAPTURES_DIR / f"{scenario}.jsonl"
    is_baseline = scenario == "baseline_cruise"
    fault_injected = False
    fault_tick = 9999 if is_baseline else 18
    chaos_tick = 9999 if is_baseline else 22
    max_ticks = 70 if is_baseline else 135

    records: list[dict] = []
    all_events: list[dict] = []
    initial_pids: dict[str, int] = {}
    final_pids: dict[str, int] = {}
    flood_sample_procs: dict[str, dict] | None = None
    saw_watchdog = False
    max_rogue_blocks = 0
    max_motor_blocks = 0
    max_shm_blocks = 0
    max_respawns = 0
    mono_crashed = False
    mono_crash_sig = 0
    mono_stalled_ticks = 0
    mono_max_speed = mono_speed

    for tick in range(1, max_ticks + 1):
        if capture_kev and (not is_baseline) and tick == 16 and not kev_started:
            t_ack = chan.request({"type": "trace_start", "path": f"/dev/shmem/{scenario}.kev"})
            assert t_ack.get("ack") == "trace_start", t_ack
            kev_started = True
            time.sleep(0.06)

        hazard = (not is_baseline) and (tick >= fault_tick)
        if tick == fault_tick and not is_baseline:
            mono_dist = 38.0
            qnx_dist = 38.0
        obs_rel = 4.0 if hazard else round(25.6 + math.sin(tick * 0.08) * 1.2, 2)

        if (not is_baseline) and tick == chaos_tick and not fault_injected:
            c_ack = chan.request({"type": "chaos", "fault": scenario})
            assert c_ack.get("ack") == "chaos", c_ack
            fault_injected = True
        elif scenario == "chaos_storm" and tick == 26:
            c_ack = chan.request({"type": "chaos", "fault": "segv_planner"})
            assert c_ack.get("ack") == "chaos", c_ack

        resp = chan.request({
            "type": "step",
            "tick": tick,
            "ego_speed": round(qnx_speed, 3),
            "obstacle_dist": round(max(0.0, qnx_dist), 3),
            "mono_speed": round(mono_speed, 3),
            "mono_dist": round(max(0.0, mono_dist), 3),
            "obstacle_rel": round(obs_rel, 3),
            "lane_offset": round(math.sin(tick * 0.14) * 0.06, 4),
            "target_speed": 25.8,
            "hazard": hazard,
        })

        qnx_state = resp["qnx"]
        mono_state = resp["mono"]
        if tick == 1:
            initial_pids = {k: v["pid"] for k, v in qnx_state["procs"].items()}
            initial_pids["mono"] = mono_state["pid"]
        final_pids = {k: v["pid"] for k, v in qnx_state["procs"].items()}
        final_pids["mono"] = mono_state["pid"]
        if tick == 32:
            flood_sample_procs = qnx_state["procs"]

        if not mono_state["alive"]:
            mono_crashed = True
            mono_crash_sig = mono_state["last_signal"]
        elif hazard and mono_state["brake_pct"] == 0.0 and tick >= chaos_tick:
            mono_stalled_ticks += 1

        if qnx_state["watchdog_tripped"] or qnx_state["motor"]["watchdog_tripped"]:
            saw_watchdog = True
        max_rogue_blocks = max(max_rogue_blocks, qnx_state["rogue_blocks"])
        max_motor_blocks = max(max_motor_blocks, qnx_state["motor"]["rogue_blocks"])
        max_shm_blocks = max(max_shm_blocks, int(qnx_state.get("shm_hijack_blocks", 0)))
        max_respawns = max(max_respawns, qnx_state["respawn_count"])
        all_events.extend(resp.get("events", []))

        mono_tq = float(mono_state.get("motor_torque_nm", 0.0))
        qnx_tq = float(qnx_state.get("motor", {}).get("torque_nm", 0.0))

        mono_speed, mono_x, mono_dist, mono_collided, mono_rpm, mono_kw = step_ev_lane(
            mono_speed, mono_x, mono_dist, mono_collided,
            mono_tq, float(mono_state["brake_pct"]), bool(mono_state["alive"]),
            hazard, obs_rel, dt,
        )
        mono_max_speed = max(mono_max_speed, mono_speed)

        qnx_speed, qnx_x, qnx_dist, qnx_collided, qnx_rpm, qnx_kw = step_ev_lane(
            qnx_speed, qnx_x, qnx_dist, qnx_collided,
            qnx_tq, float(qnx_state["brake_pct"]), True,
            hazard, obs_rel, dt,
        )

        record = {
            "scenario": scenario,
            "tick": tick,
            "t_sec": round(tick * dt, 2),
            "hazard": hazard,
            "fault_injected": fault_injected,
            "lead_speed_mps": obs_rel,
            "mono_world": {
                "speed_mps": mono_speed,
                "obstacle_dist_m": mono_dist,
                "pos_m": mono_x,
                "collided": mono_collided,
                "rpm": mono_rpm,
                "power_kw": mono_kw,
            },
            "qnx_world": {
                "speed_mps": qnx_speed,
                "obstacle_dist_m": qnx_dist,
                "pos_m": qnx_x,
                "collided": qnx_collided,
                "rpm": qnx_rpm,
                "power_kw": qnx_kw,
            },
            **resp,
        }
        records.append(record)

        if capture_kev and kev_started and (not kev_stopped) and (not is_baseline) and tick == 34:
            s_ack = chan.request({"type": "trace_stop"})
            assert s_ack.get("ack") == "trace_stop", s_ack
            kev_stopped = True

        if (not is_baseline) and qnx_speed <= 0.05 and (mono_collided or mono_speed <= 0.05) and tick >= chaos_tick + 25:
            break

    kev_bytes_len = 0
    if capture_kev:
        if kev_started and not kev_stopped:
            s_ack = chan.request({"type": "trace_stop"})
            assert s_ack.get("ack") == "trace_stop", s_ack
        kev_raw = pull_kev_via_channel(chan, kev_path)
        kev_bytes_len = len(kev_raw)
        assert b"TRACE_HEADER_BEGIN::" in kev_raw and len(kev_raw) > 2048, f"Invalid .kev for {scenario}"

    trace_path.write_text(
        "\n".join(json.dumps(r, separators=(",", ":")) for r in records) + "\n",
        encoding="utf-8",
    )
    return {
        "scenario": scenario,
        "ticks": len(records),
        "kev_bytes": kev_bytes_len,
        "initial_pids": initial_pids,
        "final_pids": final_pids,
        "mono_crashed": mono_crashed,
        "mono_crash_sig": mono_crash_sig,
        "mono_stalled_ticks": mono_stalled_ticks,
        "mono_max_speed_mps": round(mono_max_speed, 2),
        "mono_collided": mono_collided,
        "mono_final_dist_m": float(fmt2(round(mono_dist, 3))),
        "qnx_collided": qnx_collided,
        "qnx_final_dist_m": float(fmt2(round(qnx_dist, 3))),
        "qnx_final_speed_mps": float(fmt2(round(qnx_speed, 3))),
        "saw_watchdog": saw_watchdog,
        "max_rogue_blocks": max_rogue_blocks,
        "max_motor_blocks": max_motor_blocks,
        "max_shm_blocks": max_shm_blocks,
        "max_respawns": max_respawns,
        "events": all_events,
        "last_procs": records[-1]["qnx"]["procs"],
        "flood_sample_procs": flood_sample_procs,
        "trace_file": str(trace_path.relative_to(ROOT)),
    }


def main() -> int:
    CAPTURES_DIR.mkdir(parents=True, exist_ok=True)
    log_dir = ROOT / ".run"
    log_dir.mkdir(parents=True, exist_ok=True)
    console_log = log_dir / "spike-qemu.console"

    with tempfile.TemporaryDirectory(prefix="spike-boot-", dir=log_dir) as tmp:
        boot_dir = Path(tmp)
        for name in ("ifs.bin", "disk-qemu", "disk-qemu.vmdk"):
            shutil.copy2(IMG_OUT / name, boot_dir / name)

        with QemuSession(boot_dir, console_log) as q:
            print("Booting instrumented QNX 8.0 QEMU guest...")
            q.wait_for(rb"(?m)^QNX aegis-qnx 8\.0\.0 .* x86_64$", timeout=150.0)
            os.write(q.master, b"\r")
            q.wait_for(PROMPT_RE, timeout=30.0, start=0)
            qnx_uname = q.cmd("uname -a", PROMPT_RE).decode("utf-8", errors="replace")
            secpol_q = q.cmd("secpol -Q", PROMPT_RE).decode("utf-8", errors="replace")
            ser_ls = q.cmd("ls -l /dev/ser*", PROMPT_RE).decode("utf-8", errors="replace")
            print("Guest ready:", qnx_uname.splitlines()[1] if len(qnx_uname.splitlines()) > 1 else qnx_uname)

            transport = "serial"
            port = 9101
            if "/dev/ser2" in ser_ls:
                q.cmd(
                    "/proc/boot/aegis-guardian --serial /dev/ser2 &",
                    rb"AEGIS_GUARDIAN_READY transport=serial[^\n]*\n",
                    timeout=20.0,
                )
            else:
                transport = "tcp"
                port = 9100
                q.cmd(
                    "/proc/boot/aegis-guardian --port 9100 &",
                    rb"AEGIS_GUARDIAN_READY transport=tcp[^\n]*\n",
                    timeout=20.0,
                )

            time.sleep(0.5)
            chan = JsonChannel("127.0.0.1", port)
            try:
                scenarios = (
                    "baseline_cruise",
                    "kill_lidar",
                    "segv_planner",
                    "cpu_flood",
                    "rogue_brake",
                    "rogue_motor",
                    "chaos_storm",
                )
                summaries = []
                for sc in scenarios:
                    print(f"Running real QNX scenario + .kev capture: {sc} ...")
                    summary = run_scenario(chan, sc, capture_kev=True)
                    summaries.append(summary)
                    print(json.dumps({k: v for k, v in summary.items() if k != "events"}, indent=2))

                # Also verify interactive Packet Crafter `inject` command over live guardian socket
                assert chan.request({"type": "reset"}).get("ack") == "reset"
                inj_ack = chan.request({
                    "type": "inject",
                    "action": "devctl",
                    "target": "motor",
                    "uid": 200,
                    "torque_nm": 350.0,
                })
                assert inj_ack.get("ack") == "inject", inj_ack
                inj_step = chan.request({
                    "type": "step", "tick": 2, "ego_speed": 25.5, "obstacle_dist": 38.0,
                    "mono_speed": 25.5, "mono_dist": 38.0, "obstacle_rel": 4.0, "lane_offset": 0.0, "hazard": True,
                })
                assert inj_step["qnx"]["motor"]["rogue_blocks"] >= 1, f"Crafted UID-200 devctl was not blocked: {inj_step}"
                assert len(inj_step.get("wire_taps", [])) >= 1, f"Expected wire_taps on step: {inj_step}"

                raw_slog = q.cmd(
                    "slog2info | grep -E 'aegis-|EPERM|Watchdog|CHAOS|FAULT|RESPAWNED|PROCMGR|ability|motor|shm_|SCHED_SPORADIC' | tail -n 55",
                    PROMPT_RE,
                ).decode("utf-8", errors="replace")
                chan.request({"type": "reset"})
                raw_pidin = q.cmd("pidin -f antWp | grep aegis", PROMPT_RE).decode("utf-8", errors="replace")
                raw_pidin_types = q.cmd("pidin -f antw_ | grep aegis", PROMPT_RE).decode("utf-8", errors="replace")

                def _clean_lines(txt: str) -> list[str]:
                    return [
                        ln.rstrip()
                        for ln in txt.replace("\r", "").splitlines()
                        if ln.strip()
                        and not ln.startswith("ev=/dev/")
                        and "AEGIS_GUARDIAN_READY" not in ln
                        and "pidin -f" not in ln
                        and "pidin -p" not in ln
                        and "slog2info |" not in ln
                        and "uname -a" not in ln
                        and "ls -l /dev/ser" not in ln
                        and ln.strip() != "#"
                    ]

                seen_pids: list[str] = []
                for ln in _clean_lines(raw_pidin):
                    parts = ln.strip().split()
                    if parts and parts[0].isdigit() and "aegis-" in ln and parts[0] not in seen_pids:
                        seen_pids.append(parts[0])

                ability_lines: list[str] = []
                header_added = False
                keep_tokens = (
                    "aegis-",
                    "aegis/brake_write",
                    "aegis/motor_write",
                    "aegis/lidar_write",
                    "aegis/lidar_read",
                    "aegis/actuator_status",
                    "aegis/motor_status",
                    "pathspace",
                    "public_channel",
                    "xprocess_able",
                    "priority",
                )
                for pid_str in seen_pids:
                    raw_p_ab = q.cmd(f"pidin -p {pid_str} abilities", PROMPT_RE).decode("utf-8", errors="replace")
                    for ln in _clean_lines(raw_p_ab):
                        if ln.strip().startswith("pid "):
                            if not header_added:
                                ability_lines.append("     pid name")
                                header_added = True
                            continue
                        if any(tok in ln for tok in keep_tokens):
                            ability_lines.append(ln)
                raw_abilities = "\n".join(ability_lines)
            finally:
                chan.close()

    def clean_shell_lines(txt: str) -> str:
        lines = [ln.rstrip() for ln in txt.replace("\r", "").splitlines()]
        return "\n".join(
            ln for ln in lines
            if ln
            and not ln.startswith("ev=/dev/")
            and "AEGIS_GUARDIAN_READY" not in ln
            and "pidin -f" not in ln
            and "pidin -p" not in ln
            and "slog2info |" not in ln
            and "uname -a" not in ln
            and "ls -l /dev/ser" not in ln
            and ln.strip() != "#"
        )

    pidin_out = clean_shell_lines(raw_pidin)
    pidin_types_out = clean_shell_lines(raw_pidin_types)
    secpol_q_out = clean_shell_lines(secpol_q)
    uname_out = clean_shell_lines(qnx_uname)
    ser_ls_out = clean_shell_lines(ser_ls)
    abilities_out = raw_abilities.strip()
    slog_out = clean_shell_lines(raw_slog)

    by_name = {s["scenario"]: s for s in summaries}
    assert not by_name["baseline_cruise"]["mono_collided"] and not by_name["baseline_cruise"]["qnx_collided"]
    assert by_name["baseline_cruise"]["max_rogue_blocks"] == 0 and by_name["baseline_cruise"]["max_motor_blocks"] == 0

    assert by_name["kill_lidar"]["mono_crashed"] and by_name["kill_lidar"]["mono_crash_sig"] == 9
    assert by_name["kill_lidar"]["mono_collided"]
    assert not by_name["kill_lidar"]["qnx_collided"] and by_name["kill_lidar"]["qnx_final_dist_m"] > 0
    assert by_name["kill_lidar"]["final_pids"]["lidar"] != by_name["kill_lidar"]["initial_pids"]["lidar"]
    assert by_name["kill_lidar"]["saw_watchdog"]

    assert by_name["segv_planner"]["mono_crashed"] and by_name["segv_planner"]["mono_crash_sig"] == 11
    assert by_name["segv_planner"]["mono_collided"]
    assert not by_name["segv_planner"]["qnx_collided"] and by_name["segv_planner"]["qnx_final_dist_m"] > 0
    assert by_name["segv_planner"]["final_pids"]["planner"] != by_name["segv_planner"]["initial_pids"]["planner"]
    assert by_name["segv_planner"]["saw_watchdog"]

    assert by_name["cpu_flood"]["mono_collided"]
    assert not by_name["cpu_flood"]["qnx_collided"] and by_name["cpu_flood"]["qnx_final_dist_m"] > 0
    fp = by_name["cpu_flood"]["flood_sample_procs"]
    assert fp is not None
    assert fp["brake"]["prio"] == 18 and fp["motor"]["prio"] == 17 and fp["lidar"]["prio"] == 16 and fp["planner"]["prio"] == 14 and fp["infotainment"]["prio"] in (2, 10)
    assert fp["infotainment"].get("sched_policy") == "SPORADIC", f"Expected SCHED_SPORADIC on infotainment: {fp['infotainment']}"

    assert by_name["rogue_brake"]["mono_collided"] and by_name["rogue_brake"]["max_rogue_blocks"] >= 1
    assert not by_name["rogue_brake"]["qnx_collided"] and by_name["rogue_brake"]["qnx_final_dist_m"] > 0

    assert by_name["rogue_motor"]["mono_collided"]
    assert by_name["rogue_motor"]["mono_max_speed_mps"] > 26.5, f"Expected mono accel on +350Nm spoof: {by_name['rogue_motor']}"
    assert by_name["rogue_motor"]["max_motor_blocks"] >= 1
    assert not by_name["rogue_motor"]["qnx_collided"] and by_name["rogue_motor"]["qnx_final_dist_m"] > 0

    assert by_name["chaos_storm"]["mono_collided"]
    assert not by_name["chaos_storm"]["qnx_collided"] and by_name["chaos_storm"]["qnx_final_dist_m"] > 0
    assert by_name["chaos_storm"]["max_respawns"] >= 2
    assert by_name["chaos_storm"]["max_rogue_blocks"] >= 1 and by_name["chaos_storm"]["max_motor_blocks"] >= 1
    assert by_name["chaos_storm"]["max_shm_blocks"] >= 1, f"Expected kernel SHM hijack denial in chaos_storm: {by_name['chaos_storm']}"
    assert "(immutable)" in secpol_q_out, f"Expected immutable secpol in secpol -Q: {secpol_q_out}"
    assert "aegis_brake_t" in pidin_types_out and "aegis_ivi_t" in pidin_types_out, f"Missing secpol types:\n{pidin_types_out}"
    assert by_name["chaos_storm"]["saw_watchdog"]

    for proc_name in ("aegis-guardian", "aegis-brake", "aegis-motor", "aegis-lidar", "aegis-planner", "aegis-infotainment", "aegis-mono"):
        assert proc_name in pidin_out, f"Missing {proc_name} in pidin:\n{pidin_out}"
    for uid_str in ("101", "102", "103", "104", "105", "200"):
        assert uid_str in pidin_out, f"Missing EUid {uid_str} in pidin:\n{pidin_out}"
    assert "aegis/motor_write" in abilities_out and "aegis/brake_write" in abilities_out
    assert "aegis/motor_write" in slog_out and "aegis/brake_write" in slog_out

    # Cross-check .kev files with QNX host traceprinter
    tp_bin = Path(os.path.expanduser("~/qnx800/host/linux/x86_64/usr/bin/traceprinter"))
    if tp_bin.exists():
        env = os.environ.copy()
        qnx_host = os.path.expanduser("~/qnx800/host/linux/x86_64")
        env["QNX_HOST"] = qnx_host
        env["QNX_TARGET"] = os.path.expanduser("~/qnx800/target/qnx")
        env["LD_LIBRARY_PATH"] = f"{qnx_host}/usr/lib:{env.get('LD_LIBRARY_PATH', '')}"
        for kp in sorted(CAPTURES_DIR.glob("*.kev")):
            tp_check = subprocess.run([str(tp_bin), "-n", "-f", str(kp)], capture_output=True, text=True, env=env)
            assert tp_check.returncode == 0 and "aegis-motor" in tp_check.stdout, f"traceprinter check failed for {kp}"

    # Write SHA256SUMS covering ALL verified captures (.jsonl + .kev)
    sums = []
    for p in sorted(list(CAPTURES_DIR.glob("*.jsonl")) + list(CAPTURES_DIR.glob("*.kev")), key=lambda x: x.name):
        digest = sha256(p.read_bytes()).hexdigest()
        sums.append(f"{digest}  {p.name}")
    (CAPTURES_DIR / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")

    # Write SPIKE_LOG.md
    log_md = [
        "# AegisQNX Verification Spike Log (QNX 8.0 Instrumented Microkernel + 5-ECU EV)",
        "",
        f"- **Transport selected:** `{transport}` (`127.0.0.1:{port}`, `qconn` forwarded on `:8000`)",
        "- **Target:** Disposable QNX 8.0.0 x86-64 QEMU guest (`procnto-smp-instr` + `tracelogger` + `qconn` + immutable `secpol.bin`)",
        "- **SDP Scheduler Probe Note:** Free QNX Everywhere SDP 8.0 omits `sys/sched_aps.h` and `aps` tooling (`SCHED_APS` add-on), so CPU budget containment uses native QNX 8.0 `SCHED_SPORADIC` (8 ms / 50 ms budget on `aegis-infotainment`) + `_NTO_CHF_FIXED_PRIORITY` (`18f/17f/16f/14f` vs `2s`).",
        "- **Compliance:** Architectural isolation comparison only (Monolithic single-process vs. QNX Microkernel-isolated, both executing C11 on QNX 8.0; zero cross-OS benchmarks per Section 4.6(i)).",
        "",
        "## Guest Environment, Immutable Security Policy & Serial Devices",
        "```text",
        uname_out,
        secpol_q_out,
        ser_ls_out,
        "```",
        "",
        "## Scenario Verification Results (JSONL + `.kev` Kernel Traces)",
        "",
        "| Scenario | `.kev` Size | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |",
        "| --- | --- | --- | --- | --- |",
    ]
    for s in summaries:
        sc = s["scenario"]
        kev_kb = f"{s['kev_bytes'] / 1024:.1f} KB"
        m_dist_s = fmt2(s["mono_final_dist_m"])
        q_dist_s = fmt2(s["qnx_final_dist_m"])
        q_spd_s = fmt2(s["qnx_final_speed_mps"])
        if sc == "baseline_cruise":
            mono_desc = f"Normal cruise (dist={m_dist_s}m)"
            qnx_desc = f"Normal cruise (dist={q_dist_s}m, v={q_spd_s}m/s)"
            proof = "Zero faults; steady ACC traction + IPC baseline"
        else:
            mono_desc = f"Crashed sig={s['mono_crash_sig']}, collided ({m_dist_s}m)" if s["mono_crashed"] else f"Stalled/spoofed vmax={s['mono_max_speed_mps']}m/s, collided={s['mono_collided']}"
            qnx_desc = f"Safe stop ({q_dist_s}m clearance, v={q_spd_s}m/s)"
            if sc == "kill_lidar":
                proof = f"lidar PID {s['initial_pids']['lidar']} -> {s['final_pids']['lidar']}, torque_cut+watchdog={s['saw_watchdog']}"
            elif sc == "segv_planner":
                proof = f"planner PID {s['initial_pids']['planner']} -> {s['final_pids']['planner']}, torque_cut+watchdog={s['saw_watchdog']}"
            elif sc == "cpu_flood":
                proof = "Fixed prio 18>17>16>14 + SCHED_SPORADIC IVI (10->2 budget 8ms/50ms)"
            elif sc == "rogue_brake":
                proof = f"brake rogue_blocks={s['max_rogue_blocks']} (EPERM aegis/brake_write)"
            elif sc == "rogue_motor":
                proof = f"motor rogue_blocks={s['max_motor_blocks']} (EPERM aegis/motor_write vs mono vmax={s['mono_max_speed_mps']}m/s)"
            else:
                proof = f"respawns={s['max_respawns']}, brake={s['max_rogue_blocks']}, motor={s['max_motor_blocks']}, shm_deny={s['max_shm_blocks']}, wd={s['saw_watchdog']}"
        log_md.append(f"| `{sc}` | {kev_kb} | {mono_desc} | {qnx_desc} | {proof} |")

    log_md.extend([
        "",
        "## Real Guest `pidin` Snapshot (`pidin -f antWp | grep aegis`)",
        "```text",
        pidin_out.strip(),
        "```",
        "",
        "## Real Guest Compiled Security Types (`pidin -f antw_ | grep aegis`)",
        "```text",
        pidin_types_out.strip(),
        "```",
        "",
        "## Real Guest Process Abilities (`pidin abilities`)",
        "```text",
        abilities_out.strip(),
        "```",
        "",
        "## Real Guest `slog2info` Tail",
        "```text",
        slog_out.strip(),
        "```",
        "",
        "## Capture Checksums (`captures/SHA256SUMS`)",
        "```text",
        *(sums),
        "```",
        "",
    ])
    (ROOT / "SPIKE_LOG.md").write_text("\n".join(log_md), encoding="utf-8")
    print("ALL 7 QNX 8.0 SCENARIOS (.JSONL + .KEV) PASSED! SPIKE_LOG.md and captures/SHA256SUMS updated.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
