#!/usr/bin/env python3
"""Boot a disposable QNX 8.0 QEMU guest with aegis-guardian bound to /dev/ser2 (TCP 9101)."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import tty

ROOT = Path(__file__).resolve().parent.parent
IMG_OUT = ROOT / ".run" / "image" / "output"
PROMPT_RE = re.compile(rb"(?m)^# [ \t]*$")
BOOT_RE = re.compile(rb"(?m)^QNX aegis-qnx 8\.0\.0 .* x86_64$")
GUARDIAN_RE = re.compile(rb"AEGIS_GUARDIAN_READY transport=serial")
MAX_TRANSCRIPT_BYTES = 1024 * 1024


class _StopRequested(BaseException):
    pass


def port_number(value: str) -> int:
    port = int(value, 10)
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError("port must be in 1..65535")
    return port


def bound_transcript(transcript: bytearray) -> int:
    removed = max(0, len(transcript) - MAX_TRANSCRIPT_BYTES)
    if removed:
        del transcript[:removed]
    return removed


def resolve_qemu_cmd() -> list[str]:
    env_bin = os.environ.get("AEGIS_QEMU_BIN", "").strip()
    if env_bin:
        return [env_bin]
    in_path = shutil.which("qemu-system-x86_64")
    if in_path:
        return [in_path]
    rt_dir = os.environ.get("AEGIS_QEMU_RUNTIME_DIR", "").strip()
    if not rt_dir:
        env_file = ROOT / ".run" / "qemu.env"
        if env_file.exists():
            for line in env_file.read_text(encoding="utf-8").splitlines():
                if line.startswith("AEGIS_QEMU_RUNTIME_DIR="):
                    rt_dir = line.split("=", 1)[1].strip()
                    break
    if rt_dir:
        rt = Path(rt_dir)
        loader = (rt / "loader.path").read_text(encoding="utf-8").strip()
        return [
            loader,
            "--library-path",
            f"{rt}/toolchain/usr/lib:{rt}/toolchain/lib64",
            str(rt / "toolchain/usr/bin/qemu-system-x86_64"),
            "-L",
            str(rt / "toolchain/usr/share/qemu"),
        ]
    raise RuntimeError(
        "qemu-system-x86_64 not found in PATH; install QEMU x86-64, set AEGIS_QEMU_BIN, "
        "or use Option A Verified Replay (npm start)"
    )


def qemu_command(serial_port: int, tcp_port: int, qconn_port: int) -> list[str]:
    cmd = resolve_qemu_cmd()
    if os.access("/dev/kvm", os.R_OK | os.W_OK):
        cmd += ["-enable-kvm", "-cpu", "host"]
    else:
        cmd += ["-accel", "tcg,thread=single", "-cpu", "max"]
    return cmd + [
        "-smp", "1", "-m", "512",
        "-drive", "file=disk-qemu.vmdk,format=vmdk,if=ide", "-snapshot",
        "-kernel", "ifs.bin", "-display", "none", "-monitor", "none",
        "-serial", "stdio",
        "-chardev", f"socket,id=tele,host=127.0.0.1,port={serial_port},server=on,wait=off",
        "-device", "isa-serial,chardev=tele",
        "-netdev", f"user,id=n0,hostfwd=tcp:127.0.0.1:{tcp_port}-:9100,hostfwd=tcp:127.0.0.1:{qconn_port}-:8000",
        "-device", "virtio-net-pci,netdev=n0",
        "-object", "rng-random,filename=/dev/urandom,id=rng0",
        "-device", "virtio-rng-pci,rng=rng0",
    ]


def wait_for(master: int, transcript: bytearray, logf, rx: re.Pattern[bytes], timeout: float, start: int = 0) -> None:
    deadline = time.monotonic() + timeout
    while True:
        safe_start = min(max(0, start), len(transcript))
        chunk = transcript[safe_start:].replace(b"\r", b"")
        if rx.search(chunk):
            return
        rem = deadline - time.monotonic()
        if rem <= 0:
            tail = chunk[-1200:].decode("utf-8", errors="replace")
            raise TimeoutError(f"Timed out waiting for {rx.pattern!r}. Tail:\n{tail}")
        ready, _, _ = select.select([master], [], [], rem)
        if ready:
            data = os.read(master, 8192)
            if not data:
                raise RuntimeError("QEMU exited unexpectedly")
            transcript.extend(data)
            start = max(0, start - bound_transcript(transcript))
            logf.write(data)
            logf.flush()


def main() -> int:
    ap = argparse.ArgumentParser(description="Keep disposable QNX 8.0 QEMU session live on serial TCP")
    ap.add_argument("--port", type=port_number, default=9101)
    ap.add_argument("--tcp-port", type=port_number, default=9100)
    ap.add_argument("--qconn-port", type=port_number, default=8000)
    args = ap.parse_args()

    for name in ("ifs.bin", "disk-qemu", "disk-qemu.vmdk"):
        if not (IMG_OUT / name).exists():
            print(f"Missing {IMG_OUT / name}; run ./scripts/build-qnx.sh first", file=sys.stderr, flush=True)
            return 1

    run_dir = ROOT / ".run"
    run_dir.mkdir(parents=True, exist_ok=True)
    log_path = run_dir / "live-qemu.console"

    stop_requested = False

    def handle_sig(_signum: int, _frame) -> None:
        nonlocal stop_requested
        if stop_requested:
            return
        stop_requested = True
        raise _StopRequested()

    signal.signal(signal.SIGINT, handle_sig)
    signal.signal(signal.SIGTERM, handle_sig)

    proc: subprocess.Popen[bytes] | None = None
    master = -1
    slave = -1
    logf = None
    boot_dir = Path(tempfile.mkdtemp(prefix="live-boot-", dir=run_dir))

    try:
        for name in ("ifs.bin", "disk-qemu", "disk-qemu.vmdk"):
            shutil.copy2(IMG_OUT / name, boot_dir / name)

        master, slave = pty.openpty()
        tty.setraw(slave)
        logf = log_path.open("wb")
        proc = subprocess.Popen(
            qemu_command(args.port, args.tcp_port, args.qconn_port),
            cwd=boot_dir,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
        )
        os.close(slave)
        slave = -1

        transcript = bytearray()
        wait_for(master, transcript, logf, BOOT_RE, timeout=150.0)
        os.write(master, b"\r")
        wait_for(master, transcript, logf, PROMPT_RE, timeout=30.0)

        start = len(transcript)
        os.write(master, b"/proc/boot/aegis-guardian --serial /dev/ser2 &\r")
        wait_for(master, transcript, logf, GUARDIAN_RE, timeout=30.0, start=start)

        print(f"AEGIS_QEMU_LIVE port={args.port}", flush=True)

        # Keep draining guest serial console while bridge communicates over TCP socket
        while not stop_requested and proc.poll() is None:
            ready, _, _ = select.select([master], [], [], 0.25)
            if ready:
                try:
                    data = os.read(master, 8192)
                except OSError:
                    break
                if not data:
                    break
                logf.write(data)
                logf.flush()
    except _StopRequested:
        pass
    finally:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if proc is not None and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=0.1)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait()
        if slave >= 0:
            try:
                os.close(slave)
            except OSError:
                pass
        if master >= 0:
            try:
                os.close(master)
            except OSError:
                pass
        if logf is not None:
            logf.close()
        shutil.rmtree(boot_dir, ignore_errors=True)

    return 0


if __name__ == "__main__":
    sys.exit(main())
