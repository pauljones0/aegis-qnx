#!/usr/bin/env python3
"""Phase 1 Spike: capture a real QNX 8.0 tracelogger .kev in QEMU, inspect binary layout, and cross-check traceprinter + qconn."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import importlib.util

_sv_spec = importlib.util.spec_from_file_location("spike_verify", ROOT / "scripts" / "spike-verify.py")
_sv = importlib.util.module_from_spec(_sv_spec)
_sv_spec.loader.exec_module(_sv)

QemuSession = _sv.QemuSession
JsonChannel = _sv.JsonChannel
IMG_OUT = _sv.IMG_OUT
PROMPT_RE = _sv.PROMPT_RE


def probe_qconn(host: str = "127.0.0.1", port: int = 8000) -> str:
    try:
        with socket.create_connection((host, port), timeout=3.0) as s:
            s.settimeout(2.0)
            banner = s.recv(512).decode("utf-8", errors="replace")
            s.sendall(b"service sysinfo\r\n")
            time.sleep(0.25)
            info = s.recv(4096).decode("utf-8", errors="replace")
            return f"BANNER={banner.strip()} | SYSINFO={info.strip()[:400]}"
    except Exception as exc:
        return f"QCONN_ERR={exc}"


def main() -> int:
    run_dir = ROOT / ".run"
    run_dir.mkdir(parents=True, exist_ok=True)
    kev_out = run_dir / "spike.kev"
    console_log = run_dir / "spike-kev.console"
    tp_out = run_dir / "spike-traceprinter.txt"

    with tempfile.TemporaryDirectory(prefix="spike-kev-", dir=run_dir) as tmp:
        boot_dir = Path(tmp)
        for name in ("ifs.bin", "disk-qemu", "disk-qemu.vmdk"):
            shutil.copy2(IMG_OUT / name, boot_dir / name)

        with QemuSession(boot_dir, console_log) as q:
            print("1. Booting QNX 8.0 QEMU...")
            q.wait_for(rb"(?m)^QNX aegis-qnx 8\.0\.0 .* x86_64$", timeout=150.0)
            os.write(q.master, b"\r")
            q.wait_for(PROMPT_RE, timeout=30.0, start=0)

            print("2. Inspecting qconn inside guest...")
            print(q.cmd("pidin -p qconn; sockstat | grep 8000 || true", PROMPT_RE, timeout=15.0).decode("utf-8", errors="replace"))

            print("3. Starting aegis-guardian on /dev/ser2...")
            q.cmd(
                "/proc/boot/aegis-guardian --serial /dev/ser2 &",
                rb"AEGIS_GUARDIAN_READY transport=serial[^\n]*\n",
                timeout=20.0,
            )
            time.sleep(0.3)

            print("4. Starting tracelogger -a -F 2 -k 4 -b 16 -n 16 -f /dev/shmem/spike.kev ...")
            # Log Kernel calls, Processes, Threads, Comm, Sec (skip only class 2 interrupts for clean signal-to-noise)
            q.cmd(
                "tracelogger -a -F 2 -k 4 -b 16 -n 16 -f /dev/shmem/spike.kev &",
                PROMPT_RE,
                timeout=15.0,
            )
            time.sleep(0.2)

            print("5. Driving real IPC & fault storm over guardian serial socket...")
            chan = JsonChannel("127.0.0.1", 9101)
            try:
                assert chan.request({"type": "reset"}).get("ack") == "reset"
                for tick in range(1, 36):
                    if tick == 20:
                        assert chan.request({"type": "chaos", "fault": "chaos_storm"}).get("ack") == "chaos"
                    if tick == 24:
                        assert chan.request({"type": "chaos", "fault": "segv_planner"}).get("ack") == "chaos"
                    chan.request({
                        "type": "step",
                        "tick": tick,
                        "ego_speed": 26.0,
                        "obstacle_dist": 38.0 if tick >= 16 else 85.0,
                        "mono_speed": 26.0,
                        "mono_dist": 38.0 if tick >= 16 else 85.0,
                        "obstacle_rel": 4.0 if tick >= 16 else 26.0,
                        "lane_offset": 0.05,
                        "hazard": tick >= 16,
                    })
            finally:
                chan.close()

            print("6. Stopping tracelogger cleanly & checking file...")
            q.cmd("slay -s INT tracelogger || true", PROMPT_RE, timeout=15.0)
            time.sleep(0.5)
            ls_kev = q.cmd("ls -lh /dev/shmem/spike.kev", PROMPT_RE, timeout=15.0).decode("utf-8", errors="replace")
            print(ls_kev.strip())

            print("7. Streaming /dev/shmem/spike.kev via openssl base64...")
            raw_b64 = q.cmd(
                'echo "KEV""_BEGIN" && openssl base64 -in /dev/shmem/spike.kev && echo "KEV""_END"',
                rb"KEV_END\r?\n# ",
                timeout=120.0,
            ).decode("ascii", errors="ignore")

    m = re.search(r"KEV_BEGIN\r?\n([\s\S]*?)\r?\nKEV_END", raw_b64)
    if not m:
        raise RuntimeError(f"Failed to extract base64 KEV from serial output:\n{raw_b64[:500]}")
    b64_clean = re.sub(r"[^A-Za-z0-9+/=]", "", m.group(1))
    kev_bytes = base64.b64decode(b64_clean)
    kev_out.write_bytes(kev_bytes)
    print(f"Wrote {kev_out} ({len(kev_bytes)} bytes)")

    # Inspect raw header keywords + SYSPAGE_LEN + first traceevents
    hb = kev_bytes.find(b"TRACE_HEADER_BEGIN::")
    he = kev_bytes.find(b"TRACE_HEADER_END::")
    print(f"Header begin={hb}, end={he}")
    hdr_text = kev_bytes[hb:he + 18].decode("latin1", errors="replace")
    print("--- KEV HEADER ---")
    print(hdr_text)

    tp_bin = os.path.expanduser("~/qnx800/host/linux/x86_64/usr/bin/traceprinter")
    res = subprocess.run(
        [tp_bin, "-v", "-n", "-p", "t:%t CPU:%C %Z:%z ", "-f", str(kev_out)],
        capture_output=True,
        text=True,
        check=True,
    )
    tp_out.write_text(res.stdout, encoding="utf-8")
    lines = res.stdout.splitlines()
    print(f"traceprinter decoded {len(lines)} lines (saved to {tp_out})")
    print("--- SAMPLE TRACEPRINTER LINES (first 30) ---")
    for ln in lines[:30]:
        print(" ", ln[:160])
    print("--- SAMPLE COMM/SEC/PROCMGR LINES ---")
    interesting = [ln for ln in lines if any(k in ln for k in ("COMM", "SEC", "aegis-", "CREATE_P", "DESTROY_P", "SIGNAL"))]
    for ln in interesting[:30]:
        print(" ", ln[:160])
    return 0


if __name__ == "__main__":
    sys.exit(main())
