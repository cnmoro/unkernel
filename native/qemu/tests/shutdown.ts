// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {QemuMachine} from '../../desktop/qemu/machine.ts';

test('concurrent QEMU shutdown requests share one poweroff and fall back to ACPI if SSH rejects it', async () => {
    const guestExit = Promise.withResolvers<number>();
    const poweroff = Promise.withResolvers<{exitCode: number; stderr: string}>();
    const monitorRequest = Promise.withResolvers<void>();
    const commands: string[] = [];
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        ssh: {},
        exited: guestExit.promise,
        options: {},
        exec(file: string, args: string[]) {
            commands.push([file, ...args].join(' '));
            return poweroff.promise;
        },
        monitor: {async command(name: string) {
            commands.push(name);
            monitorRequest.resolve();
        }},
    });

    const first = machine.shutdown();
    assert.equal(machine.shutdown(), first);
    assert.deepEqual(commands, ['/bin/systemctl poweroff']);
    poweroff.resolve({exitCode: 1, stderr: 'poweroff failed'});
    await monitorRequest.promise;
    assert.deepEqual(commands, ['/bin/systemctl poweroff', 'system_powerdown']);
    guestExit.resolve(0);
    assert.equal(await first, 0);
});

test('a failed QEMU monitor poweroff can be retried', async () => {
    let requests = 0;
    const guestExit = Promise.withResolvers<number>();
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        exited: guestExit.promise,
        monitor: {async command() {
            if (++requests === 1) throw new Error('monitor timeout');
            guestExit.resolve(0);
        }},
    });
    await assert.rejects(machine.shutdown(), /monitor timeout/);
    assert.equal(await machine.shutdown(), 0);
    assert.equal(requests, 2);
});

test('QMP disconnect on process exit waits for disk cleanup and preserves the exit code', async () => {
    const guestExit = Promise.withResolvers<number>();
    const powerdown = Promise.withResolvers<void>();
    const state = {
        ended: false,
        exited: guestExit.promise,
        monitor: {command: () => powerdown.promise},
    };
    const machine = Object.setPrototypeOf(state, QemuMachine.prototype) as unknown as QemuMachine;
    const shutdown = machine.shutdown();
    state.ended = true;
    powerdown.reject(new Error('QEMU monitor disconnected'));
    const pending = Symbol();
    const status = await Promise.race([
        shutdown,
        new Promise<symbol>(resolve => setImmediate(() => resolve(pending))),
    ]);
    assert.equal(status, pending);
    guestExit.resolve(255);
    assert.equal(await shutdown, 255);
});

test('a guest command channel closing without an exit status falls back to ACPI', async () => {
    const guestExit = Promise.withResolvers<number>();
    const channel = Object.assign(new EventEmitter(), {stderr: new EventEmitter(), end() {}});
    const monitorRequests: string[] = [];
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        ssh: Object.assign(new EventEmitter(), {exec(_command: string, callback: (error: undefined, stream: typeof channel) => void) {callback(undefined, channel);}}),
        exited: guestExit.promise,
        log() {},
        monitor: {async command(name: string) {
            monitorRequests.push(name);
            guestExit.resolve(0);
        }},
    });
    const shutdown = machine.shutdown();
    channel.emit('close');
    assert.equal(await shutdown, 0);
    assert.deepEqual(monitorRequests, ['system_powerdown']);
});

test('QEMU exit settles shutdown while SSH poweroff is still pending', async () => {
    const guestExit = Promise.withResolvers<number>();
    let reply!: (error: undefined, stream: {close(): void}) => void;
    const ssh = Object.assign(new EventEmitter(), {
        exec(_command: string, callback: typeof reply) {reply = callback;},
    });
    const state = {
        ssh,
        ended: false,
        exited: guestExit.promise,
        log(message: string) {assert.fail(message);},
        monitor: {command() {assert.fail('Unexpected ACPI fallback');}},
    };
    const machine = Object.setPrototypeOf(state, QemuMachine.prototype) as unknown as QemuMachine;
    const shutdown = machine.shutdown();
    assert.equal(ssh.listenerCount('close'), 1);
    state.ended = true;
    guestExit.resolve(0);
    assert.equal(await shutdown, 0);
    assert.equal(ssh.listenerCount('close'), 0);
    let closes = 0;
    reply(undefined, {close() {closes++;}});
    assert.equal(closes, 1);
});

test('QEMU shutdown deadline covers the SSH request and suppresses a late fallback', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const guestExit = Promise.withResolvers<number>();
    const poweroff = Promise.withResolvers<never>();
    let monitorRequests = 0;
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        ssh: {},
        exited: guestExit.promise,
        exec: () => poweroff.promise,
        log() {},
        monitor: {async command() {monitorRequests++;}},
    });
    const timedOut = assert.rejects(machine.shutdown(), /Linux has not shut down/);
    t.mock.timers.tick(120000);
    await timedOut;
    poweroff.reject(new Error('SSH channel closed'));
    await Promise.resolve();
    assert.equal(monitorRequests, 0);
});

for (const failure of ['timeout', 'disconnect', 'EOF']) test(`QEMU sends ACPI powerdown on SSH command channel ${failure}`, async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const guestExit = Promise.withResolvers<number>();
    const channel = Promise.withResolvers<(error: null, stream: {close(): void}) => void>();
    const ssh = Object.assign(new EventEmitter(), {
        exec(_command: string, callback: (error: null, stream: {close(): void}) => void) {channel.resolve(callback);},
    });
    let monitorRequests = 0;
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        ssh,
        exited: guestExit.promise,
        log() {},
        monitor: {async command(name: string) {
            assert.equal(name, 'system_powerdown');
            monitorRequests++;
            guestExit.resolve(0);
        }},
    });
    const shutdown = machine.shutdown();
    const openChannel = await channel.promise;
    if (failure === 'timeout') t.mock.timers.tick(60000);
    else ssh.emit(failure === 'EOF' ? 'end' : 'close');
    const pending = Symbol();
    assert.equal(await Promise.race([shutdown, new Promise(resolve => setImmediate(() => resolve(pending)))]), 0);
    assert.equal(ssh.listenerCount('close'), 0);
    assert.equal(monitorRequests, 1);
    let closed = false;
    openChannel(null, {close() {closed = true;}});
    assert.equal(closed, true);
});
