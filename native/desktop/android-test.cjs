// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
const {_electron: electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
(async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'native-android-window-'));
    let app;
    try {
        const env = {...process.env};
        if (process.env.NATIVE_DESKTOP_EXE) delete env.KW_NATIVE_RESOURCES;
        const profile = `--user-data-dir=${path.join(folder, 'profile')}`;
        app = await electron.launch({
            ...(process.env.NATIVE_DESKTOP_EXE ? {executablePath: process.env.NATIVE_DESKTOP_EXE, args: [profile]} : {args: [__dirname, profile]}),
            env,
        });
        await app.evaluate(({dialog}, folder) => {dialog.showOpenDialog = async () => ({canceled: false, filePaths: [folder]});}, folder);
        const page = await app.firstWindow(); page.setDefaultTimeout(30000);
        const errors = []; page.on('pageerror', error => errors.push(error.message));
        await page.waitForFunction(() => !document.querySelector('#boot').disabled);
        await page.locator('#guest').selectOption('android');
        await page.locator('#memory').fill('8192');
        if (process.env.NATIVE_JIT === '1') await page.locator('#jit').check();
        else await page.locator('#jit').uncheck();
        await page.locator('#storage').click();
        await page.locator('#boot').click();
        await page.waitForFunction(() => document.querySelector('#setup').hidden, {}, {timeout: 240000});
        await page.locator('#readonly').uncheck(); await page.locator('#mount').click();
        await page.waitForFunction(() => document.querySelector('#status').textContent.includes('/mnt/folder1'));
        await page.locator('#terminal-tab').click();
        await page.evaluate(() => window.nativeLinux.write('echo native-android-window > /data/local/tmp/window-marker; cat /data/local/tmp/window-marker > /mnt/folder1/marker.txt\r'));
        const end = Date.now() + 30000;
        while (true) {
            try {assert.match(await fs.readFile(path.join(folder, 'marker.txt'), 'utf8'), /native-android-window/); break;}
            catch (error) {if (Date.now() > end) throw error; await new Promise(resolve => setTimeout(resolve, 500));}
        }
        await page.locator('#desktop-tab').click();
        const waitDrawn = () => page.waitForFunction(() => {
            const canvas = document.querySelector('#android-canvas');
            const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data, colors = new Set();
            for (let i = 0; i < pixels.length; i += 64) colors.add((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]);
            return colors.size > 32;
        }, {}, {timeout: 900000});
        await waitDrawn();
        // The boot progress dialog is also colorful. Require the actual home activity.
        const activityFile = path.join(folder, 'activity.txt');
        async function waitActivity(packageName, timeout = 900000) {
            const end = Date.now() + timeout;
            while (Date.now() < end) {
                await fs.rm(activityFile, {force: true});
                await page.evaluate(() => window.nativeLinux.write('(dumpsys activity activities | grep -E "(topResumedActivity|mResumedActivity)"; logcat -d -s ActivityTaskManager:I | grep "Displayed com.android.launcher3/") > /mnt/folder1/activity.pending; mv /mnt/folder1/activity.pending /mnt/folder1/activity.txt\r'));
                // A slow guest can take longer than the polling interval. Wait
                // for an atomic result instead of queuing overlapping commands.
                let state;
                const queryEnd = Math.min(end, Date.now() + 120000);
                while (state === undefined && Date.now() < queryEnd) {
                    state = await fs.readFile(activityFile, 'utf8').catch(() => undefined);
                    if (state === undefined) await new Promise(resolve => setTimeout(resolve, 1000));
                }
                if (state === undefined) throw new Error('Android activity query did not finish');
                if (state.split('\n').some(line => line.includes('ResumedActivity') && line.includes(packageName)) && (packageName !== 'com.android.launcher3' || state.includes('Displayed com.android.launcher3/'))) return;
                await new Promise(resolve => setTimeout(resolve, 5000));
            }
            throw new Error(`Android did not resume ${packageName}`);
        }
        await waitActivity('com.android.launcher3');
        await page.evaluate(() => window.nativeLinux.write('am start -W -a android.settings.SETTINGS > /mnt/folder1/settings-launch.txt\r'));
        const settingsEnd = Date.now() + 240000;
        for (;;) {
            const result = await fs.readFile(path.join(folder, 'settings-launch.txt'), 'utf8').catch(() => '');
            if (result.includes('Status: ok')) break;
            if (Date.now() > settingsEnd) throw new Error(`Settings did not finish drawing: ${result}`);
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        await waitActivity('com.android.settings', 180000);
        // A resumed activity can still be covered by its splash screen. The
        // pinned Settings image has colored category icons down its left edge;
        // require those rows in the delivered canvas, not only a foreground app.
        await page.waitForFunction(() => {
            const canvas = document.querySelector('#android-canvas');
            const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            let rows = 0;
            for (let band = 1; band < 9; band++) {
                let colored = 0;
                for (let y = Math.floor(canvas.height * band / 10); y < canvas.height * (band + 1) / 10; y += 2) {
                    for (let x = Math.floor(canvas.width * 0.04); x < canvas.width * 0.25; x += 2) {
                        const i = (y * canvas.width + x) * 4;
                        const max = Math.max(pixels[i], pixels[i + 1], pixels[i + 2]);
                        const min = Math.min(pixels[i], pixels[i + 1], pixels[i + 2]);
                        if (max > 150 && max - min > 70) colored++;
                    }
                }
                if (colored > 40) rows++;
            }
            return rows >= 5;
        }, {}, {timeout: 240000});
        await waitDrawn();
        if (process.env.NATIVE_ANDROID_SCREENSHOT) await page.screenshot({path: process.env.NATIVE_ANDROID_SCREENSHOT.replace(/\.png$/, '-settings.png')});
        await page.locator('#android-home').click();
        await waitActivity('com.android.launcher3', 180000);
        await waitDrawn();
        await page.screenshot({path: process.env.NATIVE_ANDROID_SCREENSHOT ?? path.join(folder, 'android.png')});
        await page.locator('#android-home').click();
        await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(1000, 900));
        await page.locator('#android-canvas').click({position: {x: 120, y: 120}});
        assert.equal(errors.length, 0, errors.join('\n'));
        await page.locator('#shutdown').click();
        await page.waitForFunction(() => document.querySelector('#status').textContent === 'Shut down · disk flushed', {}, {timeout: 180000});
        assert.ok((await fs.stat(path.join(folder, 'unkernel-native-android.img'))).size >= 8 * 1024 ** 3);
        await assert.rejects(fs.stat(path.join(folder, 'unkernel-native-data.img')), {code: 'ENOENT'});
        console.log('NATIVE_ANDROID_WINDOW_FOLDER_INPUT_SHUTDOWN_PASS');
    } catch (error) {
        if (app) {
            const page = await app.firstWindow().catch(() => undefined);
            if (page) {
                const state = await page.evaluate(() => ({status: document.querySelector('#status')?.textContent, log: document.querySelector('#log')?.textContent})).catch(() => undefined);
                console.error('ANDROID_WINDOW_FAILURE_STATE', JSON.stringify(state));
                if (process.env.NATIVE_ANDROID_SCREENSHOT) await page.screenshot({path: process.env.NATIVE_ANDROID_SCREENSHOT.replace(/\.png$/, '-failure.png')}).catch(() => {});
            }
        }
        throw error;
    } finally {
        if (app) {const process = app.process(); await app.close().catch(() => process.kill('SIGKILL'));}
        await fs.rm(folder, {recursive: true, force: true});
    }
})().catch(error => {console.error(error); process.exitCode = 1;});
