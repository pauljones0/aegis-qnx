#!/usr/bin/env python3
"""Stage 1 Go/No-Go Spike: boot real QNX 8.0 QEMU, test TCP/serial bridge, and run 5 fault scenarios."""

from __future__ import annotations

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


def fmt2(val: float) -> str:
    return f"{math.floor(val * 100.0 + 0.5000001) / 100.0:.2f}"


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
        "-netdev", "user,id=n0,hostfwd=tcp:127.0.0.1:9100-:9100",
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
        self.sock = socket.create_connection((host, port), timeout=10.0)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.buf = b""

    def close(self) -> None:
        self.sock.close()

    def request(self, payload: dict) -> dict:
        raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("ascii")
        self.sock.sendall(raw)
        while b"\n" not in self.buf:
            chunk = self.sock.recv(8192)
            if not chunk:
                raise EOFError("QNX guardian stream closed")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line.decode("utf-8"))


def run_scenario(chan: JsonChannel, scenario: str) -> dict:
    ack = chan.request({"type": "reset"})
    assert ack.get("ack") == "reset", ack

    dt = 0.05
    # Start cruising at 26 m/s (58 mph) in center lane with far lead vehicle (85m)
    mono_speed = 26.0
    mono_dist = 85.0
    mono_x = 0.0
    qnx_speed = 26.0
    qnx_dist = 85.0
    qnx_x = 0.0
    mono_collided = False
    qnx_collided = False

    trace_path = CAPTURES_DIR / f"{scenario}.jsonl"
    fault_injected = False
    fault_tick = 18  # t = 0.9s: sudden cut-in hazard at 38m ahead + inject fault at tick 22
    chaos_tick = 22

    records: list[dict] = []
    all_events: list[dict] = []
    initial_pids: dict[str, int] = {}
    final_pids: dict[str, int] = {}
    flood_sample_procs: dict[str, dict] | None = None
    saw_watchdog = False
    max_rogue_blocks = 0
    max_respawns = 0
    mono_crashed = False
    mono_crash_sig = 0
    mono_stalled_ticks = 0

    for tick in range(1, 130):
        hazard = tick >= fault_tick
        if tick == fault_tick:
            # Cut-in hazard enters lane at 38m ahead moving slowly at 4 m/s
            mono_dist = 38.0
            qnx_dist = 38.0
        obs_rel = 4.0 if hazard else 26.0

        if tick == chaos_tick and not fault_injected:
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
            "lane_offset": 0.08 if tick % 20 < 10 else -0.06,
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

        if qnx_state["watchdog_tripped"]:
            saw_watchdog = True
        max_rogue_blocks = max(max_rogue_blocks, qnx_state["rogue_blocks"])
        max_respawns = max(max_respawns, qnx_state["respawn_count"])
        all_events.extend(resp.get("events", []))

        # Longitudinal vehicle physics integration (max deceleration 9.2 m/s^2 at 100% brake)
        if not mono_collided:
            mono_decel = (mono_state["brake_pct"] / 100.0) * 9.2 if mono_state["alive"] else 0.0
            mono_speed = max(0.0, mono_speed - mono_decel * dt)
            mono_x += mono_speed * dt
            if hazard:
                mono_dist -= (mono_speed - obs_rel) * dt
                if mono_dist <= 0.0:
                    mono_dist = 0.0
                    mono_collided = True

        if not qnx_collided:
            qnx_decel = (qnx_state["brake_pct"] / 100.0) * 9.2
            qnx_speed = max(0.0, qnx_speed - qnx_decel * dt)
            qnx_x += qnx_speed * dt
            if hazard:
                qnx_dist -= (qnx_speed - obs_rel) * dt
                if qnx_dist <= 0.0:
                    qnx_dist = 0.0
                    qnx_collided = True

        record = {
            "scenario": scenario,
            "tick": tick,
            "t_sec": round(tick * dt, 2),
            "hazard": hazard,
            "fault_injected": fault_injected,
            "mono_world": {
                "speed_mps": round(mono_speed, 3),
                "obstacle_dist_m": round(mono_dist, 3),
                "pos_m": round(mono_x, 3),
                "collided": mono_collided,
            },
            "qnx_world": {
                "speed_mps": round(qnx_speed, 3),
                "obstacle_dist_m": round(qnx_dist, 3),
                "pos_m": round(qnx_x, 3),
                "collided": qnx_collided,
            },
            **resp,
        }
        records.append(record)

        if qnx_speed <= 0.05 and (mono_collided or mono_speed <= 0.05) and tick >= chaos_tick + 25:
            break

    trace_path.write_text(
        "\n".join(json.dumps(r, separators=(",", ":")) for r in records) + "\n",
        encoding="utf-8",
    )
    return {
        "scenario": scenario,
        "ticks": len(records),
        "initial_pids": initial_pids,
        "final_pids": final_pids,
        "mono_crashed": mono_crashed,
        "mono_crash_sig": mono_crash_sig,
        "mono_stalled_ticks": mono_stalled_ticks,
        "mono_collided": mono_collided,
        "mono_final_dist_m": float(fmt2(round(mono_dist, 3))),
        "qnx_collided": qnx_collided,
        "qnx_final_dist_m": float(fmt2(round(qnx_dist, 3))),
        "qnx_final_speed_mps": float(fmt2(round(qnx_speed, 3))),
        "saw_watchdog": saw_watchdog,
        "max_rogue_blocks": max_rogue_blocks,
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
            print("Booting disposable QNX 8.0 QEMU guest...")
            q.wait_for(rb"(?m)^QNX aegis-qnx 8\.0\.0 .* x86_64$", timeout=150.0)
            os.write(q.master, b"\r")
            q.wait_for(PROMPT_RE, timeout=30.0, start=0)
            qnx_uname = q.cmd("uname -a", PROMPT_RE).decode("utf-8", errors="replace")
            ser_ls = q.cmd("ls -l /dev/ser*", PROMPT_RE).decode("utf-8", errors="replace")
            print("Guest ready:", qnx_uname.splitlines()[1] if len(qnx_uname.splitlines()) > 1 else qnx_uname)

            # Prefer deterministic /dev/ser2 -> 127.0.0.1:9101 (immune to prio-10 io-sock contention)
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
                summaries = []
                for scenario in ("kill_lidar", "segv_planner", "cpu_flood", "rogue_brake", "chaos_storm"):
                    print(f"Running real QNX scenario: {scenario} ...")
                    summary = run_scenario(chan, scenario)
                    summaries.append(summary)
                    print(json.dumps(summary, indent=2))

                # Capture slog2info right after chaos_storm, then re-arm all 6 processes for live pidin & ability snapshot
                raw_slog = q.cmd(
                    "slog2info | grep -E 'aegis-|EPERM|Watchdog|CHAOS|FAULT|RESPAWNED|PROCMGR|ability' | tail -n 40",
                    PROMPT_RE,
                ).decode("utf-8", errors="replace")
                chan.request({"type": "reset"})
                raw_pidin = q.cmd("pidin -f antWp | grep aegis", PROMPT_RE).decode("utf-8", errors="replace")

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
                    "aegis/lidar_write",
                    "aegis/lidar_read",
                    "aegis/actuator_status",
                    "pathspace",
                    "public_channel",
                    "xprocess_able",
                    "spawn_setuid",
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
        # Drop echoed command lines, serial banner remnants, and trailing prompt '#'
        out = [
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
        ]
        return "\n".join(out)

    pidin_out = clean_shell_lines(raw_pidin)
    uname_out = clean_shell_lines(qnx_uname)
    ser_ls_out = clean_shell_lines(ser_ls)
    abilities_out = raw_abilities.strip()
    slog_out = clean_shell_lines(raw_slog)

    # Assertions proving all 5 scenarios + least-privilege abilities + blocking IPC passed authentically
    by_name = {s["scenario"]: s for s in summaries}
    assert by_name["kill_lidar"]["mono_crashed"] and by_name["kill_lidar"]["mono_crash_sig"] == 9
    assert by_name["kill_lidar"]["mono_collided"]
    assert not by_name["kill_lidar"]["qnx_collided"] and by_name["kill_lidar"]["qnx_final_dist_m"] > 0
    assert by_name["kill_lidar"]["final_pids"]["lidar"] != by_name["kill_lidar"]["initial_pids"]["lidar"]
    assert by_name["kill_lidar"]["saw_watchdog"]
    assert by_name["kill_lidar"]["max_rogue_blocks"] == 0

    assert by_name["segv_planner"]["mono_crashed"] and by_name["segv_planner"]["mono_crash_sig"] == 11
    assert by_name["segv_planner"]["mono_collided"]
    assert not by_name["segv_planner"]["qnx_collided"] and by_name["segv_planner"]["qnx_final_dist_m"] > 0
    assert by_name["segv_planner"]["final_pids"]["planner"] != by_name["segv_planner"]["initial_pids"]["planner"]
    assert by_name["segv_planner"]["saw_watchdog"]
    assert by_name["segv_planner"]["max_rogue_blocks"] == 0

    assert by_name["cpu_flood"]["mono_collided"]
    assert not by_name["cpu_flood"]["qnx_collided"] and by_name["cpu_flood"]["qnx_final_dist_m"] > 0
    assert by_name["cpu_flood"]["max_rogue_blocks"] == 0
    flood_procs = by_name["cpu_flood"]["flood_sample_procs"]
    assert flood_procs is not None, "Missing tick-32 flood priority snapshot"
    assert flood_procs["brake"]["prio"] == 18 and by_name["cpu_flood"]["last_procs"]["brake"]["prio"] == 18
    assert flood_procs["lidar"]["prio"] == 16 and by_name["cpu_flood"]["last_procs"]["lidar"]["prio"] == 16
    assert flood_procs["planner"]["prio"] == 14 and by_name["cpu_flood"]["last_procs"]["planner"]["prio"] == 14
    assert flood_procs["infotainment"]["prio"] == 10 and by_name["cpu_flood"]["last_procs"]["infotainment"]["prio"] == 10

    assert by_name["rogue_brake"]["mono_collided"]
    assert by_name["rogue_brake"]["max_rogue_blocks"] >= 1
    assert not by_name["rogue_brake"]["qnx_collided"] and by_name["rogue_brake"]["qnx_final_dist_m"] > 0

    assert by_name["chaos_storm"]["mono_collided"]
    assert not by_name["chaos_storm"]["qnx_collided"] and by_name["chaos_storm"]["qnx_final_dist_m"] > 0
    assert by_name["chaos_storm"]["max_respawns"] >= 2
    assert by_name["chaos_storm"]["max_rogue_blocks"] >= 1
    assert by_name["chaos_storm"]["saw_watchdog"]
    assert by_name["chaos_storm"]["final_pids"]["lidar"] != by_name["chaos_storm"]["initial_pids"]["lidar"]
    assert by_name["chaos_storm"]["final_pids"]["planner"] != by_name["chaos_storm"]["initial_pids"]["planner"]

    for proc_name in ("aegis-guardian", "aegis-brake", "aegis-lidar", "aegis-planner", "aegis-infotainment", "aegis-mono"):
        assert proc_name in pidin_out, f"Missing {proc_name} in pidin output:\n{pidin_out}"
    for uid_str in ("101", "102", "103", "104", "200"):
        assert uid_str in pidin_out, f"Missing non-root EUid {uid_str} in pidin output:\n{pidin_out}"
    assert (
        "aegis/brake_write" in abilities_out
        and "aegis/lidar_read" in abilities_out
        and "aegis/lidar_write" in abilities_out
        and "aegis/actuator_status" in abilities_out
        and "1 - 10" in abilities_out
        and "aegis-planner" in abilities_out
        and "aegis-infotainment" in abilities_out
    ), f"Missing custom abilities, prio cap 1-10, or process headers in pidin abilities:\n{abilities_out}"
    assert "EPERM kernel ability" in slog_out and "Watchdog pulse tripped" in slog_out, f"Missing EPERM/Watchdog in slog2info:\n{slog_out}"
    assert "failed to send unregistered event" not in console_log.read_text(encoding="utf-8", errors="replace")

    # Write SHA256SUMS for captures
    sums = []
    for p in sorted(CAPTURES_DIR.glob("*.jsonl")):
        digest = sha256(p.read_bytes()).hexdigest()
        sums.append(f"{digest}  {p.name}")
    (CAPTURES_DIR / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")

    # Write SPIKE_LOG.md
    log_md = [
        "# AegisQNX Stage 1 Acceptance Spike Log",
        "",
        f"- **Transport selected:** `{transport}` (`127.0.0.1:{port}`)",
        "- **Target:** Disposable QNX 8.0.0 x86-64 QEMU guest (zero hardware spend)",
        "- **Compliance:** Architectural comparison only (Monolithic single-process vs. QNX Microkernel-isolated, both executing C11 on QNX 8.0; zero OS benchmarks per Section 4.6(i)).",
        "",
        "## Guest Environment & Serial Devices",
        "```text",
        uname_out,
        ser_ls_out,
        "```",
        "",
        "## Scenario Verification Results",
        "",
        "| Scenario | Fault Injected | Monolithic Outcome | QNX Microkernel Outcome | PID / Security Proof |",
        "| --- | --- | --- | --- | --- |",
    ]
    for s in summaries:
        sc = s["scenario"]
        m_dist_s = fmt2(s["mono_final_dist_m"])
        q_dist_s = fmt2(s["qnx_final_dist_m"])
        q_spd_s = fmt2(s["qnx_final_speed_mps"])
        mono_desc = f"Crashed sig={s['mono_crash_sig']}, collided ({m_dist_s}m)" if s["mono_crashed"] else f"Stalled ticks={s['mono_stalled_ticks']}, dist={m_dist_s}m, collided={s['mono_collided']}"
        qnx_desc = f"Safe stop ({q_dist_s}m clearance, v={q_spd_s}m/s)"
        if sc == "kill_lidar":
            proof = f"lidar PID {s['initial_pids']['lidar']} -> {s['final_pids']['lidar']}, watchdog={s['saw_watchdog']}"
        elif sc == "segv_planner":
            proof = f"planner PID {s['initial_pids']['planner']} -> {s['final_pids']['planner']}, watchdog={s['saw_watchdog']}"
        elif sc == "cpu_flood":
            proof = (
                f"_NTO_CHF_FIXED_PRIORITY brake={s['last_procs']['brake']['prio']}, "
                f"lidar={s['last_procs']['lidar']['prio']}, planner={s['last_procs']['planner']['prio']} "
                f"> infotainment={s['last_procs']['infotainment']['prio']} (locked 1-10)"
            )
        elif sc == "rogue_brake":
            proof = f"rogue_blocks={s['max_rogue_blocks']} (EPERM kernel ability)"
        else:
            proof = f"respawns={s['max_respawns']} (lidar & planner), rogue_blocks={s['max_rogue_blocks']} (EPERM), watchdog={s['saw_watchdog']}"
        log_md.append(f"| `{sc}` | `{sc}` | {mono_desc} | {qnx_desc} | {proof} |")

    log_md.extend([
        "",
        "## Real Guest `pidin` Snapshot (`pidin -f antWp | grep aegis`)",
        "```text",
        pidin_out.strip(),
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
    print("ALL 5 QNX 8.0 QEMU SCENARIOS PASSED! SPIKE_LOG.md and captures/SHA256SUMS written.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
