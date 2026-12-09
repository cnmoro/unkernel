// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
await mkdir(new URL('dist/', import.meta.url), {recursive: true});
await build({entryPoints: ['main.ts'], outfile: 'dist/main.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'ssh2'], target: 'node24'});
await build({entryPoints: ['preload.cjs'], outfile: 'dist/preload.cjs', bundle: true, platform: 'node', format: 'cjs', external: ['electron']});
await build({entryPoints: ['renderer.js'], outfile: 'dist/renderer.js', bundle: true, platform: 'browser', format: 'esm'});
await copyFile('index.html', 'dist/index.html');
await copyFile('style.css', 'dist/style.css');
