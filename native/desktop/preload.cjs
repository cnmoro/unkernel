// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('nativeLinux', {
  info: () => ipcRenderer.invoke('info'),
  diagnostics: () => ipcRenderer.invoke('diagnostics'),
  chooseStorage: () => ipcRenderer.invoke('choose-storage'),
  importFolder: () => ipcRenderer.invoke('import-folder'),
  boot: options => ipcRenderer.invoke('boot', options),
  desktop: () => ipcRenderer.invoke('desktop'),
  mount: readOnly => ipcRenderer.invoke('mount', readOnly),
  shutdown: () => ipcRenderer.invoke('shutdown'),
  write: data => ipcRenderer.send('terminal-write', data),
  resize: (cols, rows) => ipcRenderer.send('terminal-resize', cols, rows),
  on: (event, callback) => {
    if (!['terminal', 'log', 'exit', 'boot-failed-running'].includes(event)) throw new Error('Unsupported event');
    const listener = (_, value) => callback(value);
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },
});
