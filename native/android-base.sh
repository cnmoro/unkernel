#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
base=${1:-"$root/vendor/android-build/initramfs/base.cpio"}
out=${2:-"$root/vendor/build/native/android-base/base.cpio"}
mkdir -p "$(dirname "$out")"
if [[ $(realpath "$base") == $(realpath -m "$out") ]]; then
    echo 'Native Android output must differ from the browser base.' >&2; exit 1
fi
temp=$(mktemp -d "$(dirname "$out")/.android-base.XXXXXX")
trap 'rm -rf "$temp"' EXIT
cp -R "$root/native/android/rootfs" "$temp/root"
image=${KW_NATIVE_ANDROID_DISTRO:-"${KW_ANDROID_BUILD:-$root/vendor/android-build}/android/android.erofs"}
erofs=${KW_NATIVE_EROFS_FSCK:-"${KW_ANDROID_SOURCE:-$root/vendor/android-src}/vendor/toolchain/erofs-utils/bin/fsck.erofs"}
"$erofs" --extract="$temp/vulkan.pastel.so" --path=/vendor/lib64/hw/vulkan.pastel.so --no-preserve-owner "$image" >/dev/null
python3 "$root/native/android/patch-swiftshader.py" "$temp/vulkan.pastel.so" "$temp/root/kw/layer/vendor/lib64/hw/vulkan.pastel.so"
# Android init rejects group/world-writable configuration files. Do not inherit
# a developer's permissive umask into the root-owned initramfs overlay.
chmod -R go-w "$temp/root"
python3 "$root/guest/tools/mkcpio.py" "$temp/root" "$temp/overlay.cpio"
cat "$base" "$temp/overlay.cpio" > "$temp/base.cpio"
mv "$temp/base.cpio" "$out"
echo "$out"
