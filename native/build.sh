#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${KW_NATIVE_BUILD:-"$root/vendor/build/native"}
src=${KW_NATIVE_WABT:-"$root/vendor/src/wabt-native"}
revision=ad75c5edcdff96d73c245b57fbc07607aaca9f95
kernel=${KW_NATIVE_KERNEL:-"$root/vendor/build/kernel/vmlinux"}
jobs=${JOBS:-4}
if [[ ! -f "$kernel" ]]; then
    echo "Set KW_NATIVE_KERNEL to the unlowered UP kernel (vmlinux, Memory64)." >&2
    exit 1
fi
if [[ ! -d "$src/.git" ]]; then
    git clone --depth 1 --branch 1.0.39 https://github.com/WebAssembly/wabt.git "$src"
fi
[[ $(git -C "$src" rev-parse HEAD) == "$revision" ]] || { echo "Unexpected WABT revision" >&2; exit 1; }
cmake -S "$src" -B "$out/wabt" -DBUILD_TESTS=OFF -DBUILD_TOOLS=ON -DCMAKE_BUILD_TYPE=Release
cmake --build "$out/wabt" --target wasm2c wasm-objdump -j "$jobs"
stamp=$(shasum -a 256 "$kernel" | cut -d ' ' -f 1)
if [[ ! -f "$out/generated/input.sha256" ]] || [[ $(cat "$out/generated/input.sha256") != "$stamp" ]]; then
    temp=$(mktemp -d "$out/generated.XXXXXXXX")
    trap 'rm -rf "$temp"' EXIT
    "$out/wabt/wasm2c" --enable-memory64 --module-name=kernel --num-outputs=16 "$kernel" -o "$temp/kernel.c"
    printf '%s\n' "$stamp" > "$temp/input.sha256"
    mkdir -p "$out/generated"
    # Only replace generated outputs after conversion succeeds.
    cp "$temp"/* "$out/generated/"
    rm -rf "$temp"
    trap - EXIT
fi
[[ ${KW_NATIVE_GENERATE_ONLY:-0} == 1 ]] && exit 0
cmake -S "$root/native" -B "$out/host" -DWABT_ROOT="$src" -DKERNEL_C_DIR="$out/generated" -DCMAKE_BUILD_TYPE=Release
cmake --build "$out/host" -j "$jobs"
echo "Built $out/host/unkernel-native"
