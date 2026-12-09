// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Run as the desktop user, using the existing XFCE session bus. This also
// applies to persistent homes whose settings override the image defaults.
export const configureXfce = String.raw`
import json, os, pathlib, subprocess, sys, time
end = time.monotonic() + 30
while time.monotonic() < end:
    for entry in pathlib.Path('/proc').iterdir():
        if not entry.name.isdigit(): continue
        try:
            if (entry / 'comm').read_text().strip() != 'xfwm4': continue
            env = dict(item.split('=', 1) for item in (entry / 'environ').read_bytes().decode().split('\0') if '=' in item)
            if 'DBUS_SESSION_BUS_ADDRESS' not in env: continue
            settings = {'box_move': sys.argv[1], 'box_resize': sys.argv[1], 'use_compositing': 'false'}
            for name, value in settings.items():
                subprocess.run(['/usr/bin/xfconf-query', '-c', 'xfwm4', '-p', '/general/' + name, '-n', '-t', 'bool', '-s', value], env=env, check=True, timeout=10)
            print(json.dumps(settings))
            sys.exit(0)
        except (FileNotFoundError, PermissionError, ProcessLookupError): pass
    time.sleep(.2)
raise RuntimeError('The XFCE session bus did not become ready')
`;

// A service-local bind mount prevents xfdesktop from starting even from a
// previously saved session. The installed binary and saved user settings stay
// intact; the override exists only in /run and is removed for full desktops.
export const prepareBackground = String.raw`
import pathlib, sys
root = pathlib.Path('/run/unkernel-native-desktop')
root.mkdir(exist_ok=True)
wrapper = root / 'xfdesktop'
wrapper.write_text("#!/bin/sh\nexec /usr/bin/xsetroot -solid '#203041'\n")
wrapper.chmod(0o755)
dropin = pathlib.Path('/run/systemd/system/kw-desktop.service.d/native-background.conf')
dropin.parent.mkdir(parents=True, exist_ok=True)
if sys.argv[1] == 'true':
    dropin.write_text('[Service]\nBindReadOnlyPaths=/run/unkernel-native-desktop/xfdesktop:/usr/bin/xfdesktop\n')
else:
    dropin.unlink(missing_ok=True)
`;
