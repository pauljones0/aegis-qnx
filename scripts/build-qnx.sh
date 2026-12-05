#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v qcc >/dev/null 2>&1 || ! command -v mkqnximage >/dev/null 2>&1; then
  source "$HOME/qnx800/qnxsdp-env.sh"
fi

make -C "$ROOT/qnx" -B OUT="$ROOT/.run/bin"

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
mkqnximage --type=qemu --arch=x86_64 --secpol=no --ssh-ident=none \
  --sshd-pregen=no --graphics=no --cpu=1 --ram=512M \
  --hostname=aegis-qnx --noprompt --force

grep -q "procnto-smp-instr" "$IMG_DIR/output/build/ifs.build" || { echo "Missing procnto-smp-instr in ifs.build" >&2; exit 1; }
grep -q "tracelogger" "$IMG_DIR/output/build/system.build" || { echo "Missing tracelogger in system.build" >&2; exit 1; }
grep -q "qconn" "$IMG_DIR/output/build/startup.sh" || { echo "Missing qconn in startup.sh" >&2; exit 1; }

echo "Built AegisQNX instrumented image at $IMG_DIR/output"
