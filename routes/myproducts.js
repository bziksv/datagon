const { ensureMatchSourceIdentitySchema, loadMatchSources } = require('../lib/matchSourceIdentity');
const mysql = require('mysql2/promise');
const express = require('express');
const axios = require('axios');
const router = express.Router();
const { attachBitrixUrlKeys } = require('../lib/datagonBitrixProductUrl');
const {
    getFxRates,
    updateFxRates,
    ensureFxAutoUpdater,
    snapshotFx,
} = require('../lib/datagonFxRates');
const {
    applyPriceToCms: applyPriceToCmsShared,
    clearBitrixStorefrontCache,
} = require('../lib/datagonCmsPriceWrite');
const { openCmsDbConnection } = require('../lib/datagonCmsDb');
const {
    ensureMyProductStickerColumns,
    ensureMyProductFieldLogTable,
    enrichRowsWithStickersAndMs,
    setMyProductStickers,
    listMyProductFieldLog,
    listMyProductFieldLogGlobal,
    listMyProductFieldLogActors,
    logMyProductFieldChange,
    STICKER_MANUAL_FIELDS,
    FIELD_LABELS,
    isSaleActive,
    as01,
} = require('../lib/datagonMyProductStickers');
const {
    isOwnMsStockBlockingCompetitor,
    applySiteWarehouseStockBySiteId,
} = require('../lib/datagonMyProductOwnStockPriceGuard');
const {
    listBuyVsCompetitorAlerts,
    rebuildBuyVsCompetitorAlerts,
} = require('../lib/datagonMyProductBuyVsCompetitor');
let myProductsPerfReady = false;
let myProductsSyncAuditReady = false;
let myProductsPriceHoldReady = false;
let myProductsSourceEnabledReady = false;
let myProductsPackColsReady = false;
const PRICE_HOLD_ALLOWED_DAYS = new Set([30, 60, 90, 180]);
const MY_PRODUCTS_CACHE_TTL_MS = 120000;
/** Stats раньше 15s — при каждой загрузке страницы снова били JOIN ms_export (~0.6s). */
const MY_PRODUCTS_STATS_CACHE_TTL_MS = 120000;
const { myProductsResponseCache, myProductsGapSetCache, myProductsStatsCache, invalidateMyProductsCaches } = require('../lib/datagonMyProductsCache');

/** Единый ключ кэша отбора по Δ — и для списка, и для bulk sync цен. */
function buildMyProductsGapSetKey(parts) {
    const p = parts || {};
    const stockMin = Number.isFinite(Number(p.stock_min)) ? Number(p.stock_min) : null;
    const stockMax = Number.isFinite(Number(p.stock_max)) ? Number(p.stock_max) : null;
    const r2min = p.gap_min_pct_2;
    const r2max = p.gap_max_pct_2;
    const hasR2 =
        r2min !== undefined &&
        r2min !== null &&
        r2min !== '' &&
        Number.isFinite(Number(r2min)) &&
        r2max !== undefined &&
        r2max !== null &&
        r2max !== '' &&
        Number.isFinite(Number(r2max));
    const currencyNorm = String(p.currency || 'all').trim().toUpperCase() || 'ALL';
    return JSON.stringify({
        site_id: p.site_id || 'all',
        status: p.status ?? 'all',
        source_enabled: p.source_enabled ?? 'all',
        search: String(p.search || ''),
        stock_min: stockMin,
        stock_max: stockMax,
        currency: currencyNorm === 'ALL' ? 'all' : currencyNorm,
        ms_linked: p.ms_linked != null ? p.ms_linked : 'all',
        match_audit: String(p.match_audit || 'all').toLowerCase(),
        price_hold: String(p.price_hold || 'all').toLowerCase(),
        gap_exclude_zero: String(p.gap_exclude_zero || '1') !== '0' ? '1' : '0',
        gap_competitor: String(p.gap_competitor || 'all'),
        gap_min_pct: Number(p.gap_min_pct),
        gap_max_pct: Number(p.gap_max_pct),
        gap_min_pct_2: hasR2 ? Number(r2min) : null,
        gap_max_pct_2: hasR2 ? Number(r2max) : null,
        usd_to_rub: Number(Number(p.usd_to_rub).toFixed(6)),
        eur_to_rub: Number(Number(p.eur_to_rub).toFixed(6))
    });
}

function formatMysqlDatetime(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return (
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
}

/** Активная заморозка цены: price_hold_until в будущем. */
function isPriceHoldActive(row) {
    if (!row || row.price_hold_until == null || row.price_hold_until === '') return false;
    const t = new Date(row.price_hold_until).getTime();
    return Number.isFinite(t) && t > Date.now();
}

/**
 * @returns {{ until: string, days: number|null } | { error: string }}
 */
function resolvePriceHoldUntil(body) {
    const b = body || {};
    if (b.hold_until != null && String(b.hold_until).trim() !== '') {
        const raw = String(b.hold_until).trim();
        let d;
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            d = new Date(`${raw}T23:59:59`);
        } else {
            d = new Date(raw);
        }
        if (!Number.isFinite(d.getTime())) {
            return { error: 'Некорректная hold_until' };
        }
        if (d.getTime() <= Date.now()) {
            return { error: 'hold_until должна быть в будущем' };
        }
        const maxMs = Date.now() + 366 * 86400000;
        if (d.getTime() > maxMs) {
            return { error: 'hold_until не более 366 дней вперёд' };
        }
        return { until: formatMysqlDatetime(d), days: null };
    }
    const days = Number(b.hold_days != null ? b.hold_days : 90);
    if (!PRICE_HOLD_ALLOWED_DAYS.has(days)) {
        return { error: 'hold_days: 30, 60, 90 или 180' };
    }
    const d = new Date(Date.now() + days * 86400000);
    return { until: formatMysqlDatetime(d), days };
}

function sqlPriceHoldWhere(priceHoldFilter) {
    const f = String(priceHoldFilter || 'all').toLowerCase();
    if (f === '1' || f === 'held' || f === 'yes') {
        return ' AND mp.price_hold_until IS NOT NULL AND mp.price_hold_until > NOW()';
    }
    if (f === '0' || f === 'free' || f === 'no') {
        return ' AND (mp.price_hold_until IS NULL OR mp.price_hold_until <= NOW())';
    }
    // Срок вышел: дата в прошлом, поля hold ещё не сброшены вручную — для повторной заморозки.
    if (f === 'expired' || f === 'was' || f === 'ended') {
        return ' AND mp.price_hold_until IS NOT NULL AND mp.price_hold_until <= NOW()';
    }
    // Активные, истекают в ближайшие 7 дней — заранее продлить / сменить цену.
    if (f === 'expiring' || f === 'soon') {
        return ` AND mp.price_hold_until IS NOT NULL
                 AND mp.price_hold_until > NOW()
                 AND mp.price_hold_until <= (NOW() + INTERVAL 7 DAY)`;
    }
    return '';
}

/** Пара Δ% (от/до). Пустая → null (диапазон не участвует). Иначе { min, max } с нормализацией. */
function parseGapPctRange(minRaw, maxRaw, fallbackMin, fallbackMax) {
    const parseOne = (v, fb) => {
        if (v === undefined || v === null || v === '') {
            return fb !== undefined ? fb : null;
        }
        const n = Number(String(v).replace(',', '.'));
        return Number.isFinite(n) ? n : fb !== undefined ? fb : null;
    };
    const a = parseOne(minRaw, fallbackMin);
    const b = parseOne(maxRaw, fallbackMax);
    if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) return null;
    return { min: Math.min(a, b), max: Math.max(a, b) };
}

function buildGapFilterCfg(opts) {
    const o = opts || {};
    const range1 = parseGapPctRange(o.gap_min_pct, o.gap_max_pct, -100, 100);
    const range2 = parseGapPctRange(o.gap_min_pct_2, o.gap_max_pct_2, null, null);
    const ranges = [];
    if (range1) ranges.push(range1);
    if (range2) ranges.push(range2);
    if (!ranges.length) ranges.push({ min: -100, max: 100 });
    return {
        competitor: String(o.gap_competitor || 'all'),
        excludeZero: o.gapExcludeZero !== false && String(o.gap_exclude_zero || '1') !== '0',
        ranges,
        minPct: ranges[0].min,
        maxPct: ranges[0].max,
        minPct2: range2 ? range2.min : null,
        maxPct2: range2 ? range2.max : null,
        hasRange2: !!range2,
        usdRate: o.usdRate,
        eurRate: o.eurRate
    };
}

function normalizeMsLinkKey(value) {
    return String(value ?? '').trim().toUpperCase();
}

/** SQL: строка ms_export совпадает с товаром по коду МойСклад =
 * cms_product_id (id карточки CMS) → иначе source_id → или sku.
 * Для Webasyst нельзя матчить только по source_id (= id SKU): число совпадает
 * с чужим кодом МС (например 27284 = «Якорь», а карточка отоскопа = 18622).
 */
function sqlMsExportMatchesProduct(msAlias = 'ms', mpAlias = 'mp') {
    return `(
        UPPER(TRIM(COALESCE(${msAlias}.code,''))) = UPPER(TRIM(COALESCE(NULLIF(TRIM(COALESCE(${mpAlias}.cms_product_id,'')), ''), ${mpAlias}.source_id)))
        OR (
            TRIM(COALESCE(${mpAlias}.sku,'')) <> ''
            AND UPPER(TRIM(COALESCE(${msAlias}.code,''))) = UPPER(TRIM(COALESCE(${mpAlias}.sku,'')))
        )
    )`;
}

/** JOIN-ы для связи my_products ↔ ms_export: код в ms_export уже upper+trim при синке — равенство по колонке даёт индекс. */
function sqlMyProductsMsExportJoins(mpAlias = 'mp') {
    return `
        LEFT JOIN ms_export ms_link_src ON ms_link_src.code = UPPER(TRIM(COALESCE(NULLIF(TRIM(COALESCE(${mpAlias}.cms_product_id,'')), ''), ${mpAlias}.source_id)))
        LEFT JOIN ms_export ms_link_sku ON TRIM(COALESCE(${mpAlias}.sku,'')) <> ''
            AND ms_link_sku.code = UPPER(TRIM(COALESCE(${mpAlias}.sku,'')))
    `;
}

function sqlMyProductsLinkedPredicate() {
    return '(ms_link_src.code IS NOT NULL OR ms_link_sku.code IS NOT NULL)';
}

/**
 * Набор id my_products, связанных с product_matches (по sku или по name).
 * Без коррелированного EXISTS по всей таблице my_products — тот путь давал ~100s на COUNT.
 */
function sqlMyProductsIdsMatchedBySkuOrName(extraPmWhereSql = '') {
    const extra = extraPmWhereSql ? ` AND (${extraPmWhereSql})` : '';
    return `
        SELECT mp2.id AS mp_id
        FROM product_matches pm
        INNER JOIN my_products mp2
          ON mp2.site_id = pm.my_site_id
         AND TRIM(COALESCE(pm.my_sku, '')) <> ''
         AND mp2.sku = pm.my_sku
        WHERE 1=1${extra}
        UNION
        SELECT mp2.id AS mp_id
        FROM product_matches pm
        INNER JOIN my_products mp2
          ON mp2.site_id = pm.my_site_id
         AND mp2.name = pm.my_product_name
        WHERE 1=1${extra}
    `;
}

/** JOIN / WHERE для match_audit (confirmed|unlinked|none). Пустая строка — без фильтра. */
function sqlMatchAuditJoinAndWhere(matchAuditFilter) {
    const mode = String(matchAuditFilter || 'all').toLowerCase();
    if (mode === 'confirmed') {
        return {
            joinSql: `INNER JOIN (${sqlMyProductsIdsMatchedBySkuOrName(`pm.status = 'confirmed'`)}) dg_ma ON dg_ma.mp_id = mp.id`,
            whereSql: ''
        };
    }
    if (mode === 'unlinked') {
        return {
            joinSql: `INNER JOIN (${sqlMyProductsIdsMatchedBySkuOrName(
                `pm.unlinked_at IS NOT NULL AND (pm.confirmed_at IS NULL OR pm.unlinked_at >= pm.confirmed_at)`
            )}) dg_ma ON dg_ma.mp_id = mp.id`,
            whereSql: ''
        };
    }
    if (mode === 'none') {
        return {
            joinSql: `LEFT JOIN (${sqlMyProductsIdsMatchedBySkuOrName('')}) dg_ma ON dg_ma.mp_id = mp.id`,
            whereSql: ' AND dg_ma.mp_id IS NULL'
        };
    }
    return { joinSql: '', whereSql: '' };
}


/** Кандидаты для фильтра Δ: confirmed Dealmed/Medkompleks. OR по sku|name разбит на UNION — иначе MySQL не использует индексы и зависает на минуты. */
function sqlGapEligibleJoin(gapCompetitor) {
    const comp = String(gapCompetitor || 'all').toLowerCase();
    let namePred = `(
                LOWER(p.name) LIKE '%деалмед%'
                OR LOWER(p.name) LIKE '%dealmed%'
                OR LOWER(p.name) LIKE '%медкомплекс%'
                OR LOWER(p.name) LIKE '%medkompleks%'
            )`;
    if (comp === 'dealmed') {
        namePred = `(LOWER(p.name) LIKE '%деалмед%' OR LOWER(p.name) LIKE '%dealmed%')`;
    } else if (comp === 'medkompleks') {
        namePred = `(LOWER(p.name) LIKE '%медкомплекс%' OR LOWER(p.name) LIKE '%medkompleks%')`;
    }
    return `
        INNER JOIN (
            SELECT mp2.id AS mp_id
            FROM product_matches pm
            INNER JOIN projects p ON p.id = pm.competitor_site_id
            INNER JOIN my_products mp2
              ON mp2.site_id = pm.my_site_id AND mp2.sku = pm.my_sku
            WHERE pm.status = 'confirmed'
              AND TRIM(COALESCE(pm.my_sku, '')) <> ''
              AND ${namePred}
            UNION
            SELECT mp2.id AS mp_id
            FROM product_matches pm
            INNER JOIN projects p ON p.id = pm.competitor_site_id
            INNER JOIN my_products mp2
              ON mp2.site_id = pm.my_site_id AND mp2.name = pm.my_product_name
            WHERE pm.status = 'confirmed'
              AND TRIM(COALESCE(pm.my_sku, '')) = ''
              AND ${namePred}
        ) dg_gap ON dg_gap.mp_id = mp.id
    `;
}

const GAP_LIST_ENRICH_CHUNK = 600;

/** Контролы фонового sync цен — заполняются при первом вызове фабрики роутера. */
let _priceCompSyncControls = null;

