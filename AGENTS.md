# AGENTS.md — AegisQNX Engineering Rules

## Project Overview
AegisQNX is a split-screen autonomous driving fault-isolation cockpit running real C11 QNX 8.0 microkernel processes inside QEMU x86-64 (`aegis-lidar`, `aegis-brake`, `aegis-planner`, `aegis-infotainment`, `aegis-guardian`, `aegis-mono`) connected to a host 3D FSD-style WebGL telemetry UI.

## Repo Layout
```text
aegis-qnx/
├── qnx/                  # C11 QNX 8.0 resource managers, guardian, planner, infotainment, mono baseline
├── scripts/              # SDK/QEMU build, boot, 5-scenario spike verification & asset capture
├── captures/             # Real SHA-256-verified JSONL sessions from QNX 8.0 QEMU (5 scenarios)
├── assets/               # Hero screenshots and animated demo GIF/MP4 captured from rendered app
├── server/               # Thin host WebSocket-to-QEMU bridge + ISO 26262 audit bundle endpoint
├── client/               # Vite/React/Three.js FSD-inspired split-screen cockpit
├── README.md             # Repository landing page
├── DEVPOST_SUBMISSION.md # Devpost submission + AI disclosure + Section 4.6(i) compliance statement
├── DEMO_SCRIPT.md        # Timed <2:45 video & live demo choreography + judge Q&A
├── PRD.md                # Product specification
├── AGENTS.md             # Agent rules
├── DESIGN_TOKENS.md      # Locked visual system tokens
└── SPIKE_LOG.md          # Verbatim QNX 8.0 build, pidin/abilities, slog2info & QEMU verification logs
```

## Build & Verification Commands
- **Compile QNX C11 target binaries:**
  `source ~/qnx800/qnxsdp-env.sh && make -C qnx OUT="$PWD/.run/bin"`
- **Build disposable QNX 8.0 QEMU image:**
  `./scripts/build-qnx.sh`
- **Run 5-scenario live QEMU verification & capture:**
  `/usr/bin/python3 scripts/spike-verify.py`
- **Type-check & build cockpit + verify end-to-end live bridge:**
  `npm run typecheck && npm run build && node scripts/verify-stage2.mjs`

## Coding & Operational Guardrails
1. **Host Python / Node paths:** Run `/usr/bin/python3` and `/home/paul/.local/share/mise/installs/node/latest/bin/node` directly (avoid mise shim prompts).
2. **Strict C11 (`-Werror`):** Every file in `qnx/` must compile with `-std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`.
3. **Section 4.6(i) Legal Compliance:** NEVER publish raw QNX OS performance/latency benchmarks or compare QNX against Linux/other OSes. Compare only *Monolithic Single-Process* vs. *QNX Microkernel-Isolated* architectures running our own C11 code.
4. **Zero Fake Telemetry:** Never synthesize QNX PIDs, signal events, or `EPERM` counts. Always stream from real QEMU runs or replay verified `captures/*.jsonl`.
5. **Disposable QEMU Boots:** Never mutate golden images in place; always copy to disposable temp directories.
