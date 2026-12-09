#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
: "${NATIVE_EXE:=$root/vendor/build/native/host/unkernel-native}"
: "${NATIVE_INITRD:=$root/vendor/build/initramfs/base-test.cpio}"
: "${NATIVE_MEMORY_MIB:=8192}"
: "${NATIVE_TOUCH_GIB:=5}"
: "${NATIVE_BOUNDARY_GIB:=4}"
for value in "$NATIVE_MEMORY_MIB" "$NATIVE_TOUCH_GIB" "$NATIVE_BOUNDARY_GIB"; do
    [[ "$value" =~ ^[0-9]+$ ]] || { echo 'Memory settings must be integers' >&2; exit 1; }
done
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
mkdir -p "$temp/root/usr/bin"
zig cc -target aarch64-linux-musl -O2 -static -DTOUCH_GIB="$NATIVE_TOUCH_GIB" -DBOUNDARY_GIB="$NATIVE_BOUNDARY_GIB" \
    "$root/native/tests/high-memory.c" -o "$temp/root/usr/bin/native-high-memory"
python3 "$root/guest/tools/mkcpio.py" "$temp/root" "$temp/test.cpio"
cat "$NATIVE_INITRD" "$temp/test.cpio" > "$temp/initrd.cpio"
args=()
[[ ${NATIVE_JIT:-0} == 1 ]] && args+=(--jit)
[[ -n ${NATIVE_CPUS:-} ]] && args+=(--cpus "$NATIVE_CPUS")
"$NATIVE_EXE" --memory "$NATIVE_MEMORY_MIB" --initrd "$temp/initrd.cpio" \
    --append 'console=hvc0 rdinit=/usr/bin/native-high-memory' --timeout 180 "${args[@]}" | tee "$temp/output"
grep -q "NATIVE_HIGH_MEMORY_PASS: touched and verified $NATIVE_TOUCH_GIB GiB, .* physical pages above $NATIVE_BOUNDARY_GIB GiB" "$temp/output"
