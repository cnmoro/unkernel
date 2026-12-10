// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NativeMachine } from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const dir = await mkdtemp(join(tmpdir(), 'unkernel-native-share-'));
await writeFile(join(dir, 'host.txt'), 'hello from host\n');
const vm = await NativeMachine.start({
    executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host/unkernel-native'),
    initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio'),
    distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
    data: process.env.NATIVE_DATA,
    memoryMiB: Number(process.env.NATIVE_MEMORY_MIB ?? 2048), timeout: 180,
    cpus: Number(process.env.NATIVE_CPUS ?? 1),
    jit: process.env.NATIVE_JIT === '1' ? true : undefined,
    onConsole: text => process.stdout.write(text), onLog: text => process.stderr.write(text),
});
try {
    await vm.ready();
    // Poll the state with a deadline: --wait can remain subscribed after an
    // early-boot transition even though systemd has reached its target.
    let r = await vm.exec('/bin/systemctl', ['is-system-running'], {signal: AbortSignal.timeout(10000)});
    for (let i = 0; i < 60 && r.stdout.trim() !== 'running'; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        r = await vm.exec('/bin/systemctl', ['is-system-running'], {signal: AbortSignal.timeout(10000)});
    }
    assert.equal(r.exitCode, 0); assert.equal(r.stdout.trim(), 'running');
    console.log('NATIVE_SYSTEMD_PASS', (await vm.exec('/usr/bin/free', ['-h'])).stdout);
    const path = await vm.mount(dir, false);
    r = await vm.exec('/bin/sh', ['-c', `cat ${path}/host.txt; echo hello-from-guest > ${path}/guest.txt`]);
    assert.equal(r.exitCode, 0, r.stderr); assert.match(r.stdout, /hello from host/);
    assert.match(await readFile(join(dir, 'guest.txt'), 'utf8'), /hello-from-guest/);
    console.log('NATIVE_FOLDER_PASS');
    const ro = await vm.mount(dir, true);
    r = await vm.exec('/bin/sh', ['-c', `echo denied > ${ro}/denied.txt`], {user: 'root'});
    assert.notEqual(r.exitCode, 0); console.log('NATIVE_READONLY_PASS');
    r = await vm.exec('/usr/bin/curl', ['-fsS', '--max-time', '20', 'https://example.com']);
    assert.equal(r.exitCode, 0, r.stderr); assert.match(r.stdout, /Example Domain/); console.log('NATIVE_NETWORK_PASS');
    if (process.env.NATIVE_DATA) {
        r = await vm.exec('/bin/sh', ['-c', 'cat ~/native-marker; echo integration-persistence-ok > ~/native-integration-marker; sync']);
        assert.equal(r.exitCode, 0, r.stderr); assert.match(r.stdout, /native-persistence-ok/); console.log('NATIVE_PERSISTENCE_PASS');
    }
    const connection = await vm.desktop();
    const reader = connection.readable.getReader();
    const greeting = await reader.read();
    assert.match(new TextDecoder().decode(greeting.value), /^RFB /);
    reader.releaseLock(); connection.close(); console.log('NATIVE_DESKTOP_RFB_PASS');
    assert.equal(await vm.shutdown(), 0); console.log('NATIVE_INTEGRATION_PASS');
} finally {
    if (vm.child.exitCode === null) await vm.shutdown().catch(() => vm.child.kill());
    await rm(dir, {recursive: true, force: true});
}
