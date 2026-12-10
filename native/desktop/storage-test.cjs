// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
const {_electron: electron} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unkernel-storage-test-'));
    const disk = path.join(root, 'disk'), profile = path.join(root, 'profile');
    await fs.mkdir(disk); await fs.writeFile(path.join(disk, 'keep.txt'), 'preserved');
    let app;
    async function open() {
        const args = [`--user-data-dir=${profile}`];
        app = await electron.launch(process.env.NATIVE_DESKTOP_EXE
            ? {executablePath: process.env.NATIVE_DESKTOP_EXE, args, env: {...process.env}}
            : {args: [__dirname, ...args], env: {...process.env}});
        const page = await app.firstWindow();
        await page.waitForFunction(() => document.querySelector('#memory').hasAttribute('max'));
        return page;
    }
    async function close() {await app.close(); app = undefined;}
    try {
        let page = await open();
        await app.evaluate(({dialog}, disk) => {dialog.showOpenDialog = async () => ({canceled: false, filePaths: [disk]});}, disk);
        await page.locator('#storage').click();
        await page.waitForFunction(disk => document.querySelector('#storage-name').textContent === disk, disk);
        await close();
        page = await open();
        assert.equal(await page.locator('#storage-name').textContent(), disk);
        assert.equal(await page.locator('#boot').isDisabled(), false);
        await app.evaluate(({dialog}) => {dialog.showOpenDialog = async () => ({canceled: true, filePaths: []});});
        await page.locator('#storage').click();
        assert.equal(await page.locator('#storage-name').textContent(), disk);
        await close();
        await fs.rename(disk, disk + '-disconnected');
        page = await open();
        assert.equal(await page.locator('#boot').isDisabled(), true);
        assert.match(await page.locator('#status').textContent(), /unavailable/);
        assert.equal(await page.locator('#storage-name').textContent(), disk);
        await page.locator('#temporary-storage').click();
        await page.waitForFunction(() => document.querySelector('#storage-name').textContent === 'Temporary session' && !document.querySelector('#boot').disabled);
        await close();
        page = await open();
        assert.equal(await page.locator('#storage-name').textContent(), 'Temporary session');
        assert.equal(await fs.readFile(path.join(disk + '-disconnected', 'keep.txt'), 'utf8'), 'preserved');
        console.log('STORAGE_RESTORE_CANCEL_MISSING_RESET_PASS');
    } finally {if (app) await close(); await fs.rm(root, {recursive: true, force: true});}
})().catch(error => {console.error(error); process.exitCode = 1;});
