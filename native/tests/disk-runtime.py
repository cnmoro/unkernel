#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Check native sparse growth, no-shrink and exclusive ownership on a temporary file."""
import os
from pathlib import Path
import subprocess
import tempfile

runtime = os.environ['NATIVE_EXE']
with tempfile.TemporaryDirectory(prefix='unkernel-disk-') as directory:
    disk = Path(directory) / 'disco-início.img'
    with disk.open('wb') as file:
        file.write(b'native-disk-marker'.ljust(512, b'\0'))
    command = [runtime, '--grow-disk', str(disk), '--size-gib']
    subprocess.run(command + ['64'], check=True)
    assert disk.stat().st_size == 64 * 1024**3
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        size = kernel.GetCompressedFileSizeW
        size.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
        size.restype = wintypes.DWORD
        high = wintypes.DWORD()
        allocated = size(str(disk), ctypes.byref(high)) + (high.value << 32)
    else:
        allocated = disk.stat().st_blocks * 512
    assert allocated < 1024**2, f'Empty space was allocated eagerly: {allocated}'
    assert subprocess.run(command + ['32'], capture_output=True).returncode != 0
    assert disk.stat().st_size == 64 * 1024**3
    with disk.open('r+b') as owner:
        if os.name == 'posix':
            import fcntl
            fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert subprocess.run(command + ['65'], capture_output=True).returncode != 0
        assert disk.stat().st_size == 64 * 1024**3
        assert owner.read(18) == b'native-disk-marker'
    subprocess.run(command + ['65'], check=True)
    assert disk.stat().st_size == 65 * 1024**3
print('NATIVE_SPARSE_GROW_LOCK_PASS')
