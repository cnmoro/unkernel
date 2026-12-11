// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {Qmp} from '../../desktop/qemu/qmp.ts';

function monitor(pid?: number) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let kills = 0;
    const child = Object.assign(new EventEmitter(), {
        stdin, stdout, pid, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
        kill: () => {kills++; return false;},
    });
    const qmp = new Qmp(child as unknown as ChildProcessWithoutNullStreams);
    return {qmp, stdin, stdout, child, kills: () => kills};
}

test('QMP negotiates a split greeting and routes replies after a signal delivery error', {timeout: 1000}, async () => {
    const {qmp, stdin, stdout, child} = monitor(123);
    try {
        const request = once(stdin, 'data');
        stdout.write('{"Q');
        stdout.write('MP":{}}\r\n');
        const capabilities = JSON.parse((await request)[0].toString());
        assert.equal(capabilities.execute, 'qmp_capabilities');
        stdout.write(JSON.stringify({id: capabilities.id, error: {}}) + '\n');
        stdout.write(JSON.stringify({id: capabilities.id, return: {}}) + '\n');
        await qmp.ready;

        const first = qmp.command('first');
        const second = qmp.command('second');
        const replies = Promise.all([first, assert.rejects(second, /unavailable/)]);
        child.emit('error', new Error('Signal delivery failed'));
        stdout.write('null\n{"event":"RESET"}\n{"id":2}\n{"id":3,"error":null}\n');
        stdout.write('{"id":3,"error":{"desc":"unavailable"}}\n{"id":2,"return":"');
        const utf8 = Buffer.from('🌟');
        stdout.write(utf8.subarray(0, 2));
        stdout.write(Buffer.concat([utf8.subarray(2), Buffer.from('"}\n')]));
        assert.equal((await replies)[0], '🌟');

        const third = qmp.command('third');
        stdout.write('{"id":4,"return":null}\n');
        assert.equal(await third, null);
    } finally {
        child.emit('exit');
    }
});

test('QMP fails promptly when QEMU cannot spawn', {timeout: 1000}, async () => {
    const {qmp, child} = monitor();
    const rejected = assert.rejects(qmp.ready, /disconnected/);
    child.emit('error', new Error('Spawn failed'));
    await rejected;
    await assert.rejects(qmp.command('query-status'), /disconnected/);
});

test('QMP startup fails if the monitor disconnects after acknowledging capabilities', {timeout: 1000}, async () => {
    const {qmp, stdout} = monitor();
    const ready = assert.rejects(qmp.ready, /disconnected/);
    stdout.write('{"QMP":{}}\n{"id":1,"return":{}}\n');
    stdout.destroy();
    await ready;
    await assert.rejects(qmp.command('query-status'), /disconnected/);
});

test('QMP startup fails when the command pipe is ending before its finish event', {timeout: 1000}, async () => {
    const {qmp, stdin, stdout, child} = monitor();
    let finishWrite: (() => void) | undefined;
    stdin._transform = (_chunk, _encoding, callback) => {finishWrite = callback;};
    try {
        const ready = assert.rejects(qmp.ready, /disconnected/);
        stdout.write('{"QMP":{}}\n{"id":1,"return":{}}\n');
        stdin.end();
        assert.equal(stdin.writableEnded, true);
        assert.equal(stdin.writableFinished, false);
        await ready;
        await assert.rejects(qmp.command('query-status'), /disconnected/);
    } finally {
        finishWrite?.();
        child.emit('exit');
    }
});

test('QMP rejects pending and future commands when its pipe closes before child exit', {timeout: 1000}, async () => {
    const {qmp, stdout, child} = monitor();
    try {
        const pending = qmp.command('query-status');
        const rejected = Promise.all([
            assert.rejects(qmp.ready, /disconnected/),
            assert.rejects(pending, /disconnected/),
        ]);
        stdout.end();
        await rejected;
        await assert.rejects(qmp.command('query-status'), /disconnected/);
    } finally {
        child.emit('exit');
    }
});

