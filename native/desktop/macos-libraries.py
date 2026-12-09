#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Bundle a native runtime's non-system dylibs on the Mac that built it."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys


def run(*args):
    return subprocess.check_output(args, text=True)


def bundle(directory, qemu=False):
    if sys.platform != 'darwin':
        raise RuntimeError('macOS library bundling must run on macOS')
    directory = Path(directory).resolve()
    pending = list(directory.glob('*.dylib')) + (list(directory.glob('qemu-system-*')) + list(directory.glob('qemu-img')) if qemu else list(directory.glob('unkernel-native*')))
    hashes = {p.name: hashlib.sha256(p.read_bytes()).digest() for p in pending}
    seen = set()
    while pending:
        binary = pending.pop()
        if binary in seen:
            continue
        seen.add(binary)
        for line in run('otool', '-L', str(binary)).splitlines()[1:]:
            dependency = line.strip().split(' (compatibility version', 1)[0]
            if dependency.startswith(('/System/Library/', '/usr/lib/')):
                continue
            name = Path(dependency).name
            destination = directory / name
            # A dylib lists its own install name as its first entry.
            if name == binary.name:
                continue
            if dependency.startswith('/'):
                source = Path(dependency)
                if destination.exists():
                    if hashlib.sha256(source.read_bytes()).digest() != hashes[name]:
                        raise RuntimeError(f'Conflicting libraries named {name}')
                else:
                    shutil.copy2(source.resolve(), destination)
                    hashes[name] = hashlib.sha256(destination.read_bytes()).digest()
            elif not destination.exists():
                raise RuntimeError(f'Unresolved bundled dependency {dependency} in {binary}')
            pending.append(destination)
            run('install_name_tool', '-change', dependency, '@loader_path/' + name, str(binary))
        if binary.suffix == '.dylib':
            run('install_name_tool', '-id', '@loader_path/' + binary.name, str(binary))
    entitlements = directory / 'native-entitlements.plist'
    entitlements.write_text('''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>''')
    if qemu:
        entitlements.write_text(entitlements.read_text().replace('</dict>', '<key>com.apple.security.hypervisor</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/></dict>'))
    for binary in sorted(seen):
        run('codesign', '--force', '--sign', '-', '--entitlements', str(entitlements), str(binary))
        run('codesign', '--verify', '--strict', str(binary))


if __name__ == '__main__':
    bundle(sys.argv[1], '--qemu' in sys.argv[2:])
