#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 unkernel contributors
# Materialize the pinned Android runtime with our portable-storage adapter.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
source_dir=$root/vendor/android-src
if [ ! -f "$root/android/runtime/js/core/instance.ts" ]; then
  git -C "$root" submodule update --init android/runtime
fi
mkdir -p "$source_dir"
git -C "$root/android/runtime" archive HEAD | tar -x -C "$source_dir"
for patch in "$root"/android/patches/*.patch; do patch -d "$source_dir" -p1 < "$patch"; done
# One implementation and one disk format for both runtimes. Imports bind to
# the Android runtime's block classes after copying.
cp "$root/js/web/folder-disk.ts" "$source_dir/js/web/folder-disk.ts"
sed 's|from "./sdk.ts"|from "../js/core/fs.ts"|' "$root/web/src/shared-folder.ts" > "$source_dir/web/fork-shared-folder.ts"
cp "$root/test/folder-disk.test.ts" "$source_dir/test/folder-disk.test.ts"
git -C "$root/android/runtime" rev-parse HEAD > "$source_dir/.upstream-revision"
echo "Android sources prepared in $source_dir"
