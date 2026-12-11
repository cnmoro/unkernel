// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Apply desktop migrations to a fresh copy of a bundled template, never to a
// user's saved disk. This also permits local image updates on Apple Silicon.
import * as fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {QemuMachine} from '../desktop/qemu/machine.ts';
import {resourcePath} from '../desktop/qemu/config.ts';
const resources = process.env.KW_QEMU_RESOURCES;
if (!resources || !process.argv[2]) throw new Error('Set KW_QEMU_RESOURCES and pass an output directory');
const output = path.resolve(process.argv[2]);
await fs.mkdir(output, {recursive: true});
const target = path.join(output, 'debian.qcow2');
if (await fs.stat(target).catch(() => false)) throw new Error('Refusing to replace an existing template');
const config = JSON.parse(await fs.readFile(path.join(resources, 'qemu.json'), 'utf8'));
const metadata = JSON.parse(await fs.readFile(path.join(resources, 'image.json'), 'utf8'));
const hash = createHash('sha256');
for await (const chunk of createReadStream(resourcePath(resources, config.image))) hash.update(chunk);
const temporary = await fs.mkdtemp(path.join(output, '.build-'));
let vm: QemuMachine | undefined;
try {
    vm = await QemuMachine.start({resources, storage: temporary, memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 0, audio: {driver: 'none'}, onLog: text => process.stderr.write(text)});
    await vm.ready(180000);
    const desktop = await vm.desktop(false, {waitForAudio: true}); await desktop.close();
    const check = await vm.exec('/bin/sh', ['-ec', 'export XDG_RUNTIME_DIR=/run/user/$(id -u); command -v pulseaudio; command -v pactl; command -v pavucontrol; command -v aplay; pactl list short sinks']);
    if (check.exitCode !== 0 || !check.stdout.includes('alsa_output')) throw new Error('Template audio provisioning failed: ' + check.stderr + check.stdout);
    const clean = await vm.exec('/bin/sh', ['-ec', 'systemctl stop unkernel-desktop.service; pkill -u user -x pulseaudio || true; rm -rf /home/user/.config/pulse; rm -f /home/user/.ssh/authorized_keys /etc/ssh/ssh_host_*; cloud-init clean --logs --machine-id --seed; apt-get clean; fstrim /; sync'], {user: 'root'});
    if (clean.exitCode !== 0) throw new Error('Template cleanup failed: ' + clean.stderr);
    if (await vm.shutdown() !== 0) throw new Error('Template did not shut down cleanly');
    vm = undefined;
    const tool = resourcePath(resources, config.imageTool), disk = path.join(temporary, `unkernel-qemu-${config.arch}.qcow2`);
    execFileSync(tool, ['check', disk], {stdio: 'inherit'});
    execFileSync(tool, ['convert', '-c', '-O', 'qcow2', disk, target], {stdio: 'inherit'});
    await fs.writeFile(path.join(output, 'image.json'), JSON.stringify({...metadata, updatedFromSha256: hash.digest('hex')}, null, 2));
    console.log('REFRESHED_TEMPLATE_READY', target);
} finally {
    if (vm && vm.child.exitCode === null) {await vm.shutdown().catch(() => {vm?.child.kill();}); await vm.exited;}
    await fs.rm(temporary, {recursive: true, force: true});
}
