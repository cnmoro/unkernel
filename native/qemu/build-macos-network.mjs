// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
export async function buildMacNetwork(resources) {
    if (process.platform !== 'darwin') throw new Error('Build the macOS network helper on a Mac');
    const source = path.join(here, 'socket-vmnet'), output = path.join(resources, 'macos-network');
    await fs.mkdir(output, {recursive: true});
    for (const [name, inputs, frameworks] of [
        ['socket_vmnet', ['main.c', 'cli.c'], ['-framework', 'vmnet']],
        ['socket_vmnet_client', ['client/main.c'], []]
    ]) {
        const binary = path.join(output, name);
        execFileSync('xcrun', ['clang', '-O2', '-Wall', '-arch', 'arm64', '-DVERSION="v1.2.2"', ...inputs.map(file => path.join(source, file)), ...frameworks, '-o', binary], {stdio: 'inherit'});
        execFileSync('codesign', ['--force', '--sign', '-', binary], {stdio: 'inherit'});
        execFileSync('codesign', ['--verify', '--strict', binary], {stdio: 'inherit'});
    }
    await fs.copyFile(path.join(source, 'LICENSE'), path.join(output, 'LICENSE'));
    await fs.writeFile(path.join(output, 'helper.json'), JSON.stringify({version: '1.2.2', source: 'https://github.com/lima-vm/socket_vmnet', commit: '7160c755b3c298f02d8d5d1f1290c4d69a6f26fd', sha256: createHash('sha256').update(await fs.readFile(path.join(output, 'socket_vmnet'))).digest('hex')}, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildMacNetwork(path.resolve(process.argv[2]));
