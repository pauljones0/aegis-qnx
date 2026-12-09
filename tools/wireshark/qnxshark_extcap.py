#!/usr/bin/env python3
"""
Wireshark Extcap plugin for QNX 8.0 Microkernel & IPC Traces (AegisQNX).
Install into Wireshark's extcap directory (e.g. ~/.config/wireshark/extcap/)
alongside tools/wireshark/qnx_ipc.lua to capture/stream .kev and live target
IPC telemetry directly inside desktop Wireshark.
"""

import argparse
import collections
import ipaddress
import os
import re
import shutil
import signal
import subprocess
import sys
import threading

SCRIPT_DIR = os.path.dirname(os.path.realpath(__file__))
REPO_ROOT = os.path.realpath(os.environ.get("AEGIS_QNX_ROOT") or os.path.join(SCRIPT_DIR, "..", ".."))
QNXSHARK_BIN = os.path.join(REPO_ROOT, "bin", "qnxshark.mjs")
DEFAULT_KEV = os.path.join(REPO_ROOT, "captures", "chaos_storm.kev")


def find_node():
    for cand in [
        shutil.which("node"),
        os.path.expanduser("~/.local/share/mise/installs/node/latest/bin/node"),
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]:
        if cand and os.path.exists(cand):
            return cand
    raise RuntimeError("Node.js runtime not found for qnxshark extcap")


def print_interfaces():
    print("extcap {version=1.0.0}{help=https://github.com/pauljones0/aegis-qnx}")
    print("interface {value=qnxshark}{display=QNX 8.0 Kernel & IPC Trace (AegisQNX)}")


def print_dlts(interface_name):
    if interface_name != "qnxshark":
        sys.stderr.write(f"Unknown interface: {interface_name}\n")
        sys.exit(1)
    print("dlt {number=147}{name=USER0}{display=AegisQNX LINKTYPE_USER0 (AQNX / .kev)}")


def print_config():
    print("arg {number=0}{call=--source}{display=Trace Source}{type=selector}{default=file}")
    print("value {arg=0}{value=file}{display=Local QNX .kev Capture File}{default=true}")
    print("value {arg=0}{value=guardian}{display=Live QNX Guardian (TCP/Serial)}{default=false}")
    print("value {arg=0}{value=ssh}{display=Remote QNX Target via SSH tracelogger}{default=false}")
    print(f"arg {{number=1}}{{call=--kev-file}}{{display=.kev Trace File}}{{type=fileselect}}{{default={DEFAULT_KEV}}}")
    print("arg {number=2}{call=--host}{display=QNX Target Host}{type=string}{default=127.0.0.1}")
    print("arg {number=3}{call=--port}{display=Target Port}{type=integer}{range=1,65535}{default=9101}")
    print("arg {number=4}{call=--seconds}{display=Capture Seconds (Live)}{type=integer}{range=1,30}{default=2}")
    print("arg {number=5}{call=--filter}{display=Pre-Filter Expression}{type=string}{default=}")


def validate_target(args):
    host = args.host.strip()
    args.host = host
    if not host or len(host) > 253 or host.startswith("-") or any(ord(c) < 32 or ord(c) == 127 or c.isspace() for c in host):
        raise ValueError("Invalid target host")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        if re.fullmatch(r"[A-Za-z0-9.-]+", host) is None:
            raise ValueError("Invalid target host") from None
    if not 1 <= args.port <= 65535:
        raise ValueError("Target port must be in 1..65535")
    if not 1 <= args.seconds <= 30:
        raise ValueError("Capture seconds must be in 1..30")
    return host


class CaptureInterrupted(Exception):
    pass


def run_capture(args):
    if not args.fifo:
        sys.stderr.write("Missing --fifo path for --capture\n")
        sys.exit(2)

    node_bin = find_node()
    if args.source == "file":
        kev_file = args.kev_file or DEFAULT_KEV
        cmd = [node_bin, QNXSHARK_BIN, "convert"]
        if args.filter:
            cmd.extend(["--filter", args.filter])
        cmd.extend(["--", kev_file, "-"])
    else:
        host = validate_target(args)
        mode = "ssh" if args.source == "ssh" else "tcp_guardian"
        target = f"[{host}]:{args.port}" if ":" in host else f"{host}:{args.port}"
        cmd = [
            node_bin,
            QNXSHARK_BIN,
            "attach",
            "--mode",
            mode,
            "--seconds",
            str(args.seconds),
            "--out",
            "-",
        ]
        if args.filter:
            cmd.extend(["--filter", args.filter])
        cmd.extend(["--", target])

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdout is not None
    assert proc.stderr is not None
    stderr_parts = collections.deque(maxlen=16)

    def drain_stderr():
        while True:
            chunk = proc.stderr.read(4096)
            if not chunk:
                break
            stderr_parts.append(chunk)

    stderr_thread = threading.Thread(target=drain_stderr, name="qnxshark-stderr", daemon=True)
    stderr_thread.start()
    pipe_closed = False
    interrupted = False

    def handle_signal(signum, _frame):
        if proc.poll() is None:
            proc.terminate()
        raise CaptureInterrupted(signum)

    previous_handlers = {}
    for sig in (signal.SIGINT, signal.SIGTERM):
        previous_handlers[sig] = signal.signal(sig, handle_signal)
    try:
        try:
            with open(args.fifo, "wb") as fifo_out:
                while True:
                    chunk = proc.stdout.read(65536)
                    if not chunk:
                        break
                    fifo_out.write(chunk)
                    fifo_out.flush()
        except BrokenPipeError:
            pipe_closed = True
        except CaptureInterrupted:
            interrupted = True
    finally:
        for sig, handler in previous_handlers.items():
            signal.signal(sig, handler)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        stderr_thread.join(timeout=2)

    stderr_txt = b"".join(stderr_parts).decode("utf-8", errors="replace")
    rc = proc.returncode if proc.returncode is not None else proc.wait()
    if interrupted:
        return
    if pipe_closed and rc in (0, 1, -13, 141, -15, 143):
        return
    if rc not in (0, None, -15, 143):
        sys.stderr.write(stderr_txt or f"qnxshark exited with status {rc}\n")
        sys.exit(128 + abs(rc) if rc < 0 else rc)


def main():
    parser = argparse.ArgumentParser(description="Wireshark Extcap provider for QNX 8.0 AegisQNX traces")
    parser.add_argument("--extcap-interfaces", action="store_true")
    parser.add_argument("--extcap-dlts", action="store_true")
    parser.add_argument("--extcap-config", action="store_true")
    parser.add_argument("--extcap-interface", default="qnxshark")
    parser.add_argument("--extcap-version", default="")
    parser.add_argument("--capture", action="store_true")
    parser.add_argument("--fifo", default="")
    parser.add_argument("--source", default="file", choices=["file", "guardian", "ssh"])
    parser.add_argument("--kev-file", default=DEFAULT_KEV)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9101)
    parser.add_argument("--seconds", type=int, default=2)
    parser.add_argument("--filter", default="")

    args, _ = parser.parse_known_args()

    if args.extcap_interfaces:
        print_interfaces()
        return
    if args.extcap_dlts:
        print_dlts(args.extcap_interface)
        return
    if args.extcap_config:
        print_config()
        return
    if args.capture:
        try:
            run_capture(args)
        except ValueError as exc:
            parser.error(str(exc))
        return

    parser.print_help()


if __name__ == "__main__":
    main()
