// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {spawn, execFile, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createServer, type Server as HttpServer} from 'node:http';
import {Duplex, Readable, Writable} from 'node:stream';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ssh2, {type Client as SshClient, type ClientChannel} from 'ssh2';
import {Qmp} from './qmp.ts';
import {accelerator, argumentsFor, resourcePath, shellQuote, sshForwardPort, lanMac, hostAudio, type AudioOutput, type QemuResources} from './config.ts';
import {serve9pConnections, type P9Server} from '../../../js/core/9p.ts';
import {nodeFs} from '../../../js/node/nodefs.ts';
import {FsError, type Fs} from '../../../js/core/fs.ts';
import type {ExecOptions, Pty, GuestSocket} from '../../../js/core/tty.ts';
import type {VsockConnection} from '../../../js/core/vsock.ts';
const run = promisify(execFile);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
interface Identity {schema: 1; arch: string; id: string; mac: string; privateKey: string; publicKey: string; hostPrivate: string; hostPublic: string;}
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
    private options: QemuOptions;
    private constructor(options: QemuOptions) {this.options = options;}
    static async start(options: QemuOptions) {
        const vm = new QemuMachine(options);
        try {await vm.launch(); return vm;} catch (error) {if (vm.child) {vm.child.kill(); await vm.exited;} vm.seed?.close(); if (vm.temporary) await fs.rm(vm.temporary, {recursive: true, force: true}); throw error;}
    }
    private log(text: string) {this.options.onLog?.(text);}
    private async launch() {
        const opts = this.options;
        if (opts.macBridgeSocket && (process.platform !== 'darwin' || opts.tap)) throw new Error('Mac bridge requires macOS and cannot be combined with TAP');
        if (opts.tap && process.platform !== 'win32') throw new Error('Ethernet bridging requires Windows');
        this.config = JSON.parse(await fs.readFile(path.join(opts.resources, 'qemu.json'), 'utf8'));
        if (this.config.schema !== 1 || !['amd64', 'arm64'].includes(this.config.arch)) throw new Error('Unsupported QEMU resource manifest');
        const accel = accelerator(process.platform, process.arch, this.config.arch, opts.testTcg);
        this.root = opts.storage ?? (this.temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-qemu-')));
        await fs.mkdir(this.root, {recursive: true});
        const disk = path.join(this.root, `unkernel-qemu-${this.config.arch}.qcow2`);
        const identityFile = path.join(this.root, `unkernel-qemu-${this.config.arch}.json`);
        try {if ((await fs.stat(identityFile)).size > 65536) throw new Error('Invalid VM identity file'); this.identity = JSON.parse(await fs.readFile(identityFile, 'utf8'));}
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            // Never create replacement credentials for an existing guest disk.
            if (await fs.stat(disk).catch(() => false)) throw new Error('The VM identity file is missing. Restore it with the disk backup.');
            const user = ssh2.utils.generateKeyPairSync('ed25519'); const host = ssh2.utils.generateKeyPairSync('ed25519');
            const candidate: Identity = {schema: 1, arch: this.config.arch, id: randomUUID(), mac: '52:54:00:' + [...randomBytes(3)].map(x => x.toString(16).padStart(2,'0')).join(':'), privateKey: user.private, publicKey: user.public, hostPrivate: host.private, hostPublic: host.public};
            await fs.writeFile(identityFile, JSON.stringify(candidate), {flag: 'wx', mode: 0o600}); this.identity = candidate;
        }
        if (this.identity.schema !== 1 || this.identity.arch !== this.config.arch || !/^[a-f0-9-]{36}$/i.test(this.identity.id) || !/^52:54:00(?::[a-f0-9]{2}){3}$/i.test(this.identity.mac)) throw new Error('This saved installation uses a different processor architecture');
        const imageTool = resourcePath(opts.resources, this.config.imageTool);
        if (!Number.isInteger(opts.diskGiB) || opts.diskGiB < 12 || opts.diskGiB > 1024) throw new Error('Disk capacity must be between 12 and 1024 GiB');
        if (!await fs.stat(disk).catch(() => false)) {
            const temp = disk + '.' + randomUUID() + '.tmp';
            try {
                // A self-contained copy makes the selected folder portable. No backing paths.
                await fs.copyFile(resourcePath(opts.resources, this.config.image), temp);
                const file = await fs.open(temp, 'r+'); try {await file.sync();} finally {await file.close();}
                await fs.link(temp, disk);
            } finally {await fs.unlink(temp).catch(() => {});}
        }
        const info = JSON.parse((await run(imageTool, ['info', '--output=json', disk], {windowsHide: true})).stdout);
        if (info.format !== 'qcow2' || info['backing-filename']) throw new Error('The saved disk must be a self-contained QCOW2 image');
        if (info['virtual-size'] < opts.diskGiB * 1024 ** 3) await run(imageTool, ['resize', disk, `${opts.diskGiB}G`], {windowsHide: true});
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
        const audio = opts.audio ?? hostAudio(process.platform);
        const args = argumentsFor(this.config, opts.resources, disk, accel, opts.memoryMiB, opts.cpus, `http://10.0.2.2:${address.port}/${token}/`, this.identity.mac, path.join(this.root, 'boot.log'), opts.tap, !!opts.macBridgeSocket, audio);
        this.log(`Audio output: ${audio.driver}\n`);
        this.log(`Disk: ${disk}\n`);
        if (opts.tap) this.log(`Ethernet guest MAC ${lanMac(this.identity.mac)}; adapter ${opts.tap}\n`);
        this.log(`QEMU Debian ${this.config.arch}; accelerator=${accel}; ${opts.cpus} CPUs; ${opts.memoryMiB} MiB\n`);
        const binary = resourcePath(opts.resources, this.config.binary);
        if (opts.macBridgeSocket && !this.config.bridgeClient) throw new Error('This package does not contain the Mac bridge client');
        this.child = opts.macBridgeSocket
            ? spawn(resourcePath(opts.resources, this.config.bridgeClient!), [opts.macBridgeSocket, binary, ...args], {stdio: 'pipe', windowsHide: true})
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
            this.child.once('error', error => {this.log(error.message); finish(255);});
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
        while (!this.ended && Date.now() < deadline) {
            const ssh = new ssh2.Client();
            try {
                await new Promise<void>((resolve, reject) => {
                    ssh.once('ready', resolve); ssh.on('error', reject);
                    ssh.connect({host: '127.0.0.1', port: this.port, username: 'user', privateKey: this.identity.privateKey, readyTimeout: 5000,
                        hostVerifier: (key: Buffer) => key.length === hostKey.length && timingSafeEqual(key, hostKey)});
                });
                this.ssh = ssh; ssh.setNoDelay(true); ssh.on('error', error => this.log(`Guest connection: ${error.message}\n`));
                break;
            } catch (error) {ssh.destroy(); if (Date.now() + 1000 >= deadline) throw error; await delay(1000);}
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
        if (!Number.isInteger(amount) || amount < 0 || amount > this.options.memoryMiB) throw new Error('Invalid compressed swap size');
        const command = amount ? `modprobe zram; echo ${amount * 1048576} > /sys/block/zram0/disksize; mkswap /dev/zram0; swapon -p 100 /dev/zram0` : 'true';
        const result = await this.exec('/bin/sh', ['-ec', command], {user: 'root'});
        if (result.exitCode !== 0) throw new Error('Could not configure compressed swap: ' + result.stderr);
    }
    exec(file: string, args: string[] = [], options: ExecOptions = {}) {
        if (!this.ssh) return Promise.reject(new Error('Guest control is not connected'));
        let argv = [file, ...args];
        if (options.env) argv = ['/usr/bin/env', ...Object.entries(options.env).map(([key,value]) => {if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid environment name'); return key + '=' + value;}), ...argv];
        if (options.user !== undefined && options.user !== 'user') argv = ['sudo', '-n', '-u', String(options.user), '--', ...argv];
        let command = argv.map(shellQuote).join(' ');
        if (options.cwd) command = 'cd ' + shellQuote(options.cwd) + ' && ' + command;
        return new Promise<{stdout: string; stderr: string; exitCode: number | null; signal: number | null}>((resolve, reject) => {
            this.ssh!.exec(command, (error, stream) => {
                if (error) {reject(error); return;}
                const timer = setTimeout(() => {stream.signal('KILL'); stream.close(); reject(new Error('Guest command timed out'));}, options.timeout ?? 60000);
                let stdout = '', stderr = '', size = 0;
                const collect = (data: Buffer, isError: boolean) => {size += data.length; if (size > (options.maxBuffer ?? 64 * 1024 * 1024)) {stream.close(); clearTimeout(timer); reject(new Error('Guest output exceeded its limit')); return;} if (isError) stderr += data; else stdout += data;};
                stream.on('data', (data: Buffer) => collect(data, false)); stream.stderr.on('data', (data: Buffer) => collect(data, true));
                stream.once('error', (error: Error) => {clearTimeout(timer); reject(error);});
                stream.once('close', (code: number | undefined) => {clearTimeout(timer); resolve({stdout, stderr, exitCode: code ?? null, signal: null});});
                stream.end(options.input);
            });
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
    async connect(port: number): Promise<GuestSocket> {
        if (!this.ssh) throw new Error('Guest control is not connected');
        const stream = await new Promise<ClientChannel>((resolve, reject) => this.ssh!.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (error, stream) => error ? reject(error) : resolve(stream)));
        return {port, closed: new Promise(resolve => stream.once('close', () => resolve('closed'))), [Symbol.asyncDispose]: async () => {stream.close();}, readable: Readable.toWeb(stream) as ReadableStream<Uint8Array>, writable: Writable.toWeb(stream) as WritableStream<Uint8Array>, close: async () => {stream.close();}};
    }
    async desktop(_simpleBackground = false) {
        const audioPackages = await this.exec('/bin/sh', ['-c', 'command -v pulseaudio >/dev/null && command -v pactl >/dev/null && command -v pavucontrol >/dev/null && command -v aplay >/dev/null']);
        if (audioPackages.exitCode !== 0) {
            this.log('Installing Debian sound support for this saved installation (internet required)…\n');
            const install = await this.exec('/bin/sh', ['-ec', 'export DEBIAN_FRONTEND=noninteractive; apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=1 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update; apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=1 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y --no-install-recommends pulseaudio pulseaudio-utils alsa-utils pavucontrol xfce4-pulseaudio-plugin'], {user: 'root', timeout: 600000});
            if (install.exitCode !== 0) throw new Error('Cannot install Debian sound support. Check internet connectivity and retry: ' + install.stderr);
        }
        // Upgrade existing disks too: system services otherwise start in /
        // and XFCE launchers pass that directory on to new terminals.
        const home = await this.exec('/bin/sh', ['-ec', 'usermod -aG audio user; uid=$(id -u user); mkdir -p /etc/systemd/system/unkernel-desktop.service.d; printf "[Service]\\nWorkingDirectory=/home/user\\nSupplementaryGroups=audio\\nEnvironment=XDG_RUNTIME_DIR=/run/user/%s\\n" "$uid" > /etc/systemd/system/unkernel-desktop.service.d/working-directory.conf; systemctl daemon-reload; runuser -u user -- env XDG_RUNTIME_DIR=/run/user/$uid pulseaudio --start --exit-idle-time=-1'], {user: 'root'});
        if (home.exitCode !== 0) throw new Error('Cannot configure the Debian desktop session and audio: ' + home.stderr);
        this.log('Debian audio server started.\n');
        const result = await this.exec('/bin/systemctl', ['start', 'unkernel-desktop.service'], {user: 'root'});
        if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not start the desktop');
        for (let attempt = 0; attempt < 120; attempt++) {
            let socket: GuestSocket;
            try {socket = await this.connect(5901);} catch {await delay(500); continue;}
            try {
                const config = await this.exec('/usr/bin/tigervncconfig', ['-display', ':1', '-set', 'SendCutText=1', 'AcceptCutText=1', 'SendPrimary=0', 'SetPrimary=0'], {env: {XAUTHORITY: '/run/unkernel-desktop/Xauthority'}});
                if (config.exitCode !== 0) throw new Error('Cannot configure desktop clipboard: ' + config.stderr);
                return socket;
            } catch (error) {await socket.close(); throw error;}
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
    async shutdown() {
        if (this.ended) return this.exited;
        if (this.ssh) await this.exec('/bin/systemctl', ['poweroff'], {user: 'root'}).catch(error => this.log(String(error)));
        else await this.monitor.command('system_powerdown');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {return await Promise.race([this.exited, new Promise<never>((_, reject) => {timer = setTimeout(() => reject(new Error('Linux has not shut down; the VM remains running to protect its disk')), 120000);})]);}
        finally {clearTimeout(timer);}
    }
}
