'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMatchSource: resolve, sourceIdentity, loadMatchSources, ensureMatchSourceIdentitySchema } = require('./matchSourceIdentity');
const match = { competitor_site_id: 7, competitor_sku: null, competitor_name: 'Old title' };
const price = (overrides = {}) => ({ id: 10, project_id: 7, page_id: 23, url: '/selected', product_name: 'Renamed', sku: null, price: 123, parsed_at: '2026-12-08', ...overrides });
test('SKU-null renamed page follows saved scoped identity', () => {
    const out = resolve({ ...match, competitor_page_id: 23 }, [price(), price({ project_id: 8, price: 999 })]);
    assert.equal(out.price.price, 123); assert.equal(out.url, '/selected');
});
test('same generic title on different pages is ambiguous without identity', () => {
    const prices = [price({ product_name: 'Old title' }), price({ page_id: 24, url: '/other', product_name: 'Old title' })];
    assert.equal(resolve(match, prices).reason, 'ambiguous_source');
    assert.equal(resolve({ ...match, competitor_page_id: 24 }, prices).url, '/other');
});
test('stable missing source never borrows another product price', () => {
    const out = resolve({ ...match, competitor_page_id: 99, competitor_source_url: '/original' }, [price({ product_name: 'Old title' })]);
    assert.equal(out.price, null); assert.equal(out.url, '/original'); assert.equal(out.reason, 'source_price_missing');
});
test('missing SKU never falls through by title', () => {
    assert.equal(resolve({ ...match, competitor_sku: 'X' }, [price({ product_name: 'Old title', sku: 'Y' })]).price, null);
});
test('legacy unique exact name source accepted, not fuzzy or slug', () => {
    assert.equal(resolve(match, [price({ product_name: 'Old title' })]).price.price, 123);
    assert.equal(resolve(match, [price({ url: '/old-title' })]).reason, 'source_missing_reselect_required');
});
test('alternatives are never selected-source evidence, even same title/SKU', () => {
    const m = { ...match, match_details: JSON.stringify({ cands: [{ name: 'Old title', sku: null, url: '/other' }] }) };
    assert.equal(sourceIdentity(m), null); assert.equal(resolve(m, [price()]).price, null);
});
test('explicit selected snapshot survives rename', () => {
    const m = { ...match, match_details: { selected: { name: 'Old title', sku: null, url: '/selected' } } };
    assert.equal(resolve(m, [price()]).price.price, 123);
});
test('exact historical witness follows latest renamed source and cannot borrow price', async () => {
    const calls = [];
    const db = { query: async (sql, params) => {
        calls.push([sql, params]);
        if (sql.includes('FROM pages')) return [[{ id: 23, project_id: 7, url: '/selected' }]];
        if (sql.includes('product_name =')) return [[price({ id: 1, product_name: 'Old title', price: 50 })]];
        return [[price(), price({ id: 11, page_id: 44, product_name: 'Old title', price: 999 })]];
    } };
    const result = (await loadMatchSources(db, [match])).get(match);
    assert.equal(result.price.price, 123); assert.equal(result.page_id, 23);
    assert.ok(calls.every(([sql]) => sql.startsWith('SELECT')));
});
test('additive migration is idempotent and concurrent callers share work', async () => {
    const calls = [];
    const db = { query: async (sql) => { calls.push(sql); return [[]]; } };
    await Promise.all([ensureMatchSourceIdentitySchema(db), ensureMatchSourceIdentitySchema(db)]);
    await ensureMatchSourceIdentitySchema(db);
    assert.equal(calls.filter((s) => s.startsWith('ALTER')).length, 2);
    assert.ok(calls.every((s) => !/UPDATE|DELETE|INSERT/.test(s)));
});

test('selected URL is project scoped and missing price stays null', () => {
    const m = { ...match, competitor_source_url: '/selected' };
    assert.equal(resolve(m, [price({ project_id: 8 })]).price, null);
    assert.equal(resolve(m, []).url, '/selected');
});
test('source deleted from prices still uses project-scoped page link only', () => {
    const m = { ...match, competitor_page_id: 23 };
    assert.equal(resolve(m, [], [{ id: 23, project_id: 7, url: '/page' }]).url, '/page');
    assert.equal(resolve(m, [], [{ id: 23, project_id: 8, url: '/wrong' }]).url, null);
});
test('migration failed attempt can be retried', async () => {
    let fail = true;
    const db = { query: async () => { if (fail) { fail = false; throw new Error('temporary'); } return [[{ exists: 1 }]]; } };
    await assert.rejects(ensureMatchSourceIdentitySchema(db), /temporary/);
    await ensureMatchSourceIdentitySchema(db);
});
test('generated matches inline scripts parse', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const html = fs.readFileSync(require('node:path').join(__dirname, '../public/matches.html'), 'utf8');
    for (const block of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        if (block[1].trim()) new vm.Script(block[1]);
    }
});
