// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Destructive test confined to its own temporary disk; never accepts NATIVE_DATA.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { NativeMachine } from '../machine.ts';

const root = resolve(import.meta.dirname, '../..');
const dir = await mkdtemp(join(tmpdir(), 'unkernel-crash-'));
const data = join(dir, 'data.img');
let vm: NativeMachine | undefined;
const options = {
    executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host/unkernel-native'),
    initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio'),
    distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
    data, memoryMiB: 2048, cpus: Number(process.env.NATIVE_CPUS ?? 1),
    jit: process.env.NATIVE_JIT === '1' ? true : undefined, timeout: 180,
    onConsole: (text: string) => process.stdout.write(text),
    onLog: (text: string) => process.stderr.write(text),
};
try {
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'native/disk.py'), 'kwsparse',
        process.env.NATIVE_TEMPLATE ?? join(root, 'vendor/build/disk/kwdata.kwsparse.gz'), data]);
    vm = await NativeMachine.start(options);
    await vm.ready();
    // Keep an active 9p export when the process dies. SDK teardown must abort
    // its connections before closing exports, without writing to a dead bridge.
    await writeFile(join(dir, 'host-marker'), 'mounted-during-crash');
    const mount = await vm.mount(dir, true);
    const shared = await vm.exec('/bin/cat', [`${mount}/host-marker`]);
    assert.equal(shared.exitCode, 0, shared.stderr);
    assert.match(shared.stdout, /mounted-during-crash/);
    const marker = await vm.exec('/bin/sh', ['-c', 'echo durable-before-crash > ~/crash-marker; sync']);
    assert.equal(marker.exitCode, 0, marker.stderr);
    // Keep rewriting a different file while the native host is forcibly killed.
    const writer = vm.exec('/bin/sh', ['-c', 'while :; do dd if=/dev/zero of="$HOME/inflight" bs=1M count=64 2>/dev/null || exit 1; touch ~/writer-active; done'])
        .catch(() => undefined);
    const active = await vm.exec('/bin/sh', ['-c', 'for n in $(seq 1 30); do test -f ~/writer-active && exit 0; sleep 1; done; exit 1']);
    assert.equal(active.exitCode, 0, 'Writer must complete an initial write before the forced kill');
    vm.child.kill('SIGKILL');
    assert.notEqual(await vm.exited, 0);
    await writer;
    vm = await NativeMachine.start(options);
    await vm.ready();
    const recovered = await vm.exec('/bin/sh', ['-c', 'cat ~/crash-marker; echo writable-after-crash > ~/recovered; sync; cat ~/recovered']);
    assert.equal(recovered.exitCode, 0, recovered.stderr);
    assert.match(recovered.stdout, /durable-before-crash/);
    assert.match(recovered.stdout, /writable-after-crash/);
    assert.equal(await vm.shutdown(), 0);
    console.log('NATIVE_CRASH_RECOVERY_PASS');
} finally {
    if (vm && vm.child.exitCode === null && vm.child.signalCode === null) {
        vm.child.kill('SIGKILL'); await vm.exited;
    }
    await rm(dir, {recursive: true, force: true});
}
