'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const helpers = require('../lib/catalogReviewValidation');

function fixture(overrides = {}, failures = {}) {
    const row = { id: 1, lane: 'out', my_product_id: 2, my_site_id: 2, sales_user_id: 10, content_user_id: 20, status: 'done', decision: 'keep', checks_json: null, ...overrides };
    const product = { sticker_discontinued: 0, sticker_not_supplied: 0, sticker_no_ru: 1, sticker_sale: 1, ...overrides };
    const stickerCalls = [];
    const queries = [];
    const comments = [];
    const db = { async query(sql, params = []) {
        queries.push({ sql, params });
        if (sql.startsWith('SHOW COLUMNS')) return [[{ Field: 'content_status' }, { Field: 'replacement_kind' }, { Field: 'replacement_url' }, { Field: 'checks_json' }]];
        if (sql.includes('SELECT COUNT(*) AS total')) return [[{ total: 0 }]];
        if (sql.includes('SELECT r.id, r.lane')) return [[]];
        if (sql.includes('SELECT r.*')) return [[{ ...row }]];
        if (sql.includes('SELECT sticker_discontinued, sticker_not_supplied')) return [failures.missingProduct ? [] : [{ ...product }]];
        if (sql.includes('INSERT INTO dg_catalog_review_log') && failures.audit) { failures.audit--; throw new Error('audit write failed'); }
        if (sql.includes('SET decision =')) {
            if (failures.review) { failures.review -= 1; throw new Error('review write failed'); }
            row.decision = params[0];
        }
        if (sql.includes('SELECT * FROM my_sites')) return [[{ id: 2, cms_type: row.test_cms_type || 'other' }]];
        if (sql.includes('INSERT INTO dg_catalog_review_comment')) {
            comments.push({ id: comments.length + 1, body: params[1], scope: params[2], created_by_name: params[4], created_at: '2026-12-07 12:00:00' });
            return [{ insertId: comments.length }];
        }
        if (sql.includes('FROM dg_catalog_review_comment')) return [sql.includes('WHERE id =') ? [comments.at(-1)] : comments];
        if (sql.includes('SET checks_json')) { row.checks_json = JSON.stringify({ ...helpers.parseChecks(row.checks_json), [params[0].slice(2)]: params[1] }); }
        if (sql.includes('SELECT checks_json')) return [[{ checks_json: row.checks_json }]];
        return [{ affectedRows: 1 }];
    } };
    db.getConnection = async () => {
        let saved;
        return {
            query: db.query.bind(db),
            async beginTransaction() { saved = { row: { ...row }, product: { ...product } }; },
            async commit() {},
            async rollback() { Object.assign(row, saved.row); Object.assign(product, saved.product); },
            release() {},
        };
    };
    const cmsEffects = [];
    const cache = require('../lib/datagonMyProductsCache');
    let invalidations = 0;
    const backgroundErrors = [];
    const pending = [];

    const deps = {
        express: require('express'),
        '../lib/catalogReviewSyncRevision': require('../lib/catalogReviewSyncRevision'),
        '../lib/datagonMyProductsCache': { invalidateMyProductsCaches() { invalidations++; cache.invalidateMyProductsCaches(); } },
        '../lib/catalogReviewStickerSync': { queueReviewStickerSync(_db, current) {
            const task = require('../lib/catalogReviewStickerSync').queueReviewStickerSync(db, current, {
                log: message => backgroundErrors.push(message),
                run: async () => {
                    if (row.test_cms_type !== 'webasyst' || !Number(row.cms_product_id)) return;
                    if (failures.syncRun) return failures.syncRun(product);
                    return deps['../lib/datagonMyProductStickersCmsSync'].syncMyProductStickersToCms(db, { featuresOnly: true });
                },
            });
            pending.push(task.catch(() => {}));
            return task;
        } },
        '../lib/catalogReviewValidation': helpers,
        '../lib/datagonCmsDb': { openCmsDbConnection: async () => { cmsEffects.push('open'); return { end: async () => {} }; } },
        '../lib/datagonCmsPriceWrite': { deactivateProductInCms: async () => cmsEffects.push('deactivate'), activateProductInCms: async () => cmsEffects.push('activate') },
        '../lib/datagonMyProductStickers': { ensureMyProductStickerColumns: async () => {}, ensureMyProductFieldLogTable: async () => {}, setMyProductStickers: async (_db, current, patch, meta) => {
            stickerCalls.push({ product: { ...current }, patch: { ...patch }, meta: { ...meta } });
            if (failures.stickers) { failures.stickers -= 1; throw new Error('sticker write failed'); }
            Object.assign(product, patch);
        }, enrichRowsWithStickersAndMs: async (_db, products) => { for (const product of products) product.sticker_ms_stock = row.test_stock || 0; } },
        '../lib/datagonMyProductStickersCmsSync': { syncMyProductStickersToCms: async (_db, options) => { assert.equal(options.featuresOnly, true); cmsEffects.push('cms-stickers'); if (failures.cms) { failures.cms -= 1; throw new Error('CMS failed'); } return { success: true, errors: [] }; } },
        '../lib/datagonMyProductOwnStockPriceGuard': { applySiteWarehouseStockBySiteId: async () => {} },
        '../lib/datagonMatchArchiveCategories': {},
    };
    const context = { module: { exports: {} }, require(name) { if (!(name in deps)) throw new Error('Unexpected dependency: ' + name); return deps[name]; }, URL, Date, Set, Map, console };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../routes/catalogReview.js'), 'utf8'), context);
    const router = context.module.exports(db);
    async function invoke(method, route, body = {}, actor = { id: 10, username: 'sales' }) {
        const layer = router.stack.find((layer) => layer.route?.path === route && layer.route.methods[method]);
        assert.ok(layer, route);
        const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
        await layer.route.stack[0].handle({ body, params: { id: '1' }, query: method === 'get' ? body : {}, datagonActor: actor }, res);
        if (!failures.syncRun) await Promise.all(pending);
        return res;
    }
    return { invoke, queries, comments, cmsEffects, stickerCalls, product, row, backgroundErrors, pending, get invalidations() { return invalidations; } };
}

