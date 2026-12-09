// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { NativeMachine } from '../machine.ts';
import { importFolder } from '../import-folder.ts';
import { readKwsparse } from '../../js/core/kwsparse.ts';
import type { Pty } from '../../js/core/tty.ts';

const run = promisify(execFile);
const root = path.resolve(__dirname, '../../..');
const resources = process.env.KW_NATIVE_RESOURCES ?? path.join(process.resourcesPath, 'native');
const executable = path.join(resources, process.platform === 'win32' ? 'unkernel-native.exe' : 'unkernel-native');
const smpExecutable = path.join(resources, process.platform === 'win32' ? 'unkernel-native-smp.exe' : 'unkernel-native-smp');
let hasJit = false, hasSmpJit = false, maxCpus = 1;
let featuresPromise: Promise<void> | undefined;
const initrd = path.join(resources, 'base.cpio');
const distro = path.join(resources, 'debian.erofs');
const template = path.join(resources, 'kwdata.kwsparse.gz');
let window: BrowserWindow;
let vm: NativeMachine | undefined;
let terminal: Pty | undefined;
let storage: string | undefined;
let booting = false, closing = false;
let vnc: WebSocketServer | undefined;
let bootLog = '';
let maxMemory = Math.max(512, Math.min(262144, Math.floor(os.totalmem() / 1048576) - 2048));
async function loadFeatures() {
    featuresPromise ??= (async () => {
        const read = async (file: string) => {
            const output = await run(file, ['--features'], {windowsHide: true, timeout: 10000, maxBuffer: 65536});
            const info = JSON.parse(output.stdout);
            if (info.guest !== 'debian') throw new Error('The Debian window requires the Debian native runtime');
            if (typeof info.jit !== 'boolean' || !Number.isInteger(info.maxCpus) || info.maxCpus < 1 || info.maxCpus > 16 || !Number.isInteger(info.maxMemoryMiB) || info.maxMemoryMiB < 128 || info.maxMemoryMiB > 262144) throw new Error('Invalid native runtime capabilities');
            return info;
        };
        const up = await read(executable); hasJit = up.jit;
        maxMemory = Math.min(maxMemory, up.maxMemoryMiB);
        if (existsSync(smpExecutable)) {
            try {
                const smp = await read(smpExecutable);
                maxCpus = Math.min(smp.maxCpus, os.availableParallelism()); hasSmpJit = smp.jit;
                maxMemory = Math.min(maxMemory, smp.maxMemoryMiB);
            } catch (error) {report(`Multicore runtime unavailable: ${error}\n`);}
        }
    })();
    return featuresPromise;
}
async function prepareFile(file: string) {
    if (process.platform === 'win32') await run(executable, ['--sparse-file', file], {windowsHide: true});
}

