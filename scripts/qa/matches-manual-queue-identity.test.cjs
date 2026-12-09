const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../../routes/matches.js'), 'utf8');
function harness({ queue = [{ id: 99, my_site_id: 1, competitor_site_id: 9, my_product_id: 27 }], archive = [], failDelete = false } = {}) {
  const calls = [], logs = [];
  let saved;
  const conn = {
    async beginTransaction() { saved = { queue: structuredClone(queue), archive: structuredClone(archive) }; calls.push('begin'); },
    async commit() { calls.push('commit'); },
    async rollback() { queue = saved.queue; archive = saved.archive; calls.push('rollback'); },
    release() { calls.push('release'); },
    async query(sql, args) {
      calls.push(sql);
      if (sql.includes('FROM my_products')) return [[{ id: 27 }]];
      if (sql.includes('FROM match_exclusion') && sql.includes('WHERE id =')) return [queue.filter(r => r.id === args[0])];
      const same = r => r.my_site_id === args[0] && r.competitor_site_id === args[1] && r.my_product_id === args[2];
      if (sql.includes('SELECT') && sql.includes('FROM match_exclusion')) return [queue.filter(same)];
      if (sql.includes('SELECT') && sql.includes('FROM match_manual_archive')) return [archive.filter(same)];
      if (sql.includes('INSERT INTO match_manual_archive')) { archive.push({ id: 7, my_site_id: args[0], competitor_site_id: args[1], my_product_id: args[2], note: args[5] }); return [{ affectedRows: 1 }]; }
      if (sql.includes('DELETE FROM match_exclusion')) { if (failDelete) throw Error('delete failed'); queue = queue.filter(r => !same(r)); return [{ affectedRows: 1 }]; }
      throw Error('Unexpected SQL: ' + sql);
    }
  };
  const context = vm.createContext({ db: { getConnection: async () => conn }, appendMatchProductLog: async (_, log) => logs.push(log) });
  const start = source.indexOf('    function parseManualQueueRowIdentity(');
  assert.notEqual(start, -1, 'stable identity helper exists');
  vm.runInContext(source.slice(start, source.indexOf("    router.delete('/manual-queue/:id'", start)), context);
  return { run: async (body, action = 'archive') => context.mutateManualQueueRow(context.parseManualQueueRowIdentity(body), { action, note: body.note, archiveKind: body.archive_kind || 'archive', actor: 'test' }), calls, logs, state: () => ({ queue, archive }) };
}
const tuple = { my_site_id: 1, competitor_site_id: 9, my_product_id: 27, exclusion_id: 12 };
test('stale exclusion ID resolves only exact tuple, removes recreated queue row atomically', async () => {
  const h = harness();
  const r = await h.run(tuple);
  assert.equal(r.already_applied, false);
  assert.equal(h.state().queue.length, 0);
  assert.equal(h.state().archive.length, 1);
  assert.ok(h.calls.includes('commit'));
  assert.ok(h.calls.some(q => q.includes('FROM my_products') && q.includes('FOR UPDATE')));
});
test('archive retry preserves original archive metadata and does not duplicate log', async () => {
  const h = harness();
  await h.run({ ...tuple, note: 'original' });
  assert.equal((await h.run({ ...tuple, note: 'retry' })).already_applied, true);
  assert.equal(h.state().archive[0].note, 'original');
  assert.equal(h.logs.length, 1);
});
test('no queue or archive is 404; never manufactures an archive from SKU', async () => {
  const h = harness({ queue: [] });
  await assert.rejects(h.run(tuple), e => e.status === 404);
  assert.equal(h.state().archive.length, 0);
});
test('partial tuple or mismatched live ID cannot mutate another row', async () => {
  const h = harness();
  await assert.rejects(h.run({ exclusion_id: 99, my_site_id: 1 }), e => e.status === 400);
  await assert.rejects(h.run({ ...tuple, exclusion_id: 99, competitor_site_id: 8 }), e => e.status === 409);
  assert.equal(h.state().queue.length, 1);
});
test('legacy valid ID works, missing ID alone remains 404', async () => {
  const h = harness();
  await assert.rejects(h.run({ exclusion_id: 12 }), e => e.status === 404);
  await h.run({ exclusion_id: 99 });
  assert.equal(h.state().archive.length, 1);
});
test('archive insertion rolls back if exclusion removal fails', async () => {
  const h = harness({ failDelete: true });
  await assert.rejects(h.run(tuple), /delete failed/);
  assert.equal(h.state().queue.length, 1);
  assert.equal(h.state().archive.length, 0);
  assert.ok(h.calls.includes('rollback'));
  assert.equal(h.calls.at(-1), 'release');
});
test('return to auto uses exact tuple and safely repeats without removing archive', async () => {
  const h = harness({ queue: [{ id: 99, my_site_id: 1, competitor_site_id: 9, my_product_id: 27 }, { id: 100, my_site_id: 1, competitor_site_id: 8, my_product_id: 27 }] });
  await h.run(tuple, 'return');
  assert.equal((await h.run(tuple, 'return')).already_applied, true);
  assert.equal(h.state().queue[0].competitor_site_id, 8);
  assert.equal(h.logs.length, 1);
});

test('archive retry clears a recreated exclusion without rewriting archive; other competitor remains', async () => {
  const h = harness({ archive: [{ id: 7, my_site_id: 1, competitor_site_id: 9, my_product_id: 27, note: 'saved', archive_kind: 'markets' }] });
  const r = await h.run(tuple);
  assert.equal(r.already_applied, true);
  assert.equal(r.archive_kind, 'markets');
  assert.equal(h.state().queue.length, 0);
  assert.equal(h.state().archive[0].note, 'saved');
  assert.equal(h.logs.length, 0);
});
test('return does not remove an already archived product', async () => {
  const h = harness({ queue: [], archive: [{ id: 7, my_site_id: 1, competitor_site_id: 9, my_product_id: 27 }] });
  assert.equal((await h.run(tuple, 'return')).already_applied, true);
  assert.equal(h.state().archive.length, 1);
});