test('validates legacy, none and URL discontinued variants', () => {
    assert.equal(helpers.validateDecision({ decision: 'discontinued', note: 'legacy' }).replacementKind, null);
    assert.equal(helpers.validateDecision({ decision: 'discontinued', replacement_kind: 'none' }).replacementKind, 'none');
    assert.equal(helpers.validateDecision({ decision: 'discontinued', replacement_kind: 'url', replacement_url: 'https://example.com/product' }).replacementUrl, 'https://example.com/product');
    for (const url of ['javascript:alert(1)', 'ftp://example.com', '/relative', 'https://u:p@example.com', '']) {
        assert.throws(() => helpers.validateDecision({ decision: 'discontinued', replacement_kind: 'url', replacement_url: url }), { status: 400 });
    }
    assert.throws(() => helpers.validateDecision({ decision: 'discontinued', replacement_kind: 'none', replacement_url: 'https://example.com' }), { status: 400 });
});

test('needs_review requires note and stays with sales', () => {
    assert.throws(() => helpers.validateDecision({ decision: 'needs_review' }), { status: 400 });
    assert.equal(helpers.decisionWorkflow('needs_review').status, 'with_sales');
});

test('site action is allowlisted, workflow-only decisions never default to deactivate', () => {
    for (const decision of ['add_site', 'do_not_add', 'keep_as_is', 'needs_review', '', 'unknown']) assert.equal(helpers.siteAction(decision), null);
    assert.equal(helpers.siteAction('keep'), 'activate');
    assert.equal(helpers.siteAction('discontinued', 'none'), 'discontinued');
    assert.equal(helpers.siteAction('discontinued', 'url'), 'discontinued');
});

test('check normalization supports old null/string payloads', () => {
    assert.equal(helpers.parseChecks(null).name, 'unreviewed');
    assert.equal(helpers.parseChecks('{"name":"ok","sku":"invalid"}').name, 'ok');
    assert.equal(helpers.parseChecks('{"sku":"invalid"}').sku, 'unreviewed');
    assert.equal(helpers.parseChecks('invalid').country, 'unreviewed');
});

