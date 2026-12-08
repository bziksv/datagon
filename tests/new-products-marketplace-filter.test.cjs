"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { marketplaceListFilter } = require('../lib/dgNewProductsListFilter');
const realMarkets = require('../lib/dgNewProductsMarkets');

const products = [
    [1, 'not_added', 1], // context-only, all kits on review
    [2, 'verified', 0], [3, 'added', 0], [4, 'removed', 1],
    [5, 'not_added', 1], // kits-only without kits
    [6, 'not_added', 0], // sale parent's own status still counts
    [7, 'verified', 1], // mixed kits
    [8, 'review', 0], [9, 'not_added', 1], // removed kit only
    [12, 'not_added', 1], // only completed kits, parent must not keep group active
].map(([id, status, main_not_for_sale]) => ({ id, channel_num: id, status, main_not_for_sale,
    channel: 'marketplaces', priority: 'normal', title: `Product ${id}`, created_at: '2026-11-01' }));
products.push({ id: 10, channel_num: 10, channel: 'almamed', status: 'verified', priority: 'normal' });
products.push({ id: 11, channel_num: 11, channel: 'almamed', status: 'added', priority: 'normal' });
const kits = [
    [101, 1, 'review', 2], [102, 1, 'review', 1], [104, 4, 'review', 0],
    [107, 7, 'verified', 0], [108, 7, 'review', 1], [109, 7, 'removed', 2],
    [110, 9, 'removed', 0], [111, 7, 'added', 3], [112, 12, 'verified', 0],
].map(([id, parent_product_id, status, sort_order]) => ({ id, parent_product_id, status, sort_order }));