function myProductsRouterFactory(db, settings) {
    if (!db) {
        console.error('[myproducts] CRITICAL: DB connection is undefined!');
        return router;
    }

    ensureFxAutoUpdater();

    async function ensureMyProductsPerfIndexes() {
        if (myProductsPerfReady) return;
        const checks = [
            {
                table: 'product_matches',
                name: 'idx_pm_my_site_status_sku',
                ddl: 'CREATE INDEX idx_pm_my_site_status_sku ON product_matches (my_site_id, status, my_sku)'
            },
            {
                table: 'product_matches',
                name: 'idx_pm_my_site_name',
                ddl: 'CREATE INDEX idx_pm_my_site_name ON product_matches (my_site_id, my_product_name(191))'
            },
            {
                table: 'prices',
                name: 'idx_prices_project_sku_parsed',
                ddl: 'CREATE INDEX idx_prices_project_sku_parsed ON prices (project_id, sku, parsed_at)'
            },
            {
                table: 'prices',
                name: 'idx_prices_project_name_parsed',
                ddl: 'CREATE INDEX idx_prices_project_name_parsed ON prices (project_id, product_name(191), parsed_at)'
            },
            {
                table: 'my_products',
                name: 'idx_my_products_site_active_updated',
                ddl: 'CREATE INDEX idx_my_products_site_active_updated ON my_products (site_id, is_active, updated_at)'
            }
        ];
        for (const idx of checks) {
            try {
                const [rows] = await db.query(
                    `SELECT 1
                     FROM information_schema.statistics
                     WHERE table_schema = DATABASE()
                       AND table_name = ?
                       AND index_name = ?
                     LIMIT 1`,
                    [idx.table, idx.name]
                );
                if (!rows.length) await db.query(idx.ddl);
            } catch (_) {}
        }
        myProductsPerfReady = true;
    }

    async function ensureMyProductsSyncAuditColumns() {
        if (myProductsSyncAuditReady) return;
        const columns = [
            { name: 'comp_sync_by', ddl: 'ALTER TABLE my_products ADD COLUMN comp_sync_by VARCHAR(255) NULL' },
            { name: 'comp_sync_at', ddl: 'ALTER TABLE my_products ADD COLUMN comp_sync_at DATETIME NULL' },
            { name: 'comp_sync_note', ddl: 'ALTER TABLE my_products ADD COLUMN comp_sync_note VARCHAR(255) NULL' }
        ];
        for (const col of columns) {
            try {
                const [rows] = await db.query(
                    `SELECT 1
                     FROM information_schema.columns
                     WHERE table_schema = DATABASE()
                       AND table_name = 'my_products'
                       AND column_name = ?
                     LIMIT 1`,
                    [col.name]
                );
                if (!rows.length) await db.query(col.ddl);
            } catch (_) {}
        }
        myProductsSyncAuditReady = true;
    }

    async function ensureMyProductsPriceHoldColumns() {
        if (myProductsPriceHoldReady) return;
        const columns = [
            { name: 'price_hold_until', ddl: 'ALTER TABLE my_products ADD COLUMN price_hold_until DATETIME NULL' },
            { name: 'price_hold_by', ddl: 'ALTER TABLE my_products ADD COLUMN price_hold_by VARCHAR(255) NULL' },
            { name: 'price_hold_note', ddl: 'ALTER TABLE my_products ADD COLUMN price_hold_note VARCHAR(255) NULL' }
        ];
        for (const col of columns) {
            try {
                const [rows] = await db.query(
                    `SELECT 1
                     FROM information_schema.columns
                     WHERE table_schema = DATABASE()
                       AND table_name = 'my_products'
                       AND column_name = ?
                     LIMIT 1`,
                    [col.name]
                );
                if (!rows.length) await db.query(col.ddl);
            } catch (_) {}
        }
        try {
            const [idx] = await db.query(
                `SELECT 1
                 FROM information_schema.statistics
                 WHERE table_schema = DATABASE()
                   AND table_name = 'my_products'
                   AND index_name = 'idx_my_products_price_hold_until'
                 LIMIT 1`
            );
            if (!idx.length) {
                await db.query(
                    'CREATE INDEX idx_my_products_price_hold_until ON my_products (price_hold_until)'
                );
            }
        } catch (_) {}
        myProductsPriceHoldReady = true;
    }

    async function loadMyProductBySiteKey(siteIdNum, sourceId, sku) {
        let rows;
        if (sourceId) {
            [rows] = await db.query(
                'SELECT * FROM my_products WHERE site_id = ? AND source_id = ? LIMIT 1',
                [siteIdNum, String(sourceId)]
            );
        } else {
            [rows] = await db.query(
                'SELECT * FROM my_products WHERE site_id = ? AND sku = ? LIMIT 1',
                [siteIdNum, sku]
            );
        }
        return rows && rows[0] ? rows[0] : null;
    }

    async function ensureMyProductsSourceEnabledColumn() {
        if (myProductsSourceEnabledReady) return;
        const [rows] = await db.query(
            `SELECT 1
             FROM information_schema.columns
             WHERE table_schema = DATABASE()
               AND table_name = 'my_products'
               AND column_name = 'source_enabled'
             LIMIT 1`
        );
        if (!rows.length) {
            await db.query('ALTER TABLE my_products ADD COLUMN source_enabled TINYINT(1) NOT NULL DEFAULT 1');
        }
        myProductsSourceEnabledReady = true;
    }

    let myProductsCmsProductIdReady = false;
    async function ensureMyProductsCmsProductIdColumn() {
        if (myProductsCmsProductIdReady) return;
        const [rows] = await db.query(
            `SELECT 1
             FROM information_schema.columns
             WHERE table_schema = DATABASE()
               AND table_name = 'my_products'
               AND column_name = 'cms_product_id'
             LIMIT 1`
        );
        if (!rows.length) {
            await db.query('ALTER TABLE my_products ADD COLUMN cms_product_id VARCHAR(255) NULL');
            try {
                await db.query('CREATE INDEX idx_my_products_cms_product_id ON my_products (site_id, cms_product_id)');
            } catch (_) {}
        }
        myProductsCmsProductIdReady = true;
    }

    function resolveActorName(req) {
        const actor = req.datagonActor;
        const fromSession = actor && String(actor.username || '').trim();
        if (fromSession) return fromSession;
        const direct = String(req.headers['x-auth-username'] || '').trim();
        if (direct) return direct;
        return 'unknown';
    }

    async function resolveActorDisplayName(username) {
        const login = String(username || '').trim();
        if (!login) return 'unknown';
        try {
            const [rows] = await db.query(
                `SELECT COALESCE(NULLIF(full_name, ''), username) AS display_name
                 FROM users
                 WHERE username = ?
                 LIMIT 1`,
                [login]
            );
            return String(rows?.[0]?.display_name || login);
        } catch (_) {
            return login;
        }
    }

    function fromRub(rubValue, targetCurrency, usdRate, eurRate) {
        const n = Number(rubValue);
        if (!Number.isFinite(n)) return null;
        const cur = String(targetCurrency || 'RUB').trim().toUpperCase();
        if (cur === 'RUB' || cur === 'RUR' || cur === '₽') return n;
        if (cur === 'USD' || cur === '$') return n / Math.max(0.0001, Number(usdRate || 90));
        if (cur === 'EUR' || cur === '€') return n / Math.max(0.0001, Number(eurRate || 100));
        return n;
    }

    /**
     * Дублирует логику shopCurrencyModel::recalcProductPrimaryPrices, но для одного товара.
     * Без этого витрина продолжает показывать старые цены: списки и фильтры читают
     * shop_product.price / min_price / max_price и shop_product_skus.primary_price (в основной валюте),
     * а не только sku.price (в валюте товара).
     * @see https://developers.webasyst.ru/apps/shop-script/product-model
     */
    async function recalcWebasystProductPrimaryPrices(conn, siteCfg, productId) {
        const pid = Number(productId);
        if (!Number.isFinite(pid) || pid <= 0) return;
        const pTable = siteCfg.table_products;
        const sTable = siteCfg.wa_table_skus;
        try {
            const [curRows] = await conn.query(
                `SELECT 1 AS ok
                 FROM information_schema.tables
                 WHERE table_schema = DATABASE()
                   AND table_name = 'shop_currency'
                 LIMIT 1`
            );
            if (!curRows?.length) return;

            await conn.query(
                `UPDATE ${pTable} p
                 JOIN (
                     SELECT p2.id, MIN(ps.price) AS min_price, MAX(ps.price) AS max_price
                     FROM ${pTable} p2
                     JOIN ${sTable} ps ON ps.product_id = p2.id
                     WHERE p2.id = ?
                     GROUP BY p2.id
                 ) r ON p.id = r.id
                 JOIN shop_currency c ON c.code = p.currency
                 SET p.min_price = r.min_price * c.rate, p.max_price = r.max_price * c.rate
                 WHERE p.id = ?`,
                [pid, pid]
            );

            await conn.query(
                `UPDATE ${pTable} p
                 JOIN ${sTable} ps ON ps.product_id = p.id AND ps.id = p.sku_id
                 JOIN shop_currency c ON c.code = p.currency
                 SET p.price = ps.price * c.rate
                 WHERE p.id = ?`,
                [pid]
            );

            await conn.query(
                `UPDATE ${pTable} p
                 JOIN ${sTable} ps ON p.id = ps.product_id
                 JOIN shop_currency c ON c.code = p.currency
                 SET ps.primary_price = ps.price * c.rate
                 WHERE p.id = ?`,
                [pid]
            );
        } catch (e) {
            console.error('[myproducts] recalcWebasystProductPrimaryPrices failed:', e.message || e);
        }
    }

    async function touchWebasystProductAfterPriceUpdate(conn, siteCfg, sku) {
        const [skuRows] = await conn.query(
            `SELECT product_id
             FROM ${siteCfg.wa_table_skus}
             WHERE ${siteCfg.wa_field_sku_val} = ?
             LIMIT 1`,
            [sku]
        );
        if (!skuRows.length || !skuRows[0].product_id) return;
        const productId = Number(skuRows[0].product_id);
        if (!Number.isFinite(productId) || productId <= 0) return;

        const [skuColsRows] = await conn.query(`SHOW COLUMNS FROM ${siteCfg.wa_table_skus}`);
        const skuCols = new Set((skuColsRows || []).map((r) => String(r.Field || '').toLowerCase()));
        const skuSets = [];
        if (skuCols.has('update_datetime')) skuSets.push('update_datetime = NOW()');
        if (skuCols.has('edit_datetime')) skuSets.push('edit_datetime = NOW()');
        if (skuSets.length) {
            await conn.query(
                `UPDATE ${siteCfg.wa_table_skus}
                 SET ${skuSets.join(', ')}
                 WHERE ${siteCfg.wa_field_sku_val} = ?
                 LIMIT 1`,
                [sku]
            );
        }

        const [prodColsRows] = await conn.query(`SHOW COLUMNS FROM ${siteCfg.table_products}`);
        const cols = new Set((prodColsRows || []).map((r) => String(r.Field || '').toLowerCase()));

        const sets = [];
        const params = [];
        // Важно: не трогаем ценовые поля в shop_product (price/min_price/max_price),
        // т.к. для мультивалюты Webasyst они могут интерпретироваться в базовой валюте витрины.
        // Обновляем только служебные timestamp-поля, чтобы "пнуть" пересборку/кэш.
        if (cols.has('edit_datetime')) sets.push('edit_datetime = NOW()');
        if (cols.has('update_datetime')) sets.push('update_datetime = NOW()');
        if (cols.has('edit_date')) sets.push('edit_date = NOW()');

        if (!sets.length) return;
        await conn.query(
            `UPDATE ${siteCfg.table_products}
             SET ${sets.join(', ')}
             WHERE id = ?
             LIMIT 1`,
            [...params, productId]
        );
    }

    router.use((req, res, next) => {
        const t0 = Date.now();
        res.on('finish', () => {
            const ms = Date.now() - t0;
            if (ms >= 1500) {
                console.warn(`[my-products] slow ${req.method} ${req.originalUrl.slice(0, 220)} → ${res.statusCode} ${ms}ms`);
            }
        });
        next();
    });

    router.get('/fx-rates', async (req, res) => {
        const force = String(req.query.force || '0') === '1';
        const fx = await getFxRates({ force });
        return res.json({
            success: true,
            usd_to_rub: Number(fx.usd_to_rub || 90),
            eur_to_rub: Number(fx.eur_to_rub || 100),
            updated_at: fx.updated_at,
            source: fx.source || 'fallback',
            cbr_date: fx.cbr_date || null
        });
    });

    /**
     * Справочник сайтов для фильтра «Сайт» на /my-products.html.
     * Под правом страницы my-products (не требует доступ к /my-sites).
     * Без db_pass и прочих секретов.
     */
    router.get('/sites', async (req, res) => {
        try {
            const [rows] = await db.query(
                `SELECT id, name, domain, cms_type
                 FROM my_sites
                 ORDER BY name ASC, id ASC`
            );
            return res.json({
                success: true,
                items: (rows || []).map((r) => ({
                    id: Number(r.id),
                    name: r.name != null ? String(r.name) : '',
                    domain: r.domain != null ? String(r.domain) : '',
                    cms_type: r.cms_type != null ? String(r.cms_type) : '',
                })),
            });
        } catch (e) {
            console.error('Error my-products/sites:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    // 1. Список товаров (с поиском и фильтрами)
    router.get('/', async (req, res) => {
        try {
            const {
                site_id,
                status,
                source_enabled,
                search,
                limit,
                offset,
                stock_min,
                stock_max,
                currency = 'all',
                ms_linked = 'all',
                sort_by = 'id',
                sort_dir = 'desc',
                gap_filter_enabled = '0',
                gap_exclude_zero = '1',
                gap_competitor = 'all',
                match_audit = 'all',
                price_hold = 'all',
                gap_min_pct,
                gap_max_pct,
                gap_min_pct_2,
                gap_max_pct_2,
                usd_to_rub,
                eur_to_rub
            } = req.query;
            const currencyNorm = String(currency || 'all').trim().toUpperCase();
            const parseFlexible = (v, fallback) => {
                if (v === undefined || v === null || v === '') return fallback;
                const n = Number(String(v).replace(',', '.'));
                return Number.isFinite(n) ? n : fallback;
            };
            const l = parseInt(limit) || (settings.default_limit || 100);
            const o = parseInt(offset) || 0;
            const sortFieldMap = {
                id: 'COALESCE(mp.cms_product_id, mp.source_id)',
                site: 'mp.site_id',
                sku: 'mp.sku',
                name: 'mp.name',
                price: 'mp.price',
                price_hold: 'mp.price_hold_until',
                hold_until: 'mp.price_hold_until',
                currency: 'mp.currency',
                stock: 'mp.stock',
                sticker_ms_stock: 'COALESCE(ms_link_src.stock, ms_link_sku.stock)',
                status: 'mp.is_active',
                updated: 'mp.updated_at'
            };
            const sortField = sortFieldMap[String(sort_by || '').toLowerCase()] || 'mp.id';
            const sortDirection = String(sort_dir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
            const customCompetitorSort = String(sort_by || '').toLowerCase();
            const matchAuditFilter = String(match_audit || 'all').toLowerCase();
            const isGapFilterEnabled = String(gap_filter_enabled || '0') === '1';
            const gapExcludeZero = String(gap_exclude_zero || '1') !== '0';
            const isCustomCompetitorSort = customCompetitorSort === 'dealmed_price' || customCompetitorSort === 'medkompleks_price';
            const needsPostFilter = isGapFilterEnabled || isCustomCompetitorSort;
            const fxSnap = snapshotFx();
            const usdRate = Math.max(0.0001, parseFlexible(usd_to_rub, Number(fxSnap.usd_to_rub || 90)));
            const eurRate = Math.max(0.0001, parseFlexible(eur_to_rub, Number(fxSnap.eur_to_rub || 100)));
            const gapMin = parseFlexible(gap_min_pct, -100);
            const gapMax = parseFlexible(gap_max_pct, 100);
            const gapRange2 = parseGapPctRange(gap_min_pct_2, gap_max_pct_2, null, null);
            const cacheKeyObj = {
                site_id: site_id || 'all',
                status: status ?? 'all',
                source_enabled: source_enabled ?? 'all',
                search: String(search || ''),
                stock_min: Number.isFinite(Number(stock_min)) ? Number(stock_min) : null,
                stock_max: Number.isFinite(Number(stock_max)) ? Number(stock_max) : null,
                currency: !currencyNorm || currencyNorm === 'ALL' ? 'all' : currencyNorm,
                limit: l,
                offset: o,
                ms_linked,
                sort_by,
                sort_dir,
                gap_filter_enabled,
                gap_exclude_zero: gapExcludeZero ? '1' : '0',
                gap_competitor,
                match_audit,
                price_hold,
                gap_min_pct: Number.isFinite(Number(gap_min_pct)) ? Number(gap_min_pct) : null,
                gap_max_pct: Number.isFinite(Number(gap_max_pct)) ? Number(gap_max_pct) : null,
                gap_min_pct_2: gapRange2 ? gapRange2.min : null,
                gap_max_pct_2: gapRange2 ? gapRange2.max : null,
                usd_to_rub: Number(usdRate.toFixed(6)),
                eur_to_rub: Number(eurRate.toFixed(6))
            };
            const cacheKey = JSON.stringify(cacheKeyObj);
            const cached = myProductsResponseCache.get(cacheKey);
            if (cached && (Date.now() - cached.ts) < MY_PRODUCTS_CACHE_TTL_MS) {
                return res.json({
                    ...cached.payload,
                    cache: {
                        source: 'cache',
                        age_ms: Date.now() - cached.ts,
                        ttl_ms: MY_PRODUCTS_CACHE_TTL_MS
                    }
                });
            }

            await ensureMyProductsPerfIndexes();
            await ensureMyProductsCmsProductIdColumn();
            await ensureMyProductsPriceHoldColumns();
            await ensureMyProductStickerColumns(db);
            await ensureMyProductFieldLogTable(db);

            const matchAuditSql = sqlMatchAuditJoinAndWhere(matchAuditFilter);
            const priceHoldSql = sqlPriceHoldWhere(price_hold);
            const sortByNorm = String(sort_by || '').toLowerCase();
            // JOIN ms_export (~0.6s на site_id=2) нужен только для фильтра «связь с МС»
            // или сортировки по остатку МС. Раньше JOIN + ORDER BY sticker-bucket
            // висели на каждом sort_by=id и удваивали нагрузку вместе с COUNT/stats.
            const needsMsJoin =
                ms_linked === '1' ||
                ms_linked === '0' ||
                sortByNorm === 'sticker_ms_stock';
            const msJoins = needsMsJoin ? sqlMyProductsMsExportJoins('mp') : '';
            const stockSelect = needsMsJoin
                ? ', COALESCE(ms_link_src.stock, ms_link_sku.stock) AS sticker_ms_stock_sql'
                : '';
            const gapJoinSql = isGapFilterEnabled ? sqlGapEligibleJoin(gap_competitor) : '';
            let q = `
                SELECT 
                    mp.*
                    ${stockSelect}
                FROM my_products mp
                ${msJoins}
                ${matchAuditSql.joinSql}
                ${gapJoinSql}
                WHERE 1=1
                ${matchAuditSql.whereSql}
                ${priceHoldSql}
            `;
            // COUNT без ms_export, если фильтр ms_linked не активен (join не влияет на число строк).
            const countNeedsMsJoin = ms_linked === '1' || ms_linked === '0';
            const countMsJoins = countNeedsMsJoin ? sqlMyProductsMsExportJoins('mp') : '';
            let qc = `SELECT COUNT(*) as total FROM my_products mp ${countMsJoins} ${matchAuditSql.joinSql}${gapJoinSql} WHERE 1=1${matchAuditSql.whereSql}${priceHoldSql}`;
            let p = [], pc = [];

            if (site_id && site_id !== 'all') { 
                q += ' AND mp.site_id = ?'; qc += ' AND mp.site_id = ?'; 
                p.push(site_id); pc.push(site_id); 
            }
            if (status !== undefined && status !== 'all') { 
                q += ' AND mp.is_active = ?'; qc += ' AND mp.is_active = ?'; 
                p.push(status); pc.push(status); 
            }
            if (source_enabled !== undefined && source_enabled !== 'all') {
                q += ' AND COALESCE(mp.source_enabled, 1) = ?';
                qc += ' AND COALESCE(mp.source_enabled, 1) = ?';
                p.push(source_enabled);
                pc.push(source_enabled);
            }
            if (currencyNorm && currencyNorm !== 'ALL') {
                q += ' AND UPPER(TRIM(COALESCE(mp.currency, \'\'))) = ?';
                qc += ' AND UPPER(TRIM(COALESCE(mp.currency, \'\'))) = ?';
                p.push(currencyNorm);
                pc.push(currencyNorm);
            }

            if (search) {
                const rawTokens = String(search).trim().split(/\s+/).filter(Boolean).slice(0, 8);
                const tokens = rawTokens.length ? rawTokens : [String(search).trim()];
                for (const token of tokens) {
                    const like = `%${token}%`;
                    if (!isNaN(token)) {
                        q += ' AND (mp.source_id = ? OR mp.cms_product_id = ? OR mp.sku LIKE ? OR mp.name LIKE ?)';
                        qc += ' AND (mp.source_id = ? OR mp.cms_product_id = ? OR mp.sku LIKE ? OR mp.name LIKE ?)';
                        const idTok = String(parseInt(token, 10));
                        p.push(idTok, idTok, like, like);
                        pc.push(idTok, idTok, like, like);
                    } else {
                        q += ' AND (mp.sku LIKE ? OR mp.name LIKE ?)';
                        qc += ' AND (mp.sku LIKE ? OR mp.name LIKE ?)';
                        p.push(like, like);
                        pc.push(like, like);
                    }
                }
            }

            // Пустая строка → Number('') === 0; без trim-проверки «Остаток до»
            // молча становился <= 0 и вместе с stock_min=1 давал пустую выборку.
            const stockMinRaw = String(stock_min ?? '').trim().replace(',', '.');
            const stockMinNum = stockMinRaw === '' ? NaN : Number(stockMinRaw);
            if (Number.isFinite(stockMinNum)) {
                q += ' AND COALESCE(mp.stock, 0) >= ?';
                qc += ' AND COALESCE(mp.stock, 0) >= ?';
                p.push(stockMinNum);
                pc.push(stockMinNum);
            }
            const stockMaxRaw = String(stock_max ?? '').trim().replace(',', '.');
            const stockMaxNum = stockMaxRaw === '' ? NaN : Number(stockMaxRaw);
            if (Number.isFinite(stockMaxNum)) {
                q += ' AND COALESCE(mp.stock, 0) <= ?';
                qc += ' AND COALESCE(mp.stock, 0) <= ?';
                p.push(stockMaxNum);
                pc.push(stockMaxNum);
            }

            if (ms_linked === '1') {
                // Через JOIN ms_export (индекс по code), не коррелированный EXISTS + UPPER(TRIM).
                const cond = sqlMyProductsLinkedPredicate();
                q += ` AND ${cond}`;
                qc += ` AND ${cond}`;
            } else if (ms_linked === '0') {
                const cond = `NOT (${sqlMyProductsLinkedPredicate()})`;
                q += ` AND ${cond}`;
                qc += ` AND ${cond}`;
            }
            const qBase = q;
            // Сортировка только по выбранному полю. (Раньше всегда первым шёл
            // sticker-bucket через JOIN ms_export — даже при sort_by=id.)
            q += ` ORDER BY ${sortField} ${sortDirection}`;
            const qPaged = `${q} LIMIT ? OFFSET ?`;
            const pPaged = [...p, l, o];
            
            let rows;
            let count;
            try {
                if (isGapFilterEnabled) {
                    // Полный набор для Δ собираем курсором ниже — не грузим все строки разом.
                    rows = [];
                    count = [{ total: 0 }];
                } else if (needsPostFilter) {
                    [rows] = await db.query(`${qBase} ORDER BY mp.id DESC`, p);
                    count = [{ total: rows.length }];
                } else {
                    [[rows], [count]] = await Promise.all([
                        db.query(qPaged, pPaged),
                        db.query(qc, pc)
                    ]);
                }
            } catch (queryErr) {
                const isConnectionLost = queryErr && (queryErr.code === 'PROTOCOL_CONNECTION_LOST' || queryErr.fatal);
                if (!isConnectionLost) throw queryErr;
                if (isGapFilterEnabled) {
                    rows = [];
                    count = [{ total: 0 }];
                } else if (needsPostFilter) {
                    [rows] = await db.query(`${qBase} ORDER BY mp.id DESC`, p);
                    count = [{ total: rows.length }];
                } else {
                    [[rows], [count]] = await Promise.all([
                        db.query(qPaged, pPaged),
                        db.query(qc, pc)
                    ]);
                }
            }
            
            let finalRows = [];
            if (isGapFilterEnabled) {
                const gapCfg = buildGapFilterCfg({
                    gap_competitor,
                    gap_exclude_zero: gapExcludeZero ? '1' : '0',
                    gapExcludeZero,
                    gap_min_pct: gapMin,
                    gap_max_pct: gapMax,
                    gap_min_pct_2,
                    gap_max_pct_2,
                    usdRate,
                    eurRate
                });
                const gapSetKey = buildMyProductsGapSetKey({
                    site_id: site_id || 'all',
                    status: status ?? 'all',
                    source_enabled: source_enabled ?? 'all',
                    search: String(search || ''),
                    stock_min: Number.isFinite(Number(stock_min)) ? Number(stock_min) : null,
                    stock_max: Number.isFinite(Number(stock_max)) ? Number(stock_max) : null,
                    ms_linked,
                    match_audit,
                    price_hold,
                    gap_exclude_zero: gapExcludeZero ? '1' : '0',
                    gap_competitor: String(gap_competitor || 'all'),
                    gap_min_pct: Number(gapMin),
                    gap_max_pct: Number(gapMax),
                    gap_min_pct_2: gapCfg.hasRange2 ? gapCfg.minPct2 : null,
                    gap_max_pct_2: gapCfg.hasRange2 ? gapCfg.maxPct2 : null,
                    usd_to_rub: Number(usdRate.toFixed(6)),
                    eur_to_rub: Number(eurRate.toFixed(6))
                });
                const gapCached = myProductsGapSetCache.get(gapSetKey);
                let gapRows;
                if (gapCached && (Date.now() - gapCached.ts) < MY_PRODUCTS_CACHE_TTL_MS) {
                    gapRows = gapCached.rows.map((r) => ({ ...r }));
                } else {
                    gapRows = [];
                    let cursorId = null;
                    while (true) {
                        const paramsChunk = [...p];
                        let sqlChunk = `${qBase}`;
                        if (cursorId != null) {
                            sqlChunk += ' AND mp.id < ?';
                            paramsChunk.push(cursorId);
                        }
                        sqlChunk += ` ORDER BY mp.id DESC LIMIT ${GAP_LIST_ENRICH_CHUNK}`;
                        // eslint-disable-next-line no-await-in-loop
                        const [chunk] = await db.query(sqlChunk, paramsChunk);
                        if (!chunk || !chunk.length) break;
                        const ids = chunk.map((r) => Number(r.id)).filter(Number.isFinite);
                        cursorId = Math.min(...ids);
                        // Для Δ нужны только цены конкурентов; стикеры/МС (payload_json ~3 с на 600 строк) — ниже, только для страницы.
                        // eslint-disable-next-line no-await-in-loop
                        await enrichWithCompetitorPrices(chunk);
                        for (const row of chunk) {
                            if (!rowMatchesGapFilter(row, gapCfg)) continue;
                            if (row.sticker_ms_stock == null && row.sticker_ms_stock_sql != null) {
                                row.sticker_ms_stock = row.sticker_ms_stock_sql;
                            }
                            gapRows.push(row);
                        }
                        // eslint-disable-next-line no-await-in-loop
                        await new Promise((resolve) => setImmediate(resolve));
                    }
                    myProductsGapSetCache.set(gapSetKey, {
                        ts: Date.now(),
                        rows: gapRows.map((r) => ({ ...r }))
                    });
                }
                sortProductRows(gapRows, customCompetitorSort, sortDirection);
                count = [{ total: gapRows.length }];
                finalRows = gapRows.slice(o, o + l);
                await Promise.all([
                    enrichWithMoyskladLinks(finalRows),
                    enrichRowsWithStickersAndMs(db, finalRows),
                ]);
                await applySiteWarehouseStockBySiteId(db, finalRows);
            } else {
                const dataRows = Array.isArray(rows) ? rows : [];
                await Promise.all([
                    enrichWithMoyskladLinks(dataRows),
                    enrichWithCompetitorPrices(dataRows),
                    enrichRowsWithStickersAndMs(db, dataRows),
                ]);
                await applySiteWarehouseStockBySiteId(db, dataRows);
                if (isCustomCompetitorSort) {
                    sortProductRows(dataRows, customCompetitorSort, sortDirection);
                    finalRows = dataRows.slice(o, o + l);
                } else {
                    finalRows = dataRows;
                }
            }
            const payload = {
                data: finalRows,
                total: Number(count?.[0]?.total || 0),
                applied_filters: {
                    gap_enabled: isGapFilterEnabled ? 1 : 0,
                    gap_exclude_zero: gapExcludeZero ? 1 : 0,
                    gap_min_pct: Number(gapMin),
                    gap_max_pct: Number(gapMax),
                    gap_min_pct_2: gapRange2 ? gapRange2.min : null,
                    gap_max_pct_2: gapRange2 ? gapRange2.max : null,
                    gap_competitor: String(gap_competitor || 'all'),
                    match_audit: matchAuditFilter
                },
                cache: {
                    source: 'fresh',
                    age_ms: 0,
                    ttl_ms: MY_PRODUCTS_CACHE_TTL_MS
                }
            };
            myProductsResponseCache.set(cacheKey, { ts: Date.now(), payload });
            if (myProductsResponseCache.size > 200) {
                const now = Date.now();
                for (const [k, v] of myProductsResponseCache.entries()) {
                    if (!v || (now - Number(v.ts || 0)) > MY_PRODUCTS_CACHE_TTL_MS) {
                        myProductsResponseCache.delete(k);
                    }
                }
                if (myProductsResponseCache.size > 200) {
                    const firstKey = myProductsResponseCache.keys().next().value;
                    if (firstKey) myProductsResponseCache.delete(firstKey);
                }
            }
            res.json(payload);
        } catch (e) {
            console.error('Error fetching products:', e);
            res.status(500).json({ error: e.message });
        }
    });

    function toRub(price, currency, usdRate, eurRate) {
        const value = Number(price);
        if (!Number.isFinite(value)) return null;
        const cur = String(currency || 'RUB').trim().toUpperCase();
        if (cur === 'RUB' || cur === 'RUR' || cur === '₽') return value;
        if (cur === 'USD' || cur === '$') return value * usdRate;
        if (cur === 'EUR' || cur === '€') return value * eurRate;
        return value;
    }

    function rowMatchesGapFilter(row, cfg) {
        const myRub = toRub(row.price, row.currency, cfg.usdRate, cfg.eurRate);
        const checks = [];
        if (cfg.competitor === 'dealmed' || cfg.competitor === 'all') {
            checks.push({ price: row.dealmed_price, currency: row.dealmed_currency });
        }
        if (cfg.competitor === 'medkompleks' || cfg.competitor === 'all') {
            checks.push({ price: row.medkompleks_price, currency: row.medkompleks_currency });
        }

        // Если у нас нет своей цены (или 0), но есть цена конкурента —
        // только при «широком» диапазоне (±100) показываем как требующие внимания.
        // При узком фильтре Δ (например −1.2…−99) такие строки НЕ подходят.
        if (!Number.isFinite(myRub) || myRub <= 0) {
            const rangesWide =
                Array.isArray(cfg.ranges) && cfg.ranges.length
                    ? cfg.ranges
                    : [{ min: cfg.minPct, max: cfg.maxPct }];
            const isWideDefault = rangesWide.some((range) => {
                const lo = Math.min(Number(range.min), Number(range.max));
                const hi = Math.max(Number(range.min), Number(range.max));
                return lo <= -99.5 && hi >= 99.5;
            });
            if (!isWideDefault) return false;
            for (const c of checks) {
                const compRub = toRub(c.price, c.currency, cfg.usdRate, cfg.eurRate);
                if (Number.isFinite(compRub) && compRub > 0) return true;
            }
            return false;
        }

        const ranges =
            Array.isArray(cfg.ranges) && cfg.ranges.length
                ? cfg.ranges
                : [{ min: cfg.minPct, max: cfg.maxPct }];

        for (const c of checks) {
            const compRub = toRub(c.price, c.currency, cfg.usdRate, cfg.eurRate);
            if (!Number.isFinite(compRub) || compRub <= 0) continue;
            const gapPct = ((myRub - compRub) / compRub) * 100;
            const isZeroGap = Math.abs(gapPct) < 0.005; // matches UI rounding to 0.00%
            if (cfg.excludeZero && isZeroGap) continue;
            for (const range of ranges) {
                const lo = Math.min(Number(range.min), Number(range.max));
                const hi = Math.max(Number(range.min), Number(range.max));
                if (gapPct >= lo && gapPct <= hi) return true;
            }
        }
        return false;
    }

    function stickerSortBucket(r) {
        if (as01(r.sticker_discontinued) || as01(r.sticker_not_supplied)) return 2;
        const msStock = Number(r.sticker_ms_stock);
        if (Number.isFinite(msStock) && msStock > 0) return 0;
        if (as01(r.sticker_in_stock)) return 0;
        return 1;
    }

    function sortProductRows(rows, sortBy, sortDirection) {
        if (!Array.isArray(rows) || !rows.length) return;
        const dir = sortDirection === 'ASC' ? 1 : -1;
        const field = String(sortBy || '').toLowerCase();
        const valueMap = {
            id: (r) => String(r.cms_product_id || r.source_id || ''),
            site: (r) => Number(r.site_id || 0),
            sku: (r) => String(r.sku || ''),
            name: (r) => String(r.name || ''),
            price: (r) => Number(r.price || 0),
            dealmed_price: (r) => r.dealmed_price === null || r.dealmed_price === undefined ? Number.NEGATIVE_INFINITY : Number(r.dealmed_price),
            medkompleks_price: (r) => r.medkompleks_price === null || r.medkompleks_price === undefined ? Number.NEGATIVE_INFINITY : Number(r.medkompleks_price),
            currency: (r) => String(r.currency || ''),
            stock: (r) => Number(r.stock || 0),
            sticker_ms_stock: (r) => {
                const n = Number(r.sticker_ms_stock);
                return Number.isFinite(n) ? n : Number.NEGATIVE_INFINITY;
            },
            status: (r) => Number(r.is_active || 0),
            updated: (r) => (r.updated_at ? new Date(r.updated_at).getTime() : 0)
        };
        const getter = valueMap[field];
        if (!getter) return;
        rows.sort((a, b) => {
            const ba = stickerSortBucket(a);
            const bb = stickerSortBucket(b);
            if (ba !== bb) return ba - bb;
            const av = getter(a);
            const bv = getter(b);
            if (typeof av === 'number' && typeof bv === 'number') {
                if (av < bv) return -1 * dir;
                if (av > bv) return 1 * dir;
            } else {
                const cmp = String(av).localeCompare(String(bv), 'ru', { sensitivity: 'base' });
                if (cmp !== 0) return cmp * dir;
            }
            const asite = Number(a.site_id || 0);
            const bsite = Number(b.site_id || 0);
            if (asite !== bsite) return (asite - bsite) * dir;
            const asku = String(a.sku || '');
            const bsku = String(b.sku || '');
            if (asku !== bsku) return asku.localeCompare(bsku, 'ru', { sensitivity: 'base' }) * dir;
            const aid = Number(a.id || 0);
            const bid = Number(b.id || 0);
            if (aid !== bid) return (aid - bid) * dir;
            return 0;
        });
    }

    async function enrichWithCompetitorPrices(rows) {
        if (!Array.isArray(rows) || !rows.length) return;

        if (!myProductsPackColsReady) {
            try {
                const [cols] = await db.query(
                    `SELECT COLUMN_NAME AS c
                     FROM information_schema.columns
                     WHERE table_schema = DATABASE()
                       AND table_name = 'product_matches'
                       AND column_name IN ('pack_qty', 'pack_basis')`
                );
                const have = new Set((cols || []).map((r) => r.c));
                if (!have.has('pack_qty')) {
                    await db.query('ALTER TABLE product_matches ADD COLUMN pack_qty INT NULL');
                }
                if (!have.has('pack_basis')) {
                    await db.query("ALTER TABLE product_matches ADD COLUMN pack_basis VARCHAR(16) NULL");
                }
                myProductsPackColsReady = true;
            } catch (_) {}
        }

        const mySiteIds = [...new Set(rows.map(r => Number(r.site_id)).filter(Number.isFinite))];
        const mySkus = [...new Set(rows.map(r => String(r.sku || '').trim()).filter(Boolean))];
        const myNamesNoSku = [...new Set(
            rows
                .filter((r) => !String(r.sku || '').trim())
                .map((r) => String(r.name || '').trim())
                .filter(Boolean)
        )];
        if (!mySiteIds.length || (!mySkus.length && !myNamesNoSku.length)) return;

        await ensureMatchSourceIdentitySchema(db);
        const matches = [];
        const skuChunk = 800;
        // Батчим IN по артикулам/именам — один гигантский IN на десятки тысяч ключей кладёт MySQL и Node.
        if (mySkus.length) {
            for (let i = 0; i < mySkus.length; i += skuChunk) {
                const part = mySkus.slice(i, i + skuChunk);
                const w = ['pm.status = "confirmed"', `pm.my_site_id IN (${mySiteIds.map(() => '?').join(',')})`, `pm.my_sku IN (${part.map(() => '?').join(',')})`];
                const par = [...mySiteIds, ...part];
                // eslint-disable-next-line no-await-in-loop
                const [partRows] = await db.query(`
                    SELECT
                        pm.my_site_id, pm.my_sku, pm.my_product_name, pm.status,
                        pm.confirmed_by, pm.confirmed_at, pm.unlinked_by, pm.unlinked_at,
                        pm.competitor_site_id, pm.competitor_sku, pm.competitor_name,
                        pm.competitor_page_id, pm.competitor_source_url, pm.match_details,
                        pm.pack_qty, pm.pack_basis, p.name AS competitor_project_name
                    FROM product_matches pm
                    JOIN projects p ON p.id = pm.competitor_site_id
                    WHERE ${w.join(' AND ')}
                      AND (
                        LOWER(p.name) LIKE '%деалмед%' OR LOWER(p.name) LIKE '%dealmed%'
                        OR LOWER(p.name) LIKE '%медкомплекс%' OR LOWER(p.name) LIKE '%medkompleks%'
                      )
                `, par);
                if (partRows && partRows.length) matches.push(...partRows);
            }
        }
        if (myNamesNoSku.length) {
            for (let i = 0; i < myNamesNoSku.length; i += skuChunk) {
                const part = myNamesNoSku.slice(i, i + skuChunk);
                const w = ['pm.status = "confirmed"', `pm.my_site_id IN (${mySiteIds.map(() => '?').join(',')})`, `pm.my_product_name IN (${part.map(() => '?').join(',')})`];
                const par = [...mySiteIds, ...part];
                // eslint-disable-next-line no-await-in-loop
                const [partRows] = await db.query(`
                    SELECT
                        pm.my_site_id, pm.my_sku, pm.my_product_name, pm.status,
                        pm.confirmed_by, pm.confirmed_at, pm.unlinked_by, pm.unlinked_at,
                        pm.competitor_site_id, pm.competitor_sku, pm.competitor_name,
                        pm.competitor_page_id, pm.competitor_source_url, pm.match_details,
                        pm.pack_qty, pm.pack_basis, p.name AS competitor_project_name
                    FROM product_matches pm
                    JOIN projects p ON p.id = pm.competitor_site_id
                    WHERE ${w.join(' AND ')}
                      AND (
                        LOWER(p.name) LIKE '%деалмед%' OR LOWER(p.name) LIKE '%dealmed%'
                        OR LOWER(p.name) LIKE '%медкомплекс%' OR LOWER(p.name) LIKE '%medkompleks%'
                      )
                `, par);
                if (partRows && partRows.length) matches.push(...partRows);
            }
        }
        if (!matches.length) return;

        const compSources = await loadMatchSources(db, matches);

        function competitorKind(name) {
            const n = String(name || '').toLowerCase();
            if (n.includes('деалмед') || n.includes('dealmed')) return 'dealmed';
            if (n.includes('медкомплекс') || n.includes('medkompleks')) return 'medkompleks';
            return '';
        }

        function applyPackToCompetitorPrice(rawPrice, packQty, packBasis) {
            if (rawPrice == null || rawPrice === '') return null;
            const raw = Number(rawPrice);
            if (!Number.isFinite(raw)) return null;
            const qty = Number(packQty);
            const basis = String(packBasis || '').toLowerCase();
            if (!Number.isFinite(qty) || qty < 2 || (basis !== 'ours' && basis !== 'competitor')) {
                return raw;
            }
            if (basis === 'ours') return Math.round(raw * qty * 10000) / 10000;
            return Math.round((raw / qty) * 10000) / 10000;
        }

        function normalizePackMeta(m) {
            const qty = m.pack_qty != null ? Number(m.pack_qty) : null;
            const basis = String(m.pack_basis || '').toLowerCase();
            if (!Number.isFinite(qty) || qty < 2 || (basis !== 'ours' && basis !== 'competitor')) {
                return { pack_qty: null, pack_basis: null };
            }
            return { pack_qty: qty, pack_basis: basis };
        }

        const matchMap = new Map();
        const auditMap = new Map();
        for (const m of matches) {
            const kind = competitorKind(m.competitor_project_name);
            const mySku = String(m.my_sku || '').trim();
            const myName = String(m.my_product_name || '').trim();
            const rowKey = `${m.my_site_id}::${mySku || myName}`;
            if (!matchMap.has(rowKey)) matchMap.set(rowKey, {});

                if (kind) {
                matchMap.get(rowKey)[`${kind}_linked`] = true;
                const source = compSources.get(m);
                const compValue = source.price;
                const pack = normalizePackMeta(m);
                const rawPrice = compValue?.price ?? null;
                const comparable = applyPackToCompetitorPrice(rawPrice, pack.pack_qty, pack.pack_basis);
                matchMap.get(rowKey)[`${kind}_price`] = comparable;
                matchMap.get(rowKey)[`${kind}_price_list`] = rawPrice;
                matchMap.get(rowKey)[`${kind}_currency`] = compValue?.currency || null;
                matchMap.get(rowKey)[`${kind}_url`] = source.url;
                matchMap.get(rowKey)[`${kind}_pack_qty`] = pack.pack_qty;
                matchMap.get(rowKey)[`${kind}_pack_basis`] = pack.pack_basis;
            }

            const confirmedAt = m.confirmed_at ? new Date(m.confirmed_at) : null;
            const unlinkedAt = m.unlinked_at ? new Date(m.unlinked_at) : null;
            let action = null;
            let actionAt = null;
            let actionBy = null;
            if (confirmedAt && (!unlinkedAt || confirmedAt >= unlinkedAt)) {
                action = 'confirmed';
                actionAt = confirmedAt;
                actionBy = m.confirmed_by || null;
            } else if (unlinkedAt) {
                action = 'unlinked';
                actionAt = unlinkedAt;
                actionBy = m.unlinked_by || null;
            }
            if (action && actionAt) {
                const prev = auditMap.get(rowKey);
                if (!prev || actionAt > prev.when) {
                    auditMap.set(rowKey, { action, by: actionBy, when: actionAt });
                }
            }
        }

        for (const r of rows) {
            const key = `${r.site_id}::${String(r.sku || '').trim() || String(r.name || '').trim()}`;
            const prices = matchMap.get(key) || {};
            const audit = auditMap.get(key) || null;
            r.dealmed_linked = prices.dealmed_linked === true;
            r.medkompleks_linked = prices.medkompleks_linked === true;
            r.dealmed_price = prices.dealmed_price ?? null;
            r.medkompleks_price = prices.medkompleks_price ?? null;
            r.dealmed_price_list = prices.dealmed_price_list ?? null;
            r.medkompleks_price_list = prices.medkompleks_price_list ?? null;
            r.dealmed_currency = prices.dealmed_currency ?? null;
            r.medkompleks_currency = prices.medkompleks_currency ?? null;
            r.dealmed_url = prices.dealmed_url ?? null;
            r.medkompleks_url = prices.medkompleks_url ?? null;
            r.dealmed_pack_qty = prices.dealmed_pack_qty ?? null;
            r.dealmed_pack_basis = prices.dealmed_pack_basis ?? null;
            r.medkompleks_pack_qty = prices.medkompleks_pack_qty ?? null;
            r.medkompleks_pack_basis = prices.medkompleks_pack_basis ?? null;
            r.match_last_action = audit?.action || null;
            r.match_last_by = audit?.by || null;
            r.match_last_at = audit?.when || null;
        }
    }

    async function enrichWithMoyskladLinks(rows) {
        if (!Array.isArray(rows) || !rows.length) return;
        const keys = new Set();
        for (const r of rows) {
            const a = normalizeMsLinkKey(r.cms_product_id || r.source_id);
            if (a) keys.add(a);
            const b = normalizeMsLinkKey(r.sku);
            if (b) keys.add(b);
        }
        if (!keys.size) {
            rows.forEach((row) => { row.in_moysklad = 0; });
            return;
        }
        const keyList = [...keys];
        const [linkedRows] = await db.query(
            `SELECT code AS k FROM ms_export WHERE code IN (${keyList.map(() => '?').join(',')})`,
            keyList
        );
        const linked = new Set((linkedRows || []).map((row) => String(row.k || '').trim()));
        rows.forEach((r) => {
            const idCode = String(r.cms_product_id || r.source_id || '').trim();
            const idKey = normalizeMsLinkKey(idCode);
            const sku = normalizeMsLinkKey(r.sku);
            const byId = Boolean(idKey && linked.has(idKey));
            const bySku = Boolean(sku && linked.has(sku));
            r.in_moysklad = byId || bySku ? 1 : 0;
            if (byId) r.ms_link_code = idCode;
            else if (bySku) r.ms_link_code = String(r.sku || '').trim();
            else r.ms_link_code = '';
        });
    }

    // 2. Статистика
    router.get('/stats', async (req, res) => {
        try {
            const { site_id, status, source_enabled, ms_linked = 'all', currency = 'all' } = req.query || {};
            const currencyNorm = String(currency || 'all').trim().toUpperCase();
            const currencyKey = !currencyNorm || currencyNorm === 'ALL' ? 'all' : currencyNorm;
            const cacheKey = JSON.stringify({ site_id, status, source_enabled, ms_linked, currency: currencyKey });
            const now = Date.now();
            const cached = myProductsStatsCache.get(cacheKey);
            if (cached && cached.exp > now) {
                return res.json(cached.rows);
            }

            // Базовые счётчики без JOIN (~50ms). Раньше LEFT JOIN ms_export на GROUP BY
            // давал ~0.6s и вместе с list удваивал нагрузку на открытии страницы.
            const filterByLink = ms_linked === '1' || ms_linked === '0';
            let q = `
                SELECT
                    mp.site_id,
                    SUM(CASE WHEN mp.is_active = 1 THEN 1 ELSE 0 END) as total,
                    SUM(CASE WHEN mp.is_active = 1 AND COALESCE(mp.source_enabled, 1) = 1 THEN 1 ELSE 0 END) as active,
                    SUM(CASE WHEN mp.is_active = 1 AND COALESCE(mp.source_enabled, 1) = 0 THEN 1 ELSE 0 END) as disabled,
                    SUM(CASE WHEN mp.is_active = 0 THEN 1 ELSE 0 END) as disappeared
                FROM my_products mp
                ${filterByLink ? sqlMyProductsMsExportJoins('mp') : ''}
                WHERE 1=1
            `;
            const p = [];
            if (site_id && site_id !== 'all') {
                q += ' AND mp.site_id = ?';
                p.push(site_id);
            }
            if (status !== undefined && status !== 'all') {
                q += ' AND mp.is_active = ?';
                p.push(status);
            }
            if (source_enabled !== undefined && source_enabled !== 'all') {
                q += ' AND COALESCE(mp.source_enabled, 1) = ?';
                p.push(source_enabled);
            }
            if (currencyKey !== 'all') {
                q += ' AND UPPER(TRIM(COALESCE(mp.currency, \'\'))) = ?';
                p.push(currencyKey);
            }
            if (ms_linked === '1') {
                q += ` AND ${sqlMyProductsLinkedPredicate()}`;
            } else if (ms_linked === '0') {
                q += ` AND NOT (${sqlMyProductsLinkedPredicate()})`;
            }
            q += ' GROUP BY mp.site_id';
            const [baseRows] = await db.query(q, p);
            let linkedBySite = new Map();
            if (!filterByLink) {
                // KPI «в МС»: два UNION-полуjoin по индексу code (без OR в ON).
                let lq = `
                    SELECT site_id, COUNT(*) AS linked FROM (
                      SELECT DISTINCT mp.id, mp.site_id
                      FROM my_products mp
                      INNER JOIN ms_export ms
                        ON ms.code = UPPER(TRIM(COALESCE(NULLIF(TRIM(COALESCE(mp.cms_product_id,'')), ''), mp.source_id)))
                      WHERE mp.is_active = 1
                      UNION
                      SELECT DISTINCT mp.id, mp.site_id
                      FROM my_products mp
                      INNER JOIN ms_export ms
                        ON TRIM(COALESCE(mp.sku,'')) <> ''
                       AND ms.code = UPPER(TRIM(COALESCE(mp.sku,'')))
                      WHERE mp.is_active = 1
                    ) x
                    WHERE 1=1
                `;
                const lp = [];
                // site/currency/source filters applied inside both branches via outer wrap is hard —
                // filter after: keep site_id in select, apply optional HAVING via WHERE on outer.
                if (site_id && site_id !== 'all') {
                    lq += ' AND site_id = ?';
                    lp.push(site_id);
                }
                lq += ' GROUP BY site_id';
                try {
                    // Если нужны доп. фильтры source/currency — повтор с WHERE в ветках.
                    if (
                        (source_enabled !== undefined && source_enabled !== 'all') ||
                        currencyKey !== 'all'
                    ) {
                        lq = `
                          SELECT site_id, COUNT(*) AS linked FROM (
                            SELECT DISTINCT mp.id, mp.site_id
                            FROM my_products mp
                            INNER JOIN ms_export ms
                              ON ms.code = UPPER(TRIM(COALESCE(NULLIF(TRIM(COALESCE(mp.cms_product_id,'')), ''), mp.source_id)))
                            WHERE mp.is_active = 1
                            ${source_enabled !== undefined && source_enabled !== 'all' ? ' AND COALESCE(mp.source_enabled, 1) = ?' : ''}
                            ${currencyKey !== 'all' ? ' AND UPPER(TRIM(COALESCE(mp.currency, \'\'))) = ?' : ''}
                            UNION
                            SELECT DISTINCT mp.id, mp.site_id
                            FROM my_products mp
                            INNER JOIN ms_export ms
                              ON TRIM(COALESCE(mp.sku,'')) <> ''
                             AND ms.code = UPPER(TRIM(COALESCE(mp.sku,'')))
                            WHERE mp.is_active = 1
                            ${source_enabled !== undefined && source_enabled !== 'all' ? ' AND COALESCE(mp.source_enabled, 1) = ?' : ''}
                            ${currencyKey !== 'all' ? ' AND UPPER(TRIM(COALESCE(mp.currency, \'\'))) = ?' : ''}
                          ) x
                          WHERE 1=1
                          ${site_id && site_id !== 'all' ? ' AND site_id = ?' : ''}
                          GROUP BY site_id
                        `;
                        lp.length = 0;
                        if (source_enabled !== undefined && source_enabled !== 'all') lp.push(source_enabled);
                        if (currencyKey !== 'all') lp.push(currencyKey);
                        if (source_enabled !== undefined && source_enabled !== 'all') lp.push(source_enabled);
                        if (currencyKey !== 'all') lp.push(currencyKey);
                        if (site_id && site_id !== 'all') lp.push(site_id);
                    }
                    const [lrows] = await db.query(lq, lp);
                    (lrows || []).forEach((r) => {
                        linkedBySite.set(Number(r.site_id), Number(r.linked) || 0);
                    });
                } catch (_) {
                    linkedBySite = new Map();
                }
            }
            const rows = (baseRows || []).map((r) => ({
                ...r,
                linked:
                    ms_linked === '1'
                        ? Number(r.total) || 0
                        : ms_linked === '0'
                          ? 0
                          : linkedBySite.get(Number(r.site_id)) || 0,
            }));
            if (myProductsStatsCache.size > 64) {
                for (const [k, v] of myProductsStatsCache) {
                    if (v.exp <= now) myProductsStatsCache.delete(k);
                }
            }
            myProductsStatsCache.set(cacheKey, { rows, exp: now + MY_PRODUCTS_STATS_CACHE_TTL_MS });
            res.json(rows);
        } catch (e) {
            res.json([]);
        }
    });

    // 3. Обновление ОДНОГО товара (Новый эндпоинт!)
    router.post('/refresh-one', async (req, res) => {
        const { site_id, sku, source_id } = req.body;
        
        if (!site_id || (!sku && !source_id)) {
            return res.status(400).json({ error: 'Не указан site_id и идентификатор товара (source_id/sku)' });
        }

        try {
            await ensureMyProductsSourceEnabledColumn();
            await ensureMyProductsCmsProductIdColumn();
            // Получаем настройки сайта из БД
            const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ?', [site_id]);
            if (!sites.length) {
                return res.status(404).json({ error: 'Сайт не найден' });
            }
            const s = sites[0];

            // Подключаемся к удаленной базе донора
            const conn = await openCmsDbConnection(s, { connectTimeout: 10000, appDb: db });

            let query = '';
            let params = [source_id || sku];

            // Формируем запрос в зависимости от CMS
            if (s.cms_type === 'webasyst') {
                // source_id в my_products = shop_product_skus.id (модификация), не id карточки.
                query = `
                    SELECT 
                        sk.id as source_id,
                        p.id as cms_product_id,
                        p.name,
                        sk.${s.wa_field_sku_val} as sku,
                        sk.${s.wa_field_price_val} as price,
                        p.currency,
                        sk.${s.wa_field_stock_val} as stock,
                        p.url as url_key,
                        CASE WHEN p.status = 1 THEN 1 ELSE 0 END as source_enabled
                    FROM ${s.table_products} p
                    JOIN ${s.wa_table_skus} sk ON p.id = sk.product_id
                    WHERE ${source_id ? 'sk.id = ?' : `sk.${s.wa_field_sku_val} = ?`}
                    LIMIT 1
                `;
            } else if (String(s.cms_type || '').toLowerCase() === 'bitrix') {
                query = `
                    SELECT 
                        ${s.field_code} as source_id,
                        ${s.field_code} as cms_product_id,
                        ${s.field_name} as name,
                        ${s.field_sku} as sku,
                        ${s.field_price} as price,
                        ${s.field_currency} as currency,
                        ${s.field_stock} as stock,
                        '' as url_key,
                        COALESCE(SOURCE_ENABLED, 1) as source_enabled
                    FROM ${s.table_products}
                    WHERE ${source_id ? `${s.field_code} = ?` : `${s.field_sku} = ?`}
                    LIMIT 1
                `;
            } else {
                // Bitrix или другая CMS
                query = `
                    SELECT 
                        ${s.field_code} as source_id,
                        ${s.field_code} as cms_product_id,
                        ${s.field_name} as name,
                        ${s.field_sku} as sku,
                        ${s.field_price} as price,
                        ${s.field_currency} as currency,
                        ${s.field_stock} as stock,
                        '' as url_key,
                        1 as source_enabled
                    FROM ${s.table_products}
                    WHERE ${source_id ? `${s.field_code} = ?` : `${s.field_sku} = ?`}
                    LIMIT 1
                `;
            }
            let rows;
            try {
                [rows] = await conn.query(query, params);
            } catch (e) {
                if (!(String(s.cms_type || '').toLowerCase() === 'bitrix' && /Unknown column 'SOURCE_ENABLED'/i.test(String(e?.message || '')))) {
                    throw e;
                }
                const fallbackQuery = `
                    SELECT 
                        ${s.field_code} as source_id,
                        ${s.field_code} as cms_product_id,
                        ${s.field_name} as name,
                        ${s.field_sku} as sku,
                        ${s.field_price} as price,
                        ${s.field_currency} as currency,
                        ${s.field_stock} as stock,
                        '' as url_key,
                        1 as source_enabled
                    FROM ${s.table_products}
                    WHERE ${source_id ? `${s.field_code} = ?` : `${s.field_sku} = ?`}
                    LIMIT 1
                `;
                [rows] = await conn.query(fallbackQuery, params);
            }
            if (String(s.cms_type || '').toLowerCase() === 'bitrix') {
                rows = await attachBitrixUrlKeys(conn, rows || []);
            }
            await conn.end();

            if (rows.length === 0) {
                return res.json({ success: false, message: 'Товар не найден в базе источника' });
            }

            const r = rows[0];
            const sourceId = String(r.source_id || '').trim();
            const cmsProductId = String(
                r.cms_product_id != null && String(r.cms_product_id).trim() !== '' ? r.cms_product_id : sourceId
            ).trim();
            const cleanDomain = String(s.domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
            const rawPath = String(r.url_key || '').trim();
            let sourceUrl = '';
            if (cleanDomain && rawPath) {
                if (/^https?:\/\//i.test(rawPath)) {
                    sourceUrl = rawPath;
                } else {
                    let cleanPath = rawPath.replace(/^\/+/, '');
                    if (String(s.cms_type || '').toLowerCase() === 'webasyst') {
                        if (!cleanPath.startsWith('product/')) cleanPath = `product/${cleanPath}`;
                        if (!cleanPath.endsWith('/')) cleanPath = `${cleanPath}/`;
                    }
                    sourceUrl = `https://${cleanDomain}/${cleanPath}`;
                }
            }
            
            // Логика обновления цены в зависимости от настроек (once/always)
            let priceUpdateClause = '';
            let updateParams = [];

            if (settings.sync_mode === 'always') {
                priceUpdateClause = 'price = ?,';
                updateParams.push(r.price || 0);
            } else {
                // Режим 'once': обновляем цену только если она NULL или 0
                priceUpdateClause = 'price = IF(price IS NULL OR price = 0, ?, price),';
                updateParams.push(r.price || 0);
            }

            // Обновляем локальную запись
            const finalParams = [
                r.sku || '',
                r.name || '',
                ...updateParams, // цена
                r.currency || 'RUB',
                r.stock || 0,
                sourceId,
                cmsProductId || null,
                sourceUrl,
                Number(r.source_enabled) === 0 ? 0 : 1,
                site_id,
                sourceId
            ];

            await db.query(`
                UPDATE my_products 
                SET 
                    sku = ?,
                    name = ?, 
                    ${priceUpdateClause}
                    currency = ?, 
                    stock = ?, 
                    source_id = ?,
                    cms_product_id = ?,
                    source_url = ?,
                    source_enabled = ?,
                    is_active = 1, 
                    updated_at = NOW()
                WHERE site_id = ? AND source_id = ?
            `, finalParams);
            invalidateMyProductsCaches();

            const [[afterRow]] = await db.query(
                `SELECT name, price, stock, currency, source_enabled, updated_at
                 FROM my_products
                 WHERE site_id = ? AND source_id = ?
                 LIMIT 1`,
                [site_id, sourceId]
            );

            res.json({
                success: true,
                message: 'Товар успешно обновлен',
                data: afterRow || {
                    price: r.price,
                    stock: r.stock,
                    name: r.name,
                    currency: r.currency || 'RUB',
                    source_enabled: Number(r.source_enabled) === 0 ? 0 : 1
                }
            });

        } catch (e) {
            console.error('Error refreshing single product:', e);
            res.status(500).json({ error: e.message });
        }
    });

    const PRICE_SYNC_CHUNK = 150;
    const PRICE_SYNC_HARD_MAX = 50000;
    const PRICE_SYNC_CMS_CONCURRENCY = 4;

    async function mapPool(items, concurrency, worker) {
        const list = Array.isArray(items) ? items : [];
        const limit = Math.max(1, Math.min(32, Number(concurrency) || 1));
        let next = 0;
        const slotCount = Math.min(limit, list.length || 1);
        const runners = [];
        for (let slot = 0; slot < slotCount; slot += 1) {
            runners.push((async () => {
                while (true) {
                    const cur = next;
                    next += 1;
                    if (cur >= list.length) return;
                    await worker(list[cur], cur, slot);
                }
            })());
        }
        await Promise.all(runners);
    }

    function parseFlexibleNumber(v, fallback) {
        if (v === undefined || v === null || v === '') return fallback;
        const n = Number(String(v).replace(',', '.'));
        return Number.isFinite(n) ? n : fallback;
    }

    function normalizeRandomPctRange(randomMinPct, randomMaxPct) {
        const rndMin = parseFlexibleNumber(randomMinPct, 0.1);
        const rndMax = parseFlexibleNumber(randomMaxPct, 0.99);
        const minPct = Math.max(0, Math.min(rndMin, rndMax));
        const maxPct = Math.max(0, Math.max(rndMin, rndMax));
        if (maxPct > 100) {
            return { error: 'Диапазон рандома должен быть в пределах 0..100%' };
        }
        return { minPct, maxPct };
    }

    function roundPriceForCurrency(value, currency) {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) return NaN;
        const cur = String(currency || 'RUB').trim().toUpperCase();
        // Рубли — целые; EUR/USD и пр. — 2 знака (иначе Math.round(0.14 €) → 0 и «успешная» запись нуля).
        if (cur === 'RUB' || cur === 'RUR' || cur === '₽') {
            return Math.round(n);
        }
        const cents = Math.round(n * 100) / 100;
        if (cents <= 0) return Math.ceil(n * 100) / 100;
        return cents;
    }

    function normalizeManualPriceCurrency(raw, fallback) {
        const cur = String(raw || fallback || 'RUB').trim().toUpperCase();
        if (cur === 'RUR' || cur === '₽') return 'RUB';
        if (cur === '$') return 'USD';
        if (cur === '€') return 'EUR';
        return cur || 'RUB';
    }

    /**
     * Ручная цена: число + валюта ввода → валюта товара.
     * Без price_currency считаем, что число уже в валюте товара (старые клиенты).
     */
    async function convertManualPriceToProductCurrency(amount, inputCurrency, productCurrency) {
        const n = Number(amount);
        if (!Number.isFinite(n) || n < 0) {
            return { error: 'Некорректная цена' };
        }
        const productCur = normalizeManualPriceCurrency(productCurrency, 'RUB');
        const inCur = normalizeManualPriceCurrency(inputCurrency, productCur);
        const known = inCur === 'RUB' || inCur === 'USD' || inCur === 'EUR';
        if (!known && inCur !== productCur) {
            return { error: 'Неизвестная валюта ввода: ' + inCur };
        }
        if (inCur === productCur) {
            return {
                price: n,
                converted: false,
                input: n,
                input_currency: inCur,
                currency: productCur,
            };
        }
        const fxSnap = await getFxRates();
        const usdRate = Number(fxSnap.usd_to_rub || 90);
        const eurRate = Number(fxSnap.eur_to_rub || 100);
        const rub = toRub(n, inCur, usdRate, eurRate);
        const target = fromRub(rub, productCur, usdRate, eurRate);
        if (!Number.isFinite(target) || target < 0) {
            return { error: 'Не удалось пересчитать цену из ' + inCur + ' в ' + productCur };
        }
        let rounded = 0;
        if (target > 0) {
            rounded = roundPriceForCurrency(target, productCur);
            if (!Number.isFinite(rounded)) {
                rounded = productCur === 'RUB' ? Math.round(target) : Math.round(target * 100) / 100;
            }
        }
        return {
            price: rounded,
            converted: true,
            input: n,
            input_currency: inCur,
            currency: productCur,
            usd_to_rub: usdRate,
            eur_to_rub: eurRate,
        };
    }

    function computeCompetitorTargetPrice(product, minPct, maxPct, usdRate, eurRate) {
        const candidates = [];
        if (Number.isFinite(Number(product.dealmed_price)) && Number(product.dealmed_price) > 0) {
            const rub = toRub(product.dealmed_price, product.dealmed_currency || 'RUB', usdRate, eurRate);
            if (Number.isFinite(rub) && rub > 0) candidates.push({ source: 'dealmed', rub });
        }
        if (Number.isFinite(Number(product.medkompleks_price)) && Number(product.medkompleks_price) > 0) {
            const rub = toRub(product.medkompleks_price, product.medkompleks_currency || 'RUB', usdRate, eurRate);
            if (Number.isFinite(rub) && rub > 0) candidates.push({ source: 'medkompleks', rub });
        }
        if (!candidates.length) {
            return { ok: false, error: 'Нет доступной цены конкурента для синхронизации' };
        }
        candidates.sort((a, b) => a.rub - b.rub);
        const selected = candidates[0];
        const randomPct = minPct + Math.random() * (maxPct - minPct);
        const targetRub = selected.rub * (1 - randomPct / 100);
        const targetInMyCurrency = fromRub(targetRub, product.currency || 'RUB', usdRate, eurRate);
        const finalPrice = roundPriceForCurrency(targetInMyCurrency, product.currency || 'RUB');
        if (!Number.isFinite(finalPrice) || finalPrice <= 0) {
            return {
                ok: false,
                error: `Не удалось рассчитать целевую цену (${product.currency || 'RUB'}: ${targetInMyCurrency})`
            };
        }
        return {
            ok: true,
            selected,
            randomPct,
            finalPrice
        };
    }

    /**
     * Остаток 0, есть подтверждённая связка ДМ/МК, но пригодной цены (>0) нет,
     * а своя цена > 0 — снимаем её (0 в CMS и в my_products).
     * Нет связки, остаток неизвестен или > 0 — цену не трогаем.
     */
    function shouldClearOwnPriceWhenCompetitorEmpty(product) {
        if (!product) return false;
        if (product.dealmed_linked !== true && product.medkompleks_linked !== true) return false;
        const stock = Number(product.sticker_ms_stock);
        if (!Number.isFinite(stock) || stock !== 0) return false;
        const own = Number(product.price);
        return Number.isFinite(own) && own > 0;
    }

    async function applyPriceToCms(conn, siteCfg, product, finalPrice, opts) {
        return applyPriceToCmsShared(conn, siteCfg, product, finalPrice, opts || {});
    }

    async function flushBitrixStorefrontCaches(siteByIdMap, siteIds, errorsOut) {
        const ids = [...new Set((siteIds || []).map(Number).filter(Number.isFinite))];
        for (const sid of ids) {
            const site = siteByIdMap && siteByIdMap.get ? siteByIdMap.get(sid) : null;
            if (!site || String(site.cms_type || '').toLowerCase() !== 'bitrix') continue;
            try {
                // eslint-disable-next-line no-await-in-loop
                const cacheClear = await clearBitrixStorefrontCache(site);
                if (!cacheClear || cacheClear.ok !== true) {
                    if (errorsOut && errorsOut.length < 20) {
                        errorsOut.push({
                            code: `site:${sid}`,
                            site_id: sid,
                            error: `cache_clear: ${(cacheClear && (cacheClear.error || cacheClear.body || cacheClear.status)) || 'fail'}`,
                        });
                    }
                }
            } catch (e) {
                if (errorsOut && errorsOut.length < 20) {
                    errorsOut.push({
                        code: `site:${sid}`,
                        site_id: sid,
                        error: `cache_clear: ${e.message || e}`,
                    });
                }
            }
        }
    }

    /**
     * Контекст SQL-фильтров списка Мои товары (без пагинации / без Δ в SQL).
     * Δ и цены конкурента применяются по чанкам в фоне.
     */
    async function buildPriceSyncFilterContext(raw) {
        const q = raw || {};
        const site_id = q.site_id;
        const status = q.status;
        const source_enabled = q.source_enabled;
        const search = q.search;
        const stock_min = q.stock_min;
        const stock_max = q.stock_max;
        const currencyNorm = String(q.currency || 'all').trim().toUpperCase();
        const ms_linked = q.ms_linked != null ? q.ms_linked : 'all';
        const gap_filter_enabled = q.gap_filter_enabled != null ? q.gap_filter_enabled : '0';
        const gap_exclude_zero = q.gap_exclude_zero != null ? q.gap_exclude_zero : '1';
        const gap_competitor = q.gap_competitor != null ? q.gap_competitor : 'all';
        const match_audit = q.match_audit != null ? q.match_audit : 'all';
        const price_hold = q.price_hold != null ? q.price_hold : 'all';
        const gap_min_pct = q.gap_min_pct;
        const gap_max_pct = q.gap_max_pct;
        const gap_min_pct_2 = q.gap_min_pct_2;
        const gap_max_pct_2 = q.gap_max_pct_2;
        const usd_to_rub = q.usd_to_rub;
        const eur_to_rub = q.eur_to_rub;

        const matchAuditFilter = String(match_audit || 'all').toLowerCase();
        const priceHoldFilter = String(price_hold || 'all').toLowerCase();
        const isGapFilterEnabled = String(gap_filter_enabled || '0') === '1';
        const gapExcludeZero = String(gap_exclude_zero || '1') !== '0';
        const fxSnap = snapshotFx();
        const usdRate = Math.max(0.0001, parseFlexibleNumber(usd_to_rub, Number(fxSnap.usd_to_rub || 90)));
        const eurRate = Math.max(0.0001, parseFlexibleNumber(eur_to_rub, Number(fxSnap.eur_to_rub || 100)));
        const gapCfg = buildGapFilterCfg({
            gap_competitor,
            gap_exclude_zero: gapExcludeZero ? '1' : '0',
            gapExcludeZero,
            gap_min_pct,
            gap_max_pct,
            gap_min_pct_2,
            gap_max_pct_2,
            usdRate,
            eurRate
        });
        const gapMin = gapCfg.minPct;
        const gapMax = gapCfg.maxPct;

        await ensureMyProductsPerfIndexes();
        await ensureMyProductsCmsProductIdColumn();
        await ensureMyProductsPriceHoldColumns();

        const matchAuditSql = sqlMatchAuditJoinAndWhere(matchAuditFilter);
        const priceHoldSql = sqlPriceHoldWhere(priceHoldFilter);
        let joinSql = matchAuditSql.joinSql;
        if (isGapFilterEnabled) {
            joinSql += sqlGapEligibleJoin(gap_competitor);
        }
        if (ms_linked === '1' || ms_linked === '0') {
            joinSql += sqlMyProductsMsExportJoins('mp');
        }
        let whereSql = `WHERE 1=1${matchAuditSql.whereSql}${priceHoldSql}`;
        const params = [];

        if (site_id && site_id !== 'all') {
            whereSql += ' AND mp.site_id = ?';
            params.push(site_id);
        }
        if (status !== undefined && status !== null && status !== '' && status !== 'all') {
            whereSql += ' AND mp.is_active = ?';
            params.push(status);
        }
        if (source_enabled !== undefined && source_enabled !== null && source_enabled !== '' && source_enabled !== 'all') {
            whereSql += ' AND COALESCE(mp.source_enabled, 1) = ?';
            params.push(source_enabled);
        }
        if (search) {
            const rawTokens = String(search).trim().split(/\s+/).filter(Boolean).slice(0, 8);
            const tokens = rawTokens.length ? rawTokens : [String(search).trim()];
            for (const token of tokens) {
                const like = `%${token}%`;
                if (!isNaN(token)) {
                    whereSql += ' AND (mp.source_id = ? OR mp.cms_product_id = ? OR mp.sku LIKE ? OR mp.name LIKE ?)';
                    const idTok = String(parseInt(token, 10));
                    params.push(idTok, idTok, like, like);
                } else {
                    whereSql += ' AND (mp.sku LIKE ? OR mp.name LIKE ?)';
                    params.push(like, like);
                }
            }
        }
        const stockMinRaw = String(stock_min ?? '').trim().replace(',', '.');
        const stockMaxRaw = String(stock_max ?? '').trim().replace(',', '.');
        const stockMinNum = stockMinRaw === '' ? NaN : Number(stockMinRaw);
        const stockMaxNum = stockMaxRaw === '' ? NaN : Number(stockMaxRaw);
        if (Number.isFinite(stockMinNum)) {
            whereSql += ' AND COALESCE(mp.stock, 0) >= ?';
            params.push(stockMinNum);
        }
        if (Number.isFinite(stockMaxNum)) {
            whereSql += ' AND COALESCE(mp.stock, 0) <= ?';
            params.push(stockMaxNum);
        }
        if (currencyNorm && currencyNorm !== 'ALL') {
            whereSql += ' AND UPPER(TRIM(COALESCE(mp.currency, \'\'))) = ?';
            params.push(currencyNorm);
        }
        if (ms_linked === '1') {
            whereSql += ` AND ${sqlMyProductsLinkedPredicate()}`;
        } else if (ms_linked === '0') {
            whereSql += ` AND NOT (${sqlMyProductsLinkedPredicate()})`;
        }

        const applied_filters = {
            site_id: site_id || 'all',
            status: status ?? 'all',
            source_enabled: source_enabled ?? 'all',
            search: String(search || ''),
            currency: !currencyNorm || currencyNorm === 'ALL' ? 'all' : currencyNorm,
            ms_linked,
            match_audit: matchAuditFilter,
            price_hold: priceHoldFilter,
            gap_enabled: isGapFilterEnabled ? 1 : 0,
            gap_exclude_zero: gapExcludeZero ? 1 : 0,
            gap_competitor: String(gap_competitor || 'all'),
            gap_min_pct: Number(gapMin),
            gap_max_pct: Number(gapMax),
            gap_min_pct_2: gapCfg.hasRange2 ? gapCfg.minPct2 : null,
            gap_max_pct_2: gapCfg.hasRange2 ? gapCfg.maxPct2 : null
        };

        return {
            joinSql,
            whereSql,
            params,
            applied_filters,
            isGapFilterEnabled,
            stock_min: Number.isFinite(stockMinNum) ? stockMinNum : null,
            stock_max: Number.isFinite(stockMaxNum) ? stockMaxNum : null,
            currency: applied_filters.currency,
            gapCfg,
            usdRate,
            eurRate
        };
    }

    async function countPriceSyncCandidates(ctx) {
        const [rows] = await db.query(
            `SELECT COUNT(*) AS total
             FROM my_products mp
             ${ctx.joinSql}
             ${ctx.whereSql}`,
            ctx.params
        );
        return Number(rows?.[0]?.total || 0);
    }

    /**
     * Отбор id по Δ — тот же набор, что в таблице («Найдено: N»).
     * Сначала кэш после «Применить»; иначе один проход как у списка.
     */
    async function collectPriceSyncGapMatchedIds(ctx, opts) {
        const onProgress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
        const shouldCancel = opts && typeof opts.shouldCancel === 'function' ? opts.shouldCancel : null;
        const af = ctx.applied_filters || {};
        const gapSetKey = buildMyProductsGapSetKey({
            site_id: af.site_id,
            status: af.status,
            source_enabled: af.source_enabled,
            search: af.search,
            stock_min: ctx.stock_min,
            stock_max: ctx.stock_max,
            currency: af.currency || ctx.currency || 'all',
            ms_linked: af.ms_linked,
            match_audit: af.match_audit,
            price_hold: af.price_hold || 'all',
            gap_exclude_zero: af.gap_exclude_zero ? '1' : '0',
            gap_competitor: af.gap_competitor,
            gap_min_pct: af.gap_min_pct,
            gap_max_pct: af.gap_max_pct,
            gap_min_pct_2: af.gap_min_pct_2,
            gap_max_pct_2: af.gap_max_pct_2,
            usd_to_rub: ctx.usdRate,
            eur_to_rub: ctx.eurRate
        });

        if (shouldCancel && shouldCancel()) {
            return { matchedIds: [], scannedSql: 0, cancelled: true, from_cache: false };
        }

        const gapCached = myProductsGapSetCache.get(gapSetKey);
        if (gapCached && (Date.now() - gapCached.ts) < MY_PRODUCTS_CACHE_TTL_MS) {
            const matchedIds = (gapCached.rows || [])
                .map((r) => Number(r.id))
                .filter((n) => Number.isFinite(n) && n > 0);
            if (onProgress) {
                onProgress({
                    scannedSql: matchedIds.length,
                    matched: matchedIds.length,
                    from_cache: true
                });
            }
            return {
                matchedIds,
                scannedSql: matchedIds.length,
                cancelled: false,
                from_cache: true
            };
        }

        if (onProgress) {
            onProgress({ scannedSql: 0, matched: 0, from_cache: false, loading: true });
        }

        const gapRows = [];
        let scannedSql = 0;
        let cursorId = null;
        while (true) {
            if (shouldCancel && shouldCancel()) {
                return { matchedIds: [], scannedSql, cancelled: true, from_cache: false };
            }
            const paramsChunk = [...ctx.params];
            let sqlChunk = `SELECT mp.* FROM my_products mp ${ctx.joinSql} ${ctx.whereSql}`;
            if (cursorId != null) {
                sqlChunk += ' AND mp.id < ?';
                paramsChunk.push(cursorId);
            }
            sqlChunk += ` ORDER BY mp.id DESC LIMIT ${GAP_LIST_ENRICH_CHUNK}`;
            // eslint-disable-next-line no-await-in-loop
            const [chunk] = await db.query(sqlChunk, paramsChunk);
            if (!chunk || !chunk.length) break;
            scannedSql += chunk.length;
            const ids = chunk.map((r) => Number(r.id)).filter(Number.isFinite);
            cursorId = Math.min(...ids);
            // eslint-disable-next-line no-await-in-loop
            await enrichWithCompetitorPrices(chunk);
            for (const product of chunk) {
                if (rowMatchesGapFilter(product, ctx.gapCfg)) gapRows.push(product);
            }
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => setImmediate(resolve));
        }
        myProductsGapSetCache.set(gapSetKey, {
            ts: Date.now(),
            rows: gapRows.map((r) => ({ ...r }))
        });
        const matchedIds = gapRows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
        if (matchedIds.length > PRICE_SYNC_HARD_MAX) {
            const err = new Error(
                `Слишком много позиций по Δ (${matchedIds.length.toLocaleString('ru-RU')} > ${PRICE_SYNC_HARD_MAX}). Сузьте фильтры.`
            );
            err.code = 'SELECTION_TOO_LARGE';
            err.matched = matchedIds.length;
            err.scannedSql = scannedSql;
            throw err;
        }
        if (onProgress) {
            onProgress({
                scannedSql,
                matched: matchedIds.length,
                from_cache: false
            });
        }
        return {
            matchedIds,
            scannedSql,
            cancelled: false,
            from_cache: false
        };
    }

    /**
     * Размер рабочей выборки для bulk sync.
     * С фильтром Δ — число строк после enrich+gap (как в таблице), иначе COUNT(*) по SQL.
     */
    async function resolvePriceSyncWorkset(ctx, opts) {
        if (!ctx.isGapFilterEnabled) {
            const totalSql = await countPriceSyncCandidates(ctx);
            return {
                total: totalSql,
                total_sql: totalSql,
                matchedIds: null,
                scannedSql: totalSql,
                skipped_gap: 0,
                gap_prefiltered: false
            };
        }
        const coll = await collectPriceSyncGapMatchedIds(ctx, opts || {});
        if (coll.cancelled) {
            return {
                total: coll.matchedIds.length,
                total_sql: coll.matchedIds.length,
                matchedIds: coll.matchedIds,
                scannedSql: coll.scannedSql,
                skipped_gap: Math.max(0, coll.scannedSql - coll.matchedIds.length),
                gap_prefiltered: true,
                from_cache: !!coll.from_cache,
                cancelled: true
            };
        }
        return {
            total: coll.matchedIds.length,
            total_sql: coll.matchedIds.length,
            matchedIds: coll.matchedIds,
            scannedSql: coll.scannedSql,
            skipped_gap: Math.max(0, (coll.from_cache ? 0 : coll.scannedSql - coll.matchedIds.length)),
            gap_prefiltered: true,
            from_cache: !!coll.from_cache,
            cancelled: false
        };
    }

    async function fetchPriceSyncByIds(ids) {
        const list = (Array.isArray(ids) ? ids : [])
            .map((x) => Number(x))
            .filter((n) => Number.isFinite(n) && n > 0);
        if (!list.length) return [];
        const [rows] = await db.query(
            `SELECT mp.*
             FROM my_products mp
             WHERE mp.id IN (${list.map(() => '?').join(',')})`,
            list
        );
        const byId = new Map((Array.isArray(rows) ? rows : []).map((r) => [Number(r.id), r]));
        return list.map((id) => byId.get(id)).filter(Boolean);
    }

    async function fetchPriceSyncChunk(ctx, cursorId, limit) {
        const lim = Math.max(1, Math.min(200, Number(limit) || PRICE_SYNC_CHUNK));
        const params = [...ctx.params];
        let sql = `
            SELECT mp.*
            FROM my_products mp
            ${ctx.joinSql}
            ${ctx.whereSql}
        `;
        // Важно: Number(null) === 0 → нельзя считать «есть курсор» через isFinite(Number(null)).
        if (cursorId != null && cursorId !== '' && Number.isFinite(Number(cursorId))) {
            sql += ' AND mp.id < ?';
            params.push(Number(cursorId));
        }
        sql += ` ORDER BY mp.id DESC LIMIT ${lim}`;
        const [rows] = await db.query(sql, params);
        return Array.isArray(rows) ? rows : [];
    }

    const priceSyncJob = {
        active: false,
        cancelRequested: false,
        job_serial: 0,
        started_at: null,
        finished_at: null,
        phase: 'idle',
        message: '',
        applied_filters: null,
        random_min_pct: 0.1,
        random_max_pct: 0.99,
        synced_by: '',
        total_sql: 0,
        scanned: 0,
        synced: 0,
        cms_ok: 0,
        cms_failed: 0,
        skipped_gap: 0,
        skipped_no_competitor: 0,
        skipped_hold: 0,
        skipped_own_stock: 0,
        cleared_no_competitor: 0,
        errors: []
    };

    function priceSyncJobDurationSec() {
        if (!priceSyncJob.started_at) return 0;
        const end = priceSyncJob.finished_at ? priceSyncJob.finished_at.getTime() : Date.now();
        return Number(((end - priceSyncJob.started_at.getTime()) / 1000).toFixed(2));
    }

    function priceSyncJobPayload() {
        const skipped =
            Number(priceSyncJob.skipped_gap || 0) +
            Number(priceSyncJob.skipped_no_competitor || 0) +
            Number(priceSyncJob.skipped_hold || 0) +
            Number(priceSyncJob.skipped_own_stock || 0);
        return {
            active: !!priceSyncJob.active,
            cancel_requested: !!priceSyncJob.cancelRequested,
            phase: priceSyncJob.phase,
            message: priceSyncJob.message || '',
            started_at: priceSyncJob.started_at ? priceSyncJob.started_at.toISOString() : null,
            finished_at: priceSyncJob.finished_at ? priceSyncJob.finished_at.toISOString() : null,
            total_sql: Number(priceSyncJob.total_sql || 0),
            total: Number(priceSyncJob.total_sql || 0),
            scanned: Number(priceSyncJob.scanned || 0),
            synced: Number(priceSyncJob.synced || 0),
            cms_ok: Number(priceSyncJob.cms_ok || 0),
            cms_failed: Number(priceSyncJob.cms_failed || 0),
            skipped_gap: Number(priceSyncJob.skipped_gap || 0),
            skipped_no_competitor: Number(priceSyncJob.skipped_no_competitor || 0),
            skipped_hold: Number(priceSyncJob.skipped_hold || 0),
            skipped_own_stock: Number(priceSyncJob.skipped_own_stock || 0),
            cleared_no_competitor: Number(priceSyncJob.cleared_no_competitor || 0),
            no_dm_mk_price: Number(priceSyncJob.skipped_no_competitor || 0),
            skipped,
            no_competitor: Number(priceSyncJob.skipped_no_competitor || 0),
            to_update: Number(priceSyncJob.synced || 0) + Number(priceSyncJob.cms_failed || 0),
            errors: Array.isArray(priceSyncJob.errors) ? priceSyncJob.errors.slice(-20) : [],
            applied_filters: priceSyncJob.applied_filters,
            random_min_pct: priceSyncJob.random_min_pct,
            random_max_pct: priceSyncJob.random_max_pct,
            synced_by: priceSyncJob.synced_by || '',
            job_serial: priceSyncJob.job_serial,
            chunk_size: PRICE_SYNC_CHUNK,
            cms_concurrency: PRICE_SYNC_CMS_CONCURRENCY,
            hard_max: PRICE_SYNC_HARD_MAX,
            duration_sec: priceSyncJobDurationSec()
        };
    }

    function resetPriceSyncJob(serial, meta) {
        priceSyncJob.active = true;
        priceSyncJob.cancelRequested = false;
        priceSyncJob.job_serial = serial;
        priceSyncJob.started_at = new Date();
        priceSyncJob.finished_at = null;
        priceSyncJob.phase = 'writing';
        priceSyncJob.message = 'Стартует массовая синхронизация цен…';
        priceSyncJob.applied_filters = meta.applied_filters || null;
        priceSyncJob.random_min_pct = meta.minPct;
        priceSyncJob.random_max_pct = meta.maxPct;
        priceSyncJob.synced_by = meta.actorDisplayName || '';
        priceSyncJob.total_sql = Number(meta.total_sql || 0);
        priceSyncJob.scanned = 0;
        priceSyncJob.synced = 0;
        priceSyncJob.cms_ok = 0;
        priceSyncJob.cms_failed = 0;
        priceSyncJob.skipped_gap = 0;
        priceSyncJob.skipped_no_competitor = 0;
        priceSyncJob.skipped_hold = 0;
        priceSyncJob.skipped_own_stock = 0;
        priceSyncJob.cleared_no_competitor = 0;
        priceSyncJob.errors = [];
    }

    function finishPriceSyncJob(serial, phase, message) {
        if (priceSyncJob.job_serial !== serial) return;
        priceSyncJob.active = false;
        priceSyncJob.phase = phase;
        priceSyncJob.finished_at = new Date();
        priceSyncJob.message = message;
        priceSyncJob.cancelRequested = false;
    }

    async function runPriceSyncJob(serial, filterRaw, pctRange, actorDisplayName) {
        const siteCache = new Map();
        /** @type {Map<number, import('mysql2/promise').Connection[]>} */
        const connPools = new Map();

        function formatProgressMessage(totalWork, showGapSkips) {
            return (
                `Обработано ${priceSyncJob.scanned.toLocaleString('ru-RU')}/${totalWork.toLocaleString('ru-RU')}` +
                `; записано ✓ ${priceSyncJob.cms_ok.toLocaleString('ru-RU')}` +
                `, ошибок × ${priceSyncJob.cms_failed.toLocaleString('ru-RU')}` +
                `, без цены ДМ/МК ${priceSyncJob.skipped_no_competitor.toLocaleString('ru-RU')}` +
                `, снято цен ${priceSyncJob.cleared_no_competitor.toLocaleString('ru-RU')}` +
                `, заморозка ${priceSyncJob.skipped_hold.toLocaleString('ru-RU')}` +
                `, свой остаток ${priceSyncJob.skipped_own_stock.toLocaleString('ru-RU')}` +
                (showGapSkips ? `, отсеяно по Δ ${priceSyncJob.skipped_gap.toLocaleString('ru-RU')}` : '')
            );
        }

        try {
            const ctx = await buildPriceSyncFilterContext(filterRaw);
            priceSyncJob.applied_filters = ctx.applied_filters;
            priceSyncJob.phase = 'selecting';

            let workIds = null;
            let totalWork = 0;
            let showGapSkips = false;

            if (ctx.isGapFilterEnabled) {
                priceSyncJob.message = 'Отбираем товары по фильтру Δ (как в таблице)…';
                const workset = await resolvePriceSyncWorkset(ctx, {
                    shouldCancel: () =>
                        priceSyncJob.cancelRequested || priceSyncJob.job_serial !== serial,
                    onProgress: ({ scannedSql, matched, from_cache, loading }) => {
                        if (priceSyncJob.job_serial !== serial) return;
                        if (from_cache) {
                            priceSyncJob.message =
                                `Берём набор из таблицы (кэш Δ): ${Number(matched).toLocaleString('ru-RU')} товаров…`;
                            return;
                        }
                        if (loading) {
                            priceSyncJob.message = 'Считаем набор по Δ как при «Применить»…';
                            return;
                        }
                        priceSyncJob.message =
                            `Отбор Δ готов: подходит ${Number(matched).toLocaleString('ru-RU')}` +
                            ` (из SQL ${Number(scannedSql).toLocaleString('ru-RU')})…`;
                    }
                });
                if (workset.cancelled || priceSyncJob.cancelRequested) {
                    finishPriceSyncJob(
                        serial,
                        'cancelled',
                        `Остановлено на отборе Δ: просмотрено SQL ${workset.scannedSql}, подходит ${workset.total}`
                    );
                    return;
                }
                workIds = workset.matchedIds || [];
                totalWork = workIds.length;
                priceSyncJob.total_sql = totalWork;
                priceSyncJob.skipped_gap = workset.skipped_gap;
                showGapSkips = true;
                if (!totalWork) {
                    finishPriceSyncJob(
                        serial,
                        'done',
                        `Готово: по фильтру Δ нет товаров (SQL просмотрено ${workset.scannedSql}, вне Δ ${workset.skipped_gap})`
                    );
                    return;
                }
            } else {
                totalWork = await countPriceSyncCandidates(ctx);
                if (totalWork > PRICE_SYNC_HARD_MAX) {
                    finishPriceSyncJob(
                        serial,
                        'error',
                        `Слишком большая SQL-выборка (${totalWork.toLocaleString('ru-RU')} > ${PRICE_SYNC_HARD_MAX}). Сузьте фильтры.`
                    );
                    return;
                }
                priceSyncJob.total_sql = totalWork;
                if (!totalWork) {
                    finishPriceSyncJob(serial, 'done', 'Готово: по фильтрам нет товаров');
                    return;
                }
            }

            priceSyncJob.phase = 'writing';
            priceSyncJob.message =
                `К записи: ${totalWork.toLocaleString('ru-RU')}` +
                (showGapSkips
                    ? ` (отсеяно по Δ ${priceSyncJob.skipped_gap.toLocaleString('ru-RU')})`
                    : '') +
                `… (чанк ${PRICE_SYNC_CHUNK}, CMS×${PRICE_SYNC_CMS_CONCURRENCY})`;

            /** site_id → нужен сброс кэша Bitrix после пакетной записи */
            const bitrixDirtySiteIds = new Set();

            async function ensureSitePool(siteId) {
                const sid = Number(siteId);
                if (connPools.has(sid)) {
                    return { site: siteCache.get(sid), pool: connPools.get(sid) };
                }
                const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ?', [sid]);
                if (!sites.length) {
                    const err = new Error('Сайт не найден');
                    err.code = 'SITE_NOT_FOUND';
                    throw err;
                }
                const site = sites[0];
                const pool = [];
                for (let i = 0; i < PRICE_SYNC_CMS_CONCURRENCY; i += 1) {
                    // eslint-disable-next-line no-await-in-loop
                    const conn = await openCmsDbConnection(site, { connectTimeout: 10000, appDb: db });
                    pool.push(conn);
                }
                siteCache.set(sid, site);
                connPools.set(sid, pool);
                return { site, pool };
            }

            function takeSiteConn(siteId, slot) {
                const sid = Number(siteId);
                const pool = connPools.get(sid);
                if (!pool || !pool.length) {
                    const err = new Error('CMS pool not ready');
                    err.code = 'CMS_POOL_MISSING';
                    throw err;
                }
                const conn = pool[Math.abs(Number(slot) || 0) % pool.length];
                return { site: siteCache.get(sid), conn };
            }

            async function processRows(rows) {
                await Promise.all([
                    enrichWithCompetitorPrices(rows),
                    enrichRowsWithStickersAndMs(db, rows),
                ]);
                await applySiteWarehouseStockBySiteId(db, rows);

                const toWrite = [];
                for (const product of rows) {
                    if (priceSyncJob.cancelRequested) break;
                    priceSyncJob.scanned += 1;

                    // Без prefilter: Δ проверяем на лету. С prefilter — только страховка.
                    if (ctx.isGapFilterEnabled && !rowMatchesGapFilter(product, ctx.gapCfg)) {
                        if (!workIds) priceSyncJob.skipped_gap += 1;
                        continue;
                    }

                    if (isSaleActive(product) || isPriceHoldActive(product)) {
                        priceSyncJob.skipped_hold += 1;
                        continue;
                    }

                    // Свой остаток МС (> 0) — цену с конкурента не берём (маржа / своя).
                    if (isOwnMsStockBlockingCompetitor(product)) {
                        priceSyncJob.skipped_own_stock += 1;
                        continue;
                    }

                    const computed = computeCompetitorTargetPrice(
                        product,
                        pctRange.minPct,
                        pctRange.maxPct,
                        ctx.usdRate,
                        ctx.eurRate
                    );
                    if (!computed.ok) {
                        if (shouldClearOwnPriceWhenCompetitorEmpty(product)) {
                            toWrite.push({ product, clear: true });
                        } else {
                            priceSyncJob.skipped_no_competitor += 1;
                        }
                        continue;
                    }
                    toWrite.push({ product, computed, clear: false });
                }

                const siteIds = [...new Set(toWrite.map((x) => Number(x.product.site_id)).filter(Number.isFinite))];
                for (const sid of siteIds) {
                    if (priceSyncJob.cancelRequested) break;
                    // eslint-disable-next-line no-await-in-loop
                    await ensureSitePool(sid);
                }

                await mapPool(toWrite, PRICE_SYNC_CMS_CONCURRENCY, async (item, _idx, slot) => {
                    if (priceSyncJob.cancelRequested) return;
                    if (priceSyncJob.job_serial !== serial) return;
                    const { product, computed, clear } = item;
                    const code = String(product.sku || product.source_id || product.id || '?');
                    const finalPrice = clear ? 0 : computed.finalPrice;
                    const note = clear
                        ? 'bulk;cleared;stock=0;no_dm_mk_price'
                        : `bulk;from=${computed.selected.source};rnd=${computed.randomPct.toFixed(4)}%`;
                    try {
                        const { site, conn } = takeSiteConn(product.site_id, slot);
                        await applyPriceToCms(conn, site, product, finalPrice, {
                            deferStorefrontCacheClear: true,
                        });
                        if (String(site.cms_type || '').toLowerCase() === 'bitrix') {
                            bitrixDirtySiteIds.add(Number(product.site_id));
                        }
                        await db.query(
                            `UPDATE my_products
                             SET price = ?, comp_sync_by = ?, comp_sync_at = NOW(), comp_sync_note = ?, updated_at = NOW()
                             WHERE site_id = ? AND source_id = ?`,
                            [
                                finalPrice,
                                actorDisplayName,
                                note,
                                Number(product.site_id),
                                String(product.source_id || '')
                            ]
                        );
                        priceSyncJob.cms_ok += 1;
                        priceSyncJob.synced += 1;
                        if (clear) priceSyncJob.cleared_no_competitor += 1;
                    } catch (itemErr) {
                        priceSyncJob.cms_failed += 1;
                        if (priceSyncJob.errors.length < 20) {
                            priceSyncJob.errors.push({
                                code,
                                site_id: Number(product.site_id),
                                error: String(itemErr && itemErr.message ? itemErr.message : itemErr)
                            });
                        }
                    }
                });

                priceSyncJob.message = formatProgressMessage(totalWork, showGapSkips);
            }

            if (workIds) {
                for (let offset = 0; offset < workIds.length && !priceSyncJob.cancelRequested; offset += PRICE_SYNC_CHUNK) {
                    if (priceSyncJob.job_serial !== serial) return;
                    const slice = workIds.slice(offset, offset + PRICE_SYNC_CHUNK);
                    // eslint-disable-next-line no-await-in-loop
                    const rows = await fetchPriceSyncByIds(slice);
                    // eslint-disable-next-line no-await-in-loop
                    await processRows(rows);
                    // eslint-disable-next-line no-await-in-loop
                    await new Promise((resolve) => setImmediate(resolve));
                }
            } else {
                let cursorId = null;
                while (!priceSyncJob.cancelRequested) {
                    if (priceSyncJob.job_serial !== serial) return;
                    // eslint-disable-next-line no-await-in-loop
                    const rows = await fetchPriceSyncChunk(ctx, cursorId, PRICE_SYNC_CHUNK);
                    if (!rows.length) break;
                    const ids = rows.map((r) => Number(r.id)).filter(Number.isFinite);
                    cursorId = Math.min(...ids);
                    // eslint-disable-next-line no-await-in-loop
                    await processRows(rows);
                    // eslint-disable-next-line no-await-in-loop
                    await new Promise((resolve) => setImmediate(resolve));
                }
            }

            invalidateMyProductsCaches();

            if (bitrixDirtySiteIds.size > 0 && !priceSyncJob.cancelRequested) {
                priceSyncJob.message = 'Сброс кэша витрины Bitrix…';
                await flushBitrixStorefrontCaches(
                    siteCache,
                    [...bitrixDirtySiteIds],
                    priceSyncJob.errors
                );
            }

            if (priceSyncJob.cancelRequested) {
                finishPriceSyncJob(
                    serial,
                    'cancelled',
                    `Остановлено: ${formatProgressMessage(totalWork, showGapSkips)}`
                );
            } else {
                const cacheFails = (priceSyncJob.errors || []).filter((e) =>
                    String(e.error || '').startsWith('cache_clear')
                ).length;
                finishPriceSyncJob(
                    serial,
                    cacheFails ? 'error' : 'done',
                    (cacheFails
                        ? `Цены записаны ✓ ${priceSyncJob.cms_ok}, но кэш Bitrix НЕ сброшен (${cacheFails}). `
                        : '') + `Готово: ${formatProgressMessage(totalWork, showGapSkips)}`
                );
            }
        } catch (e) {
            console.error('Error in background price sync job:', e);
            finishPriceSyncJob(serial, 'error', `Ошибка: ${e.message || e}`);
        } finally {
            for (const pool of connPools.values()) {
                for (const conn of pool) {
                    try {
                        // eslint-disable-next-line no-await-in-loop
                        await conn.end();
                    } catch (_) {}
                }
            }
        }
    }

    // 4a. Ручная цена + заморозка / только заморозка / снятие
    router.post('/set-manual-price', async (req, res) => {
        const body = req.body || {};
        // F-MP-01: запись в боевую CMS только с confirm.
        if (body.confirm !== true && body.confirm !== 1 && body.confirm !== '1') {
            return res.status(400).json({
                error: 'Нужно confirm: true (подтверждение записи цены в CMS)',
                code: 'CONFIRM_REQUIRED',
            });
        }
        const { site_id, sku, source_id, price } = body;
        if (!site_id || (!sku && !source_id)) {
            return res.status(400).json({ error: 'Не указан site_id и идентификатор товара (source_id/sku)' });
        }
        const priceRaw = Number(String(price).replace(/\s/g, '').replace(',', '.'));
        if (!Number.isFinite(priceRaw) || priceRaw < 0) {
            return res.status(400).json({ error: 'Некорректная цена' });
        }
        const hold = resolvePriceHoldUntil(body);
        if (hold.error) {
            return res.status(400).json({ error: hold.error });
        }
        try {
            await ensureMyProductsPriceHoldColumns();
            const siteIdNum = Number(site_id);
            const product = await loadMyProductBySiteKey(siteIdNum, source_id, sku);
            if (!product) {
                return res.status(404).json({ error: 'Товар не найден' });
            }
            const converted = await convertManualPriceToProductCurrency(
                priceRaw,
                body.price_currency,
                product.currency || 'RUB'
            );
            if (converted.error) {
                return res.status(400).json({ error: converted.error });
            }
            const priceNum = converted.price;
            const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ?', [siteIdNum]);
            if (!sites.length) {
                return res.status(404).json({ error: 'Сайт не найден' });
            }
            const s = sites[0];
            const conn = await openCmsDbConnection(s, { connectTimeout: 10000, appDb: db });
            try {
                await applyPriceToCms(conn, s, product, priceNum);
            } finally {
                await conn.end();
            }
            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            const note =
                hold.days != null ? `manual;days=${hold.days}` : `manual;until=${hold.until.slice(0, 10)}`;
            await db.query(
                `UPDATE my_products
                 SET price = ?, price_hold_until = ?, price_hold_by = ?, price_hold_note = ?, updated_at = NOW()
                 WHERE site_id = ? AND source_id = ?`,
                [priceNum, hold.until, actorDisplayName, note, siteIdNum, String(product.source_id || '')]
            );
            invalidateMyProductsCaches();
            const [[meta]] = await db.query(
                `SELECT price, currency, price_hold_until, price_hold_by, price_hold_note, updated_at
                 FROM my_products WHERE site_id = ? AND source_id = ? LIMIT 1`,
                [siteIdNum, String(product.source_id || '')]
            );
            return res.json({
                success: true,
                message: converted.converted
                    ? 'Цена пересчитана в ' + converted.currency + ', записана в CMS, синк заморожен'
                    : 'Цена записана в CMS, синк с конкурентов заморожен',
                data: Object.assign({}, meta || {}, {
                    price_input: converted.input,
                    price_input_currency: converted.input_currency,
                    price_converted: converted.converted,
                }),
            });
        } catch (e) {
            console.error('Error set-manual-price:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/set-price-hold', async (req, res) => {
        const body = req.body || {};
        const { site_id, sku, source_id } = body;
        if (!site_id || (!sku && !source_id)) {
            return res.status(400).json({ error: 'Не указан site_id и идентификатор товара (source_id/sku)' });
        }
        const hold = resolvePriceHoldUntil(body);
        if (hold.error) {
            return res.status(400).json({ error: hold.error });
        }
        try {
            await ensureMyProductsPriceHoldColumns();
            const siteIdNum = Number(site_id);
            const product = await loadMyProductBySiteKey(siteIdNum, source_id, sku);
            if (!product) {
                return res.status(404).json({ error: 'Товар не найден' });
            }
            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            const note =
                hold.days != null ? `hold;days=${hold.days}` : `hold;until=${hold.until.slice(0, 10)}`;
            const oldUntil = product.price_hold_until || null;
            await db.query(
                `UPDATE my_products
                 SET price_hold_until = ?, price_hold_by = ?, price_hold_note = ?, updated_at = NOW()
                 WHERE site_id = ? AND source_id = ?`,
                [hold.until, actorDisplayName, note, siteIdNum, String(product.source_id || '')]
            );
            await logMyProductFieldChange(db, product, 'price_hold_until', oldUntil, hold.until, {
                action: 'set_hold',
                source: 'ui',
                login: actorLogin,
                name: actorDisplayName,
            });
            invalidateMyProductsCaches();
            const [[meta]] = await db.query(
                `SELECT price, currency, price_hold_until, price_hold_by, price_hold_note,
                        sticker_no_ru, sticker_discontinued, sticker_not_supplied, sticker_sale, updated_at
                 FROM my_products WHERE site_id = ? AND source_id = ? LIMIT 1`,
                [siteIdNum, String(product.source_id || '')]
            );
            return res.json({
                success: true,
                message: 'Синк цены с конкурентов заморожен',
                data: meta || {}
            });
        } catch (e) {
            console.error('Error set-price-hold:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/clear-price-hold', async (req, res) => {
        const body = req.body || {};
        const { site_id, sku, source_id } = body;
        if (!site_id || (!sku && !source_id)) {
            return res.status(400).json({ error: 'Не указан site_id и идентификатор товара (source_id/sku)' });
        }
        try {
            await ensureMyProductsPriceHoldColumns();
            await ensureMyProductStickerColumns(db);
            const siteIdNum = Number(site_id);
            const product = await loadMyProductBySiteKey(siteIdNum, source_id, sku);
            if (!product) {
                return res.status(404).json({ error: 'Товар не найден' });
            }
            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            const oldUntil = product.price_hold_until || null;
            await db.query(
                `UPDATE my_products
                 SET price_hold_until = NULL, price_hold_by = NULL, price_hold_note = NULL,
                     updated_at = NOW()
                 WHERE site_id = ? AND source_id = ?`,
                [siteIdNum, String(product.source_id || '')]
            );
            await logMyProductFieldChange(db, product, 'price_hold_until', oldUntil, null, {
                action: 'clear_hold',
                source: 'ui',
                login: actorLogin,
                name: actorDisplayName,
            });
            invalidateMyProductsCaches();
            return res.json({
                success: true,
                message:
                    'Заморозка снята. Акция «Скидка» (если есть) не тронута — она живёт своим сроком.',
                data: {
                    sticker_sale: as01(product.sticker_sale),
                    sale_price: product.sale_price != null ? Number(product.sale_price) : null,
                    sale_until: product.sale_until || null,
                },
            });
        } catch (e) {
            console.error('Error clear-price-hold:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    /**
     * Акционная «Скидка»: цена + срок → CMS, sticker_sale=1.
     * Приоритет над маржой от закупки и над обычной заморозкой при выгрузке.
     * Body: confirm, site_id, source_id|sku, price, hold_days|hold_until (срок акции).
     */
    router.post('/set-sale', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true && body.confirm !== 1 && body.confirm !== '1') {
            return res.status(400).json({
                error: 'Нужно confirm: true',
                code: 'CONFIRM_REQUIRED',
            });
        }
        const { site_id, sku, source_id, price } = body;
        if (!site_id || (!sku && !source_id)) {
            return res.status(400).json({
                error: 'Не указан site_id и идентификатор товара (source_id/sku)',
            });
        }
        const priceRaw = Number(String(price).replace(/\s/g, '').replace(',', '.'));
        if (!Number.isFinite(priceRaw) || priceRaw < 0) {
            return res.status(400).json({ error: 'Некорректная акционная цена' });
        }
        const untilRes = resolvePriceHoldUntil(body);
        if (untilRes.error) {
            return res.status(400).json({ error: untilRes.error });
        }
        try {
            await ensureMyProductStickerColumns(db);
            await ensureMyProductsPriceHoldColumns();
            const siteIdNum = Number(site_id);
            const product = await loadMyProductBySiteKey(siteIdNum, source_id, sku);
            if (!product) {
                return res.status(404).json({ error: 'Товар не найден' });
            }
            const converted = await convertManualPriceToProductCurrency(
                priceRaw,
                body.price_currency,
                product.currency || 'RUB'
            );
            if (converted.error) {
                return res.status(400).json({ error: converted.error });
            }
            const priceNum = converted.price;
            const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ?', [siteIdNum]);
            if (!sites.length) {
                return res.status(404).json({ error: 'Сайт не найден' });
            }
            const s = sites[0];
            const conn = await openCmsDbConnection(s, { connectTimeout: 10000, appDb: db });
            try {
                await applyPriceToCms(conn, s, product, priceNum);
            } finally {
                await conn.end();
            }
            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            const note =
                untilRes.days != null
                    ? `sale;days=${untilRes.days}`
                    : `sale;until=${untilRes.until.slice(0, 10)}`;
            const oldSale = as01(product.sticker_sale);
            const oldPrice = product.sale_price != null ? product.sale_price : product.price;
            const oldUntil = product.sale_until || null;
            const priceBeforeRaw = Number(product.price);
            const priceBefore =
                Number.isFinite(priceBeforeRaw) && priceBeforeRaw >= 0 ? priceBeforeRaw : null;
            const restoreOnEnd =
                body.restore_on_end === false ||
                body.restore_on_end === 0 ||
                body.restore_on_end === '0' ||
                body.restore_on_end === 'keep'
                    ? 0
                    : 1;
            await ensureMyProductStickerColumns(db);
            await db.query(
                `UPDATE my_products
                 SET price = ?, sticker_sale = 1, sale_price = ?, sale_until = ?,
                     sale_price_before = ?, sale_restore_on_end = ?, sale_restore_done = 0,
                     price_hold_note = COALESCE(price_hold_note, ?), updated_at = NOW()
                 WHERE site_id = ? AND source_id = ?`,
                [
                    priceNum,
                    priceNum,
                    untilRes.until,
                    priceBefore,
                    restoreOnEnd,
                    note,
                    siteIdNum,
                    String(product.source_id || ''),
                ]
            );
            await logMyProductFieldChange(db, product, 'sticker_sale', oldSale, 1, {
                action: 'set_sale',
                source: 'ui',
                login: actorLogin,
                name: actorDisplayName,
            });
            await logMyProductFieldChange(db, product, 'sale_price', oldPrice, priceNum, {
                action: 'set_sale',
                source: 'ui',
                login: actorLogin,
                name: actorDisplayName,
            });
            await logMyProductFieldChange(db, product, 'sale_until', oldUntil, untilRes.until, {
                action: 'set_sale',
                source: 'ui',
                login: actorLogin,
                name: actorDisplayName,
            });
            invalidateMyProductsCaches();
            await logMyProductFieldChange(db, product, 'sale_restore_on_end', null, restoreOnEnd, {
                action: 'set_sale',
                source: 'ui',
                login: actorLogin,
                name: actorDisplayName,
            });
            if (priceBefore != null) {
                await logMyProductFieldChange(db, product, 'sale_price_before', null, priceBefore, {
                    action: 'set_sale',
                    source: 'ui',
                    login: actorLogin,
                    name: actorDisplayName,
                });
            }
            const [[fresh]] = await db.query(
                `SELECT id, site_id, source_id, cms_product_id, sku, price, currency,
                        sticker_sale, sale_price, sale_until,
                        sale_price_before, sale_restore_on_end, sale_restore_done,
                        price_hold_until, price_hold_by, price_hold_note, updated_at
                 FROM my_products WHERE id = ? LIMIT 1`,
                [Number(product.id)]
            );
            const rows = [fresh || product];
            await enrichRowsWithStickersAndMs(db, rows);
            const cmsPid = Number((rows[0] && rows[0].cms_product_id) || product.cms_product_id);
            const cmsType = String((s && s.cms_type) || '').toLowerCase();
            let cms_sync = { queued: false, cms_type: cmsType || null };
            if (cmsType === 'webasyst' && Number.isFinite(cmsPid) && cmsPid > 0) {
                cms_sync = { queued: true, cms_type: 'webasyst', cms_product_id: cmsPid };
                setImmediate(() => {
                    Promise.resolve()
                        .then(() => {
                            const {
                                syncMyProductStickersToCms,
                            } = require('../lib/datagonMyProductStickersCmsSync');
                            return syncMyProductStickersToCms(db, {
                                siteId: siteIdNum,
                                cmsProductIds: [cmsPid],
                                // Цена акции уже в applyPriceToCms по одному SKU;
                                // полный прогон перетирал бы соседние артикулы карточки.
                                featuresOnly: true,
                            });
                        })
                        .catch((err) =>
                            console.warn(
                                '[set-sale→cms]',
                                err && err.message ? err.message : err
                            )
                        );
                });
            }
            return res.json({
                success: true,
                message: converted.converted
                    ? 'Акционная цена пересчитана в ' +
                      converted.currency +
                      ', записана в CMS, наклейка «Скидка» до ' +
                      untilRes.until
                    : 'Акционная цена записана в CMS, наклейка «Скидка» до ' + untilRes.until,
                data: Object.assign({}, rows[0] || {}, {
                    price_input: converted.input,
                    price_input_currency: converted.input_currency,
                    price_converted: converted.converted,
                }),
                cms_sync,
            });
        } catch (e) {
            console.error('Error set-sale:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/set-sticker', async (req, res) => {
        const body = req.body || {};
        const { site_id, sku, source_id } = body;
        if (!site_id || (!sku && !source_id)) {
            return res.status(400).json({ error: 'Не указан site_id и идентификатор товара (source_id/sku)' });
        }
        const patch = {};
        for (const f of STICKER_MANUAL_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(body, f)) patch[f] = body[f];
        }
        if (!Object.keys(patch).length) {
            return res.status(400).json({ error: 'Нет полей наклейки для изменения' });
        }
        try {
            await ensureMyProductsPriceHoldColumns();
            const siteIdNum = Number(site_id);
            const product = await loadMyProductBySiteKey(siteIdNum, source_id, sku);
            if (!product) {
                return res.status(404).json({ error: 'Товар не найден' });
            }
            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            const result = await setMyProductStickers(db, product, patch, {
                action: 'update',
                source: 'ui',
                login: actorLogin,
                name: actorDisplayName,
            });
            invalidateMyProductsCaches();
            const [[fresh]] = await db.query(
                `SELECT id, site_id, source_id, cms_product_id, sku, price, currency,
                        price_hold_until, sale_price, sale_until,
                        sticker_no_ru, sticker_discontinued, sticker_not_supplied, sticker_sale, updated_at
                 FROM my_products WHERE id = ? LIMIT 1`,
                [Number(product.id)]
            );
            const rows = [fresh || product];
            await enrichRowsWithStickersAndMs(db, rows);
            // Точечный догон Features только Webasyst (Альмамед). Bitrix-сайты — только флаг в Datagon.
            const cmsPid = Number((rows[0] && rows[0].cms_product_id) || product.cms_product_id);
            const siteNum = Number((rows[0] && rows[0].site_id) || product.site_id);
            const [[siteRow]] = await db.query(
                `SELECT id, name, cms_type FROM my_sites WHERE id = ? LIMIT 1`,
                [siteNum]
            );
            const cmsType = String((siteRow && siteRow.cms_type) || '').toLowerCase();
            let cms_sync = { queued: false, cms_type: cmsType || null };
            if (cmsType !== 'webasyst') {
                cms_sync = {
                    queued: false,
                    skipped: true,
                    cms_type: cmsType || null,
                    site_name: siteRow && siteRow.name ? String(siteRow.name) : null,
                    reason:
                        'Features dg_sticker_* пишутся только в Webasyst (Альмамед). На этом сайте галка сохранена в Datagon, на витрину не уходит.',
                };
            } else if (Number.isFinite(cmsPid) && cmsPid > 0 && Number.isFinite(siteNum) && siteNum > 0) {
                cms_sync = { queued: true, cms_type: 'webasyst', cms_product_id: cmsPid };
                setImmediate(() => {
                    Promise.resolve()
                        .then(() => {
                            const { syncMyProductStickersToCms } = require('../lib/datagonMyProductStickersCmsSync');
                            return syncMyProductStickersToCms(db, {
                                siteId: siteNum,
                                cmsProductIds: [cmsPid],
                                featuresOnly: true,
                            });
                        })
                        .then((r) => {
                            if (r && r.success === false) {
                                console.warn('[set-sticker→cms]', r.message || r.errors);
                            }
                        })
                        .catch((err) =>
                            console.warn(
                                '[set-sticker→cms]',
                                err && err.message ? err.message : err
                            )
                        );
                });
            } else {
                cms_sync = {
                    queued: false,
                    skipped: true,
                    cms_type: cmsType || null,
                    reason: 'Нет cms_product_id — догон Features пропущен',
                };
            }
            return res.json({
                success: true,
                changed: result.changed,
                data: rows[0],
                cms_sync,
            });
        } catch (e) {
            if (
                e &&
                (e.code === 'STICKER_SALE_REQUIRES_HOLD' ||
                    e.code === 'STICKER_SALE_REQUIRES_PRICE')
            ) {
                return res.status(400).json({ error: e.message, code: e.code });
            }
            console.error('Error set-sticker:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    /**
     * Снапшот «закупка МС > мин. ДМ/МК >1%» (мгновенно из БД).
     * Пересчёт — после stickers_cms или POST …/refresh.
     */
    router.get('/buy-vs-competitor-alerts', async (req, res) => {
        try {
            const out = await listBuyVsCompetitorAlerts(db, {
                siteId: req.query.site_id,
                limit: req.query.limit,
            });
            return res.json(out);
        } catch (e) {
            console.error('Error buy-vs-competitor-alerts:', e);
            return res.status(500).json({ success: false, error: e.message });
        }
    });

    router.post('/buy-vs-competitor-alerts/refresh', async (req, res) => {
        const t0 = Date.now();
        try {
            const body = req.body || {};
            const siteId =
                body.site_id != null
                    ? body.site_id
                    : req.query.site_id != null
                      ? req.query.site_id
                      : 'all';
            const rebuild = await rebuildBuyVsCompetitorAlerts(db, {
                siteId,
                source: 'ui_refresh',
            });
            const out = await listBuyVsCompetitorAlerts(db, {
                siteId,
                limit: body.limit || req.query.limit || 200,
            });
            return res.json({
                ...out,
                rebuilt: true,
                rebuild_duration_sec: rebuild.duration_sec,
                duration_sec: Number(((Date.now() - t0) / 1000).toFixed(2)),
            });
        } catch (e) {
            console.error('Error buy-vs-competitor-alerts refresh:', e);
            return res.status(500).json({ success: false, error: e.message });
        }
    });

    /** Справочник авторов правок в dg_my_products_log (для селекта журнала). */
    router.get('/log/actors', async (req, res) => {
        try {
            const actors = await listMyProductFieldLogActors(db);
            return res.json({ success: true, actors, field_labels: FIELD_LABELS });
        } catch (e) {
            console.error('Error my-products log actors:', e);
            return res.status(500).json({ success: false, error: e.message });
        }
    });

    /**
     * Глобальный журнал правок (наклейки / скидка / заморозка).
     * Query: actor, field, site_id, date_from, date_to, search, limit, offset.
     * Должен быть выше GET /:id/log.
     */
    router.get('/log', async (req, res) => {
        try {
            const out = await listMyProductFieldLogGlobal(db, {
                actor: req.query.actor,
                field: req.query.field,
                site_id: req.query.site_id,
                date_from: req.query.date_from,
                date_to: req.query.date_to,
                search: req.query.search,
                limit: req.query.limit,
                offset: req.query.offset,
            });
            return res.json({ success: true, ...out });
        } catch (e) {
            console.error('Error my-products log global:', e);
            return res.status(500).json({ success: false, error: e.message });
        }
    });

    router.get('/:id/log', async (req, res) => {
        try {
            const productId = Number(req.params.id);
            if (!Number.isFinite(productId) || productId <= 0) {
                return res.status(400).json({ error: 'Некорректный id' });
            }
            const out = await listMyProductFieldLog(db, {
                product_id: productId,
                field: req.query.field,
                limit: req.query.limit,
                offset: req.query.offset,
            });
            return res.json({ success: true, ...out });
        } catch (e) {
            console.error('Error my-products log:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    async function runBulkPriceHoldMutation(req, res, mode) {
        const startedAt = Date.now();
        const body = req.body || {};
        const q = { ...req.query, ...body };
        const dryRun =
            String(q.dry_run || '') === '1' || q.dry_run === true || q.dry_run === 1;
        const confirm =
            String(q.confirm || '') === '1' || q.confirm === true || q.confirm === 1;
        if (!dryRun && !confirm) {
            return res.status(400).json({
                error: 'confirm required (или dry_run=1)',
                code: 'CONFIRM_REQUIRED'
            });
        }
        let hold = null;
        if (mode === 'set') {
            hold = resolvePriceHoldUntil(body);
            if (hold.error) {
                return res.status(400).json({ error: hold.error });
            }
        }
        try {
            await ensureMyProductsPriceHoldColumns();
            await ensureMyProductStickerColumns(db);
            const ctx = await buildPriceSyncFilterContext(q);
            let ids = null;
            let total = 0;
            if (ctx.isGapFilterEnabled) {
                const workset = await collectPriceSyncGapMatchedIds(ctx, {});
                ids = workset.matchedIds || [];
                total = ids.length;
            } else {
                total = await countPriceSyncCandidates(ctx);
            }
            if (total > PRICE_SYNC_HARD_MAX) {
                return res.status(400).json({
                    success: false,
                    error: `Слишком большая выборка (${total} > ${PRICE_SYNC_HARD_MAX}). Сузьте фильтры.`,
                    code: 'SELECTION_TOO_LARGE',
                    total,
                    hard_max: PRICE_SYNC_HARD_MAX,
                    applied_filters: ctx.applied_filters,
                    duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
                });
            }

            let alreadyHeld = 0;
            let freeCount = 0;
            if (ids) {
                if (ids.length) {
                    const chunk = 500;
                    for (let i = 0; i < ids.length; i += chunk) {
                        const part = ids.slice(i, i + chunk);
                        const ph = part.map(() => '?').join(',');
                        // eslint-disable-next-line no-await-in-loop
                        const [cntRows] = await db.query(
                            `SELECT
                               SUM(CASE WHEN price_hold_until IS NOT NULL AND price_hold_until > NOW() THEN 1 ELSE 0 END) AS held,
                               SUM(CASE WHEN price_hold_until IS NULL OR price_hold_until <= NOW() THEN 1 ELSE 0 END) AS free_n
                             FROM my_products WHERE id IN (${ph})`,
                            part
                        );
                        alreadyHeld += Number(cntRows?.[0]?.held || 0);
                        freeCount += Number(cntRows?.[0]?.free_n || 0);
                    }
                }
            } else {
                const [cntRows] = await db.query(
                    `SELECT
                       SUM(CASE WHEN mp.price_hold_until IS NOT NULL AND mp.price_hold_until > NOW() THEN 1 ELSE 0 END) AS held,
                       SUM(CASE WHEN mp.price_hold_until IS NULL OR mp.price_hold_until <= NOW() THEN 1 ELSE 0 END) AS free_n
                     FROM my_products mp
                     ${ctx.joinSql}
                     ${ctx.whereSql}`,
                    ctx.params
                );
                alreadyHeld = Number(cntRows?.[0]?.held || 0);
                freeCount = Number(cntRows?.[0]?.free_n || 0);
            }

            const wouldSet = freeCount;
            const wouldClear = alreadyHeld;
            if (dryRun) {
                return res.json({
                    success: true,
                    dry_run: true,
                    mode,
                    total,
                    already_held: alreadyHeld,
                    free: freeCount,
                    would_hold: mode === 'set' ? wouldSet : 0,
                    would_clear: mode === 'clear' ? wouldClear : 0,
                    to_update: mode === 'set' ? wouldSet : wouldClear,
                    hold_days: hold && hold.days != null ? hold.days : null,
                    hold_until: hold ? hold.until : null,
                    applied_filters: ctx.applied_filters,
                    duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
                });
            }

            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            let affected = 0;
            if (mode === 'set') {
                const note =
                    hold.days != null ? `bulk;days=${hold.days}` : `bulk;until=${hold.until.slice(0, 10)}`;
                if (ids) {
                    const chunk = 500;
                    for (let i = 0; i < ids.length; i += chunk) {
                        const part = ids.slice(i, i + chunk);
                        if (!part.length) continue;
                        const ph = part.map(() => '?').join(',');
                        // eslint-disable-next-line no-await-in-loop
                        const [r] = await db.query(
                            `UPDATE my_products
                             SET price_hold_until = ?, price_hold_by = ?, price_hold_note = ?, updated_at = NOW()
                             WHERE id IN (${ph})
                               AND (price_hold_until IS NULL OR price_hold_until <= NOW())`,
                            [hold.until, actorDisplayName, note, ...part]
                        );
                        affected += Number(r.affectedRows || 0);
                    }
                } else {
                    const [r] = await db.query(
                        `UPDATE my_products mp
                         ${ctx.joinSql}
                         SET mp.price_hold_until = ?, mp.price_hold_by = ?, mp.price_hold_note = ?, mp.updated_at = NOW()
                         ${ctx.whereSql}
                           AND (mp.price_hold_until IS NULL OR mp.price_hold_until <= NOW())`,
                        [hold.until, actorDisplayName, note, ...ctx.params]
                    );
                    affected = Number(r.affectedRows || 0);
                }
            } else {
                if (ids) {
                    const chunk = 500;
                    for (let i = 0; i < ids.length; i += chunk) {
                        const part = ids.slice(i, i + chunk);
                        if (!part.length) continue;
                        const ph = part.map(() => '?').join(',');
                        // eslint-disable-next-line no-await-in-loop
                        const [r] = await db.query(
                            `UPDATE my_products
                             SET price_hold_until = NULL, price_hold_by = NULL, price_hold_note = NULL,
                                 updated_at = NOW()
                             WHERE id IN (${ph})
                               AND price_hold_until IS NOT NULL AND price_hold_until > NOW()`,
                            part
                        );
                        affected += Number(r.affectedRows || 0);
                    }
                } else {
                    const [r] = await db.query(
                        `UPDATE my_products mp
                         ${ctx.joinSql}
                         SET mp.price_hold_until = NULL, mp.price_hold_by = NULL, mp.price_hold_note = NULL,
                             mp.updated_at = NOW()
                         ${ctx.whereSql}
                           AND mp.price_hold_until IS NOT NULL AND mp.price_hold_until > NOW()`,
                        ctx.params
                    );
                    affected = Number(r.affectedRows || 0);
                }
            }
            invalidateMyProductsCaches();
            return res.json({
                success: true,
                dry_run: false,
                mode,
                total,
                already_held: alreadyHeld,
                free: freeCount,
                held: mode === 'set' ? affected : 0,
                cleared: mode === 'clear' ? affected : 0,
                to_update: affected,
                hold_days: hold && hold.days != null ? hold.days : null,
                hold_until: hold ? hold.until : null,
                applied_filters: ctx.applied_filters,
                duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
            });
        } catch (e) {
            console.error(`Error price-hold-bulk (${mode}):`, e);
            return res.status(500).json({
                error: e.message,
                duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
            });
        }
    }

    router.post('/set-price-hold-bulk', (req, res) => runBulkPriceHoldMutation(req, res, 'set'));
    router.post('/clear-price-hold-bulk', (req, res) => runBulkPriceHoldMutation(req, res, 'clear'));

    // 4. Обновление цены на сайте от цены конкурента с рандомным шагом
    router.post('/sync-price-from-competitor', async (req, res) => {
        const body = req.body || {};
        // F-MP-01: запись в CMS с confirm (bulk уже требует confirm).
        if (body.confirm !== true && body.confirm !== 1 && body.confirm !== '1') {
            return res.status(400).json({
                error: 'Нужно confirm: true',
                code: 'CONFIRM_REQUIRED',
            });
        }
        const { site_id, sku, source_id, random_min_pct, random_max_pct } = body;
        if (!site_id || (!sku && !source_id)) {
            return res.status(400).json({ error: 'Не указан site_id и идентификатор товара (source_id/sku)' });
        }
        const pctRange = normalizeRandomPctRange(random_min_pct, random_max_pct);
        if (pctRange.error) {
            return res.status(400).json({ error: pctRange.error });
        }

        try {
            await ensureMyProductsSyncAuditColumns();
            await ensureMyProductsPriceHoldColumns();
            const siteIdNum = Number(site_id);
            const product = await loadMyProductBySiteKey(siteIdNum, source_id, sku);
            if (!product) {
                return res.status(404).json({ error: 'Товар не найден' });
            }
            if (isSaleActive(product)) {
                return res.status(409).json({
                    success: false,
                    error:
                        'Акция «Скидка» активна — синк с конкурента отключён до ' +
                        String(product.sale_until || product.price_hold_until || '').slice(0, 10),
                    code: 'SALE_ACTIVE',
                    sale_until: product.sale_until || null,
                    sale_price:
                        product.sale_price != null ? Number(product.sale_price) : null,
                });
            }
            if (isPriceHoldActive(product)) {
                return res.status(409).json({
                    success: false,
                    error: 'Цена заморожена вручную — синк с конкурента отключён до ' +
                        String(product.price_hold_until || '').slice(0, 10),
                    code: 'PRICE_HOLD_ACTIVE',
                    price_hold_until: product.price_hold_until,
                    price_hold_by: product.price_hold_by || null
                });
            }
            await Promise.all([
                enrichWithCompetitorPrices([product]),
                enrichRowsWithStickersAndMs(db, [product]),
            ]);
            await applySiteWarehouseStockBySiteId(db, [product]);
            if (isOwnMsStockBlockingCompetitor(product)) {
                return res.status(409).json({
                    success: false,
                    error:
                        'Синк с конкурента отключён: есть свой остаток МС (' +
                        Number(product.sticker_ms_stock) +
                        '). Цена задаётся маржой / вручную.',
                    code: 'OWN_MS_STOCK_BLOCK',
                    sticker_ms_stock: Number(product.sticker_ms_stock),
                });
            }

            const fxSnap = snapshotFx();
            const usdRate = Number(fxSnap.usd_to_rub || 90);
            const eurRate = Number(fxSnap.eur_to_rub || 100);
            const computed = computeCompetitorTargetPrice(
                product,
                pctRange.minPct,
                pctRange.maxPct,
                usdRate,
                eurRate
            );
            const clearOwn = !computed.ok && shouldClearOwnPriceWhenCompetitorEmpty(product);
            if (!computed.ok && !clearOwn) {
                return res.status(400).json({ error: computed.error });
            }

            const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ?', [siteIdNum]);
            if (!sites.length) {
                return res.status(404).json({ error: 'Сайт не найден' });
            }
            const s = sites[0];
            const finalPrice = clearOwn ? 0 : computed.finalPrice;
            const syncNote = clearOwn
                ? 'cleared;stock=0;no_dm_mk_price'
                : `from=${computed.selected.source};rnd=${computed.randomPct.toFixed(4)}%`;
            const conn = await openCmsDbConnection(s, { connectTimeout: 10000, appDb: db });
            try {
                await applyPriceToCms(conn, s, product, finalPrice);
            } finally {
                await conn.end();
            }

            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            await db.query(
                `UPDATE my_products
                 SET price = ?, comp_sync_by = ?, comp_sync_at = NOW(), comp_sync_note = ?, updated_at = NOW()
                 WHERE site_id = ? AND source_id = ?`,
                [
                    finalPrice,
                    actorDisplayName,
                    syncNote,
                    siteIdNum,
                    String(product.source_id || '')
                ]
            );
            invalidateMyProductsCaches();

            const [[syncMeta]] = await db.query(
                `SELECT price, currency, comp_sync_at, comp_sync_by, comp_sync_note, updated_at
                 FROM my_products
                 WHERE site_id = ? AND source_id = ?
                 LIMIT 1`,
                [siteIdNum, String(product.source_id || '')]
            );

            return res.json({
                success: true,
                message: clearOwn
                    ? 'Остаток 0 и у конкурента нет цены — своя цена снята'
                    : 'Цена обновлена от конкурента',
                cleared: clearOwn,
                data: {
                    ...(syncMeta || {}),
                    competitor_source: clearOwn ? null : computed.selected.source,
                    competitor_price_rub: clearOwn ? null : Number(computed.selected.rub.toFixed(2)),
                    random_pct: clearOwn ? null : Number(computed.randomPct.toFixed(4)),
                    target_price: finalPrice,
                    target_currency: product.currency || 'RUB',
                    synced_by: actorDisplayName
                }
            });
        } catch (e) {
            console.error('Error syncing price from competitor:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    // 4b. Массовая синхронизация цены: dry_run (быстрый COUNT) или confirm (фон + чанки)
    router.post('/sync-price-from-competitor-bulk', async (req, res) => {
        const startedAt = Date.now();
        const body = req.body || {};
        const q = { ...req.query, ...body };
        const dryRun =
            String(q.dry_run || '') === '1' ||
            q.dry_run === true ||
            q.dry_run === 1;
        const confirm =
            String(q.confirm || '') === '1' ||
            q.confirm === true ||
            q.confirm === 1;

        if (!dryRun && !confirm) {
            return res.status(400).json({
                error: 'confirm required (или dry_run=1)',
                code: 'CONFIRM_REQUIRED'
            });
        }

        const pctRange = normalizeRandomPctRange(q.random_min_pct ?? body.random_min_pct, q.random_max_pct ?? body.random_max_pct);
        if (pctRange.error) {
            return res.status(400).json({ error: pctRange.error });
        }

        try {
            await ensureMyProductsSyncAuditColumns();
            const ctx = await buildPriceSyncFilterContext(q);

            if (dryRun) {
                // Быстрый COUNT: полный отбор по Δ делаем в фоне (phase selecting), иначе UI «висит» на кнопке.
                const totalSql = await countPriceSyncCandidates(ctx);
                return res.json({
                    success: true,
                    dry_run: true,
                    mode: 'background',
                    total: totalSql,
                    total_sql: totalSql,
                    scanned_sql: totalSql,
                    skipped_gap: null,
                    gap_prefiltered: false,
                    to_update: null,
                    would_update: null,
                    estimate_exact: false,
                    note: ctx.isGapFilterEnabled
                        ? `SQL по фильтрам: ${totalSql.toLocaleString('ru-RU')}. Фильтр Δ применится в фоне перед записью (как в таблице) — к обработке пойдёт только подходящее; «вне Δ» отсеется на отборе.`
                        : 'Confirmed-матч ≠ цена Dealmed/Медкомплекс: к записи идут только товары с ценой ДМ/МК > 0. Точное число «без цены ДМ/МК» станет известно в процессе.',
                    skipped: null,
                    no_competitor: null,
                    no_dm_mk_price: null,
                    hard_max: PRICE_SYNC_HARD_MAX,
                    chunk_size: PRICE_SYNC_CHUNK,
                    cms_concurrency: PRICE_SYNC_CMS_CONCURRENCY,
                    applied_filters: ctx.applied_filters,
                    gap_filter_enabled: ctx.isGapFilterEnabled ? 1 : 0,
                    random_min_pct: pctRange.minPct,
                    random_max_pct: pctRange.maxPct,
                    duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
                });
            }

            if (priceSyncJob.active) {
                return res.status(409).json({
                    success: false,
                    error: 'Массовая синхронизация цен уже выполняется',
                    code: 'ALREADY_RUNNING',
                    status: priceSyncJobPayload()
                });
            }

            let totalForStart = 0;
            if (!ctx.isGapFilterEnabled) {
                totalForStart = await countPriceSyncCandidates(ctx);
                if (totalForStart <= 0) {
                    return res.json({
                        success: true,
                        started: false,
                        dry_run: false,
                        total: 0,
                        total_sql: 0,
                        message: 'По фильтрам нет товаров',
                        applied_filters: ctx.applied_filters,
                        status: priceSyncJobPayload(),
                        duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
                    });
                }
                if (totalForStart > PRICE_SYNC_HARD_MAX) {
                    return res.status(400).json({
                        success: false,
                        error: `Слишком большая SQL-выборка (${totalForStart} > ${PRICE_SYNC_HARD_MAX}). Сузьте фильтры.`,
                        code: 'SELECTION_TOO_LARGE',
                        total_sql: totalForStart,
                        hard_max: PRICE_SYNC_HARD_MAX,
                        applied_filters: ctx.applied_filters
                    });
                }
            }

            const actorLogin = resolveActorName(req);
            const actorDisplayName = await resolveActorDisplayName(actorLogin);
            const serial = Number(priceSyncJob.job_serial || 0) + 1;
            resetPriceSyncJob(serial, {
                applied_filters: ctx.applied_filters,
                minPct: pctRange.minPct,
                maxPct: pctRange.maxPct,
                actorDisplayName,
                total_sql: totalForStart
            });
            if (ctx.isGapFilterEnabled) {
                priceSyncJob.phase = 'selecting';
                priceSyncJob.message = 'Отбираем товары по фильтру Δ…';
            }

            setImmediate(() => {
                runPriceSyncJob(serial, q, pctRange, actorDisplayName).catch((e) => {
                    console.error('price sync job crash:', e);
                    finishPriceSyncJob(serial, 'error', `Ошибка: ${e.message || e}`);
                });
            });

            return res.json({
                success: true,
                started: true,
                dry_run: false,
                mode: 'background',
                total: totalForStart,
                total_sql: totalForStart,
                message: ctx.isGapFilterEnabled
                    ? 'Фоновая синхронизация цен запущена (сначала отбор по Δ)'
                    : 'Фоновая синхронизация цен запущена',
                status: priceSyncJobPayload(),
                duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
            });
        } catch (e) {
            console.error('Error starting bulk price sync:', e);
            if (e && e.code === 'SELECTION_TOO_LARGE') {
                return res.status(400).json({
                    success: false,
                    error: e.message,
                    code: 'SELECTION_TOO_LARGE',
                    total_sql: e.matched,
                    hard_max: PRICE_SYNC_HARD_MAX,
                    duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
                });
            }
            return res.status(500).json({
                error: e.message,
                duration_sec: Number(((Date.now() - startedAt) / 1000).toFixed(2))
            });
        }
    });

    router.get('/sync-price-from-competitor-bulk-status', (req, res) => {
        res.json({ success: true, status: priceSyncJobPayload() });
    });

    router.post('/sync-price-from-competitor-bulk-stop', (req, res) => {
        if (!priceSyncJob.active) {
            return res.json({ success: true, stopped: false, status: priceSyncJobPayload() });
        }
        priceSyncJob.cancelRequested = true;
        priceSyncJob.message = 'Останавливаем…';
        return res.json({ success: true, stopped: true, status: priceSyncJobPayload() });
    });

    _priceCompSyncControls = {
        isActive: () => !!priceSyncJob.active,
        getState: () => priceSyncJobPayload(),
        /**
         * Старт той же фоновой задачи, что POST …-bulk?confirm=1.
         * @param {object} filters
         * @param {string} actorDisplayName
         */
        startFromFilters: async (filters, actorDisplayName) => {
            if (priceSyncJob.active) {
                return { started: false, reason: 'already_running', status: priceSyncJobPayload() };
            }
            const q = filters || {};
            const pctRange = normalizeRandomPctRange(q.random_min_pct, q.random_max_pct);
            if (pctRange.error) {
                return { started: false, error: pctRange.error };
            }
            await ensureMyProductsSyncAuditColumns();
            const ctx = await buildPriceSyncFilterContext(q);

            let totalForStart = 0;
            if (!ctx.isGapFilterEnabled) {
                totalForStart = await countPriceSyncCandidates(ctx);
                if (totalForStart <= 0) {
                    return {
                        started: false,
                        reason: 'empty',
                        total_sql: 0,
                        status: priceSyncJobPayload(),
                        applied_filters: ctx.applied_filters
                    };
                }
                if (totalForStart > PRICE_SYNC_HARD_MAX) {
                    return {
                        started: false,
                        reason: 'too_large',
                        total_sql: totalForStart,
                        hard_max: PRICE_SYNC_HARD_MAX,
                        error: `Слишком большая SQL-выборка (${totalForStart} > ${PRICE_SYNC_HARD_MAX})`
                    };
                }
            }

            const actor = String(actorDisplayName || 'auto-sync').trim() || 'auto-sync';
            const serial = Number(priceSyncJob.job_serial || 0) + 1;
            resetPriceSyncJob(serial, {
                applied_filters: ctx.applied_filters,
                minPct: pctRange.minPct,
                maxPct: pctRange.maxPct,
                actorDisplayName: actor,
                total_sql: totalForStart
            });
            if (ctx.isGapFilterEnabled) {
                priceSyncJob.phase = 'selecting';
                priceSyncJob.message = 'Отбираем товары по фильтру Δ…';
            }
            setImmediate(() => {
                runPriceSyncJob(serial, q, pctRange, actor).catch((e) => {
                    console.error('price sync job crash:', e);
                    finishPriceSyncJob(serial, 'error', `Ошибка: ${e.message || e}`);
                });
            });
            return {
                started: true,
                total_sql: totalForStart,
                status: priceSyncJobPayload()
            };
        }
    };

    return router;
}

function buildPriceCompFiltersFromSettings(appSettings) {
    const s = appSettings || {};
    return {
        site_id: String(s.auto_sync_price_comp_site_id || 'all'),
        status: 'all',
        source_enabled: 'all',
        ms_linked: 'all',
        search: '',
        match_audit: String(s.auto_sync_price_comp_match_audit || 'confirmed'),
        gap_filter_enabled: '0',
        gap_exclude_zero: '1',
        gap_competitor: 'all',
        gap_min_pct: '-100',
        gap_max_pct: '100',
        stock_min: String(s.auto_sync_price_comp_stock_min != null ? s.auto_sync_price_comp_stock_min : '0'),
        stock_max: String(s.auto_sync_price_comp_stock_max != null ? s.auto_sync_price_comp_stock_max : '1000'),
        random_min_pct: String(s.auto_sync_price_comp_rand_min != null ? s.auto_sync_price_comp_rand_min : '0.1'),
        random_max_pct: String(s.auto_sync_price_comp_rand_max != null ? s.auto_sync_price_comp_rand_max : '0.99')
    };
}

/**
 * Запуск из автосинка / «Запустить сейчас». Роутер должен быть уже смонтирован.
 */
myProductsRouterFactory.triggerPriceCompSyncFromSettings = async function triggerPriceCompSyncFromSettings(
    appSettings,
    opts
) {
    if (!_priceCompSyncControls || typeof _priceCompSyncControls.startFromFilters !== 'function') {
        throw new Error('my-products router not initialized (price_comp_sync)');
    }
    const filters = buildPriceCompFiltersFromSettings(appSettings);
    const actor = (opts && opts.actorDisplayName) || 'auto-sync';
    return _priceCompSyncControls.startFromFilters(filters, actor);
};

myProductsRouterFactory.getPriceCompSyncState = function getPriceCompSyncState() {
    if (!_priceCompSyncControls) {
        return { active: false, phase: 'idle', message: 'роутер не инициализирован' };
    }
    return _priceCompSyncControls.getState();
};

myProductsRouterFactory.isPriceCompSyncActive = function isPriceCompSyncActive() {
    return !!( _priceCompSyncControls && _priceCompSyncControls.isActive());
};

module.exports = myProductsRouterFactory;