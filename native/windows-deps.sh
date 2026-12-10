#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
# Download development files and redistributable DLLs, without a system install.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${KW_WINDOWS_DEPS:-"$root/vendor/toolchain/native-windows"}
cache="$root/vendor/downloads/native-windows"
mkdir -p "$out" "$cache"
while read -r checksum name; do
    file="$cache/$name"
    [[ -f "$file" ]] || curl --fail --location --retry 3 "https://repo.msys2.org/mingw/mingw64/$name" -o "$file"
    printf '%s  %s\n' "$checksum" "$file" | sha256sum --check --status
    tar -xf "$file" -C "$out"
done <<'PINS'
f695f6084c516374a483c167407d424acc41b33b4bd22133558e87239f9db058 mingw-w64-x86_64-libslirp-4.9.3-1-any.pkg.tar.zst
1b2ebd8a5f6cd6b6b25d2f90f24fb15d9c7a8edac44229ff1b2b25a8f07e8c31 mingw-w64-x86_64-glib2-2.90.2-1-any.pkg.tar.zst
60211e4d11e0a891f9a55d8bbe8702c4cddace3a68967ac8eb82f1cffdcfca5f mingw-w64-x86_64-pcre2-10.49-2-any.pkg.tar.zst
be68d7f260633284b910c588c6d82ee304a81c8817a686d2cd9df83f872c27af mingw-w64-x86_64-gettext-runtime-1.0-1-any.pkg.tar.zst
50e915aa36fdbe6c84acc8954e939275609ba051cdb4eeeff3884453c28efde0 mingw-w64-x86_64-libiconv-1.19.1-1-any.pkg.tar.zst
PINS
printf 'Windows dependencies: %s\n' "$out/mingw64"
