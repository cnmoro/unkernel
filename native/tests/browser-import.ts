// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Run the browser storage implementation with its Wasm guest under Node 24,
// then import that stopped session into the native runtime. No real user disk.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve, basename} from 'node:path';
import {createHash} from 'node:crypto';
import {createKernel} from '../../js/node.ts';
import {openFolderDisk, compactFolderDisk} from '../../js/web/folder-disk.ts';
import {importFolder} from '../import-folder.ts';
import {NativeMachine} from '../machine.ts';

const root = resolve(import.meta.dirname, '../..');
const dir = await fs.mkdtemp(join(tmpdir(), 'unkernel-migrate-'));
const locked = new Set<string>();
// Adapter for the browser File System Access API. Transactions and checkpoints
// are produced by the production FolderStore, not a test serialization.
function directory(path: string): FileSystemDirectoryHandle {
    function child(name: string) {assert.equal(basename(name), name); return join(path, name);}
    const handle = {
        kind: 'directory', name: basename(path),
        async getDirectoryHandle(name: string, options = {create: false}) {
            const sub = child(name); if (options.create) await fs.mkdir(sub, {recursive: true});
            return directory(sub);
        },
        async getFileHandle(name: string, options = {create: false}) {
            const file = child(name);
            if (options.create) {const f = await fs.open(file, 'a'); await f.close();}
            else await fs.access(file).catch(() => {throw new DOMException('Missing', 'NotFoundError');});
            return {
                kind: 'file', name,
                async getFile() {return new File([await fs.readFile(file)], name);},
                async createWritable() {
                    if (locked.has(file)) throw new DOMException('Locked', 'NoModificationAllowedError');
                    locked.add(file); let content: Blob | string = '';
                    return {
                        async write(value: Blob | string) {content = value;},
                        async close() {
                            await fs.writeFile(file + '.pending', typeof content === 'string' ? content : new Uint8Array(await content.arrayBuffer()));
                            await fs.rename(file + '.pending', file); locked.delete(file);
                        },
                        async abort() {locked.delete(file);},
                    };
                },
            };
        },
        async *entries() {for (const name of await fs.readdir(path)) yield [name, await handle.getFileHandle(name)];},
        async removeEntry(name: string) {await fs.unlink(child(name));},
    };
    return handle as unknown as FileSystemDirectoryHandle;
}
async function hashes(path: string) {
    return Object.fromEntries(await Promise.all((await fs.readdir(path)).sort().map(async name =>
        [name, createHash('sha256').update(await fs.readFile(join(path, name))).digest('hex')])));
}
let wasm: Awaited<ReturnType<typeof createKernel>> | undefined;
let native: NativeMachine | undefined;
let disk: Awaited<ReturnType<typeof openFolderDisk>> | undefined;
try {
    const folder = directory(dir);
    disk = await openFolderDisk(folder, await fs.readFile(process.env.NATIVE_TEMPLATE ?? join(root, 'vendor/build/disk/kwdata.kwsparse.gz')));
    wasm = await createKernel({
        kernel: await fs.readFile(process.env.BROWSER_KERNEL ?? join(root, 'vendor/build/bundle/unkernel.wasm')),
        initrd: await fs.readFile(process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio')),
        distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
        disks: [disk], memoryMiB: 2048, log: text => console.log(text),
    });
    const result = await wasm.exec('/bin/sh', ['-ec', `
mkdir -p /tmp/migration-package/DEBIAN /tmp/migration-package/usr/local/bin
printf 'Package: native-migration-fixture\nVersion: 1.0\nArchitecture: all\nMaintainer: Test <test@example.invalid>\nDescription: Persistence migration test\n' > /tmp/migration-package/DEBIAN/control
printf '#!/bin/sh\necho installed-before-migration\n' > /tmp/migration-package/usr/local/bin/migration-fixture
chmod 755 /tmp/migration-package/usr/local/bin/migration-fixture
dpkg-deb --build /tmp/migration-package /tmp/migration-package.deb
dpkg -i /tmp/migration-package.deb
mkdir -p /home/user/migration
printf 'browser session contents\n' > /home/user/migration/keep.txt
ln -s keep.txt /home/user/migration/link
chmod 640 /home/user/migration/keep.txt
sync
`], {user: 'root', timeout: 120000});
    assert.equal(result.exitCode, 0, result.stderr);
    await wasm.exec('/sbin/shutdown', ['-h', 'now'], {user: 'root'}).catch(() => {});
    assert.equal((await wasm.exited).code, 0);
    await disk.flush(); await disk.store!.close!();
    await compactFolderDisk(folder, true);
    const source = join(dir, 'unkernel-data'), before = await hashes(source);
    const destination = join(dir, 'imported.img');
    await importFolder(source, destination);
    assert.deepEqual(await hashes(source), before, 'Import modified the browser session');
    native = await NativeMachine.start({
        executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host/unkernel-native'),
        initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio'),
        distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
        data: destination, memoryMiB: 2048, timeout: 180,
        onConsole: text => process.stdout.write(text), onLog: text => process.stderr.write(text),
    });
    await native.ready();
    const restored = await native.exec('/bin/sh', ['-ec', `
test "$(dpkg-query -W -f='\${Status}' native-migration-fixture)" = 'install ok installed'
test "$(migration-fixture)" = installed-before-migration
test "$(cat /home/user/migration/link)" = 'browser session contents'
test "$(stat -c %a /home/user/migration/keep.txt)" = 640
echo native-write > /home/user/migration/native.txt
sync
`], {user: 'root'});
    assert.equal(restored.exitCode, 0, restored.stderr);
    assert.equal(await native.shutdown(), 0);
    assert.deepEqual(await hashes(source), before, 'Native writes changed the original browser session');
    console.log('NATIVE_BROWSER_PACKAGE_IMPORT_PASS');
} finally {
    if (native && native.child.exitCode === null && native.child.signalCode === null) {native.child.kill('SIGKILL'); await native.exited;}
    await wasm?.stop({reason: 'migration test cleanup'});
    await disk?.store?.close?.().catch(() => {});
    await fs.rm(dir, {recursive: true, force: true});
}
