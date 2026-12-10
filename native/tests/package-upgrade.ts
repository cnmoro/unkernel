// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Reuse a disposable disk across two native packages, including installed dpkg state.
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {NativeMachine} from '../machine.ts';

const root = resolve(import.meta.dirname, '../..');
const before = process.env.NATIVE_OLD_RESOURCES;
const after = process.env.NATIVE_NEW_RESOURCES;
assert.ok(before && after, 'Set NATIVE_OLD_RESOURCES and NATIVE_NEW_RESOURCES to the packages’ resources/native directories');
const executable = process.platform === 'win32' ? 'unkernel-native.exe' : 'unkernel-native';
const folder = await mkdtemp(join(tmpdir(), 'native-package-upgrade-'));
const data = join(folder, 'data.img');
let vm: NativeMachine | undefined;
try {
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'native/disk.py'), 'kwsparse', join(before, 'kwdata.kwsparse.gz'), data]);
    for (const [index, assets] of [before, after].entries()) {
        vm = await NativeMachine.start({
            executable: (index ? process.env.NATIVE_NEW_EXE : process.env.NATIVE_OLD_EXE) ?? join(assets, executable),
            initrd: join(assets, 'base.cpio'), distro: join(assets, 'debian.erofs'), data,
            memoryMiB: 2048, timeout: 240, onLog: text => process.stderr.write(text),
        });
        await vm.ready();
        const script = index === 0 ? `
mkdir -p /tmp/probe/DEBIAN /tmp/probe/opt/unkernel-upgrade-probe
printf 'Package: unkernel-upgrade-probe\\nVersion: 1.0\\nArchitecture: all\\nMaintainer: test <test@example.com>\\nDescription: persistent upgrade test\\n' > /tmp/probe/DEBIAN/control
printf 'persist-across-native-refresh\\n' > /tmp/probe/opt/unkernel-upgrade-probe/value
dpkg-deb --build /tmp/probe /tmp/unkernel-upgrade-probe.deb
dpkg --install /tmp/unkernel-upgrade-probe.deb
echo old-package-user-file > /home/user/native-upgrade-file
sync` : `
dpkg-query -W unkernel-upgrade-probe
cat /opt/unkernel-upgrade-probe/value /home/user/native-upgrade-file
systemctl is-active kwtty.service`;
        const result = await vm.exec('/bin/sh', ['-ec', script], {user: 'root', timeout: 60000});
        assert.equal(result.exitCode, 0, result.stdout + result.stderr);
        if (index) {
            assert.match(result.stdout, /unkernel-upgrade-probe\s+1.0/);
            assert.match(result.stdout, /persist-across-native-refresh/);
            assert.match(result.stdout, /old-package-user-file/);
        }
        const desktop = await vm.desktop();
        const reader = desktop.readable.getReader();
        const greeting = await reader.read();
        assert.match(new TextDecoder().decode(greeting.value), /^RFB /);
        reader.releaseLock(); desktop.close();
        const mount = await vm.mount(folder, false);
        const shared = await vm.exec('/bin/sh', ['-ec', `echo upgrade-shared-folder > ${mount}/guest-${index}.txt`]);
        assert.equal(shared.exitCode, 0, shared.stderr);
        assert.equal((await readFile(join(folder, `guest-${index}.txt`), 'utf8')).trim(), 'upgrade-shared-folder');
        assert.equal(await vm.shutdown(), 0); vm = undefined;
        console.log(index ? 'NATIVE_PACKAGE_UPGRADE_PACKAGES_FILES_DESKTOP_FOLDER_PASS' : 'NATIVE_OLD_PACKAGE_DISK_PREPARED');
    }
} finally {
    if (vm && vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    await rm(folder, {recursive: true, force: true});
}
