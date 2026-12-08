"use strict";
const NEW_PRODUCTS_SYNC_REVISIONS = Object.freeze([
    { revision: 1, version: '1.0.0', date: '2026-12-08', notes: 'Baseline: parent-only marketplace status selection and destructive remove-placed.' },
    { revision: 2, version: '1.0.1', date: '2026-12-08', notes: 'Non-destructive completed filter; kit-aware marketplace group selection before count/pagination; kits-only parents are context, not status matches.' },
]);
function getNewProductsSyncMeta() { return { id: 'new-products-queue', ...NEW_PRODUCTS_SYNC_REVISIONS.at(-1) }; }
module.exports = { NEW_PRODUCTS_SYNC_REVISIONS, getNewProductsSyncMeta };
