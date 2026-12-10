// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// A single-client DHCP fixture on the CI-only 192.0.2.0/24 TAP link. Replies
// are bound to that link, and only the native guest's exact MAC is accepted.
import {createSocket} from 'node:dgram';
import {once} from 'node:events';
export async function tapDhcp() {
    const incoming = createSocket({type: 'udp4', reuseAddr: true});
    const outgoing = createSocket({type: 'udp4', reuseAddr: true});
    const server = Buffer.from([192, 0, 2, 1]), client = Buffer.from([192, 0, 2, 2]);
    const state = {mac: '', offers: 0, acknowledgments: 0, renewals: 0};
    function receive(data: Buffer) {
        if (!state.mac || data.length < 240 || data[0] !== 1 || data[1] !== 1 || data[2] !== 6
            || data.readUInt32BE(236) !== 0x63825363 || data.subarray(28, 34).toString('hex') !== state.mac) return;
        const options = new Map<number, Buffer>();
        for (let i = 240; i < data.length;) {
            const code = data[i++]!; if (code === 255) break; if (!code) continue;
            const size = data[i++]; if (size === undefined || i + size > data.length) return;
            options.set(code, data.subarray(i, i + size)); i += size;
        }
        const kind = options.get(53)?.[0];
        if (kind !== 1 && kind !== 3) return;
        if (options.has(54) && !options.get(54)!.equals(server)) return;
        if (options.has(50) && !options.get(50)!.equals(client)) return;
        if (data.readUInt32BE(12) && !data.subarray(12, 16).equals(client)) return;
        const reply = Buffer.alloc(240);
        reply[0] = 2; reply[1] = 1; reply[2] = 6; reply.writeUInt16BE(0x8000, 10);
        data.copy(reply, 4, 4, 8); data.copy(reply, 28, 28, 44);
        client.copy(reply, 16); server.copy(reply, 20); reply.writeUInt32BE(0x63825363, 236);
        const option = (code: number, value: Buffer) => Buffer.concat([Buffer.from([code, value.length]), value]);
        const seconds = (n: number) => {const b = Buffer.alloc(4); b.writeUInt32BE(n); return b;};
        const packet = Buffer.concat([reply, option(53, Buffer.from([kind === 1 ? 2 : 5])), option(54, server),
            option(1, Buffer.from([255, 255, 255, 0])), option(3, server), option(6, server),
            option(51, seconds(30)), option(58, seconds(5)), option(59, seconds(20)), Buffer.from([255])]);
        outgoing.send(packet, 68, '192.0.2.255');
        if (kind === 1) state.offers++;
        else {state.acknowledgments++; if (data.readUInt32BE(12)) state.renewals++;}
    }
    incoming.on('message', receive); outgoing.on('message', receive);
    const close = () => {for (const socket of [incoming, outgoing]) {try {socket.close();} catch {}}};
    try {
        incoming.bind(67, '0.0.0.0'); await once(incoming, 'listening');
        outgoing.bind(67, '192.0.2.1'); await once(outgoing, 'listening'); outgoing.setBroadcast(true);
        return {state, close};
    } catch (error) {close(); throw error;}
}