test('row ACL allows assigned staff/head/admin, rejects unassigned anonymous', () => {
    const row = { sales_user_id: 10, content_user_id: 20 };
    for (const who of [{ id: 10 }, { id: 20 }, { id: 30, isAdmin: true }, { id: 30, isContentHead: true }]) assert.equal(helpers.canAccessReview(row, who), true);
    assert.equal(helpers.canAccessReview(row, { id: 30 }), false);
    assert.equal(helpers.canAccessReview({ sales_user_id: null }, { id: 0 }), false);
});

for (const decision of ['', 'keep', 'keep_as_is', 'discontinued', 'not_supplied', 'deactivate', 'add_site', 'do_not_add', 'needs_review']) {
    test('decide stores ' + (decision || 'clear') + ' with automatic CMS mapping', async () => {
        const f = fixture({ decision: 'deactivate', status: 'done' });
        const res = await f.invoke('post', '/decide', { ids: [1], decision, note: 'Review note' });
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.updated, 1);
        assert.deepEqual(f.cmsEffects, ['keep', 'deactivate'].includes(decision) ? ['open', decision === 'keep' ? 'activate' : 'deactivate'] : []);
        assert.equal(f.queries.some((q) => q.sql.includes('applied_at = ?')), true);
    });
}

for (const previous of [null, 'keep', 'keep_as_is', 'discontinued', 'not_supplied']) {
    for (const decision of ['', 'keep', 'keep_as_is', 'deactivate', 'add_site', 'do_not_add', 'needs_review', 'discontinued', 'not_supplied']) {
        test('local stickers transition ' + previous + ' -> ' + (decision || 'clear') + ' with automatic CMS sync', async () => {
            const f = fixture({ decision: previous, sticker_discontinued: 1, sticker_not_supplied: 1, cms_product_id: '42', source_id: 'source', sku: 'SKU', test_cms_type: 'webasyst' });
            const res = await f.invoke('post', '/decide', { ids: [1], decision, note: 'Review note' });
            assert.equal(res.statusCode, 200);
            assert.equal(res.body.updated, 1);
            const nextIsSticker = ['discontinued', 'not_supplied'].includes(decision);
            const changesStickers = true;
            assert.equal(f.stickerCalls.length, changesStickers ? 1 : 0);
            assert.equal(f.product.sticker_discontinued, changesStickers ? Number(decision === 'discontinued') : 1);
            assert.equal(f.product.sticker_not_supplied, changesStickers ? Number(decision === 'not_supplied') : 1);
            assert.equal(f.product.sticker_no_ru, 1);
            assert.equal(f.product.sticker_sale, 1);
            if (changesStickers) {
                const call = f.stickerCalls[0];
                assert.deepEqual(call.patch, { sticker_discontinued: Number(decision === 'discontinued'), sticker_not_supplied: Number(decision === 'not_supplied') });
                assert.equal(call.product.id, 2);
                assert.equal(call.product.site_id, 2);
                assert.equal(call.product.sticker_discontinued, 1);
                assert.equal(call.product.sticker_not_supplied, 1);
                assert.deepEqual(call.meta, { action: 'update', source: 'catalog-review', login: 'sales', name: 'sales' });
            }
            assert.deepEqual(f.cmsEffects, [...(['keep', 'deactivate'].includes(decision) ? ['open', decision === 'keep' ? 'activate' : 'deactivate'] : []), 'cms-stickers']);
        });
    }
}

for (const decision of ['discontinued', 'not_supplied']) {
    for (const replacement_kind of decision === 'discontinued' ? ['none', 'url'] : [undefined]) {
        test('sets local sticker on first selection: ' + decision + '/' + replacement_kind, async () => {
            const f = fixture({ decision: null });
            const res = await f.invoke('post', '/decide', { ids: [1], decision, replacement_kind, ...(replacement_kind === 'url' ? { replacement_url: 'https://example.com/analog' } : {}) });
            assert.equal(res.statusCode, 200);
            assert.equal(f.product.sticker_discontinued, Number(decision === 'discontinued'));
            assert.equal(f.product.sticker_not_supplied, Number(decision === 'not_supplied'));
            assert.deepEqual(f.cmsEffects, []);
        });
    }
}