test('QMP limits incomplete messages by wire bytes without killing the guest', {timeout: 1000}, async () => {
    const {qmp, stdout, child, kills} = monitor();
    try {
        stdout.write('{"QMP":{}}\n{"id":1,"return":{}}\n');
        await qmp.ready;

        const prefix = '{"id":2,"return":"';
        const suffix = '"}';
        const limit = 4 * 1024 * 1024;
        const text = 'é'.repeat((limit - prefix.length - suffix.length) / 2);
        const atLimit = qmp.command('query-status');
        const next = qmp.command('query-name');
        const wire = Buffer.from(prefix + text + suffix);
        assert.equal(wire.length, limit);
        for (let offset = 0; offset < wire.length; offset += 3073) {
            stdout.write(wire.subarray(offset, offset + 3073));
        }
        stdout.write('\n{"id":3,"return":"next"}\n');
        assert.equal(await atLimit, text);
        assert.equal(await next, 'next');

        const rejected = assert.rejects(qmp.command('query-status'), /size limit/);
        stdout.write('é'.repeat(limit / 2));
        stdout.write('x');
        await rejected;
        await assert.rejects(qmp.command('query-status'), /size limit/);
        assert.equal(kills(), 0);
    } finally {
        child.emit('exit');
    }
});

test('QMP rejects pending and future commands when the command pipe finishes', {timeout: 1000}, async () => {
    const {qmp, stdin, child} = monitor();
    try {
        const rejected = Promise.all([
            assert.rejects(qmp.ready, /disconnected/),
            assert.rejects(qmp.command('query-status'), /disconnected/),
        ]);
        stdin.end();
        await rejected;
        await assert.rejects(qmp.command('query-status'), /disconnected/);
    } finally {
        child.emit('exit');
    }
});

test('QMP reports a synchronous command write failure to all callers', {timeout: 1000}, async () => {
    const {qmp, stdin, stdout, child} = monitor();
    try {
        stdout.write('{"QMP":{}}\n{"id":1,"return":{}}\n');
        await qmp.ready;
        const pending = qmp.command('query-status');
        const writeError = new Error('write failed');
        stdin.write = () => {throw writeError;};
        const disconnected = (error: Error) =>
            error.message === 'QEMU monitor disconnected' && error.cause === writeError;
        await Promise.all([
            assert.rejects(pending, disconnected),
            assert.rejects(qmp.command('system_powerdown'), disconnected),
        ]);
        await assert.rejects(qmp.command('query-status'), disconnected);
    } finally {
        child.emit('exit');
    }
});

test('QMP skips command writes after the reply pipe is destroyed', {timeout: 1000}, async () => {
    const {qmp, stdin, stdout, child} = monitor();
    let written = '';
    stdin.on('data', chunk => {written += chunk.toString();});
    try {
        stdout.write('{"QMP":{}}\n{"id":1,"return":{}}\n');
        await qmp.ready;
        const pending = assert.rejects(qmp.command('query-status'), /disconnected/);
        const beforeDisconnect = written;
        stdout.destroy();
        await Promise.all([
            pending,
            assert.rejects(qmp.command('system_powerdown'), /disconnected/),
        ]);
        assert.equal(written, beforeDisconnect);
    } finally {
        child.emit('exit');
    }
});

test('QMP skips command writes at reply EOF before handling the end event', {timeout: 1000}, async () => {
    const {qmp, stdin, stdout} = monitor();
    let written = '';
    stdin.on('data', chunk => {written += chunk.toString();});
    stdout.write('{"QMP":{}}\n{"id":1,"return":{}}\n');
    await qmp.ready;

    const beforeDisconnect = written;
    const rejected = new Promise<void>((resolve, reject) => {
        stdout.prependOnceListener('end', () => {
            assert.rejects(qmp.command('system_powerdown'), /disconnected/).then(resolve, reject);
        });
    });
    stdout.end();
    await rejected;
    assert.equal(written, beforeDisconnect);
});

test('QMP skips command writes after the child exits with both pipes still open', {timeout: 1000}, async () => {
    for (const [code, signal] of [[0, null], [null, 'SIGTERM']] as const) {
        const {qmp, stdin, stdout, child} = monitor(123);
        let written = '';
        stdin.on('data', chunk => {written += chunk.toString();});
        stdout.write('{"QMP":{}}\n{"id":1,"return":{}}\n');
        await qmp.ready;

        const beforeExit = written;
        const rejected = new Promise<void>((resolve, reject) => {
            child.prependOnceListener('exit', () => {
                assert.rejects(qmp.command('system_powerdown'), /disconnected/).then(resolve, reject);
            });
        });
        child.exitCode = code;
        child.signalCode = signal;
        child.emit('exit', code, signal);
        await rejected;
        assert.equal(written, beforeExit);
    }
});
