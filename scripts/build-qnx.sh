#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v qcc >/dev/null 2>&1 || ! command -v mkqnximage >/dev/null 2>&1; then
  source "$HOME/qnx800/qnxsdp-env.sh"
fi

# 1. Compile all 7 C11 binaries for x86_64 QEMU (-Wall -Wextra -Werror)
make -C "$ROOT/qnx" -B VARIANT=gcc_ntox86_64 OUT="$ROOT/.run/bin"

# 2. Cross-compile check for Raspberry Pi 5 aarch64le (-Wall -Wextra -Werror)
if [[ "${1:-}" == "--check-aarch64" ]] || qcc -V 2>&1 | grep -q "gcc_ntoaarch64le"; then
  make -C "$ROOT/qnx" -B VARIANT=gcc_ntoaarch64le OUT="$ROOT/.run/bin-aarch64le"
  echo "Verified dual-target cross-compile (x86_64 + aarch64le)"
fi

# 3. Validate and build QEMU image with compiled immutable QNX Security Policy
secpolcompile -o "$ROOT/.run/aegis-secpol.bin" "$ROOT/qnx/aegis.secpol"

IMG_DIR="$ROOT/.run/image"
mkdir -p "$IMG_DIR/local/snippets"
cd "$IMG_DIR"
cat > local/snippets/ifs_files.custom <<EOF
[perms=0555] aegis-lidar=$ROOT/.run/bin/aegis-lidar
[perms=0555] aegis-motor=$ROOT/.run/bin/aegis-motor
[perms=0555] aegis-brake=$ROOT/.run/bin/aegis-brake
[perms=0555] aegis-planner=$ROOT/.run/bin/aegis-planner
[perms=0555] aegis-infotainment=$ROOT/.run/bin/aegis-infotainment
[perms=0555] aegis-mono=$ROOT/.run/bin/aegis-mono
[perms=0555] aegis-guardian=$ROOT/.run/bin/aegis-guardian
EOF

rm -rf "$IMG_DIR/output"
mkqnximage --type=qemu --arch=x86_64 --secpol=secure \
  --policy="$ROOT/qnx/aegis.secpol" --ssh-ident=none \
  --sshd-pregen=no --graphics=no --cpu=1 --ram=512M \
  --hostname=aegis-qnx --noprompt --force

grep -q "procnto-smp-instr" "$IMG_DIR/output/build/ifs.build" || { echo "Missing procnto-smp-instr in ifs.build" >&2; exit 1; }
grep -q "secpol.bin" "$IMG_DIR/output/build/ifs.build" || { echo "Missing secpol.bin in ifs.build" >&2; exit 1; }
grep -q "tracelogger" "$IMG_DIR/output/build/system.build" || { echo "Missing tracelogger in system.build" >&2; exit 1; }
grep -q "qconn" "$IMG_DIR/output/build/startup.sh" || { echo "Missing qconn in startup.sh" >&2; exit 1; }

echo "Built AegisQNX instrumented + immutable-secpol image at $IMG_DIR/output"
