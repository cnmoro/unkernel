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

export interface NativeOptions {
    executable: string;
    initrd: string;
    distro?: string;
    data?: string;
    memoryMiB?: number;
    cpus?: number;
    zramMiB?: number;
    jit?: boolean;
    timeout?: number;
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
        if (options.zramMiB !== undefined && (!Number.isInteger(options.zramMiB) || options.zramMiB < 0 || options.zramMiB > Math.min(262144, options.memoryMiB ?? 2048)))
            throw new Error('Compressed swap capacity must be between 0 and guest RAM in MiB');
        const vm = new NativeMachine();
        const token = randomBytes(32).toString('hex');
        vm.#server.on('connection', socket => {
            let authenticated = false;
            let pending: Buffer = Buffer.alloc(0);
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
                    else { socket.destroy(); return; }
                }
            });
            socket.on('close', () => { clearTimeout(timer); if (authenticated && !vm.#ended) vm.vsock.shutdown('Native transport closed'); });
        });
        vm.#server.listen(0, '127.0.0.1');
        await once(vm.#server, 'listening');
        const address = vm.#server.address();
        if (!address || typeof address === 'string') throw new Error('Missing native bridge address');
        const args = ['--initrd', options.initrd, '--memory', String(options.memoryMiB ?? 2048), '--append', `console=hvc0 kw.growdata=1 kw.zram=${options.zramMiB ?? 'auto'}`, '--bridge', String(address.port)];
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
                vm.#ended = true; vm.#files?.close(); vm.vsock.shutdown('Native kernel exited');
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
                try { const result = await this.exec('/bin/true', [], {timeout: 1000}); if (result.exitCode === 0) return; }
                catch { /* kwtty is started by guest init */ }
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new Error('Native guest did not become ready; inspect its boot log');
    }

    exec(file: string, args: string[] = [], options: ExecOptions = {}) {
        return execSubprocess(this.vsock, file, args, {...options, encoding: 'utf8'});
    }
    terminal(cols = 100, rows = 30) { return spawnPty(this.vsock, undefined, [], {cols, rows}); }
    connect(port: number) { return connectGuest(this.vsock, port); }
    async desktop() {
        const result = await this.exec('/bin/systemctl', ['start', 'kw-desktop.service'], {user: 'root'});
        if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not start XFCE');
        const end = Date.now() + 60000;
        while (Date.now() < end && !this.#ended) {
            try { return await this.connect(5901); }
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
            const result = await this.exec('/usr/bin/kw9p', [exp.name, path, ...(readOnly ? ['ro'] : [])], {user: 'root'});
            if (result.exitCode !== 0) throw new Error(result.stderr || 'Folder mount failed');
        } catch (error) { exp.remove(); throw error; }
        return path;
    }
    async shutdown() {
        if (this.#ended) return this.exited;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const shutdown = async () => {
            try {
                const result = await this.exec('/sbin/shutdown', ['-h', 'now'], {user: 'root'});
                if (result.exitCode !== 0) throw new Error(result.stderr || 'Guest shutdown failed');
            } catch (error) { if (!this.#ended) throw error; }
            return this.exited;
        };
        try {
            return await Promise.race([shutdown(), new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Debian did not finish shutting down within 120 seconds; inspect its terminal and retry.')), 120000);
                timer.unref();
            })]);
        } finally {clearTimeout(timer);}
    }
}
