#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""Fetch the pinned Windows build linked from qemu.org; extract, never install."""
import hashlib, pathlib, subprocess, sys, urllib.request
root=pathlib.Path(sys.argv[1]).resolve(); root.mkdir(parents=True,exist_ok=True)
installer=root/'qemu-installer.exe'
url='https://qemu.weilnetz.de/w64/2026/qemu-w64-setup-20260811.exe'
expected='5bcf9eed634e8575a37b74f445af41a2fe4106da512d0c30c368301d4c105037fdfab40a5287367a28a957624cddebbc8c07e16c88ab6634f554cdf3d16bf543'
if not installer.exists(): urllib.request.urlretrieve(url,installer)
with installer.open('rb') as f:
    if hashlib.file_digest(f,'sha512').hexdigest()!=expected: raise RuntimeError('QEMU download checksum mismatch')
subprocess.run(['7z','x','-y','-o'+str(root/'runtime'),str(installer)],check=True)
(root/'SOURCE.txt').write_text('QEMU Windows build: '+url+'\nSHA512: '+expected+'\nVersion: 11.1.0\nBuild/source repository: https://github.com/stweil/qemu\nUpstream source: https://download.qemu.org/qemu-11.1.0.tar.xz\n')
