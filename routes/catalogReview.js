'use strict';

const express = require('express');
const { openCmsDbConnection } = require('../lib/datagonCmsDb');
const { deactivateProductInCms, activateProductInCms } = require('../lib/datagonCmsPriceWrite');
const { setMyProductStickers, enrichRowsWithStickersAndMs, ensureMyProductStickerColumns, ensureMyProductFieldLogTable } = require('../lib/datagonMyProductStickers');
const { applySiteWarehouseStockBySiteId } = require('../lib/datagonMyProductOwnStockPriceGuard');
const {
    getArchiveParentCategoryIndex,
    summarizeParentCategories,
    productIdsForRoot,
} = require('../lib/datagonMatchArchiveCategories');

const { CHECK_KEYS, CHECK_STATUSES, COMMENT_SCOPES, badRequest, validateDecision, parseChecks, canAccessReview, decisionWorkflow, siteAction } = require('../lib/catalogReviewValidation');
const { invalidateMyProductsCaches } = require('../lib/datagonMyProductsCache');
const { queueReviewStickerSync } = require('../lib/catalogReviewStickerSync');
const { getCatalogReviewSyncMeta } = require('../lib/catalogReviewSyncRevision');
const SALES_SPECIALTY = 'Менеджер по продажам';
const CONTENT_SPECIALTY = 'Контент-Менеджер';
const CONTENT_HEAD_SPECIALTY = 'Руководитель контент отдела';

