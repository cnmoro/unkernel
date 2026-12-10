// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {accelerator, argumentsFor, resourcePath, shellQuote, sshForwardPort, hostAudio} from '../../desktop/qemu/config.ts';
test('native sound uses output-only HDA and the host platform backend', () => {
    assert.equal(hostAudio('darwin').driver, 'coreaudio');
    assert.equal(hostAudio('win32').driver, 'dsound');
    const args = argumentsFor({schema: 1, arch: 'arm64', binary: 'qemu', imageTool: 'img', image: 'base'}, '/resources', '/disk', 'hvf', 4096, 2, 'http://10.0.2.2/seed/', '52:54:00:01:02:03', '/boot.log', undefined, false, {driver: 'wav', path: '/audio, test.wav'});
    assert.deepEqual(JSON.parse(args[args.indexOf('-audiodev') + 1]!), {driver: 'wav', path: '/audio, test.wav', id: 'sound', in: {voices: 0}});
    assert.ok(args.includes('hda-output,audiodev=sound'));
    assert.ok(!args.some(arg => /hda-(duplex|micro)/.test(arg)));
});
test('native guest architecture is required and hardware does not fall back silently', () => {
    assert.equal(accelerator('win32','x64','amd64'),'whpx');
    assert.equal(accelerator('darwin','arm64','arm64'),'hvf');
    assert.throws(()=>accelerator('win32','x64','arm64'),/architecture/);
    assert.throws(()=>accelerator('darwin','x64','amd64'),/unavailable/);
    assert.equal(accelerator('linux','x64','arm64',true),'tcg');
});
test('disk paths are JSON values and the control port is loopback only', () => {
    const args=argumentsFor({schema:1,arch:'amd64',binary:'qemu',imageTool:'img',image:'base'},'/resources','C:\\Users\\User, name\\disk.qcow2','whpx',8192,4,'http://10.0.2.2:1234/random/','52:54:00:12:34:56','boot.log');
    assert.equal(JSON.parse(args[args.indexOf('-blockdev')+1]!).file.filename,'C:\\Users\\User, name\\disk.qcow2');
    assert.ok(args.includes('user,id=management,hostfwd=tcp:127.0.0.1:0-:22'));
    assert.ok(!args.some(x=>x.includes('tcg')));
    assert.throws(()=>resourcePath('/resources','../external'));
});
test('SSH forward parsing and shell quoting do not reinterpret user values', () => {
    assert.equal(sshForwardPort('  TCP[HOST_FORWARD]  15  127.0.0.1  49201  10.0.2.15  22  0  0\n'),49201);
    assert.throws(()=>sshForwardPort('TCP[HOST_FORWARD] 15 0.0.0.0 49201 10.0.2.15 22 0 0'));
    assert.equal(shellQuote("a'b;$(uname)"),"'a'\\''b;$(uname)'");
    assert.throws(()=>shellQuote('x\0y'));
});

test('Windows TAP adapter names remain one JSON value', () => {
    const config = {schema: 1 as const, arch: 'amd64' as const, binary: 'qemu.exe', imageTool: 'qemu-img.exe', image: 'debian.qcow2'};
    const name = 'Local Ethernet,1';
    const args = argumentsFor(config, '/app', '/disk', 'whpx', 4096, 4, 'http://10.0.2.2/seed/', '52:54:00:01:02:03', '/boot.log', name);
    const lan = JSON.parse(args[args.lastIndexOf('-netdev') + 1]!);
    assert.equal(lan.ifname, name);
    assert.match(args.at(-1)!, /mac=52:54:00:01:02:83/);
});