// Execute the actual production SQL in an isolated in-memory SQL engine, not a
// query-string mock returning handpicked rows. No project DB/config is used.
const python = `import json, sqlite3, sys
x=json.load(sys.stdin)
c=sqlite3.connect(':memory:'); c.row_factory=sqlite3.Row
c.create_function('FIELD', -1, lambda v,*xs: xs.index(v)+1 if v in xs else 0)
c.create_function('CURDATE', 0, lambda: '2026-12-08')
c.create_function('DATEDIFF', 2, lambda a,b: (__import__('datetime').date.fromisoformat(a)-__import__('datetime').date.fromisoformat(b)).days)
c.execute('CREATE TABLE dg_new_products (id INTEGER, channel_num INTEGER, status TEXT, main_not_for_sale INTEGER DEFAULT 0, channel TEXT, priority TEXT, title TEXT, created_at TEXT)')
c.execute('CREATE TABLE dg_new_product_kits (id INTEGER, parent_product_id INTEGER, status TEXT, sort_order INTEGER)')
for table, rows in [('dg_new_products',x['products']),('dg_new_product_kits',x['kits'])]:
 for r in rows:
  c.execute('INSERT INTO '+table+' ('+','.join(r)+') VALUES ('+','.join(['?']*len(r))+')',list(r.values()))
print(json.dumps([dict(r) for r in c.execute(x['sql'],x['params'])]))
`;
function sqlQuery(sql, params = []) {
    const flat = [];
    let i = 0;
    sql = sql.replace(/\?/g, () => {
        const p = params[i++];
        if (Array.isArray(p)) { flat.push(...p); return p.map(() => '?').join(','); }
        flat.push(p); return '?';
    });
    const out = spawnSync('python3', ['-c', python], { input: JSON.stringify({ products, kits, sql, params: flat }), encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr + '\n' + sql);
    return JSON.parse(out.stdout);
}
function routeHarness() {
    const filename = path.resolve(__dirname, '../routes/exportsNewProducts.js');
    const localRequire = createRequire(filename);
    const source = fs.readFileSync(filename, 'utf8').replaceAll('await ensureSchema(db);', '/* schema setup isolated from regression fixture */');
    const markets = { ...realMarkets };
    for (const name of ['attachCrossChannelLinks', 'attachPresenceBadges', 'stampAlmamedAddedAtFromPresence', 'backfillMissingMsEnrichLogs']) markets[name] = async () => {};
    const module = { exports: {} };
    vm.runInNewContext(source, { require: (id) => id === '../lib/dgNewProductsMarkets' ? markets : localRequire(id), module, console, setTimeout, clearTimeout, setInterval, clearInterval, Buffer, process }, { filename });
    const queries = [];
    const db = { query: async (sql, params) => {
        queries.push(sql);
        assert.match(sql.trim(), /^SELECT/i, 'list must not write to DB in fixture');
        return [sqlQuery(sql, params)];
    } };
    const router = module.exports(db, {}, {});
    async function call(route, query = {}, method = 'get') {
        const layer = router.stack.find((l) => l.route?.path === route && l.route.methods[method]);
        let code = 200, result;
        await layer.route.stack[0].handle({ query, body: {} }, { status(n) { code = n; return this; }, json(j) { result = j; } });
        assert.ok(result);
        return { code, result };
    }
    return { call, queries };
}

test('actual GET SQL: group matching, kits-only parent context and count before pagination', async () => {
    const h = routeHarness();
    const get = async (q) => {
        const { code, result } = await h.call('/', { channel: 'marketplaces', sort_by: 'id', sort_dir: 'asc', ...q });
        assert.equal(code, 200, result.error); return result;
    };
    let j = await get({ status: 'not_added' });
    assert.deepEqual(j.data.map((r) => r.id), [6]);
    j = await get({ status: 'review' });
    assert.deepEqual(j.data.map((r) => r.id), [1, 7, 8]);
    assert.deepEqual(j.data[0].kits.map((k) => k.id), [102, 101]);
    assert.deepEqual(j.data[1].kits.map((k) => k.id), [108]);
    j = await get({});
    assert.deepEqual(j.data.map((r) => r.id), [1, 6, 7, 8]);
    assert.equal(j.total, 4);
    assert.deepEqual(j.data.find((r) => r.id === 7).kits.map((k) => k.id), [108]);
    assert.equal(j.sync_script.revision, 2);
    assert.equal(j.applied_filters.pagination_unit, 'parent_group');
    j = await get({ limit: 1, offset: 1 });
    assert.equal(j.total, 4); assert.deepEqual(j.data.map((r) => r.id), [6]);
    j = await get({ status: 'verified' });
    assert.deepEqual(j.data.map((r) => r.id), [2, 3, 7, 12]);
    assert.deepEqual(j.data[2].kits.map((k) => k.id), [107, 111]);
    j = await get({ status: 'added' });
    assert.deepEqual(j.data.map((r) => r.id), [3, 7]);
    j = await get({ status: 'removed' });
    assert.deepEqual(j.data.map((r) => r.id), [4, 7, 9]);
    assert.deepEqual(j.data[0].kits, []);
    j = await get({ wip: '1' }); assert.deepEqual(j.data.map((r) => r.id), [1, 6, 7, 8]);
    j = await get({ status: 'verified', wip: '1' }); assert.equal(j.total, 4);
    j = await get({ status: 'invalid' }); assert.equal(j.total, 4);
    j = await get({ stale_days: '14' }); assert.deepEqual(j.data.map((r) => r.id), [1, 6, 7, 8]);
    j = await get({ search: 'id:5' }); assert.equal(j.total, 0); assert.equal(j.sync_script.revision, 2);
    j = await get({ limit: 1, offset: 1, sort_dir: 'desc' });
    assert.equal(j.total, 4); assert.deepEqual(j.data.map((r) => r.id), [7]);
});

test('Almamed retains verified/default and hide preset semantics', async () => {
    const h = routeHarness();
    const all = (await h.call('/', { channel: 'almamed', sort_by: 'id' })).result;
    assert.deepEqual(all.data.map((r) => r.id), [10, 11]);
    const hidden = (await h.call('/', { channel: 'almamed', exclude_verified: '1', sort_by: 'id' })).result;
    assert.deepEqual(hidden.data.map((r) => r.id), [11]);
    const explicit = (await h.call('/', { channel: 'almamed', status: 'verified', exclude_verified: '1' })).result;
    assert.deepEqual(explicit.data.map((r) => r.id), [10]);
});

test('retired endpoint never accesses DB even with dry_run', async () => {
    const h = routeHarness();
    for (const query of [{}, { dry_run: '1' }]) {
        const { code, result } = await h.call('/remove-placed', query, 'post');
        assert.equal(code, 410); assert.equal(result.removed, 0); assert.equal(result.code, 'FILTER_ONLY');
    }
    assert.equal(h.queries.length, 0);
    assert.equal(realMarkets.removePlacedMarkets, undefined);
});

test('SQL and nested kit predicates agree across every supported status', () => {
    for (const status of ['', 'new', 'review', 'not_added', 'in_progress', 'revision', 'verified', 'added', 'not_cooperate', 'in_bundle', 'transferred', 'removed', 'invalid']) {
        const f = marketplaceListFilter({ status });
        // Filtered nested kits are evaluated by the exact predicate used by real GET.
        for (const k of kits) {
            const rows = sqlQuery(`SELECT id FROM dg_new_products WHERE channel = 'marketplaces' AND ${f.sql}`);
            if (f.matchesKit(k) && products.find((p) => p.id === k.parent_product_id).status !== 'removed') {
                assert.ok(rows.some((r) => r.id === k.parent_product_id));
            }
        }
    }
});

test('marketplace button runs a filter commit with no POST or confirm; JS parses', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../static-html/vanilla/inners/exports-new-products.scripts.html'), 'utf8');
    for (const match of source.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
    const action = source.slice(source.indexOf('  function removePlaced()'), source.indexOf('  /** Альмамед: пресет фильтра'));
    assert.match(action, /commitFilters\(\)/);
    assert.doesNotMatch(action, /fetch\(|openNpConfirm\(/);
    assert.match(action, /applyAlmamedHidePlacedPreset\(\)/);
    assert.doesNotMatch(source, /fetch\("\/api\/exports\/new-products\/remove-placed/);
});


test('actual frontend action invokes filter commit; Almamed path stays independent', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../static-html/vanilla/inners/exports-new-products.scripts.html'), 'utf8');
    const action = source.slice(source.indexOf('  function removePlaced()'), source.indexOf('  /** Альмамед: пресет фильтра'));
    let commits = 0, almamed = 0;
    const select = { value: 'verified' };
    const context = { state: { channel: 'marketplaces' }, el: () => select,
        commitFilters: () => { commits++; assert.equal(select.value, ''); },
        applyAlmamedHidePlacedPreset: () => { almamed++; }, showLog: () => {} };
    vm.createContext(context); vm.runInContext(action + '; removePlaced();', context);
    assert.equal(commits, 1); assert.equal(almamed, 0);
    context.state.channel = 'almamed'; select.value = 'review';
    vm.runInContext('removePlaced();', context);
    assert.equal(commits, 1); assert.equal(almamed, 1); assert.equal(select.value, 'review');
});
