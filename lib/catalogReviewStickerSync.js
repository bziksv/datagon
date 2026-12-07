"use strict";
// Serialize remote writes for a product, not local saves. Each run reloads DB state
// through the CMS synchronizer; no decision/flag snapshot is retained in the queue.
const tails = new Map();
function queueReviewStickerSync(db, row, options = {}) {
    const key = `${row.my_site_id}:${row.my_product_id}`;
    const run = options.run || (async () => {
        const [products] = await db.query('SELECT cms_product_id FROM my_products WHERE id = ? AND site_id = ? LIMIT 1', [row.my_product_id, row.my_site_id]);
        const cmsPid = Number(products[0]?.cms_product_id);
        if (!(cmsPid > 0)) return;
        const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ? LIMIT 1', [row.my_site_id]);
        if (String(sites[0]?.cms_type || '').toLowerCase() !== 'webasyst') return;
        const { syncMyProductStickersToCms } = require('./datagonMyProductStickersCmsSync');
        const result = await syncMyProductStickersToCms(db, { siteId: row.my_site_id, cmsProductIds: [cmsPid], featuresOnly: true });
        if (result && (result.success === false || result.sites_failed || result.errors?.length)) {
            throw new Error(result.errors?.map(e => e.error || e.message || String(e)).join('; ') || 'CMS sticker sync failed');
        }
        return result;
    });
    const task = (tails.get(key) || Promise.resolve()).then(() => new Promise(resolve => setImmediate(resolve))).then(run);
    // Attach a handler immediately: callers intentionally need not await background work.
    const settled = task.catch(error => {
        (options.log || console.error)(`[catalog-review] sticker sync failed product=${key}: ${error.message || error}`);
    }).finally(() => { if (tails.get(key) === settled) tails.delete(key); });
    tails.set(key, settled);
    return task;
}
module.exports = { queueReviewStickerSync };
