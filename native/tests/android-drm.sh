#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
: "${NATIVE_EXE:=$root/vendor/build/native/host-android/unkernel-native-android}"
: "${NATIVE_INITRD:=$root/vendor/android-build/initramfs/base.cpio}"
: "${NATIVE_DRM_HEADERS:=$root/vendor/src/android-native-linux/include/uapi}"
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
mkdir -p "$temp/root/usr/bin"
"${ZIG:-zig}" cc -target aarch64-linux-musl -O2 -static -idirafter "$NATIVE_DRM_HEADERS" "$root/native/tests/android-drm.c" -o "$temp/root/usr/bin/native-drm"
python3 "$root/guest/tools/mkcpio.py" "$temp/root" "$temp/test.cpio"
cat "$NATIVE_INITRD" "$temp/test.cpio" > "$temp/base.cpio"
"$NATIVE_EXE" --initrd "$temp/base.cpio" --memory 1024 --cpus "${NATIVE_CPUS:-1}" --append 'console=hvc0 kw.smp=boot rdinit=/usr/bin/native-drm' --timeout 90 | tee "$temp/log"
grep -q NATIVE_ANDROID_RENDER_NODE_DUMB_PASS "$temp/log"
