// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('nativeLinux', {
  tapAdapters: () => ipcRenderer.invoke('tap-adapters'),
  networkSetup: (action, adapter) => ipcRenderer.invoke('network-setup', action, adapter),
  fullscreen: enabled => ipcRenderer.invoke('fullscreen', enabled),
  info: () => ipcRenderer.invoke('info'),
  diagnostics: () => ipcRenderer.invoke('diagnostics'),
  chooseStorage: () => ipcRenderer.invoke('choose-storage'),
  temporaryStorage: () => ipcRenderer.invoke('temporary-storage'),
  importFolder: guest => ipcRenderer.invoke('import-folder', guest),
  boot: options => ipcRenderer.invoke('boot', options),
  androidAction: code => ipcRenderer.invoke('android-action', code),
  input: events => ipcRenderer.send('android-input', events),
  audioAck: () => ipcRenderer.send('android-audio-ack'),
  frameAck: () => ipcRenderer.send('android-frame-ack'),
  desktop: (outlines, simpleBackground) => ipcRenderer.invoke('desktop', outlines, simpleBackground),
  clipboardState: (active, enabled) => ipcRenderer.invoke('clipboard-state', active, enabled),
  clipboardWrite: text => ipcRenderer.invoke('clipboard-write', text),
  mount: readOnly => ipcRenderer.invoke('mount', readOnly),
  shutdown: () => ipcRenderer.invoke('shutdown'),
  write: data => ipcRenderer.send('terminal-write', data),
  resize: (cols, rows) => ipcRenderer.send('terminal-resize', cols, rows),
  on: (event, callback) => {
    if (!['fullscreen-changed', 'terminal', 'log', 'exit', 'boot-failed-running', 'android-frame', 'android-audio', 'host-clipboard', 'desktop-clipboard-shortcut'].includes(event)) throw new Error('Unsupported event');
    const listener = (_, value) => callback(value);
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },
});
