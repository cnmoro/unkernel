// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Desktop services for a native kernel process. No WebAssembly instantiation.
import { createServer, type Socket } from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { VsockHost } from '../js/core/vsock.ts';
import { execSubprocess, spawnPty, connectGuest, type ExecOptions } from '../js/core/tty.ts';
import { serve9p, type P9Server } from '../js/core/9p.ts';
import { nodeFs } from '../js/node/nodefs.ts';
import { FsError, type Fs } from '../js/core/fs.ts';
import {configureXfce, prepareBackground} from './xfce.ts';

export interface NativeOptions {
    executable: string;
    guest?: 'debian' | 'android';
    initrd: string;
    distro?: string;
    data?: string;
    memoryMiB?: number;
    cpus?: number;
    zramMiB?: number;
    jit?: boolean;
    tap?: string;
    timeout?: number;
    onAudio?: (chunk: {event: number; rate: number; channels: number; format: number; data: Uint8Array}) => void;
    onFrame?: (frame: {width: number; height: number; rgba: Uint8Array}) => void;
    onConsole?: (data: string) => void;
    onLog?: (data: string) => void;
}

export class NativeMachine {
    readonly vsock: VsockHost;
    child!: ChildProcessWithoutNullStreams;
    exited!: Promise<number>;
    #socket?: Socket;
    #files?: P9Server;
    #mountCount = 0;
    #ended = false;
    #guest: 'debian' | 'android' = 'debian';
    #server = createServer();

