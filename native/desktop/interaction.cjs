// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Real xfwm4 dragging and GTK clipboard shortcuts, not child-window animation.
const {_electron: electron} = require('playwright');
const assert = require('node:assert/strict');
const {PNG} = require('pngjs');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
(async () => {
    const qemu = process.env.QEMU_DESKTOP_TEST === '1';
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'native-interaction-'));
    let app, savedClipboard;
    async function state(predicate = () => true, timeout = 90000) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            try {const value = JSON.parse(await fs.readFile(path.join(folder, 'state.json'), 'utf8')); if (predicate(value)) return value;} catch {}
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('GTK probe state timed out: ' + await fs.readFile(path.join(folder, 'error.txt'), 'utf8').catch(() => 'no helper error'));
    }
    try {
        await fs.copyFile(path.join(__dirname, '../tests/desktop-interaction.py'), path.join(folder, 'probe.py'));
        app = await electron.launch(process.env.NATIVE_DESKTOP_EXE
            ? {executablePath: process.env.NATIVE_DESKTOP_EXE, args: [`--user-data-dir=${folder}/profile`], env: {...process.env}}
            : {args: [__dirname, `--user-data-dir=${folder}/profile`], env: {...process.env}});
        const page = await app.firstWindow(); page.setDefaultTimeout(60000);
        await app.evaluate(({dialog, BrowserWindow}, folder) => {dialog.showOpenDialog = async () => ({canceled: false, filePaths: [folder]}); const window = BrowserWindow.getAllWindows()[0]; window.setFullScreen(false); window.setTitle('Unkernel — teste automático'); window.focus();}, folder);
        await app.evaluate(({BrowserWindow}) => {globalThis.testInputs=[];BrowserWindow.getAllWindows()[0].webContents.on('before-input-event', (_, input) => {globalThis.testInputs.push({type: input.type, key: input.key, control: input.control});});});
        await page.evaluate(() => {
            window.testClipboard=[]; window.testWire=[];
            window.testDisplayFrames=[];
            const drawImage = CanvasRenderingContext2D.prototype.drawImage;
            CanvasRenderingContext2D.prototype.drawImage = function(...args) {
                const result = drawImage.apply(this, args);
                // noVNC flips its backbuffer to this visible canvas. Counting
                // flips does not read pixels or force software rendering.
                if (this.canvas.closest('#desktop')) window.testDisplayFrames.push(performance.now());
                return result;
            };
            window.nativeLinux.on('host-clipboard', text => window.testClipboard.push({hostTextLength:text.length}));
            window.nativeLinux.on('desktop-clipboard-shortcut', value => window.testClipboard.push({shortcut:value.key,textLength:value.text?.length}));
            const send=WebSocket.prototype.send;
            WebSocket.prototype.send=function(data){const b=data instanceof ArrayBuffer?new Uint8Array(data):new Uint8Array(data.buffer,data.byteOffset,data.byteLength);window.testWire.push({type:b[0],length:b.length,bytes:[...b.slice(0,[4,255].includes(b[0])?12:2)]});return send.call(this,data);};
        });
        const errors = []; page.on('pageerror', e => errors.push(e.message));
        await page.waitForFunction(() => !document.querySelector('#boot').disabled);
        if (process.env.KW_MAC_BRIDGE_INTERFACE) {
            await page.locator('#network').selectOption('tap');
            await page.waitForFunction(iface => !!document.querySelector(`#tap option[value="${iface}"]`), process.env.KW_MAC_BRIDGE_INTERFACE);
            await page.locator('#tap').selectOption(process.env.KW_MAC_BRIDGE_INTERFACE);
        }
        if (qemu) await page.locator('#start-fullscreen').uncheck();
        await page.locator('#memory').fill(String(Math.min(Number(await page.locator('#memory').getAttribute('max')), Number(process.env.NATIVE_MEMORY_MIB ?? 8192))));
        await page.locator('#cpus').fill(String(Math.min(Number(await page.locator('#cpus').getAttribute('max')), Number(process.env.NATIVE_CPUS ?? 4))));
        if (!qemu) await page.locator('#light-drag').setChecked(process.env.INTERACTION_OUTLINES === '1');
        if (!qemu) await page.locator('#simple-background').setChecked(process.env.INTERACTION_FULL_DESKTOP !== '1');
        if (process.env.NATIVE_JIT === '1') await page.locator('#jit').check();
        await page.locator('#auto-desktop').check(); await page.locator('#boot').click();
        await page.waitForFunction(() => document.querySelector('#status').textContent === 'Running', {}, {timeout: 240000});
        await page.waitForFunction(() => document.querySelector('#log').textContent.includes('XFCE display:'), {}, {timeout: 100000});
        await page.locator('#readonly').uncheck(); await page.locator('#mount').click();
        await page.waitForFunction(() => document.querySelector('#status').textContent.includes('/mnt/folder1'));
        await new Promise(resolve => setTimeout(resolve, Number(process.env.INTERACTION_SETTLE_MS ?? 120000)));
        // Read the composited screenshot, never getImageData on the VNC canvas:
        // repeated canvas readback can make Chromium switch to software rendering.
        await page.evaluate(qemu => window.nativeLinux.write(`REQUIRE_DESKTOP=${qemu ? '1' : '0'} DISPLAY=:1 XAUTHORITY=/run/${qemu ? 'unkernel-desktop' : 'kw-desktop'}/Xauthority python3 /mnt/folder1/probe.py /mnt/folder1 > /mnt/folder1/probe.log 2>&1 &\r`), qemu);
        const backgroundDeadline = Date.now() + 90000;
        while (!await fs.stat(path.join(folder, 'background-ready')).catch(() => false)) {
            assert.ok(Date.now() < backgroundDeadline, 'The background probe must start');
            await new Promise(r => setTimeout(r, 100));
        }
        await new Promise(r => setTimeout(r, 1000));
        const canvas = page.locator('#desktop canvas');
        // The pinned QEMU image has a black XFCE wallpaper. Selection ownership
        // and XSync in the probe do not mean VNC has delivered its paint yet.
        // macOS 26 TCG can still show the blue initial framebuffer at this point.
        // Wait for the actual wallpaper in the future exposed region; do not
        // weaken the post-drag comparison or its 1500 ms repaint limit.
        let reference;
        const paintDeadline = Date.now() + 60000;
        while (true) {
            reference = PNG.sync.read(await page.screenshot({scale: 'css'}));
            if (!qemu) break;
            const bounds = await canvas.boundingBox();
            const left = Math.round(bounds.x + 125), top = Math.round(bounds.y + 160);
            let painted = true;
            for (let y = top; y < top + 120 && painted; y++) for (let x = left; x < left + 180 && painted; x++) {
                const offset = (y * reference.width + x) * 4;
                if (reference.data[offset] !== 0 || reference.data[offset + 1] !== 0 || reference.data[offset + 2] !== 0) painted = false;
            }
            if (painted) break;
            assert.ok(Date.now() < paintDeadline, 'The pinned guest black wallpaper must arrive before the reference capture');
            await new Promise(r => setTimeout(r, 100));
        }
        await fs.writeFile(path.join(process.env.NATIVE_SCREENSHOTS ?? os.tmpdir(), 'interaction-background.png'), PNG.sync.write(reference));
        await fs.writeFile(path.join(folder, 'show-window'), '');
        let initial = await state();
        assert.equal(initial.desktopManager, process.env.INTERACTION_FULL_DESKTOP === '1', 'Verify the actual background mode before measuring dragging');
        console.log('INTERACTION_CONFIG', JSON.stringify({cpus: await page.locator('#cpus').inputValue(), memoryMiB: await page.locator('#memory').inputValue(), outlines: process.env.INTERACTION_OUTLINES === '1', compositor: initial.compositor, desktopManager: initial.desktopManager, frame: initial.frame, client: initial.client}));
        async function focusEntry() {
            const current = await state(); const bounds = await canvas.boundingBox();
            await page.mouse.click(bounds.x + current.client.x + current.entry.x + 30, bounds.y + current.client.y + current.entry.y + current.entry.height / 2);
            await new Promise(r => setTimeout(r, 500));
        }
        async function shortcut(key, mac = false) {
            // A real user's Mac can activate another app during the test. The
            // production clipboard intentionally rejects background-window paste.
            await app.evaluate(({app, BrowserWindow}) => {
                app.focus({steal: true});
                const window = BrowserWindow.getAllWindows()[0]; window.setFullScreen(false); window.focus(); window.webContents.focus();
            });
            const focusDeadline = Date.now() + 5000;
            while (!await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].isFocused())) {
                assert.ok(Date.now() < focusDeadline, 'The test window must be focused before a clipboard shortcut');
                await new Promise(r => setTimeout(r, 50));
            }
            await app.evaluate(({BrowserWindow}, {key, mac}) => {
                const wc = BrowserWindow.getAllWindows()[0].webContents;
                const modifier = mac ? 'meta' : 'control';
                wc.sendInputEvent({type: 'keyDown', keyCode: mac ? 'Meta' : 'Control', modifiers: [modifier]});
                wc.sendInputEvent({type: 'keyDown', keyCode: key.toUpperCase(), modifiers: [modifier]});
                wc.sendInputEvent({type: 'keyUp', keyCode: key.toUpperCase(), modifiers: [modifier]});
                wc.sendInputEvent({type: 'keyUp', keyCode: mac ? 'Meta' : 'Control'});
            }, {key, mac});
            // Electron's synthetic Meta keyUp is absent on this Mac even
            // though a physical release reaches the DOM. Complete the test
            // shortcut so the guest does not retain noVNC's Command→Alt.
            if (mac) await canvas.dispatchEvent('keyup', {key: 'Meta', code: 'MetaLeft', bubbles: true, cancelable: true});
        }
        if (process.env.INTERACTION_CLIPBOARD !== '0') {
            savedClipboard = await app.evaluate(({clipboard}) => clipboard.readText());
            const hostText = 'Host → Linux: ação 日本語 😀';
            await focusEntry(); await shortcut('a'); await state(s => s.selection[1] - s.selection[0] === [...s.text].length);
            await app.evaluate(async ({clipboard}, text) => {await clipboard.writeText(text);}, hostText);
            
            await shortcut('v', process.platform === 'darwin');
            await state(s => s.text === hostText);
            console.log('HOST_TO_GUEST_IMMEDIATE_PASTE_PASS');
            const guestText = 'Linux → Host: café 中文 🚀';
            await fs.writeFile(path.join(folder, 'command.json'), JSON.stringify({id: 1, text: guestText}));
            await state(s => s.text === guestText);
            await focusEntry(); await shortcut('a'); await state(s => s.selection[1] - s.selection[0] === [...s.text].length); await shortcut('c', process.platform === 'darwin');
            const end = Date.now() + 15000; let observed;
            do {observed = await app.evaluate(({clipboard}) => clipboard.readText()); if (observed === guestText) break; await new Promise(r => setTimeout(r, 100));} while (Date.now() < end);
            if (observed !== guestText && qemu) {
                await fs.writeFile(path.join(folder, 'read-clipboard.py'), `import ctypes as c\ng=c.CDLL('libgtk-3.so.0');d=c.CDLL('libgdk-3.so.0')\ng.gtk_init(None,None)\nd.gdk_atom_intern.restype=c.c_void_p\na=d.gdk_atom_intern(b'CLIPBOARD',False)\ng.gtk_clipboard_get.argtypes=[c.c_void_p];g.gtk_clipboard_get.restype=c.c_void_p\nb=g.gtk_clipboard_get(a)\ng.gtk_clipboard_wait_for_text.argtypes=[c.c_void_p];g.gtk_clipboard_wait_for_text.restype=c.c_char_p\nprint(g.gtk_clipboard_wait_for_text(b))\n`);
                await page.evaluate(() => window.nativeLinux.write('DISPLAY=:1 XAUTHORITY=/run/unkernel-desktop/Xauthority python3 /mnt/folder1/read-clipboard.py > /mnt/folder1/clipboard-observed.txt 2>&1\r'));

                await page.evaluate(() => window.nativeLinux.write('DISPLAY=:1 XAUTHORITY=/run/unkernel-desktop/Xauthority tigervncconfig -get SendCutText > /mnt/folder1/vnc-config.txt; sudo journalctl -u unkernel-desktop --no-pager > /mnt/folder1/vnc-log.txt\r'));
                await new Promise(r => setTimeout(r, 3000));
                console.error('GUEST_CLIPBOARD', await fs.readFile(path.join(folder, 'clipboard-observed.txt'), 'utf8').catch(String));
                console.error('GUEST_VNC_CONFIG', await fs.readFile(path.join(folder, 'vnc-config.txt'), 'utf8').catch(String));
                console.error('GUEST_VNC_LOG', (await fs.readFile(path.join(folder, 'vnc-log.txt'), 'utf8').catch(String)).slice(-5000));
            }
            assert.equal(observed, guestText); console.log('GUEST_TO_HOST_COPY_PASS');
            await page.locator('#clipboard').uncheck();
            await app.evaluate(async ({clipboard}) => {await clipboard.writeText('disabled host clipboard');});
            await fs.writeFile(path.join(folder, 'command.json'), JSON.stringify({id: 2, text: 'disabled guest clipboard'}));
            await state(s => s.text === 'disabled guest clipboard'); await focusEntry(); await shortcut('a'); await state(s => s.selection[1] - s.selection[0] === [...s.text].length); await shortcut('c');
            await new Promise(r => setTimeout(r, 750));
            assert.equal(await app.evaluate(({clipboard}) => clipboard.readText()), 'disabled host clipboard');
            await page.locator('#clipboard').check(); console.log('CLIPBOARD_DISABLE_PASS');
        }
        await page.screenshot({path: path.join(process.env.NATIVE_SCREENSHOTS ?? os.tmpdir(), 'interaction-before-drag.png'), scale: 'css'});
        if (process.platform === 'darwin') {
            await fs.writeFile(path.join(folder, 'command.json'), JSON.stringify({id: 3, text: ''}));
            await state(s => s.text === ''); await focusEntry();
            const key = async (key, code, shiftKey = false) => {
                for (const type of ['keydown', 'keyup']) await canvas.dispatchEvent(type, {key, code, shiftKey, bubbles: true, cancelable: true});
            };
            const deadTilde = async () => {
                await canvas.dispatchEvent('keydown', {key: 'Shift', code: 'ShiftLeft', shiftKey: true, bubbles: true, cancelable: true});
                await canvas.dispatchEvent('keydown', {key: 'Dead', code: 'Backquote', shiftKey: true, bubbles: true, cancelable: true});
                await canvas.dispatchEvent('keyup', {key: 'Dead', code: 'Backquote', shiftKey: true, bubbles: true, cancelable: true});
                await canvas.dispatchEvent('keyup', {key: 'Shift', code: 'ShiftLeft', bubbles: true, cancelable: true});
            };
            await deadTilde(); await key(' ', 'Space');
            await state(s => s.text === '~', 10000);
            await deadTilde(); await key('a', 'KeyA');
            await state(s => s.text === '~ã', 10000);
            await key('~', 'Backquote', true);
            await state(s => s.text === '~ã~', 10000);
            console.log('MAC_DEAD_TILDE_LITERAL_COMPOSITION_PASS');
        }
        initial = await state();
        const bounds = await canvas.boundingBox();
        const titleX = bounds.x + initial.client.x + initial.client.width / 2;
        const titleY = bounds.y + (initial.frame.y + initial.client.y) / 2;
        await page.mouse.move(titleX, titleY); await page.mouse.down();
        await page.evaluate(() => {window.testDisplayFrames=[];});
        const started = Date.now();
        for (let step = 1; step <= 30; step++) {await page.mouse.move(titleX + step * 10, titleY + step * 3); await new Promise(r => setTimeout(r, 16));}
        if (process.env.INTERACTION_OUTLINES === '1') {
            await new Promise(r => setTimeout(r, 300));
            const during = await state(); assert.equal(during.frame.x, initial.frame.x, 'Outline mode must defer moving the real window until release');
        }
        await page.mouse.up(); const released = Date.now();
        const displayFrames = await page.evaluate(() => window.testDisplayFrames);
        await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + bounds.height - 5); await page.mouse.move(5, 5);
        const region = {x: Math.round(bounds.x + initial.frame.x + 25), y: Math.round(bounds.y + initial.frame.y + 60), width: 180, height: 120};
        let clean = false;
        const deadline = released + 60000;
        while (Date.now() < deadline) {
            const sample = PNG.sync.read(await page.screenshot({clip: region, scale: 'css'}));
            clean = true;
            for (let y = 0; y < sample.height && clean; y++) for (let x = 0; x < sample.width && clean; x++) {
                const p = (y * sample.width + x) * 4, r = ((region.y + y) * reference.width + region.x + x) * 4;
                for (let channel = 0; channel < 3; channel++) if (sample.data[p + channel] !== reference.data[r + channel]) {clean = false; break;}
            }
            if (clean) break;
            await new Promise(r => setTimeout(r, 16));
        }
        if (!clean) console.error('DRAG_GEOMETRY', JSON.stringify({region, bounds, initial, final: await state(), referenceSize: [reference.width, reference.height]}));
        assert.ok(clean, 'Exposed desktop pixels must match the pre-window background');
        const cleared = Date.now();
        const final = await state(s => s.frame.x > initial.frame.x + 200);
        assert.ok(cleared - released < 1500, `Repaint after release took ${cleared - released} ms (limit 1500 ms)`);
        console.log('XFWM_DRAG', JSON.stringify({inputMs: released - started, repaintAfterReleaseMs: cleared - released,
            displayUpdates: displayFrames.length, updatesPerSecond: displayFrames.length * 1000 / (released - started),
            maxUpdateGapMs: displayFrames.slice(1).reduce((max, time, i) => Math.max(max, time - displayFrames[i]), 0),
            old: initial.frame, final: final.frame}));
        assert.deepEqual(errors, []);
        await fs.writeFile(path.join(folder, 'stop'), '');
        await page.locator('#shutdown').click(); await page.waitForFunction(() => document.querySelector('#status').textContent === 'Shut down · disk flushed', {}, {timeout: 120000});
        console.log('DESKTOP_INTERACTION_PASS');
    } catch (error) {
        if (app) {const page = await app.firstWindow(); await page.screenshot({path: path.join(process.env.NATIVE_SCREENSHOTS ?? os.tmpdir(), 'native-interaction-failure.png')}).catch(() => {}); console.error(JSON.stringify(await page.evaluate(() => ({log:document.querySelector('#log').textContent.slice(-1500),clipboard:window.testClipboard,wire:window.testWire?.filter(x=>x.type!==248).slice(-40)}))));console.error(await app.evaluate(({BrowserWindow})=>({focused:BrowserWindow.getAllWindows()[0].isFocused(),inputs:globalThis.testInputs?.slice(-30)})));}
        console.error(await fs.readFile(path.join(folder, 'probe.log'), 'utf8').catch(() => ''));
        console.error(await fs.readFile(path.join(folder, 'state.json'), 'utf8').catch(() => ''));
        throw error;
    } finally {
        if (app) {if (savedClipboard !== undefined) await app.evaluate(async ({clipboard}, text) => {await clipboard.writeText(text);}, savedClipboard).catch(() => {}); await app.close();}
        await fs.rm(folder, {recursive: true, force: true});
    }
})().catch(error => {console.error(error); process.exitCode = 1;});
