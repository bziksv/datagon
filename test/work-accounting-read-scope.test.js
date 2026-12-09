const test = require("node:test");
const assert = require("node:assert/strict");
const { getWorkAccountingReadScope } = require("../routes/work");

const keys = ["work-seo-projects", "work-context-projects", "work-seo-staff"];

test("accounting view scope is limited to the three explicitly visible pages", () => {
  const actor = { specialty_name: "Бухгалтерия", page_modes: Object.fromEntries(keys.map((k) => [k, "view"])) };
  for (const key of keys) assert.equal(getWorkAccountingReadScope(actor, key), true);
  assert.equal(getWorkAccountingReadScope(actor, "work-seo-passwords"), false);
  actor.page_modes[keys[1]] = "hidden";
  assert.equal(getWorkAccountingReadScope(actor, keys[1]), false);
});

test("other roles do not gain scope; full page mode still permits accounting reads", () => {
  assert.equal(getWorkAccountingReadScope({ specialty_name: "SEO", page_modes: Object.fromEntries(keys.map((k) => [k, "view"])) }, keys[0]), false);
  assert.equal(getWorkAccountingReadScope({ specialty_name: "Бухгалтерия", page_modes: Object.fromEntries(keys.map((k) => [k, "full"])) }, keys[0]), true);
});

// Router integration uses isolated dependency stubs: no live DB, schema migrations or settings writes.
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const express = require('express');
const registry = require('../lib/datagonPageRegistry');
function routerFor(db) {
  const filename = path.resolve(__dirname, '../routes/work.js');
  const m = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module: m, exports: m.exports, require: (id) => {
    if (id === '../lib/datagonWorkPrimeSchema') return { ensureWorkPrimeSchema: async () => {} };
    return require(id.startsWith('.') ? path.resolve(path.dirname(filename), id) : id);
  }, console, Date, Map, Set });
  return m.exports(db);
}
async function request(actor, url, method = 'GET') {
  const queries = [];
  const db = { query: async (sql, params) => {
    queries.push(sql);
    if (sql.includes('SELECT legacy_user_id FROM work_seo_staff')) return [[{ legacy_user_id: 10 }]];
    if (sql.includes('FROM work_seo_staff s')) return [[{legacy_user_id: 10, legacy_name: 'A'}, {legacy_user_id: 20, legacy_name: 'B'}]];
    if (sql.includes('FROM work_assignees') && !sql.includes('SELECT t.*')) return [[]];
    if (sql.includes('SELECT t.*') || sql.includes('SELECT * FROM work_')) {
      const rows = [{id: 1, name_project: 'A', legacy_user_id: 10, datagon_user_id: 1, status: 1, budget: 100, admin_pass: 'SECRET'}, {id: 2, name_project: 'B', legacy_user_id: 20, datagon_user_id: 2, status: 1, budget: 200, admin_pass: 'SECRET'}];
      return [sql.includes('t.id = ?') ? [rows[1]] : sql.includes('AND (') || sql.includes('AND t.datagon_user_id') ? [rows[0]] : rows];
    }
    if (sql.includes('SELECT t.status')) return [[{status: 1, budget: 100}, {status: 1, budget: 200}]];
    return [[]];
  }};
  const app = express();
  app.use((req, res, next) => {
    if (!actor) return res.sendStatus(401);
    req.datagonActor = actor;
    const a = registry.resolveApiPathAccess('/work' + req.path);
    if (a.pageKey == null) return next();
    const mode = registry.getApiPageModeForActor(actor, a.pageKey);
    if (mode === 'hidden' || (mode !== 'full' && !registry.isHttpReadMethod(req.method))) return res.sendStatus(403);
    next();
  });
  app.use(routerFor(db));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {method});
    const text = await res.text();
    return {status: res.status, body: text.startsWith('{') ? JSON.parse(text) : null, queries};
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
}
const accounting = {id: 1, username: 'accountant', specialty_name: 'Бухгалтерия', page_modes: Object.fromEntries(keys.map(k => [k, 'view']))};
test('accounting view reads all lists, masked other-row details and aggregate totals', async () => {
  for (const slug of ['seo-projects', 'context-projects', 'seo-staff']) {
    const list = await request(accounting, '/' + slug);
    assert.equal(list.status, 200); assert.equal(list.body.total, 2);
    assert.equal(list.body.see_all, true); assert.equal(list.body.scope, 'self');
    assert.equal(list.body.can_create, false);
    assert.equal(list.body.rows[0].admin_pass, '');
    const detail = await request(accounting, '/' + slug + '/2');
    assert.equal(detail.status, 200); assert.equal(detail.body.row.admin_pass, '');
  }
  const list = await request(accounting, '/seo-projects');
  assert.equal(list.body.summary.budget, 300);
  const staff = await request({...accounting, page_modes: {...accounting.page_modes, 'work-seo-projects': 'hidden', 'work-context-projects': 'hidden'}}, '/meta/staff');
  assert.equal(staff.status, 200); assert.equal(staff.body && staff.body.rows.length, 2, JSON.stringify(staff));
  assert.equal(staff.queries.some(q => q.includes('AND s.datagon_user_id')), false);
});
test('hidden and unauthenticated denied; unrelated roles remain own-scoped', async () => {
  assert.equal((await request(null, '/seo-projects')).status, 401);
  for (const slug of ['seo-projects', 'context-projects', 'seo-staff']) {
    assert.equal((await request({...accounting, page_modes: {}}, '/' + slug)).status, 403);
    const other = {...accounting, specialty_name: 'SEO-специалист'};
    assert.equal((await request(other, '/' + slug)).body.total, 1);
    assert.equal((await request(other, '/' + slug + '/2')).status, 403);
  }
});
test('view scope never grants mutations, reveal, payouts or password-table access', async () => {
  for (const slug of ['seo-projects', 'context-projects', 'seo-staff']) {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const r = await request(accounting, '/' + slug + (method === 'POST' ? '' : '/2'), method);
      assert.equal(r.status, 403); assert.equal(r.queries.length, 0);
    }
    assert.equal((await request(accounting, '/' + slug + '/2/reveal?field=admin_pass')).status, 403);
  }
  for (const url of ['/seo-payout-settings', '/seo-passwords', '/context-passwords', '/dev-passwords', '/services'])
    assert.equal((await request(accounting, url)).status, 403);
  assert.equal((await request(accounting, '/seo-payout-recalc', 'POST')).status, 403);
});
