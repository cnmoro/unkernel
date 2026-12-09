#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
# Build the native software-rendered Android kernel in an isolated worktree.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
android=${KW_ANDROID_SOURCE:-"$root/vendor/android-src"}
base=${KW_ANDROID_KSRC:-"$android/vendor/src/linux-wasm-kernel"}
source_dir=${KW_NATIVE_ANDROID_SOURCE:-"$root/vendor/src/android-native-linux"}
build=${KW_NATIVE_ANDROID_BUILD:-"$root/vendor/build/native/android-kernel"}
if [[ ! -f "$base/arch/wasm/configs/android.config" ]]; then
    echo 'Build the pinned Android kernel first with android/build.sh kernel.' >&2; exit 1
fi
if [[ ! -e "$source_dir/.git" ]]; then
    git -C "$base" worktree add --detach "$source_dir" HEAD
fi
if [[ $(git -C "$base" rev-parse HEAD) != $(git -C "$source_dir" rev-parse HEAD) ]]; then
    echo 'Native Android source revision differs; select a fresh KW_NATIVE_ANDROID_SOURCE.' >&2; exit 1
fi
patch="$root/native/android/drm-software-render.patch"
if ! git -C "$source_dir" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$source_dir" apply --check "$patch"
    git -C "$source_dir" apply "$patch"
fi
# Minigbm uses renderD128 even when virtio only offers 2D. The Android
# kernel permits these per-resource operations on render nodes; upstream
# Linux requires this compatibility patch. The browser kernel is untouched.
for variant in kernel smp; do
    KSRC="$source_dir" KW_BUILD="$build" KW_EXTRA_CONFIG=android.config KW_RELEASE=1 "$android/kernel/build.sh" "$variant"
done
printf 'Native Android kernels: %s/{kernel,kernel-smp}/vmlinux\n' "$build"
