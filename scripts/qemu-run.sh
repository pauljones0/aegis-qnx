#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMG_OUT="$ROOT/.run/image/output"
if [[ ! -f "$IMG_OUT/ifs.bin" ]]; then
  echo "Image missing; run scripts/build-qnx.sh first" >&2
  exit 1
fi

COPY_DIR="$(mktemp -d "$ROOT/.run/boot.XXXXXX")"
cleanup() {
  rm -rf "$COPY_DIR"
}
trap cleanup EXIT

cp "$IMG_OUT/"{ifs.bin,disk-qemu,disk-qemu.vmdk} "$COPY_DIR/"

if [[ -z "${AEGIS_QEMU_RUNTIME_DIR:-}" && -f "$ROOT/.run/qemu.env" ]]; then
  # shellcheck disable=SC1091
  source "$ROOT/.run/qemu.env"
fi

if [[ -n "${AEGIS_QEMU_BIN:-}" ]]; then
  QEMU_CMD=("$AEGIS_QEMU_BIN")
elif command -v qemu-system-x86_64 >/dev/null 2>&1; then
  QEMU_CMD=(qemu-system-x86_64)
elif [[ -n "${AEGIS_QEMU_RUNTIME_DIR:-}" && -f "$AEGIS_QEMU_RUNTIME_DIR/loader.path" ]]; then
  LOADER="$(cat "$AEGIS_QEMU_RUNTIME_DIR/loader.path")"
  QEMU_CMD=(
    "$LOADER" --library-path "$AEGIS_QEMU_RUNTIME_DIR/toolchain/usr/lib:$AEGIS_QEMU_RUNTIME_DIR/toolchain/lib64"
    "$AEGIS_QEMU_RUNTIME_DIR/toolchain/usr/bin/qemu-system-x86_64" -L "$AEGIS_QEMU_RUNTIME_DIR/toolchain/usr/share/qemu"
  )
else
  echo "qemu-system-x86_64 not found in PATH; install QEMU x86-64, set AEGIS_QEMU_BIN, or use Option A Verified Replay (npm start)." >&2
  exit 1
fi

if [[ -r /dev/kvm && -w /dev/kvm ]]; then
  ACCEL=(-enable-kvm -cpu host)
else
  ACCEL=(-accel tcg,thread=single -cpu max)
fi

cd "$COPY_DIR"
exec "${QEMU_CMD[@]}" "${ACCEL[@]}" -smp 1 -m 512 \
  -drive file=disk-qemu.vmdk,format=vmdk,if=ide -snapshot -kernel ifs.bin \
  -display none -monitor none \
  -serial mon:stdio \
  -chardev socket,id=tele,host=127.0.0.1,port=9101,server=on,wait=off \
  -device isa-serial,chardev=tele \
  -netdev user,id=n0,hostfwd=tcp:127.0.0.1:9100-:9100,hostfwd=tcp:127.0.0.1:8000-:8000 \
  -device virtio-net-pci,netdev=n0 \
  -object rng-random,filename=/dev/urandom,id=rng0 \
  -device virtio-rng-pci,rng=rng0