test('sticker failure fails decision before saving and retry succeeds', async () => {
    const f = fixture({ decision: 'discontinued', sticker_discontinued: 1 }, { stickers: 1 });
    const body = { ids: [1], decision: '' };
    const failed = await f.invoke('post', '/decide', body);
    assert.equal(failed.statusCode, 500);
    assert.match(failed.body.error, /sticker write failed/);
    assert.equal(f.queries.some(q => q.sql.includes('SET decision =')), false);
    assert.equal(f.row.decision, 'discontinued');
    assert.equal((await f.invoke('post', '/decide', body)).body.updated, 1);
    assert.equal(f.product.sticker_discontinued, 0);
    assert.deepEqual(f.cmsEffects, []);
});

test('review failure after sticker update remains retryable including a changed retry decision', async () => {
    const f = fixture({ decision: 'not_supplied', sticker_not_supplied: 1 }, { review: 1 });
    const failed = await f.invoke('post', '/decide', { ids: [1], decision: '' });
    assert.equal(failed.statusCode, 500);
    assert.match(failed.body.error, /review write failed/);
    assert.equal(f.row.decision, 'not_supplied');
    assert.equal(f.product.sticker_not_supplied, 1);
    assert.equal((await f.invoke('post', '/decide', { ids: [1], decision: 'not_supplied' })).body.updated, 1);
    assert.equal(f.product.sticker_not_supplied, 1);
    assert.deepEqual(f.cmsEffects, []);
});

for (const [previous, decision] of [['keep', 'discontinued'], ['not_supplied', 'keep']]) {
    test('same request retries after review save failure: ' + previous + ' -> ' + decision, async () => {
        const f = fixture({ decision: previous, sticker_not_supplied: Number(previous === 'not_supplied') }, { review: 1 });
        const body = { ids: [1], decision, note: 'Review note' };
        assert.equal((await f.invoke('post', '/decide', body)).statusCode, 500);
        assert.equal(f.row.decision, previous);
        assert.equal((await f.invoke('post', '/decide', body)).body.updated, 1);
        assert.equal(f.row.decision, decision);
        assert.equal(f.product.sticker_discontinued, Number(decision === 'discontinued'));
        assert.equal(f.product.sticker_not_supplied, 0);
        assert.deepEqual(f.cmsEffects, decision === 'keep' ? ['open', 'activate', 'open', 'activate'] : []);
    });
}

test('explicit Webasyst apply still synchronizes local stickers to CMS', async () => {
    const f = fixture({ decision: 'not_supplied', status: 'with_content', cms_product_id: '42', test_cms_type: 'webasyst' });
    const res = await f.invoke('post', '/apply', { ids: [1], confirm: true });
    assert.equal(res.body.applied, 1);
    assert.equal(f.stickerCalls.length, 1);
    assert.deepEqual(f.cmsEffects, ['cms-stickers']);
});

test('missing product cannot silently save a sticker decision', async () => {
    const f = fixture({}, { missingProduct: true });
    assert.equal((await f.invoke('post', '/decide', { ids: [1], decision: 'not_supplied' })).statusCode, 500);
    assert.equal(f.queries.some(q => q.sql.includes('SET decision =')), false);
    assert.equal(f.stickerCalls.length, 0);
});

test('unassigned users cannot decide, append comments or patch checks', async () => {
    const f = fixture();
    assert.equal((await f.invoke('post', '/decide', { ids: [1], decision: 'not_supplied' }, { id: 30 })).body.updated, 0);
    assert.equal(f.stickerCalls.length, 0);
    assert.equal((await f.invoke('post', '/:id/comments', { body: 'x' }, { id: 30 })).statusCode, 403);
    assert.equal((await f.invoke('patch', '/:id/checks', { key: 'name', status: 'ok' }, { id: 30 })).statusCode, 403);
    assert.equal((await f.invoke('get', '/:id/comments', {}, { id: 30 })).statusCode, 403);
    assert.equal((await f.invoke('get', '/:id/log', {}, { id: 30 })).statusCode, 403);
});

