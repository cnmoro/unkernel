// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Workload timings, not a claim of native CPU speed. Run on an otherwise idle host.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { NativeMachine } from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const cpus = Number(process.env.NATIVE_CPUS ?? 1);
const jit = process.env.NATIVE_JIT === '1' || (cpus === 1 && process.env.NATIVE_JIT !== '0');
const start = performance.now();
const vm = await NativeMachine.start({
    executable: process.env.NATIVE_EXE ?? resolve(root, 'vendor/build/native/host/unkernel-native'),
    initrd: process.env.NATIVE_INITRD ?? resolve(root, 'vendor/build/initramfs/base.cpio'),
    distro: process.env.NATIVE_DISTRO ?? resolve(root, 'vendor/build/distro/debian.erofs'),
    memoryMiB: 4096, cpus, timeout: 600,
    jit: jit ? true : undefined,
    onLog: text => process.stderr.write(text),
});
const measurements: Record<string, unknown> = {executable: process.env.NATIVE_EXE, cpus, jit};
async function timed<T>(name: string, work: () => Promise<T>) {
    const start = performance.now(); const value = await work(); measurements[name] = Math.round(performance.now() - start); return value;
}
try {
    await vm.ready();
    let ready = await vm.exec('/bin/systemctl', ['is-system-running']);
    for (let i = 0; i < 60 && ready.stdout.trim() !== 'running'; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        ready = await vm.exec('/bin/systemctl', ['is-system-running']);
    }
    assert.equal(ready.exitCode, 0, ready.stdout + ready.stderr);
    measurements.bootMs = Math.round(performance.now() - start);
    const source = '#include <stdint.h>\n#include <stdio.h>\nint main(void) { volatile uint64_t x=1; for(unsigned i=0;i<2000000;i++) x=x*6364136223846793005ULL+1; printf("%llu\\n",(unsigned long long)x); return 0; }\n';
    const compile = await timed('compileMs', () => vm.exec('/bin/sh', ['-c', 'cat > /tmp/native-bench.c; cc -O2 /tmp/native-bench.c -o /tmp/native-bench'], {input: source}));
    assert.equal(compile.exitCode, 0, JSON.stringify(compile));
    const cold = await timed('firstRunMs', () => vm.exec('/tmp/native-bench'));
    const warm = await timed('secondRunMs', () => vm.exec('/tmp/native-bench'));
    assert.equal(cold.exitCode, 0); assert.equal(warm.exitCode, 0); assert.equal(cold.stdout, warm.stdout);
    measurements.checksum = cold.stdout.trim();
    await timed('vncReadyMs', async () => {const socket = await vm.desktop(); socket.close();});
    assert.equal(await timed('shutdownMs', () => vm.shutdown()), 0);
    console.log(JSON.stringify(measurements));
} finally {
    if (vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
}
