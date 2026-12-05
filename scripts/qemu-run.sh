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

cp --reflink=auto "$IMG_OUT/"{ifs.bin,disk-qemu,disk-qemu.vmdk} "$COPY_DIR/"

QEMU_ARGS=()
if command -v qemu-system-x86_64 >/dev/null 2>&1; then
  QEMU_CMD=(qemu-system-x86_64)
else
  RT="$HOME/omarchy-migration-2026-11-30/verification/qnx-runtime-check"
  LOADER="$(cat "$RT/loader.path")"
  QEMU_CMD=(
    "$LOADER" --library-path "$RT/toolchain/usr/lib:$RT/toolchain/lib64"
    "$RT/toolchain/usr/bin/qemu-system-x86_64" -L "$RT/toolchain/usr/share/qemu"
  )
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
  -netdev user,id=n0,hostfwd=tcp:127.0.0.1:9100-:9100 \
  -device virtio-net-pci,netdev=n0 \
  -object rng-random,filename=/dev/urandom,id=rng0 \
  -device virtio-rng-pci,rng=rng0
