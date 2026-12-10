#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${KW_NATIVE_BUILD:-"$root/vendor/build/native"}
src=${KW_NATIVE_WABT:-"$root/vendor/src/wabt-native"}
revision=ad75c5edcdff96d73c245b57fbc07607aaca9f95
jobs=${JOBS:-4}
smp=${KW_NATIVE_SMP:-0}
guest=${KW_NATIVE_GUEST:-debian}
android=0
suffix=
runtime=unkernel-native
kernel_root="$root/vendor/build"
case "$guest" in
    debian) ;;
    android)
        android=1; suffix=-android; runtime=unkernel-native-android
        kernel_root=${KW_NATIVE_ANDROID_BUILD:-"$root/vendor/build/native/android-kernel"}
        ;;
    *) echo 'KW_NATIVE_GUEST must be debian or android' >&2; exit 1 ;;
esac
kernel=${KW_NATIVE_KERNEL:-"$kernel_root/kernel/vmlinux"}
features=(--enable-memory64)
if [[ "$smp" == 1 ]]; then
    suffix+=-smp
    features+=(--enable-threads)
    kernel=${KW_NATIVE_KERNEL:-"$kernel_root/kernel-smp/vmlinux"}
fi
if [[ ! -f "$kernel" ]]; then
    echo "Set KW_NATIVE_KERNEL to the unlowered kernel (vmlinux, Memory64); use KW_NATIVE_SMP=1 for SMP." >&2
    exit 1
fi
if [[ ! -d "$src/.git" ]]; then
    git clone --depth 1 --branch 1.0.39 https://github.com/WebAssembly/wabt.git "$src"
fi
[[ $(git -C "$src" rev-parse HEAD) == "$revision" ]] || { echo "Unexpected WABT revision" >&2; exit 1; }
for patch in "$root/native/patches/"*.patch; do
    if ! git -C "$src" apply --reverse --check "$patch" 2>/dev/null; then
        git -C "$src" apply --check "$patch"
        git -C "$src" apply "$patch"
    fi
done
cmake -S "$src" -B "$out/wabt" -DBUILD_TESTS=OFF -DBUILD_TOOLS=ON -DCMAKE_BUILD_TYPE=Release
cmake --build "$out/wabt" --target wasm2c wasm-objdump -j "$jobs"
generated="$out/generated$suffix"
stamp=$(cat "$kernel" "$root/native/patches/"*.patch "$root/native/memory-limit.c" "$root/native/memory-limit.h" | shasum -a 256 | cut -d ' ' -f 1)
if [[ ! -f "$generated/input.sha256" ]] || [[ $(cat "$generated/input.sha256") != "$stamp" ]]; then
    temp=$(mktemp -d "$out/generated.XXXXXXXX")
    trap 'rm -rf "$temp"' EXIT
    "${HOST_CC:-cc}" -O2 -DNATIVE_MEMORY_LIMIT_TOOL "$root/native/memory-limit.c" -o "$temp/memory-limit"
    "$temp/memory-limit" "$kernel" "$temp/native-kernel.wasm"
    "$out/wabt/wasm2c" "${features[@]}" --module-name=kernel --num-outputs=16 "$temp/native-kernel.wasm" -o "$temp/kernel.c"
    printf '%s\n' "$stamp" > "$temp/input.sha256"
    mkdir -p "$generated"
    # Only replace generated outputs after conversion succeeds.
    for file in "$temp"/kernel*.c "$temp"/kernel*.h "$temp/input.sha256"; do
        target="$generated/$(basename "$file")"
        cmp -s "$file" "$target" || cp "$file" "$target"
    done
    rm -rf "$temp"
    trap - EXIT
fi
[[ ${KW_NATIVE_GENERATE_ONLY:-0} == 1 ]] && exit 0
cmake_flags=()
[[ -n ${KW_NATIVE_CFLAGS:-} ]] && cmake_flags+=("-DCMAKE_C_FLAGS_RELEASE=$KW_NATIVE_CFLAGS")
cmake -S "$root/native" -B "$out/host$suffix" -DWABT_ROOT="$src" -DKERNEL_C_DIR="$generated" -DKW_NATIVE_SMP="$smp" -DKW_NATIVE_ANDROID="$android" -DCMAKE_BUILD_TYPE=Release "${cmake_flags[@]}"
cmake --build "$out/host$suffix" -j "$jobs"
echo "Built $out/host$suffix/$runtime"
