"use strict";
const CATALOG_REVIEW_SYNC_REVISIONS = Object.freeze([
    { revision: 1, version: '1.0.0', date: '2026-12-07', notes: 'Authoritative decision sticker mapping; atomic local save, shared cache invalidation, serialized background features-only CMS writes.' },
]);
function getCatalogReviewSyncMeta() { return { id: 'catalog-review-stickers', ...CATALOG_REVIEW_SYNC_REVISIONS.at(-1) }; }
module.exports = { CATALOG_REVIEW_SYNC_REVISIONS, getCatalogReviewSyncMeta };
