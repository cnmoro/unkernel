// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {QemuMachine} from '../../desktop/qemu/machine.ts';

const installed = {exitCode: 0, stdout: 'ii \nii \nii \nii \nhi \n'};

test('overlapping XFCE opens share audio setup when packages are installed', async () => {
    const probe = Promise.withResolvers<typeof installed>();
    const socket = {closed: new Promise(() => {})};
    let probes = 0;
    let starts = 0;
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        options: {},
        async exec(file: string, args: string[]) {
            const command = [file, ...args].join(' ');
            if (file === '/usr/bin/dpkg-query') {
                probes++;
                return probe.promise;
            }
            if (command.includes('pulseaudio --start')) starts++;
            return {exitCode: 0};
        },
        async connect() {return socket;},
    });

    const opening = Promise.all([machine.desktop(), machine.desktop()]);
    try {
        assert.deepEqual(await Promise.race([opening, setImmediate('still pending')]), [socket, socket]);
        assert.equal(probes, 1);
        assert.equal(starts, 0);
    } finally {
        probe.resolve(installed);
        await opening;
    }
    await setImmediate();
    assert.equal(starts, 1);
});

test('a saved disk can open XFCE when audio package installation fails and retry later', async () => {
    const commands: string[] = [];
    const logs: string[] = [];
    const socket = {closed: new Promise(() => {})};
    let packagesInstalled = false;
    let install = Promise.withResolvers<{exitCode: number; stderr?: string}>();
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        options: {onLog: (message: string) => logs.push(message)},
        async exec(file: string, args: string[]) {
            const command = [file, ...args].join(' ');
            commands.push(command);
            if (file === '/usr/bin/dpkg-query') return packagesInstalled ? installed : {exitCode: 1, stdout: ''};
            if (command.includes('apt-get')) {
                const result = await install.promise;
                packagesInstalled = result.exitCode === 0;
                return result;
            }
            return {exitCode: 0};
        },
        async connect(port: number) {
            assert.equal(port, 5901);
            return socket;
        },
    });

    assert.equal(await machine.desktop(), socket);
    assert.ok(commands.some(command => command.includes('WorkingDirectory=/home/user')));
    assert.ok(commands.includes('/bin/systemctl start unkernel-desktop.service'));
    assert.equal(await machine.desktop(), socket);
    assert.equal(commands.filter(command => command.includes('apt-get')).length, 1);
    install.resolve({exitCode: 1, stderr: 'repository unavailable'});
    await setImmediate();
    assert.match(logs.join(''), /audio setup failed.*repository unavailable/);
    assert.ok(!commands.some(command => command.includes('pulseaudio --start')));

    install = Promise.withResolvers();
    assert.equal(await machine.desktop(), socket);
    install.resolve({exitCode: 0});
    await setImmediate();
    assert.ok(commands.some(command => command.includes('pulseaudio --start')));
    assert.match(logs.join(''), /Debian audio server started/);

    assert.equal(await machine.desktop(), socket);
    assert.equal(commands.filter(command => command.includes('apt-get')).length, 2);
});

test('an inconclusive audio probe leaves XFCE available without installing packages', async () => {
    const commands: string[] = [];
    const logs: string[] = [];
    const socket = {closed: new Promise(() => {})};
    let probe: {exitCode: number | null; stdout?: string; stderr?: string} = {exitCode: null};
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        options: {onLog: (message: string) => logs.push(message)},
        async exec(file: string, args: string[]) {
            const command = [file, ...args].join(' ');
            commands.push(command);
            if (file === '/usr/bin/dpkg-query') return probe;
            return {exitCode: 0};
        },
        async connect() {return socket;},
    });

    assert.equal(await machine.desktop(), socket);
    assert.match(logs.join(''), /Cannot check Debian sound packages/);
    probe = {exitCode: 2, stderr: 'probe failed'};
    assert.equal(await machine.desktop(), socket);
    assert.match(logs.join(''), /Cannot check Debian sound packages: probe failed/);
    assert.ok(!commands.some(command => command.includes('apt-get')));
    assert.ok(!commands.some(command => command.includes('pulseaudio --start')));

    probe = installed;
    assert.equal(await machine.desktop(), socket);
    assert.ok(commands.some(command => command.includes('pulseaudio --start')));
});

