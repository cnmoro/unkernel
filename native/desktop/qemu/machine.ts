// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {spawn, execFile, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createServer, type Server as HttpServer} from 'node:http';
import {Duplex, Readable, Writable} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ssh2, {type Client as SshClient, type ClientChannel} from 'ssh2';
import {Qmp} from './qmp.ts';
import {accelerator, argumentsFor, resourcePath, shellQuote, sshForwardPort, lanMac, hostAudio, validateAudioOutput, validateVmResources, type AudioOutput, type QemuResources} from './config.ts';
import {serve9pConnections, type P9Server} from '../../../js/core/9p.ts';
import {nodeFs} from '../../../js/node/nodefs.ts';
import {FsError, type Fs} from '../../../js/core/fs.ts';
import {PtyError, type ExecOptions, type ExecResult, type Pty, type GuestSocket} from '../../../js/core/tty.ts';
import type {VsockConnection} from '../../../js/core/vsock.ts';

// Linux guest signal numbers follow the asm-generic ABI on x64 and arm64.
const guestSignals = [
    '', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS',
    'SIGFPE', 'SIGKILL', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM',
    'SIGTERM', 'SIGSTKFLT', 'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN',
    'SIGTTOU', 'SIGURG', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH',
    'SIGIO', 'SIGPWR', 'SIGSYS',
];
const run = promisify(execFile);
async function runDiskTool(tool: string, command: 'info' | 'resize', args: string[]) {
    const timeout = command === 'info' ? 60_000 : 300_000;
    try {
        return await run(tool, [command, ...args], {windowsHide: true, timeout, killSignal: 'SIGKILL'});
    } catch (error) {
        if ((error as {killed?: boolean}).killed) {
            throw new Error(`QEMU disk ${command} timed out after ${timeout / 1000} seconds`, {cause: error});
        }
        throw error;
    }
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const desktopAudioPackages = ['pulseaudio', 'pulseaudio-utils', 'alsa-utils', 'pavucontrol', 'xfce4-pulseaudio-plugin'];
async function checkResource(entry: keyof QemuResources, file: string, kind: 'file' | 'directory' | 'executable' = 'file') {
    const info = await fs.stat(file).catch(error => {
        throw new Error(`Cannot access QEMU resource "${entry}": ${file}`, {cause: error});
    });
    const type = kind === 'directory' ? 'directory' : 'file';
    if (type === 'directory' ? !info.isDirectory() : !info.isFile()) {
        throw new Error(`Expected a ${type} for QEMU resource "${entry}": ${file}`);
    }
    if (kind === 'executable' && process.platform !== 'win32') {
        await fs.access(file, fs.constants.X_OK).catch(error => {
            throw new Error(`QEMU resource "${entry}" is not executable: ${file}`, {cause: error});
        });
    }
}
async function readBootJson(file: string, invalid: string): Promise<unknown> {
    const limit = 64 * 1024;
    const info = await fs.stat(file);
    if (!info.isFile() || info.size > limit) throw new Error(invalid);
    // A file replaced with a FIFO after stat must not block startup.
    const input = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const opened = await input.stat();
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size > limit) {
            throw new Error(invalid);
        }
        const contents = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < contents.length) {
            const {bytesRead} = await input.read(contents, length, contents.length - length, length);
            if (!bytesRead) {
                try {return JSON.parse(contents.toString('utf8', 0, length));}
                catch {throw new Error(invalid);}
            }
            length += bytesRead;
        }
        throw new Error(invalid);
    } finally {
        await input.close();
    }
}
function joinOutput(chunks: Buffer[]) {
    const output = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
    }
    return output;
}
interface Identity {schema: 1; arch: string; id: string; mac: string; privateKey: string; publicKey: string; hostPrivate: string; hostPublic: string;}
function isIdentity(value: unknown): value is Identity {
    if (!value || typeof value !== 'object') return false;
    const identity: Partial<Identity> = value;
    return identity.schema === 1
        && (identity.arch === 'amd64' || identity.arch === 'arm64')
        && typeof identity.id === 'string' && /^[a-f0-9-]{36}$/i.test(identity.id)
        && typeof identity.mac === 'string' && /^52:54:00(?::[a-f0-9]{2}){3}$/i.test(identity.mac)
        && [identity.privateKey, identity.publicKey, identity.hostPrivate, identity.hostPublic]
            .every(key => typeof key === 'string' && key.trim().length > 0);
}
export interface QemuOptions {resources: string; storage?: string; memoryMiB: number; cpus: number; diskGiB: number; zramMiB: number; tap?: string; macBridgeSocket?: string; onLog?: (text: string) => void; testTcg?: boolean; audio?: AudioOutput;}