test('done rows permit multiple append-only comments with authors/timestamps', async () => {
    const f = fixture();
    assert.equal((await f.invoke('post', '/:id/comments', { body: 'First', scope: 'name' })).body.data.body, 'First');
    assert.equal((await f.invoke('post', '/:id/comments', { body: 'Second', scope: 'general' }, { id: 20, username: 'content' })).statusCode, 200);
    const res = await f.invoke('get', '/:id/comments');
    assert.equal(res.body.data.length, 2);
    assert.equal(res.body.data[0].created_by_name, 'sales');
    assert.equal(res.body.data[1].created_by_name, 'content');
    assert.ok(res.body.data[0].created_at);
    assert.equal(f.queries.some((q) => /UPDATE dg_catalog_review_comment/.test(q.sql)), false);
});

test('done rows allow check patch with string statuses and parameterized JSON path', async () => {
    const f = fixture();
    const res = await f.invoke('patch', '/:id/checks', { key: 'brand', status: 'mismatch' });
    assert.equal(res.body.success, true);
    assert.equal(res.body.checks.brand, 'mismatch');
    assert.equal(res.body.checks.name, 'unreviewed');
    assert.deepEqual(Array.from(f.queries.find((q) => q.sql.includes('SET checks_json')).params), ['$.brand', 'mismatch', 1]);
});

test('invalid check/comment requests reject before writes', async () => {
    const f = fixture();
    for (const body of [{ key: 'bad', status: 'ok' }, { key: 'name', status: 'bad' }]) assert.equal((await f.invoke('patch', '/:id/checks', body)).statusCode, 400);
    for (const body of [{ body: ' ' }, { body: 'x', scope: 'bad' }, { body: 'x'.repeat(5001) }]) assert.equal((await f.invoke('post', '/:id/comments', body)).statusCode, 400);
    assert.equal(f.queries.length, 0);
});

for (const decision of ['add_site', 'do_not_add', 'keep_as_is', 'needs_review']) {
    test('/apply never mutates CMS for ' + decision, async () => {
        const f = fixture({ decision, status: 'with_content' });
        const res = await f.invoke('post', '/apply', { ids: [1], confirm: true });
        assert.equal(res.body.applied, 0);
        assert.equal(res.body.skipped, 1);
        assert.deepEqual(f.cmsEffects, []);
    });
}

for (const [decision, replacement_kind, expected] of [
    ['keep', null, ['open', 'activate']],
    ['deactivate', null, ['open', 'deactivate']],
    ['discontinued', 'none', []],
    ['discontinued', 'url', []],
    ['discontinued', null, []],
    ['not_supplied', null, []],
]) {
    test('explicit apply maps ' + decision + '/' + replacement_kind + ' safely', async () => {
        const f = fixture({ decision, replacement_kind, status: 'with_content' });
        const res = await f.invoke('post', '/apply', { ids: [1], confirm: true });
        assert.equal(res.body.applied, 1, JSON.stringify(res.body));
        assert.deepEqual(f.cmsEffects, expected);
        assert.equal(f.stickerCalls.length, ['keep', 'not_supplied', 'discontinued'].includes(decision) ? 1 : 0);
    });
}

test('discontinued without replacement ignores stock and only syncs features on apply', async () => {
    const f = fixture({ decision: 'discontinued', replacement_kind: 'none', status: 'with_content', test_stock: 5, cms_product_id: '42', test_cms_type: 'webasyst' });
    const res = await f.invoke('post', '/apply', { ids: [1], confirm: true });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.applied, 1);
    assert.deepEqual(f.cmsEffects, ['cms-stickers']);
});

test('apply requires explicit confirmation and enforces assigned-row access', async () => {
    const f = fixture({ decision: 'deactivate', status: 'with_content' });
    assert.equal((await f.invoke('post', '/apply', { ids: [1] })).statusCode, 400);
    assert.equal((await f.invoke('post', '/apply', { ids: [1], confirm: true }, { id: 30 })).body.applied, 0);
    assert.deepEqual(f.cmsEffects, []);
});


