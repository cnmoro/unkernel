// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
const blockSize = 4096;
const tx = /^[0-9]{10}\.kwd$/;
function integer(value: unknown, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid disk metadata integer');
    return value;
}
async function signature(file: string) {
    const s = await fs.lstat(file, {bigint: true});
    if (!s.isFile() || s.isSymbolicLink()) throw new Error(`Not a regular disk file: ${file}`);
    return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}
async function read(file: fs.FileHandle, length: number, position: number) {
    const bytes = Buffer.alloc(length); let done = 0;
    while (done < length) {const r = await file.read(bytes, done, length - done, position + done); if (!r.bytesRead) throw new Error('Truncated browser disk'); done += r.bytesRead;}
    return bytes;
}
async function write(file: fs.FileHandle, bytes: Uint8Array, position: number) {
    let done = 0;
    while (done < bytes.length) {const r = await file.write(bytes, done, bytes.length - done, position + done); if (!r.bytesWritten) throw new Error('Disk write made no progress'); done += r.bytesWritten;}
}
/** Import only from a stopped browser disk, without changing its files. */
export async function importFolder(source: string, destination: string, prepareFile?: (file: string) => Promise<void>) {
    const manifest = path.join(source, 'disk.json');
    const before = await signature(manifest);
    if ((await fs.stat(manifest)).size > 65536) throw new Error('Invalid disk manifest size');
    const raw = await fs.readFile(manifest, 'utf8');
    const meta = JSON.parse(raw);
    if (!meta || typeof meta.uid !== 'string' || !meta.uid || typeof meta.identity !== 'string') throw new Error('Invalid browser disk identity');
    const legacy = meta.version === undefined ? /^unkernel-folder-v1 size=(\d+) bs=4096$/.exec(meta.identity) : null;
    const size = integer(legacy && meta.version === undefined ? Number(legacy[1]) : meta.size, blockSize, 1024 ** 4);
    if (size % blockSize || (!legacy && (meta.version !== 2 || meta.identity !== `unkernel-folder-v2 size=${size} bs=4096`))) throw new Error('Unsupported browser disk format');
    const temporary = path.join(path.dirname(destination), `.unkernel-import-${randomBytes(12).toString('hex')}`);
    let out = await fs.open(temporary, 'wx', 0o600);
    try {
        if (prepareFile) {await out.close(); await prepareFile(temporary); out = await fs.open(temporary, 'r+');}
        await out.truncate(size);
        const snapshots = new Map<string, string>();
        const apply = async (name: string, generation?: number, seen?: Set<number>) => {
            const filePath = path.join(source, name); snapshots.set(name, await signature(filePath));
            const file = await fs.open(filePath, 'r');
            try {
                const header = await read(file, 16, 0);
                const puts = header.readUInt32LE(4), dels = header.readUInt32LE(8), gen = header.readUInt32LE(12);
                if (header.readUInt32LE(0) !== 0x3144574b || puts + dels > size / blockSize || (await file.stat()).size !== 16 + (puts + dels) * 4 + puts * blockSize) throw new Error(`Invalid transaction: ${name}`);
                if (generation !== undefined && (gen !== generation || dels || !puts || puts > 8192)) throw new Error(`Invalid checkpoint: ${name}`);
                for (let i = 0; i < puts + dels; i++) {
                    const index = (await read(file, 4, 16 + i * 4)).readUInt32LE();
                    if (index >= size / blockSize || seen?.has(index)) throw new Error(`Invalid or duplicate checkpoint block: ${name}`);
                    seen?.add(index);
                    const data = i < puts ? await read(file, blockSize, 16 + (puts + dels) * 4 + i * blockSize) : Buffer.alloc(blockSize);
                    await write(out, data, index * blockSize);
                }
            } finally { await file.close(); }
        };
        let seq = 0;
        if (meta.checkpoint !== undefined) {
            const cp = meta.checkpoint;
            if (!cp || typeof cp.id !== 'string' || !/^[0-9a-f-]{36}$/.test(cp.id)) throw new Error('Invalid checkpoint identity');
            seq = integer(cp.next, 1, 9999999999);
            const parts = integer(cp.parts, 0, Math.ceil(size / blockSize / 8192));
            const generation = integer(cp.gen, 0, 0xffffffff), seen = new Set<number>();
            for (let i = 0; i < parts; i++) await apply(`checkpoint-${cp.id}-${i}.kwc`, generation, seen);
        }
        const start = seq;
        const names = async () => (await fs.readdir(source)).filter(n => tx.test(n) && Number(n.slice(0, 10)) >= start).sort();
        const transactions = await names();
        for (let i = 0; i < transactions.length; i++) {
            const name = transactions[i]!;
            if (Number(name.slice(0, 10)) !== seq) throw new Error(`Missing transaction before ${name}`);
            const snap = await signature(path.join(source, name));
            if ((await fs.stat(path.join(source, name))).size === 0 && i === transactions.length - 1) { snapshots.set(name, snap); break; }
            await apply(name); seq++;
        }
        if (!seq) throw new Error('Browser disk has not been initialized');
        for (const [name, sig] of snapshots) if (await signature(path.join(source, name)) !== sig) throw new Error('Source changed during import; shut down the browser guest first');
        if (before !== await signature(manifest) || raw !== await fs.readFile(manifest, 'utf8') || JSON.stringify(transactions) !== JSON.stringify(await names())) throw new Error('Source changed during import');
        await out.sync(); await out.close();
        await fs.link(temporary, destination); // atomically publish, never replace
        if (process.platform !== 'win32') {const dir = await fs.open(path.dirname(destination), 'r'); try {await dir.sync();} finally {await dir.close();}}
        return size;
    } finally { await out.close().catch(() => {}); await fs.unlink(temporary).catch(() => {}); }
}