module.exports = function catalogReviewRouter(db) {
    const router = express.Router();

    let schemaPromise;
    function ensureSchema() {
        if (!schemaPromise) schemaPromise = migrateSchema().catch((error) => {
            schemaPromise = null;
            throw error;
        });
        return schemaPromise;
    }

    async function migrateSchema() {
        await db.query(`
            CREATE TABLE IF NOT EXISTS dg_catalog_review (
                id INT AUTO_INCREMENT PRIMARY KEY,
                lane VARCHAR(8) NOT NULL DEFAULT 'out',
                my_site_id INT NOT NULL,
                my_product_id INT NOT NULL,
                parent_category_id INT NULL,
                parent_category_name VARCHAR(255) NULL,
                status VARCHAR(32) NOT NULL DEFAULT 'unassigned',
                decision VARCHAR(32) NULL,
                sales_user_id INT NULL,
                content_user_id INT NULL,
                decision_by INT NULL,
                decision_at DATETIME NULL,
                decision_note VARCHAR(500) NULL,
                content_note VARCHAR(500) NULL,
                stock_qty DECIMAL(18,3) NULL,
                applied_at DATETIME NULL,
                applied_by INT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uq_dg_catalog_review (lane, my_site_id, my_product_id),
                KEY idx_dg_catalog_review_status (lane, status),
                KEY idx_dg_catalog_review_sales (sales_user_id),
                KEY idx_dg_catalog_review_content (content_user_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
        const [contentCols] = await db.query(
            `SHOW COLUMNS FROM dg_catalog_review LIKE 'content_status'`
        );
        if (!contentCols.length) {
            try {
                await db.query(`ALTER TABLE dg_catalog_review ADD COLUMN content_status VARCHAR(16) NULL AFTER status`);
            } catch (error) {
                if (error.code !== 'ER_DUP_FIELDNAME') throw error;
            }
        }
        const [columns] = await db.query('SHOW COLUMNS FROM dg_catalog_review');
        const columnNames = new Set(columns.map((column) => column.Field));
        for (const [name, definition] of [
            ['replacement_kind', 'VARCHAR(8) NULL'],
            ['replacement_url', 'VARCHAR(2048) NULL'],
            ['checks_json', 'JSON NULL'],
        ]) {
            if (!columnNames.has(name)) {
                try {
                    await db.query(`ALTER TABLE dg_catalog_review ADD COLUMN ${name} ${definition}`);
                } catch (error) {
                    // Another process may have completed the same idempotent migration.
                    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
                }
            }
        }
        await db.query(`
            CREATE TABLE IF NOT EXISTS dg_catalog_review_comment (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                review_id INT NOT NULL,
                body TEXT NOT NULL,
                scope VARCHAR(16) NOT NULL DEFAULT 'general',
                created_by INT NULL,
                created_by_name VARCHAR(255) NULL,
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                KEY idx_dg_cr_comment_review (review_id, id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
        await db.query(`
            CREATE TABLE IF NOT EXISTS dg_catalog_review_owner (
                my_site_id INT NOT NULL,
                parent_category_id INT NOT NULL,
                parent_category_name VARCHAR(255) NULL,
                sales_user_id INT NULL,
                content_user_id INT NULL,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (my_site_id, parent_category_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
        await db.query(`
            CREATE TABLE IF NOT EXISTS dg_catalog_review_log (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                review_id INT NOT NULL,
                field VARCHAR(64) NOT NULL,
                old_value VARCHAR(500) NULL,
                new_value VARCHAR(500) NULL,
                action VARCHAR(32) NOT NULL DEFAULT 'set',
                changed_by_user_id INT NULL,
                changed_by_name VARCHAR(255) NULL,
                changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                KEY idx_dg_cr_log_review (review_id, changed_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    function actor(req) {
        const a = req.datagonActor || {};
        const specialtyName = String(a.specialty_name || '').trim();
        const isAdmin = String(a.username || '') === 'admin'
            || specialtyName.toLowerCase() === 'полный доступ';
        const isContentHead = specialtyName.toLowerCase() === CONTENT_HEAD_SPECIALTY.toLowerCase();
        return {
            id: Number(a.id) || 0,
            username: String(a.username || '').trim(),
            full_name: String(a.full_name || '').trim(),
            specialty_name: specialtyName || null,
            isAdmin,
            isContentHead,
            can_decide_any: isAdmin || isContentHead,
        };
    }

    function parseIds(raw) {
        const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,\s]+/);
        const out = [];
        const seen = new Set();
        for (const part of list) {
            const n = parseInt(String(part), 10);
            if (!Number.isFinite(n) || n <= 0 || seen.has(n)) continue;
            seen.add(n);
            out.push(n);
            if (out.length >= 500) break;
        }
        return out;
    }

    async function usersBySpecialty(name) {
        const [rows] = await db.query(
            `SELECT u.id, u.username, u.full_name, s.name AS specialty_name
               FROM users u
               INNER JOIN specialties s ON s.id = u.specialty_id
              WHERE COALESCE(u.is_archived, 0) = 0
                AND LOWER(TRIM(s.name)) = LOWER(?)
              ORDER BY COALESCE(NULLIF(TRIM(u.full_name), ''), u.username)`,
            [name]
        );
        return (rows || []).map((u) => ({
            id: Number(u.id),
            username: u.username,
            full_name: u.full_name || '',
            label: String(u.full_name || u.username || '').trim(),
            specialty_name: u.specialty_name || '',
        }));
    }

    async function loadReviewRows(ids) {
        if (!ids.length) return [];
        const [rows] = await db.query(
            `SELECT r.*, mp.sku, mp.name AS product_name, mp.price, mp.currency, mp.source_id,
                    mp.cms_product_id, mp.source_enabled, mp.site_id
               FROM dg_catalog_review r
               JOIN my_products mp ON mp.id = r.my_product_id AND mp.site_id = r.my_site_id
              WHERE r.id IN (${ids.map(() => '?').join(',')})`,
            ids
        );
        return rows || [];
    }

    async function attachStock(rows) {
        const products = (rows || []).map((r) => ({
            id: r.my_product_id,
            site_id: r.my_site_id,
            sku: r.sku,
            cms_product_id: r.cms_product_id,
            source_id: r.source_id,
        }));
        await enrichRowsWithStickersAndMs(db, products);
        await applySiteWarehouseStockBySiteId(db, products);
        const byId = new Map(products.map((p) => [Number(p.id), p]));
        for (const row of rows || []) {
            const p = byId.get(Number(row.my_product_id));
            const n = p ? Number(p.sticker_ms_stock) : NaN;
            row.stock_qty_live = Number.isFinite(n) ? n : null;
            row.sticker_discontinued = p ? p.sticker_discontinued : null;
            row.sticker_not_supplied = p ? p.sticker_not_supplied : null;
        }
        return rows;
    }

    function canSales(row, who) {
        return who.isAdmin || who.isContentHead || (who.id > 0 && Number(row.sales_user_id) === who.id);
    }
    function canContent(row, who) {
        return who.isAdmin || who.isContentHead || (who.id > 0 && Number(row.content_user_id) === who.id);
    }
    function canDecide(row, who) {
        // Решение: менеджер продаж строки или руководитель контент-отдела (все строки)
        return who.isAdmin || who.isContentHead || (who.id > 0 && Number(row.sales_user_id) === who.id);
    }

    const REVIEW_LOG_LABELS = {
        decision: 'Решение',
        decision_note: 'Комментарий к аналогу',
        sales_user_id: 'Менеджер',
        content_user_id: 'Контент',
        content_status: 'Статус контента',
        status: 'Статус',
        content_note: 'Комментарий контента',
        replacement_kind: 'Вид замены',
        replacement_url: 'URL аналога',
        comment: 'Комментарий',
        ...Object.fromEntries([...CHECK_KEYS].map((key) => ['checks.' + key, 'Проверка: ' + key])),
    };
    const DECISION_LABELS = {
        keep: 'Оставить включенным',
        keep_as_is: 'Оставить тек. состояние',
        discontinued: 'Снят / аналог',
        not_supplied: 'Не поставляется',
        deactivate: 'Деактивировать',
        add_site: 'Добавить на сайт',
        do_not_add: 'Не добавлять',
        needs_review: 'Нужно уточнение',
    };
    const CONTENT_STATUS_LABELS = { new: 'Не выбрано', working: 'Не выбрано', done: 'Готово' };
    const ROW_STATUS_LABELS = {
        unassigned: 'Не распределено',
        with_sales: 'У менеджера',
        with_content: 'У контента',
        done: 'Готово',
    };

    function clipLog(value) {
        if (value == null) return null;
        const text = String(value).trim();
        return text ? text.slice(0, 500) : null;
    }

    async function userNameMap(ids) {
        const clean = [...new Set(ids.map((id) => Number(id)).filter((id) => id > 0))];
        const map = new Map();
        if (!clean.length) return map;
        const [rows] = await db.query(
            `SELECT id, full_name, username FROM users WHERE id IN (${clean.map(() => '?').join(',')})`,
            clean
        );
        for (const row of rows || []) {
            map.set(Number(row.id), String(row.full_name || row.username || '').trim() || ('#' + row.id));
        }
        return map;
    }

    async function writeReviewLogs(who, entries, writer = db) {
        const list = (entries || []).filter((entry) => {
            if (!entry || !entry.reviewId || !entry.field) return false;
            return clipLog(entry.oldValue) !== clipLog(entry.newValue);
        });
        if (!list.length) return;
        const name = String((who && (who.full_name || who.username)) || '').trim() || null;
        for (const entry of list) {
            await writer.query(
                `INSERT INTO dg_catalog_review_log
                    (review_id, field, old_value, new_value, action, changed_by_user_id, changed_by_name)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    entry.reviewId,
                    entry.field,
                    clipLog(entry.oldValue),
                    clipLog(entry.newValue),
                    entry.action || 'set',
                    who && who.id ? who.id : null,
                    name,
                ]
            );
        }
    }

    async function setReviewStickers(row, who, patch, writer = db) {
        const [products] = await writer.query(
            `SELECT sticker_discontinued, sticker_not_supplied FROM my_products WHERE id = ? AND site_id = ? LIMIT 1 FOR UPDATE`,
            [row.my_product_id, row.my_site_id]
        );
        if (!products.length) throw new Error('Товар не найден для обновления наклеек');
        const product = {
            ...products[0],
            id: row.my_product_id,
            site_id: row.my_site_id,
            source_id: row.source_id,
            cms_product_id: row.cms_product_id,
            sku: row.sku,
        };
        await setMyProductStickers(writer, product, patch, {
            action: 'update',
            source: 'catalog-review',
            login: who.username,
            name: who.full_name || who.username,
        });
    }

    async function syncReviewStickers(row, who, patch) {
        await setReviewStickers(row, who, patch);
        invalidateMyProductsCaches();
        await queueReviewStickerSync(db, row);
    }

    async function applyDecisionToSite(row, who, decision) {
        if (!['activate', 'deactivate', 'discontinued', 'not_supplied', 'clear_stickers'].includes(decision)) {
            throw new Error('Решение не предусматривает изменения CMS');
        }
        if (decision === 'discontinued' || decision === 'not_supplied') {
            await syncReviewStickers(row, who, decision === 'discontinued'
                ? { sticker_discontinued: 1, sticker_not_supplied: 0 }
                : { sticker_not_supplied: 1, sticker_discontinued: 0 });
            return;
        }
        if (decision === 'clear_stickers') {
            await syncReviewStickers(row, who, { sticker_discontinued: 0, sticker_not_supplied: 0 });
            return;
        }
        const product = {
            id: row.my_product_id,
            site_id: row.my_site_id,
            source_id: row.source_id,
            cms_product_id: row.cms_product_id,
            sku: row.sku,
        };
        const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ? LIMIT 1', [row.my_site_id]);
        if (!sites.length) throw new Error('Сайт не найден');
        const conn = await openCmsDbConnection(sites[0], { appDb: db, connectTimeout: 10000 });
        try {
            if (decision === 'activate') {
                await activateProductInCms(conn, sites[0], product);
            } else {
                await deactivateProductInCms(conn, sites[0], product);
            }
        } finally {
            try { await conn.end(); } catch (_) {}
        }
        await db.query(
            `UPDATE my_products SET source_enabled = ?, updated_at = NOW() WHERE id = ? AND site_id = ?`,
            [decision === 'activate' ? 1 : 0, row.my_product_id, row.my_site_id]
        );
    }

    async function archiveSkuRows(mySiteId) {
        const [rows] = await db.query(
            `SELECT CAST(mp.cms_product_id AS UNSIGNED) AS cms_id,
                    mp.id AS my_product_id,
                    COALESCE(mp.source_enabled, 1) AS source_enabled
               FROM match_manual_archive a
               JOIN my_products mp ON mp.id = a.my_product_id AND mp.site_id = a.my_site_id
              WHERE a.my_site_id = ?
                AND mp.cms_product_id REGEXP '^[0-9]+$'`,
            [mySiteId]
        );
        const seen = new Set();
        const list = [];
        for (const row of rows || []) {
            const cms = Number(row.cms_id);
            const productId = Number(row.my_product_id);
            if (!cms || !productId || seen.has(productId)) continue;
            seen.add(productId);
            list.push({
                cms_id: cms,
                my_product_id: productId,
                source_enabled: Number(row.source_enabled) === 0 ? 0 : 1,
            });
        }
        return list;
    }

    async function loadOwnerMap(mySiteId) {
        const [rows] = await db.query(
            `SELECT parent_category_id, sales_user_id, content_user_id
               FROM dg_catalog_review_owner
              WHERE my_site_id = ?`,
            [mySiteId]
        );
        const map = new Map();
        for (const row of rows || []) {
            map.set(Number(row.parent_category_id), {
                sales_user_id: row.sales_user_id != null ? Number(row.sales_user_id) : null,
                content_user_id: row.content_user_id != null ? Number(row.content_user_id) : null,
            });
        }
        return map;
    }

    function reviewStatusForOwners(salesId, contentId) {
        return salesId && contentId ? 'with_sales' : 'unassigned';
    }

    async function applyOwnersToOpenRows(mySiteId, categoryId, salesId, contentId) {
        const status = reviewStatusForOwners(salesId, contentId);
        const [result] = await db.query(
            `UPDATE dg_catalog_review
                SET sales_user_id = ?, content_user_id = ?, status = ?, updated_at = NOW()
              WHERE lane = 'out'
                AND my_site_id = ?
                AND parent_category_id = ?
                AND decision IS NULL
                AND status IN ('unassigned', 'with_sales')`,
            [salesId, contentId, status, mySiteId, categoryId]
        );
        return Number(result?.affectedRows || 0);
    }

    async function parentCategoriesForSite(mySiteId) {
        const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ? LIMIT 1', [mySiteId]);
        if (!sites.length) {
            const err = new Error('Сайт не найден');
            err.status = 404;
            throw err;
        }
        const allRows = await archiveSkuRows(mySiteId);
        const index = await getArchiveParentCategoryIndex(
            db,
            sites[0],
            [...new Set(allRows.map((row) => row.cms_id))]
        );
        const categories = summarizeParentCategories(
            index,
            allRows.map((row) => ({ cms_id: row.cms_id, n: 1 }))
        );
        return { site: sites[0], allRows, index, categories };
    }

    async function queuedProductIds(mySiteId) {
        const [rows] = await db.query(
            `SELECT my_product_id FROM dg_catalog_review WHERE lane = 'out' AND my_site_id = ?`,
            [mySiteId]
        );
        return new Set((rows || []).map((row) => Number(row.my_product_id)));
    }

    router.get('/people', async (_req, res) => {
        try {
            await ensureSchema();
            const [sales, content] = await Promise.all([
                usersBySpecialty(SALES_SPECIALTY),
                usersBySpecialty(CONTENT_SPECIALTY),
            ]);
            return res.json({ sales, content });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.get('/owners', async (req, res) => {
        const mySiteId = parseInt(String(req.query.my_site_id || '2'), 10);
        if (!Number.isFinite(mySiteId) || mySiteId < 1) return res.status(400).json({ error: 'my_site_id required' });
        try {
            await ensureSchema();
            const { categories } = await parentCategoriesForSite(mySiteId);
            const owners = await loadOwnerMap(mySiteId);
            const data = categories.map((cat) => {
                const owner = owners.get(Number(cat.id)) || {};
                return {
                    id: cat.id,
                    name: cat.name,
                    count: cat.count,
                    sales_user_id: owner.sales_user_id || null,
                    content_user_id: owner.content_user_id || null,
                };
            });
            return res.json({ data, my_site_id: mySiteId });
        } catch (e) {
            const status = e && e.status ? e.status : 500;
            return res.status(status).json({ error: e.message });
        }
    });

    router.post('/owners', async (req, res) => {
        const body = req.body || {};
        const mySiteId = parseInt(String(body.my_site_id || '2'), 10);
        const items = Array.isArray(body.items) ? body.items : [];
        if (!Number.isFinite(mySiteId) || mySiteId < 1) return res.status(400).json({ error: 'my_site_id required' });
        try {
            await ensureSchema();
            let saved = 0;
            let applied = 0;
            for (const item of items) {
                const categoryId = parseInt(String(item.parent_category_id || item.id || ''), 10);
                if (!Number.isFinite(categoryId) || categoryId <= 0) continue;
                const salesId = item.sales_user_id != null && String(item.sales_user_id) !== ''
                    ? parseInt(String(item.sales_user_id), 10)
                    : null;
                const contentId = item.content_user_id != null && String(item.content_user_id) !== ''
                    ? parseInt(String(item.content_user_id), 10)
                    : null;
                const sales = Number.isFinite(salesId) && salesId > 0 ? salesId : null;
                const content = Number.isFinite(contentId) && contentId > 0 ? contentId : null;
                const name = String(item.name || '').trim().slice(0, 255) || null;
                await db.query(
                    `INSERT INTO dg_catalog_review_owner
                        (my_site_id, parent_category_id, parent_category_name, sales_user_id, content_user_id)
                     VALUES (?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                        parent_category_name = VALUES(parent_category_name),
                        sales_user_id = VALUES(sales_user_id),
                        content_user_id = VALUES(content_user_id),
                        updated_at = NOW()`,
                    [mySiteId, categoryId, name, sales, content]
                );
                saved += 1;
                applied += await applyOwnersToOpenRows(mySiteId, categoryId, sales, content);
            }
            return res.json({ success: true, saved, applied });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.get('/categories', async (req, res) => {
        const mySiteId = parseInt(String(req.query.my_site_id || '2'), 10);
        if (!Number.isFinite(mySiteId) || mySiteId < 1) return res.status(400).json({ error: 'my_site_id required' });
        try {
            await ensureSchema();
            const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ? LIMIT 1', [mySiteId]);
            if (!sites.length) return res.status(404).json({ error: 'Сайт не найден' });
            const allRows = await archiveSkuRows(mySiteId);
            const queued = await queuedProductIds(mySiteId);
            const eligible = allRows.filter((row) => !queued.has(row.my_product_id));
            const counts = eligible.map((row) => ({ cms_id: row.cms_id, n: 1 }));
            const index = await getArchiveParentCategoryIndex(
                db,
                sites[0],
                [...new Set(allRows.map((row) => row.cms_id))]
            );
            return res.json({ data: summarizeParentCategories(index, counts), my_site_id: mySiteId });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.get('/', async (req, res) => {
        try {
            await ensureSchema();
            const lane = String(req.query.lane || 'out') === 'in' ? 'in' : 'out';
            const who = actor(req);
            const allowedStatus = {
                unassigned: "r.status = 'unassigned'",
                with_sales: "r.status = 'with_sales'",
                content_new: "(r.status = 'with_content' AND (r.content_status IS NULL OR r.content_status = 'new'))",
                content_working: "(r.status = 'with_content' AND r.content_status = 'working')",
                content_done: "(r.status = 'done' OR (r.status = 'with_content' AND r.content_status = 'done'))",
            };
            const legacy = { with_content: 'content_new', done: 'content_done' };
            const statuses = [...new Set(
                String(req.query.status || '')
                    .split(',')
                    .map((part) => legacy[part.trim()] || part.trim())
                    .filter((part) => Object.prototype.hasOwnProperty.call(allowedStatus, part))
            )];
            const mine = String(req.query.mine || (who.isAdmin ? 'all' : 'mine')).trim();
            const search = String(req.query.search || '').trim().slice(0, 120);
            const limit = Math.max(1, Math.min(parseInt(String(req.query.limit || '100'), 10) || 100, 200));
            const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
            const offset = (page - 1) * limit;
            const where = ['r.lane = ?'];
            const params = [lane];
            if (statuses.length && statuses.length < Object.keys(allowedStatus).length) {
                where.push(`(${statuses.map((key) => allowedStatus[key]).join(' OR ')})`);
            }
            const allowedDecision = {
                none: "(r.decision IS NULL OR r.decision = '')",
                keep: "r.decision = 'keep'",
                keep_as_is: "r.decision = 'keep_as_is'",
                discontinued: "r.decision = 'discontinued'",
                not_supplied: "r.decision = 'not_supplied'",
                deactivate: "r.decision = 'deactivate'",
                add_site: "r.decision = 'add_site'",
                do_not_add: "r.decision = 'do_not_add'",
                needs_review: "r.decision = 'needs_review'",
            };
            const decisions = [...new Set(
                String(req.query.decision || '')
                    .split(',')
                    .map((part) => part.trim())
                    .filter((part) => Object.prototype.hasOwnProperty.call(allowedDecision, part))
            )];
            if (decisions.length && decisions.length < Object.keys(allowedDecision).length) {
                where.push(`(${decisions.map((key) => allowedDecision[key]).join(' OR ')})`);
            }
            // Content filters explicitly scope to the keep handoff, independent of CMS application.
            const contentStatuses = [...new Set(String(req.query.content_status || '').split(',')
                .map((value) => ['new', 'working'].includes(value.trim()) ? 'none' : value.trim())
                .filter((value) => ['none', 'done'].includes(value)))];
            if (contentStatuses.length) {
                where.push("(r.decision = 'keep' OR (r.decision = 'discontinued' AND r.replacement_kind = 'url'))");
                const parts = [];
                if (contentStatuses.includes('none')) parts.push("(r.content_status IS NULL OR r.content_status = '' OR r.content_status IN ('new', 'working'))");
                if (contentStatuses.includes('done')) parts.push("r.content_status = 'done'");
                where.push(`(${parts.join(' OR ')})`);
            }
            if (mine === 'mine' && who.id) {
                where.push('(r.sales_user_id = ? OR r.content_user_id = ?)');
                params.push(who.id, who.id);
            } else if (mine === 'unassigned') {
                where.push("r.status = 'unassigned'");
            }
            const managerIds = parseIds(
                req.query.manager != null && String(req.query.manager).trim() !== ''
                    ? req.query.manager
                    : req.query.sales_user_id
            ).slice(0, 80);
            const managerNone = String(req.query.manager || req.query.sales_user_id || '')
                .split(',')
                .map((part) => part.trim().toLowerCase())
                .includes('none');
            if (managerIds.length || managerNone) {
                const parts = [];
                if (managerIds.length) {
                    parts.push(`r.sales_user_id IN (${managerIds.map(() => '?').join(',')})`);
                    params.push(...managerIds);
                }
                if (managerNone) parts.push('r.sales_user_id IS NULL');
                where.push(`(${parts.join(' OR ')})`);
            }
            const contentManagerIds = parseIds(
                req.query.content_manager != null && String(req.query.content_manager).trim() !== ''
                    ? req.query.content_manager
                    : req.query.content_user_id
            ).slice(0, 80);
            const contentManagerNone = String(req.query.content_manager || req.query.content_user_id || '')
                .split(',')
                .map((part) => part.trim().toLowerCase())
                .includes('none');
            if (contentManagerIds.length || contentManagerNone) {
                const parts = [];
                if (contentManagerIds.length) {
                    parts.push(`r.content_user_id IN (${contentManagerIds.map(() => '?').join(',')})`);
                    params.push(...contentManagerIds);
                }
                if (contentManagerNone) parts.push('r.content_user_id IS NULL');
                where.push(`(${parts.join(' OR ')})`);
            }
            if (search) {
                where.push('(mp.sku LIKE ? OR mp.name LIKE ? OR r.parent_category_name LIKE ?)');
                const v = `%${search}%`;
                params.push(v, v, v);
            }
            const site = String(req.query.site || '').trim();
            if (site === '1' || site === '0') {
                where.push('COALESCE(mp.source_enabled, 1) = ?');
                params.push(Number(site));
            }
            const categoryIds = parseIds(req.query.category).slice(0, 40);
            if (categoryIds.length) {
                where.push(`r.parent_category_id IN (${categoryIds.map(() => '?').join(',')})`);
                params.push(...categoryIds);
            }
            const from = `
                FROM dg_catalog_review r
                JOIN my_products mp ON mp.id = r.my_product_id AND mp.site_id = r.my_site_id
                LEFT JOIN users su ON su.id = r.sales_user_id
                LEFT JOIN users cu ON cu.id = r.content_user_id
                LEFT JOIN my_sites site ON site.id = r.my_site_id
                WHERE ${where.join(' AND ')}
            `;
            const [data] = await db.query(
                `SELECT r.id, r.lane, r.my_site_id, r.my_product_id, r.parent_category_id, r.parent_category_name,
                        r.status, r.content_status, r.decision, r.sales_user_id, r.content_user_id, r.decision_note, r.content_note,
                        r.stock_qty, r.decision_at, r.applied_at, r.created_at,
                        r.replacement_kind, r.replacement_url, r.checks_json,
                        (SELECT COUNT(*) FROM dg_catalog_review_comment comment WHERE comment.review_id = r.id) AS comments_count,
                        mp.sku, mp.name AS product_name, mp.price, mp.currency, mp.cms_product_id, mp.source_enabled,
                        mp.source_url, site.domain AS site_domain, site.cms_type,
                        COALESCE(NULLIF(TRIM(su.full_name), ''), su.username) AS sales_name,
                        COALESCE(NULLIF(TRIM(cu.full_name), ''), cu.username) AS content_name
                 ${from}
                 ORDER BY r.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );
            const [[cnt]] = await db.query(`SELECT COUNT(*) AS total ${from}`, params);
            for (const row of data) {
                row.checks_json = parseChecks(row.checks_json);
                row.comments_count = Number(row.comments_count || 0);
            }
            if (data.length) {
                const [comments] = await db.query(
                    `SELECT id, review_id, body, scope, created_by_name, created_at
                       FROM dg_catalog_review_comment
                      WHERE review_id IN (${data.map(() => '?').join(',')}) ORDER BY id ASC`,
                    data.map((row) => row.id)
                );
                const byReview = new Map();
                for (const comment of comments) {
                    if (!byReview.has(Number(comment.review_id))) byReview.set(Number(comment.review_id), []);
                    byReview.get(Number(comment.review_id)).push(comment);
                }
                for (const row of data) row.comments = byReview.get(Number(row.id)) || [];
            }
            await attachStock(data);
            return res.json({
                data,
                total: Number(cnt?.total || 0),
                page,
                limit,
                lane,
                me: who,
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/intake', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true && String(body.confirm) !== '1') {
            return res.status(400).json({ error: 'confirm required', code: 'CONFIRM_REQUIRED' });
        }
        const mySiteId = parseInt(String(body.my_site_id || '2'), 10);
        const categoryIds = parseIds(body.parent_category_ids);
        if (!categoryIds.length) return res.status(400).json({ error: 'Выберите хотя бы одну родительскую категорию' });
        try {
            await ensureSchema();
            const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ? LIMIT 1', [mySiteId]);
            if (!sites.length) return res.status(404).json({ error: 'Сайт не найден' });
            const allRows = await archiveSkuRows(mySiteId);
            const index = await getArchiveParentCategoryIndex(
                db,
                sites[0],
                [...new Set(allRows.map((row) => row.cms_id))]
            );
            const names = index.rootNames || new Map();
            const owners = await loadOwnerMap(mySiteId);
            let added = 0;
            let skipped_existing = 0;
            let disabled = 0;
            let skipped_outside = 0;
            const values = [];
            for (const item of allRows) {
                const roots = [];
                for (const rootId of categoryIds) {
                    const members = new Set(productIdsForRoot(index, rootId));
                    if (members.has(item.cms_id)) roots.push(rootId);
                }
                if (!roots.length) {
                    skipped_outside += 1;
                    continue;
                }
                if (item.source_enabled === 0) disabled += 1;
                const owned = roots.find((id) => owners.has(id));
                const catId = owned || roots[0];
                const owner = owners.get(catId) || {};
                const salesId = owner.sales_user_id || null;
                const contentId = owner.content_user_id || null;
                const catName = (names.get(catId) || String(catId)).slice(0, 255);
                values.push([
                    'out',
                    mySiteId,
                    item.my_product_id,
                    catId,
                    catName,
                    salesId,
                    contentId,
                    reviewStatusForOwners(salesId, contentId),
                ]);
            }
            for (let i = 0; i < values.length; i += 200) {
                const chunk = values.slice(i, i + 200);
                const [result] = await db.query(
                    `INSERT IGNORE INTO dg_catalog_review
                        (lane, my_site_id, my_product_id, parent_category_id, parent_category_name,
                         sales_user_id, content_user_id, status)
                     VALUES ?`,
                    [chunk]
                );
                const ins = Number(result?.affectedRows || 0);
                added += ins;
                skipped_existing += chunk.length - ins;
            }
            for (const [id, name] of names) {
                const label = String(name || '').trim().slice(0, 255);
                if (!label) continue;
                await db.query(
                    `UPDATE dg_catalog_review
                        SET parent_category_name = ?
                      WHERE my_site_id = ? AND parent_category_id = ? AND parent_category_name <> ?`,
                    [label, mySiteId, id, label]
                );
            }
            return res.json({
                success: true,
                added,
                skipped_existing,
                disabled,
                considered: values.length,
                skipped_outside,
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/assign', async (req, res) => {
        const body = req.body || {};
        const ids = parseIds(body.ids);
        if (!ids.length) return res.status(400).json({ error: 'Не выбраны строки' });
        const hasSales = Object.prototype.hasOwnProperty.call(body, 'sales_user_id');
        const hasContent = Object.prototype.hasOwnProperty.call(body, 'content_user_id');
        const salesId = hasSales && body.sales_user_id != null && String(body.sales_user_id) !== ''
            ? parseInt(String(body.sales_user_id), 10)
            : null;
        const contentId = hasContent && body.content_user_id != null && String(body.content_user_id) !== ''
            ? parseInt(String(body.content_user_id), 10)
            : null;
        if (hasSales && salesId != null && (!Number.isFinite(salesId) || salesId <= 0)) {
            return res.status(400).json({ error: 'Некорректный менеджер' });
        }
        if (hasContent && contentId != null && (!Number.isFinite(contentId) || contentId <= 0)) {
            return res.status(400).json({ error: 'Некорректный контент-менеджер' });
        }
        try {
            await ensureSchema();
            const who = actor(req);
            const rows = await loadReviewRows(ids);
            const names = await userNameMap(rows.flatMap((row) => [row.sales_user_id, row.content_user_id]).concat([salesId, contentId]));
            const person = (id) => {
                const n = Number(id);
                if (!n) return null;
                return names.get(n) || ('#' + n);
            };
            let updated = 0;
            for (const row of rows) {
                if (row.lane !== 'out' || row.status === 'done') continue;
                const nextSales = hasSales ? salesId : row.sales_user_id;
                const nextContent = hasContent ? contentId : row.content_user_id;
                let status = row.status;
                if (!row.decision && row.status !== 'with_content') {
                    status = nextSales && nextContent ? 'with_sales' : 'unassigned';
                }
                await db.query(
                    `UPDATE dg_catalog_review
                        SET sales_user_id = ?, content_user_id = ?, status = ?, updated_at = NOW()
                      WHERE id = ?`,
                    [nextSales || null, nextContent || null, status, row.id]
                );
                const logs = [];
                if (hasSales) {
                    logs.push({ reviewId: row.id, field: 'sales_user_id', oldValue: person(row.sales_user_id), newValue: person(nextSales) });
                }
                if (hasContent) {
                    logs.push({ reviewId: row.id, field: 'content_user_id', oldValue: person(row.content_user_id), newValue: person(nextContent) });
                }
                if (status !== row.status) {
                    logs.push({
                        reviewId: row.id,
                        field: 'status',
                        oldValue: ROW_STATUS_LABELS[row.status] || row.status,
                        newValue: ROW_STATUS_LABELS[status] || status,
                    });
                }
                await writeReviewLogs(who, logs);
                updated += 1;
            }
            return res.json({ success: true, updated });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/decide', async (req, res) => {
        const body = req.body || {};
        const ids = parseIds(body.ids);
        if (!ids.length) return res.status(400).json({ error: 'Не выбраны строки' });
        try {
            const { decision, note, replacementKind, replacementUrl } = validateDecision(body);
            await ensureSchema();
            const who = actor(req);
            const action = siteAction(decision, replacementKind);
            const rows = action === 'deactivate' ? await attachStock(await loadReviewRows(ids)) : await loadReviewRows(ids);
            const stockHits = rows.filter((row) => canDecide(row, who) && Number(row.stock_qty_live) > 0);
            if (action === 'deactivate' && stockHits.length && body.confirm_stock !== true && String(body.confirm_stock) !== '1') {
                return res.status(409).json({ error: `На складе есть остаток у ${stockHits.length} товаров. Подтвердите выключение.`, code: 'STOCK_CONFIRM', count: stockHits.length });
            }
            let updated = 0;
            const skipped = [];
            for (const row of rows) {
                const sku = row.sku || String(row.id);
                if (!canDecide(row, who)) {
                    skipped.push({ id: row.id, sku, reason: 'решение ставит менеджер по продажам этой строки или руководитель контент-отдела' });
                    continue;
                }
                // Intake decisions also work on an existing `in` row; no product is created here.
                const workflow = decision ? decisionWorkflow(decision) : {
                    status: reviewStatusForOwners(row.sales_user_id, row.content_user_id), contentStatus: null,
                };
                if (workflow.status === 'with_content' && decision === row.decision && row.content_status) {
                    workflow.contentStatus = row.content_status;
                }
                // Visibility is independent from stickers. Only these explicit actions
                // may block on CMS; feature synchronization never blocks /decide.
                if (action === 'activate' || action === 'deactivate') await applyDecisionToSite(row, who, action);
                const applied = true; // local authoritative mapping, not remote completion
                await ensureMyProductStickerColumns(db);
                await ensureMyProductFieldLogTable(db);
                const conn = await db.getConnection();
                try {
                    await conn.beginTransaction();
                    await setReviewStickers(row, who, {
                        sticker_discontinued: Number(decision === 'discontinued'),
                        sticker_not_supplied: Number(decision === 'not_supplied'),
                    }, conn);
                    await conn.query(
                        `UPDATE dg_catalog_review
                            SET decision = ?, decision_note = ?, replacement_kind = ?, replacement_url = ?,
                                status = ?, content_status = ?, decision_by = ?, decision_at = ?,
                                applied_at = ?, applied_by = ?, updated_at = NOW()
                          WHERE id = ?`,
                        [decision || null, note || null, replacementKind, replacementUrl,
                            workflow.status, workflow.contentStatus, decision ? who.id || null : null,
                            decision ? new Date() : null, applied ? new Date() : null, applied ? who.id || null : null, row.id]
                    );
                    await writeReviewLogs(who, [
                        { reviewId: row.id, field: 'decision', oldValue: DECISION_LABELS[row.decision] || row.decision, newValue: DECISION_LABELS[decision] || null },
                        { reviewId: row.id, field: 'decision_note', oldValue: row.decision_note, newValue: note || null },
                        { reviewId: row.id, field: 'replacement_kind', oldValue: row.replacement_kind, newValue: replacementKind },
                        { reviewId: row.id, field: 'replacement_url', oldValue: row.replacement_url, newValue: replacementUrl },
                        { reviewId: row.id, field: 'status', oldValue: ROW_STATUS_LABELS[row.status] || row.status, newValue: ROW_STATUS_LABELS[workflow.status] || workflow.status },
                        { reviewId: row.id, field: 'content_status', oldValue: row.content_status, newValue: workflow.contentStatus },
                    ], conn);
                    await conn.commit();
                } catch (error) {
                    try { await conn.rollback(); } catch (rollbackError) { console.error('[catalog-review] rollback failed', rollbackError); }
                    throw error;
                } finally {
                    conn.release();
                    invalidateMyProductsCaches();
                }
                queueReviewStickerSync(db, row);
                updated += 1;
            }
            return res.json({ success: true, sync_script: getCatalogReviewSyncMeta(), updated, skipped: skipped.length, skip_reasons: skipped.slice(0, 20) });
        } catch (e) {
            return res.status(e.status || 500).json({ error: e.message });
        }
    });

    router.post('/content-status', async (req, res) => {
        const body = req.body || {};
        const ids = parseIds(body.ids);
        const contentStatus = String(body.content_status || '').trim();
        const allowed = new Set(['new', 'working', 'done']);
        if (!ids.length) return res.status(400).json({ error: 'Не выбраны строки' });
        if (!allowed.has(contentStatus)) return res.status(400).json({ error: 'Неизвестный статус контента' });
        try {
            await ensureSchema();
            const who = actor(req);
            const rows = await loadReviewRows(ids);
            let updated = 0;
            const skipped = [];
            for (const row of rows) {
                const sku = row.sku || String(row.id);
                if (row.status !== 'with_content' && !(row.status === 'done' && row.decision === 'discontinued' && row.replacement_kind === 'url')) {
                    skipped.push({ id: row.id, sku, reason: 'статус контента ставится, когда строка уже у контента' });
                    continue;
                }
                if (!canContent(row, who)) {
                    skipped.push({ id: row.id, sku, reason: 'статус контента ставит контент-менеджер этой строки' });
                    continue;
                }
                await db.query(
                    `UPDATE dg_catalog_review
                        SET content_status = ?, updated_at = NOW()
                      WHERE id = ?`,
                    [contentStatus, row.id]
                );
                await writeReviewLogs(who, [{
                    reviewId: row.id,
                    field: 'content_status',
                    oldValue: CONTENT_STATUS_LABELS[row.content_status] || row.content_status,
                    newValue: CONTENT_STATUS_LABELS[contentStatus] || contentStatus,
                }]);
                updated += 1;
            }
            return res.json({
                success: true,
                updated,
                skipped: skipped.length,
                skip_reasons: skipped.slice(0, 20),
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/return', async (req, res) => {
        const body = req.body || {};
        const ids = parseIds(body.ids);
        const note = String(body.note || '').trim().slice(0, 500);
        if (!ids.length) return res.status(400).json({ error: 'Не выбраны строки' });
        if (!note) return res.status(400).json({ error: 'Напишите, что вернуть менеджеру' });
        try {
            await ensureSchema();
            const who = actor(req);
            const rows = await loadReviewRows(ids);
            let updated = 0;
            for (const row of rows) {
                if (row.status !== 'with_content' || !canContent(row, who)) continue;
                await db.query(
                    `UPDATE dg_catalog_review
                        SET status = 'with_sales', content_status = NULL, content_note = ?, updated_at = NOW()
                      WHERE id = ?`,
                    [note, row.id]
                );
                await writeReviewLogs(who, [
                    {
                        reviewId: row.id,
                        field: 'status',
                        oldValue: ROW_STATUS_LABELS[row.status] || row.status,
                        newValue: ROW_STATUS_LABELS.with_sales,
                    },
                    {
                        reviewId: row.id,
                        field: 'content_status',
                        oldValue: CONTENT_STATUS_LABELS[row.content_status] || row.content_status,
                        newValue: null,
                    },
                    { reviewId: row.id, field: 'content_note', oldValue: row.content_note, newValue: note },
                ]);
                updated += 1;
            }
            return res.json({ success: true, updated });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/apply', async (req, res) => {
        const body = req.body || {};
        const ids = parseIds(body.ids);
        const confirmStock = body.confirm_stock === true || String(body.confirm_stock) === '1';
        if (!ids.length) return res.status(400).json({ error: 'Не выбраны строки' });
        if (body.confirm !== true && String(body.confirm) !== '1') {
            return res.status(400).json({ error: 'confirm required', code: 'CONFIRM_REQUIRED' });
        }
        try {
            await ensureSchema();
            const who = actor(req);
            const rows = await attachStock(await loadReviewRows(ids));
            const stockHits = rows.filter(
                (row) => canAccessReview(row, who) && row.status === 'with_content' && siteAction(row.decision, row.replacement_kind) === 'deactivate' && Number(row.stock_qty_live) > 0
            );
            if (stockHits.length && !confirmStock) {
                return res.status(409).json({
                    error: `На складе есть остаток у ${stockHits.length} товаров. Подтвердите выключение.`,
                    code: 'STOCK_CONFIRM',
                    count: stockHits.length,
                });
            }
            let applied = 0;
            const errors = [];
            const skipped = [];
            for (const row of rows) {
                if (row.status !== 'with_content' || (!canContent(row, who) && !canSales(row, who))) continue;
                const action = siteAction(String(row.decision || ''), row.replacement_kind);
                if (!action) {
                    skipped.push({ id: row.id, sku: row.sku, reason: 'решение не предусматривает изменения CMS' });
                    continue;
                }
                try {
                    if (row.decision === 'keep') {
                        await applyDecisionToSite(row, who, 'clear_stickers');
                    }
                    await applyDecisionToSite(row, who, action);
                    await db.query(
                        `UPDATE dg_catalog_review
                            SET applied_at = NOW(), applied_by = ?, stock_qty = ?, updated_at = NOW()
                          WHERE id = ?`,
                        [who.id || null, row.stock_qty_live, row.id]
                    );
                    applied += 1;
                } catch (err) {
                    if (errors.length < 20) {
                        errors.push({ id: row.id, sku: row.sku, error: err.message || String(err) });
                    }
                }
            }
            return res.json({ success: true, applied, errors, skipped: skipped.length, skip_reasons: skipped.slice(0, 20) });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    async function accessibleReview(req) {
        if (!/^[1-9]\d*$/.test(String(req.params.id || ''))) throw badRequest('Некорректная строка');
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id)) throw badRequest('Некорректная строка');
        await ensureSchema();
        const [row] = await loadReviewRows([id]);
        if (!row) { const error = new Error('Строка не найдена'); error.status = 404; throw error; }
        if (!canAccessReview(row, actor(req))) { const error = new Error('Нет доступа к строке'); error.status = 403; throw error; }
        return row;
    }

    router.get('/:id/comments', async (req, res) => {
        try {
            const row = await accessibleReview(req);
            const [data] = await db.query(
                `SELECT id, body, scope, created_by_name, created_at
                   FROM dg_catalog_review_comment WHERE review_id = ? ORDER BY id ASC`, [row.id]
            );
            return res.json({ success: true, data });
        } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    });

    router.post('/:id/comments', async (req, res) => {
        try {
            const body = req.body || {};
            if (typeof body.body !== 'string' || !body.body.trim() || body.body.trim().length > 5000) {
                throw badRequest('Комментарий должен содержать от 1 до 5000 символов');
            }
            const scope = body.scope == null ? 'general' : String(body.scope);
            if (!COMMENT_SCOPES.has(scope)) throw badRequest('Неизвестный раздел комментария');
            const row = await accessibleReview(req);
            if (scope === 'dealmed' && !canDecide(row, actor(req))) {
                const error = new Error('Проверку аналога выполняет назначенный менеджер продаж');
                error.status = 403; throw error;
            }
            const who = actor(req);
            const text = body.body.trim();
            const [result] = await db.query(
                `INSERT INTO dg_catalog_review_comment (review_id, body, scope, created_by, created_by_name)
                 VALUES (?, ?, ?, ?, ?)`, [row.id, text, scope, who.id || null, who.full_name || who.username || null]
            );
            await writeReviewLogs(who, [{ reviewId: row.id, field: 'comment', oldValue: null, newValue: '#' + result.insertId + ' [' + scope + '] ' + text, action: 'append' }]);
            const [data] = await db.query(
                `SELECT id, body, scope, created_by_name, created_at FROM dg_catalog_review_comment WHERE id = ? AND review_id = ?`,
                [result.insertId, row.id]
            );
            return res.json({ success: true, data: data[0] });
        } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    });

    router.patch('/:id/checks', async (req, res) => {
        try {
            const { key, status } = req.body || {};
            if (!CHECK_KEYS.has(key) || !CHECK_STATUSES.has(status)) throw badRequest('Неизвестная проверка или статус');
            const row = await accessibleReview(req);
            if (key === 'dealmed' && !canDecide(row, actor(req))) {
                const error = new Error('Проверку аналога выполняет назначенный менеджер продаж');
                error.status = 403; throw error;
            }
            const before = parseChecks(row.checks_json);
            await db.query(
                `UPDATE dg_catalog_review
                    SET checks_json = JSON_SET(COALESCE(checks_json, JSON_OBJECT()), ?, ?), updated_at = NOW()
                  WHERE id = ?`, ['$.' + key, status, row.id]
            );
            await writeReviewLogs(actor(req), [{ reviewId: row.id, field: 'checks.' + key, oldValue: before[key], newValue: status }]);
            const [[fresh]] = await db.query('SELECT checks_json FROM dg_catalog_review WHERE id = ?', [row.id]);
            return res.json({ success: true, checks: parseChecks(fresh.checks_json) });
        } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    });

    router.get('/:id/log', async (req, res) => {
        const reviewId = parseInt(String(req.params.id || ''), 10);
        if (!reviewId) return res.status(400).json({ error: 'Некорректная строка' });
        const field = String(req.query.field || '').trim();
        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit || '50'), 10) || 50, 200));
        const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
        try {
            await accessibleReview(req);
            const where = ['review_id = ?'];
            const params = [reviewId];
            if (field && REVIEW_LOG_LABELS[field]) {
                where.push('field = ?');
                params.push(field);
            }
            const [rows] = await db.query(
                `SELECT id, review_id, field, old_value, new_value, action, changed_by_user_id, changed_by_name, changed_at
                   FROM dg_catalog_review_log
                  WHERE ${where.join(' AND ')}
                  ORDER BY id DESC
                  LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );
            const [[cnt]] = await db.query(
                `SELECT COUNT(*) AS total FROM dg_catalog_review_log WHERE ${where.join(' AND ')}`,
                params
            );
            return res.json({
                rows: (rows || []).map((row) => ({
                    ...row,
                    field_label: REVIEW_LOG_LABELS[row.field] || row.field,
                })),
                total: Number(cnt?.total || 0),
                limit,
                offset,
            });
        } catch (e) {
            return res.status(e.status || 500).json({ error: e.message });
        }
    });

    return router;
};