test('keep automatically activates and hands off to content/new and preserves existing content progress', async () => {
    assert.deepEqual(helpers.decisionWorkflow('keep'), { status: 'with_content', contentStatus: 'new' });
    const f = fixture({ status: 'with_sales', decision: null });
    assert.equal((await f.invoke('post', '/decide', { ids: [1], decision: 'keep' })).body.updated, 1);
    const save = f.queries.find((q) => q.sql.includes('SET decision ='));
    assert.equal(save.params[4], 'with_content');
    assert.equal(save.params[5], 'new');
    assert.deepEqual(f.cmsEffects, ['open', 'activate']);
    const done = fixture({ status: 'with_content', content_status: 'done' });
    await done.invoke('post', '/decide', { ids: [1], decision: 'keep' });
    assert.equal(done.queries.find((q) => q.sql.includes('SET decision =')).params[5], 'done');
});

for (const who of [{ id: 20 }, { id: 30, username: 'admin' }, { id: 30, specialty_name: 'Полный доступ' }, { id: 30, specialty_name: 'Руководитель контент отдела' }]) {
    test('content status authorized for ' + JSON.stringify(who), async () => {
        const f = fixture({ status: 'with_content', content_status: 'new' });
        const res = await f.invoke('post', '/content-status', { ids: [1], content_status: 'done' }, who);
        assert.equal(res.body.updated, 1);
        const save = f.queries.find((q) => q.sql.includes('SET content_status ='));
        assert.deepEqual(Array.from(save.params), ['done', 1]);
        assert.equal(save.sql.includes("status = 'done'"), false);
        assert.deepEqual(f.cmsEffects, []);
    });
}

test('sales cannot finish content unless also assigned content; unrelated users cannot finish it', async () => {
    for (const id of [10, 30, 0]) {
        const f = fixture({ status: 'with_content' });
        const res = await f.invoke('post', '/content-status', { ids: [1], content_status: 'done' }, { id });
        assert.equal(res.body.updated, 0);
        assert.equal(res.body.skipped, 1);
        assert.equal(f.queries.some((q) => q.sql.includes('SET content_status =')), false);
    }
    const same = fixture({ status: 'with_content', content_user_id: 10 });
    assert.equal((await same.invoke('post', '/content-status', { ids: [1], content_status: 'done' })).body.updated, 1);
});

test('legacy content status can be reset, completed, but not edited on an inactive workflow', async () => {
    for (const content_status of ['new', 'working', 'done']) {
        const f = fixture({ status: 'with_content', content_status: 'working' });
        assert.equal((await f.invoke('post', '/content-status', { ids: [1], content_status }, { id: 20 })).body.updated, 1);
    }
    assert.equal((await fixture().invoke('post', '/content-status', { ids: [1], content_status: 'done' }, { id: 20 })).body.updated, 0);
    assert.equal((await fixture().invoke('post', '/content-status', { ids: [1], content_status: 'invalid' }, { id: 20 })).statusCode, 400);
});

test('keep remains explicitly applicable after content is marked done', async () => {
    const f = fixture({ status: 'with_content', content_status: 'done' });
    const res = await f.invoke('post', '/apply', { ids: [1], confirm: true }, { id: 20 });
    assert.equal(res.body.applied, 1);
    assert.deepEqual(f.cmsEffects, ['open', 'activate']);
});

for (const value of ['none', 'new', 'working', 'done', 'none,done']) {
    test('content filter scopes keep and normalizes legacy ' + value, async () => {
        const f = fixture();
        const res = await f.invoke('get', '/', { content_status: value, mine: 'mine' });
        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        const list = f.queries.find((q) => q.sql.includes('SELECT r.id, r.lane'));
        const count = f.queries.find((q) => q.sql.includes('SELECT COUNT(*) AS total'));
        for (const q of [list, count]) {
            assert.ok(q.sql.includes("r.decision = 'keep'"));
            assert.ok(q.sql.includes('(r.sales_user_id = ? OR r.content_user_id = ?)'));
            assert.ok(q.sql.includes(value === 'done' ? "r.content_status = 'done'" : "r.content_status IN ('new', 'working')"));
        }
        assert.deepEqual(Array.from(count.params), ['out', 10, 10]);
    });
}

