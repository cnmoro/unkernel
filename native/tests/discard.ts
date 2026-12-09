// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {NativeMachine} from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const dir = await mkdtemp(join(tmpdir(), 'unkernel-trim-')), data = join(dir, 'data.img');
let vm: NativeMachine | undefined;
const options = {
    executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host/unkernel-native'),
    initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio'),
    distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
    data, memoryMiB: 2048, cpus: Number(process.env.NATIVE_CPUS ?? 1), timeout: 180,
    onConsole: (text: string) => process.stdout.write(text), onLog: (text: string) => process.stderr.write(text),
};
async function allocatedBytes() {
    if (process.platform !== 'win32') return (await stat(data)).blocks * 512;
    return Number(execFileSync(process.env.PYTHON ?? 'python', ['-c', `
import ctypes, sys
k = ctypes.WinDLL('kernel32', use_last_error=True)
k.GetCompressedFileSizeW.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
k.GetCompressedFileSizeW.restype = ctypes.c_uint32
hi = ctypes.c_uint32()
lo = k.GetCompressedFileSizeW(sys.argv[1], ctypes.byref(hi))
if lo == 0xffffffff and ctypes.get_last_error(): raise ctypes.WinError(ctypes.get_last_error())
print((hi.value << 32) | lo)
`, data], {encoding: 'utf8'}).trim());
}
async function command(script: string) {
    const result = await vm!.exec('/bin/sh', ['-ec', script], {user: 'root'});
    assert.equal(result.exitCode, 0, result.stderr); return result.stdout;
}
try {
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'native/disk.py'), 'kwsparse',
        process.env.NATIVE_TEMPLATE ?? join(root, 'vendor/build/disk/kwdata.kwsparse.gz'), data]);
    vm = await NativeMachine.start(options); await vm.ready();
    await command('echo keep-through-trim > /root/trim-marker; sync; fstrim /data');
    await command('dd if=/dev/zero of=/root/to-delete bs=1M count=128 conv=fsync 2>/dev/null');
    const full = await stat(data), before = await allocatedBytes();
    await command('rm /root/to-delete; sync; fstrim /data; sync; test "$(cat /root/trim-marker)" = keep-through-trim');
    const trimmed = await stat(data), after = await allocatedBytes();
    assert.equal(trimmed.size, full.size, 'TRIM must not change virtual disk capacity');
    assert.ok(before - after > 64 * 1024 ** 2, `No significant host space reclaimed: ${before} -> ${after}`);
    // Verify the same reclamation on ordinary guest shutdown, without an
    // explicit fstrim call from the app or test.
    await command('systemctl is-active kw-native-trim.service; mount -o remount,nodiscard /data; dd if=/dev/zero of=/root/to-delete bs=1M count=128 conv=fsync 2>/dev/null');
    const beforeShutdown = await allocatedBytes();
    await command('rm /root/to-delete; sync');
    assert.equal(await vm.shutdown(), 0);
    const afterShutdown = await allocatedBytes();
    assert.ok(beforeShutdown - afterShutdown > 64 * 1024 ** 2, `Shutdown did not reclaim deleted data: ${beforeShutdown} -> ${afterShutdown}`);
    vm = await NativeMachine.start(options); await vm.ready();
    await command('test "$(cat /root/trim-marker)" = keep-through-trim; test ! -e /root/to-delete; echo writable > /root/after-trim; sync');
    assert.equal(await vm.shutdown(), 0);
    console.log('NATIVE_DISCARD_REBOOT_PASS', {beforeBlocks: full.blocks, afterBlocks: trimmed.blocks});
} finally {
    if (vm && vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    await rm(dir, {recursive: true, force: true});
}
