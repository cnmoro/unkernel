// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {buildMacNetwork} from './build-macos-network.mjs';
import {macDevelopmentSigning} from '../desktop/macos-signing.mjs';
import {packager} from '../desktop/node_modules/@electron/packager/dist/index.js';
import {copyRuntimeDependencies} from '../desktop/runtime-deps.mjs';
import * as fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const here=path.dirname(fileURLToPath(import.meta.url)), repo=path.resolve(here,'../..'), desktop=path.join(repo,'native/desktop');
const [platform=process.platform, arch=process.arch]=process.argv.slice(2);
if (!['win32:x64','darwin:arm64','linux:x64'].includes(`${platform}:${arch}`)) throw new Error('Unsupported hardware desktop target');
const source=process.env.KW_QEMU_RUNTIME, image=process.env.KW_QEMU_IMAGE;
const bundledRuntime=process.env.KW_QEMU_BUNDLED_RUNTIME==='1';
if (bundledRuntime && platform!=='darwin') throw new Error('Bundled-runtime reuse currently supports macOS only');
if (!source || !image) throw new Error('Set KW_QEMU_RUNTIME to the QEMU distribution directory and KW_QEMU_IMAGE to the prepared Debian QCOW2');
const imageMetadata=JSON.parse(await fs.readFile(path.join(path.dirname(image),'image.json'),'utf8'));
if (imageMetadata.schema!==1 || imageMetadata.arch!==(arch==='arm64'?'arm64':'amd64')) throw new Error('The Debian image architecture does not match the package target');
if (platform==='darwin' && process.platform!=='darwin') throw new Error('macOS packaging must sign QEMU on a Mac');
const stage=await fs.mkdtemp(path.join(os.tmpdir(),'unkernel-qemu-package-'));
try {
    const app=path.join(stage,'app'), resources=path.join(stage,'qemu'); await fs.mkdir(app); await fs.mkdir(resources);
    await fs.cp(path.join(desktop,'dist'),path.join(app,'dist'),{recursive:true,dereference:true}); await copyRuntimeDependencies(app);
    const pkg=JSON.parse(await fs.readFile(path.join(desktop,'package.json'),'utf8'));
    await fs.writeFile(path.join(app,'package.json'),JSON.stringify({name:pkg.name,version:pkg.version,main:'dist/main.cjs',license:pkg.license}));
    const binary=platform==='win32'?'qemu-system-x86_64.exe':platform==='darwin'?'qemu-system-aarch64':'qemu-system-x86_64';
    const imageTool=platform==='win32'?'qemu-img.exe':'qemu-img';
    if (bundledRuntime) {
        // Rebuild the UI using a previously bundled, self-contained QEMU runtime.
        // Refresh image metadata, manifests, helper and checksums below.
        await fs.cp(source, resources, {recursive:true,dereference:true,filter:file => !['debian.qcow2','SHA256SUMS','build.json','qemu.json','image.json'].includes(path.basename(file))});
    } else if (platform==='win32') {
        // Only x86-64 system execution and disk tools are needed, plus their DLLs and firmware.
        for (const item of await fs.readdir(source,{withFileTypes:true})) {
            if (item.name===binary || item.name===imageTool || item.name.endsWith('.dll') || ['share','etc','lib','licenses','COPYING','COPYING.LIB','README.txt','README.rst','VERSION'].includes(item.name)) await fs.cp(path.join(source,item.name),path.join(resources,item.name),{recursive:true,dereference:true});
        }
    } else {
        for (const name of [binary,imageTool]) {await fs.copyFile(path.join(source,'bin',name),path.join(resources,name)); await fs.chmod(path.join(resources,name),0o755);}
        await fs.cp(path.join(source,'share/qemu'),path.join(resources,'share/qemu'),{recursive:true,dereference:true});
        if (platform==='darwin') execFileSync('python3',[path.join(desktop,'macos-libraries.py'),resources,'--qemu'],{stdio:'inherit'});
    }
    if (platform==='darwin') await buildMacNetwork(resources);
    const licenses=path.join(resources,'licenses'); await fs.mkdir(licenses,{recursive:true});
    for (const [name,file] of [
        ['noVNC','@novnc/novnc/LICENSE.txt'],['noVNC-MPL','@novnc/novnc/docs/LICENSE.MPL-2.0'],
        ['noVNC-BSD2','@novnc/novnc/docs/LICENSE.BSD-2-Clause'],['noVNC-BSD3','@novnc/novnc/docs/LICENSE.BSD-3-Clause'],
        ['noVNC-OFL','@novnc/novnc/docs/LICENSE.OFL-1.1'],['xterm','@xterm/xterm/LICENSE'],
        ['xterm-fit','@xterm/addon-fit/LICENSE'],['ws','ws/LICENSE'],['ssh2','ssh2/LICENSE']
    ]) await fs.copyFile(path.join(desktop,'node_modules',file),path.join(licenses,name+'.txt'));
    if (platform==='darwin' && !bundledRuntime) {
        // Homebrew keeps each dependency's notices with its installed formula.
        const dependencies=execFileSync('brew',['deps','--installed','qemu'],{encoding:'utf8'}).trim().split('\n').filter(Boolean);
        for (const formula of ['qemu',...dependencies]) {
            const prefix=execFileSync('brew',['--prefix',formula],{encoding:'utf8'}).trim();
            const destination=path.join(licenses,'homebrew',formula); await fs.mkdir(destination,{recursive:true});
            for(const file of await fs.readdir(prefix)) if (/^(copying|license|notice|authors|\.brew)/i.test(file)) await fs.cp(path.join(prefix,file),path.join(destination,file),{recursive:true,dereference:true});
        }
        await fs.writeFile(path.join(licenses,'homebrew-formulas.json'),execFileSync('brew',['info','--json=v2','qemu',...dependencies]));
    }
    await fs.writeFile(path.join(resources,'SOURCES.txt'),'Unkernel: https://github.com/cnmoro/unkernel\nQEMU: https://www.qemu.org/download/ and https://download.qemu.org/\nWindows build: https://github.com/stweil/qemu (11.1.0, qemu-w64-setup-20260811.exe)\nDebian packages and matching source: https://deb.debian.org/debian/ ; installed package copyrights: /usr/share/doc/*/copyright inside Debian\nHomebrew dependency sources: bundled licenses/homebrew-formulas.json (macOS)\n');
    await fs.copyFile(path.join(path.dirname(image),'image.json'),path.join(resources,'image.json'));
    await fs.copyFile(image,path.join(resources,'debian.qcow2'));
    const manifest={schema:1,arch:arch==='arm64'?'arm64':'amd64',binary,imageTool,dataDirectory:platform==='win32'?'share':'share/qemu',image:'debian.qcow2',...(platform==='darwin'?{firmware:'share/qemu/edk2-aarch64-code.fd',bridgeClient:'macos-network/socket_vmnet_client'}:{})};
    await fs.writeFile(path.join(resources,'qemu.json'),JSON.stringify(manifest,null,2));
    await fs.writeFile(path.join(resources,'build.json'),JSON.stringify({backend:'qemu',commit:execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(),dirty:!!execFileSync('git',['status','--porcelain','--untracked-files=no'],{cwd:repo,encoding:'utf8'}).trim(),platform,arch},null,2));
    await fs.copyFile(path.join(repo,'LICENSE'),path.join(resources,'LICENSE'));
    await fs.copyFile(path.join(here,'README.md'),path.join(resources,'README.md'));
    const sums=[];
    async function checksum(directory) {for (const item of await fs.readdir(directory,{withFileTypes:true})) {const file=path.join(directory,item.name);if(item.isDirectory()) await checksum(file);else if(item.isFile()){const hash=createHash('sha256');for await(const chunk of createReadStream(file)) hash.update(chunk);sums.push(hash.digest('hex')+'  '+path.relative(resources,file).split(path.sep).join('/'));}}}
    await checksum(resources);await fs.writeFile(path.join(resources,'SHA256SUMS'),sums.join('\n')+'\n');
    const result=await packager({dir:app,name:'Unkernel Desktop',executableName:'unkernel-desktop',platform,arch,electronVersion:pkg.devDependencies.electron,asar:true,prune:false,extraResource:[resources],out:process.env.KW_NATIVE_PACKAGES??path.join(repo,'vendor/build/qemu/packages'),overwrite:false,
        ...(platform==='darwin'?{osxSign:macDevelopmentSigning}:{})});
    console.log(result.join('\n'));
} finally {await fs.rm(stage,{recursive:true,force:true});}
