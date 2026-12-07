
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

test('content handoff UI keeps drafts isolated, persists filters, and resets preset', async () => {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        const page = await browser.newPage();
        const errors = [];
        const calls = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.route('**/*', async (route) => {
            const u = new URL(route.request().url());
            if (u.pathname === '/catalog-review.html') {
                const root = path.join(__dirname, '../static-html/vanilla/inners');
                const setup = '<style>.d-none{display:none!important}</style><script>window.DatagonFilters={load:function(){return JSON.parse(localStorage.getItem("filters")||"null")},save:function(k,v){localStorage.setItem("filters",JSON.stringify(v))}};</script>';
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body: setup + fs.readFileSync(path.join(root, 'catalog-review.inner.html'), 'utf8') + fs.readFileSync(path.join(root, 'catalog-review.scripts.html'), 'utf8') });
            }
            if (u.pathname === '/api/catalog-review/people') return route.fulfill({ json: { sales: [{ id: 10, label: 'Sales' }], content: [{ id: 20, label: 'Content' }] } });
            if (u.pathname === '/api/catalog-review/owners') return route.fulfill({ json: { data: [] } });
            if (u.pathname === '/api/catalog-review') {
                calls.push(u.search);
                return route.fulfill({ json: { data: [{ id: 1, status: 'with_content', decision: 'keep', content_status: 'working', content_user_id: 20, sales_user_id: 10, sku: 'TEST', checks_json: {} }], total: 1, me: { id: 20 } } });
            }
            return route.fulfill({ json: { success: true, updated: 1 } });
        });
        await page.goto('http://test.local/catalog-review.html#out');
        await page.waitForSelector('#dg-cr-tbody tr');
        const select = page.locator('.dg-cr-content-status');
        assert.equal(await select.locator('option').count(), 2);
        assert.equal(await select.inputValue(), 'new');
        assert.equal(await select.isDisabled(), false);
        const count = calls.length;
        await page.locator('#dg-cr-content-status-list input[value="done"]').check();
        await page.locator('#dg-cr-content-manager-list input[value="20"]').check();
        await page.locator('#dg-cr-content-status-q').fill('Готово');
        assert.equal(calls.length, count);
        await page.locator('#dg-cr-apply').click();
        await page.waitForFunction(() => location.search.includes('content_status=done') && location.search.includes('content_manager=20'));
        assert.ok(calls.at(-1).includes('content_status=done'));
        assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('filters')).contentStatuses), ['done']);
        await page.reload();
        await page.waitForSelector('#dg-cr-tbody tr');
        assert.equal(await page.locator('#dg-cr-content-status-list input[value="done"]').isChecked(), true);
        await page.locator('#dg-cr-reset').click();
        await page.waitForFunction(() => !location.search.includes('decision=') && !location.search.includes('content_status') && !location.search.includes('content_manager'));
        assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('filters')).contentStatuses), []);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});


test('decision UI auto-applies, confirms only explicit deactivation, and saves discontinued without destructive modal', async () => {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        const page = await browser.newPage();
        const writes = [];
        await page.route('**/*', async route => {
            const u = new URL(route.request().url());
            if (u.pathname === '/catalog-review.html') {
                const root = path.join(__dirname, '../static-html/vanilla/inners');
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<style>.d-none{display:none!important}</style>' + fs.readFileSync(path.join(root, 'catalog-review.inner.html'), 'utf8') + fs.readFileSync(path.join(root, 'catalog-review.scripts.html'), 'utf8') });
            }
            if (u.pathname.endsWith('/decide')) {
                const body = route.request().postDataJSON();
                writes.push(body);
                if (body.decision === 'deactivate' && !body.confirm_stock) return route.fulfill({ status: 409, json: { code: 'STOCK_CONFIRM', error: 'Есть остаток' } });
                return route.fulfill({ json: { success: true, updated: 1 } });
            }
            if (u.pathname === '/api/catalog-review') return route.fulfill({ json: { data: [{ id: 1, sku: 'TEST', status: 'with_sales', decision: null, sales_user_id: 10, content_user_id: 20 }], total: 1, me: { id: 10 } } });
            return route.fulfill({ json: { sales: [], content: [], data: [] } });
        });
        await page.goto('http://test.local/catalog-review.html#out');
        await page.waitForSelector('.dg-cr-decision');
        assert.equal(await page.getByRole('button', { name: 'Применить на сайте', exact: true }).count(), 0);
        await page.locator('.dg-cr-decision').selectOption('deactivate');
        await page.getByRole('button', { name: 'Выключить товар', exact: true }).waitFor();
        assert.equal(writes.length, 0);
        await page.locator('#dg-cr-overlay-cancel').click();
        assert.equal(await page.locator('.dg-cr-decision').inputValue(), '');
        await page.locator('.dg-cr-decision').selectOption('keep');
        await page.waitForFunction(() => !document.querySelector('.dg-cr-decision').disabled);
        assert.equal(writes.length, 1);
        assert.equal(writes[0].decision, 'keep');
        await page.locator('.dg-cr-decision').selectOption('discontinued');
        await page.locator('#dg-cr-replacement-url').fill('https://dealmed.ru/analog.html');
        await page.getByRole('button', { name: 'Записать решение', exact: true }).click();
        await page.waitForFunction(() => !document.querySelector('.dg-cr-decision').disabled);
        assert.equal(writes.length, 2);
        assert.equal(writes[1].decision, 'discontinued');
        assert.equal(writes[1].replacement_kind, 'url');
        assert.equal(writes[1].confirm_stock, 0);
        assert.equal(await page.getByRole('button', { name: 'Выключить товар', exact: true }).count(), 0);
        await page.locator('.dg-cr-decision').selectOption('deactivate');
        await page.getByRole('button', { name: 'Выключить товар', exact: true }).click();
        await page.getByRole('button', { name: 'Всё равно выводить', exact: true }).click();
        await page.waitForFunction(() => !document.querySelector('.dg-cr-decision').disabled);
        assert.equal(writes.length, 4);
        assert.equal(writes[2].decision, 'deactivate');
        assert.equal(writes[3].decision, 'deactivate');
        assert.equal(writes[3].confirm_stock, 1);
    } finally { await browser.close(); }
});
