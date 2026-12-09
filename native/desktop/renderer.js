// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import RFB from '@novnc/novnc';
import {openAudio, stopAudio, releaseAndroidInput} from './android-display.js';
const api = window.nativeLinux;
const $ = id => document.getElementById(id);
const terminal = new Terminal({fontSize: 14, theme: {background: '#101318'}, cursorBlink: true});
const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open($('terminal'));
let rfb, running = false, guest = 'debian';
function log(value) { $('log').textContent = ($('log').textContent + value).slice(-200000); $('log').scrollTop = $('log').scrollHeight; }
function error(e) { $('status').textContent = String(e.message ?? e); log(`${e}\n`); }
function state(active) { running = active; $('setup').hidden = active; for (const id of ['desktop-tab','mount','shutdown']) $(id).disabled = !active; }
function size() { if (!$('terminal').hidden) {fit.fit(); api.resize(terminal.cols, terminal.rows);} }
function showTerminal() { releaseAndroidInput(); $('android').hidden = true; if (rfb) rfb.resizeSession = false; $('desktop').hidden = true; $('terminal').hidden = false; size(); terminal.focus(); }
async function showDesktop() {
    if (guest === 'android') {$('terminal').hidden = true; $('desktop').hidden = true; $('android').hidden = false; $('android-canvas').focus(); return;}
    $('status').textContent = 'Starting XFCE…';
    $('terminal').hidden = true; $('desktop').hidden = false;
    if (!rfb) {
        const url = await api.desktop();
        rfb = new RFB($('desktop'), url); rfb.resizeSession = true; rfb.scaleViewport = true;
        rfb.addEventListener('disconnect', () => { rfb = undefined; if (running) $('status').textContent = 'Desktop disconnected'; });
        rfb.addEventListener('connect', () => {$('status').textContent = 'Running';});
    }
    rfb.resizeSession = true;
}
api.on('terminal', bytes => terminal.write(new Uint8Array(bytes)));
api.on('log', log);
api.on('boot-failed-running', () => state(true));
api.on('exit', code => {releaseAndroidInput(); stopAudio(); state(false); rfb?.disconnect(); rfb = undefined; $('boot').disabled = false; $('status').textContent = code === 0 ? 'Shut down · disk flushed' : `Stopped with code ${code} · inspect log`;});
terminal.onData(data => api.write(data));
new ResizeObserver(size).observe($('terminal'));
$('storage').onclick = async () => {try {const folder = await api.chooseStorage(); if (folder) $('storage-name').textContent = folder;} catch(e) {error(e);}};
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
        const result = await api.boot({guest, memory: Number($('memory').value), diskGiB: Number($('disk').value), zramMiB: Number($('zram').value), cpus: Number($('cpus').value), jit: $('jit').checked});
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
    $('memory').max = info.maxMemory; $('memory').value = info.memory;
    $('zram').max = info.memory; $('zram').value = Math.floor(info.memory / 2);
    $('memory').onchange = () => {$('zram').max = $('memory').value; if (Number($('zram').value) > Number($('memory').value)) $('zram').value = $('memory').value;};
    const chooseGuest = () => {
        guest = $('guest').value;
        const caps = guest === 'android' ? info.android : info;
        $('memory').min = guest === 'android' ? 2048 : 512; $('memory').max = caps.maxMemory;
        $('memory').value = Math.min(caps.maxMemory, Math.max(Number($('memory').min), Number($('memory').value))); $('memory').onchange();
        $('zram').disabled = guest === 'android'; $('auto-desktop').disabled = guest === 'android';
        $('cpus').max = caps.maxCpus; $('cpus').disabled = caps.maxCpus === 1;
        $('cpus').value = guest === 'android' ? Math.min(2, caps.maxCpus) : 1;
        const jitState = () => {$('jit').disabled = !(Number($('cpus').value) === 1 ? caps.hasJit : caps.hasSmpJit); if ($('jit').disabled) $('jit').checked = false;};
        $('cpus').onchange = jitState; jitState(); $('jit').checked = guest === 'android' && !$('jit').disabled;
        $('boot').textContent = guest === 'android' ? 'Start Android' : 'Start Debian';
    };
    $('guest').querySelector('[value=android]').disabled = !info.android || info.android.maxMemory < 2048;
    $('guest').onchange = chooseGuest; chooseGuest();
    $('boot').disabled = !info.ready;
    if (!info.ready) { error(`Runtime assets are missing in ${info.resources}`); }
    size();
}).catch(e => {$('boot').disabled = true; error(e);});
