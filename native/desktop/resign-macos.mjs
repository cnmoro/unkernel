// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {signAsync} from '@electron/osx-sign';
import {macDevelopmentSigning} from './macos-signing.mjs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
if (process.platform !== 'darwin' || process.argv.length !== 3) throw new Error('Usage on macOS: node native/desktop/resign-macos.mjs /path/to/copied/Unkernel Desktop.app');
const app = path.resolve(process.argv[2]);
await signAsync({app, platform: 'darwin', ...macDevelopmentSigning});
execFileSync('codesign', ['--verify', '--deep', '--strict', app], {stdio: 'inherit'});
console.log('MACOS_DEVELOPMENT_RESIGN_PASS', app);
