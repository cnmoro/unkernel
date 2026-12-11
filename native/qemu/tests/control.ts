// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {mkdir, mkdtemp, rm, symlink} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {QemuMachine} from '../../desktop/qemu/machine.ts';

const requireFromDesktop = createRequire(new URL('../../desktop/package.json', import.meta.url));
const ssh2: typeof import('ssh2') = requireFromDesktop('ssh2');

for (const failure of ['end before ready', 'end after ready', 'close before ready', 'close after ready', 'error after ready', 'throw before ready', 'throw after ready']) {
    test(`boot retries on SSH ${failure}`, async t => {
        t.mock.timers.enable({apis: ['setTimeout']});
        t.mock.method(ssh2.utils, 'parseKey', () => ({getPublicSSH: () => Buffer.alloc(0)}));
        const attempts: InstanceType<typeof ssh2.Client>[] = [];
        t.mock.method(ssh2.Client.prototype, 'connect', function (this: InstanceType<typeof ssh2.Client>) {
            attempts.push(this);
            if (attempts.length > 1 || !failure.endsWith('before ready')) this.emit('ready');
            if (attempts.length === 1) {
                if (failure.startsWith('throw')) throw new Error('SSH connect threw');
                if (failure === 'error after ready') this.emit('error', new Error('SSH transport failed'));
                else this.emit(failure.startsWith('end') ? 'end' : 'close');
            }
            return this;
        });
        t.mock.method(ssh2.Client.prototype, 'destroy', function (this: InstanceType<typeof ssh2.Client>) {
            return this;
        });
        const logs: string[] = [];
        const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
            child: new EventEmitter(),
            identity: {hostPublic: 'fixture'},
            options: {memoryMiB: 512, zramMiB: 0},
            exec: async () => ({exitCode: 0}),
            log: (message: string) => logs.push(message),
        });

        const ready = machine.ready();
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(1000);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(attempts.length, 2);
        await ready;
        const [closed, connected] = attempts;
        assert.ok(closed && connected);
        assert.equal(closed.listenerCount('end'), 0);
        assert.equal(closed.listenerCount('close'), 0);
        assert.equal(closed.listenerCount('ready'), 0);
        assert.equal(connected.listenerCount('error'), 1);
        closed.emit('error', new Error('stale client error'));
        await new Promise(resolve => setImmediate(resolve));
        connected.emit('error', new Error('active client error'));
        assert.deepEqual(logs.filter(message => message.startsWith('Guest connection:')), ['Guest connection: active client error\n']);
        connected.emit('end');
        await assert.rejects(machine.terminal(), /Guest control is not connected/);
        assert.equal(connected.listenerCount('end'), 0);
        assert.equal(connected.listenerCount('close'), 0);
    });
}

test('boot caps SSH negotiation at the remaining readiness budget', async t => {
    t.mock.method(Date, 'now', () => 1000);
    t.mock.method(ssh2.utils, 'parseKey', () => ({getPublicSSH: () => Buffer.alloc(0)}));
    let readyTimeout: number | undefined;
    t.mock.method(ssh2.Client.prototype, 'connect', function (
        this: InstanceType<typeof ssh2.Client>, options: import('ssh2').ConnectConfig,
    ) {
        readyTimeout = options.readyTimeout;
        this.emit('error', new Error('Guest handshake timed out'));
        return this;
    });
    t.mock.method(ssh2.Client.prototype, 'destroy', function (this: InstanceType<typeof ssh2.Client>) {
        return this;
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        child: new EventEmitter(),
        identity: {hostPublic: 'fixture'},
    });

    await assert.rejects(machine.ready(250), /Guest handshake timed out/);
    assert.equal(readyTimeout, 250);
});

