// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
const {_electron: electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
(async () => {
    const qemu = process.env.QEMU_DESKTOP_TEST === '1';
    if (!process.env.KW_QEMU_RESOURCES && !process.env.KW_NATIVE_RESOURCES && !process.env.NATIVE_DESKTOP_EXE) throw new Error('Set KW_NATIVE_RESOURCES to the runtime assets directory');
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-desktop-'));
    const screenshots = process.env.NATIVE_SCREENSHOTS ?? folder;
    await fs.mkdir(screenshots, {recursive: true});
    let app, firstLanMac;
    try {
        for (const reboot of [false, true]) {
            const env = {...process.env};
            if (process.env.NATIVE_DESKTOP_EXE) delete env.KW_NATIVE_RESOURCES;
            const profile = `--user-data-dir=${path.join(folder, 'profile')}`;
            app = await electron.launch(process.env.NATIVE_DESKTOP_EXE
                ? {executablePath: process.env.NATIVE_DESKTOP_EXE, args: [profile], env}
                : {args: [__dirname, profile], env});
            await app.evaluate(({dialog}, folder) => { dialog.showOpenDialog = async () => ({canceled: false, filePaths: [folder]}); }, folder);
            await app.evaluate(({dialog}, file) => { dialog.showSaveDialog = async () => ({canceled: false, filePath: file}); }, path.join(folder, 'diagnostics.json'));
            const page = await app.firstWindow(); page.setDefaultTimeout(30000);
            const errors = []; page.on('pageerror', error => errors.push(error.message));
            await page.waitForFunction(() => !document.querySelector('#boot').disabled);
            if (process.env.KW_MAC_BRIDGE_INTERFACE) {
                assert.equal(await page.locator('#network option[value=tap]').isDisabled(), false);
                await page.locator('#network').selectOption('tap');
                await page.waitForFunction(iface => !!document.querySelector(`#tap option[value="${iface}"]`), process.env.KW_MAC_BRIDGE_INTERFACE);
                await page.locator('#tap').selectOption(process.env.KW_MAC_BRIDGE_INTERFACE);
                assert.equal(await page.locator('#mac-bridge-help').isVisible(), true);
            }
            if (reboot) assert.equal(await page.locator('#storage-name').textContent(), folder, 'Restore the last storage folder without opening the picker');
            else await page.locator('#storage').click();
            await page.waitForFunction(() => document.querySelector('#storage-name').textContent !== 'Temporary session');
            await page.locator('#memory').fill(String(Math.min(8192, Number(await page.locator('#memory').getAttribute('max')))));
            await page.locator('#disk').fill(qemu ? (reboot ? '16' : '12') : (reboot ? '12' : '8'));
            await page.locator('#zram').fill(reboot ? '0' : '1024');
            if (process.env.NATIVE_CPUS) await page.locator('#cpus').fill(process.env.NATIVE_CPUS);
            if (process.env.NATIVE_JIT === '1') await page.locator('#jit').check();
            await page.locator('#auto-desktop').check();
            await page.locator('#boot').click();
            await page.waitForFunction(() => document.querySelector('#status').textContent === 'Running', {}, {timeout: 300000});
            // An RFB handshake alone can show an empty X root. Require the
            // desktop to actually draw several colors before taking a capture.
            await page.waitForFunction(() => {
                const c = document.querySelector('#desktop canvas'); if (!c) return false;
                const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
                const colors = new Set();
                for (let i = 0; i < data.length; i += 64) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
                return colors.size > 100;
            }, {}, {timeout: 240000});
            await page.screenshot({path: path.join(screenshots, `xfce-${reboot ? 'reboot' : 'first'}.png`)});
            const oldWidth = await page.locator('#desktop canvas').evaluate(c => c.width);
            await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
            await page.waitForFunction(old => document.querySelector('#desktop canvas').width > old, oldWidth);
            if (qemu) {
                await page.locator('#fullscreen').click();
                await page.waitForFunction(() => document.body.classList.contains('fullscreen'));
                assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].isFullScreen()), true);
                assert.equal(await page.locator('header').isVisible(), false);
                await app.evaluate(({BrowserWindow}) => {const wc=BrowserWindow.getAllWindows()[0].webContents; wc.sendInputEvent({type:'keyDown',keyCode:'F',modifiers:['control','alt']}); wc.sendInputEvent({type:'keyUp',keyCode:'F',modifiers:['control','alt']});});
                await page.waitForFunction(() => !document.body.classList.contains('fullscreen'));
                console.log('DESKTOP_NATIVE_FULLSCREEN_PASS');
            }
            await page.locator('#terminal-tab').click();
            // Write through the guest, observe it through the shared folder.
            await page.locator('#readonly').uncheck(); await page.locator('#mount').click();
            await page.waitForFunction(() => document.querySelector('#status').textContent.includes('/mnt/folder1'));
            await page.evaluate(reboot => window.nativeLinux.write((reboot
                ? 'cat ~/desktop-persistence-check > /mnt/folder1/observed.txt; df -B1 / > /mnt/folder1/df.txt'
                : 'echo desktop-persistence-ok > ~/desktop-persistence-check; cat ~/desktop-persistence-check > /mnt/folder1/observed.txt') + '; (cat /sys/block/zram0/disksize 2>/dev/null || echo 0) > /mnt/folder1/zram.txt\r'), reboot);
            const end = Date.now() + 15000;
            for (;;) {
                try {assert.match(await fs.readFile(path.join(folder, 'observed.txt'), 'utf8'), /desktop-persistence-ok/); assert.equal(Number(await fs.readFile(path.join(folder, 'zram.txt'), 'utf8')), reboot ? 0 : 1024 ** 3); break;}
                catch (error) {if (Date.now() > end) throw error; await new Promise(r => setTimeout(r, 200));}
            }
            if (process.env.KW_MAC_BRIDGE_INTERFACE) {
                await page.evaluate(() => window.nativeLinux.write('ip -j address > /mnt/folder1/lan.json\r'));
                const deadline = Date.now() + 15000;
                let interfaces;
                while (!interfaces) {
                    try {interfaces = JSON.parse(await fs.readFile(path.join(folder, 'lan.json'), 'utf8'));}
                    catch {assert.ok(Date.now() < deadline, 'Read guest LAN configuration through the shared folder'); await new Promise(r => setTimeout(r, 100));}
                }
                const lan = interfaces.find(item => item.flags.includes('BROADCAST') && item.addr_info.some(a => a.family === 'inet' && a.scope === 'global' && a.local !== '10.0.2.15'));
                assert.ok(lan, 'GUI-selected Mac bridge must acquire its own LAN IPv4 address');
                if (reboot) assert.equal(lan.address, firstLanMac); else firstLanMac = lan.address;
                await fs.unlink(path.join(folder, 'lan.json'));
                console.log('DESKTOP_MAC_LAN_IP_PASS', lan.addr_info.filter(a => a.family === 'inet').map(a => a.local));
            }
            if (qemu) {
                await page.evaluate(() => window.nativeLinux.write('readlink /proc/$(pgrep -u user -x xfce4-panel | head -1)/cwd > /mnt/folder1/desktop-cwd.txt\r'));
                const deadline = Date.now() + 10000;
                while ((await fs.readFile(path.join(folder, 'desktop-cwd.txt'), 'utf8').catch(() => '')).trim() !== '/home/user') {
                    assert.ok(Date.now() < deadline, 'XFCE launchers must inherit the user home directory');
                    await new Promise(r => setTimeout(r, 100));
                }
                console.log('DESKTOP_HOME_DIRECTORY_PASS');
            }
            await page.screenshot({path: path.join(screenshots, `terminal-${reboot ? 'reboot' : 'first'}.png`)});
            await page.getByText('Boot log and diagnostics', {exact: true}).click();
            // Diagnostics must still export after Chromium disables GPU access.
            if (reboot) await app.evaluate(({app}) => {app.getGPUInfo = async () => {throw new Error('GPU unavailable for diagnostics test');};});
            await page.locator('#diagnostics').click();
            await page.waitForFunction(() => document.querySelector('#status').textContent === 'Diagnostics exported');
            const diagnostics = JSON.parse(await fs.readFile(path.join(folder, 'diagnostics.json'), 'utf8'));
            assert.equal(diagnostics.running, true);
            assert.equal(diagnostics.platform, process.platform);
            if (reboot) assert.match(diagnostics.gpu.error, /GPU unavailable for diagnostics test/);
            assert.match(diagnostics.bootLog, qemu ? /QEMU Debian/ : /native: AOT kernel/);
            if (process.env.NATIVE_JIT === '1') assert.match(diagnostics.bootLog, /Cranelift CPU JIT enabled/);
            else assert.doesNotMatch(diagnostics.bootLog, /Cranelift CPU JIT enabled/);
            await page.locator('#shutdown').click();
            await page.waitForFunction(() => document.querySelector('#status').textContent === 'Shut down · disk flushed', {}, {timeout: 120000});
            assert.deepEqual(errors, []);
            await app.close(); app = undefined;
            await fs.unlink(path.join(folder, 'observed.txt'));
            if (reboot) {
                if (!qemu) assert.equal((await fs.stat(path.join(folder, 'unkernel-native-data.img'))).size, 12 * 1024 ** 3);
                const df = await fs.readFile(path.join(folder, 'df.txt'), 'utf8');
                assert.ok(Number(df.trim().split('\n').at(-1).trim().split(/\s+/)[1]) > 10 * 1024 ** 3, df);
            }
            console.log(reboot ? 'DESKTOP_REBOOT_GROW_PASS' : 'DESKTOP_XFCE_RESIZE_FOLDER_PASS');
        }
    } catch (error) {
        if (app) {
            const page = await app.firstWindow().catch(() => undefined);
            if (page) {
                const state = await page.evaluate(() => ({status: document.querySelector('#status')?.textContent, log: document.querySelector('#log')?.textContent})).catch(() => undefined);
                console.error('DESKTOP_FAILURE_STATE', JSON.stringify(state));
                await page.screenshot({path: path.join(screenshots, 'failure.png')}).catch(() => {});
            }
        }
        throw error;
    } finally { if (app) await app.close(); await fs.rm(folder, {recursive: true, force: true}); }
})().catch(error => {console.error(error); process.exitCode = 1;});
