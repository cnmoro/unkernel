// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import path from 'node:path';
export type Architecture = 'amd64' | 'arm64';
export type Accelerator = 'whpx' | 'hvf' | 'kvm' | 'tcg';
export type AudioOutput = {driver: 'coreaudio' | 'dsound' | 'none'} | {driver: 'wav'; path: string};
export function hostAudio(platform: string): AudioOutput {
    return {driver: platform === 'darwin' ? 'coreaudio' : platform === 'win32' ? 'dsound' : 'none'};
}
export function validateAudioOutput(audio: AudioOutput): void {
    if (!['coreaudio', 'dsound', 'none', 'wav'].includes(audio.driver)) throw new Error('Unsupported audio output');
    if (audio.driver === 'wav' && (typeof audio.path !== 'string' || !path.isAbsolute(audio.path) || audio.path.includes('\0'))) {
        throw new Error('Audio recording requires an absolute path without NUL characters');
    }
}
export function accelerator(platform: string, hostArch: string, guestArch: Architecture, testTcg = false): Accelerator {
    if (testTcg) return 'tcg';
    if ((guestArch === 'amd64' ? 'x64' : 'arm64') !== hostArch) throw new Error('The Debian image does not match this computer’s processor architecture');
    if (platform === 'win32' && hostArch === 'x64') return 'whpx';
    if (platform === 'darwin' && hostArch === 'arm64') return 'hvf';
    if (platform === 'linux') return 'kvm';
    throw new Error('Hardware-accelerated Debian is unavailable on this platform');
}
export interface QemuResources {schema: 1; arch: Architecture; binary: string; imageTool: string; firmware?: string; dataDirectory?: string; image: string; bridgeClient?: string;}
export function resourcePath(root: string, file: unknown): string {
    if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error('Invalid QEMU resource path');
    return path.join(root, file);
}
export function validateVmResources(memory: number, cpus: number): void {
    if (!Number.isInteger(memory) || memory < 512 || memory > 262144 || !Number.isInteger(cpus) || cpus < 1 || cpus > 64) throw new Error('Invalid virtual machine resources');
}
export function argumentsFor(config: QemuResources, root: string, disk: string, acceleration: Accelerator, memory: number, cpus: number, seed: string, mac: string, serial: string, tap?: string, macBridge = false, audio?: AudioOutput): string[] {
    validateVmResources(memory, cpus);
    if (tap && (tap.includes('\0') || Buffer.byteLength(tap) > 255 || !['whpx', 'tcg'].includes(acceleration))) throw new Error('Ethernet bridging requires a Windows TAP adapter');
    if (macBridge && (tap || !['hvf', 'tcg'].includes(acceleration))) throw new Error('Mac bridge requires HVF and cannot be combined with TAP');
    const args = ['-machine', config.arch === 'arm64' ? 'virt' : 'q35', '-accel', acceleration,
        '-m', String(memory), '-smp', String(cpus), '-display', 'none', '-qmp', 'stdio',
        '-serial', 'file:' + serial, '-no-reboot', '-name', 'Unkernel Debian',
        '-blockdev', JSON.stringify({driver: 'qcow2', 'node-name': 'os', file: {driver: 'file', filename: disk}, discard: 'unmap'}),
        '-device', 'virtio-blk-pci,drive=os', '-device', 'virtio-rng-pci',
        '-netdev', 'user,id=management,hostfwd=tcp:127.0.0.1:0-:22', '-device', `virtio-net-pci,netdev=management,mac=${mac}`,
        '-smbios', `type=1,serial=ds=nocloud;s=${seed}`];
    if (acceleration === 'hvf' || acceleration === 'kvm') args.push('-cpu', 'host');
    if (acceleration === 'tcg') args.push('-cpu', 'max');
    if (config.dataDirectory) args.push('-L', resourcePath(root, config.dataDirectory));
    if (config.firmware) args.push('-bios', resourcePath(root, config.firmware));
    if (tap) args.push('-netdev', JSON.stringify({type: 'tap', id: 'lan', ifname: tap}), '-device', `virtio-net-pci,netdev=lan,mac=${lanMac(mac)}`);
    if (macBridge) args.push('-netdev', 'socket,id=lan,fd=3', '-device', `virtio-net-pci,netdev=lan,mac=${lanMac(mac)}`);
    if (audio) {
        validateAudioOutput(audio);
        args.push('-audiodev', JSON.stringify({...audio, id: 'sound', in: {voices: 0}}), '-device', 'intel-hda,id=sound-controller', '-device', 'hda-output,audiodev=sound');
    }
    return args;
}
export function shellQuote(value: string): string {if (value.includes('\0')) throw new TypeError('NUL is not allowed in a command'); return "'" + value.replaceAll("'", "'\\''") + "'";}
export function sshForwardPort(info: string): number {
    for (const line of info.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields[0]?.startsWith('TCP[HOST_FORWARD]') && fields[2] === '127.0.0.1' && fields[5] === '22') {
            const port = Number(fields[3]); if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
        }
    }
    throw new Error('QEMU did not expose its private SSH control connection');
}

export function lanMac(mac: string): string {return mac.slice(0, -2) + (parseInt(mac.slice(-2), 16) ^ 128).toString(16).padStart(2, '0');}
