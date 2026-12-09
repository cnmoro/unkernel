// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
// ssh2 uses runtime-loaded pure-JS crypto helpers. Optional native accelerators
// are intentionally excluded so the application remains cross-platform.
export async function copyRuntimeDependencies(app) {
    const done = new Set();
    async function copy(name) {
        if (done.has(name)) return; done.add(name);
        const source = path.dirname(require.resolve(name + '/package.json'));
        const metadata = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
        await fs.cp(source, path.join(app, 'node_modules', name), {recursive: true, filter: file => !file.endsWith('.node') && !file.includes(path.sep + 'node_modules' + path.sep + name + path.sep + 'node_modules')});
        for (const dependency of Object.keys(metadata.dependencies ?? {})) await copy(dependency);
    }
    await copy('ssh2');
}
