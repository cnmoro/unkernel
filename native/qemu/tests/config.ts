// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {test} from 'node:test';
import assert from 'node:assert/strict';
import childProcess, {type ExecFileOptions} from 'node:child_process';
import fs, {chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile} from 'node:fs/promises';
import {createRequire, syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {accelerator, argumentsFor, resourcePath, shellQuote, sshForwardPort, hostAudio} from '../../desktop/qemu/config.ts';
import {QemuMachine} from '../../desktop/qemu/machine.ts';

const requireFromDesktop = createRequire(new URL('../../desktop/package.json', import.meta.url));
const ssh2: typeof import('ssh2') = requireFromDesktop('ssh2');

test('invalid boot settings leave the selected storage untouched', async t => {
    const root = await mkdtemp(join(tmpdir(), 'unkernel-qemu-config-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const manifest = {
        schema: 1, arch: 'amd64', binary: 'qemu', imageTool: 'qemu-img', image: 'debian.qcow2',
    };
    const manifestPath = join(root, 'qemu.json');
    await writeFile(manifestPath, JSON.stringify(manifest));
    const generateKey = t.mock.method(ssh2.utils, 'generateKeyPairSync', () => {
        throw new Error('Boot attempted to initialize an identity');
    });
    const options = {
        resources: root, storage: join(root, 'storage'), testTcg: true,
        memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 512,
    };
    for (const [overrides, error] of [
        [{memoryMiB: 511}, /Invalid virtual machine resources/],
        [{cpus: 0}, /Invalid virtual machine resources/],
        [{diskGiB: 11}, /Disk capacity/],
        [{zramMiB: 4097}, /Invalid compressed swap size/],
    ] as const) {
        await assert.rejects(QemuMachine.start({...options, ...overrides}), error);
        assert.deepEqual(await readdir(root), ['qemu.json']);
    }
    for (const entry of ['binary', 'imageTool', 'image', 'firmware', 'dataDirectory']) {
        await writeFile(manifestPath, JSON.stringify({...manifest, [entry]: '../external'}));
        await assert.rejects(QemuMachine.start(options), /Invalid QEMU resource path/);
        assert.deepEqual(await readdir(root), ['qemu.json']);
    }
    for (const entry of ['binary', 'imageTool', 'image', 'firmware', 'dataDirectory', 'bridgeClient']) {
        for (const value of [42, null, '', 'file\0name']) {
            await writeFile(manifestPath, JSON.stringify({...manifest, [entry]: value}));
            await assert.rejects(QemuMachine.start(options), /Invalid QEMU resource path/);
            assert.deepEqual(await readdir(root), ['qemu.json']);
        }
    }
    await writeFile(manifestPath, 'null');
    await assert.rejects(QemuMachine.start(options), /Unsupported QEMU resource manifest/);
    const limit = 64 * 1024;
    const padded = JSON.stringify(manifest).padEnd(limit);
    await writeFile(manifestPath, padded + ' ');
    await assert.rejects(QemuMachine.start(options), /Invalid QEMU resource manifest/);
    await rm(manifestPath);
    await mkdir(manifestPath);
    await assert.rejects(QemuMachine.start(options), /Invalid QEMU resource manifest/);
    await rm(manifestPath, {recursive: true});
    await writeFile(manifestPath, padded);
    const open = fs.open;
    const mockOpen = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        const file = await open(...args);
        if (args[0] === manifestPath) {
            const stat = file.stat.bind(file);
            file.stat = (async () => {
                const info = await stat();
                await writeFile(manifestPath, padded + ' ');
                return info;
            }) as typeof stat;
        }
        return file;
    });
    syncBuiltinESMExports();
    try {
        await assert.rejects(QemuMachine.start(options), /Invalid QEMU resource manifest/);
    } finally {
        mockOpen.mock.restore();
        syncBuiltinESMExports();
    }
    await writeFile(manifestPath, padded);
    await assert.rejects(QemuMachine.start(options), /Cannot access QEMU resource/);
    assert.deepEqual(await readdir(root), ['qemu.json']);
    assert.equal(generateKey.mock.callCount(), 0);
});
test('invalid package resources leave guest storage untouched', async t => {
    const root = await mkdtemp(join(tmpdir(), 'unkernel-qemu-config-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const manifest = {
        schema: 1, arch: 'amd64', binary: 'qemu', imageTool: 'qemu-img',
        image: 'debian.qcow2', firmware: 'bios.bin', dataDirectory: 'data',
    };
    for (const file of [manifest.binary, manifest.imageTool]) {
        await writeFile(join(root, file), '', {mode: 0o700});
    }
    for (const file of [manifest.image, manifest.firmware]) {
        await writeFile(join(root, file), '', {mode: 0o600});
    }
    await mkdir(join(root, manifest.dataDirectory));
    const generateKey = t.mock.method(ssh2.utils, 'generateKeyPairSync', () => {
        throw new Error('Boot attempted to initialize an identity');
    });
    const options = {
        resources: root, storage: join(root, 'storage'), testTcg: true,
        memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 512,
    };
    await writeFile(join(root, 'qemu.json'), JSON.stringify(manifest));
    for (const audio of [
        {driver: 'wav', path: 'relative.wav'},
        {driver: 'wav', path: join(root, 'invalid\0.wav')},
    ] as const) {
        await assert.rejects(QemuMachine.start({...options, audio}), /Audio recording requires an absolute path/);
        assert.ok(!(await readdir(root)).includes('storage'));
    }
    for (const [entry, wrongType] of [
        ['binary', manifest.dataDirectory], ['imageTool', manifest.dataDirectory],
        ['image', manifest.dataDirectory], ['firmware', manifest.dataDirectory],
        ['dataDirectory', manifest.binary],
    ] as const) {
        for (const file of ['absent', wrongType]) {
            await writeFile(join(root, 'qemu.json'), JSON.stringify({...manifest, [entry]: file}));
            await assert.rejects(QemuMachine.start(options), new RegExp(`QEMU resource "${entry}"`));
            assert.ok(!(await readdir(root)).includes('storage'));
        }
    }
    if (process.platform !== 'win32') {
        await writeFile(join(root, 'qemu.json'), JSON.stringify(manifest));
        for (const entry of ['binary', 'imageTool'] as const) {
            const file = join(root, manifest[entry]);
            await chmod(file, 0o600);
            await assert.rejects(QemuMachine.start(options), new RegExp(`QEMU resource "${entry}" is not executable`));
            assert.ok(!(await readdir(root)).includes('storage'));
            await chmod(file, 0o700);
        }
    }
    if (process.platform === 'darwin') {
        const bridgeClient = 'bridge-client';
        await writeFile(join(root, bridgeClient), '', {mode: 0o600});
        await writeFile(join(root, 'qemu.json'), JSON.stringify({...manifest, bridgeClient}));
        await assert.rejects(QemuMachine.start({...options, macBridgeSocket: join(root, 'bridge.sock')}), /QEMU resource "bridgeClient" is not executable/);
        assert.ok(!(await readdir(root)).includes('storage'));
    }
    // An existing guest can reach the saved-disk checks without its template.
    await writeFile(join(root, 'qemu.json'), JSON.stringify({...manifest, image: 'absent'}));
    await mkdir(options.storage);
    await writeFile(join(options.storage, 'unkernel-qemu-amd64.qcow2'), '');
    await assert.rejects(QemuMachine.start(options), /VM identity file is missing/);
    assert.deepEqual(await readdir(options.storage), ['unkernel-qemu-amd64.qcow2']);
    if (process.platform !== 'win32') {
        await writeFile(join(root, 'qemu.json'), JSON.stringify(manifest));
        const disk = join(options.storage, 'unkernel-qemu-amd64.qcow2');
        await rm(disk);
        await symlink('offline-disk.qcow2', disk);
        await assert.rejects(QemuMachine.start(options), /The saved disk is unavailable/);
        assert.deepEqual(await readdir(options.storage), ['unkernel-qemu-amd64.qcow2']);
        assert.equal(await readlink(disk), 'offline-disk.qcow2');
        await rm(disk);
        await mkdir(disk);
        await assert.rejects(QemuMachine.start(options), /The saved disk must be a regular file/);
        assert.deepEqual(await readdir(options.storage), ['unkernel-qemu-amd64.qcow2']);
    }
    assert.equal(generateKey.mock.callCount(), 0);
});
test('fresh storage publishes only a validated and resized disk', {skip: process.platform === 'win32'}, async t => {
    const root = await mkdtemp(join(tmpdir(), 'unkernel-qemu-config-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    await writeFile(join(root, 'qemu.json'), JSON.stringify({
        schema: 1, arch: 'amd64', binary: 'qemu', imageTool: 'qemu-img', image: 'debian.qcow2',
    }));
    await writeFile(join(root, 'qemu'), '#!/bin/sh\necho fixture-emulator >&2\nexit 1\n', {mode: 0o700});
    await writeFile(join(root, 'qemu-img'), `#!/bin/sh
case "$1" in
    info) cat "$3" ;;
    resize)
        case "$(cat "$2")" in
            *fail-resize*) echo fixture-resize-failed >&2; exit 1 ;;
        esac
        printf resized > "$2"
        ;;
    *) exit 1 ;;
esac
`, {mode: 0o700});
    const generateKey = t.mock.method(ssh2.utils, 'generateKeyPairSync', () => ({
        private: 'fixture-private', public: 'fixture-public',
    }));
    const options = {
        resources: root, storage: join(root, 'storage'), testTcg: true,
        memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 512,
    };
    const template = join(root, 'debian.qcow2');
    const identity = 'unkernel-qemu-amd64.json';
    const disk = 'unkernel-qemu-amd64.qcow2';
    const externalDataDisk = {
        format: 'qcow2', 'virtual-size': 1024,
        'format-specific': {type: 'qcow2', data: {'data-file': 'guest-data.raw'}},
    };
    await writeFile(template, JSON.stringify({format: 'raw'}));
    await mkdir(options.storage);
    const identityPath = join(options.storage, identity);
    await symlink('offline-identity.json', identityPath);
    await assert.rejects(QemuMachine.start(options), /VM identity file points to an unavailable target/);
    assert.equal(await readlink(identityPath), 'offline-identity.json');
    assert.deepEqual(await readdir(options.storage), [identity]);
    assert.equal(generateKey.mock.callCount(), 0);
    await rm(identityPath);
    const originalWrite = fs.writeFile;
    const interruptedWrite = t.mock.method(fs, 'writeFile', async (...[file, , options]: Parameters<typeof originalWrite>) => {
        await originalWrite(file, '{', options);
        throw new Error('fixture identity write interrupted');
    });
    syncBuiltinESMExports();
    try {
        await assert.rejects(QemuMachine.start(options), /fixture identity write interrupted/);
        assert.deepEqual(await readdir(options.storage), []);
    } finally {
        interruptedWrite.mock.restore();
        syncBuiltinESMExports();
    }
    const malformedImageInfo = ['null', '[', '[]'];
    for (const invalidInfo of malformedImageInfo) {
        await writeFile(template, invalidInfo);
        await assert.rejects(QemuMachine.start(options), /QEMU image tool returned invalid disk information/);
        assert.deepEqual(await readdir(options.storage), [identity]);
    }
    for (const [info, error] of [
        [{format: 'raw'}, /self-contained QCOW2/],
        [{format: 'qcow2', 'backing-filename': 'base.qcow2'}, /self-contained QCOW2/],
        [externalDataDisk, /self-contained QCOW2/],
        [{format: 'qcow2'}, /invalid virtual size/],
        [{format: 'qcow2', 'virtual-size': '1024'}, /invalid virtual size/],
        [{format: 'qcow2', 'virtual-size': 0}, /invalid virtual size/],
        [{format: 'qcow2', 'virtual-size': 1024.5}, /invalid virtual size/],
        [{format: 'qcow2', 'virtual-size': 1024, marker: 'fail-resize'}, /fixture-resize-failed/],
    ] as const) {
        await writeFile(template, JSON.stringify(info));
        await assert.rejects(QemuMachine.start(options), error);
        assert.deepEqual(await readdir(options.storage), [identity]);
    }
    const validTemplate = JSON.stringify({format: 'qcow2', 'virtual-size': 1024});
    await writeFile(template, validTemplate);
    await assert.rejects(QemuMachine.start(options), /The requested hardware accelerator is unavailable/);
    assert.deepEqual((await readdir(options.storage)).sort(), [identity, disk]);
    assert.equal(await readFile(join(options.storage, disk), 'utf8'), 'resized');
    assert.equal(await readFile(template, 'utf8'), validTemplate);

    await rm(template);
    const savedPath = join(options.storage, disk);
    await rm(savedPath);
    const offlineDisk = join(root, 'offline-disk.qcow2');
    await symlink(offlineDisk, savedPath);
    await assert.rejects(QemuMachine.start(options), /The saved disk is unavailable/);
    assert.equal(await readlink(savedPath), offlineDisk);
    assert.equal(generateKey.mock.callCount(), 4);
    await writeFile(offlineDisk, validTemplate);
    await assert.rejects(QemuMachine.start(options), /The requested hardware accelerator is unavailable/);
    assert.equal(await readFile(offlineDisk, 'utf8'), 'resized');
    await rm(savedPath);
    await mkdir(savedPath);
    await assert.rejects(QemuMachine.start(options), /The saved disk must be a regular file/);
    assert.deepEqual(await readdir(savedPath), []);
    await rm(savedPath, {recursive: true});
    for (const invalidInfo of malformedImageInfo) {
        await writeFile(savedPath, invalidInfo);
        await assert.rejects(QemuMachine.start(options), /QEMU image tool returned invalid disk information/);
        assert.equal(await readFile(savedPath, 'utf8'), invalidInfo);
    }
    for (const [info, error] of [
        [externalDataDisk, /self-contained QCOW2/],
        [{format: 'qcow2'}, /invalid virtual size/],
    ] as const) {
        const invalidSavedDisk = JSON.stringify(info);
        await writeFile(join(options.storage, disk), invalidSavedDisk);
        await assert.rejects(QemuMachine.start(options), error);
        assert.equal(await readFile(join(options.storage, disk), 'utf8'), invalidSavedDisk);
    }
    await writeFile(join(options.storage, disk), validTemplate);
    await assert.rejects(QemuMachine.start({...options, audio: {driver: 'wav', path: 'relative.wav'}}), /Audio recording requires an absolute path/);
    assert.equal(await readFile(savedPath, 'utf8'), validTemplate);
    await assert.rejects(QemuMachine.start(options), /The requested hardware accelerator is unavailable/);
    assert.deepEqual((await readdir(options.storage)).sort(), [identity, disk]);
    assert.equal(await readFile(join(options.storage, disk), 'utf8'), 'resized');
    assert.equal(generateKey.mock.callCount(), 4);

    const fixtureIdentity = {
        schema: 1, arch: 'amd64', id: '00000000-0000-4000-8000-000000000000',
        mac: '52:54:00:00:00:00', privateKey: 'fixture-private', publicKey: 'fixture-public',
        hostPrivate: 'fixture-host-private', hostPublic: 'fixture-host-public',
    };
    await writeFile(join(options.storage, disk), validTemplate);
    for (const [invalidIdentity, error] of [
        ['{', /Invalid VM identity file/],
        ['null', /Invalid VM identity file/],
        [JSON.stringify({...fixtureIdentity, id: 123}), /Invalid VM identity file/],
        [JSON.stringify({...fixtureIdentity, hostPublic: undefined}), /Invalid VM identity file/],
        [JSON.stringify({...fixtureIdentity, privateKey: ' '}), /Invalid VM identity file/],
        [JSON.stringify({...fixtureIdentity, arch: 'arm64'}), /different processor architecture/],
    ] as const) {
        await writeFile(join(options.storage, identity), invalidIdentity);
        await assert.rejects(QemuMachine.start(options), error);
        assert.equal(await readFile(join(options.storage, disk), 'utf8'), validTemplate);
        assert.equal(await readFile(join(options.storage, identity), 'utf8'), invalidIdentity);
    }
    assert.equal(generateKey.mock.callCount(), 4);
    await rm(identityPath);
    await symlink('offline-identity.json', identityPath);
    await assert.rejects(QemuMachine.start(options), /VM identity file points to an unavailable target/);
    assert.equal(await readFile(savedPath, 'utf8'), validTemplate);
    assert.equal(await readlink(identityPath), 'offline-identity.json');
    const identityTarget = join(options.storage, 'offline-identity.json');
    await writeFile(identityTarget, JSON.stringify(fixtureIdentity));
    const originalStat = fs.stat;
    const growingIdentity = t.mock.method(fs, 'stat', async (...args: Parameters<typeof originalStat>) => {
        const info = await originalStat(...args);
        if (args[0] === identityPath) await fs.appendFile(identityTarget, ' '.repeat(65536));
        return info;
    });
    syncBuiltinESMExports();
    try {
        await assert.rejects(QemuMachine.start(options), /Invalid VM identity file/);
        assert.equal(await readFile(savedPath, 'utf8'), validTemplate);
    } finally {
        growingIdentity.mock.restore();
        syncBuiltinESMExports();
    }
    await writeFile(identityTarget, JSON.stringify(fixtureIdentity).padEnd(65536, ' '));
    await assert.rejects(QemuMachine.start(options), /The requested hardware accelerator is unavailable/);
    assert.equal(await readFile(savedPath, 'utf8'), 'resized');
    assert.equal(generateKey.mock.callCount(), 4);
});

