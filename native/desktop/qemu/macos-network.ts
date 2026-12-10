// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import * as fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {shellQuote} from './config.ts';
const run = promisify(execFile);
const helper = '/Library/PrivilegedHelperTools/com.cnmoro.unkernel.socket-vmnet';
export function selectedMacInterface(mode: unknown, value: unknown): string | undefined {
    if (mode === undefined || mode === 'nat') return undefined;
    if (mode !== 'tap' || typeof value !== 'string' || value.trim() !== value || !/^en[0-9]{1,4}$/.test(value)) throw new Error('Select a physical Mac network interface first');
    return value;
}
export function macBridgePaths(iface: string, uid: number) {
    selectedMacInterface('tap', iface);
    if (!Number.isInteger(uid) || uid < 501) throw new Error('Run Unkernel as a normal Mac user');
    const directory = `/Library/Application Support/Unkernel/network/${uid}`;
    const label = `com.cnmoro.unkernel.vmnet.${uid}.${iface}`;
    return {directory, label, socket: `${directory}/${iface}.sock`, log: `${directory}/${iface}.log`, plist: `/Library/LaunchDaemons/${label}.plist`};
}
export function parseMacAdapters(output: string): {guid: string; name: string}[] {
    return output.split(/\r?\n\s*\r?\n/).flatMap(block => {
        const name = /^Hardware Port: (.+)$/m.exec(block)?.[1];
        const iface = /^Device: (en[0-9]{1,4})$/m.exec(block)?.[1];
        return name && iface ? [{guid: iface, name}] : [];
    });
}
async function socketReady(iface: string): Promise<boolean> {
    const files = macBridgePaths(iface, os.userInfo().uid);
    try {
        const directory = await fs.lstat(files.directory), socket = await fs.lstat(files.socket);
        if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022) || !socket.isSocket() || socket.uid !== 0) return false;
        await fs.access(files.socket, constants.R_OK | constants.W_OK);
        const {stdout} = await run('/bin/launchctl', ['print', `system/${files.label}`], {timeout: 5000, maxBuffer: 65536});
        return /state = running/.test(stdout);
    } catch {return false;}
}
export async function macBridgeAdapters() {
    if (process.platform !== 'darwin') return [];
    const {stdout} = await run('/usr/sbin/networksetup', ['-listallhardwareports'], {timeout: 10000, maxBuffer: 65536});
    const interfaces = os.networkInterfaces();
    const adapters = await Promise.all(parseMacAdapters(stdout).map(async item => ({...item, connected: !!interfaces[item.guid]?.some(address => !address.internal && address.family === 'IPv4'), ready: await socketReady(item.guid)})));
    return adapters.sort((a, b) => Number(b.connected) - Number(a.connected));
}
function plistValue(value: string): string {return '<string>' + value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</string>';}
export function bridgeInstallScript(iface: string, uid: number, username: string, group: string, source: string, sha256: string): string {
    const files = macBridgePaths(iface, uid);
    if (!/^[a-zA-Z0-9_.-]+$/.test(username) || !/^[a-zA-Z0-9_.-]+$/.test(group) || sha256.length !== 64 || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid Mac bridge installation identity');
    const args = [helper, '--vmnet-mode=bridged', `--vmnet-interface=${iface}`, `--socket-group=${group}`, files.socket];
    const plist = '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>' +
        '<key>Label</key>' + plistValue(files.label) + '<key>ProgramArguments</key><array>' + args.map(plistValue).join('') + '</array>' +
        '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>' +
        '<key>UserName</key><string>root</string><key>ProcessType</key><string>Interactive</string>' +
        '<key>StandardErrorPath</key>' + plistValue(files.log) + '</dict></plist>';
    // No passwordless sudo rule or setuid executable. Only fixed root-owned paths
    // are installed. The user receives search-only ACL access to their sockets.
    return `set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 022
secure_directory() {
  test ! -L "$1"
  if test -e "$1"; then
    test -d "$1" && test "$(stat -f %u "$1")" = 0
    test "$(( 0$(stat -f %Lp "$1") & 022 ))" = 0
  else
    install -d -o root -g wheel -m 0755 "$1"
  fi
}
secure_directory /Library/PrivilegedHelperTools
secure_directory '/Library/Application Support/Unkernel'
secure_directory '/Library/Application Support/Unkernel/network'
secure_directory ${shellQuote(files.directory)}
chmod 0700 ${shellQuote(files.directory)}
chmod -N ${shellQuote(files.directory)}
chmod +a ${shellQuote(`user:${username} allow search,readattr,readsecurity`)} ${shellQuote(files.directory)}
test ! -L ${shellQuote(helper)}
temporary=$(mktemp /Library/PrivilegedHelperTools/.unkernel-vmnet.XXXXXX)
trap 'rm -f "$temporary"' EXIT
install -o root -g wheel -m 0755 ${shellQuote(source)} "$temporary"
test "$(shasum -a 256 "$temporary" | cut -d ' ' -f 1)" = ${shellQuote(sha256)}
codesign --verify --strict "$temporary"
mv -f "$temporary" ${shellQuote(helper)}
launchctl bootout ${shellQuote('system/' + files.label)} 2>/dev/null || true
test ! -L ${shellQuote(files.plist)}
temporary=$(mktemp /Library/LaunchDaemons/.unkernel-vmnet.XXXXXX)
printf '%s' ${shellQuote(plist)} > "$temporary"
chown root:wheel "$temporary"
chmod 0644 "$temporary"
plutil -lint "$temporary"
mv -f "$temporary" ${shellQuote(files.plist)}
launchctl enable ${shellQuote('system/' + files.label)}
launchctl bootstrap system ${shellQuote(files.plist)}
`;
}
async function administrator(script: string) {
    try {
        await run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'do shell script (item 1 of argv) with administrator privileges', '-e', 'end run', script], {timeout: 180000, maxBuffer: 65536});
    } catch (error) {
        const message = typeof (error as {stderr?: unknown}).stderr === 'string' ? (error as {stderr: string}).stderr.trim().slice(-2000) : String(error);
        if (message.includes('(-128)')) throw new Error('Mac bridge setup was cancelled. Approve the macOS administrator prompt to enable Own LAN IP.');
        throw new Error('Mac bridge setup failed: ' + message);
    }
}
export async function ensureMacBridge(resources: string, iface: string): Promise<string> {
    if (process.platform !== 'darwin') throw new Error('Mac bridge requires macOS');
    if (!(await macBridgeAdapters()).some(adapter => adapter.guid === iface)) throw new Error('The selected physical network interface is unavailable');
    const source = path.join(resources, 'macos-network/socket_vmnet');
    const manifest = JSON.parse(await fs.readFile(path.join(resources, 'macos-network/helper.json'), 'utf8'));
    const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
    if (hash(await fs.readFile(source)) !== manifest.sha256) throw new Error('The bundled Mac network helper checksum is invalid');
    const installed = await fs.lstat(helper).catch(() => undefined);
    const matching = installed?.isFile() && installed.uid === 0 && !(installed.mode & 0o022) && hash(await fs.readFile(helper)) === manifest.sha256;
    if (!matching || !await socketReady(iface)) {
        const identity = os.userInfo(), {stdout: group} = await run('/usr/bin/id', ['-gn']);
        await administrator(bridgeInstallScript(iface, identity.uid, identity.username, group.trim(), source, manifest.sha256));
    }
    for (let attempt = 0; attempt < 50; attempt++) {
        if (await socketReady(iface)) return macBridgePaths(iface, os.userInfo().uid).socket;
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    const files = macBridgePaths(iface, os.userInfo().uid);
    const log = await fs.readFile(files.log, 'utf8').catch(() => 'No helper log was produced.');
    throw new Error(`The Mac bridge did not start on ${iface}. Check that the interface is connected. ${log.slice(-2000)}`);
}
export async function removeMacBridge(iface: string) {
    if (process.platform !== 'darwin') throw new Error('Mac bridge requires macOS');
    const files = macBridgePaths(iface, os.userInfo().uid);
    await administrator(`set -eu\n/bin/launchctl bootout ${shellQuote('system/' + files.label)} 2>/dev/null || true\n/bin/rm -f ${shellQuote(files.plist)} ${shellQuote(files.socket)}\n`);
}
