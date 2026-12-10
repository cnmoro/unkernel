// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Real TAP driver test on a dedicated, isolated Windows adapter. The CI helper
// assigns its host side 192.0.2.1; no physical NIC or default route is changed.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {QemuMachine} from '../desktop/qemu/machine.ts';
import {NativeMachine} from '../machine.ts';
import {tapAdapters} from '../desktop/network.ts';
import {tapDhcp} from './tap-dhcp.ts';
if (process.platform !== 'win32' || !process.env.NATIVE_TAP) throw new Error('Use the isolated Windows TAP CI helper');
const adapter = (await tapAdapters()).find(a => a.guid.toLowerCase() === process.env.NATIVE_TAP!.toLowerCase());
assert.ok(adapter);
const qemu = !!process.env.KW_QEMU_RESOURCES;
const payload = Buffer.alloc(1024 * 1024);
for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
const expected = createHash('sha256').update(payload).digest('hex');
let uploaded = '';
const server = createServer(async (req, res) => {
    if (req.method === 'POST') {
        const hash = createHash('sha256'); let size = 0;
        for await (const chunk of req) {hash.update(chunk); size += chunk.length;}
        uploaded = hash.digest('hex'); assert.equal(size, payload.length);
        res.end(uploaded);
    } else {res.setHeader('Content-Length', payload.length); res.end(payload);}
});
server.listen(0, '192.0.2.1'); await once(server, 'listening');
const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test server');
const dhcp = process.env.NATIVE_TAP_DHCP === '1' ? await tapDhcp() : undefined;
let bootLog = '';
const onLog = (s: string) => {
    process.stderr.write(s); bootLog = (bootLog + s).slice(-4096);
    const mac = bootLog.match(/guest MAC ([0-9a-f:]{17});/);
    if (mac && dhcp) dhcp.state.mac = mac[1]!.replaceAll(':', '');
};
const vm = qemu ? await QemuMachine.start({resources: process.env.KW_QEMU_RESOURCES!, memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 0, tap: adapter.name, testTcg: process.env.KW_QEMU_TEST_TCG === '1', onLog}) : await NativeMachine.start({executable: process.env.NATIVE_EXE!, initrd: process.env.NATIVE_INITRD!, distro: process.env.NATIVE_DISTRO!, tap: process.env.NATIVE_TAP, memoryMiB: 2048, timeout: 180, onLog});
try {
    await vm.ready(300000); await vm.lanDhcp();
    let r = await vm.exec('/bin/systemctl', ['is-active', qemu ? 'systemd-networkd' : 'unkernel-lan-dhcp'], {user: 'root'});
    assert.equal(r.stdout.trim(), 'active');
    if (!dhcp) {
    await vm.exec('/bin/systemctl', ['stop', 'unkernel-lan-dhcp'], {user: 'root'});
    r = await vm.exec('/bin/sh', ['-ec', 'ip addr flush dev eth0; ip addr add 192.0.2.2/24 dev eth0; ip link set eth0 up; ip -4 addr show eth0'], {user: 'root'});
    assert.equal(r.exitCode, 0, r.stderr); assert.match(r.stdout, /192\.0\.2\.2\/24/);
    } else {
        const end = Date.now() + 30000;
        do {r = await vm.exec('/bin/sh', ['-c', 'ip -4 addr; ip route']); if (r.stdout.includes('192.0.2.2/24') && r.stdout.includes('default via 192.0.2.1')) break; await new Promise(r => setTimeout(r, 250));} while (Date.now() < end);
        assert.match(r.stdout, /192\.0\.2\.2\/24/); assert.match(r.stdout, /default via 192\.0\.2\.1/);
        console.log('TAP_DHCP_ROUTER_LEASE_PASS');
    }
    r = await vm.exec('/usr/bin/curl', ['-fsS', '--max-time', '45', `http://192.0.2.1:${address.port}/`, '-o', '/tmp/tap-transfer']);
    assert.equal(r.exitCode, 0, r.stderr);
    r = await vm.exec('/usr/bin/sha256sum', ['/tmp/tap-transfer']);
    assert.equal(r.stdout.split(' ')[0], expected);
    r = await vm.exec('/usr/bin/curl', ['-fsS', '--max-time', '45', '--data-binary', '@/tmp/tap-transfer', `http://192.0.2.1:${address.port}/`]);
    assert.equal(r.exitCode, 0, r.stderr); assert.equal(r.stdout, expected); assert.equal(uploaded, expected);
    console.log('TAP_REAL_DRIVER_ARP_TCP_UPLOAD_DOWNLOAD_PASS');
    if (dhcp) {
        const end = Date.now() + 20000;
        while (!dhcp.state.renewals && Date.now() < end) await new Promise(r => setTimeout(r, 250));
        assert.ok(dhcp.state.renewals > 0, 'The long-running DHCP client must renew the router lease');
        console.log('TAP_DHCP_RENEWAL_PASS', JSON.stringify(dhcp.state));
    }
    assert.equal(await vm.shutdown(), 0);
} finally {if (vm.child.exitCode === null) vm.child.kill(); server.closeAllConnections(); server.close(); dhcp?.close();}
