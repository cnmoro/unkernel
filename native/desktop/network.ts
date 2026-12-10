// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
const run = promisify(execFile);
export const tapGuid = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i;
export function selectedTap(mode: unknown, guid: unknown, supported: boolean): string | undefined {
    if (mode === undefined || mode === 'nat') return undefined;
    if (mode !== 'tap' || !supported) throw new Error('Ethernet bridge is unavailable on this platform/runtime');
    if (typeof guid !== 'string' || !tapGuid.test(guid)) throw new Error('Select a TAP-Windows6 adapter first');
    return guid;
}
export async function tapAdapters(): Promise<{guid: string; name: string}[]> {
    if (process.platform !== 'win32') return [];
    // Fixed read-only query; neither adapter names nor user text enter PowerShell.
    const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; @(Get-CimInstance Win32_NetworkAdapter | Where-Object { $_.ServiceName -eq 'tap0901' -and $_.GUID } | ForEach-Object { @{guid=$_.GUID;name=$_.NetConnectionID} }) | ConvertTo-Json -Compress`;
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const {stdout} = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 15000, maxBuffer: 65536});
    const result = JSON.parse(stdout.trim() || '[]');
    return (Array.isArray(result) ? result : [result]).filter(a => typeof a.guid === 'string' && tapGuid.test(a.guid))
        .map(a => ({guid: a.guid, name: typeof a.name === 'string' && a.name ? a.name : a.guid}));
}
