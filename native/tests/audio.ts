// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {mkdtemp, rm, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {NativeMachine} from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const dir = await mkdtemp(join(tmpdir(), 'native-audio-'));
let vm: NativeMachine | undefined, frames = 0, padding = 0, prepared = false;
let audioError: unknown;
try {
    await mkdir(join(dir, 'root/usr/bin'), {recursive: true});
    execFileSync(process.env.ZIG ?? 'zig', ['cc', '-target', 'aarch64-linux-musl', '-static', '-O2', join(root, 'native/tests/audio.c'), '-o', join(dir, 'root/usr/bin/tone')]);
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'guest/tools/mkcpio.py'), join(dir, 'root'), join(dir, 'tone.cpio')]);
    const base = process.env.NATIVE_INITRD ?? join(root, 'vendor/android-build/initramfs/base.cpio');
    await writeFile(join(dir, 'base.cpio'), Buffer.concat([await readFile(base), await readFile(join(dir, 'tone.cpio'))]));
    vm = await NativeMachine.start({
        executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host-android/unkernel-native-android'),
        initrd: join(dir, 'base.cpio'),
        memoryMiB: 1024, cpus: Number(process.env.NATIVE_CPUS ?? 1), jit: process.env.NATIVE_JIT === '1', timeout: 90,
        onConsole: text => process.stdout.write(text), onLog: text => process.stderr.write(text),
        onAudio: chunk => {
          try {
            if (chunk.event === 2) prepared = true;
            if (chunk.event !== 5) return;
            assert.equal(chunk.rate, 48000); assert.equal(chunk.channels, 2); assert.equal(chunk.format, 2);
            const samples = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
            for (let i = 0; i < samples.byteLength; i += 4) {
                const left = samples.getInt16(i, true), right = samples.getInt16(i + 2, true);
                if (frames === 48000) {assert.equal(left, 0); assert.equal(right, 0); padding++; continue;}
                assert.equal(left, frames % 48 < 24 ? 8000 : -8000); assert.equal(right, -left); frames++;
            }
          } catch (error) {audioError ??= error;}
        },
    });
    await vm.ready();
    const result = await vm.exec('/usr/bin/tone', [], {user: 'root'});
    assert.equal(result.exitCode, 0, result.stderr);
    if (audioError) throw audioError;
    assert.ok(prepared); assert.equal(frames, 48000);
    const shutdown = await vm.exec('/bin/busybox', ['poweroff'], {user: 'root'}).catch(() => undefined);
    assert.equal(await vm.exited, 0, shutdown?.stderr);
    console.log('NATIVE_PCM_STEREO_TRANSPORT_PASS', {frames, padding});
} finally {
    if (vm && vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    await rm(dir, {recursive: true, force: true});
}