test('content manager filter supports multiple ids and unassigned without changing sales filter', async () => {
    const f = fixture();
    assert.equal((await f.invoke('get', '/', { content_manager: '20,21,none', manager: '10', mine: 'all' })).statusCode, 200);
    const q = f.queries.find((q) => q.sql.includes('SELECT COUNT(*) AS total'));
    assert.ok(q.sql.includes('r.content_user_id IN (?,?)'));
    assert.ok(q.sql.includes('r.content_user_id IS NULL'));
    assert.ok(q.sql.includes('r.sales_user_id IN (?)'));
    assert.deepEqual(Array.from(q.params), ['out', 10, 20, 21]);
});

test('content status UI exposes two options and normalizes legacy working to unselected', () => {
    const source = fs.readFileSync(path.join(__dirname, '../static-html/vanilla/inners/catalog-review.scripts.html'), 'utf8');
    const options = source.match(/var CONTENT_STATUS = (\{[\s\S]*?\});/)[1];
    const statuses = vm.runInNewContext('(' + options + ')');
    assert.deepEqual(Object.keys(statuses), ['new', 'done']);
    assert.equal(statuses.new, 'Не выбрано');
    assert.equal(statuses.done, 'Готово');
    assert.match(source, /select.value = CONTENT_STATUS\[row.content_status\] \? row.content_status : "new"/);
    assert.match(source, /tdContentStatus.appendChild\(contentStatusControl\(row\)\)/);
    assert.match(source, /personSelect\(people.content, row.content_user_id, row, "content"\)/);
});

test('background CMS failure preserves committed decision and can be retried', async () => {
    const f = fixture({ decision: null, cms_product_id: '42', test_cms_type: 'webasyst' }, { cms: 1 });
    const body = { ids: [1], decision: 'not_supplied' };
    assert.equal((await f.invoke('post', '/decide', body)).statusCode, 200);
    assert.equal(f.row.decision, 'not_supplied');
    assert.equal(f.backgroundErrors.length, 1);
    assert.equal((await f.invoke('post', '/decide', body)).body.updated, 1);
    assert.equal(f.stickerCalls.length, 2);
    assert.equal(f.row.decision, 'not_supplied');
});

for (const decision of ['deactivate']) {
    test('automatic deactivation stock guard runs before any writes: ' + decision, async () => {
        const f = fixture({ decision: null, test_stock: 5 });
        const body = { ids: [1], decision, ...(decision === 'discontinued' ? { replacement_kind: 'none' } : {}) };
        const res = await f.invoke('post', '/decide', body);
        assert.equal(res.statusCode, 409);
        assert.equal(res.body.code, 'STOCK_CONFIRM');
        assert.equal(f.stickerCalls.length, 0);
        assert.deepEqual(f.cmsEffects, []);
        assert.equal((await f.invoke('post', '/decide', { ...body, confirm_stock: 1 })).body.updated, 1);
        assert.deepEqual(f.cmsEffects, ['open', 'deactivate']);
    });
}

test('legacy apply does not finish content workflow', async () => {
    const f = fixture({ status: 'with_content', content_status: 'working' });
    assert.equal((await f.invoke('post', '/apply', { ids: [1], confirm: true })).body.applied, 1);
    assert.equal(f.queries.some(q => q.sql.includes("SET status = 'done', content_status = 'done'")), false);
});

test('discontinued none updates local flags once and only syncs CMS features', async () => {
    const f = fixture({ decision: null, cms_product_id: '42', test_cms_type: 'webasyst' });
    assert.equal((await f.invoke('post', '/decide', { ids: [1], decision: 'discontinued', replacement_kind: 'none' })).body.updated, 1);
    assert.equal(f.stickerCalls.length, 1);
    assert.equal(f.product.sticker_discontinued, 1);
    assert.deepEqual(f.cmsEffects, ['cms-stickers']);
});

for (const replacement_kind of ['none', 'url']) {
    test('discontinued ' + replacement_kind + ' retries failed feature sync without changing visibility', async () => {
        const f = fixture({ decision: null, cms_product_id: '42', test_cms_type: 'webasyst', test_stock: 5 }, { cms: 1 });
        const body = { ids: [1], decision: 'discontinued', replacement_kind,
            ...(replacement_kind === 'url' ? { replacement_url: 'https://example.com/analog' } : {}) };
        assert.equal((await f.invoke('post', '/decide', body)).statusCode, 200);
        assert.equal(f.row.decision, 'discontinued');
        assert.equal(f.backgroundErrors.length, 1);
        assert.equal(f.product.sticker_discontinued, 1);
        assert.equal((await f.invoke('post', '/decide', body)).body.updated, 1);
        assert.equal(f.row.decision, 'discontinued');
        assert.equal(f.stickerCalls.length, 2);
        assert.deepEqual(f.cmsEffects, ['cms-stickers', 'cms-stickers']);
    });
}


