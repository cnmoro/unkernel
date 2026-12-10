// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {join, resolve} from 'node:path';
import {NativeMachine} from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const memoryMiB = Number(process.env.NATIVE_TEST_MEMORY ?? 32768);
for (const zramMiB of [undefined, Math.min(8192, memoryMiB), 0]) {
    const vm = await NativeMachine.start({
        executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host/unkernel-native'),
        initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio'),
        distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
        memoryMiB, zramMiB, timeout: 120,
        onConsole: text => process.stdout.write(text), onLog: text => process.stderr.write(text),
    });
    try {
        await vm.ready();
        const result = await vm.exec('/bin/sh', ['-ec', `
systemctl is-active kw-zram.service
cat /sys/block/zram0/disksize
awk '/^MemTotal:/ {print int($2 / 2048)}' /proc/meminfo
cat /proc/swaps
`], {user: 'root'});
        assert.equal(result.exitCode, 0, result.stderr);
        const lines = result.stdout.trim().split('\n');
        assert.equal(lines[0], 'active');
        assert.equal(Number(lines[1]), (zramMiB ?? Number(lines[2])) * 1048576);
        assert.equal(result.stdout.includes('/dev/zram0'), zramMiB !== 0);
        if (zramMiB === undefined) {
            const shared = await vm.mount(join(root, 'native/tests'), true);
            const compiled = await vm.exec('/usr/bin/cc', ['-O2', `${shared}/zram-pages.c`, '-o', '/tmp/zram-pages'], {user: 'root'});
            assert.equal(compiled.exitCode, 0, compiled.stderr);
            const pages = await vm.exec('/tmp/zram-pages', [], {user: 'root', timeout: 60000});
            assert.equal(pages.exitCode, 0, pages.stderr); assert.match(pages.stdout, /NATIVE_ZRAM_PAGES_PASS/);
            console.log(pages.stdout.trim());
        }
        assert.equal(await vm.shutdown(), 0);
        console.log('NATIVE_ZRAM_CONFIG_PASS', {memoryMiB, zramMiB: zramMiB ?? 'auto', bytes: lines[1]});
    } finally {
        if (vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    }
}