export class QemuMachine {
    child!: ChildProcessWithoutNullStreams;
    exited!: Promise<number>;
    private monitor!: Qmp;
    private ssh?: SshClient;
    private seed?: HttpServer;
    private files?: P9Server;
    private temporary?: string;
    private ended = false;
    private stderr = '';
    private config!: QemuResources;
    private identity!: Identity;
    private port = 0;
    private mounts = 0;
    private root = '';
    private audioSetup?: Promise<void>;
    private shuttingDown?: Promise<number>;
    private options: QemuOptions;
    private constructor(options: QemuOptions) {this.options = options;}
    static async start(options: QemuOptions) {
        const vm = new QemuMachine(options);
        try {
            await vm.launch();
            return vm;
        } catch (error) {
            if (vm.child) {
                // Give QEMU time to close the disk before escalating a failed launch.
                if (!vm.ended) vm.child.kill();
                const timer = setTimeout(() => {
                    if (!vm.ended) vm.child.kill('SIGKILL');
                }, 5000);
                try {await vm.exited;} finally {clearTimeout(timer);}
            } else {
                vm.seed?.close();
                if (vm.temporary) await fs.rm(vm.temporary, {recursive: true, force: true});
            }
            throw error;
        }
    }
    private log(text: string) {this.options.onLog?.(text);}
    private async launch() {
        const opts = this.options;
        if (opts.macBridgeSocket && (process.platform !== 'darwin' || opts.tap)) throw new Error('Mac bridge requires macOS and cannot be combined with TAP');
        if (opts.tap && process.platform !== 'win32') throw new Error('Ethernet bridging requires Windows');
        validateVmResources(opts.memoryMiB, opts.cpus);
        if (!Number.isInteger(opts.diskGiB) || opts.diskGiB < 12 || opts.diskGiB > 1024) throw new Error('Disk capacity must be between 12 and 1024 GiB');
        if (!Number.isInteger(opts.zramMiB) || opts.zramMiB < 0 || opts.zramMiB > opts.memoryMiB) throw new Error('Invalid compressed swap size');
        const audio = opts.audio ?? hostAudio(process.platform);
        validateAudioOutput(audio);
        this.config = await readBootJson(path.join(opts.resources, 'qemu.json'), 'Invalid QEMU resource manifest') as QemuResources;
        if (this.config?.schema !== 1 || !['amd64', 'arm64'].includes(this.config.arch)) throw new Error('Unsupported QEMU resource manifest');
        const accel = accelerator(process.platform, process.arch, this.config.arch, opts.testTcg);
        const binary = resourcePath(opts.resources, this.config.binary);
        const imageTool = resourcePath(opts.resources, this.config.imageTool);
        const image = resourcePath(opts.resources, this.config.image);
        const firmware = this.config.firmware === undefined ? undefined : resourcePath(opts.resources, this.config.firmware);
        const dataDirectory = this.config.dataDirectory === undefined ? undefined : resourcePath(opts.resources, this.config.dataDirectory);
        const bridgeClient = this.config.bridgeClient === undefined ? undefined : resourcePath(opts.resources, this.config.bridgeClient);
        if (opts.macBridgeSocket && !bridgeClient) throw new Error('This package does not contain the Mac bridge client');
        await Promise.all([
            checkResource('binary', binary, 'executable'),
            checkResource('imageTool', imageTool, 'executable'),
            firmware && checkResource('firmware', firmware),
            dataDirectory && checkResource('dataDirectory', dataDirectory, 'directory'),
            opts.macBridgeSocket && bridgeClient && checkResource('bridgeClient', bridgeClient, 'executable'),
        ]);
        this.root = opts.storage ?? (this.temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-qemu-')));
        const disk = path.join(this.root, `unkernel-qemu-${this.config.arch}.qcow2`);
        const identityFile = path.join(this.root, `unkernel-qemu-${this.config.arch}.json`);
        // Saved disk and identity links count as entries even when their targets are offline.
        const entryExists = (file: string) => fs.lstat(file).then(() => true, error => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
        const diskExists = await entryExists(disk);
        if (diskExists) {
            const diskInfo = await fs.stat(disk).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') throw new Error('The saved disk is unavailable. Restore it or its symlink target before starting the guest.', {cause: error});
                throw error;
            });
            if (!diskInfo.isFile()) throw new Error('The saved disk must be a regular file');
        } else {
            await checkResource('image', image);
        }
        await fs.mkdir(this.root, {recursive: true});
        try {
            const identity = await readBootJson(identityFile, 'Invalid VM identity file');
            if (!isIdentity(identity)) throw new Error('Invalid VM identity file');
            if (identity.arch !== this.config.arch) throw new Error('This saved installation uses a different processor architecture');
            this.identity = identity;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            if (await entryExists(identityFile)) throw new Error('The VM identity file points to an unavailable target. Restore it before starting the guest.');
            // Never create replacement credentials for an existing guest disk.
            if (diskExists || await entryExists(disk)) throw new Error('The VM identity file is missing. Restore it with the disk backup.');
            const user = ssh2.utils.generateKeyPairSync('ed25519'); const host = ssh2.utils.generateKeyPairSync('ed25519');
            const candidate: Identity = {schema: 1, arch: this.config.arch, id: randomUUID(), mac: '52:54:00:' + [...randomBytes(3)].map(x => x.toString(16).padStart(2,'0')).join(':'), privateKey: user.private, publicKey: user.public, hostPrivate: host.private, hostPublic: host.public};
            const temporaryIdentity = identityFile + '.' + randomUUID() + '.tmp';
            try {
                await fs.writeFile(temporaryIdentity, JSON.stringify(candidate), {flag: 'wx', mode: 0o600, flush: true});
                await fs.link(temporaryIdentity, identityFile);
            } finally {
                await fs.unlink(temporaryIdentity).catch(() => {});
            }
            this.identity = candidate;
        }
        const prepareDisk = async (file: string) => {
            const {stdout} = await runDiskTool(imageTool, 'info', ['--output=json', file]);
            let info;
            try {info = JSON.parse(stdout);}
            catch (cause) {throw new Error('QEMU image tool returned invalid disk information', {cause});}
            if (!info || typeof info !== 'object' || Array.isArray(info)) {
                throw new Error('QEMU image tool returned invalid disk information');
            }
            const externalDataFile = info['format-specific']?.data?.['data-file'];
            if (info.format !== 'qcow2' || info['backing-filename'] || externalDataFile !== undefined) {
                throw new Error('The saved disk must be a self-contained QCOW2 image');
            }
            const virtualSize = info['virtual-size'];
            if (!Number.isSafeInteger(virtualSize) || virtualSize <= 0) throw new Error('The QCOW2 image reports an invalid virtual size');
            if (virtualSize < opts.diskGiB * 1024 ** 3) {
                const size = `${opts.diskGiB}G`;
                // Only a disposable copy can be safely discarded after an interrupted resize.
                if (diskExists) await run(imageTool, ['resize', file, size], {windowsHide: true});
                else await runDiskTool(imageTool, 'resize', [file, size]);
            }
        };
        if (diskExists) {
            await prepareDisk(disk);
        } else {
            const temp = disk + '.' + randomUUID() + '.tmp';
            try {
                // A self-contained copy makes the selected folder portable.
                await fs.copyFile(image, temp);
                await prepareDisk(temp);
                const file = await fs.open(temp, 'r+'); try {await file.sync();} finally {await file.close();}
                await fs.link(temp, disk);
            } finally {await fs.unlink(temp).catch(() => {});}
        }
        const token = randomBytes(24).toString('hex');
        const cloud = {
            users: [{name: 'user', groups: 'sudo', shell: '/bin/bash', sudo: 'ALL=(ALL) NOPASSWD:ALL', lock_passwd: true, ssh_authorized_keys: [this.identity.publicKey]}],
            ssh_pwauth: false, ssh_keys: {ed25519_private: this.identity.hostPrivate, ed25519_public: this.identity.hostPublic},
            growpart: {mode: 'auto', devices: ['/'], ignore_growroot_disabled: false}, resize_rootfs: true,
        };
        this.seed = createServer((req, res) => {
            if (req.method !== 'GET') {res.writeHead(405).end(); return;}
            if (req.url === `/${token}/meta-data`) res.end(JSON.stringify({'instance-id': this.identity.id, 'local-hostname': 'unkernel'}));
            else if (req.url === `/${token}/user-data`) res.end('#cloud-config\n' + JSON.stringify(cloud));
            else if (req.url === `/${token}/vendor-data`) res.end('#cloud-config\n{}');
            else {res.writeHead(404).end();}
        });
        this.seed.listen(0, '127.0.0.1'); await once(this.seed, 'listening');
        const address = this.seed.address(); if (!address || typeof address === 'string') throw new Error('Cannot create guest configuration endpoint');
        const args = argumentsFor(this.config, opts.resources, disk, accel, opts.memoryMiB, opts.cpus, `http://10.0.2.2:${address.port}/${token}/`, this.identity.mac, path.join(this.root, 'boot.log'), opts.tap, !!opts.macBridgeSocket, audio);
        this.log(`Audio output: ${audio.driver}\n`);
        this.log(`Disk: ${disk}\n`);
        if (opts.tap) this.log(`Ethernet guest MAC ${lanMac(this.identity.mac)}; adapter ${opts.tap}\n`);
        this.log(`QEMU Debian ${this.config.arch}; accelerator=${accel}; ${opts.cpus} CPUs; ${opts.memoryMiB} MiB\n`);
        this.child = bridgeClient && opts.macBridgeSocket
            ? spawn(bridgeClient, [opts.macBridgeSocket, binary, ...args], {stdio: 'pipe', windowsHide: true})
            : spawn(binary, args, {stdio: 'pipe', windowsHide: true});
        this.child.stderr.on('data', data => {this.stderr = (this.stderr + data).slice(-16384); this.log(data.toString());});
        const parentExit = () => {if (!this.ended) this.child.kill();};
        process.once('exit', parentExit);
        this.exited = new Promise(resolve => {
            const finish = (code: number) => {
                if (this.ended) return; this.ended = true; process.off('exit', parentExit); this.ssh?.end(); this.files?.close(); this.seed?.close();
                const done = this.temporary ? fs.rm(this.temporary, {recursive: true, force: true}) : Promise.resolve();
                void done.catch(error => this.log(String(error))).finally(() => resolve(code));
            };
            this.child.on('error', error => {
                this.log(error.message);
                // A failed signal also emits 'error' while QEMU still owns the disk.
                if (this.child.pid === undefined) finish(255);
            });
            this.child.once('exit', code => finish(code ?? 255));
        });
        this.monitor = new Qmp(this.child);
        try {await this.monitor.ready;} catch (error) {
            const help = accel === 'whpx' ? 'Enable Windows Hypervisor Platform and CPU virtualization, then restart Windows.' : accel === 'hvf' ? 'Hardware virtualization requires an Apple Silicon Mac with Hypervisor Framework access.' : 'The requested hardware accelerator is unavailable.';
            throw new Error(`${help}\n${this.stderr || error}`);
        }
        this.port = sshForwardPort(await this.monitor.command('human-monitor-command', {'command-line': 'info usernet'}));
    }
    async ready(timeout = 180000) {
        const expected = ssh2.utils.parseKey(this.identity.hostPublic);
        if (expected instanceof Error || Array.isArray(expected)) throw new Error('Invalid saved guest host key');
        const hostKey = expected.getPublicSSH();
        const deadline = Date.now() + timeout;
        const stopped = new Error('The guest stopped during SSH startup');
        while (!this.ended) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            const ssh = new ssh2.Client();
            const connection = Promise.withResolvers<void>();
            const closed = new Error('Guest SSH connection closed during startup');
            const onStop = () => connection.reject(stopped);
            let startupError: Error | undefined;
            const failStartup = (error: Error) => {
                startupError ??= error;
                connection.reject(startupError);
            };
            const removeDisconnectListeners = () => {
                ssh.off('end', onDisconnect);
                ssh.off('close', onDisconnect);
            };
            const onDisconnect = () => {
                removeDisconnectListeners();
                if (this.ssh === ssh) this.ssh = undefined;
                else failStartup(closed);
            };
            ssh.once('ready', connection.resolve);
            // ssh2 can forward a socket error while a cancelled attempt tears down.
            ssh.on('error', error => {
                if (this.ssh === ssh) this.log(`Guest connection: ${error.message}\n`);
                else failStartup(error);
            });
            // ssh2 stops its protocol and clears its handshake timer on EOF.
            ssh.once('end', onDisconnect);
            ssh.once('close', onDisconnect);
            // Signal delivery can fail without stopping the running guest.
            this.child.once('exit', onStop);
            try {
                try {
                    ssh.connect({host: '127.0.0.1', port: this.port, username: 'user', privateKey: this.identity.privateKey, readyTimeout: Math.min(5000, remaining),
                        hostVerifier: (key: Buffer) => key.length === hostKey.length && timingSafeEqual(key, hostKey)});
                } catch (error) {
                    failStartup(error instanceof Error ? error : new Error(String(error)));
                }
                await connection.promise;
                if (startupError) throw startupError;
                if (this.ended) throw stopped;
                ssh.setNoDelay(true);
                this.ssh = ssh;
                break;
            } catch (error) {
                ssh.destroy();
                if (this.ended) throw stopped;
                if (Date.now() + 1000 >= deadline) throw error;
            } finally {
                ssh.off('ready', connection.resolve);
                if (this.ssh !== ssh) removeDisconnectListeners();
                this.child.off('exit', onStop);
            }
            if (this.ended) throw stopped;
            await new Promise<void>((resolve, reject) => {
                const cleanup = () => {
                    clearTimeout(timer);
                    this.child.off('exit', onStop);
                };
                const onStop = () => {cleanup(); reject(stopped);};
                const timer = setTimeout(() => {cleanup(); resolve();}, 1000);
                this.child.once('exit', onStop);
            });
        }
        if (!this.ssh || this.ended) throw new Error('Debian did not become ready. Inspect the boot log in the selected storage folder.');
        const result = await this.exec('/bin/sh', ['-ec', 'test -f /var/lib/unkernel-image-ready; command -v Xtigervnc; command -v systemctl']);
        if (result.exitCode !== 0) throw new Error('The guest image is not provisioned');
        const grow = await this.exec('/bin/sh', ['-ec', 'root=$(findmnt -n -o SOURCE /); parent=$(lsblk -ndo PKNAME "$root"); part=$(cat /sys/class/block/$(basename "$root")/partition); growpart "/dev/$parent" "$part" || [ "$?" = 1 ]; resize2fs "$root"'], {user: 'root'});
        if (grow.exitCode !== 0) throw new Error('Guest disk growth failed: ' + grow.stderr);
        await this.configureZram();
        this.seed?.close();
        this.log('Debian systemd and private guest control are ready.\n');
    }
    private async configureZram() {
        const amount = this.options.zramMiB;
        const command = amount ? `modprobe zram; echo ${amount * 1048576} > /sys/block/zram0/disksize; mkswap /dev/zram0; swapon -p 100 /dev/zram0` : 'true';
        const result = await this.exec('/bin/sh', ['-ec', command], {user: 'root'});
        if (result.exitCode !== 0) throw new Error('Could not configure compressed swap: ' + result.stderr);
    }
    exec(file: string, args?: string[], options?: ExecOptions & {encoding?: 'utf8'}): Promise<ExecResult>;
    exec(file: string, args: string[] | undefined, options: ExecOptions & {encoding: 'buffer'}): Promise<ExecResult<Uint8Array>>;
    exec(file: string, args: string[] | undefined, options: ExecOptions): Promise<ExecResult<string | Uint8Array>>;
    async exec(file: string, args: string[] = [], options: ExecOptions = {}) {
        if (!file) throw new TypeError('Guest command requires an executable');
        const {signal: abortSignal, user, cwd} = options;
        const abortError = () => new PtyError('ABORTED', 'Guest command was aborted', abortSignal?.reason);
        if (abortSignal?.aborted) throw abortError();
        if (this.ended) throw new PtyError('ECONNRESET', 'The guest has stopped');
        if (typeof user === 'number' && (!Number.isInteger(user) || user < 0 || user > 0xffffffff)) {
            throw new RangeError('Guest UID must be an unsigned 32-bit integer');
        }
        if (typeof user === 'string' && !/^[^\0:\n]{1,64}$/.test(user)) {
            throw new RangeError('Guest user must be a name of 1 to 64 characters without colon, newline or NUL');
        }
        if (cwd !== undefined && (!cwd || cwd.includes('\0'))) {
            throw new RangeError('Guest working directory cannot be empty or contain NUL');
        }
        const ssh = this.ssh;
        if (!ssh) throw new Error('Guest control is not connected');
        let argv = [file, ...args];
        const assignments: string[] = [];
        for (const [key, value] of Object.entries(options.env ?? {})) {
            if (!key || key.includes('=') || key.includes('\0')) {
                throw new TypeError('Invalid environment name');
            }
            if (value.includes('\0')) {
                throw new TypeError('Environment values cannot contain NUL');
            }
            assignments.push(key + '=' + value);
        }
        // Both exec and env parse options, and env treats names containing '=' as assignments.
        if (file.startsWith('-') || (assignments.length && file.includes('='))) {
            argv = ['/bin/bash', '-c', 'exec -- "$@"', 'bash', ...argv];
        }
        if (assignments.length) argv = ['/usr/bin/env', '--', ...assignments, ...argv];
        if (user !== undefined && user !== 'user') {
            // kwtty also treats decimal account strings of up to nine digits as UIDs.
            const numericUser = typeof user === 'number' || /^[0-9]{1,9}$/.test(user);
            const sudoUser = numericUser ? '#' + Number(user) : user;
            argv = ['sudo', '-n', '-u', sudoUser, '--', ...argv];
        }
        // Let sshd observe signals delivered to the command instead of a shell exit status.
        let command = 'exec ' + argv.map(shellQuote).join(' ');
        if (cwd !== undefined) {
            // Anchor relative paths to the SSH login directory and bypass CDPATH.
            const directory = cwd.startsWith('/') ? cwd : './' + cwd;
            // Match chdir when a symbolic link is followed by a parent component.
            command = 'cd -P ' + shellQuote(directory) + ' && ' + command;
        }
        return new Promise<ExecResult<string | Uint8Array>>((resolve, reject) => {
            let channel: ClientChannel | undefined;
            let finished = false;
            let releaseOutput: (() => void) | undefined;
            const finish = () => {
                finished = true;
                clearTimeout(timer);
                ssh.off('end', onClose);
                ssh.off('close', onClose);
                abortSignal?.removeEventListener('abort', onAbort);
                releaseOutput?.();
                releaseOutput = undefined;
            };
            const fail = (error: unknown) => {finish(); reject(error);};
            const onClose = () => fail(new PtyError('ECONNRESET', 'Guest SSH connection closed'));
            const onAbort = () => {
                fail(abortError());
                channel?.close();
            };
            const timer = setTimeout(() => {
                fail(new PtyError('ETIMEDOUT', 'Guest command timed out'));
                channel?.signal('KILL');
                channel?.close();
            }, options.timeout ?? 60000);
            const onChannel = (error: Error | undefined, stream: ClientChannel) => {
                if (finished) {if (!error) stream.close(); return;}
                if (error) {fail(error); return;}
                channel = stream;
                let stdout = '', stderr = '';
                const sizes = {stdout: 0, stderr: 0};
                const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
                const stdoutDecoder = new StringDecoder('utf8');
                const stderrDecoder = new StringDecoder('utf8');
                const stdoutChunks: Buffer[] = [];
                const stderrChunks: Buffer[] = [];
                const binary = options.encoding === 'buffer';
                const collect = (data: Buffer, name: 'stdout' | 'stderr') => {
                    if (finished) return;
                    sizes[name] += data.length;
                    if (sizes[name] > maxBuffer) {
                        fail(new PtyError('ENOBUFS', `Guest ${name} exceeded maxBuffer (${maxBuffer} bytes)`));
                        stream.close();
                        return;
                    }
                    if (binary) (name === 'stderr' ? stderrChunks : stdoutChunks).push(data);
                    else if (name === 'stderr') stderr += stderrDecoder.write(data);
                    else stdout += stdoutDecoder.write(data);
                };
                const onStdout = (data: Buffer) => collect(data, 'stdout');
                const onStderr = (data: Buffer) => collect(data, 'stderr');
                const onStreamError = (error?: Error | null) => {
                    if (!error || finished) return;
                    fail(error);
                    stream.close();
                };
                const onChannelClose = (code: number | null | undefined, signalName?: string) => {
                    if (finished) return;
                    if (code == null && !signalName) {
                        fail(new PtyError('ECONNRESET', 'Guest SSH channel closed without an exit status'));
                        return;
                    }
                    const signal = signalName ? guestSignals.indexOf(signalName) : -1;
                    const result = {
                        stdout: binary ? joinOutput(stdoutChunks) : stdout + stdoutDecoder.end(),
                        stderr: binary ? joinOutput(stderrChunks) : stderr + stderrDecoder.end(),
                        exitCode: code ?? null,
                        signal: signal > 0 ? signal : null,
                    };
                    finish();
                    resolve(result);
                };
                releaseOutput = () => {
                    // Both readables stay flowing while SSH acknowledges close.
                    stream.off('data', onStdout);
                    stream.stderr.off('data', onStderr);
                    stream.off('close', onChannelClose);
                    stdout = stderr = '';
                    stdoutChunks.length = stderrChunks.length = 0;
                };
                stream.on('data', onStdout);
                stream.stderr.on('data', onStderr);
                stream.once('error', onStreamError);
                stream.once('close', onChannelClose);
                stream.end(options.input, onStreamError);
            };
            ssh.once('end', onClose);
            ssh.once('close', onClose);
            abortSignal?.addEventListener('abort', onAbort, {once: true});
            try {ssh.exec(command, onChannel);}
            catch (error) {finish(); reject(error);}
        });
    }
    private openChannel<T>(
        open: (ssh: SshClient, reply: (error: Error | undefined, stream: ClientChannel) => void) => void,
        attach: (stream: ClientChannel, ssh: SshClient) => T,
        timeout = 10000,
    ) {
        const ssh = this.ssh;
        if (!ssh || this.ended) return Promise.reject(new Error('Guest control is not connected'));
        return new Promise<T>((resolve, reject) => {
            let settled = false;
            const finish = () => {
                settled = true;
                clearTimeout(timer);
                ssh.off('end', onClose);
                ssh.off('close', onClose);
            };
            const fail = (error: unknown) => {finish(); reject(error);};
            const onClose = () => fail(new Error('Guest SSH connection closed'));
            const timer = setTimeout(() => fail(new Error('Guest SSH channel timed out')), timeout);
            ssh.once('end', onClose);
            ssh.once('close', onClose);
            try {
                open(ssh, (error, stream) => {
                    if (settled) {
                        if (!error) stream.close();
                        return;
                    }
                    if (error) {fail(error); return;}
                    finish();
                    // SSH can disconnect before the awaiting caller resumes.
                    try {resolve(attach(stream, ssh));}
                    catch (error) {reject(error); stream.close();}
                });
            } catch (error) {fail(error);}
        });
    }
    async terminal(): Promise<Pty> {
        if (!this.ssh) throw new Error('Guest control is not connected');
        const stream = await new Promise<ClientChannel>((resolve, reject) => this.ssh!.shell({term: 'xterm-256color', cols: 80, rows: 24}, (error, stream) => error ? reject(error) : resolve(stream)));
        const output = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        const pty: Pty = {pid: 0, pts: 0, cols: 80, rows: 24, exitCode: null, version: 1, features: 0, output,
            ended: new Promise(resolve => stream.once('close', (code: number | undefined) => resolve(code === undefined ? {type: 'lost'} : {type: 'exit', code}))),
            write: data => new Promise<void>((resolve, reject) => stream.write(data, error => error ? reject(error) : resolve())),
            resize: (cols, rows) => {stream.setWindow(rows, cols, 0, 0);},
            kill: (signal = 'HUP') => {stream.signal(signal.replace(/^SIG/, ''));},
            close: async () => {stream.close();},
            [Symbol.asyncDispose]: async () => {stream.close();},
        };
        return pty;
    }
    connect(port: number, timeout?: number): Promise<GuestSocket> {
        return this.openChannel<GuestSocket>((ssh, reply) => ssh.forwardOut('127.0.0.1', 0, '127.0.0.1', port, reply), stream => ({
            port, closed: new Promise(resolve => stream.once('close', () => resolve('closed'))),
            [Symbol.asyncDispose]: async () => {stream.close();},
            readable: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
            writable: Writable.toWeb(stream) as WritableStream<Uint8Array>,
            close: async () => {stream.close();},
        }), timeout);
    }
    private async desktopAudio() {
        const audioPackages = await this.exec('/usr/bin/dpkg-query', ['--show', '--showformat=${db:Status-Abbrev}\\n', ...desktopAudioPackages]);
        if (audioPackages.exitCode !== 0 && audioPackages.exitCode !== 1) {
            const detail = audioPackages.stderr || (audioPackages.exitCode === null ? 'probe ended without an exit status' : `probe exited with status ${audioPackages.exitCode}`);
            throw new Error('Cannot check Debian sound packages: ' + detail);
        }
        // dpkg-query exits successfully for known packages even when they are only unpacked.
        const status = audioPackages.stdout.split('\n').filter(Boolean);
        if (audioPackages.exitCode === 1 || status.length < desktopAudioPackages.length || status.some(entry => !/^.i $/.test(entry))) await this.installDesktopAudio();
        await this.startDesktopAudio();
    }
    private async installDesktopAudio() {
        this.log('Installing Debian sound support for this saved installation (internet required)…\n');
        const install = await this.exec('/bin/sh', ['-ec', 'export DEBIAN_FRONTEND=noninteractive; apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=1 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update; apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=1 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y --no-install-recommends "$@"', 'install-audio', ...desktopAudioPackages], {user: 'root', timeout: 600000});
        if (install.exitCode !== 0) throw new Error('Cannot install Debian sound packages: ' + install.stderr);
    }
    private async startDesktopAudio() {
        const start = await this.exec('/bin/sh', ['-ec', 'usermod -aG audio user; uid=$(id -u user); runuser -u user -- env XDG_RUNTIME_DIR=/run/user/$uid pulseaudio --start --exit-idle-time=-1'], {user: 'root'});
        if (start.exitCode !== 0) throw new Error('Cannot start PulseAudio: ' + start.stderr);
        this.log('Debian audio server started.\n');
    }
    async desktop(_simpleBackground = false, {waitForAudio = false} = {}) {
        // Upgrade existing disks too: system services otherwise start in /
        // and XFCE launchers pass that directory on to new terminals.
        const home = await this.exec('/bin/sh', ['-ec', 'uid=$(id -u user); mkdir -p /etc/systemd/system/unkernel-desktop.service.d; printf "[Service]\\nWorkingDirectory=/home/user\\nSupplementaryGroups=audio\\nEnvironment=XDG_RUNTIME_DIR=/run/user/%s\\n" "$uid" > /etc/systemd/system/unkernel-desktop.service.d/working-directory.conf; systemctl daemon-reload'], {user: 'root'});
        if (home.exitCode !== 0) throw new Error('Cannot configure the Debian desktop session: ' + home.stderr);
        if (!this.audioSetup) {
            this.audioSetup = this.desktopAudio().finally(() => {this.audioSetup = undefined;});
            void this.audioSetup.catch(error => this.log(`Debian audio setup failed. Open the desktop again to retry. ${error}\n`));
        }
        const audioSetup = this.audioSetup;
        const result = await this.exec('/bin/systemctl', ['start', 'unkernel-desktop.service'], {user: 'root'});
        if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not start the desktop');
        if (waitForAudio) await audioSetup;
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
            let socket: GuestSocket;
            try {socket = await this.connect(5901, Math.min(10000, deadline - Date.now()));}
            catch (error) {
                if (!this.ssh || this.ended) throw error;
                const remaining = deadline - Date.now();
                if (remaining > 0) await delay(Math.min(500, remaining));
                continue;
            }
            const clipboard = new AbortController();
            try {
                const config = await Promise.race([
                    socket.closed,
                    this.exec('/usr/bin/tigervncconfig', ['-display', ':1', '-set', 'SendCutText=1', 'AcceptCutText=1', 'SendPrimary=0', 'SetPrimary=0'], {env: {XAUTHORITY: '/run/unkernel-desktop/Xauthority'}, signal: clipboard.signal}),
                ]);
                if (typeof config === 'string') throw new Error('Desktop socket closed during startup');
                if (config.exitCode !== 0) throw new Error('Cannot configure desktop clipboard: ' + config.stderr);
                return socket;
            } catch (error) {
                clipboard.abort(error);
                await socket.close();
                throw error;
            }
        }
        throw new Error('The desktop server did not become ready');
    }
    async desktopSettings(_outlines: boolean) {return 'QEMU guest; live window dragging and full XFCE desktop.\n';}
    async lanDhcp() {
        if (!this.options.tap && !this.options.macBridgeSocket) return;
        const configuration = `[Match]\nMACAddress=${lanMac(this.identity.mac)}\n[Network]\nDHCP=yes\n[DHCPv4]\nRouteMetric=10\n`;
        const setup = await this.exec('/bin/sh', ['-ec', 'mkdir -p /etc/systemd/network; cat > /etc/systemd/network/10-unkernel-lan.network; systemctl enable --now systemd-networkd; networkctl reload'], {user: 'root', input: configuration});
        if (setup.exitCode !== 0) throw new Error('Cannot configure Ethernet DHCP: ' + setup.stderr);
        this.log('Ethernet bridge configured for DHCP; inspect its address with ip -4 addr.\n');
    }
    async mount(folder: string, readOnly = true) {
        if (!this.ssh) throw new Error('Guest control is not connected');
        if (!this.files) {
            const ssh = this.ssh;
            let handler: ((connection: VsockConnection) => void) | undefined;
            const port = await new Promise<number>((resolve, reject) => ssh.forwardIn('127.0.0.1', 0, (error, port) => error ? reject(error) : resolve(port)));
            this.files = serve9pConnections(callback => {handler = callback; return {close: () => {try {ssh.unforwardIn('127.0.0.1', port, () => {});} catch { /* Guest SSH has already stopped during shutdown. */ }}};}, text => this.log(text));
            this.sharePort = port;
            ssh.on('tcp connection', (info, accept, reject) => {
                if (info.destIP !== '127.0.0.1' || info.destPort !== port || !handler) {reject(); return;}
                const stream = accept(); const web = Duplex.toWeb(stream);
                handler({localPort: port, remotePort: info.srcPort, readable: web.readable as ReadableStream<Uint8Array>, writable: web.writable,
                    close: () => stream.end(), reset: () => stream.destroy(), closed: new Promise(resolve => stream.once('close', () => resolve('closed')))});
            });
        }
        const base = nodeFs(folder);
        const guarded = new Proxy(base, {get(target, key) {const value = Reflect.get(target, key); if (typeof value !== 'function') return value; return (...args: unknown[]) => {for (const arg of args) if (typeof arg === 'string' && /[\\:\0]/.test(arg)) throw new FsError('EINVAL', 'Unsupported shared-folder path'); return value.apply(target, args);};}}) as Fs;
        const exported = this.files.add(guarded, {readOnly}); const target = '/mnt/folder' + ++this.mounts;
        const result = await this.exec('/bin/sh', ['-ec', `mkdir -p ${target}; mount -t 9p -o trans=tcp,port=${this.sharePort},version=9p2000.L,aname=${exported.name},msize=131072,cache=none${readOnly ? ',ro' : ''} 127.0.0.1 ${target}`], {user: 'root'});
        if (result.exitCode !== 0) {exported.remove(); throw new Error(result.stderr || 'Could not mount shared folder');}
        return target;
    }
    private sharePort = 0;
    shutdown() {
        if (this.ended) return this.exited;
        this.shuttingDown ??= this.waitForShutdown().finally(() => {this.shuttingDown = undefined;});
        return this.shuttingDown;
    }
    private async waitForShutdown() {
        const attempt = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.requestShutdown(attempt.signal).catch(error => {
                    // QMP can disconnect on process exit while disk cleanup is still pending.
                    if (!this.ended) throw error;
                }).then(() => this.exited),
                this.exited,
                new Promise<never>((_, reject) => {timer = setTimeout(() => reject(new Error('Linux has not shut down; the VM remains running to protect its disk')), 120000);}),
            ]);
        } finally {clearTimeout(timer); attempt.abort();}
    }
    private async requestShutdown(attempt: AbortSignal) {
        if (this.ssh) {
            try {
                const result = await this.exec('/bin/systemctl', ['poweroff'], {user: 'root', signal: attempt});
                if (result.exitCode !== 0) throw new Error(result.stderr || (result.exitCode === null ? 'Guest shutdown command ended without an exit status' : 'Guest shutdown command failed'));
            } catch (error) {
                if (attempt.aborted) return;
                this.log(`Guest shutdown: ${error}\n`);
                if (!this.ended) await this.monitor.command('system_powerdown');
            }
        } else await this.monitor.command('system_powerdown');
    }
}
