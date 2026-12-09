// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {mkdtemp, rm, mkdir, readFile, writeFile, symlink} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {NativeMachine} from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const dir = await mkdtemp(join(tmpdir(), 'native-input-'));
let vm: NativeMachine | undefined;
try {
    await mkdir(join(dir, 'root/usr/bin'), {recursive: true});
    await mkdir(join(dir, 'root/system/bin'), {recursive: true});
    await symlink('/bin/busybox', join(dir, 'root/system/bin/true'));
    execFileSync(process.env.ZIG ?? 'zig', ['cc', '-target', 'aarch64-linux-musl', '-static', '-O2', join(root, 'native/tests/input.c'), '-o', join(dir, 'root/usr/bin/input-test')]);
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'guest/tools/mkcpio.py'), join(dir, 'root'), join(dir, 'input.cpio')]);
    const base = process.env.NATIVE_INITRD ?? join(root, 'vendor/android-build/initramfs/base.cpio');
    await writeFile(join(dir, 'base.cpio'), Buffer.concat([await readFile(base), await readFile(join(dir, 'input.cpio'))]));
    vm = await NativeMachine.start({guest: 'android',
        executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host-android/unkernel-native-android'),
        initrd: join(dir, 'base.cpio'), memoryMiB: 1024, cpus: Number(process.env.NATIVE_CPUS ?? 1), jit: true, timeout: 90,
        onConsole: text => process.stdout.write(text), onLog: text => process.stderr.write(text),
    });
    await vm.ready();
    const result = vm.exec('/usr/bin/input-test', [], {user: 'root'});
    let ready = false;
    for (let i = 0; i < 50; i++) {
        if ((await vm.exec('/bin/busybox', ['test', '-e', '/tmp/native-input-ready'], {user: 'root'})).exitCode === 0) {ready = true; break;}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready);
    vm.input([
        {device:0,type:1,code:30,value:1},{device:0,type:0,code:0,value:0},
        {device:0,type:1,code:30,value:0},{device:0,type:0,code:0,value:0},
        {device:2,type:3,code:0,value:12345},{device:2,type:3,code:1,value:23456},
        {device:2,type:1,code:272,value:1},{device:2,type:0,code:0,value:0},
        {device:2,type:1,code:272,value:0},{device:2,type:0,code:0,value:0},
    ]);
    const response = await result; assert.equal(response.exitCode, 0, response.stdout + response.stderr);
    await vm.exec('/bin/busybox', ['poweroff'], {user:'root'}).catch(() => undefined);
    assert.equal(await vm.exited, 0);
    console.log('NATIVE_ANDROID_KEYBOARD_TOUCH_EVDEV_PASS');
} finally {
    if (vm && vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    await rm(dir, {recursive:true,force:true});
}
