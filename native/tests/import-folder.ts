// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {importFolder} from '../import-folder.ts';
function transaction(puts: [number, number][], dels: number[] = [], gen = 1) {
    const data = Buffer.alloc(16 + (puts.length + dels.length) * 4 + puts.length * 4096);
    [0x3144574b, puts.length, dels.length, gen].forEach((v, i) => data.writeUInt32LE(v, i * 4));
    [...puts.map(([n]) => n), ...dels].forEach((v, i) => data.writeUInt32LE(v, 16 + i * 4));
    puts.forEach(([, v], i) => data.fill(v, 16 + (puts.length + dels.length) * 4 + i * 4096, 16 + (puts.length + dels.length) * 4 + (i + 1) * 4096));
    return data;
}
for (const scenario of ['valid', 'gap', 'truncated', 'range', 'existing', 'duplicate', 'source-change']) test(`import: ${scenario}`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-import-'));
    const source = path.join(dir, 'source'), destination = path.join(dir, 'disk.img');
    await fs.mkdir(source);
    const cp = '12345678-1234-1234-1234-123456789abc';
    const manifest = {version: 2, size: 32768, identity: 'unkernel-folder-v2 size=32768 bs=4096', uid: 'fixture', checkpoint: {id: cp, next: 3, parts: 1, gen: 7}};
    try {
        await fs.writeFile(path.join(source, 'disk.json'), JSON.stringify(manifest));
        await fs.writeFile(path.join(source, `checkpoint-${cp}-0.kwc`), transaction(scenario === 'duplicate' ? [[0, 10], [0, 20]] : [[0, 10], [2, 20]], [], 7));
        let data = transaction([[scenario === 'range' ? 8 : 3, 30]], [2]);
        if (scenario === 'truncated') data = data.subarray(0, data.length - 1);
        await fs.writeFile(path.join(source, scenario === 'gap' ? '0000000004.kwd' : '0000000003.kwd'), data);
        if (scenario === 'existing') await fs.writeFile(destination, 'preserve me');
        const before = await fs.readFile(path.join(source, `checkpoint-${cp}-0.kwc`));
        if (scenario === 'valid') {
            assert.equal(await importFolder(source, destination), 32768);
            const result = await fs.readFile(destination);
            assert.deepEqual([...Array(4)].map((_, i) => result[i * 4096]), [10, 0, 0, 30]);
            assert.deepEqual(await fs.readFile(path.join(source, `checkpoint-${cp}-0.kwc`)), before);
        } else if (scenario === 'source-change') {
            // Keep changing the source while the async importer reads its blocks.
            const file = path.join(source, 'disk.json');
            let changed = false;
            const timer = setInterval(() => { changed = !changed; void fs.writeFile(file, JSON.stringify({...manifest, uid: changed ? 'changed' : 'fixture'})).catch(() => {}); }, 1);
            try {await assert.rejects(importFolder(source, destination));} finally {clearInterval(timer);}
        } else await assert.rejects(importFolder(source, destination));
        if (scenario === 'existing') assert.equal(await fs.readFile(destination, 'utf8'), 'preserve me');
        if (scenario !== 'valid' && scenario !== 'existing') await assert.rejects(fs.stat(destination));
    } finally {await fs.rm(dir, {recursive: true, force: true});}
});
