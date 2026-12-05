# AGENTS.md — AegisQNX Engineering & Anti-Facade Rules

## Project Overview
AegisQNX (`/home/paul/.t3/scratch/2026-11-28-role-mission-you-are-my-f69945f6/aegis-qnx`) is an attachable **QNX 8.0 Microkernel IPC & Kernel-Trace Debugger ("Wireshark for QNX 8.0")** paired with a **Live 2D/3D 5-ECU Autonomous EV Simulation** (`aegis-brake`, `aegis-motor`, `aegis-lidar`, `aegis-planner`, `aegis-infotainment`, supervised by `aegis-guardian`, contrasted against monolithic `aegis-mono`).

## Toolchain & Paths
- **QNX SDP 8.0:** `source "$HOME/qnx800/qnxsdp-env.sh"`
  - Verified host compilers: `qcc -Vgcc_ntox86_64` (QEMU) and `qcc -Vgcc_ntoaarch64le` (Raspberry Pi 5)
  - Policy tools: `secpolcompile`, `mkqnximage --secpol=secure`, `traceprinter`
  - Verified host environment findings: `sched_aps` / `sys/sched_aps.h` are absent from the free QNX Everywhere SDP 8.0 installation; CPU policing uses native POSIX/QNX **`SCHED_SPORADIC`** + `_NTO_CHF_FIXED_PRIORITY`. Never claim `sched_aps` is active.
- **Node & Python:** `/home/paul/.local/share/mise/installs/node/latest/bin/{node,npm,npx}` and `/usr/bin/python3`
- **Chromium SwiftShader Flags:** `--headless=new --no-sandbox --use-gl=angle --use-angle=swiftshader --enable-webgl --ignore-gpu-blocklist`

## Repository Map
```text
aegis-qnx/
├── qnx/              # C11 QNX 8.0 binaries + qnx/aegis.secpol (compiled immutably into IFS)
├── bin/              # Standalone `qnxshark` CLI (inspect, convert, attach, diagnose)
├── tools/wireshark/  # `qnx_ipc.lua` dissector + `qnxshark_extcap.py` live extcap plugin
├── shared/           # Shared ESM/TS `.kev` parser, `.pcapng` codec, 2D EV physics, AI forensics
├── server/           # Node HTTP/WS bridge + QnxTargetConnector (QEMU, TCP, qconn, ssh_tracelogger)
├── client/           # React 19 + Three.js docked cockpit & Wireshark-grade trace workbench
├── codelab/          # Official qnx/codelabs markdown tutorial
├── docs/             # Static GitHub Pages build (interactive demo + standalone HTML codelab)
├── captures/         # Untruncated QNX 8.0 QEMU .jsonl & .kev captures + SHA256SUMS
├── scripts/          # Build, QEMU capture, round-trip/extcap/CLI/AI tests, Chromium QA & video
└── assets/           # Verified hero screenshots, Devpost gallery, animated GIF & 1080p MP4
```

## Mandatory Build & Verification Gates
- `source "$HOME/qnx800/qnxsdp-env.sh" && ./scripts/build-qnx.sh --check-aarch64`
- `/usr/bin/python3 scripts/spike-verify.py` (when C11/policy/image changes)
- `(cd captures && sha256sum -c SHA256SUMS)`
- `npm run typecheck && npm run build && npm run build:pages`
- `node scripts/test-trace-roundtrip.mjs`
- `node scripts/test-wireshark-extcap.mjs`
- `node scripts/test-qnxshark-cli.mjs`
- `node scripts/test-ai-forensics.mjs`
- `node scripts/verify-stage2.mjs`
- `node scripts/capture-assets.mjs`

## Guardrails
1. **Strict Scope:** Edit ONLY inside `aegis-qnx/`. NEVER modify parent SecPolForge files.
2. **Section 4.6(i) Compliance:** NEVER compare QNX vs Linux/other OSes or publish raw OS performance benchmarks.
3. **Zero Automaker Trademarks:** Never mention trademarked consumer EV or robotaxi brand/model names anywhere in code, assets, captions, or docs.
4. **Zero Facades:** Track every remaining gap in `FACADE_AUDIT.md` and close each item only with executed command proof.
5. **Disposable QEMU & Clean Processes:** Never mutate golden images in place; clean up any stray QEMU/bridge/Chromium processes using bracket-quoted `pkill -f "[q]emu"`.
