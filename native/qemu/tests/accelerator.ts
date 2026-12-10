// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {spawn} from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {accelerator, resourcePath, type QemuResources} from '../../desktop/qemu/config.ts';
import {Qmp} from '../../desktop/qemu/qmp.ts';
const root=process.env.KW_QEMU_RESOURCES!;
const config: QemuResources=JSON.parse(await fs.readFile(path.join(root,'qemu.json'),'utf8'));
const accel=accelerator(process.platform,process.arch,config.arch);
const child=spawn(resourcePath(root,config.binary),['-machine',config.arch==='arm64'?'virt':'q35','-accel',accel,'-m','512','-S','-display','none','-nodefaults','-qmp','stdio',...(accel==='hvf'||accel==='kvm'?['-cpu','host']:[])],{stdio:'pipe',windowsHide:true});
let stderr=''; child.stderr.on('data',data=>stderr+=data);
const exited=new Promise(resolve=>{child.once('exit',resolve);child.once('error',resolve);});
try {const qmp=new Qmp(child);await qmp.ready;await qmp.command('quit');await exited;console.log('HARDWARE_ACCELERATOR_AVAILABLE',accel);}
catch(error) {
    child.kill();await exited;
    // Only a recognized missing hypervisor permits CI to opt into its separate
    // functional-emulation test. Loader, signature and packaging failures fail CI.
    if (!/WHPX|hypervisor|HVF|hv_vm_create|Hypervisor|invalid accelerator/i.test(stderr)) throw error;
    console.log('HOSTED_RUNNER_HARDWARE_UNAVAILABLE',accel,stderr);
    await fs.writeFile('qemu-no-hypervisor',accel);
}
