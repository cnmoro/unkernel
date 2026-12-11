// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {QemuMachine} from '../../desktop/qemu/machine.ts';
const root = await fs.mkdtemp(path.join(os.tmpdir(),'unkernel-qemu-test-'));
const shared = path.join(root,'shared'); await fs.mkdir(shared); await fs.writeFile(path.join(shared,'host.txt'),'host → guest');
let vm: QemuMachine | undefined;
try {
    for (const reboot of [false,true]) {
        const start=Date.now();
        vm=await QemuMachine.start({resources:process.env.KW_QEMU_RESOURCES!, storage:path.join(root,'disk'), memoryMiB:4096, cpus:2, diskGiB:reboot?16:12, zramMiB:512, testTcg:process.env.KW_QEMU_TEST_TCG==='1', onLog:s=>process.stderr.write(s)});
        await vm.ready(300000); console.log('QEMU_BOOT_READY_MS',Date.now()-start);
        const check=async (command:string) => {const r=await vm!.exec('/bin/sh',['-ec',command],{user:'root'});assert.equal(r.exitCode,0,r.stderr);return r.stdout;};
        assert.match(await check('ps -p 1 -o comm='),/systemd/);
        // Exercise Debian shell semantics inside the VM, independent of host tools.
        const value = "guest's value = one\ntwo";
        const alias = '/tmp/unkernel-print=env';
        await check(`ln -sf /usr/bin/printenv '${alias}'`);
        for (const executable of ['/usr/bin/printenv', alias]) {
            assert.deepEqual(await vm.exec(executable, ['--', 'with-dash', '--help'], {
                env: {'with-dash': value, '--help': ''},
            }), {stdout: value + '\n\n', stderr: '', exitCode: 0, signal: null});
        }
        await check(`rm '${alias}'`);
        await check('modprobe tun; ip tuntap add dev unkernel-test mode tun; ip link delete unkernel-test');
        assert.equal((await check('cat /sys/block/zram0/disksize')).trim(),String(512*1048576));
        if (reboot) assert.equal((await check('cat /home/user/persistence-test')).trim(),'persistent file');
        else await check("printf 'persistent file\\n' > /home/user/persistence-test");
        const mount=await vm.mount(shared,false);
        assert.equal((await check(`cat ${mount}/host.txt`)).trim(),'host → guest');
        await check(`printf 'guest → host' > ${mount}/guest.txt`); assert.equal(await fs.readFile(path.join(shared,'guest.txt'),'utf8'),'guest → host');
        const ro=await vm.mount(shared,true);
        const rejected=await vm.exec('/bin/sh',['-c',`echo forbidden > ${ro}/denied.txt`],{user:'root'});assert.notEqual(rejected.exitCode,0);
        assert.match(await check('curl -fsS --max-time 30 https://example.com'),/Example Domain/);
        const desktop=await vm.desktop(); const reader=desktop.readable.getReader();const greeting=await reader.read();assert.match(new TextDecoder().decode(greeting.value),/^RFB /);reader.releaseLock();await desktop.close();
        assert.ok(Number((await check('df -B1 --output=size / | tail -1')).trim()) > (reboot?14:10)*1024**3);
        console.log('QEMU_SYSTEMD_ZRAM_NETWORK_FOLDERS_DESKTOP_PERSISTENCE_PASS',reboot?'reboot':'first');
        if (reboot) {
            // The same command a user can type in the terminal must end QEMU
            // cleanly and trigger the app's exit/persistence path.
            await vm.exec('/bin/sh', ['-c', 'sudo shutdown -h now']).catch(() => {});
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {assert.equal(await Promise.race([vm.exited, new Promise((_, reject) => {timer=setTimeout(() => reject(new Error('Terminal shutdown did not stop QEMU')),120000);})]),0);}
            finally {clearTimeout(timer);}
            console.log('QEMU_TERMINAL_SHUTDOWN_PASS');
        } else assert.equal(await vm.shutdown(),0);
        vm=undefined;
    }
} finally {if(vm && vm.child.exitCode===null){vm.child.kill();await vm.exited;}await fs.rm(root,{recursive:true,force:true});}