async function dataDisk(gib: number) {
    if (!storage) return undefined;
    const destination = path.join(storage, 'unkernel-native-data.img');
    if (!existsSync(destination)) {
        const image = await readKwsparse(await fs.readFile(template));
        const temporary = path.join(storage, `.unkernel-create-${randomBytes(8).toString('hex')}`);
        let file = await fs.open(temporary, 'wx', 0o600);
        try {
            if (process.platform === 'win32') {await file.close(); await prepareFile(temporary); file = await fs.open(temporary, 'r+');}
            await file.truncate(Math.max(image.size, gib * 1024 ** 3));
            for (let i = 0; i < image.indices.length; i++) {
                const bytes = image.block(i); let written = 0;
                while (written < bytes.length) {
                    const result = await file.write(bytes, written, bytes.length - written, image.indices[i]! * image.blockSize + written);
                    if (!result.bytesWritten) throw new Error('Disk write made no progress');
                    written += result.bytesWritten;
                }
            }
            await file.sync(); await file.close();
            await fs.link(temporary, destination);
        } finally { await file.close().catch(() => {}); await fs.unlink(temporary).catch(() => {}); }
    }
    const stat = await fs.stat(destination);
    if (gib * 1024 ** 3 > stat.size) await run(executable, ['--grow-disk', destination, '--size-gib', String(gib)], {windowsHide: true});
    return destination;
}
function trusted(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted IPC sender');
}
function report(text: string) {
    bootLog = (bootLog + text).slice(-2 * 1024 * 1024);
    if (!window.isDestroyed()) window.webContents.send('log', text);
}
async function startVnc() {
    if (!vm) throw new Error('Start Debian first');
    vnc?.clients.forEach(client => client.close()); vnc?.close();
    const socket = await vm.desktop();
    const token = randomBytes(32).toString('hex');
    const server = new WebSocketServer({host: '127.0.0.1', port: 0, maxPayload: 1024 * 1024,
        verifyClient: (info: {req: import('node:http').IncomingMessage}) => info.req.url === `/${token}`});
    vnc = server;
    await new Promise<void>((resolve, reject) => {server.once('listening', resolve); server.once('error', reject);});
    let connected = false;
    const timer = setTimeout(() => { if (!connected) {server.close(); void socket.close();} }, 15000);
    server.on('connection', ws => {
        if (connected) {ws.close(); return;} connected = true; clearTimeout(timer);
        const writer = socket.writable.getWriter();
        let pending = Promise.resolve(), queued = 0;
        ws.on('message', (data: Buffer) => {
            queued += data.length;
            if (queued > 4 * 1024 * 1024) {ws.close(); return;}
            pending = pending.then(() => writer.write(new Uint8Array(data))).then(() => {queued -= data.length;}).catch(() => {ws.close();});
        });
        ws.on('close', () => {void socket.close();});
        ws.on('error', error => report(error.message));
        void (async () => {
            const reader = socket.readable.getReader();
            try {
                for (;;) {
                    const chunk = await reader.read(); if (chunk.done) break;
                    if (ws.readyState !== 1) break;
                    await new Promise<void>((resolve, reject) => ws.send(chunk.value, error => error ? reject(error) : resolve()));
                }
            } catch (error) { report(String(error)); }
            finally { reader.releaseLock(); ws.close(); }
        })();
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No VNC endpoint');
    return `ws://127.0.0.1:${address.port}/${token}`;
}
if (!app.requestSingleInstanceLock()) app.quit();
else void main().catch(error => { console.error(error); app.exit(1); });
async function main() {
    await app.whenReady();
    window = new BrowserWindow({width: 1200, height: 850, minWidth: 740, minHeight: 520,
        title: 'Unkernel Desktop — cnmoro', backgroundColor: '#15191f',
        webPreferences: {preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false}});
    window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.on('close', event => {
        if (!vm || closing) return;
        event.preventDefault(); closing = true;
        report('Shutting down Debian and flushing its disk…');
        void vm.shutdown().then(code => {
            if (code !== 0) throw new Error(`Native runtime stopped with code ${code}; disk flush could not be confirmed.`);
            window.destroy();
        }).catch(error => {
            closing = false; report(String(error));
            void dialog.showMessageBox(window, {type: 'error', message: 'Debian did not shut down cleanly.', detail: 'The window is staying open so you can inspect the terminal and retry.', buttons: ['OK']});
        });
    });
    ipcMain.handle('info', async event => {
        trusted(event);
        const ready = [executable, initrd, distro, template].every(existsSync);
        if (ready) await loadFeatures();
        return {maxMemory, hasJit, hasSmpJit, maxCpus, memory: Math.min(4096, Math.floor(maxMemory / 2)), ready, resources, root};
    });
    ipcMain.handle('diagnostics', async event => {
        trusted(event);
        const selected = await dialog.showSaveDialog(window, {title: 'Export diagnostics (includes boot log and local paths)', defaultPath: 'unkernel-diagnostics.json', filters: [{name: 'JSON', extensions: ['json']}]});
        if (selected.canceled || !selected.filePath) return false;
        let disk;
        if (storage) {
            try {
                const space = await fs.statfs(storage);
                disk = {freeBytes: space.bavail * space.bsize, totalBytes: space.blocks * space.bsize};
            } catch (error) {disk = {error: String(error)};}
        }
        await fs.writeFile(selected.filePath, JSON.stringify({
            date: new Date().toISOString(), version: app.getVersion(), platform: process.platform,
            arch: process.arch, osRelease: os.release(), totalMemory: os.totalmem(), freeMemory: os.freemem(),
            availableCpus: os.availableParallelism(), running: !!vm, resources, storage, disk,
            versions: process.versions, bootLog,
        }, null, 2), {mode: 0o600});
        return true;
    });
    ipcMain.handle('choose-storage', async event => {
        trusted(event); if (vm || booting) throw new Error('Shut down before changing storage');
        const result = await dialog.showOpenDialog(window, {properties: ['openDirectory', 'createDirectory']});
        if (!result.canceled) storage = result.filePaths[0];
        return storage ?? null;
    });
    ipcMain.handle('boot', async (event, options) => {
        trusted(event); if (vm || booting) throw new Error('Debian is already running');
        await loadFeatures();
        const memory = options?.memory, gib = options?.diskGiB;
        const cpus = options?.cpus ?? 1;
        const zramMiB = options?.zramMiB;
        if (!Number.isInteger(zramMiB) || zramMiB < 0 || zramMiB > memory) throw new Error('Compressed swap capacity must be between 0 and guest RAM in MiB');
        const jit = options?.jit ?? false;
        if (typeof jit !== 'boolean' || (jit && !(cpus === 1 ? hasJit : hasSmpJit))) throw new Error('This runtime was built without JIT support');
        if (!Number.isInteger(memory) || memory < 512 || memory > maxMemory || !Number.isInteger(gib) || gib < 4 || gib > 1024) throw new Error('Invalid memory or disk size');
        if (!Number.isInteger(cpus) || cpus < 1 || cpus > maxCpus || (cpus > 1 && !existsSync(smpExecutable))) throw new Error('Requested CPU configuration is unavailable');
        booting = true;
        try {
            const data = await dataDisk(gib);
            const current = await NativeMachine.start({executable: cpus > 1 ? smpExecutable : executable, initrd, distro, data, memoryMiB: memory, cpus, zramMiB, jit: jit ? true : undefined,
                onConsole: report, onLog: report}); vm = current;
            void current.exited.then(code => { if (vm === current) vm = undefined; terminal = undefined; vnc?.close(); if (!window.isDestroyed()) window.webContents.send('exit', code); });
            await current.ready(); terminal = await current.terminal();
            void (async () => { const reader = terminal!.output.getReader(); try {for (;;) {const r = await reader.read(); if (r.done) break; if (!window.isDestroyed()) window.webContents.send('terminal', r.value);}} catch (error) {report(String(error));} finally {reader.releaseLock();} })();
            return {persistent: !!data};
        } catch (error) {
            // Keep shutdown available if the process started but guest services failed.
            if (vm) window.webContents.send('boot-failed-running', true);
            throw error;
        } finally { booting = false; }
    });
    ipcMain.handle('import-folder', async event => {
        trusted(event);
        if (vm || booting) throw new Error('Shut down before importing a disk');
        if (!storage) throw new Error('Choose a destination storage folder first');
        const destination = path.join(storage, 'unkernel-native-data.img');
        if (existsSync(destination)) throw new Error('The destination already has a native disk. Choose an empty storage folder.');
        const selected = await dialog.showOpenDialog(window, {title: 'Choose the unkernel-data folder of a stopped browser session', properties: ['openDirectory']});
        if (selected.canceled) return null;
        booting = true;
        try { return await importFolder(selected.filePaths[0]!, destination, prepareFile); }
        finally { booting = false; }
    });
    ipcMain.handle('desktop', async event => {trusted(event); return startVnc();});
    ipcMain.handle('shutdown', async event => {trusted(event); if (vm) return vm.shutdown();});
    ipcMain.handle('mount', async (event, readOnly) => {
        trusted(event); if (!vm) throw new Error('Start Debian first');
        if (typeof readOnly !== 'boolean') throw new Error('Invalid folder mode');
        const result = await dialog.showOpenDialog(window, {properties: ['openDirectory']});
        if (result.canceled) return null;
        return vm.mount(result.filePaths[0]!, readOnly);
    });
    ipcMain.on('terminal-write', (event, data) => {trusted(event); if (typeof data === 'string' && data.length <= 65536) void terminal?.write(data).catch(error => report(String(error)));});
    ipcMain.on('terminal-resize', (event, cols, rows) => {trusted(event); if (Number.isInteger(cols) && cols > 0 && cols <= 1000 && Number.isInteger(rows) && rows > 0 && rows <= 1000) terminal?.resize(cols, rows);});
    await window.loadFile(path.join(__dirname, 'index.html'));
}
app.on('window-all-closed', () => app.quit());