test('disk preparation times out without publishing a partial new disk', {skip: process.platform === 'win32'}, async t => {
    const root = await mkdtemp(join(tmpdir(), 'unkernel-qemu-image-timeout-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    await writeFile(join(root, 'qemu.json'), JSON.stringify({
        schema: 1, arch: 'amd64', binary: 'qemu', imageTool: 'qemu-img', image: 'debian.qcow2',
    }));
    await writeFile(join(root, 'qemu'), '#!/bin/sh\necho fixture-emulator >&2\nexit 1\n', {mode: 0o700});
    await writeFile(join(root, 'qemu-img'), `#!/bin/sh
case "$1" in
    info)
        if [ "$(cat "$3")" = "stall-info" ]; then exec sleep 30; fi
        printf '{"format":"qcow2","virtual-size":1024}'
        ;;
    resize)
        if [ "$(cat "$2")" = "stall-resize" ]; then
            printf partial > "$2"
            exec sleep 30
        fi
        printf resized > "$2"
        ;;
    *) exit 1 ;;
esac
`, {mode: 0o700});
    t.mock.method(ssh2.utils, 'generateKeyPairSync', () => ({
        private: 'fixture-private', public: 'fixture-public',
    }));

    const originalExec = childProcess.execFile;
    const realExec = promisify(originalExec);
    let stalledCommand: string | undefined;
    childProcess.execFile = Object.assign(() => {
        throw new Error('Expected promisified execFile');
    }, {
        [promisify.custom]: (file: string, args: string[], options: ExecFileOptions) => {
            if (args[0] === 'resize' && !args[1]?.endsWith('.tmp')) {
                assert.equal(options.timeout, undefined);
                return realExec(file, args, options);
            }
            assert.equal(options?.timeout, args[0] === 'info' ? 60_000 : 300_000);
            assert.equal(options.killSignal, 'SIGKILL');
            return realExec(file, args, args[0] === stalledCommand ? {...options, timeout: 500} : options);
        },
    }) as unknown as typeof originalExec;
    syncBuiltinESMExports();
    try {
        const moduleUrl = new URL('../../desktop/qemu/machine.ts?disk-tool-timeout', import.meta.url);
        const {QemuMachine: TimeoutMachine} = await import(moduleUrl.href) as typeof import('../../desktop/qemu/machine.ts');
        const options = {
            resources: root, storage: join(root, 'storage'), testTcg: true,
            memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 512,
        };
        const template = join(root, 'debian.qcow2');
        for (const stage of ['info', 'resize']) {
            stalledCommand = stage;
            await writeFile(template, 'stall-' + stage);
            await assert.rejects(TimeoutMachine.start(options), new RegExp('QEMU disk ' + stage + ' timed out'));
            assert.deepEqual(await readdir(options.storage), ['unkernel-qemu-amd64.json']);
            assert.equal(await readFile(template, 'utf8'), 'stall-' + stage);
        }
        stalledCommand = undefined;
        await writeFile(template, 'valid');
        await assert.rejects(TimeoutMachine.start(options), /The requested hardware accelerator is unavailable/);
        const disk = join(options.storage, 'unkernel-qemu-amd64.qcow2');
        assert.equal(await readFile(disk, 'utf8'), 'resized');

        stalledCommand = 'info';
        await writeFile(disk, 'stall-info');
        await assert.rejects(TimeoutMachine.start(options), /QEMU disk info timed out/);
        assert.equal(await readFile(disk, 'utf8'), 'stall-info');

        stalledCommand = undefined;
        await writeFile(disk, 'valid');
        await assert.rejects(TimeoutMachine.start(options), /The requested hardware accelerator is unavailable/);
        assert.equal(await readFile(disk, 'utf8'), 'resized');
    } finally {
        childProcess.execFile = originalExec;
        syncBuiltinESMExports();
    }
});
test('failed monitor startup waits for exit after SIGTERM delivery fails', {skip: process.platform === 'win32'}, async t => {
    const root = await mkdtemp(join(tmpdir(), 'unkernel-qemu-launch-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    await writeFile(join(root, 'qemu.json'), JSON.stringify({
        schema: 1, arch: 'amd64', binary: 'qemu', imageTool: 'qemu-img', image: 'debian.qcow2',
    }));
    await writeFile(join(root, 'qemu-img'), "#!/bin/sh\nprintf '{\"format\":\"qcow2\",\"virtual-size\":12884901888}'\n", {mode: 0o700});
    await writeFile(join(root, 'debian.qcow2'), 'fixture disk');
    const pidFile = join(root, 'child.pid');
    const diskFile = join(root, 'guest-disk');
    await writeFile(join(root, 'qemu'), `#!/bin/sh
trap '' TERM
printf '%s' "$$" > ${shellQuote(pidFile)}
while [ "$#" -gt 0 ]; do
    if [ "$1" = "-blockdev" ]; then printf '%s' "$2" > ${shellQuote(diskFile)}; break; fi
    shift
done
exec 1>&-
exec sleep 30
`, {mode: 0o700});
    t.mock.method(ssh2.utils, 'generateKeyPairSync', () => ({
        private: 'fixture-private', public: 'fixture-public',
    }));

    const realSpawn = childProcess.spawn;
    const spawn = t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof realSpawn>) => {
        const child = realSpawn(...args);
        const kill = child.kill.bind(child);
        child.kill = (signal = 'SIGTERM') => {
            if (signal !== 'SIGTERM') return kill(signal);
            child.emit('error', new Error('Fixture could not deliver SIGTERM'));
            return false;
        };
        return child;
    });
    syncBuiltinESMExports();
    const startup = QemuMachine.start({
        resources: root, testTcg: true, memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 512,
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
        await assert.rejects(Promise.race([startup, new Promise((_, reject) => {
            deadline = setTimeout(() => reject(new Error('Fixture startup cleanup did not finish')), 20000);
        })]), /The requested hardware accelerator is unavailable/);
        const pid = Number(await readFile(pidFile, 'utf8'));
        assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
        const disk = JSON.parse(await readFile(diskFile, 'utf8')).file.filename;
        await assert.rejects(fs.stat(disk), {code: 'ENOENT'});
    } finally {
        clearTimeout(deadline);
        spawn.mock.calls[0]?.result?.kill('SIGKILL');
        spawn.mock.restore();
        syncBuiltinESMExports();
        await startup.catch(() => {});
    }
});
test('native sound uses output-only HDA and the host platform backend', () => {
    assert.equal(hostAudio('darwin').driver, 'coreaudio');
    assert.equal(hostAudio('win32').driver, 'dsound');
    const args = argumentsFor({schema: 1, arch: 'arm64', binary: 'qemu', imageTool: 'img', image: 'base'}, '/resources', '/disk', 'hvf', 4096, 2, 'http://10.0.2.2/seed/', '52:54:00:01:02:03', '/boot.log', undefined, false, {driver: 'wav', path: '/audio, test.wav'});
    assert.deepEqual(JSON.parse(args[args.indexOf('-audiodev') + 1]!), {driver: 'wav', path: '/audio, test.wav', id: 'sound', in: {voices: 0}});
    assert.ok(args.includes('hda-output,audiodev=sound'));
    assert.ok(!args.some(arg => /hda-(duplex|micro)/.test(arg)));
});
test('native guest architecture is required and hardware does not fall back silently', () => {
    assert.equal(accelerator('win32','x64','amd64'),'whpx');
    assert.equal(accelerator('darwin','arm64','arm64'),'hvf');
    assert.throws(()=>accelerator('win32','x64','arm64'),/architecture/);
    assert.throws(()=>accelerator('darwin','x64','amd64'),/unavailable/);
    assert.equal(accelerator('linux','x64','arm64',true),'tcg');
});
test('disk paths are JSON values and the control port is loopback only', () => {
    const args=argumentsFor({schema:1,arch:'amd64',binary:'qemu',imageTool:'img',image:'base'},'/resources','C:\\Users\\User, name\\disk.qcow2','whpx',8192,4,'http://10.0.2.2:1234/random/','52:54:00:12:34:56','boot.log');
    assert.equal(JSON.parse(args[args.indexOf('-blockdev')+1]!).file.filename,'C:\\Users\\User, name\\disk.qcow2');
    assert.ok(args.includes('user,id=management,hostfwd=tcp:127.0.0.1:0-:22'));
    assert.ok(!args.some(x=>x.includes('tcg')));
    assert.throws(()=>resourcePath('/resources','../external'));
});
test('SSH forward parsing and shell quoting do not reinterpret user values', () => {
    assert.equal(sshForwardPort('  TCP[HOST_FORWARD]  15  127.0.0.1  49201  10.0.2.15  22  0  0\n'),49201);
    assert.throws(()=>sshForwardPort('TCP[HOST_FORWARD] 15 0.0.0.0 49201 10.0.2.15 22 0 0'));
    assert.equal(shellQuote("a'b;$(uname)"),"'a'\\''b;$(uname)'");
    assert.throws(()=>shellQuote('x\0y'));
});

test('Windows TAP adapter names remain one JSON value', () => {
    const config = {schema: 1 as const, arch: 'amd64' as const, binary: 'qemu.exe', imageTool: 'qemu-img.exe', image: 'debian.qcow2'};
    const name = 'Local Ethernet,1';
    const args = argumentsFor(config, '/app', '/disk', 'whpx', 4096, 4, 'http://10.0.2.2/seed/', '52:54:00:01:02:03', '/boot.log', name);
    const lan = JSON.parse(args[args.lastIndexOf('-netdev') + 1]!);
    assert.equal(lan.ifname, name);
    assert.match(args.at(-1)!, /mac=52:54:00:01:02:83/);
});
