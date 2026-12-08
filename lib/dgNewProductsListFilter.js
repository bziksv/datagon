"use strict";

const MARKET_STATUSES = new Set(['new', 'not_added', 'in_progress', 'revision', 'review',
    'verified', 'added', 'not_cooperate', 'in_bundle', 'removed', 'transferred']);
const WIP = ['new', 'not_added', 'in_progress', 'revision', 'review'];

/** One status contract for SQL membership (before COUNT/LIMIT) and nested kit display. */
function marketplaceListFilter({ status = '', wipOnly = false, staleDays = 0 } = {}) {
    const explicit = MARKET_STATUSES.has(status) ? status : '';
    const statuses = explicit === 'verified' ? ['verified', 'added'] : explicit ? [explicit] :
        (wipOnly || staleDays > 0) ? WIP : null;
    const predicate = (column) => statuses
        ? `${column} IN (${statuses.map((s) => `'${s}'`).join(',')})`
        : `${column} NOT IN ('verified','added','removed')`;
    const matches = (value) => statuses ? statuses.includes(value) : !['verified', 'added', 'removed'].includes(value);
    const kitSql = predicate('np_kit.status');
    // A deleted parent must never reappear through one of its still-active kits.
    // Explicit removal view retains deleted parents, even kits-only parents with no kits.
    const ownSql = `(COALESCE(main_not_for_sale, 0) = 0 AND ${predicate('status')})`;
    const kitsSql = `EXISTS (SELECT 1 FROM dg_new_product_kits np_kit
        WHERE np_kit.parent_product_id = dg_new_products.id AND ${kitSql})`;
    const sql = explicit === 'removed'
        ? `(status = 'removed' OR ${kitsSql})`
        : `(status <> 'removed' AND (${ownSql} OR ${kitsSql}))`;
    return { sql, matchesKit: (kit) => matches(kit.status || 'new'),
        summary: { status: explicit, completed_statuses: ['verified', 'added'],
            exclude_completed: !explicit, status_scope: 'sale_parent_or_kits', pagination_unit: 'parent_group' } };
}

module.exports = { marketplaceListFilter };
