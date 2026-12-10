// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nodeFs} from '../../js/node/nodefs.ts';

test('host directories remain searchable in the Linux guest on Windows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-nodefs-'));
    try {
        const fs = nodeFs(dir);
        const root = await fs.getattr('/');
        assert.equal(root.type, 'dir');
        assert.ok(root.mode! & 0o100, 'guest owner needs directory search permission');
        const file = await fs.create!('/file.txt', 0o600);
        try {
            await file.write!(0, new TextEncoder().encode('shared'));
            assert.equal(new TextDecoder().decode(await file.read(0, 6)), 'shared');
            assert.equal((await file.getattr!()).mode! & 0o111, 0, 'files are not made executable');
        } finally { await file.close!(); }
        await fs.mkdir!('/nested', 0o700);
        assert.ok((await fs.getattr('/nested')).mode! & 0o100);
    } finally { await rm(dir, {recursive: true, force: true}); }
});
