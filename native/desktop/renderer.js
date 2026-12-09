// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import RFB from '@novnc/novnc';
const api = window.nativeLinux;
const $ = id => document.getElementById(id);
const terminal = new Terminal({fontSize: 14, theme: {background: '#101318'}, cursorBlink: true});
const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open($('terminal'));
let rfb, running = false;
function log(value) { $('log').textContent = ($('log').textContent + value).slice(-200000); $('log').scrollTop = $('log').scrollHeight; }
function error(e) { $('status').textContent = String(e.message ?? e); log(`${e}\n`); }
function state(active) { running = active; $('setup').hidden = active; for (const id of ['desktop-tab','mount','shutdown']) $(id).disabled = !active; }
function size() { if (!$('terminal').hidden) {fit.fit(); api.resize(terminal.cols, terminal.rows);} }
function showTerminal() { if (rfb) rfb.resizeSession = false; $('desktop').hidden = true; $('terminal').hidden = false; size(); terminal.focus(); }
async function showDesktop() {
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
api.on('exit', code => {state(false); rfb?.disconnect(); rfb = undefined; $('boot').disabled = false; $('status').textContent = code === 0 ? 'Shut down · disk flushed' : `Stopped with code ${code} · inspect log`;});
terminal.onData(data => api.write(data));
new ResizeObserver(size).observe($('terminal'));
$('storage').onclick = async () => {try {const folder = await api.chooseStorage(); if (folder) $('storage-name').textContent = folder;} catch(e) {error(e);}};
$('import').onclick = async () => {
    $('boot').disabled = true; $('import').disabled = true;
    try {const size = await api.importFolder(); if (size) {$('disk').value = Math.ceil(size / 1024 ** 3); $('status').textContent = 'Browser disk imported · source preserved';}}
    catch(e) {error(e);}
    finally {$('boot').disabled = false; $('import').disabled = false;}
};
$('boot').onclick = async () => {
    $('boot').disabled = true; $('status').textContent = 'Booting Debian…'; terminal.clear();
    try {
        const result = await api.boot({memory: Number($('memory').value), diskGiB: Number($('disk').value), zramMiB: Number($('zram').value), cpus: Number($('cpus').value), jit: $('jit').checked});
        state(true); $('status').textContent = result.persistent ? 'Running · persistent disk' : 'Running · temporary'; showTerminal();
        if ($('auto-desktop').checked) await showDesktop();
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
    $('jit').disabled = !info.hasJit;
    $('cpus').onchange = () => {$('jit').disabled = !(Number($('cpus').value) === 1 ? info.hasJit : info.hasSmpJit); if ($('jit').disabled) $('jit').checked = false;};
    $('cpus').max = info.maxCpus; $('cpus').disabled = info.maxCpus === 1;
    $('boot').disabled = !info.ready;
    if (!info.ready) { error(`Runtime assets are missing in ${info.resources}`); }
    size();
}).catch(e => {$('boot').disabled = true; error(e);});
