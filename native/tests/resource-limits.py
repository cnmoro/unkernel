#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Bounded Linux failure tests; never consume the host's free RAM or disk."""
import os
from pathlib import Path
import resource
import signal
import subprocess
import sys
import tempfile

if sys.platform != 'linux':
    raise SystemExit('Resource-limit fault injection requires Linux')
runtime = os.environ['NATIVE_EXE']


def low_memory():
    resource.setrlimit(resource.RLIMIT_AS, (512 * 1024**2,) * 2)


def no_growth():
    signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
    resource.setrlimit(resource.RLIMIT_FSIZE, (512,) * 2)


with tempfile.TemporaryDirectory(prefix='unkernel-limits-') as directory:
    disk = Path(directory) / 'data.img'
    original = b'keep-existing-disk'.ljust(512, b'\0')
    disk.write_bytes(original)
    denied = subprocess.run([runtime, '--disk', str(disk), '--memory', '32768', '--no-jit'],
                            preexec_fn=low_memory, capture_output=True, timeout=30)
    assert denied.returncode == 255, denied.stderr
    assert b'cannot allocate guest memory' in denied.stderr, denied.stderr
    assert disk.read_bytes() == original
    failed = subprocess.run([runtime, '--grow-disk', str(disk), '--size-gib', '4'],
                            preexec_fn=no_growth, capture_output=True, timeout=30)
    assert failed.returncode != 0, failed.stderr
    assert disk.read_bytes() == original
    # Both failed operations must release the disk lock; sparse growth allocates
    # no large data extent and is confined to this disposable file.
    subprocess.run([runtime, '--grow-disk', str(disk), '--size-gib', '4'], check=True, timeout=30)
    assert disk.stat().st_size == 4 * 1024**3
    with disk.open('rb') as stream:
        assert stream.read(512) == original
print('NATIVE_RESOURCE_FAILURE_PRESERVES_DISK_PASS')
