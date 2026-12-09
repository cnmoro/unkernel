// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {argumentsFor} from '../../desktop/qemu/config.ts';
import {bridgeInstallScript, macBridgePaths, parseMacAdapters, selectedMacInterface} from '../../desktop/qemu/macos-network.ts';
test('Mac bridge accepts physical BSD interfaces, not arbitrary command arguments', () => {
    assert.equal(selectedMacInterface('nat', '../../tmp'), undefined);
    assert.equal(selectedMacInterface('tap', 'en0'), 'en0');
    for (const value of ['en0;id', 'en0\n', '../../tmp', 'utun8', '{a-guid}', 'en0,script=bad']) assert.throws(() => selectedMacInterface('tap', value));
    assert.throws(() => macBridgePaths('en0', 0));
    assert.notEqual(macBridgePaths('en0', 501).socket, macBridgePaths('en0', 502).socket);
});
test('Mac adapter list excludes VPN and Thunderbolt bridge devices', () => {
    assert.deepEqual(parseMacAdapters('Hardware Port: Wi-Fi\nDevice: en0\nEthernet Address: 00:11\n\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\n\nHardware Port: USB Ethernet\nDevice: en3\n'), [{guid: 'en0', name: 'Wi-Fi'}, {guid: 'en3', name: 'USB Ethernet'}]);
});
test('Mac bridge adds a separate LAN NIC while keeping loopback-only management', () => {
    const config = {schema: 1 as const, arch: 'arm64' as const, binary: 'qemu', imageTool: 'img', image: 'base'};
    const args = argumentsFor(config, '/app', '/disk', 'hvf', 4096, 4, 'http://10.0.2.2/seed/', '52:54:00:01:02:03', '/boot.log', undefined, true);
    assert.ok(args.includes('socket,id=lan,fd=3'));
    assert.ok(args.includes('user,id=management,hostfwd=tcp:127.0.0.1:0-:22'));
    assert.match(args.at(-1)!, /mac=52:54:00:01:02:83/);
    assert.throws(() => argumentsFor(config, '/app', '/disk', 'whpx', 4096, 4, 'seed', '52:54:00:01:02:03', '/boot.log', undefined, true));
});
test('privileged installation has fixed destinations and quotes source paths', () => {
    const script = bridgeInstallScript('en0', 501, 'moro', 'staff', "/Users/test's app/$(id)/socket_vmnet", 'a'.repeat(64));
    assert.ok(script.includes("'/Users/test'\\''s app/$(id)/socket_vmnet'"));
    assert.ok(script.includes('codesign --verify --strict'));
    assert.ok(script.includes('shasum -a 256'));
    assert.ok(script.includes('chmod 0700'));
    assert.ok(script.includes('allow search,readattr,readsecurity'));
    assert.ok(!script.includes('/etc/sudoers'));
    assert.throws(() => bridgeInstallScript('en0', 501, 'moro;id', 'staff', '/app', 'a'.repeat(64)));
    assert.throws(() => bridgeInstallScript('en0', 501, 'moro', 'staff', '/app', 'not-a-hash'));
});
