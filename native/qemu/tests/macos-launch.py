# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Install the delivered DMG and launch through LaunchServices, without a debugger.

Run only on a disposable macOS CI host; never replace an existing installation.
Checking codesign alone does not exercise dyld library validation at launch.
"""
import json
import os
from pathlib import Path
import plistlib
import signal
import subprocess
import sys
import tempfile
import time
import shutil


def run(*args):
    return subprocess.check_output(args)


assert sys.platform == 'darwin' and os.environ.get('GITHUB_ACTIONS') == 'true'
app = Path('/Applications/Unkernel Desktop.app')
assert not app.exists(), 'Refusing to replace an existing installation'
print(run('sw_vers').decode(), flush=True)
pid = None
with tempfile.TemporaryDirectory(prefix='unkernel-launch-') as temporary:
    mount = Path(temporary) / 'volume'
    run('hdiutil', 'attach', str(Path(sys.argv[1]).resolve()), '-readonly', '-nobrowse', '-mountpoint', str(mount))
    try:
        run('ditto', str(mount / app.name), str(app))
    finally:
        run('hdiutil', 'detach', str(mount))
    try:
        run('codesign', '--verify', '--deep', '--strict', str(app))
        # Inspect the actual signed executables, not just the input plist.
        executables = [app / 'Contents/MacOS/unkernel-desktop']
        executables += list((app / 'Contents/Frameworks').glob('*.app/Contents/MacOS/*'))
        for executable in executables:
            entitlements = plistlib.loads(run('codesign', '-d', '--entitlements', ':-', str(executable)))
            assert entitlements.get('com.apple.security.cs.allow-jit') is True, executable
            assert entitlements.get('com.apple.security.cs.disable-library-validation') is True, executable
        qemu = app / 'Contents/Resources/qemu/qemu-system-aarch64'
        assert plistlib.loads(run('codesign', '-d', '--entitlements', ':-', str(qemu))).get('com.apple.security.hypervisor') is True
        # CoreGraphics window metadata needs no Accessibility or Screen Recording
        # permission. Inspect window presence; no screenshot or debug attachment.
        source = Path(temporary) / 'windows.swift'
        source.write_text('''import CoreGraphics
import Foundation
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let data = try JSONSerialization.data(withJSONObject: windows)
FileHandle.standardOutput.write(data)
''')
        probe = Path(temporary) / 'windows'
        run('swiftc', str(source), '-o', str(probe))
        run('open', '-n', str(app))
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            processes = run('ps', '-axo', 'pid=,command=').decode().splitlines()
            matches = [line.split(None, 1)[0] for line in processes
                       if line.strip().endswith(str(executables[0]))]
            if matches:
                pid = int(matches[0])
                windows = json.loads(run(str(probe)))
                if any(w.get('kCGWindowOwnerPID') == pid and w.get('kCGWindowLayer') == 0
                       and w.get('kCGWindowBounds', {}).get('Width', 0) > 300 for w in windows):
                    time.sleep(10)
                    os.kill(pid, 0)
                    print('MACOS_INSTALLED_LAUNCHSERVICES_WINDOW_PASS', flush=True)
                    break
            time.sleep(1)
        else:
            raise RuntimeError('Installed application did not display a window after normal launch')
    finally:
        if pid:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        shutil.rmtree(app)
