// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {QemuMachine} from '../../desktop/qemu/machine.ts';
import {macBridgePaths} from '../../desktop/qemu/macos-network.ts';
import {lanMac} from '../../desktop/qemu/config.ts';
assert.equal(process.platform, 'darwin');
const iface = process.env.KW_MAC_BRIDGE_INTERFACE ?? 'en0';
const socket = macBridgePaths(iface, os.userInfo().uid).socket;
assert.ok((await fs.lstat(socket)).isSocket(), 'Enable the Mac bridge service before running this integration test');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-mac-bridge-test-'));
const shared = path.join(root, 'shared'); await fs.mkdir(shared); await fs.writeFile(path.join(shared, 'host.txt'), 'bridge folder test');
let vm: QemuMachine | undefined;
try {
    for (const bridged of [true, false]) {
        vm = await QemuMachine.start({resources: process.env.KW_QEMU_RESOURCES!, storage: path.join(root, 'disk'), memoryMiB: 4096, cpus: 2, diskGiB: 12, zramMiB: 512, ...(bridged ? {macBridgeSocket: socket} : {}), onLog: text => process.stderr.write(text)});
        await vm.ready(180000);
        assert.equal(Number(execFileSync('/bin/ps', ['-o', 'uid=', '-p', String(vm.child.pid)], {encoding: 'utf8'}).trim()), os.userInfo().uid, 'QEMU must not run as root');
        const check = async (command: string, args: string[] = []) => {const result = await vm!.exec(command, args, {user: 'root'}); assert.equal(result.exitCode, 0, result.stderr); return result.stdout;};
        if (bridged) {
            await vm.lanDhcp();
            const identity = JSON.parse(await fs.readFile(path.join(root, 'disk/unkernel-qemu-arm64.json'), 'utf8'));
            const mac = lanMac(identity.mac);
            const address = async () => {
                const devices = JSON.parse(await check('ip', ['-j', 'address']));
                const device = devices.find((item: {address: string}) => item.address === mac);
                return {name: device?.ifname, ip: device?.addr_info.find((item: {scope: string; family: string}) => item.family === 'inet' && item.scope === 'global')?.local};
            };
            let lease = await address();
            for (let attempt = 0; !lease.ip && attempt < 90; attempt++) {await new Promise(resolve => setTimeout(resolve, 500)); lease = await address();}
            if (!lease.ip) {
                console.error('LAN_ADDRESS_DIAGNOSTICS', await check('ip', ['-j', 'address']));
                console.error('LAN_NETWORKD_DIAGNOSTICS', await check('journalctl', ['-u', 'systemd-networkd', '-n', '60', '--no-pager']));
            }
            assert.ok(lease.ip, 'The physical LAN must supply DHCP to Debian');
            assert.notEqual(lease.ip, '10.0.2.15');
            console.log('MAC_LAN_DHCP_PASS', JSON.stringify({interface: iface, guestInterface: lease.name, address: lease.ip, mac}));
            await check('networkctl', ['renew', lease.name]);
            // The management NIC also has IPv6 internet access. An unbound
            // curl can succeed through NAT while the LAN IPv4 path is broken.
            assert.match(await check('curl', ['-4', '--interface', lease.name, '-fsS', '--connect-timeout', '10', '--max-time', '30', 'https://example.com']), /Example Domain/);
            console.log('MAC_LAN_BOUND_IPV4_INTERNET_PASS');
            const payload = Buffer.alloc(1024 * 1024, 0x5a), digest = createHash('sha256').update(payload).digest('hex');
            const script = `from http.server import BaseHTTPRequestHandler, HTTPServer\nimport hashlib,sys\nclass Probe(BaseHTTPRequestHandler):\n def do_GET(self):\n  self.send_response(200);self.end_headers();self.wfile.write(b'Z'*(1024*1024))\n def do_PUT(self):\n  data=self.rfile.read(int(self.headers['Content-Length']));self.send_response(200);self.end_headers();self.wfile.write(hashlib.sha256(data).hexdigest().encode())\nHTTPServer((sys.argv[1],18765),Probe).serve_forever()\n`;
            const write = await vm.exec('/bin/sh', ['-c', 'cat > /tmp/unkernel-lan-test.py'], {user: 'root', input: script}); assert.equal(write.exitCode, 0);
            await check('/bin/sh', ['-c', `python3 /tmp/unkernel-lan-test.py ${lease.ip} </dev/null >/tmp/unkernel-lan-test.log 2>&1 &`]);
            const url = `http://${lease.ip}:18765/`;
            let response: Response | undefined;
            for (let attempt = 0; attempt < 20; attempt++) {try {response = await fetch(url, {signal: AbortSignal.timeout(2000)}); break;} catch {await new Promise(resolve => setTimeout(resolve, 250));}}
            assert.ok(response?.ok, 'The Mac must reach the guest through its LAN address');
            assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), digest);
            const uploaded = await fetch(url, {method: 'PUT', body: payload, signal: AbortSignal.timeout(10000)});
            assert.equal(await uploaded.text(), digest);
            console.log('MAC_LAN_UPLOAD_DOWNLOAD_SHA256_PASS');
        }
        assert.match(await check('curl', ['-fsS', '--max-time', '30', 'https://example.com']), /Example Domain/);
        const mount = await vm.mount(shared, false); assert.equal((await check('cat', [mount + '/host.txt'])).trim(), 'bridge folder test');
        const desktop = await vm.desktop(), reader = desktop.readable.getReader();
        assert.match(new TextDecoder().decode((await reader.read()).value), /^RFB /); reader.releaseLock(); await desktop.close();
        assert.equal(await vm.shutdown(), 0); vm = undefined;
        console.log(bridged ? 'MAC_BRIDGE_CONTROL_SHARING_DESKTOP_PASS' : 'MAC_SWITCH_BACK_TO_NAT_PASS');
    }
} finally {
    if (vm && vm.child.exitCode === null) {await vm.shutdown().catch(() => {vm?.child.kill();}); await vm.exited;}
    await fs.rm(root, {recursive: true, force: true});
}
