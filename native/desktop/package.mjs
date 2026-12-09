// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {copyRuntimeDependencies} from './runtime-deps.mjs';
import {packager} from '@electron/packager';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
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
    await copyRuntimeDependencies(app);
    const pkg = JSON.parse(await fs.readFile(path.join(here, 'package.json'), 'utf8'));
    await fs.writeFile(path.join(app, 'package.json'), JSON.stringify({name: pkg.name, version: pkg.version, main: 'dist/main.cjs', license: pkg.license}));
    await fs.copyFile(runtime, path.join(resources, platform === 'win32' ? 'unkernel-native.exe' : 'unkernel-native'));
    for (const [binary, name] of [[runtime, 'runtime-build.txt'], [process.env.KW_NATIVE_SMP_RUNTIME, 'runtime-smp-build.txt']]) {
        if (!binary) continue;
        const info = path.join(path.dirname(binary), 'native-build.txt');
        try {
            const text = await fs.readFile(info, 'utf8');
            const optimization = text.match(/-O[0-3szg]/g)?.at(-1);
            if (optimization && !['-O2', '-O3'].includes(optimization)) throw new Error(`Rebuild ${binary} with Release -O3 before packaging (found ${optimization})`);
            await fs.writeFile(path.join(resources, name), text);
        } catch (error) {if (error.code !== 'ENOENT') throw error;}
    }
    const jitLibrary = platform === 'win32' ? 'wasmtime.dll' : platform === 'darwin' ? 'libwasmtime.dylib' : 'libwasmtime.so';
    let hasJit = false;
    let jitHash;
    for (const binary of [runtime, process.env.KW_NATIVE_SMP_RUNTIME, process.env.KW_NATIVE_ANDROID_RUNTIME, process.env.KW_NATIVE_ANDROID_SMP_RUNTIME].filter(Boolean)) {
        const library = path.join(path.dirname(binary), jitLibrary);
        let bytes;
        try {bytes = await fs.readFile(library);} catch (error) {if (error.code === 'ENOENT') continue; throw error;}
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (jitHash && jitHash !== hash) throw new Error('The selected native runtimes have incompatible Wasmtime libraries');
        if (!hasJit) await fs.copyFile(library, path.join(resources, jitLibrary));
        hasJit = true; jitHash = hash;
    }
    if (platform !== 'win32') await fs.chmod(path.join(resources, 'unkernel-native'), 0o755);
    if (process.env.KW_NATIVE_SMP_RUNTIME) {
        const name = platform === 'win32' ? 'unkernel-native-smp.exe' : 'unkernel-native-smp';
        await fs.copyFile(process.env.KW_NATIVE_SMP_RUNTIME, path.join(resources, name));
        if (platform !== 'win32') await fs.chmod(path.join(resources, name), 0o755);
    }
    const androidRuntime = process.env.KW_NATIVE_ANDROID_RUNTIME;
    const androidAssets = process.env.KW_NATIVE_ANDROID_ASSETS;
    if (!!androidRuntime !== !!androidAssets || (process.env.KW_NATIVE_ANDROID_SMP_RUNTIME && !androidRuntime)) throw new Error('Android packaging requires KW_NATIVE_ANDROID_RUNTIME and KW_NATIVE_ANDROID_ASSETS together');
    if (androidRuntime) {
        const name = platform === 'win32' ? 'unkernel-native-android.exe' : 'unkernel-native-android';
        await fs.copyFile(androidRuntime, path.join(resources, name));
        if (platform !== 'win32') await fs.chmod(path.join(resources, name), 0o755);
        if (process.env.KW_NATIVE_ANDROID_SMP_RUNTIME) {
            const smpName = platform === 'win32' ? 'unkernel-native-android-smp.exe' : 'unkernel-native-android-smp';
            await fs.copyFile(process.env.KW_NATIVE_ANDROID_SMP_RUNTIME, path.join(resources, smpName));
            if (platform !== 'win32') await fs.chmod(path.join(resources, smpName), 0o755);
        }
        await fs.copyFile(path.join(androidAssets, 'base.cpio'), path.join(resources, 'android-base.cpio'));
        await fs.copyFile(path.join(androidAssets, 'android.erofs'), path.join(resources, 'android.erofs'));
    }
    for (const file of ['base.cpio', 'debian.erofs', 'kwdata.kwsparse.gz']) await fs.copyFile(path.join(assets, file), path.join(resources, file));
    if (platform === 'win32') {
        const deps = process.env.KW_WINDOWS_DEPS ?? path.join(root, 'vendor/toolchain/native-windows');
        for (const dll of ['libslirp-0.dll', 'libglib-2.0-0.dll', 'libintl-8.dll', 'libpcre2-8-0.dll', 'libiconv-2.dll']) await fs.copyFile(path.join(deps, 'mingw64/bin', dll), path.join(resources, dll));
        await fs.cp(path.join(deps, 'mingw64/share/licenses'), path.join(resources, 'licenses'), {recursive: true});
    }
    // Preserve upstream licensing. Release source archives are distributed
    // separately; do not describe this experimental package as signed/released.
    const licenses = path.join(resources, 'licenses'); await fs.mkdir(licenses, {recursive: true});
    await fs.copyFile(path.join(root, 'vendor/src/wabt-native/LICENSE'), path.join(licenses, 'WABT.txt'));
    for (const [name, file] of [
        ['noVNC', '@novnc/novnc/LICENSE.txt'], ['noVNC-MPL', '@novnc/novnc/docs/LICENSE.MPL-2.0'],
        ['noVNC-BSD2', '@novnc/novnc/docs/LICENSE.BSD-2-Clause'], ['noVNC-BSD3', '@novnc/novnc/docs/LICENSE.BSD-3-Clause'],
        ['noVNC-OFL', '@novnc/novnc/docs/LICENSE.OFL-1.1'], ['xterm', '@xterm/xterm/LICENSE'],
        ['xterm-fit', '@xterm/addon-fit/LICENSE'], ['ws', 'ws/LICENSE'],
    ]) await fs.copyFile(path.join(here, 'node_modules', file), path.join(licenses, `${name}.txt`));
    if (hasJit) {
        const target = platform === 'win32' ? 'x86_64-windows' : platform === 'darwin' ? 'aarch64-macos' : 'x86_64-linux';
        const license = process.env.KW_NATIVE_WASMTIME_LICENSE ?? path.join(root, `vendor/toolchain/wasmtime-${target}/wasmtime-v48.0.11-${target}-c-api/LICENSE`);
        await fs.copyFile(license, path.join(licenses, 'Wasmtime.txt'));
    }
    await fs.writeFile(path.join(resources, 'build.json'), JSON.stringify({
        commit: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
        dirty: !!execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {cwd: root, encoding: 'utf8'}).trim(),
        platform, arch, version: pkg.version, android: !!androidRuntime, jit: hasJit, smp: !!process.env.KW_NATIVE_SMP_RUNTIME,
    }, null, 2));
    await fs.copyFile(path.join(root, 'LICENSE'), path.join(resources, 'LICENSE'));
    await fs.copyFile(path.join(root, 'native/README.md'), path.join(resources, 'README.md'));
    await fs.writeFile(path.join(resources, 'SOURCE.txt'), 'Source: https://github.com/cnmoro/unkernel/tree/feat/native-desktop\nBuild instructions: native/README.md\nWABT: https://github.com/WebAssembly/wabt/tree/1.0.39 (Apache-2.0)\nWindows libraries: https://repo.msys2.org/mingw/mingw64/; package pins in native/windows-deps.sh\nThis is an unsigned development build.\n');
    if (platform === 'darwin') execFileSync('python3', [path.join(here, 'macos-libraries.py'), resources], {stdio: 'inherit'});
    const sums = [];
    for (const name of await fs.readdir(resources)) {
        const file = path.join(resources, name); if (!(await fs.stat(file)).isFile()) continue;
        sums.push(`${createHash('sha256').update(await fs.readFile(file)).digest('hex')}  ${name}`);
    }
    await fs.writeFile(path.join(resources, 'SHA256SUMS'), sums.join('\n') + '\n');
    const result = await packager({dir: app, name: 'Unkernel Desktop', platform, arch, electronVersion: pkg.devDependencies.electron,
        out: process.env.KW_NATIVE_PACKAGES ?? path.join(root, 'vendor/build/native/packages'), overwrite: false,
        tmpdir: path.join(stage, 'packager'), extraResource: [resources], asar: true, prune: false, executableName: 'unkernel-desktop',
        ...(platform === 'darwin' ? {osxSign: {identity: '-', identityValidation: false,
            // Ad-hoc identities have no Team ID; keep hardened runtime but allow bundled libraries.
            optionsForFile: () => ({hardenedRuntime: true, entitlements: ['com.apple.security.cs.allow-jit', 'com.apple.security.cs.disable-library-validation']}), preAutoEntitlements: false, preEmbedProvisioningProfile: false, continueOnError: false,
            // Native Mach-O files were already signed and checksummed above.
            ignore: file => file.includes('/Contents/Resources/native/')}} : {}),
        ...(platform === 'win32' ? {win32metadata: {CompanyName: 'cnmoro', FileDescription: 'Unkernel native desktop'}} : {})});
    console.log(result.join('\n'));
} finally {await fs.rm(stage, {recursive: true, force: true});}
