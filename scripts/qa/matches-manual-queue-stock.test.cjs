const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const backend = fs.readFileSync(path.join(root, 'routes/matches.js'), 'utf8');
const frontend = fs.readFileSync(path.join(root, 'static-html/vanilla/inners/matches.scripts.html'), 'utf8');
const context = vm.createContext({});
vm.runInContext(backend.slice(backend.indexOf('    function parseManualQueueFilters('), backend.indexOf('    /** @deprecated use buildManualQueueParts */')) +
  backend.slice(backend.indexOf('    function manualQueueFilterKey('), backend.indexOf('    function withMaxExecutionTime(')), context);
const parse = context.parseManualQueueFilters;
const parts = context.buildManualQueueParts;
const base = { my_site_id: 1 };
function select(filters) {
  const p = parts(parse(filters));
  const script = `import sqlite3,json,sys
q=json.load(sys.stdin)
db=sqlite3.connect(':memory:')
db.create_function('LOWER',1,lambda v: v.lower() if v is not None else None)
db.executescript("""
CREATE TABLE match_exclusion(id INT,my_site_id INT,my_product_id INT,source_product_match_id INT,competitor_site_id INT,reason TEXT);
CREATE TABLE my_products(id INT,site_id INT,cms_product_id TEXT,source_id TEXT,sku TEXT,name TEXT);
CREATE TABLE product_matches(id INT,my_sku TEXT,my_product_name TEXT);
CREATE TABLE ms_export(code TEXT UNIQUE,stock REAL,stock_position TEXT);
INSERT INTO ms_export VALUES ('CMS',0,'Да'),('SOURCE',12,'Нет'),('SKU',99,'yes'),('NULLSTOCK',NULL,NULL),('NEG',-1.5,'0'),('FRACTION',2.5,'other');
INSERT INTO my_products VALUES (1,1,'cms','SOURCE','SKU','zero priority'),(2,1,'absent','SOURCE','SKU','source priority'),(3,1,'NULLSTOCK','SOURCE','SKU','unknown priority'),(4,1,'missing','missing','missing','missing'),(5,1,'NEG',NULL,NULL,'negative'),(6,1,'FRACTION',NULL,NULL,'fraction');
INSERT INTO match_exclusion VALUES (1,1,1,NULL,9,'no_match'),(2,1,2,NULL,9,'rejected'),(3,1,3,NULL,9,'no_match'),(4,1,4,NULL,9,'no_match'),(5,1,5,NULL,9,'no_match'),(6,1,6,NULL,9,'no_match'),(7,1,NULL,7,9,'no_match');
INSERT INTO product_matches VALUES (7,'SKU','fallback');
""")
rows=db.execute('SELECT e.id '+q['sql']+' ORDER BY e.id LIMIT ? OFFSET ?',q['params']+[q['limit'],q['offset']]).fetchall()
total=db.execute('SELECT COUNT(*) '+q['sql'],q['params']).fetchone()[0]
print(json.dumps({'ids':[r[0] for r in rows],'total':total}))`;
  const r = spawnSync('python3', ['-c', script], { input: JSON.stringify({ sql: p.fromSql + p.whereSql, params: p.params, limit: filters.limit || 100, offset: filters.offset || 0 }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
test('range parsing honors zero, comma/space decimals, negatives and rejects unsafe input', () => {
  assert.equal(parse({ ...base, stock_max: 0 }).stockMax, 0);
  assert.equal(parse({ ...base, stock_min: '-1 000,5' }).stockMin, -1000.5);
  assert.equal(parse(base).stockMin, null);
  for (const stock_min of ['oops', '0 OR 1=1', 'Infinity', false]) assert.ok(parse({ ...base, stock_min }).stockError);
  assert.ok(parse({ ...base, stock_min: 2, stock_max: 1 }).stockError);
});
test('SQL filters before pagination/count and follows actual MS code priority, preserving unknown', () => {
  assert.deepEqual(select({ ...base, stock_min: 0, stock_max: 0 }), { ids: [1], total: 1 });
  assert.deepEqual(select({ ...base, stock_min: '-1,5', stock_max: '2,5', limit: 1, offset: 1 }), { ids: [5], total: 3 });
  assert.deepEqual(select({ ...base, stock_min: 10 }), { ids: [2, 7], total: 2 });
  assert.equal(select(base).total, 7);
  assert.deepEqual(select({ ...base, competitor_site_id: 9, exclusion_reason: 'rejected', search: 'source', stock_min: 10 }), { ids: [2], total: 1 });
  assert.notEqual(context.manualQueueFilterKey(parse(base)), context.manualQueueFilterKey(parse({ ...base, stock_min: 0 })));
});
test('position SQL uses explicit yes/no and preserves unknown at the first matching source', () => {
  assert.deepEqual(select({ ...base, stock_position: 'yes' }), { ids: [1, 7], total: 2 });
  assert.deepEqual(select({ ...base, stock_position: 'no' }), { ids: [2, 5], total: 2 });
  assert.deepEqual(select({ ...base, stock_position: 'yes', stock_max: 0 }), { ids: [1], total: 1 });
  assert.deepEqual(select({ ...base, stock_position: 'no', limit: 1, offset: 1 }), { ids: [5], total: 2 });
  assert.equal(select({ ...base, stock_position: '' }).total, 7);
  assert.notEqual(context.manualQueueFilterKey(parse(base)), context.manualQueueFilterKey(parse({ ...base, stock_position: 'no' })));
});
test('GET and both bulk endpoints share SQL filter builder and reject invalid ranges before DB work', () => {
  for (const route of ["router.get('/manual-queue'", "router.post('/manual-queue/return-to-auto'", "router.post('/manual-queue/archive-all'"]) {
    const start = backend.indexOf(route);
    const end = backend.indexOf('\n    });', start);
    const handler = backend.slice(start, end);
    assert.match(handler, /buildManualQueueParts\(filters\)/);
    assert.ok(handler.indexOf('if (filters.stockError)') < handler.indexOf('await ensureMatchLaneTables'));
    assert.match(handler, /\$\{fromSql\}[\s\S]*\$\{whereSql\}/);
    if (!route.includes('archive-all')) assert.match(handler, /LIMIT/);
  }
});
test('bulk scope uses last successful applied filters and ignores draft DOM values', () => {
  const state = { manualQueueSearch: 'applied', manualQueueReason: 'no_match', manualQueueStockMin: 0, manualQueueStockMax: 2.5, manualQueueStockPosition: 'no', manualQueueLoadedScope: null };
  const notices = [];
  let site = 1;
  const c = vm.createContext({ state, listSiteId: () => site, listCompetitorId: () => 9, window: { DatagonNotify: { toast: n => notices.push(n) } } });
  vm.runInContext(frontend.slice(frontend.indexOf('        function manualQueueScope('), frontend.indexOf('        var manualQueueAbortCtrl')), c);
  assert.equal(c.manualQueueBulkScope(), null);
  state.manualQueueLoadedScope = c.manualQueueScope();
  const captured = c.manualQueueBulkScope();
  assert.equal(captured.stock_min, 0);
  assert.equal(captured.stock_max, 2.5);
  assert.equal(captured.search, 'applied');
  assert.equal(captured.stock_position, 'no');
  state.manualQueueStockMin = 100;
  assert.equal(captured.stock_min, 0);
  assert.equal(c.manualQueueBulkScope(), null);
  state.manualQueueLoadedScope = c.manualQueueScope();
  site = 2;
  assert.equal(c.manualQueueBulkScope(), null);
  assert.equal((frontend.match(/Object\.assign\(\{ confirm: true \}, scope\)/g) || []).length, 2);
});
test('frontend accepts localized decimal bounds and preserves blanks', () => {
  const c = vm.createContext({ window: { DatagonFmt: { parseNumberInput: raw => Number(String(raw).replace(/\s/g, '').replace(',', '.')) } } });
  vm.runInContext(frontend.slice(frontend.indexOf('        function parseManualQueueStock('), frontend.indexOf('      function formatMsStockMetaHtml(')), c);
  assert.equal(c.parseManualQueueStock(''), null);
  assert.equal(c.parseManualQueueStock('0'), 0);
  assert.equal(c.parseManualQueueStock('-1 000,25'), -1000.25);
  assert.ok(Number.isNaN(c.parseManualQueueStock('12oops')));
});

test('bulk markets and normal archive submit confirmed loaded scope, not draft controls', async () => {
  for (const markets of [true, false]) {
    const scope = { my_site_id: 1, competitor_site_id: 9, search: 'applied', exclusion_reason: 'no_match', stock_min: 0, stock_max: 2.5, stock_position: 'no' };
    const calls = [];
    const el = { value: '', style: {}, className: '', textContent: '' };
    const state = {};
    const c = vm.createContext({ state, Promise, Date, JSON, Number, String, Object, Array,
      setInterval: () => 1, clearInterval: () => {},
      manualQueueBulkScope: () => ({ ...scope }), reasonLabelForUi: x => x,
      document: { getElementById: () => el },
      openArchiveAllConfirm: async (message, isMarkets) => { assert.ok(message.includes('складская позиция: Нет')); assert.equal(isMarkets, markets); return true; },
      loadManualQueue: () => {}, loadManualArchive: () => {},
      window: { DatagonFmt: { formatNumber: String, formatInteger: String }, DatagonNotify: { toast: () => {}, busyRun: (_, fn) => fn() } },
      fetch: async (url, opts) => {
        const body = JSON.parse(opts.body); calls.push({ url, body });
        return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, total: 3, to_update: 3, archived: body.dry_run ? 0 : 3, skipped: 0, duration_sec: 1 }) };
      }
    });
    vm.runInContext(frontend.slice(frontend.indexOf('          function queueBulkLog('), frontend.indexOf('          var bArchiveAll =')), c);
    await c.runArchiveAll(markets);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.dry_run, true);
    assert.equal(calls[1].body.confirm, true);
    assert.equal(calls[1].body.archive_kind, markets ? 'markets' : 'archive');
    for (const key of Object.keys(scope)) assert.equal(calls[1].body[key], scope[key]);
    assert.match(el.textContent, /перенесено 3/);
  }
});
test('bulk backend dry-run cannot write and normal bulk uses atomic row identity mutation', async () => {
  const start = backend.indexOf("    router.post('/manual-queue/archive-all'");
  const route = backend.slice(start, backend.indexOf('    function parseManualQueueRowIdentity', start));
  for (const dryRun of [true, false]) {
    let handler; const writes = []; const queries = [];
    const c = vm.createContext({ router: { post: (_, fn) => { handler = fn; } },
      parseManualQueueFilters: parse, normalizeArchiveKind: x => x === 'markets' ? 'markets' : 'archive',
      ensureMatchLaneTables: async () => {}, ensureMatchesPerfIndexes: async () => {},
      buildManualQueueParts: parts, withMaxExecutionTime: x => x, MANUAL_QUEUE_MAX_EXEC_MS: 15000,
      resolveActorDisplayName: async () => 'tester', manualQueueCountCache: new Map(),
      parseManualQueueRowIdentity: x => x,
      mutateManualQueueRow: async (identity, opts) => { writes.push({ identity, opts }); return { already_applied: false }; },
      db: { query: async sql => { queries.push(sql); return sql.includes('COUNT(*)') ? [[{ total: 1 }]] : [[{ id: 8, my_site_id: 1, competitor_site_id: 9, my_product_id: 12, mp_sku: 'X' }]]; } }
    });
    vm.runInContext(route, c);
    let response;
    await handler({ body: { ...base, competitor_site_id: 9, stock_position: 'no', stock_max: 0, archive_kind: 'markets', dry_run: dryRun, confirm: !dryRun } }, { json: x => { response = x; }, status() { return this; } });
    assert.equal(response.success, true);
    assert.equal(response.filters.stock_position, 'no');
    assert.equal(writes.length, dryRun ? 0 : 1);
    if (!dryRun) { assert.equal(writes[0].opts.archiveKind, 'markets'); assert.equal(writes[0].identity.my_product_id, 12); }
    assert.match(queries[0], /mq_cms.stock_position/);
  }
});
