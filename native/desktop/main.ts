// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { existsSync, constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import {selectedTap, tapAdapters} from './network.ts';
import {selectedMacInterface, macBridgeAdapters, ensureMacBridge, removeMacBridge} from './qemu/macos-network.ts';
import { QemuMachine } from './qemu/machine.ts';
import { NativeMachine } from '../machine.ts';
import { importFolder } from '../import-folder.ts';
import { readKwsparse } from '../../js/core/kwsparse.ts';
import type { Pty } from '../../js/core/tty.ts';

const run = promisify(execFile);
const root = path.resolve(__dirname, '../../..');
const resources = process.env.KW_NATIVE_RESOURCES ?? path.join(process.resourcesPath, 'native');
const qemuResources = process.env.KW_QEMU_RESOURCES ?? path.join(process.resourcesPath, 'qemu');
const hardwareBackend = existsSync(path.join(qemuResources, 'qemu.json'));
const executable = path.join(resources, process.platform === 'win32' ? 'unkernel-native.exe' : 'unkernel-native');
const androidExecutable = path.join(resources, process.platform === 'win32' ? 'unkernel-native-android.exe' : 'unkernel-native-android');
const androidSmpExecutable = path.join(resources, process.platform === 'win32' ? 'unkernel-native-android-smp.exe' : 'unkernel-native-android-smp');
const androidInitrd = path.join(resources, 'android-base.cpio');
const androidDistro = path.join(resources, 'android.erofs');
let androidCaps: {hasJit: boolean; hasSmpJit: boolean; maxCpus: number; maxMemory: number} | undefined;
let currentGuest: 'debian' | 'android' = 'debian';
let pendingFrame = false, pendingAudio = 0;
let lastFrame: {width: number; height: number; rgba: Uint8Array} | undefined;
function sendFrame() {
    if (pendingFrame || !lastFrame || window.isDestroyed()) return;
    pendingFrame = true; window.webContents.send('android-frame', lastFrame); lastFrame = undefined;
}
const smpExecutable = path.join(resources, process.platform === 'win32' ? 'unkernel-native-smp.exe' : 'unkernel-native-smp');
let hasTap = false;
let hasMacBridge = false;
let networkChanging = false;
let hasJit = false, hasSmpJit = false, maxCpus = 1;
let featuresPromise: Promise<void> | undefined;
const initrd = path.join(resources, 'base.cpio');
const distro = path.join(resources, 'debian.erofs');
const template = path.join(resources, 'kwdata.kwsparse.gz');
let window: BrowserWindow;
let vm: NativeMachine | QemuMachine | undefined;
let terminal: Pty | undefined;
let storage: string | undefined;
let storageError: string | undefined;
async function checkStorage(folder: string) {
    if (!path.isAbsolute(folder) || !(await fs.stat(folder)).isDirectory()) throw new Error('Storage must be an existing folder');
    await fs.access(folder, constants.R_OK | constants.W_OK);
}
async function saveStorage(folder: string | undefined) {
    if (folder) await checkStorage(folder);
    const file = path.join(app.getPath('userData'), 'storage.json');
    await fs.writeFile(file + '.tmp', JSON.stringify({folder: folder ?? null}), {mode: 0o600});
    await fs.rename(file + '.tmp', file);
    storage = folder; storageError = undefined;
}
let temporaryDiskDirectory: string | undefined;
async function removeTemporaryDisk() {
    const directory = temporaryDiskDirectory; temporaryDiskDirectory = undefined;
    if (directory) await fs.rm(directory, {recursive: true, force: true});
}
let booting = false, closing = false;
let vnc: WebSocketServer | undefined;
let bootLog = '';
let maxMemory = Math.max(512, Math.min(262144, Math.floor(os.totalmem() / 1048576) - 2048));
async function loadFeatures() {
    featuresPromise ??= (async () => {
        if (hardwareBackend) {maxCpus = Math.min(64, os.availableParallelism()); hasTap = process.platform === 'win32'; hasMacBridge = process.platform === 'darwin' && existsSync(path.join(qemuResources, 'macos-network/helper.json')); return;}
        const read = async (file: string, guest = 'debian') => {
            const output = await run(file, ['--features'], {windowsHide: true, timeout: 10000, maxBuffer: 65536});
            const info = JSON.parse(output.stdout);
            if (info.guest !== guest) throw new Error(`The ${guest} session requires its matching native runtime`);
            if (typeof info.jit !== 'boolean' || !Number.isInteger(info.maxCpus) || info.maxCpus < 1 || info.maxCpus > 16 || !Number.isInteger(info.maxMemoryMiB) || info.maxMemoryMiB < 128 || info.maxMemoryMiB > 262144) throw new Error('Invalid native runtime capabilities');
            return info;
        };
        const up = await read(executable); hasJit = up.jit; hasTap = process.platform === 'win32' && up.tap === true;
        maxMemory = Math.min(maxMemory, up.maxMemoryMiB);
        if (existsSync(smpExecutable)) {
            try {
                const smp = await read(smpExecutable);
                maxCpus = Math.min(smp.maxCpus, os.availableParallelism()); hasSmpJit = smp.jit; hasTap &&= smp.tap === true;
                maxMemory = Math.min(maxMemory, smp.maxMemoryMiB);
            } catch (error) {report(`Multicore runtime unavailable: ${error}\n`);}
        }
        if ([androidExecutable, androidInitrd, androidDistro].every(existsSync)) {
            try {
                const up = await read(androidExecutable, 'android');
                androidCaps = {hasJit: up.jit, hasSmpJit: false, maxCpus: 1, maxMemory: Math.min(maxMemory, up.maxMemoryMiB)};
                if (existsSync(androidSmpExecutable)) {
                    const smp = await read(androidSmpExecutable, 'android');
                    androidCaps.maxCpus = Math.min(smp.maxCpus, os.availableParallelism()); androidCaps.hasSmpJit = smp.jit;
                    androidCaps.maxMemory = Math.min(androidCaps.maxMemory, smp.maxMemoryMiB);
                }
            } catch (error) {androidCaps = undefined; report(`Android runtime unavailable: ${error}\n`);}
        }
    })();
    return featuresPromise;
}
async function prepareFile(file: string) {
    if (process.platform === 'win32') await run(executable, ['--sparse-file', file], {windowsHide: true});
}

