'use strict';
const ready = new WeakMap();
async function ensureMatchSourceIdentitySchema(db) {
    if (ready.has(db)) return ready.get(db);
    const task = (async () => {
        for (const [name, type] of [['competitor_page_id', 'INT NULL'], ['competitor_source_url', 'TEXT NULL']]) {
            const [cols] = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'product_matches' AND column_name = ?", [name]);
            if (!cols.length) {
                try { await db.query(`ALTER TABLE product_matches ADD COLUMN ${name} ${type}`); }
                catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') throw e; }
            }
        }
    })();
    ready.set(db, task);
    try { await task; } catch (e) { ready.delete(db); throw e; }
}
const text = (v) => String(v == null ? '' : v).trim();
function sourceIdentity(m) {
    if (Number(m.competitor_page_id) > 0 || text(m.competitor_source_url)) {
        return { page_id: Number(m.competitor_page_id) || null, url: text(m.competitor_source_url) || null };
    }
    // Only an actual snapshot of this exact selection is evidence; never infer from a slug.
    let details;
    try { details = typeof m.match_details === 'string' ? JSON.parse(m.match_details) : m.match_details; } catch (_) {}
    const witnesses = [details && details.selected].filter((c) =>
        c && text(c.name) === text(m.competitor_name) && text(c.sku) === text(m.competitor_sku) && text(c.url));
    const urls = new Set(witnesses.map((c) => text(c.url)));
    return urls.size === 1 ? { page_id: null, url: [...urls][0] } : null;
}
function resolveMatchSource(m, prices, pages = []) {
    const project = Number(m.competitor_site_id);
    const scoped = prices.filter((p) => Number(p.project_id) === project);
    const identity = sourceIdentity(m);
    let candidates;
    if (identity) {
        candidates = scoped.filter((p) => identity.page_id ? Number(p.page_id) === identity.page_id : text(p.url) === identity.url);
    } else {
        candidates = scoped.filter((p) => text(m.competitor_sku)
            ? text(p.sku) === text(m.competitor_sku) && (!text(m.competitor_name) || text(p.product_name) === text(m.competitor_name))
            : text(m.competitor_name) && text(p.product_name) === text(m.competitor_name));
        const keys = new Set(candidates.map((p) => Number(p.page_id) > 0 ? `p:${p.page_id}` : text(p.url) ? `u:${text(p.url)}` : `r:${p.id}`));
        if (keys.size !== 1) return { price: null, url: null, reason: keys.size ? 'ambiguous_source' : 'source_missing_reselect_required' };
    }
    candidates.sort((a, b) => (new Date(b.parsed_at).getTime() - new Date(a.parsed_at).getTime()) || Number(b.id) - Number(a.id));
    const price = candidates[0] || null;
    const page = identity && identity.page_id && pages.find((p) => Number(p.project_id) === project && Number(p.id) === identity.page_id);
    return { price, url: (price && price.url) || (page && page.url) || (identity && identity.url) || null,
        page_id: (price && price.page_id) || (page && page.id) || (identity && identity.page_id) || null,
        reason: price ? null : 'source_price_missing' };
}
async function loadMatchSources(db, matches) {
    const results = new Map();
    for (let start = 0; start < matches.length; start += 100) {
        const batch = matches.slice(start, start + 100);
        const params = [];
        const clauses = batch.map((m) => {
            const identity = sourceIdentity(m);
            params.push(m.competitor_site_id);
            if (identity && identity.page_id) { params.push(identity.page_id); return '(project_id = ? AND page_id = ?)'; }
            if (identity && identity.url) { params.push(identity.url); return '(project_id = ? AND url = ?)'; }
            if (text(m.competitor_sku)) { params.push(text(m.competitor_sku)); return '(project_id = ? AND sku = ?)'; }
            params.push(text(m.competitor_name)); return '(project_id = ? AND product_name = ?)';
        });
        const [prices] = await db.query(`SELECT id, project_id, page_id, sku, product_name, price, currency, url, parsed_at FROM prices WHERE ${clauses.join(' OR ')}`, params);
        const ids = batch.map(sourceIdentity).filter((i) => i && i.page_id).map((i) => i.page_id);
        const [pages] = ids.length ? await db.query(`SELECT id, project_id, url FROM pages WHERE id IN (${ids.map(() => '?').join(',')})`, ids) : [[]];
        // An exact historical name/SKU row witnesses a source, not the current price.
        // Follow that witnessed page/URL to its latest row, including renamed SKU-null pages.
        const witnessed = batch.map((m) => {
            if (sourceIdentity(m)) return m;
            const first = resolveMatchSource(m, prices, pages);
            return first.price ? { ...m, competitor_page_id: first.page_id, competitor_source_url: first.url } : m;
        });
        const follow = witnessed.filter((m, i) => m !== batch[i] && sourceIdentity(m));
        const extra = follow.length ? await loadMatchSources(db, follow) : new Map();
        batch.forEach((m, i) => results.set(m, witnessed[i] !== m && extra.has(witnessed[i])
            ? extra.get(witnessed[i]) : resolveMatchSource(m, prices, pages)));
    }
    return results;
}
module.exports = { ensureMatchSourceIdentitySchema, sourceIdentity, resolveMatchSource, loadMatchSources };