    private constructor() {
        this.vsock = new VsockHost({send: packet => {
            if (!this.#socket || this.#socket.destroyed) throw new Error('Native packet transport is unavailable');
            if (this.#socket.writableLength > 8 * 1024 * 1024) throw new Error('Native packet transport exceeded its queue limit');
            const header = Buffer.alloc(5); header.writeUInt32LE(packet.length + 1); header[4] = 2;
            this.#socket.cork(); this.#socket.write(header); this.#socket.write(packet); this.#socket.uncork();
        }});
    }

    static async start(options: NativeOptions): Promise<NativeMachine> {
        if (options.tap !== undefined && !/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i.test(options.tap)) throw new Error('Invalid TAP adapter GUID');
        if (options.zramMiB !== undefined && (!Number.isInteger(options.zramMiB) || options.zramMiB < 0 || options.zramMiB > Math.min(262144, options.memoryMiB ?? 2048)))
            throw new Error('Compressed swap capacity must be between 0 and guest RAM in MiB');
        const vm = new NativeMachine();
        vm.#guest = options.guest ?? 'debian';
        const token = randomBytes(32).toString('hex');
        vm.#server.on('connection', socket => {
            socket.setNoDelay(true);
            let authenticated = false;
            let pending: Buffer = Buffer.alloc(0);
            let frame: {id: number; width: number; height: number; row: number; rgba: Uint8Array} | undefined;
            const timer = setTimeout(() => socket.destroy(), 5000);
            socket.on('error', error => options.onLog?.(error.message));
            socket.on('data', data => {
                pending = Buffer.concat([pending, data]);
                if (pending.length > 8 * 1024 * 1024) { socket.destroy(); return; }
                if (!authenticated) {
                    if (pending.length < 64) return;
                    if (vm.#socket || !timingSafeEqual(pending.subarray(0, 64), Buffer.from(token))) { socket.destroy(); return; }
                    clearTimeout(timer); authenticated = true; vm.#socket = socket;
                    pending = pending.subarray(64);
                }
                while (pending.length >= 4) {
                    const length = pending.readUInt32LE(0);
                    if (length < 1 || length > 65581) { socket.destroy(); return; }
                    if (pending.length < length + 4) return;
                    const msg = pending.subarray(4, length + 4);
                    pending = pending.subarray(length + 4);
                    if (msg[0] === 1 && length === 9) vm.vsock.deviceReady(msg.readUInt32LE(1), msg.readUInt32LE(5));
                    else if (msg[0] === 2 && length >= 45 && msg.readUInt32LE(25) === length - 45) vm.vsock.receive(new Uint8Array(msg.subarray(1)));
                    else if (msg[0] === 3 && length >= 21) {
                        const id = msg.readUInt32LE(1), width = msg.readUInt32LE(5), height = msg.readUInt32LE(9), row = msg.readUInt32LE(13), rows = msg.readUInt32LE(17);
                        if (!width || !height || width > 1280 || height > 1280 || !rows || row >= height || rows > height - row || length !== 21 + rows * width * 4) {socket.destroy(); return;}
                        if (options.onFrame) {
                            if (row === 0) frame = {id, width, height, row: 0, rgba: new Uint8Array(width * height * 4)};
                            if (!frame || frame.id !== id || frame.row !== row || frame.width !== width || frame.height !== height) {frame = undefined; continue;}
                            frame.rgba.set(msg.subarray(21), row * width * 4); frame.row += rows;
                            if (frame.row === height) {try {options.onFrame(frame);} catch (e) {options.onLog?.(String(e));} frame = undefined;}
                        }
                    }
                    else if (msg[0] === 5 && length >= 17) {
                        const event = msg.readUInt32LE(1), rate = msg.readUInt32LE(5), channels = msg.readUInt32LE(9), format = msg.readUInt32LE(13);
                        if (event > 5 || (event !== 5 && length !== 17) || ((event === 2 || event === 5) && (rate < 8000 || rate > 48000 || channels < 1 || channels > 2 || (format !== 1 && format !== 2))) || (event === 5 && (length - 17) % (channels * (format === 2 ? 2 : 1)))) {socket.destroy(); return;}
                        try {options.onAudio?.({event, rate, channels, format, data: new Uint8Array(msg.subarray(17))});} catch (e) {options.onLog?.(String(e));}
                    }
                    else { socket.destroy(); return; }
                }
            });
            socket.on('close', () => { clearTimeout(timer); if (authenticated && !vm.#ended) vm.vsock.shutdown('Native transport closed'); });
        });
        vm.#server.listen(0, '127.0.0.1');
        await once(vm.#server, 'listening');
        const address = vm.#server.address();
        if (!address || typeof address === 'string') throw new Error('Missing native bridge address');
        const cmdline = vm.#guest === 'android'
            ? 'console=hvc0 rdinit=/init printk.devkmsg=on kwinput.touch=1 kw.smp=boot kw.growdata=1 -- androidboot.kw_native=1 androidboot.hardware=virtio androidboot.selinux=permissive androidboot.verifiedbootstate=orange androidboot.lcd_density=160 androidboot.hwui_renderer=skiagl androidboot.nobootanim=1'
            : `console=hvc0 kw.growdata=1 kw.zram=${options.zramMiB ?? 'auto'}`;
        const args = ['--initrd', options.initrd, '--memory', String(options.memoryMiB ?? 2048), '--append', cmdline, '--bridge', String(address.port)];
        if (options.tap) args.push('--tap', options.tap);
        if (options.cpus !== undefined) args.push('--cpus', String(options.cpus));
        if (options.jit === true) args.push('--jit');
        if (options.jit === false) args.push('--no-jit');
        if (options.distro) args.push('--disk-ro', options.distro);
        if (options.data) args.push('--disk', options.data);
        if (options.timeout) args.push('--timeout', String(options.timeout));
        vm.child = spawn(options.executable, args, {stdio: 'pipe', windowsHide: true, env: {...process.env, KW_NATIVE_BRIDGE_TOKEN: token}});
        vm.child.stdout.on('data', data => options.onConsole?.(data.toString()));
        vm.child.stderr.on('data', data => options.onLog?.(data.toString()));
        vm.exited = new Promise(resolve => {
            const finish = (code: number) => {
                if (vm.#ended) return;
                vm.#ended = true; vm.vsock.shutdown('Native kernel exited'); vm.#files?.close();
                vm.#socket?.destroy(); vm.#server.close(); resolve(code);
            };
            vm.child.on('error', error => { options.onLog?.(error.message); finish(255); });
            vm.child.on('exit', code => finish(code ?? 255));
        });
        return vm;
    }

    async ready(timeout = 120000): Promise<void> {
        const end = Date.now() + timeout;
        while (Date.now() < end && !this.#ended) {
            if (this.#socket) {
                try { const result = await this.exec(this.#guest === 'android' ? '/system/bin/true' : '/bin/true', [], {timeout: 1000}); if (result.exitCode === 0) return; }
                catch { /* kwtty is started by guest init */ }
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new Error('Native guest did not become ready; inspect its boot log');
    }

    input(events: {device: number; type: number; code: number; value: number}[]) {
        if (this.#guest !== 'android' || !this.#socket || this.#socket.destroyed) throw new Error('Android input is unavailable');
        if (!events.length || events.length > 256 || this.#socket.writableLength > 1024 * 1024) throw new Error('Input queue limit exceeded');
        const packet = Buffer.alloc(5 + events.length * 12); packet.writeUInt32LE(packet.length - 4); packet[4] = 4;
        for (let i = 0; i < events.length; i++) {
            const e = events[i]!;
            if (![e.device, e.type, e.code, e.value].every(Number.isInteger) || e.device < 0 || e.device > 2 || e.type < 0 || e.type > 3 || e.code < 0 || e.code > 767 || e.value < -2147483648 || e.value > 2147483647) throw new Error('Invalid input event');
            packet.writeUInt16LE(e.device, 5 + i * 12); packet.writeUInt16LE(e.type, 7 + i * 12); packet.writeUInt16LE(e.code, 9 + i * 12); packet.writeInt32LE(e.value, 13 + i * 12);
        }
        this.#socket.write(packet);
    }

    exec(file: string, args: string[] = [], options: ExecOptions = {}) {
        return execSubprocess(this.vsock, file, args, {...options, encoding: 'utf8'});
    }
    terminal(cols = 100, rows = 30) { return spawnPty(this.vsock, this.#guest === 'android' ? '/system/bin/sh' : undefined, [], {cols, rows, ...(this.#guest === 'android' ? {user: 'root'} : {})}); }
    connect(port: number) { return connectGuest(this.vsock, port); }
    async lanDhcp() {
        // kwnet was designed for a terminating host TCP stack. Its wire ABI
        // doesn't carry gso_size/MSS metadata. Let Linux segment LAN traffic
        // using each connection's negotiated MSS, including reduced-MTU paths.
        const offload = await this.exec('/usr/bin/python3', ['-c', `
import array, fcntl, socket, struct
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    for command in (0x1f, 0x17, 0x1e, 0x16):
        value = array.array('I', [command, 0])
        request = struct.pack('16sP16x', b'eth0', value.buffer_info()[0])
        fcntl.ioctl(sock, 0x8946, request)
        if command in (0x1e, 0x16) and value[1]:
            raise RuntimeError('LAN transmit offload is still enabled')
`], {user: 'root'});
        if (offload.exitCode !== 0) throw new Error(offload.stderr || 'Could not configure LAN segmentation');
        // The image's one-shot DHCP is sufficient for NAT. A router lease
        // needs retries while the bridge comes up, and renewal for long runs.
        const result = await this.exec('/usr/bin/systemd-run', ['--unit=unkernel-lan-dhcp', '--property=Restart=always', '--property=RestartSec=5',
            '/run/kw-lower/bin/busybox', 'udhcpc', '-f', '-i', 'eth0', '-s', '/usr/lib/kw/udhcpc', '-t', '5', '-T', '3', '-A', '10'], {user: 'root'});
        if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not start LAN DHCP renewal');
    }
    async desktopSettings(outlines: boolean) {
        const result = await this.exec('/usr/bin/python3', ['-c', configureXfce, outlines ? 'true' : 'false'], {user: 'user', timeout: 65000});
        if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not apply XFCE display settings');
        return result.stdout;
    }
    #simpleBackground?: boolean;
    async desktop(simpleBackground?: boolean) {
        if (simpleBackground !== undefined && simpleBackground !== this.#simpleBackground) {
            let prepared = await this.exec('/usr/bin/python3', ['-c', prepareBackground, String(simpleBackground)], {user: 'root'});
            if (prepared.exitCode !== 0) throw new Error(prepared.stderr || 'Could not configure desktop background');
            prepared = await this.exec('/bin/systemctl', ['daemon-reload'], {user: 'root'});
            if (prepared.exitCode !== 0) throw new Error(prepared.stderr || 'Could not reload desktop configuration');
            prepared = await this.exec('/bin/systemctl', ['try-restart', 'kw-desktop.service'], {user: 'root'});
            if (prepared.exitCode !== 0) throw new Error(prepared.stderr || 'Could not apply desktop background mode');
            this.#simpleBackground = simpleBackground;
        }
        const result = await this.exec('/bin/systemctl', ['start', 'kw-desktop.service'], {user: 'root'});
        if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not start XFCE');
        const end = Date.now() + 60000;
        while (Date.now() < end && !this.#ended) {
            try {
                const socket = await this.connect(5901);
                try {
                    // X11 PRIMARY is a selection, not Ctrl+C's CLIPBOARD.
                    // Updating PRIMARY here would deselect the user's text
                    // just before Ctrl+V, turning replacement into insertion.
                    const config = await this.exec('/usr/bin/tigervncconfig', ['-display', ':1', '-set', 'SendPrimary=0', 'SetPrimary=0'],
                        {user: 'root', env: {XAUTHORITY: '/run/kw-desktop/Xauthority'}, timeout: 15000});
                    if (config.exitCode !== 0) throw new Error(config.stderr || 'Could not configure desktop clipboard');
                    return socket;
                } catch (error) {await socket.close(); throw error;}
            }
            catch (error) { if ((error as {code?: string}).code !== 'ECONNREFUSED') throw error; }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new Error('XFCE started but its VNC server did not become ready');
    }
    async mount(folder: string, readOnly = true) {
        this.#files ??= serve9p(this.vsock);
        const fs = nodeFs(folder);
        // Windows treats backslashes and colons as path syntax. Do not let
        // guest filename components become native separators or alternate streams.
        const guarded = new Proxy(fs, {get(target, key) {
            const value = Reflect.get(target, key);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
                for (const arg of args) if (typeof arg === 'string' && /[\\:\0]/.test(arg)) throw new FsError('EINVAL', 'Unsupported shared-folder path');
                return value.apply(target, args);
            };
        }}) as Fs;
        const exp = this.#files.add(guarded, {readOnly});
        const path = `/mnt/folder${++this.#mountCount}`;
        try {
            const args = [exp.name, path, ...(readOnly ? ['ro'] : [])];
            const result = this.#guest === 'android'
                ? await this.exec('/usr/bin/kwbox', ['9p', ...args], {user: 'root'})
                : await this.exec('/usr/bin/kw9p', args, {user: 'root'});
            if (result.exitCode !== 0) throw new Error(result.stderr || 'Folder mount failed');
        } catch (error) { exp.remove(); throw error; }
        return path;
    }
    async shutdown() {
        if (this.#ended) return this.exited;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const shutdown = async () => {
            try {
                const result = this.#guest === 'android'
                    ? await this.exec('/system/bin/setprop', ['sys.powerctl', 'shutdown'], {user: 'root'})
                    : await this.exec('/sbin/shutdown', ['-h', 'now'], {user: 'root'});
                if (result.exitCode !== 0) throw new Error(result.stderr || 'Guest shutdown failed');
            } catch (error) { if (!this.#ended) throw error; }
            return this.exited;
        };
        try {
            return await Promise.race([shutdown(), new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('The guest did not finish shutting down within 120 seconds; inspect its terminal and retry.')), 120000);
                timer.unref();
            })]);
        } finally {clearTimeout(timer);}
    }
}
