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
# Android init rejects group/world-writable configuration files. Do not inherit
# a developer's permissive umask into the root-owned initramfs overlay.
chmod -R go-w "$temp/root"
python3 "$root/guest/tools/mkcpio.py" "$temp/root" "$temp/overlay.cpio"
cat "$base" "$temp/overlay.cpio" > "$temp/base.cpio"
mv "$temp/base.cpio" "$out"
echo "$out"
