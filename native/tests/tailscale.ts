// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Opt-in network test: installs Tailscale in a disposable Debian overlay.
// This verifies daemon startup, not authenticated tailnet connectivity.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { NativeMachine } from '../machine.ts';
if (process.env.NATIVE_NETWORK_INSTALL !== '1') throw new Error('Set NATIVE_NETWORK_INSTALL=1 to download and install Tailscale in the disposable guest');
const root = resolve(import.meta.dirname, '../..');
const vm = await NativeMachine.start({
    executable: process.env.NATIVE_EXE ?? resolve(root, 'vendor/build/native/host-smp/unkernel-native'),
    initrd: process.env.NATIVE_INITRD ?? resolve(root, 'vendor/build/initramfs/base.cpio'),
    distro: process.env.NATIVE_DISTRO ?? resolve(root, 'vendor/build/distro/debian.erofs'),
    cpus: Number(process.env.NATIVE_CPUS ?? 2), memoryMiB: 4096, timeout: 600,
    onConsole: text => process.stdout.write(text), onLog: text => process.stderr.write(text),
});
try {
    await vm.ready();
    const install = await vm.exec('/bin/sh', ['-c', 'curl -fsSL https://tailscale.com/install.sh -o /tmp/tailscale-install.sh && sh /tmp/tailscale-install.sh'], {user: 'root'});
    assert.equal(install.exitCode, 0, install.stdout + install.stderr);
    const service = await vm.exec('/bin/sh', ['-c', 'test -c /dev/net/tun && systemctl is-active tailscaled && tailscale version'], {user: 'root'});
    assert.equal(service.exitCode, 0, service.stdout + service.stderr);
    assert.match(service.stdout, /active/);
    console.log('NATIVE_TAILSCALE_DAEMON_PASS', service.stdout);
    const expectTun = process.env.NATIVE_EXPECT_TUN !== '0';
    const tun = await vm.exec('/bin/sh', ['-c', 'systemctl is-active tailscaled; ps -C tailscaled -o args=; ip link show tailscale0'], {user: 'root'});
    if (expectTun && tun.exitCode !== 0) {
        const log = await vm.exec('/bin/journalctl', ['-u', 'tailscaled', '--no-pager', '-n', '60'], {user: 'root'});
        console.error(log.stdout);
    }
    if (expectTun) {
        assert.equal(tun.exitCode, 0, tun.stdout + tun.stderr);
        assert.doesNotMatch(tun.stdout, /--tun=userspace-networking/);
        console.log('NATIVE_TAILSCALE_TUN_PASS', tun.stdout);
    } else {
        assert.notEqual(tun.exitCode, 0);
        assert.match(tun.stdout, /--tun=userspace-networking/);
        console.log('TAILSCALE_BROWSER_MODE_PRESERVED', tun.stdout);
    }
    assert.equal(await vm.shutdown(), 0);
} finally {
    if (vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
}
