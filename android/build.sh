#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 unkernel contributors
# Android assets, independent of the Debian ABI 2 kernel and image.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
"$root/android/prepare.sh"
source_dir=$root/vendor/android-src
export KW_BUILD=${KW_ANDROID_BUILD:-$root/vendor/android-build}
export KW_RELEASE=1
export KW_EROFS_COMPRESS=${KW_EROFS_COMPRESS:-zstd,level=15}
cd "$source_dir"
case "${1:-all}" in
kernel)
  export KW_EXTRA_CONFIG=android.config
  for step in kernel smp datadisk base; do kernel/build.sh "$step"; done
  ;;
gl) gl/wasm/build.sh ;;
image)
  # Android partitions and SELinux labels need real Linux mounts and root.
  zig=${ZIG:-$(command -v zig)}
  if [ "$(id -u)" = 0 ]; then
    ZIG="$zig" guest/build.sh distro android
  else
    sudo --preserve-env=PATH,KW_BUILD,KW_RELEASE,KW_ANDROID_KEY,KW_ANDROID_KEY_PASS,KW_ANDROID_OUT,KW_ANDROID_INPUTS,KW_EROFS_COMPRESS,JOBS env ZIG="$zig" guest/build.sh distro android
  fi
  ;;
all)
  "$root/android/build.sh" kernel
  "$root/android/build.sh" gl
  "$root/android/build.sh" image
  ;;
*) echo "usage: android/build.sh [all|kernel|gl|image]" >&2; exit 2 ;;
esac