function guestName(value: unknown): 'debian' | 'android' {
    if (value !== 'debian' && value !== 'android') throw new Error('Unknown guest system');
    return value;
}
function diskName(guest: 'debian' | 'android') {return guest === 'android' ? 'unkernel-native-android.img' : 'unkernel-native-data.img';}
async function dataDisk(gib: number, guest: 'debian' | 'android') {
    let directory = storage;
    if (!directory) {
        if (guest !== 'android') return undefined;
        directory = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-android-session-'));
        temporaryDiskDirectory = directory;
    }
    const destination = path.join(directory, diskName(guest));
    if (!existsSync(destination)) {
        const image = await readKwsparse(await fs.readFile(template));
        const temporary = path.join(directory, `.unkernel-create-${randomBytes(8).toString('hex')}`);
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
async function startVnc(outlines: boolean, simpleBackground: boolean) {
    if (!vm) throw new Error('Start a guest first');
    if (currentGuest !== 'debian') throw new Error('Android uses its own display');
    vnc?.clients.forEach(client => client.close()); vnc?.close();
    const socket = await vm.desktop(simpleBackground);
    report(`XFCE background: ${simpleBackground ? 'simple' : 'full'}\n`);
    void vm.desktopSettings(outlines).then(value => report(`XFCE display: ${value}`)).catch(error => report(`XFCE display settings: ${error}\n`));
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
    try {
        const saved = JSON.parse(await fs.readFile(path.join(app.getPath('userData'), 'storage.json'), 'utf8'));
        if (saved.folder !== null) {
            if (typeof saved.folder !== 'string') throw new Error('Invalid saved storage folder');
            storage = saved.folder;
            await checkStorage(saved.folder);
        }
    } catch (error) {
        if (storage || (error as NodeJS.ErrnoException).code !== 'ENOENT') storageError = 'The saved storage folder is unavailable. Choose it again, choose another folder, or explicitly use a temporary session.';
    }
    window = new BrowserWindow({width: 1200, height: 850, minWidth: 740, minHeight: 520,
        title: 'Unkernel Desktop — cnmoro', fullscreenable: true, autoHideMenuBar: true, backgroundColor: '#15191f',
        webPreferences: {preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false}});
    const fullscreenChanged = () => window.webContents.send('fullscreen-changed', window.isFullScreen());
    window.on('enter-full-screen', fullscreenChanged); window.on('leave-full-screen', fullscreenChanged);
    ipcMain.handle('fullscreen', (event, enabled) => {trusted(event); if (typeof enabled !== 'boolean') throw new Error('Invalid fullscreen state'); window.setFullScreen(enabled);});
    window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
    window.webContents.on('will-navigate', event => event.preventDefault());
    let desktopActive = false, clipboardEnabled = true, lastClipboard: string | undefined;
    const clipboardAllowed = () => desktopActive && clipboardEnabled && !!vm && currentGuest === 'debian';
    let clipboardQueue = Promise.resolve(), clipboardPending = 0;
    const enqueueClipboard = (work: () => Promise<void>) => {
        clipboardPending++;
        const next = clipboardQueue.then(work);
        clipboardQueue = next.catch(error => report(`Clipboard: ${error.message}\n`)).finally(() => {clipboardPending--;});
        return next;
    };
    const clipboardText = async () => {
        const text = await clipboard.readText();
        if (text.length > 1048576 || Buffer.byteLength(text, 'utf8') > 1048576) return null;
        return text;
    };
    const sendClipboard = () => {
        if (clipboardPending || !clipboardAllowed() || !window.isFocused()) return;
        void enqueueClipboard(async () => {
            const text = await clipboardText();
            if (!clipboardAllowed() || window.isDestroyed() || !window.isFocused()) return;
            if (text !== null && text !== lastClipboard) {
                lastClipboard = text; window.webContents.send('host-clipboard', text);
            }
        });
    };
    const clipboardTimer = setInterval(sendClipboard, 250);
    window.on('closed', () => clearInterval(clipboardTimer));
    window.on('focus', sendClipboard);
    ipcMain.handle('clipboard-state', (event, active, enabled) => {
        trusted(event);
        if (typeof active !== 'boolean' || typeof enabled !== 'boolean') throw new Error('Invalid clipboard settings');
        desktopActive = active; clipboardEnabled = enabled; lastClipboard = undefined;
        // Electron's Edit menu must not consume the guest's Ctrl+C/Ctrl+V.
        window.webContents.setIgnoreMenuShortcuts(active);
        sendClipboard();
    });
    ipcMain.handle('clipboard-write', async (event, text) => {
        trusted(event);
        if (!clipboardAllowed()) return false;
        if (typeof text !== 'string' || text.length > 1048576 || Buffer.byteLength(text, 'utf8') > 1048576) throw new Error('Clipboard text exceeds 1 MiB');
        await enqueueClipboard(async () => {
            if (!clipboardAllowed()) return;
            await clipboard.writeText(text); lastClipboard = text;
        });
        return true;
    });
    const shortcutKeys = new Set<string>();
    window.webContents.on('before-input-event', (event, input) => {
        const key = input.key.toLowerCase();
        if (input.type === 'keyDown' && input.control && input.alt && key === 'f') {event.preventDefault(); window.setFullScreen(!window.isFullScreen()); return;}
        if (input.type === 'keyUp' && shortcutKeys.delete(key)) {event.preventDefault(); return;}
        if (!clipboardAllowed() || input.type !== 'keyDown' || input.alt) return;
        const command = process.platform === 'darwin' ? input.meta : input.control;
        if (!command || !['v', ...(process.platform === 'darwin' ? ['c', 'x'] : [])].includes(key)) return;
        event.preventDefault(); shortcutKeys.add(key);
        // Read before forwarding the paste key, so an immediate Alt+Tab/paste
        // cannot consume an older guest clipboard value.
        void enqueueClipboard(async () => {
            const text = key === 'v' ? await clipboardText() : null;
            if (!clipboardAllowed() || window.isDestroyed() || !window.isFocused()) return;
            if (key === 'v' && text === null) {report('Clipboard text exceeds 1 MiB\n'); return;}
            window.webContents.send('desktop-clipboard-shortcut', {key, shift: input.shift, text});
        });
    });
    window.on('close', event => {
        if (!vm || closing) return;
        event.preventDefault(); closing = true;
        report('Shutting down the guest and flushing its disk…');
        void vm.shutdown().then(code => {
            if (code !== 0) throw new Error(`Native runtime stopped with code ${code}; disk flush could not be confirmed.`);
            window.destroy();
        }).catch(error => {
            closing = false; report(String(error));
            void dialog.showMessageBox(window, {type: 'error', message: 'The guest did not shut down cleanly.', detail: 'The window is staying open so you can inspect the terminal and retry.', buttons: ['OK']});
        });
    });
    ipcMain.handle('info', async event => {
        trusted(event);
        const ready = hardwareBackend || [executable, initrd, distro, template].every(existsSync);
        if (ready) await loadFeatures();
        return {backend: hardwareBackend ? 'qemu' : 'native', hasTap, hasMacBridge, maxMemory, hasJit, hasSmpJit, maxCpus, memory: Math.max(512, Math.min(4096, Math.floor(maxMemory / 2))), ready, resources: hardwareBackend ? qemuResources : resources, root, android: androidCaps, storage, storageError};
    });
    ipcMain.handle('tap-adapters', async event => {trusted(event); return hasMacBridge ? macBridgeAdapters() : tapAdapters();});
    ipcMain.handle('network-setup', async (event, action, selected) => {
        trusted(event);
        if (hasMacBridge && ['install-bridge', 'remove-bridge'].includes(action)) {
            if (vm || booting || networkChanging) throw new Error('Shut down Debian and wait for any network setup to finish');
            const iface = selectedMacInterface('tap', selected)!;
            networkChanging = true;
            try {
                if (action === 'install-bridge') await ensureMacBridge(qemuResources, iface);
                else await removeMacBridge(iface);
            } finally {networkChanging = false;}
            return;
        }
        if (action === 'download') return shell.openExternal('https://openvpn.net/community-downloads/');
        if (action === 'connections' && process.platform === 'win32') {
            await run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'control.exe'), ['ncpa.cpl'], {windowsHide: true});
            return;
        }
        throw new Error('Unknown network setup action');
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
            backend: hardwareBackend ? 'qemu' : 'native', availableCpus: os.availableParallelism(), guest: currentGuest, running: !!vm, resources: hardwareBackend ? qemuResources : resources, storage, disk,
            versions: process.versions, graphics: app.getGPUFeatureStatus(),
            gpu: await app.getGPUInfo('basic').catch(error => ({error: String(error)})), bootLog,
        }, null, 2), {mode: 0o600});
        return true;
    });
    ipcMain.handle('choose-storage', async event => {
        trusted(event); if (vm || booting) throw new Error('Shut down before changing storage');
        const result = await dialog.showOpenDialog(window, {defaultPath: storage, properties: ['openDirectory', 'createDirectory']});
        if (!result.canceled && result.filePaths[0]) await saveStorage(result.filePaths[0]);
        return storage ?? null;
    });
    ipcMain.handle('temporary-storage', async event => {
        trusted(event); if (vm || booting) throw new Error('Shut down before changing storage');
        await saveStorage(undefined);
    });
    ipcMain.handle('boot', async (event, options) => {
        trusted(event); if (vm || booting || networkChanging) throw new Error('A guest is already running or network setup is in progress');
        if (storageError) throw new Error(storageError);
        if (storage) await checkStorage(storage);
        await loadFeatures();
        const guest = guestName(options?.guest ?? 'debian');
        const caps = guest === 'android' ? androidCaps : {hasJit, hasSmpJit, maxCpus, maxMemory};
        if (!caps) throw new Error('Android runtime assets are unavailable');
        const upExe = guest === 'android' ? androidExecutable : executable;
        const smpExe = guest === 'android' ? androidSmpExecutable : smpExecutable;
        const memory = options?.memory, gib = options?.diskGiB;
        const cpus = options?.cpus ?? 1;
        const zramMiB = options?.zramMiB;
        if (!Number.isInteger(zramMiB) || zramMiB < 0 || zramMiB > memory) throw new Error('Compressed swap capacity must be between 0 and guest RAM in MiB');
        const jit = options?.jit ?? false;
        if (typeof jit !== 'boolean' || (jit && !(cpus === 1 ? caps.hasJit : caps.hasSmpJit))) throw new Error('This runtime was built without JIT support');
        if (!Number.isInteger(memory) || memory < 512 || memory > caps.maxMemory || (guest === 'android' && memory < 2048) || !Number.isInteger(gib) || gib < (hardwareBackend ? 12 : 4) || gib > 1024) throw new Error('Invalid memory or disk size');
        if (!Number.isInteger(cpus) || cpus < 1 || cpus > caps.maxCpus || (!hardwareBackend && cpus > 1 && !existsSync(smpExe))) throw new Error('Requested CPU configuration is unavailable');
        const macInterface = hasMacBridge ? selectedMacInterface(options?.network, options?.tap) : undefined;
        const tap = hasMacBridge ? undefined : selectedTap(options?.network, options?.tap, hasTap && guest === 'debian');
        const adapter = tap ? (await tapAdapters()).find(a => a.guid.toLowerCase() === tap.toLowerCase()) : undefined;
        if (tap && !adapter) throw new Error('The selected TAP adapter is no longer installed. Refresh the adapter list.');
        booting = true;
        try {
            if (hardwareBackend && guest !== 'debian') throw new Error('The hardware backend supports Debian only');
            if (hardwareBackend && storage && existsSync(path.join(storage, 'unkernel-native-data.img')) && !existsSync(path.join(storage, process.arch === 'arm64' ? 'unkernel-qemu-arm64.qcow2' : 'unkernel-qemu-amd64.qcow2'))) {
                const choice = await dialog.showMessageBox(window, {type: 'info', message: 'This folder contains an earlier Linux installation.', detail: 'This version creates a separate Debian installation. The previous disk is preserved; installed applications are not transferred automatically.', buttons: ['Cancel', 'Create separate installation'], defaultId: 0, cancelId: 0});
                if (choice.response !== 1) throw new Error('New installation cancelled');
            }
            const macBridgeSocket = macInterface ? await ensureMacBridge(qemuResources, macInterface) : undefined;
            const data = hardwareBackend ? undefined : await dataDisk(gib, guest);
            currentGuest = guest; pendingFrame = false; pendingAudio = 0; lastFrame = undefined;
            const current = hardwareBackend ? await QemuMachine.start({resources: qemuResources, storage, memoryMiB: memory, cpus, diskGiB: gib, zramMiB, tap: adapter?.name, macBridgeSocket, onLog: report, testTcg: process.env.KW_QEMU_TEST_TCG === '1'}) : await NativeMachine.start({guest, executable: cpus > 1 ? smpExe : upExe, initrd: guest === 'android' ? androidInitrd : initrd, distro: guest === 'android' ? androidDistro : distro, data, memoryMiB: memory, cpus, zramMiB, tap, jit: jit ? true : undefined,
                onFrame: guest === 'android' ? frame => {lastFrame = frame; sendFrame();} : undefined,
                onAudio: guest === 'android' ? chunk => {
                    if (window.isDestroyed() || (chunk.event === 5 && pendingAudio >= 32)) return;
                    if (chunk.event === 5) pendingAudio++;
                    window.webContents.send('android-audio', chunk);
                } : undefined,
                onConsole: report, onLog: report}); vm = current;
            void current.exited.then(code => { void removeTemporaryDisk().catch(error => report(String(error))); if (vm === current) vm = undefined; terminal = undefined; vnc?.close(); if (!window.isDestroyed()) window.webContents.send('exit', code); });
            await current.ready(hardwareBackend ? 300000 : guest === 'android' ? 240000 : 120000);
            if (tap || macBridgeSocket) {await current.lanDhcp(); report('LAN bridge: requesting and renewing an address from your router. Use ip -4 addr to inspect the lease.\n');}
            terminal = await current.terminal();
            void (async () => { const reader = terminal!.output.getReader(); try {for (;;) {const r = await reader.read(); if (r.done) break; if (!window.isDestroyed()) window.webContents.send('terminal', r.value);}} catch (error) {report(String(error));} finally {reader.releaseLock();} })();
            return {persistent: !!storage};
        } catch (error) {
            // Keep shutdown available if the process started but guest services failed.
            if (vm) window.webContents.send('boot-failed-running', true);
            else await removeTemporaryDisk();
            throw error;
        } finally { booting = false; }
    });
    ipcMain.handle('import-folder', async (event, value) => {
        trusted(event);
        if (hardwareBackend) throw new Error('Browser disks belong to the earlier emulated system. File migration is required for this Debian installation.');
        const guest = guestName(value ?? 'debian');
        if (vm || booting) throw new Error('Shut down before importing a disk');
        if (!storage) throw new Error('Choose a destination storage folder first');
        const destination = path.join(storage, diskName(guest));
        if (existsSync(destination)) throw new Error('The destination already has a native disk. Choose an empty storage folder.');
        const selected = await dialog.showOpenDialog(window, {title: 'Choose the unkernel-data folder of a stopped browser session', properties: ['openDirectory']});
        if (selected.canceled) return null;
        booting = true;
        try { return await importFolder(selected.filePaths[0]!, destination, prepareFile); }
        finally { booting = false; }
    });
    ipcMain.handle('desktop', async (event, outlines = true, simpleBackground = true) => {trusted(event); if (typeof outlines !== 'boolean' || typeof simpleBackground !== 'boolean') throw new Error('Invalid display settings'); return startVnc(outlines, simpleBackground);});
    ipcMain.handle('shutdown', async event => {trusted(event); if (vm) return vm.shutdown();});
    ipcMain.handle('mount', async (event, readOnly) => {
        trusted(event); if (!vm) throw new Error('Start a guest first');
        if (typeof readOnly !== 'boolean') throw new Error('Invalid folder mode');
        const result = await dialog.showOpenDialog(window, {properties: ['openDirectory']});
        if (result.canceled) return null;
        return vm.mount(result.filePaths[0]!, readOnly);
    });
    ipcMain.handle('android-action', async (event, code) => {
        trusted(event); if (!vm || currentGuest !== 'android' || ![3, 4, 187].includes(code)) throw new Error('Invalid Android action');
        const result = await vm.exec('/system/bin/input', ['keyevent', String(code)], {user: 'root'});
        if (result.exitCode !== 0) throw new Error(result.stderr || 'Android action failed');
    });
    ipcMain.on('android-audio-ack', event => {trusted(event); pendingAudio = Math.max(0, pendingAudio - 1);});
    ipcMain.on('android-frame-ack', event => {trusted(event); pendingFrame = false; sendFrame();});
    ipcMain.on('android-input', (event, events) => {trusted(event); if (currentGuest === 'android' && vm instanceof NativeMachine && Array.isArray(events)) {try {vm.input(events);} catch (error) {report(String(error));}}});
    ipcMain.on('terminal-write', (event, data) => {trusted(event); if (typeof data === 'string' && data.length <= 65536) void terminal?.write(data).catch(error => report(String(error)));});
    ipcMain.on('terminal-resize', (event, cols, rows) => {trusted(event); if (Number.isInteger(cols) && cols > 0 && cols <= 1000 && Number.isInteger(rows) && rows > 0 && rows <= 1000) terminal?.resize(cols, rows);});
    await window.loadFile(path.join(__dirname, 'index.html'));
}
app.on('window-all-closed', () => app.quit());