test('committed decision clears shared list/gap/stats caches without awaiting CMS', async () => {
    const cache = require('../lib/datagonMyProductsCache');
    for (const key of ['myProductsResponseCache', 'myProductsGapSetCache', 'myProductsStatsCache']) cache[key].set('old', { stale: true });
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const f = fixture({ decision: 'keep_as_is', sticker_not_supplied: 1, cms_product_id: '42', test_cms_type: 'webasyst' }, { syncRun: () => blocked });
    const response = await f.invoke('post', '/decide', { ids: [1], decision: 'keep_as_is' });
    assert.equal(response.body.updated, 1);
    assert.equal(f.product.sticker_not_supplied, 0);
    assert.ok(f.invalidations > 0);
    for (const key of ['myProductsResponseCache', 'myProductsGapSetCache', 'myProductsStatsCache']) assert.equal(cache[key].size, 0);
    release();
    await Promise.all(f.pending);
});

test('rapid changes serialize remote writes and final run reads latest committed flags', async () => {
    let release;
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    const snapshots = [];
    let active = 0;
    const f = fixture({ decision: null, cms_product_id: '42', test_cms_type: 'webasyst' }, { syncRun: async product => {
        assert.equal(active++, 0);
        const snapshot = { ...product };
        if (!snapshots.length) { started(); await blocked; }
        snapshots.push(snapshot);
        active--;
    } });
    await f.invoke('post', '/decide', { ids: [1], decision: 'not_supplied' });
    await entered;
    await f.invoke('post', '/decide', { ids: [1], decision: 'keep_as_is' });
    assert.equal(f.row.decision, 'keep_as_is');
    assert.equal(f.product.sticker_not_supplied, 0);
    release();
    await Promise.all(f.pending);
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].sticker_not_supplied, 1);
    assert.equal(snapshots[1].sticker_not_supplied, 0);
});


test('audit failure rolls back local decision and both flags and schedules no CMS work', async () => {
    const f = fixture({ decision: 'not_supplied', sticker_not_supplied: 1, cms_product_id: '42', test_cms_type: 'webasyst' }, { audit: 1 });
    assert.equal((await f.invoke('post', '/decide', { ids: [1], decision: 'keep_as_is' })).statusCode, 500);
    assert.equal(f.row.decision, 'not_supplied');
    assert.equal(f.product.sticker_not_supplied, 1);
    assert.equal(f.pending.length, 0);
    assert.ok(f.invalidations > 0);
    assert.equal((await f.invoke('post', '/decide', { ids: [1], decision: 'keep_as_is' })).body.updated, 1);
    assert.equal(f.product.sticker_not_supplied, 0);
});

test('background production runner reloads CMS identity and uses featuresOnly without changing flags', async () => {
    const calls = [];
    const source = fs.readFileSync(path.join(__dirname, '../lib/catalogReviewStickerSync.js'), 'utf8');
    const context = { module: { exports: {} }, Map, Promise, setImmediate, console,
        require(name) { assert.equal(name, './datagonMyProductStickersCmsSync'); return {
            async syncMyProductStickersToCms(_db, options) { calls.push(options); return { success: true, errors: [] }; }
        }; }
    };
    vm.runInNewContext(source, context);
    const db = { async query(sql, params) {
        assert.deepEqual(Array.from(params), sql.includes('my_products') ? [2, 2] : [2]);
        if (sql.includes('my_products')) return [[{ cms_product_id: '99' }]];
        return [[{ cms_type: 'webasyst' }]];
    } };
    await context.module.exports.queueReviewStickerSync(db, { my_site_id: 2, my_product_id: 2, cms_product_id: 'stale-42' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].featuresOnly, true);
    assert.deepEqual(Array.from(calls[0].cmsProductIds), [99]);
});
