// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {NativeMachine} from '../machine.ts';
import {once} from 'node:events';
const root = resolve(import.meta.dirname, '../..'), dir = await mkdtemp(join(tmpdir(), 'native-scanout-'));
let vm: NativeMachine | undefined, checked = false, failure: unknown, log = '';
try {
    const init = join(dir, 'init');
    execFileSync(process.env.ZIG ?? 'zig', ['cc', '-target', 'aarch64-linux-musl', '-static', '-O2', '-DNATIVE_SCANOUT_TEST', '-idirafter', join(root, 'vendor/src/android-native-linux/include/uapi'), join(root, 'native/tests/android-drm.c'), '-o', init]);
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'guest/tools/mkcpio.py'), dir, dir + '.cpio']);
    const extra = dir + '.cpio';
    const base = process.env.NATIVE_INITRD ?? join(root, 'vendor/build/native/android-base/base.cpio');
    await writeFile(join(dir, 'base.cpio'), Buffer.concat([await readFile(base), await readFile(extra)]));
    await rm(extra);
    vm = await NativeMachine.start({guest:'android', executable: process.env.NATIVE_EXE ?? join(root,'vendor/build/native/host-android-smp/unkernel-native-android'),
        initrd:join(dir,'base.cpio'), cpus:2, memoryMiB:1024, jit:true, timeout:60,
        onConsole:s=>process.stdout.write(s), onLog:s=>{log+=s;process.stderr.write(s);}, onFrame:f=>{
            if (!f.rgba.some(v=>v===255)) return;
            const at=(x:number,y:number)=>Array.from(f.rgba.subarray((y*f.width+x)*4,(y*f.width+x)*4+4));
            if (at(0,0)[0] !== 255) return;
            try {assert.equal(f.width,480); assert.equal(f.height,800);
                assert.deepEqual(at(0,0),[255,0,0,255]); assert.deepEqual(at(479,0),[0,255,0,255]);
                assert.deepEqual(at(0,799),[255,0,255,255]); assert.deepEqual(at(479,799),[0,255,255,255]); checked=true;
            } catch(e){failure=e;}
        }});
    const closed = once(vm.child, 'close');
    assert.equal(await vm.exited,0); await closed;
    assert.doesNotMatch(log, /bridge disconnected|native: trap/);
    if(failure)throw failure; assert.ok(checked,'The compositor scanout must reach the host with correct RGBA colors');
    console.log('NATIVE_GUEST_DRM_RGBA_SCANOUT_PASS');
} finally {
    if(vm&&vm.child.exitCode===null&&vm.child.signalCode===null){vm.child.kill('SIGKILL');await vm.exited;}
    await rm(dir,{recursive:true,force:true}); await rm(dir+'.cpio',{force:true});
}
