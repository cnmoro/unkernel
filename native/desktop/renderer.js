// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import RFB from './local-rfb.js';
import {installMacDeadTilde} from './mac-dead-tilde.js';
import {openAudio, stopAudio, releaseAndroidInput} from './android-display.js';
const api = window.nativeLinux;
const $ = id => document.getElementById(id);
const terminal = new Terminal({fontSize: 14, theme: {background: '#101318'}, cursorBlink: true});
const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open($('terminal'));
let rfb, running = false, guest = 'debian', macBridge = false;
const heldKeys = new Set();
const macKeyboard = /Mac/.test(navigator.platform);
const modifiers = [[0xffe3, 'ControlLeft'], [0xffe1, 'ShiftLeft'], [0xffe2, 'ShiftRight'], [macKeyboard ? 0xffe9 : 0xffeb, 'MetaLeft'], [macKeyboard ? 0xffeb : 0xffec, 'MetaRight']];
async function refreshAdapters() {
    const selected = $('tap').value || localStorage.getItem('tapAdapter');
    const adapters = await api.tapAdapters();
    $('tap').replaceChildren(...adapters.map(a => new Option(`${a.name} · ${a.guid}${macBridge ? (a.connected ? " · connected" : " · disconnected") + (a.ready ? " · ready" : "") : ""}`, a.guid)));
    if (adapters.some(a => a.guid === selected)) $('tap').value = selected;
    if (!adapters.length) $('tap').add(new Option(macBridge ? 'No physical Mac interface found' : 'No TAP-Windows6 adapter installed', ''));
}
$('network').onchange = () => {$('tap-settings').hidden = $('network').value !== 'tap'; if (!$('tap-settings').hidden) void refreshAdapters().catch(error);};
$('tap-refresh').onclick = () => refreshAdapters().catch(error);
$('tap-download').onclick = () => api.networkSetup('download').catch(error);
$('network-connections').onclick = () => api.networkSetup('connections').catch(error);
$('tap').onchange = () => localStorage.setItem('tapAdapter', $('tap').value);
async function configureMacBridge(action) {
    $('boot').disabled = true; $('mac-bridge-install').disabled = true; $('mac-bridge-remove').disabled = true;
    $('status').textContent = 'Approve the macOS administrator dialog to configure the bridge…';
    try {await api.networkSetup(action, $('tap').value); await refreshAdapters(); $('status').textContent = action === 'install-bridge' ? 'Mac bridge ready · start Debian to request a LAN address' : 'Mac bridge removed';}
    catch (e) {error(e);}
    finally {$('boot').disabled = false; $('mac-bridge-install').disabled = false; $('mac-bridge-remove').disabled = false;}
}
$('mac-bridge-install').onclick = () => configureMacBridge('install-bridge');
$('mac-bridge-remove').onclick = () => configureMacBridge('remove-bridge');
document.addEventListener('keydown', e => heldKeys.add(e.code), true);
document.addEventListener('keyup', e => heldKeys.delete(e.code), true);
window.addEventListener('blur', () => heldKeys.clear());
$('light-drag').checked = localStorage.getItem('lightDrag') !== 'false';
$('light-drag').onchange = () => localStorage.setItem('lightDrag', String($('light-drag').checked));
$('simple-background').checked = localStorage.getItem('simpleBackground') !== 'false';
$('simple-background').onchange = () => localStorage.setItem('simpleBackground', String($('simple-background').checked));
$('clipboard').checked = localStorage.getItem('shareClipboard') !== 'false';
function clipboardState(active = running && guest === 'debian' && !$('desktop').hidden && !!rfb) {
    return api.clipboardState(active, $('clipboard').checked).catch(error);
}
$('clipboard').onchange = () => {localStorage.setItem('shareClipboard', String($('clipboard').checked)); void clipboardState();};
api.on('host-clipboard', text => {if (running && !$('desktop').hidden && $('clipboard').checked) rfb?.clipboardPasteFrom(text);});
api.on('desktop-clipboard-shortcut', ({key, shift, text}) => {
    if (!rfb || !running || $('desktop').hidden || !$('clipboard').checked) return;
    if (typeof text === 'string') rfb.clipboardPasteFrom(text);
    // Preserve physical modifiers, including a Control/Command release that
    // arrived while the main process forwarded the shortcut.
    for (const [sym, code] of modifiers) rfb.sendKey(sym, code, code === 'ControlLeft' || (code === 'ShiftLeft' && shift));
    rfb.sendKey(key.charCodeAt(0), 'Key' + key.toUpperCase());
    for (const [sym, code] of modifiers) rfb.sendKey(sym, code, heldKeys.has(code));
});
function log(value) { $('log').textContent = ($('log').textContent + value).slice(-200000); $('log').scrollTop = $('log').scrollHeight; }
function error(e) { $('status').textContent = String(e.message ?? e); log(`${e}\n`); }
function state(active) { running = active; $('setup').hidden = active; for (const id of ['desktop-tab','mount','shutdown','fullscreen']) $(id).disabled = !active; }
function size() { if (!$('terminal').hidden) {fit.fit(); api.resize(terminal.cols, terminal.rows);} }
function showTerminal() { void clipboardState(false); releaseAndroidInput(); $('android').hidden = true; if (rfb) rfb.resizeSession = false; $('desktop').hidden = true; $('terminal').hidden = false; size(); terminal.focus(); }
async function showDesktop() {
    if (guest === 'android') {$('terminal').hidden = true; $('desktop').hidden = true; $('android').hidden = false; $('android-canvas').focus(); return;}
    $('status').textContent = 'Starting XFCE…';
    $('terminal').hidden = true; $('desktop').hidden = false;
    if (!rfb) {
        const url = await api.desktop($('light-drag').checked, $('simple-background').checked);
        rfb = new RFB($('desktop'), url); rfb.resizeSession = true; rfb.scaleViewport = true;
        const removeDeadTilde = macKeyboard ? installMacDeadTilde($('desktop'), (sym, code) => rfb?.sendKey(sym, code)) : () => {};
        rfb.addEventListener('clipboard', e => {if ($('clipboard').checked) void api.clipboardWrite(e.detail.text).catch(error);});
        rfb.addEventListener('disconnect', () => { removeDeadTilde(); void clipboardState(false); rfb = undefined; if (running) $('status').textContent = 'Desktop disconnected'; });
        rfb.addEventListener('connect', () => {$('status').textContent = 'Running'; void clipboardState(); if ($('start-fullscreen').checked) void api.fullscreen(true);});
    }
    rfb.resizeSession = true; void clipboardState();
}
api.on('terminal', bytes => terminal.write(new Uint8Array(bytes)));
api.on('log', log);
api.on('boot-failed-running', () => state(true));
api.on('exit', code => {void api.fullscreen(false); void clipboardState(false);releaseAndroidInput(); stopAudio(); state(false); rfb?.disconnect(); rfb = undefined; $('boot').disabled = false; $('status').textContent = code === 0 ? 'Shut down · disk flushed' : `Stopped with code ${code} · inspect log`;});
terminal.onData(data => api.write(data));
new ResizeObserver(size).observe($('terminal'));
async function refreshStorage() {
    const info = await api.info();
    $('storage-name').textContent = info.storage || 'Temporary session';
    $('boot').disabled = !info.ready || !!info.storageError;
    $('status').textContent = info.storageError || (info.storage ? 'Storage folder selected' : 'Temporary session');
}
$('storage').onclick = async () => {try {await api.chooseStorage(); await refreshStorage();} catch(e) {error(e);}};
$('temporary-storage').onclick = async () => {try {await api.temporaryStorage(); await refreshStorage();} catch(e) {error(e);}};
$('import').onclick = async () => {
    $('boot').disabled = true; $('import').disabled = true;
    try {const size = await api.importFolder(guest); if (size) {$('disk').value = Math.ceil(size / 1024 ** 3); $('status').textContent = 'Browser disk imported · source preserved';}}
    catch(e) {error(e);}
    finally {$('boot').disabled = false; $('import').disabled = false;}
};
$('boot').onclick = async () => {
    $('boot').disabled = true; $('status').textContent = `Booting ${guest === 'android' ? 'Android' : 'Debian'}…`; terminal.clear();
    if (guest === 'android') {openAudio(); $('android-canvas').getContext('2d').clearRect(0, 0, 1280, 1280);}
    try {
        const result = await api.boot({guest, network: $('network').value, tap: $('tap').value, memory: Number($('memory').value), diskGiB: Number($('disk').value), zramMiB: Number($('zram').value), cpus: Number($('cpus').value), jit: $('jit').checked});
        state(true); $('status').textContent = result.persistent ? 'Running · persistent disk' : 'Running · temporary'; showTerminal();
        if (guest === 'android' || $('auto-desktop').checked) await showDesktop();
        if (guest === 'android') $('status').textContent = 'Android is starting…';
    } catch(e) {error(e); $('boot').disabled = false;}
};
$('terminal-tab').onclick = showTerminal;
$('diagnostics').onclick = async () => {try {if (await api.diagnostics()) $('status').textContent = 'Diagnostics exported';} catch(e) {error(e);}};
$('desktop-tab').onclick = () => showDesktop().catch(error);
$('mount').onclick = async () => {try {const path = await api.mount($('readonly').checked); if (path) {$('status').textContent = `Folder available at ${path}`; log(`Shared folder: ${path}\n`);}} catch(e) {error(e);}};
$('shutdown').onclick = async () => {try {$('status').textContent = 'Shutting down and saving…'; await api.shutdown();} catch(e) {error(e);}};
api.info().then(info => {
    macBridge = !!info.hasMacBridge;
    $('windows-bridge-help').hidden = macBridge; $('mac-bridge-help').hidden = !macBridge;
    if (macBridge) {$('tap-label').textContent = 'Mac interface'; $('network').querySelector('[value=tap]').textContent = 'Own LAN IP (Mac bridge)';}
    $('memory').max = info.maxMemory; $('memory').value = info.memory;
    $('zram').max = info.memory; $('zram').value = Math.floor(info.memory / 2);
    $('memory').onchange = () => {$('zram').max = $('memory').value; if (Number($('zram').value) > Number($('memory').value)) $('zram').value = $('memory').value;};
    const chooseGuest = () => {
        guest = $('guest').value;
        $('network').querySelector('[value=tap]').disabled = !(info.hasTap || info.hasMacBridge) || guest !== 'debian';
        if (!(info.hasTap || info.hasMacBridge) || guest !== 'debian') {$('network').value = 'nat'; $('tap-settings').hidden = true;}
        const caps = guest === 'android' ? info.android : info;
        $('memory').min = guest === 'android' ? 2048 : 512; $('memory').max = caps.maxMemory;
        $('memory').value = Math.min(caps.maxMemory, Math.max(Number($('memory').min), Number($('memory').value))); $('memory').onchange();
        $('zram').disabled = guest === 'android'; $('auto-desktop').disabled = guest === 'android';
        $('cpus').max = caps.maxCpus; $('cpus').disabled = caps.maxCpus === 1;
        $('cpus').value = guest === 'android' ? Math.min(2, caps.maxCpus) : 1;
        const jitState = () => {$('jit').disabled = !(Number($('cpus').value) === 1 ? caps.hasJit : caps.hasSmpJit); if ($('jit').disabled) $('jit').checked = false;};
        $('cpus').onchange = jitState; jitState(); $('jit').checked = false;
        $('boot').textContent = guest === 'android' ? 'Start Android' : 'Start Debian';
    };
    $('guest').querySelector('[value=android]').disabled = !info.android || info.android.maxMemory < 2048;
    $('guest').onchange = chooseGuest; chooseGuest();
    if (info.backend === 'qemu') {
        $('guest').closest('label').hidden = true; $('import').hidden = true;
        for (const id of ['jit','light-drag','simple-background']) {$(id).checked = false; $(id).closest('label').hidden = true;}
        $('cpus').value = Math.min(4, info.maxCpus); $('disk').min = 12; $('disk').value = 32; $('auto-desktop').checked = true;
    }
    $('storage-name').textContent = info.storage || 'Temporary session';
    $('boot').disabled = !info.ready || !!info.storageError;
    if (info.storageError) error(info.storageError);
    if (!info.ready) { error(`Runtime assets are missing in ${info.resources}`); }
    size();
}).catch(e => {$('boot').disabled = true; error(e);});

$('fullscreen').onclick = () => api.fullscreen(true).catch(error);
$('exit-fullscreen').onclick = () => api.fullscreen(false).catch(error);
$('start-fullscreen').checked = localStorage.getItem('startFullscreen') === 'true';
$('start-fullscreen').onchange = () => localStorage.setItem('startFullscreen', String($('start-fullscreen').checked));
api.on('fullscreen-changed', enabled => {
    document.body.classList.toggle('fullscreen', enabled);
    if (rfb) for (const [sym, code] of [...modifiers, [0xffe4, 'ControlRight'], [0xffe9, 'AltLeft'], [0xffea, 'AltRight']]) rfb.sendKey(sym, code, false);
    heldKeys.clear(); setTimeout(size, 100);
});
