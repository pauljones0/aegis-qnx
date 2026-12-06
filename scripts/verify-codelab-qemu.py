#!/usr/bin/env python3
"""
Non-interactive QNX 8.0 QEMU + qnxshark CLI codelab verification replay.
Boots fresh disposable QNX 8.0 QEMU with immutable secpol, verifies every
codelab guest step (`uname -a`, `secpol -Q`, `pidin -f antw_`, `pidin abilities`),
and replays host `qnxshark` + checksum steps end-to-end.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent


def load_spike_verify():
    spec = importlib.util.spec_from_file_location("spike_verify", ROOT / "scripts" / "spike-verify.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    node_bin = shutil.which("node") or str(Path.home() / ".local/share/mise/installs/node/latest/bin/node")
    sv = load_spike_verify()

    print("[codelab-qa] 1/4 Verifying host SHA256SUMS & qnxshark CLI codelab steps...")
    subprocess.run(["sha256sum", "-c", "SHA256SUMS"], cwd=ROOT / "captures", check=True)
    subprocess.run(
        [
            node_bin,
            "bin/qnxshark.mjs",
            "inspect",
            "captures/chaos_storm.kev",
            "--filter",
            "err == EPERM || err == ESRCH || proto == SIGNAL",
            "--limit",
            "5",
        ],
        cwd=ROOT,
        check=True,
    )
    subprocess.run(
        [node_bin, "bin/qnxshark.mjs", "diagnose", "captures/chaos_storm.kev", "--json"],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        check=True,
    )

    print("[codelab-qa] 2/4 Booting fresh QNX 8.0 QEMU (--secpol=secure)...")
    run_dir = ROOT / ".run"
    run_dir.mkdir(parents=True, exist_ok=True)
    boot_dir = Path(tempfile.mkdtemp(prefix="codelab-boot-", dir=run_dir))
    log_path = run_dir / "codelab-qemu.console"

    try:
        for name in ("ifs.bin", "disk-qemu", "disk-qemu.vmdk"):
            shutil.copy2(sv.IMG_OUT / name, boot_dir / name)

        with sv.QemuSession(boot_dir, log_path) as q:
            q.wait_for(rb"(?m)^QNX aegis-qnx 8\.0\.0 .* x86_64$", timeout=150.0)
            q.cmd("", sv.PROMPT_RE, timeout=30.0)

            uname = q.cmd("uname -a", sv.PROMPT_RE).decode("utf-8", "replace")
            assert "QNX aegis-qnx 8.0.0" in uname, f"Unexpected uname: {uname}"

            secpol_q = q.cmd("secpol -Q", sv.PROMPT_RE).decode("utf-8", "replace")
            assert "(immutable)" in secpol_q, f"Expected immutable secpol, got: {secpol_q}"
            print(f"[codelab-qa] Guest uname + secpol verified: {secpol_q.splitlines()[1] if len(secpol_q.splitlines()) > 1 else secpol_q.strip()}")

            print("[codelab-qa] 3/4 Starting transient guardian & inspecting confined types + abilities...")
            q.cmd("/proc/boot/aegis-guardian --serial /dev/ser2 &", rb"AEGIS_GUARDIAN_READY", timeout=30.0)
            q.cmd("sleep 1", sv.PROMPT_RE, timeout=15.0)

            antw = q.cmd("pidin -f antw_ | grep aegis", sv.PROMPT_RE, timeout=15.0).decode("utf-8", "replace")
            for expected_type in (
                "aegis_guardian_t",
                "aegis_brake_t",
                "aegis_motor_t",
                "aegis_lidar_t",
                "aegis_planner_t",
                "aegis_ivi_t",
                "aegis_mono_t",
            ):
                assert expected_type in antw, f"Missing {expected_type} in pidin -f antw_:\n{antw}"

            ab = q.cmd("pidin abilities | grep -E 'aegis-|aegis/'", sv.PROMPT_RE, timeout=20.0).decode("utf-8", "replace")
            assert "aegis/brake_write" in ab and "aegis/motor_write" in ab, f"Custom abilities missing:\n{ab}"
            print("[codelab-qa] 4/4 Verified all 6 confined ECU types & abilities in live QNX 8.0 guest!")
    finally:
        shutil.rmtree(boot_dir, ignore_errors=True)

    print("CODELAB QNX 8.0 QEMU REPLAY VERIFIED CLEANLY!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
