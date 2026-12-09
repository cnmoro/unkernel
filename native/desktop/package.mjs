// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {packager} from '@electron/packager';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const [platform = process.platform, arch = process.arch] = process.argv.slice(2);
if (!['win32:x64', 'darwin:arm64', 'linux:x64'].includes(`${platform}:${arch}`)) throw new Error('Supported targets: win32 x64, darwin arm64, linux x64');
const runtime = process.env.KW_NATIVE_RUNTIME;
const assets = process.env.KW_NATIVE_ASSETS;
if (!runtime || !assets) throw new Error('Set KW_NATIVE_RUNTIME (native executable) and KW_NATIVE_ASSETS (base.cpio, debian.erofs, kwdata.kwsparse.gz)');
const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-package-'));
try {
    const app = path.join(stage, 'app'), resources = path.join(stage, 'native');
    await fs.mkdir(app); await fs.mkdir(resources);
    await fs.cp(path.join(here, 'dist'), path.join(app, 'dist'), {recursive: true});
    const pkg = JSON.parse(await fs.readFile(path.join(here, 'package.json'), 'utf8'));
    await fs.writeFile(path.join(app, 'package.json'), JSON.stringify({name: pkg.name, version: pkg.version, main: 'dist/main.cjs', license: pkg.license}));
    await fs.copyFile(runtime, path.join(resources, platform === 'win32' ? 'unkernel-native.exe' : 'unkernel-native'));
    const jitLibrary = platform === 'win32' ? 'wasmtime.dll' : platform === 'darwin' ? 'libwasmtime.dylib' : 'libwasmtime.so';
    try {await fs.copyFile(path.join(path.dirname(runtime), jitLibrary), path.join(resources, jitLibrary));}
    catch (error) {if (error.code !== 'ENOENT') throw error;}
    if (platform !== 'win32') await fs.chmod(path.join(resources, 'unkernel-native'), 0o755);
    if (process.env.KW_NATIVE_SMP_RUNTIME) {
        const name = platform === 'win32' ? 'unkernel-native-smp.exe' : 'unkernel-native-smp';
        await fs.copyFile(process.env.KW_NATIVE_SMP_RUNTIME, path.join(resources, name));
        if (platform !== 'win32') await fs.chmod(path.join(resources, name), 0o755);
    }
    for (const file of ['base.cpio', 'debian.erofs', 'kwdata.kwsparse.gz']) await fs.copyFile(path.join(assets, file), path.join(resources, file));
    if (platform === 'win32') {
        const deps = process.env.KW_WINDOWS_DEPS ?? path.join(root, 'vendor/toolchain/native-windows');
        for (const dll of ['libslirp-0.dll', 'libglib-2.0-0.dll', 'libintl-8.dll', 'libpcre2-8-0.dll', 'libiconv-2.dll']) await fs.copyFile(path.join(deps, 'mingw64/bin', dll), path.join(resources, dll));
        await fs.cp(path.join(deps, 'mingw64/share/licenses'), path.join(resources, 'licenses'), {recursive: true});
    }
    // Preserve upstream licensing. Release source archives are distributed
    // separately; do not describe this experimental package as signed/released.
    await fs.copyFile(path.join(root, 'LICENSE'), path.join(resources, 'LICENSE'));
    await fs.copyFile(path.join(root, 'native/README.md'), path.join(resources, 'README.md'));
    await fs.writeFile(path.join(resources, 'SOURCE.txt'), 'Source: https://github.com/cnmoro/unkernel/tree/feat/native-desktop\nBuild instructions: native/README.md\nWABT: https://github.com/WebAssembly/wabt/tree/1.0.39 (Apache-2.0)\nWindows libraries: https://repo.msys2.org/mingw/mingw64/; package pins in native/windows-deps.sh\nThis is an unsigned development build.\n');
    const sums = [];
    for (const name of await fs.readdir(resources)) {
        const file = path.join(resources, name); if (!(await fs.stat(file)).isFile()) continue;
        sums.push(`${createHash('sha256').update(await fs.readFile(file)).digest('hex')}  ${name}`);
    }
    await fs.writeFile(path.join(resources, 'SHA256SUMS'), sums.join('\n') + '\n');
    const result = await packager({dir: app, name: 'Unkernel Desktop', platform, arch, electronVersion: pkg.devDependencies.electron,
        out: process.env.KW_NATIVE_PACKAGES ?? path.join(root, 'vendor/build/native/packages'), overwrite: false,
        tmpdir: path.join(stage, 'packager'), extraResource: [resources], asar: true, prune: false, executableName: 'unkernel-desktop',
        ...(platform === 'win32' ? {win32metadata: {CompanyName: 'cnmoro', FileDescription: 'Unkernel native desktop'}} : {})});
    console.log(result.join('\n'));
} finally {await fs.rm(stage, {recursive: true, force: true});}
