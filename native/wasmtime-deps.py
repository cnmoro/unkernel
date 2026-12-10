#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""Fetch the pinned native JIT library into vendor/, never a system install."""
import hashlib
import json
import pathlib
import sys
import tarfile
import urllib.request
import zipfile
root = pathlib.Path(__file__).resolve().parent.parent
pins = json.loads((root / 'native/wasmtime-pins.json').read_text())
target = sys.argv[1] if len(sys.argv) > 1 else 'x86_64-linux'
entry = pins['targets'][target]
out = root / 'vendor/toolchain' / ('wasmtime-' + target)
cache = root / 'vendor/downloads/native'
cache.mkdir(parents=True, exist_ok=True)
archive = cache / entry['name']
if not archive.exists():
    urllib.request.urlretrieve(f"https://github.com/bytecodealliance/wasmtime/releases/download/v{pins['version']}/{entry['name']}", archive)
if hashlib.sha256(archive.read_bytes()).hexdigest() != entry['sha256']:
    raise SystemExit('Wasmtime checksum mismatch')
out.mkdir(parents=True, exist_ok=True)
if archive.suffix == '.zip':
    with zipfile.ZipFile(archive) as z:
        z.extractall(out)
else:
    with tarfile.open(archive) as t:
        t.extractall(out, filter='data')
print(out / entry['name'].removesuffix('.zip').removesuffix('.tar.xz'))
