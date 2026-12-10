// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {execFile, execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {NativeMachine} from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const dir = await mkdtemp(join(tmpdir(), 'native-resume-'));
const data = join(dir, 'data.img');
let vm: NativeMachine | undefined;
try {
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'native/disk.py'), 'kwsparse',
        process.env.NATIVE_TEMPLATE ?? join(root, 'vendor/build/disk/kwdata.kwsparse.gz'), data]);
    vm = await NativeMachine.start({
        executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host/unkernel-native'),
        initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio'),
        distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
        data, memoryMiB: 2048, cpus: Number(process.env.NATIVE_CPUS ?? 1), jit: process.env.NATIVE_JIT === '1', timeout: 180,
        onConsole: text => process.stdout.write(text), onLog: text => process.stderr.write(text),
    });
    await vm.ready();
    const before = await vm.exec('/bin/sh', ['-ec', 'echo before-pause > ~/resume-marker; sync; cat /proc/uptime']);
    assert.equal(before.exitCode, 0, before.stderr);
    // Keep a guest timer pending across a host-process pause.
    const timer = vm.exec('/bin/sh', ['-ec', 'sleep 5; cat ~/resume-marker; echo after-resume >> ~/resume-marker; sync']);
    await promisify(execFile)(process.env.PYTHON ?? 'python3', [join(root, 'native/tests/pause-host.py'), String(vm.child.pid)], {timeout:15000});
    const after = await timer;
    assert.equal(after.exitCode, 0, after.stderr); assert.match(after.stdout, /before-pause/);
    const check = await vm.exec('/bin/sh', ['-ec', 'cat ~/resume-marker; cat /proc/uptime; curl -fsS --max-time 20 https://example.com']);
    assert.equal(check.exitCode, 0, check.stderr); assert.match(check.stdout, /after-resume/); assert.match(check.stdout, /Example Domain/);
    assert.equal(await vm.shutdown(), 0);
    console.log('NATIVE_PROCESS_PAUSE_DISK_TIMER_NETWORK_PASS');
} finally {
    if (vm && vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    await rm(dir,{recursive:true,force:true});
}