test('guest commands preserve UTF-8 characters split across output chunks', async () => {
    const stdout = Buffer.from('café');
    const stderr = Buffer.from('警告');
    const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        end() {
            this.emit('data', stdout.subarray(0, 4));
            this.stderr.emit('data', stderr.subarray(0, 1));
            this.emit('data', stdout.subarray(4));
            this.stderr.emit('data', stderr.subarray(1));
            this.emit('close', 0);
        },
    });
    const ssh = Object.assign(new EventEmitter(), {
        exec(_command: string, reply: (error: undefined, stream: typeof channel) => void) {
            reply(undefined, channel);
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    const output = await machine.exec('fixture', [], {maxBuffer: stderr.length});
    assert.equal(output.stdout, 'café');
    assert.equal(output.stderr, '警告');
    assert.equal(output.exitCode, 0);
});

test('guest command closes the channel when sending stdin fails', async () => {
    const failure = new Error('Guest stdin write failed');
    let closes = 0;
    const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        end(input: Uint8Array, callback?: (error: Error) => void) {
            assert.deepEqual(input, new Uint8Array([0, 255]));
            callback?.(failure);
            this.emit('close', 0);
        },
        close() {closes++;},
    });
    const ssh = Object.assign(new EventEmitter(), {
        exec(_command: string, reply: (error: undefined, stream: typeof channel) => void) {
            setImmediate(() => reply(undefined, channel));
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    await assert.rejects(machine.exec('cat', [], {input: new Uint8Array([0, 255])}), failure);
    assert.equal(closes, 1);
    assert.equal(ssh.listenerCount('close'), 0);
});

test('guest commands can return raw stdout and stderr bytes', async () => {
    const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        end() {
            this.emit('data', Buffer.from([0, 255]));
            this.stderr.emit('data', Buffer.from([128]));
            this.emit('data', Buffer.from([254]));
            this.emit('close', 0);
        },
    });
    const ssh = Object.assign(new EventEmitter(), {
        exec(_command: string, reply: (error: undefined, stream: typeof channel) => void) {
            reply(undefined, channel);
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    assert.deepEqual(await machine.exec('fixture', [], {encoding: 'buffer', maxBuffer: 3}), {
        stdout: new Uint8Array([0, 255, 254]),
        stderr: new Uint8Array([128]),
        exitCode: 0,
        signal: null,
    });
});

test('guest commands close the channel when either output stream exceeds its limit', async () => {
    for (const name of ['stdout', 'stderr'] as const) {
        let closes = 0;
        const channel = Object.assign(new PassThrough(), {
            stderr: new PassThrough(),
            end() {
                const output = name === 'stdout' ? this : this.stderr;
                output.push(Buffer.from('é'));
                output.push(Buffer.from('!'));
            },
            close() {closes++;},
        });
        const ssh = Object.assign(new EventEmitter(), {
            exec(_command: string, reply: (error: undefined, stream: typeof channel) => void) {
                reply(undefined, channel);
            },
        });
        const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

        await assert.rejects(machine.exec('fixture', [], {maxBuffer: 2}), {
            code: 'ENOBUFS', message: new RegExp(name),
        });
        assert.equal(closes, 1);
        assert.equal(channel.listenerCount('data'), 0);
        assert.equal(channel.stderr.listenerCount('data'), 0);
        assert.equal(channel.listenerCount('close'), 0);
        channel.push(Buffer.alloc(16384));
        channel.stderr.push(Buffer.alloc(16384));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(channel.readableLength, 0);
        assert.equal(channel.stderr.readableLength, 0);
        channel.emit('error', new Error('Late channel error'));
        channel.emit('close', 0);
        assert.equal(ssh.listenerCount('close'), 0);
    }
});

test('guest commands distinguish numeric UIDs from user names', async () => {
    const commands: string[] = [];
    const ssh = Object.assign(new EventEmitter(), {
        exec(command: string, reply: (error: undefined, stream: EventEmitter) => void) {
            commands.push(command);
            reply(undefined, Object.assign(new EventEmitter(), {
                stderr: new EventEmitter(),
                end() {this.emit('close', 0);},
            }));
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    for (const user of [0, 1000, '0', '001000', '1234567890', 'root', 'user']) {
        await machine.exec('/usr/bin/id', ['-u'], {user});
    }
    for (const user of [-1, 1.5, NaN, 0x100000000]) {
        await assert.rejects(machine.exec('/usr/bin/id', ['-u'], {user}), RangeError);
    }
    assert.deepEqual(commands, [
        "exec 'sudo' '-n' '-u' '#0' '--' '/usr/bin/id' '-u'",
        "exec 'sudo' '-n' '-u' '#1000' '--' '/usr/bin/id' '-u'",
        "exec 'sudo' '-n' '-u' '#0' '--' '/usr/bin/id' '-u'",
        "exec 'sudo' '-n' '-u' '#1000' '--' '/usr/bin/id' '-u'",
        "exec 'sudo' '-n' '-u' '1234567890' '--' '/usr/bin/id' '-u'",
        "exec 'sudo' '-n' '-u' 'root' '--' '/usr/bin/id' '-u'",
        "exec '/usr/bin/id' '-u'",
    ]);
});

test('guest command rejects invalid environment entries before opening SSH', async () => {
    const ssh = Object.assign(new EventEmitter(), {
        exec() {assert.fail('Invalid environment requested an SSH channel');},
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    for (const key of ['', 'HAS=EQUALS', 'HAS\0NUL']) {
        await assert.rejects(machine.exec('/bin/true', [], {env: {[key]: 'value'}}), TypeError);
    }
    await assert.rejects(machine.exec('/bin/true', [], {env: {VALID_NAME: 'before\0after'}}), TypeError);
});

test('guest command rejects NUL in process fields before opening SSH', async () => {
    const ssh = Object.assign(new EventEmitter(), {
        exec() {assert.fail('Invalid process field requested an SSH channel');},
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    await assert.rejects(machine.exec('/bin/true\0suffix'), TypeError);
    await assert.rejects(machine.exec('/bin/true', ['before\0after']), TypeError);
    await assert.rejects(machine.exec('/bin/true', [], {cwd: '/tmp\0suffix'}), RangeError);
    await assert.rejects(machine.exec('/bin/true', [], {user: 'user\0suffix'}), RangeError);
});

test('guest command rejects an empty cwd and invalid user names before opening SSH', async () => {
    const ssh = Object.assign(new EventEmitter(), {
        exec() {assert.fail('Invalid process field requested an SSH channel');},
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    await assert.rejects(machine.exec('/bin/true', [], {cwd: ''}), RangeError);
    for (const user of ['', 'user:root', 'user\nroot', 'u'.repeat(65)]) {
        await assert.rejects(machine.exec('/bin/true', [], {user}), RangeError);
    }
    assert.equal(ssh.listenerCount('close'), 0);
});

// This fixture executes guest commands on the host and requires Debian/GNU tools.
// The real-guest integration also exercises these values on macOS and Windows.
test('guest command preserves literal environment values and executable paths', {skip: process.platform !== 'linux'}, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'unkernel-exec-'));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const ssh = Object.assign(new EventEmitter(), {
        exec(command: string, reply: (error: undefined, stream: EventEmitter) => void) {
            reply(undefined, Object.assign(new EventEmitter(), {
                stderr: new EventEmitter(),
                end() {
                    const result = spawnSync('/bin/bash', ['-c', command], {cwd: directory});
                    assert.ifError(result.error);
                    this.emit('data', result.stdout);
                    this.stderr.emit('data', result.stderr);
                    this.emit('close', result.status, result.signal);
                },
            }));
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});
    const value = "guest's value = one\ntwo";
    const executable = join(directory, 'print=env');
    await symlink('/usr/bin/printenv', executable);

    for (const file of ['/usr/bin/printenv', executable]) {
        const result = await machine.exec(file, ['UNKERNEL_TEST_VALUE'], {
            env: {UNKERNEL_TEST_VALUE: value},
        });
        assert.deepEqual(result, {stdout: value + '\n', stderr: '', exitCode: 0, signal: null});
        const unusual = await machine.exec(file, ['--', 'with-dash', '--help'], {
            env: {'with-dash': value, '--help': ''},
        });
        assert.deepEqual(unusual, {stdout: value + '\n\n', stderr: '', exitCode: 0, signal: null});
    }

    await mkdir(join(directory, '-bin'));
    await symlink('/usr/bin/printf', join(directory, '-bin', 'print=value'));
    for (const env of [undefined, {UNKERNEL_TEST_VALUE: value}]) {
        const result = await machine.exec('-bin/print=value', ['%s', value], {env});
        assert.deepEqual(result, {stdout: value, stderr: '', exitCode: 0, signal: null});
    }
});

test('guest command resolves relative working directories literally', async () => {
    const commands: string[] = [];
    const ssh = Object.assign(new EventEmitter(), {
        exec(command: string, reply: (error: undefined, stream: EventEmitter) => void) {
            commands.push(command);
            const channel = Object.assign(new EventEmitter(), {
                stderr: new EventEmitter(),
                end() {this.emit('close', 0);},
            });
            reply(undefined, channel);
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    for (const cwd of ['-', 'relative dir', '/absolute dir', 'link/..'])
        await machine.exec('/bin/pwd', [], {cwd});
    assert.deepEqual(commands, [
        "cd -P './-' && exec '/bin/pwd'",
        "cd -P './relative dir' && exec '/bin/pwd'",
        "cd -P '/absolute dir' && exec '/bin/pwd'",
        "cd -P './link/..' && exec '/bin/pwd'",
    ]);
});

test('guest command preserves signal termination with and without a working directory', {skip: process.platform === 'win32'}, async () => {
    const ssh = Object.assign(new EventEmitter(), {
        exec(command: string, reply: (error: undefined, stream: EventEmitter) => void) {
            reply(undefined, Object.assign(new EventEmitter(), {
                stderr: new EventEmitter(),
                end() {
                    const result = spawnSync('/bin/sh', ['-c', command]);
                    this.emit('close', result.status, result.signal);
                },
            }));
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    for (const cwd of [undefined, '/']) {
        const result = await machine.exec('/bin/sh', ['-c', 'kill -USR1 "$$"'], {cwd});
        assert.equal(result.exitCode, null);
        assert.equal(result.signal, 10);
    }
});

test('guest commands reject immediately after QEMU exits while SSH is closing', async () => {
    let requests = 0;
    const ssh = Object.assign(new EventEmitter(), {
        exec() {
            requests++;
            throw new Error('SSH is closing');
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh, ended: true});

    await assert.rejects(machine.exec('true'), {name: 'PtyError', code: 'ECONNRESET'});
    assert.equal(requests, 0);
    assert.equal(ssh.listenerCount('close'), 0);
});

test('guest command completion distinguishes exit status, Linux signal, and missing status', async () => {
    const ssh = Object.assign(new EventEmitter(), {
        exec(command: string, reply: (error: undefined, stream: EventEmitter) => void) {
            const channel = Object.assign(new EventEmitter(), {
                stderr: new EventEmitter(),
                end() {
                    if (command === "exec 'signaled'") this.emit('close', null, 'SIGUSR1');
                    else if (command === "exec 'exited'") this.emit('close', 138);
                    else if (command === "exec 'unknown'") this.emit('close', null, 'SIGVENDOR');
                    else if (command === "exec 'disconnected'") ssh.emit('close');
                    else this.emit('close', null);
                },
            });
            reply(undefined, channel);
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    assert.deepEqual(await machine.exec('signaled'), {stdout: '', stderr: '', exitCode: null, signal: 10});
    assert.deepEqual(await machine.exec('exited'), {stdout: '', stderr: '', exitCode: 138, signal: null});
    assert.deepEqual(await machine.exec('unknown'), {stdout: '', stderr: '', exitCode: null, signal: null});
    await assert.rejects(machine.exec('missing'), {name: 'PtyError', code: 'ECONNRESET'});
    assert.equal(ssh.listenerCount('close'), 0);
    assert.equal((await machine.exec('exited')).exitCode, 138);
    await assert.rejects(machine.exec('disconnected'), {name: 'PtyError', code: 'ECONNRESET'});
    assert.equal(ssh.listenerCount('close'), 0);
});

test('guest command timeout covers SSH negotiation and closes a late channel', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let reply!: (error: undefined, stream: {close(): void}) => void;
    const ssh = Object.assign(new EventEmitter(), {
        exec(_command: string, callback: typeof reply) {reply = callback;},
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    const failed = assert.rejects(machine.exec('true', [], {timeout: 250}), {
        name: 'PtyError', code: 'ETIMEDOUT', message: 'Guest command timed out',
    });
    t.mock.timers.tick(250);
    await failed;
    assert.equal(ssh.listenerCount('close'), 0);
    let closed = 0;
    reply(undefined, {close() {closed++;}});
    assert.equal(closed, 1);
});

test('an empty guest executable is rejected before requesting an SSH channel', async () => {
    const ssh = Object.assign(new EventEmitter(), {
        exec() {assert.fail('An empty executable requested an SSH channel');},
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    await assert.rejects(machine.exec(''), /Guest command requires an executable/);
    assert.equal(ssh.listenerCount('close'), 0);
});

test('an already aborted guest command does not request an SSH channel', async () => {
    const ssh = Object.assign(new EventEmitter(), {
        exec() {assert.fail('Aborted command requested an SSH channel');},
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});
    const reason = new Error('Command cancelled before start');

    await assert.rejects(machine.exec('true', [], {signal: AbortSignal.abort(reason)}), {name: 'PtyError', code: 'ABORTED', cause: reason});
    assert.equal(ssh.listenerCount('close'), 0);
});

test('an aborted guest command closes a channel negotiated after cancellation', async () => {
    let reply!: (error: undefined, stream: {close(): void}) => void;
    const ssh = Object.assign(new EventEmitter(), {
        exec(_command: string, callback: typeof reply) {reply = callback;},
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});
    const controller = new AbortController();

    const reason = new Error('Display closed');
    const failed = assert.rejects(machine.exec('true', [], {signal: controller.signal}), {name: 'PtyError', code: 'ABORTED', cause: reason});
    controller.abort(reason);
    await failed;
    assert.equal(ssh.listenerCount('close'), 0);
    let closes = 0;
    reply(undefined, {close() {closes++;}});
    assert.equal(closes, 1);
});

test('XFCE startup rejects an already closed socket even when clipboard setup succeeds', async () => {
    let closes = 0;
    const socket = {
        closed: Promise.resolve('closed'),
        async close() {closes++;},
    };
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        options: {},
        async exec() {return {exitCode: 0};},
        async connect() {return socket;},
    });

    await assert.rejects(machine.desktop(), /Desktop socket closed during startup/);
    assert.equal(closes, 1);
});

test('boot cancels a pending SSH handshake when QEMU exits', async t => {
    t.mock.method(ssh2.utils, 'parseKey', () => ({getPublicSSH: () => Buffer.alloc(0)}));
    let client: InstanceType<typeof ssh2.Client> | undefined;
    let destroyed = 0;
    t.mock.method(ssh2.Client.prototype, 'connect', function (this: InstanceType<typeof ssh2.Client>) {
        client = this;
        return this;
    });
    t.mock.method(ssh2.Client.prototype, 'destroy', function (this: InstanceType<typeof ssh2.Client>) {
        destroyed++;
        return this;
    });
    const child = new EventEmitter();
    const state = {child, identity: {hostPublic: 'fixture'}, ended: false};
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, state);
    child.once('exit', () => Object.assign(machine, {ended: true}));

    child.on('error', () => {});
    const pending = Symbol('pending');
    const ready = machine.ready().catch(error => error);
    child.emit('error', new Error('Signal delivery failed'));
    const beforeExit = await Promise.race([ready, new Promise(resolve => setImmediate(() => resolve(pending)))]);
    const destroyedBeforeExit = destroyed;
    child.emit('exit', 1);
    const result = await Promise.race([ready, new Promise(resolve => setImmediate(() => resolve(pending)))]);
    assert.equal(beforeExit, pending);
    assert.equal(destroyedBeforeExit, 0);
    assert.ok(result instanceof Error);
    assert.match(result.message, /guest stopped during SSH startup/i);
    assert.equal(destroyed, 1);
    assert.equal(client?.listenerCount('ready'), 0);
    assert.ok(client);
    assert.doesNotThrow(() => client.emit('error', new Error('Socket closed during handshake teardown')));
    assert.equal(child.listenerCount('exit'), 0);
    assert.equal(child.listenerCount('error'), 1);
});

test('boot cancels its SSH retry delay when QEMU exits', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    t.mock.method(ssh2.utils, 'parseKey', () => ({getPublicSSH: () => Buffer.alloc(0)}));
    let attempts = 0;
    t.mock.method(ssh2.Client.prototype, 'connect', function (this: InstanceType<typeof ssh2.Client>) {
        attempts++;
        this.emit('error', new Error('Connection refused'));
        return this;
    });
    t.mock.method(ssh2.Client.prototype, 'destroy', function (this: InstanceType<typeof ssh2.Client>) {
        return this;
    });
    const child = new EventEmitter();
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        child, identity: {hostPublic: 'fixture'}, ended: false,
    });
    child.once('exit', () => Object.assign(machine, {ended: true}));

    child.on('error', () => {});
    const ready = machine.ready();
    const rejected = assert.rejects(ready, /guest stopped during SSH startup/i);
    let settled = false;
    void ready.catch(() => {settled = true;});
    await new Promise(resolve => setImmediate(resolve));
    child.emit('error', new Error('Signal delivery failed'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    child.emit('exit', 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, true);
    await rejected;
    t.mock.timers.tick(1000);
    assert.equal(attempts, 1);
    assert.equal(child.listenerCount('exit'), 0);
    assert.equal(child.listenerCount('error'), 1);
});

for (const event of ['end', 'close']) test(`a pending desktop socket fails on SSH ${event} and releases a late channel`, async () => {
    let reply!: (error: undefined, stream: {close(): void}) => void;
    const ssh = Object.assign(new EventEmitter(), {
        forwardOut(_host: string, _port: number, _dest: string, port: number, callback: typeof reply) {
            assert.equal(port, 5901);
            reply = callback;
        },
    });
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {ssh});

    const failed = assert.rejects(machine.connect(5901), /Guest SSH connection closed/);
    ssh.emit(event);
    let closed = 0;
    reply(undefined, {close() {closed++;}});
    await failed;
    assert.equal(closed, 1);
    assert.equal(ssh.listenerCount('end'), 0);
    assert.equal(ssh.listenerCount('close'), 0);
});
