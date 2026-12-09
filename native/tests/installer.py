#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Windows CI: install/uninstall a fixture and verify untracked files survive."""
import os
from pathlib import Path
import subprocess
import tempfile
import time
import winreg

if os.name != 'nt':
    raise RuntimeError('Run this test on Windows')
installer = os.environ['NATIVE_INSTALLER']
with tempfile.TemporaryDirectory(prefix='unkernel-installer-') as directory:
    destination = Path(directory) / 'Application'
    subprocess.run([installer, '/S', '/D=' + str(destination)], check=True)
    assert (destination / 'unkernel-desktop.exe').is_file()
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Microsoft\Windows\CurrentVersion\Uninstall\UnkernelDesktop', 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as key:
        assert str(destination) in winreg.QueryValueEx(key, 'UninstallString')[0]
    (destination / 'unkernel-native-data.img').write_bytes(b'preserve-user-data')
    personal = destination / 'my-files'
    personal.mkdir()
    (personal / 'keep.txt').write_text('preserve-user-files')
    subprocess.run([str(destination / 'Uninstall.exe'), '/S'], check=True)
    # NSIS launches a temporary copy to be able to remove its own executable.
    for attempt in range(100):
        if not (destination / 'Uninstall.exe').exists():
            break
        time.sleep(.1)
    assert not (destination / 'unkernel-desktop.exe').exists()
    assert not (destination / 'Uninstall.exe').exists()
    assert (destination / 'unkernel-native-data.img').read_bytes() == b'preserve-user-data'
    assert (personal / 'keep.txt').read_text() == 'preserve-user-files'
print('WINDOWS_INSTALL_UNINSTALL_PRESERVE_PASS')
