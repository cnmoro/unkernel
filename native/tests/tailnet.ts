// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Isolated authenticated peer traffic; never touches the host's Tailscale daemon.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createServer, createConnection} from 'node:net';
import {Readable, Writable} from 'node:stream';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {NativeMachine} from '../machine.ts';
const run = promisify(execFile);
if (process.env.NATIVE_NETWORK_INSTALL !== '1' || !process.env.NATIVE_HEADSCALE)
    throw new Error('Set NATIVE_NETWORK_INSTALL=1 and NATIVE_HEADSCALE to a verified Headscale binary');
const root = resolve(import.meta.dirname, '../..');
const dir = await fs.mkdtemp(join(tmpdir(), 'unkernel-tailnet-'));
const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
const port = (socket.address() as {port: number}).port;
await new Promise<void>(resolve => socket.close(() => resolve()));
const config = join(dir, 'config.yaml');
await fs.writeFile(config, JSON.stringify({
    server_url: `http://127.0.0.1:${port}`, listen_addr: `127.0.0.1:${port}`,
    metrics_listen_addr: '127.0.0.1:0', grpc_listen_addr: '127.0.0.1:0',
    noise: {private_key_path: join(dir, 'noise.key')},
    prefixes: {v4: '100.64.0.0/10', v6: 'fd7a:115c:a1e0::/48', allocation: 'sequential'},
    database: {type: 'sqlite', sqlite: {path: join(dir, 'db.sqlite')}},
    derp: {urls: ['https://controlplane.tailscale.com/derpmap/default'], auto_update_enabled: false, server: {enabled: false}},
    dns: {magic_dns: false, override_local_dns: false, base_domain: 'native.test', nameservers: {global: []}},
    unix_socket: join(dir, 'control.sock'), unix_socket_permission: '0600',
    log: {level: 'warn'}, disable_check_updates: true,
}), {mode: 0o600});
const server = spawn(process.env.NATIVE_HEADSCALE, ['--config', config, 'serve'], {stdio: ['ignore', 'pipe', 'pipe']});
let serverLog = ''; server.stdout.on('data', d => {serverLog += d;}); server.stderr.on('data', d => {serverLog += d;});
const stopped = once(server, 'exit');
const machines: NativeMachine[] = [];
async function hs(args: string[]) {return (await run(process.env.NATIVE_HEADSCALE!, ['--config', config, ...args, '--output', 'json'], {timeout: 15000})).stdout;}
async function guest(vm: NativeMachine, file: string, args: string[], timeout = 120000) {
    const result = await vm.exec(file, args, {user: 'root', timeout});
    assert.equal(result.exitCode, 0, result.stderr); return result.stdout.trim();
}
try {
    for (let n = 0; ; n++) {
        if (server.exitCode !== null || server.signalCode !== null) throw new Error(`Headscale exited: ${serverLog}`);
        try {await fs.access(join(dir, 'control.sock')); break;} catch {if (n > 100) throw new Error(`Headscale not ready: ${serverLog}`);}
        await new Promise(r => setTimeout(r, 100));
    }
    const user = JSON.parse(await hs(['users', 'create', 'native-test']));
    const auth = JSON.parse(await hs(['preauthkeys', 'create', '--user', String(user.id), '--reusable', '--expiration', '10m']));
    assert.equal(typeof auth.key, 'string');
    for (const name of ['native-a', 'native-b']) {
        const vm = await NativeMachine.start({
            executable: process.env.NATIVE_EXE ?? join(root, 'vendor/build/native/host-smp/unkernel-native'),
            initrd: process.env.NATIVE_INITRD ?? join(root, 'vendor/build/initramfs/base.cpio'),
            distro: process.env.NATIVE_DISTRO ?? join(root, 'vendor/build/distro/debian.erofs'),
            cpus: Number(process.env.NATIVE_CPUS ?? 2), memoryMiB: 4096, timeout: 1200,
            onLog: text => process.stderr.write(text),
        });
        machines.push(vm); await vm.ready();
        // Preserve the runtime's default host-loopback isolation. Only this
        // fixture exposes its control server, through an authenticated vsock
        // bridge; peer traffic must still use the guest TUN and native NAT.
        vm.vsock.listen(44044, conn => {
            const tcp = createConnection({host: '127.0.0.1', port});
            tcp.on('error', () => conn.close());
            void conn.readable.pipeTo(Writable.toWeb(tcp)).catch(() => tcp.destroy());
            void Readable.toWeb(tcp).pipeTo(conn.writable).catch(() => conn.close());
        });
        const proxy = `import socket, threading
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(('127.0.0.1',${port})); s.listen()
def pump(a,b):
 try:
  while True:
   data=a.recv(65536)
   if not data: break
   b.sendall(data)
 except OSError: pass
 finally:
  try: b.shutdown(socket.SHUT_WR)
  except OSError: pass
def relay(a):
 b=socket.socket(socket.AF_VSOCK,socket.SOCK_STREAM); b.connect((2,44044))
 t=threading.Thread(target=pump,args=(a,b)); t.start(); pump(b,a); t.join(); a.close(); b.close()
while True:
 a,_=s.accept(); threading.Thread(target=relay,args=(a,),daemon=True).start()
`;
        await guest(vm, '/usr/bin/systemd-run', ['--unit=native-headscale-proxy', '/usr/bin/python3', '-c', proxy]);
        console.log('TAILNET_INSTALLING', name);
        await guest(vm, '/bin/sh', ['-ec', 'curl -fsSL https://tailscale.com/install.sh -o /tmp/install-tailscale.sh; sh /tmp/install-tailscale.sh'], 300000);
        console.log('TAILNET_AUTHENTICATING', name);
        await guest(vm, '/usr/bin/tailscale', ['up', '--login-server', `http://127.0.0.1:${port}`, '--auth-key', auth.key, '--hostname', name, '--accept-dns=false', '--timeout=60s']);
        const address = await guest(vm, '/usr/bin/tailscale', ['ip', '-4']);
        assert.match(address, /^100\./);
        await guest(vm, '/bin/sh', ['-ec', 'ip link show tailscale0; test -c /dev/net/tun']);
        console.log('TAILNET_NODE_REGISTERED', name, address);
    }
    const [a, b] = machines;
    const address = await guest(b!, '/usr/bin/tailscale', ['ip', '-4']);
    await guest(b!, '/bin/sh', ['-ec', 'mkdir /tmp/tailnet-http; echo encrypted-peer-ok > /tmp/tailnet-http/index.html']);
    await guest(b!, '/usr/bin/systemd-run', ['--unit=native-tailnet-http', '/usr/bin/python3', '-m', 'http.server', '8765', '--bind', address, '--directory', '/tmp/tailnet-http']);
    const ping = await guest(a!, '/usr/bin/tailscale', ['ping', '--until-direct=false', '--c=5', '--timeout=10s', address]);
    console.log('TAILNET_PING', ping);
    const response = await guest(a!, '/usr/bin/curl', ['-fsS', '--retry', '5', '--retry-connrefused', '--max-time', '60', `http://${address}:8765/`]);
    assert.equal(response, 'encrypted-peer-ok');
    const rx = Number(await guest(b!, '/bin/cat', ['/sys/class/net/tailscale0/statistics/rx_bytes']));
    assert.ok(rx > 0, 'Peer HTTP must traverse the guest TUN interface');
    for (const vm of machines) assert.equal(await vm.shutdown(), 0);
    console.log('NATIVE_AUTHENTICATED_TAILNET_HTTP_PASS');
} finally {
    for (const vm of machines) if (vm.child.exitCode === null && vm.child.signalCode === null) {vm.child.kill('SIGKILL'); await vm.exited;}
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
    await stopped;
    await fs.rm(dir, {recursive: true, force: true});
}
