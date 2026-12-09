// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
test('packaging refuses a cached O1 runtime instead of silently shipping it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-package-flags-'));
    try {
        const runtime = join(dir, 'unkernel-native.exe');
        await writeFile(runtime, 'not executed: reject before packaging');
        await writeFile(join(dir, 'native-build.txt'), 'compiler=Clang 22\nconfiguration=Release\nflags=-O1 -DNDEBUG\n');
        const result = spawnSync(process.execPath, [resolve(import.meta.dirname, '../desktop/package.mjs'), 'win32', 'x64'], {
            env: {...process.env, KW_NATIVE_RUNTIME: runtime, KW_NATIVE_ASSETS: dir}, encoding: 'utf8', timeout: 30000,
        });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Rebuild .* with Release -O3 before packaging \(found -O1\)/);
    } finally {await rm(dir, {recursive: true, force: true});}
});
