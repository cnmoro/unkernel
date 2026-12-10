// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Full Android acceptance test. All writes are confined to a private temporary disk.
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, readFile, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {NativeMachine} from '../machine.ts';
const root = resolve(import.meta.dirname, '../..');
const dir = await mkdtemp(join(tmpdir(), 'native-android-acceptance-'));
const data = join(dir, 'android.img');
const options = {
    executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host-android/unkernel-native-android'),
    initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/native/android-base/base.cpio'),
    distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/android-build/android/android.erofs'),
    guest: 'android' as const, data, memoryMiB: 8192, cpus: Number(process.env.NATIVE_CPUS ?? 1), jit: process.env.NATIVE_JIT === '1', timeout: 1800,
    onConsole: (text: string) => process.stdout.write(text), onLog: (text: string) => process.stderr.write(text),
};
let vm: NativeMachine | undefined;
try {
    execFileSync(process.env.PYTHON ?? 'python3', [join(root, 'native/disk.py'), 'kwsparse',
        process.env.NATIVE_TEMPLATE ?? join(root, 'vendor/build/disk/kwdata.kwsparse.gz'), data]);
    await writeFile(join(dir, 'host.txt'), 'native Android shared folder\n');
    for (const reboot of [false, true]) {
        if (reboot) execFileSync(options.executable, ['--grow-disk', data, '--size-gib', '12']);
        let colors = 0;
        vm = await NativeMachine.start({...options, onFrame: frame => {
            const unique = new Set<number>();
            for (let i = 0; i < frame.rgba.length; i += 16) unique.add((frame.rgba[i]! << 16) | (frame.rgba[i + 1]! << 8) | frame.rgba[i + 2]!);
            colors = Math.max(colors, unique.size);
        }});
        await vm.ready(240000);
        if (reboot) {
            const capacity = await vm.exec('/system/bin/df', ['-k', '/data'], {user: 'root'});
            assert.equal(capacity.exitCode, 0, capacity.stderr);
            assert.ok(Number(capacity.stdout.trim().split('\n').at(-1)!.trim().split(/\s+/)[1]) > 10 * 1024 ** 2, capacity.stdout);
            console.log('NATIVE_ANDROID_GROW_PASS');
        }
        const shared = await vm.mount(dir, false);
        const files = await vm.exec('/system/bin/sh', ['-ec', `cat ${shared}/host.txt; ${reboot ? 'cat /data/local/tmp/native-marker' : 'echo native-android-persistent > /data/local/tmp/native-marker'}; cat /data/local/tmp/native-marker > ${shared}/guest.txt; sync`], {user: 'root'});
        assert.equal(files.exitCode, 0, files.stderr);
        assert.match(await readFile(join(dir, 'guest.txt'), 'utf8'), /native-android-persistent/);
        console.log('NATIVE_ANDROID_SHARED_FOLDER_PASS', {reboot});
        const end = Date.now() + 900000;
        let complete = false;
        while (Date.now() < end) {
            const state = await vm.exec('/system/bin/sh', ['-c', 'getprop sys.boot_completed; dumpsys activity activities | grep -E "(topResumedActivity|mResumedActivity)"; logcat -d -s ActivityTaskManager:I | grep "Displayed com.android.launcher3/"'], {user: 'root', signal: AbortSignal.timeout(120000)});
            if (state.stdout.startsWith('1\n') && /ResumedActivity.*com\.android\.launcher3/.test(state.stdout) && /Displayed com\.android\.launcher3\//.test(state.stdout) && colors > 32) {complete = true; break;}
            console.log('ANDROID_BOOT_PROGRESS', {reboot, boot: state.stdout.trim(), colors});
            await new Promise(resolve => setTimeout(resolve, 10000));
        }
        assert.ok(complete, 'Android must finish booting and resume Launcher3, not just draw its starting screen');
        console.log('NATIVE_ANDROID_LAUNCHER_PASS', {reboot, colors});
        const settings = await vm.exec('/system/bin/am', ['start', '-W', '-a', 'android.settings.SETTINGS'], {user: 'root', signal: AbortSignal.timeout(180000)});
        assert.equal(settings.exitCode, 0, settings.stderr);
        assert.match(settings.stdout, /Status: ok/);
        const focused = await vm.exec('/system/bin/sh', ['-c', 'dumpsys activity activities | grep -E "(topResumedActivity|mResumedActivity)"'], {user: 'root', signal: AbortSignal.timeout(120000)});
        assert.match(focused.stdout, /ResumedActivity.*com\.android\.settings/);
        console.log('NATIVE_ANDROID_SETTINGS_PASS', {reboot});
        await vm.exec('/system/bin/input', ['keyevent', '3'], {user: 'root', signal: AbortSignal.timeout(120000)});
        assert.equal(await vm.shutdown(), 0);
    }
    console.log('NATIVE_ANDROID_PERSISTENCE_PASS');
} finally {
    if (vm && vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    await rm(dir, {recursive: true, force: true});
}
