// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {QemuMachine} from '../../desktop/qemu/machine.ts';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-audio-test-'));
const recording = path.join(root, 'output.wav');
let vm: QemuMachine | undefined;
try {
    for (const record of [true, ...(['darwin', 'win32'].includes(process.platform) ? [false] : [])]) {
        let log = '';
        vm = await QemuMachine.start({resources: process.env.KW_QEMU_RESOURCES!, storage: path.join(root, 'disk'), memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 0, ...(record ? {audio: {driver: 'wav' as const, path: recording}} : {}), onLog: text => {log += text; process.stderr.write(text);}});
        await vm.ready(180000);
        const socket = await vm.desktop(false, {waitForAudio: true}); await socket.close();
        const result = await vm.exec('/bin/sh', ['-ec', `
export XDG_RUNTIME_DIR=/run/user/$(id -u)
pactl info
pactl list short sinks
test "$(pactl get-default-sink)" != auto_null
pactl set-sink-mute @DEFAULT_SINK@ 0
pactl set-sink-volume @DEFAULT_SINK@ 35%
python3 - <<'PY'
import math,struct,wave
with wave.open('/tmp/unkernel-tone.wav','wb') as out:
 out.setparams((2,2,48000,0,'NONE','not compressed'))
 out.writeframes(b''.join(struct.pack('<hh',int(10000*math.sin(2*math.pi*440*i/48000)),int(10000*math.sin(2*math.pi*440*i/48000))) for i in range(48000)))
PY
paplay /tmp/unkernel-tone.wav
`], {timeout: 30000});
        assert.equal(result.exitCode, 0, result.stderr + result.stdout);
        assert.match(result.stdout, /alsa_output/);
        assert.equal(await vm.shutdown(), 0); vm = undefined;
        assert.doesNotMatch(log, /(?:Could not|failed to) (?:init|open|create).*audio|audio.*(?:failed|error)/i);
        if (record) {
            const bytes = await fs.readFile(recording);
            assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
            assert.equal(bytes.readUInt16LE(34), 16);
            const offset = bytes.indexOf(Buffer.from('data')) + 8;
            assert.ok(offset >= 8 && bytes.length > offset + 4000, 'Guest playback must reach the QEMU host audio backend');
            let peak = 0, nonzero = 0;
            for (let i = offset; i + 1 < bytes.length; i += 2) {const sample = Math.abs(bytes.readInt16LE(i)); peak = Math.max(peak, sample); if (sample > 20) nonzero++;}
            assert.ok(peak > 100 && nonzero > 10000, `Recorded audio must contain a signal, not just silence: peak=${peak}, samples=${nonzero}`);
            const rate = bytes.readUInt32LE(24), channels = bytes.readUInt16LE(22);
            const frames = [];
            for (let i = offset; i + channels * 2 <= bytes.length; i += channels * 2) frames.push(bytes.readInt16LE(i));
            const first = frames.findIndex(sample => Math.abs(sample) > 20), last = frames.findLastIndex(sample => Math.abs(sample) > 20);
            let crossings = 0;
            for (let i = first + 1; i <= last; i++) if (frames[i - 1]! < 0 && frames[i]! >= 0) crossings++;
            const frequency = crossings * rate / (last - first);
            assert.ok(frequency > 430 && frequency < 450, `Expected a 440 Hz tone, recorded ${frequency} Hz`);
            console.log('GUEST_PULSE_HDA_HOST_PCM_PASS', {peak, nonzero, frequency});
        } else console.log('HOST_NATIVE_AUDIO_PLAYBACK_PASS');
    }
} finally {
    if (vm && vm.child.exitCode === null) {await vm.shutdown().catch(() => {vm?.child.kill();}); await vm.exited;}
    await fs.rm(root, {recursive: true, force: true});
}