test('XFCE opens while PulseAudio startup is pending and can retry after failure', async () => {
    const start = Promise.withResolvers<{exitCode: number; stderr: string}>();
    const logs: string[] = [];
    const socket = {closed: new Promise(() => {})};
    let starts = 0;
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        options: {onLog: (message: string) => logs.push(message)},
        async exec(file: string, args: string[]) {
            if (file === '/usr/bin/dpkg-query') return installed;
            if (args.some(arg => arg.includes('pulseaudio --start')) && ++starts === 1) return start.promise;
            return {exitCode: 0};
        },
        async connect() {return socket;},
    });

    const opening = Promise.all([machine.desktop(), machine.desktop()]);
    try {
        assert.deepEqual(await Promise.race([opening, setImmediate('still pending')]), [socket, socket]);
        assert.equal(starts, 1);
    } finally {
        start.resolve({exitCode: 1, stderr: 'audio daemon failed'});
        await opening;
    }
    await setImmediate();
    assert.match(logs.join(''), /audio setup failed.*audio daemon failed/);

    assert.equal(await machine.desktop(), socket);
    assert.equal(starts, 2);
    assert.match(logs.join(''), /Debian audio server started/);
});

test('audio migration checks the XFCE plugin and repairs partially installed packages', async () => {
    for (const probe of [
        {exitCode: 1, stdout: 'ii \nii \nii \nii \n'},
        {exitCode: 0, stdout: 'ii \nii \nii \nii \niU \n'},
    ]) {
        const commands: string[][] = [];
        const socket = {closed: new Promise(() => {})};
        const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
            options: {},
            async exec(file: string, args: string[]) {
                commands.push([file, ...args]);
                if (file === '/usr/bin/dpkg-query') return probe;
                return {exitCode: 0, stdout: ''};
            },
            async connect() {return socket;},
        });

        assert.equal(await machine.desktop(), socket);
        await setImmediate();
        const query = commands.find(([file]) => file === '/usr/bin/dpkg-query');
        assert.ok(query?.includes('xfce4-pulseaudio-plugin'));
        const install = commands.findIndex(args => args.some(arg => arg.includes('apt-get')));
        assert.ok(install >= 0);
        assert.ok(commands[install].some(arg => arg.includes('xfce4-pulseaudio-plugin')));
        assert.ok(commands.findIndex(args => args.some(arg => arg.includes('pulseaudio --start'))) > install);
    }
});

test('audio-dependent desktop callers wait for setup and receive setup failures', async () => {
    const start = Promise.withResolvers<{exitCode: number; stderr?: string}>();
    const socket = {closed: new Promise(() => {})};
    let connections = 0;
    let nextStart = start.promise;
    const machine = Object.assign(Object.create(QemuMachine.prototype) as QemuMachine, {
        options: {},
        async exec(file: string, args: string[]) {
            if (file === '/usr/bin/dpkg-query') return installed;
            if (args.some(arg => arg.includes('pulseaudio --start'))) return nextStart;
            return {exitCode: 0};
        },
        async connect() {
            connections++;
            return socket;
        },
    });

    const opening = machine.desktop(false, {waitForAudio: true});
    await Promise.all([
        assert.rejects(opening, /Cannot start PulseAudio: audio daemon failed/),
        (async () => {
            try {
                await setImmediate();
                assert.equal(connections, 0);
            } finally {
                start.resolve({exitCode: 1, stderr: 'audio daemon failed'});
            }
        })(),
    ]);

    nextStart = Promise.resolve({exitCode: 0});
    assert.equal(await machine.desktop(false, {waitForAudio: true}), socket);
    assert.equal(connections, 1);
});
