'use strict';

/**
 * Маркетплейсы → Новые товары: очередь на заведение карточек (Альмамед / маркеты).
 * Таблица `dg_new_products`, channel = almamed | marketplaces.
 *
 * Статусы (обе вкладки):
 *  - new — товар добавлен в таблицу;
 *  - in_progress — контент в работе;
 *  - review — «На проверку» (контент закончил; «Проверен» сами выбрать не могут);
 *  - verified — «Проверен» (после проверки контента), только если manager_checked=1
 *    и роль admin / can_manage_users / «Полный доступ»;
 *  - manager_checked — галочка «Проверено менеджером» (менеджеры по своей части);
 *  - new ↔ not_added — авто по обязательным полям (Альмамед и маркеты).
 *    На маркетах статус added больше не выставляется (legacy-строки не перетираются);
 *  - revision / added / not_cooperate / in_bundle — по сценарию;
 *  - transferred/removed — закрытые строки.
 */

const express = require('express');
const markets = require('../lib/dgNewProductsMarkets');
const { marketplaceListFilter } = require('../lib/dgNewProductsListFilter');
const { getNewProductsSyncMeta } = require('../lib/dgNewProductsSyncRevision');
const crmPrime = require('../lib/crmPrimeTimesheets');
const crmNotify = require('../lib/dgNpCrmNotify');
const { assertActorPageAccess } = require('../lib/datagonPageRegistry');

const CHANNELS = new Set(['almamed', 'marketplaces']);
const PRIORITIES = new Set(['important', 'normal', 'low']);
const STATUSES = new Set([
    'new',
    'not_added',
    'in_progress',
    'added',
    'revision',
    'review',
    'verified',
    'transferred',
    'not_cooperate',
    'in_bundle',
    'removed',
]);
/** Статусы, которыми управляет авто-логика заполненности (Альмамед). */
const AUTO_STATUSES = new Set(['new', 'not_added']);
const SORT_KEYS = new Set([
    'id',
    'created_at',
    'priority',
    'status',
    'title',
    'article',
    'product_code',
    'brand',
    'price_almamed',
    'price_markets',
    'product_manager_name',
    'responsible_name',
    'almamed_added_at',
    'placement_date',
    'placement_ozon_at',
    'placement_wb_at',
    'placement_ym_at',
    'updated_at',
    'infographic',
    'photo',
    'huckster',
]);

const PRIORITY_ORDER_SQL = `FIELD(priority, 'important', 'normal', 'low')`;
const STATUS_LABELS = {
    new: 'Новый',
    not_added: 'Не добавлен',
    in_progress: 'В работе',
    added: 'Добавлен',
    revision: 'На доработке',
    review: 'На проверку',
    verified: 'Проверен',
    transferred: 'Передан в МС',
    not_cooperate: 'Не сотрудничаем',
    in_bundle: 'В составе комплекта',
    removed: 'Удалённые',
};
const PRIORITY_LABELS = {
    important: 'Важный',
    normal: 'Обычный',
    low: 'Не важный',
};

/** Подписи полей для журнала изменений (как колонки UI). */
const FIELD_LOG_LABELS = {
    product_manager_user_id: 'Менеджер товара',
    product_manager_name: 'Менеджер товара (имя)',
    responsible_user_id: 'Ответственный',
    responsible_name: 'Ответственный (имя)',
    sell_on_markets: 'Маркеты',
    has_kits: 'Комплект',
    main_not_for_sale: 'Основной товар не для продажи',
    article: 'Артикул',
    title: 'Название',
    price_almamed: 'Цена Альмамед',
    supplier_url: 'Ссылка поставщика',
    brand: 'Бренд',
    priority: 'Приоритет',
    status: 'Статус',
    comment: 'Комментарий контент',
    manager_comment: 'Комментарий менеджер',
    almamed_added_at: 'Дата на Альмамед',
    almamed_url: 'Ссылка Альмамед',
    product_code: 'Код',
    barcode: 'Штрихкод',
    price_markets: 'Цена на маркеты',
    dimensions_text: 'Габариты и вес',
    length_cm: 'Длина, см',
    width_cm: 'Ширина, см',
    height_cm: 'Высота, см',
    weight_kg: 'Вес, кг',
    vat: 'НДС',
    ru_url: 'Ссылка на РУ',
    ss_ds_url: 'СС, ДС товара ссылка',
    placement_ozon: 'Размещение Ozon',
    placement_wb: 'Размещение WB',
    placement_ym: 'Размещение ЯМ',
    placement_ozon_at: 'Дата на Ozon',
    placement_wb_at: 'Дата на WB',
    placement_ym_at: 'Дата на ЯМ',
    placement_date: 'Дата размещения',
    infographic: 'Инфографика',
    photo: 'Фото',
    huckster: 'Huckster',
    manager_checked: 'Проверено менеджером',
    kit_title: 'Название комплекта',
    _row: 'Строка',
};

/** Не дублируем в логе имя, если уже пишем id пользователя. */
const SKIP_LOG_FIELDS = new Set(['product_manager_name', 'responsible_name']);

/** Обязательные ячейки для статуса «Не добавлен» (Альмамед). */
const REQUIRED_KEYS = [
    { key: 'article', label: 'Артикул' },
    { key: 'title', label: 'Название' },
    { key: 'price_almamed', label: 'Цена Альмамед' },
    { key: 'supplier_url', label: 'Ссылка на сайт поставщика' },
    { key: 'priority', label: 'Приоритет' },
];

const HUCKSTER_EDITOR_SPECIALTY = 'Менеджер маркетплейсов';

function actorCanEditHuckster(actor) {
    if (!actor) return false;
    if (actor.username === 'admin') return true;
    if (actor.can_manage_users === true) return true;
    const spec = String(actor.specialty_name || '').trim();
    if (spec === HUCKSTER_EDITOR_SPECIALTY) return true;
    if (spec === 'Полный доступ') return true;
    return false;
}

/** Статус «Проверен» — финальная проверка контента (не менеджеры товара). */
function actorCanSetVerified(actor) {
    if (!actor) return false;
    if (actor.username === 'admin') return true;
    if (actor.can_manage_users === true) return true;
    const spec = String(actor.specialty_name || '').trim();
    if (spec === 'Полный доступ') return true;
    return false;
}

function truthyFlag(v) {
    if (v === true || v === 1 || v === '1') return true;
    if (v === false || v === 0 || v === '0' || v == null || v === '') return false;
    const s = String(v).trim().toLowerCase();
    if (s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === 'false' || s === 'no' || s === 'off') return false;
    return !!v;
}

let schemaReady = false;

async function ensureColumn(db, table, column, definition) {
    const [rows] = await db.query('SHOW COLUMNS FROM `' + table + '` LIKE ?', [column]);
    if (Array.isArray(rows) && rows.length > 0) return;
    await db.query('ALTER TABLE `' + table + '` ADD COLUMN `' + column + '` ' + definition);
}

async function ensureSchema(db) {
    if (schemaReady) return;
    await db.query(`
        CREATE TABLE IF NOT EXISTS dg_new_products (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            channel VARCHAR(32) NOT NULL DEFAULT 'almamed',
            product_manager_user_id INT NULL,
            product_manager_name VARCHAR(255) NULL,
            responsible_user_id INT NULL,
            responsible_name VARCHAR(255) NULL,
            article VARCHAR(128) NULL,
            title VARCHAR(128) NOT NULL DEFAULT '',
            price_almamed DECIMAL(14, 2) NULL,
            supplier_url VARCHAR(2048) NULL,
            brand VARCHAR(255) NULL,
            priority VARCHAR(16) NOT NULL DEFAULT 'normal',
            status VARCHAR(32) NOT NULL DEFAULT 'new',
            comment TEXT NULL,
            almamed_added_at DATETIME NULL,
            almamed_url VARCHAR(2048) NULL,
            ms_product_uuid VARCHAR(64) NULL,
            transferred_at DATETIME NULL,
            created_by_user_id INT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_dg_np_channel_status (channel, status),
            INDEX idx_dg_np_responsible (responsible_user_id),
            INDEX idx_dg_np_manager (product_manager_user_id),
            INDEX idx_dg_np_priority (priority),
            INDEX idx_dg_np_brand (brand(64))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await ensureColumn(db, 'dg_new_products', 'ms_product_uuid', 'VARCHAR(64) NULL');
    await ensureColumn(db, 'dg_new_products', 'transferred_at', 'DATETIME NULL');
    await ensureColumn(db, 'dg_new_products', 'sell_on_markets', 'TINYINT(1) NOT NULL DEFAULT 0');
    await ensureColumn(db, 'dg_new_products', 'has_kits', 'TINYINT(1) NOT NULL DEFAULT 0');
    await ensureColumn(db, 'dg_new_products', 'main_not_for_sale', 'TINYINT(1) NOT NULL DEFAULT 0');
    await ensureColumn(db, 'dg_new_products', 'collision_detached', 'TINYINT(1) NOT NULL DEFAULT 0');
    await markets.ensureMarketsColumns(db);
    await db.query(`
        CREATE TABLE IF NOT EXISTS dg_new_products_log (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            product_id BIGINT NOT NULL,
            channel VARCHAR(32) NOT NULL DEFAULT 'almamed',
            kit_id BIGINT NULL,
            field VARCHAR(64) NOT NULL,
            old_value VARCHAR(512) NULL,
            new_value VARCHAR(512) NULL,
            action VARCHAR(32) NOT NULL DEFAULT 'set',
            source VARCHAR(32) NOT NULL DEFAULT 'ui',
            changed_by_user_id INT NULL,
            changed_by_name VARCHAR(255) NULL,
            note VARCHAR(512) NULL,
            changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_np_log_product (product_id, changed_at),
            INDEX idx_np_log_user (changed_by_user_id),
            INDEX idx_np_log_action (action)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await ensureColumn(db, 'dg_new_products', 'manager_checked', 'TINYINT(1) NOT NULL DEFAULT 0');
    await ensureColumn(db, 'dg_new_products', 'manager_checked_at', 'DATETIME NULL');
    await ensureColumn(db, 'dg_new_products', 'manager_checked_by_user_id', 'INT NULL');
    await ensureColumn(db, 'dg_new_products', 'manager_comment', 'TEXT NULL');
    await db.query(`
        CREATE TABLE IF NOT EXISTS dg_np_crm_task_links (
            user_id INT NOT NULL,
            scope VARCHAR(32) NOT NULL DEFAULT 'marketplaces',
            crm_task_id INT NOT NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, scope),
            INDEX idx_np_crm_task (crm_task_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    schemaReady = true;
}

function actorDisplayName(actor) {
    if (!actor) return '';
    const name = String(actor.full_name || actor.username || '').trim();
    if (name) return name;
    if (actor.id != null && Number.isFinite(Number(actor.id))) return 'user#' + Number(actor.id);
    return '';
}

function clipLogVal(v) {
    if (v == null || v === '') return null;
    const s = String(v);
    return s.length > 512 ? s.slice(0, 509) + '…' : s;
}

function formatFieldForLog(field, value, channel) {
    if (field === 'manager_checked') {
        return truthyFlag(value) ? 'Да' : 'Нет';
    }
    if (value == null || value === '') return null;
    if (field === 'priority') return PRIORITY_LABELS[value] || String(value);
    if (field === 'status') {
        if (channel === 'marketplaces') {
            return markets.MARKETS_STATUS_LABELS[value] || STATUS_LABELS[value] || String(value);
        }
        return STATUS_LABELS[value] || String(value);
    }
    if (field === 'infographic') {
        return markets.INFOGRAPHIC_LABELS[value] || String(value);
    }
    if (field === 'huckster') {
        return markets.HUCKSTER_LABELS[value] || String(value);
    }
    if (field === 'photo') {
        return markets.PHOTO_LABELS[value] || String(value);
    }
    if (
        field === 'sell_on_markets' ||
        field === 'has_kits' ||
        field === 'main_not_for_sale' ||
        String(field).startsWith('placement_')
    ) {
        const on = value === true || value === 1 || String(value) === '1';
        return on ? 'да' : 'нет';
    }
    if (
        field === 'price_almamed' ||
        field === 'price_markets' ||
        field === 'length_cm' ||
        field === 'width_cm' ||
        field === 'height_cm' ||
        field === 'weight_kg'
    ) {
        const n = Number(value);
        if (!Number.isFinite(n)) return clipLogVal(value);
        if (Math.abs(n - Math.round(n)) < 1e-9) return String(Math.round(n));
        return String(Number.parseFloat(n.toFixed(4)));
    }
    if (value instanceof Date) {
        try {
            return value.toISOString().slice(0, 19).replace('T', ' ');
        } catch (_) {
            return clipLogVal(value);
        }
    }
    if (typeof value === 'object' && value && Object.prototype.toString.call(value) === '[object Date]') {
        return clipLogVal(value);
    }
    // MySQL datetime strings
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) && value.includes('T') === false) {
        return clipLogVal(value.slice(0, 19));
    }
    return clipLogVal(value);
}

function valuesEqualForLog(field, a, b) {
    if (a == null && b == null) return true;
    if (a == null || b == null) {
        const ae = a == null || a === '';
        const be = b == null || b === '';
        if (ae && be) return true;
        if (ae !== be) return false;
    }
    if (
        field === 'sell_on_markets' ||
        field === 'has_kits' ||
        field === 'main_not_for_sale' ||
        String(field).startsWith('placement_')
    ) {
        const an = a === true || a === 1 || String(a) === '1' ? 1 : 0;
        const bn = b === true || b === 1 || String(b) === '1' ? 1 : 0;
        return an === bn;
    }
    if (
        field === 'price_almamed' ||
        field === 'price_markets' ||
        field === 'length_cm' ||
        field === 'width_cm' ||
        field === 'height_cm' ||
        field === 'weight_kg' ||
        field === 'product_manager_user_id' ||
        field === 'responsible_user_id'
    ) {
        const an = a == null || a === '' ? null : Number(a);
        const bn = b == null || b === '' ? null : Number(b);
        if (an == null && bn == null) return true;
        if (an == null || bn == null) return false;
        return Math.abs(an - bn) < 1e-9;
    }
    return String(a ?? '').trim() === String(b ?? '').trim();
}

async function insertProductLog(db, opts) {
    const productId = Number(opts.productId);
    if (!Number.isFinite(productId) || productId < 1) return;
    const field = String(opts.field || '').trim();
    if (!field) return;
    const actor = opts.actor || null;
    const uid = actor && actor.id != null ? Number(actor.id) : null;
    const uname = actorDisplayName(actor) || null;
    await db.query(
        `INSERT INTO dg_new_products_log
            (product_id, channel, kit_id, field, old_value, new_value, action, source,
             changed_by_user_id, changed_by_name, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            productId,
            String(opts.channel || 'almamed').slice(0, 32),
            opts.kitId != null && Number.isFinite(Number(opts.kitId)) ? Number(opts.kitId) : null,
            field.slice(0, 64),
            clipLogVal(opts.oldValue),
            clipLogVal(opts.newValue),
            String(opts.action || 'set').slice(0, 32),
            String(opts.source || 'ui').slice(0, 32),
            Number.isFinite(uid) ? uid : null,
            uname,
            opts.note != null ? clipLogVal(opts.note) : null,
        ]
    );
}

async function logProductFieldChanges(db, { productId, channel, before, fields, actor, source }) {
    if (!fields || !Object.keys(fields).length) return;
    const ch = channel || (before && before.channel) || 'almamed';
    for (const key of Object.keys(fields)) {
        if (SKIP_LOG_FIELDS.has(key)) continue;
        const oldRaw = before ? before[key] : null;
        const newRaw = fields[key];
        if (valuesEqualForLog(key, oldRaw, newRaw)) continue;
        let oldDisp = formatFieldForLog(key, oldRaw, ch);
        let newDisp = formatFieldForLog(key, newRaw, ch);
        // Для менеджера/ответственного показываем имя, а не только id
        if (key === 'product_manager_user_id') {
            oldDisp = clipLogVal((before && before.product_manager_name) || oldDisp);
            newDisp = clipLogVal(fields.product_manager_name || newDisp);
        }
        if (key === 'responsible_user_id') {
            oldDisp = clipLogVal((before && before.responsible_name) || oldDisp);
            newDisp = clipLogVal(fields.responsible_name || newDisp);
        }
        await insertProductLog(db, {
            productId,
            channel: ch,
            field: key,
            oldValue: oldDisp,
            newValue: newDisp,
            action: 'set',
            source: source || 'ui',
            actor,
        });
    }
}

function normChannel(v) {
    const s = String(v || 'almamed').trim().toLowerCase();
    return CHANNELS.has(s) ? s : 'almamed';
}

/** CRM link scopes for dg_np_crm_task_links. */
function normCrmScope(v, fallback = 'marketplaces') {
    const s = String(v || fallback).trim().toLowerCase();
    if (s === 'almamed' || s === 'marketplaces' || s === 'infographic') return s;
    return fallback === 'almamed' || fallback === 'infographic' ? fallback : 'marketplaces';
}

/** Матрица доступа: инфографика → standing; Альмамед/Маркеты → stats. */
function crmScopePageKey(scope) {
    return scope === 'infographic' ? 'exports-new-products-standing' : 'exports-new-products-stats';
}

function normPriority(v) {
    const s = String(v || 'normal').trim().toLowerCase();
    return PRIORITIES.has(s) ? s : 'normal';
}

function normStatus(v) {
    const s = String(v || 'new').trim().toLowerCase();
    return STATUSES.has(s) ? s : null;
}

function clip(s, max) {
    const t = String(s == null ? '' : s).trim();
    if (!max || t.length <= max) return t;
    return t.slice(0, max);
}

function parsePrice(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : null;
}

function getMissingRequired(row, channel) {
    if (channel === 'marketplaces') return markets.getMissingRequiredMarkets(row);
    const missing = [];
    if (!String(row.article || '').trim()) missing.push({ key: 'article', label: 'Артикул' });
    if (!String(row.title || '').trim()) missing.push({ key: 'title', label: 'Название' });
    if (row.price_almamed == null || !Number.isFinite(Number(row.price_almamed))) {
        missing.push({ key: 'price_almamed', label: 'Цена Альмамед' });
    }
    if (!String(row.supplier_url || '').trim()) {
        missing.push({ key: 'supplier_url', label: 'Ссылка на сайт поставщика' });
    }
    if (!PRIORITIES.has(String(row.priority || '').trim().toLowerCase())) {
        missing.push({ key: 'priority', label: 'Приоритет' });
    }
    return missing;
}

/**
 * Авто-переход только между new ↔ not_added (Альмамед).
 */
function resolveAutoStatus(currentStatus, mergedRow, channel) {
    if (channel === 'marketplaces') {
        return markets.resolveMarketsStatus(currentStatus, mergedRow);
    }
    const st = String(currentStatus || 'new');
    if (!AUTO_STATUSES.has(st)) {
        return { status: st, changed: false, missing: getMissingRequired(mergedRow, channel) };
    }
    const missing = getMissingRequired(mergedRow, channel);
    const next = missing.length ? 'new' : 'not_added';
    return { status: next, changed: next !== st, missing };
}

async function resolveUserLabel(db, userId) {
    if (userId == null) return { id: null, name: null };
    const id = parseInt(userId, 10);
    if (!Number.isFinite(id) || id < 1) return { id: null, name: null };
    const [rows] = await db.query(
        `SELECT id, username, full_name, COALESCE(is_archived, 0) AS is_archived
           FROM users WHERE id = ? LIMIT 1`,
        [id]
    );
    if (!rows.length) return { id: null, name: null };
    const u = rows[0];
    const base = String(u.full_name || u.username || '').trim() || String(u.username);
    const name = Number(u.is_archived) === 1 ? `${base} (архивный)` : base;
    return { id: Number(u.id), name };
}

function mapRow(r) {
    const channel = r.channel || 'almamed';
    const missing = getMissingRequired(r, channel);
    return {
        id: Number(r.id),
        channel_num: r.channel_num != null ? Number(r.channel_num) : Number(r.id),
        channel,
        product_manager_user_id: r.product_manager_user_id != null ? Number(r.product_manager_user_id) : null,
        product_manager_name: r.product_manager_name || '',
        responsible_user_id: r.responsible_user_id != null ? Number(r.responsible_user_id) : null,
        responsible_name: r.responsible_name || '',
        sell_on_markets: Number(r.sell_on_markets) === 1,
        has_kits: Number(r.has_kits) === 1,
        main_not_for_sale: Number(r.main_not_for_sale) === 1,
        collision_detached: Number(r.collision_detached) === 1,
        kits: Array.isArray(r.kits) ? r.kits : [],
        article: r.article || '',
        title: r.title || '',
        price_almamed: r.price_almamed != null ? Number(r.price_almamed) : null,
        supplier_url: r.supplier_url || '',
        brand: r.brand || '',
        product_code: r.product_code || '',
        barcode: r.barcode || '',
        price_markets: r.price_markets != null ? Number(r.price_markets) : null,
        dimensions_text: r.dimensions_text || markets.formatDimensions(r),
        length_cm: r.length_cm != null ? Number(r.length_cm) : null,
        width_cm: r.width_cm != null ? Number(r.width_cm) : null,
        height_cm: r.height_cm != null ? Number(r.height_cm) : null,
        weight_kg: r.weight_kg != null ? Number(r.weight_kg) : null,
        vat: r.vat || '',
        ru_url: r.ru_url || '',
        ss_ds_url: r.ss_ds_url || '',
        placement_ozon: Number(r.placement_ozon) === 1,
        placement_wb: Number(r.placement_wb) === 1,
        placement_ym: Number(r.placement_ym) === 1,
        placement_ozon_url: r.placement_ozon_url || '',
        placement_wb_url: r.placement_wb_url || '',
        placement_ym_url: r.placement_ym_url || '',
        placement_ozon_at: r.placement_ozon_at || null,
        placement_wb_at: r.placement_wb_at || null,
        placement_ym_at: r.placement_ym_at || null,
        placement_date: r.placement_date || null,
        infographic: r.infographic || '',
        infographic_label: markets.INFOGRAPHIC_LABELS[r.infographic] || '',
        photo: r.photo || '',
        photo_label: markets.PHOTO_LABELS[r.photo] || '',
        huckster: r.huckster || '',
        huckster_label: markets.HUCKSTER_LABELS[r.huckster] || '',
        huckster_added: String(r.huckster || '') === 'yes',
        manager_checked: Number(r.manager_checked) === 1,
        manager_checked_at: r.manager_checked_at || null,
        manager_checked_by_user_id:
            r.manager_checked_by_user_id != null ? Number(r.manager_checked_by_user_id) : null,
        manager_comment: r.manager_comment || '',
        source_almamed_id: r.source_almamed_id != null ? Number(r.source_almamed_id) : null,
        markets_product_id: r.markets_product_id != null ? Number(r.markets_product_id) : null,
        markets_channel_num: r.markets_channel_num != null ? Number(r.markets_channel_num) : null,
        source_almamed_channel_num:
            r.source_almamed_channel_num != null ? Number(r.source_almamed_channel_num) : null,
        priority: r.priority,
        priority_label: PRIORITY_LABELS[r.priority] || r.priority,
        status: r.status,
        status_label:
            channel === 'marketplaces'
                ? markets.MARKETS_STATUS_LABELS[r.status] || STATUS_LABELS[r.status] || r.status
                : STATUS_LABELS[r.status] || r.status,
        comment: r.comment || '',
        almamed_added_at: r.almamed_added_at || null,
        almamed_url: r.almamed_url || '',
        ms_product_uuid: r.ms_product_uuid || '',
        transferred_at: r.transferred_at || null,
        created_at: r.created_at || null,
        updated_at: r.updated_at || null,
        created_by_user_id: r.created_by_user_id != null ? Number(r.created_by_user_id) : null,
        missing_required: missing,
        placement_ready: missing.length === 0,
    };
}

module.exports = function exportsNewProductsRouterFactory(db, config, appSettings) {
    const router = express.Router();

    router.get('/meta', async (_req, res) => {
        try {
            await ensureSchema(db);
            res.json({
                success: true,
                sync_script: getNewProductsSyncMeta(),
                channels: [
                    { key: 'almamed', label: 'Альмамед' },
                    { key: 'marketplaces', label: 'Размещение на маркеты' },
                ],
                priorities: Object.keys(PRIORITY_LABELS).map((k) => ({ key: k, label: PRIORITY_LABELS[k] })),
                statuses: Object.keys(STATUS_LABELS)
                    .filter((k) => k !== 'transferred' && k !== 'removed')
                    .map((k) => ({ key: k, label: STATUS_LABELS[k] })),
                statuses_almamed: [
                    'new',
                    'not_added',
                    'in_progress',
                    'added',
                    'revision',
                    'review',
                    'verified',
                ].map((k) => ({ key: k, label: STATUS_LABELS[k] })),
                statuses_marketplaces: [
                    'new',
                    'not_added',
                    'in_progress',
                    'revision',
                    'review',
                    'verified',
                    'not_cooperate',
                    'in_bundle',
                ].map((k) => ({ key: k, label: markets.MARKETS_STATUS_LABELS[k] || STATUS_LABELS[k] })),
                required_fields: REQUIRED_KEYS,
                required_fields_marketplaces: markets.MARKETS_REQUIRED,
                infographic_options: Object.keys(markets.INFOGRAPHIC_LABELS).map((k) => ({
                    key: k,
                    label: markets.INFOGRAPHIC_LABELS[k],
                })),
                huckster_options: Object.keys(markets.HUCKSTER_LABELS).map((k) => ({
                    key: k,
                    label: markets.HUCKSTER_LABELS[k],
                })),
                photo_options: Object.keys(markets.PHOTO_LABELS).map((k) => ({
                    key: k,
                    label: markets.PHOTO_LABELS[k],
                })),
            });
        } catch (e) {
            res.status(500).json({ error: e.message || 'Ошибка meta' });
        }
    });

    router.get('/assignees', async (_req, res) => {
        try {
            await ensureSchema(db);
            const mapUser = (u) => {
                const label = String(u.full_name || u.username || '').trim() || String(u.username);
                return {
                    id: Number(u.id),
                    username: u.username,
                    full_name: u.full_name || '',
                    label,
                    specialty_id: u.specialty_id != null ? Number(u.specialty_id) : null,
                    specialty_name: u.specialty_name || '',
                    is_admin: u.username === 'admin',
                };
            };

            const [managers] = await db.query(
                `SELECT u.id, u.username, u.full_name, u.specialty_id, s.name AS specialty_name,
                        COALESCE(u.is_archived, 0) AS is_archived
                   FROM users u
                   INNER JOIN specialties s ON s.id = u.specialty_id
                  WHERE COALESCE(u.is_archived, 0) = 0
                    AND LOWER(TRIM(s.name)) = LOWER(?)
                  ORDER BY COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) ASC`,
                ['Менеджер маркетплейсов']
            );

            // Ответственный: только специальность «Контент-Менеджер»
            const [responsibles] = await db.query(
                `SELECT u.id, u.username, u.full_name, u.specialty_id, s.name AS specialty_name,
                        COALESCE(u.is_archived, 0) AS is_archived
                   FROM users u
                   INNER JOIN specialties s ON s.id = u.specialty_id
                  WHERE COALESCE(u.is_archived, 0) = 0
                    AND LOWER(TRIM(s.name)) = LOWER(?)
                  ORDER BY COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) ASC`,
                ['Контент-Менеджер']
            );

            const managersMapped = (managers || []).map(mapUser);
            const responsiblesMapped = (responsibles || []).map(mapUser);

            res.json({
                managers: managersMapped,
                responsibles: responsiblesMapped,
                // back-compat: раньше UI брал всех из data
                data: managersMapped,
            });
        } catch (e) {
            res.status(500).json({ error: e.message || 'Ошибка assignees' });
        }
    });

    /**
     * Сводка размещения для полосы KPI на вкладке Альмамед (снимок «сейчас»).
     * Без периода: воронка WIP + покрытие маркетплейсов для строк с sell_on_markets.
     */
    router.get('/placement-overview', async (req, res) => {
        try {
            await ensureSchema(db);
            const WIP = `status IN ('new','not_added','in_progress','revision','review')`;
            const [[a]] = await db.query(
                `SELECT
                    COUNT(*) AS total,
                    SUM(${WIP}) AS wip,
                    SUM(status = 'new') AS st_new,
                    SUM(status = 'not_added') AS st_not_added,
                    SUM(status = 'in_progress') AS st_in_progress,
                    SUM(status = 'revision') AS st_revision,
                    SUM(status = 'review') AS st_review,
                    SUM(status = 'verified') AS st_verified,
                    SUM(status = 'added') AS st_added,
                    SUM(${WIP} AND DATEDIFF(CURDATE(), DATE(created_at)) > 14) AS wip_stale14,
                    SUM(${WIP} AND priority = 'important') AS wip_important,
                    SUM(COALESCE(sell_on_markets, 0) = 1) AS markets_flag,
                    SUM(COALESCE(has_kits, 0) = 1) AS kits_flag
                   FROM dg_new_products
                  WHERE channel = 'almamed' AND status <> 'removed'`
            );
            const [[mp]] = await db.query(
                `SELECT
                    COUNT(*) AS linked,
                    SUM(m.status IN ('new','not_added','in_progress','revision','review')) AS mp_wip,
                    SUM(m.status = 'added') AS mp_added,
                    SUM(COALESCE(m.placement_ozon, 0) = 1) AS ozon,
                    SUM(COALESCE(m.placement_wb, 0) = 1) AS wb,
                    SUM(COALESCE(m.placement_ym, 0) = 1) AS ym,
                    SUM(
                      COALESCE(m.placement_ozon, 0) = 1
                      AND COALESCE(m.placement_wb, 0) = 1
                      AND COALESCE(m.placement_ym, 0) = 1
                    ) AS all3,
                    SUM(
                      COALESCE(m.placement_ozon, 0) = 0
                      AND COALESCE(m.placement_wb, 0) = 0
                      AND COALESCE(m.placement_ym, 0) = 0
                    ) AS none_live
                   FROM dg_new_products a
                   INNER JOIN dg_new_products m
                     ON m.source_almamed_id = a.id
                    AND m.channel = 'marketplaces'
                    AND m.status <> 'removed'
                  WHERE a.channel = 'almamed'
                    AND a.status <> 'removed'
                    AND COALESCE(a.sell_on_markets, 0) = 1`
            );
            const [[orphan]] = await db.query(
                `SELECT COUNT(*) AS c
                   FROM dg_new_products a
                  WHERE a.channel = 'almamed'
                    AND a.status <> 'removed'
                    AND COALESCE(a.sell_on_markets, 0) = 1
                    AND NOT EXISTS (
                      SELECT 1 FROM dg_new_products m
                       WHERE m.source_almamed_id = a.id
                         AND m.channel = 'marketplaces'
                         AND m.status <> 'removed'
                    )`
            );
            const n = (v) => Number(v) || 0;
            res.json({
                success: true,
                channel: 'almamed',
                generated_at: new Date().toISOString(),
                almamed: {
                    total: n(a && a.total),
                    wip: n(a && a.wip),
                    by_status: {
                        new: n(a && a.st_new),
                        not_added: n(a && a.st_not_added),
                        in_progress: n(a && a.st_in_progress),
                        revision: n(a && a.st_revision),
                        review: n(a && a.st_review),
                        verified: n(a && a.st_verified),
                        added: n(a && a.st_added),
                    },
                    wip_stale14: n(a && a.wip_stale14),
                    wip_important: n(a && a.wip_important),
                    markets_flag: n(a && a.markets_flag),
                    kits_flag: n(a && a.kits_flag),
                },
                markets: {
                    linked: n(mp && mp.linked),
                    wip: n(mp && mp.mp_wip),
                    added: n(mp && mp.mp_added),
                    ozon: n(mp && mp.ozon),
                    wb: n(mp && mp.wb),
                    ym: n(mp && mp.ym),
                    all3: n(mp && mp.all3),
                    none_live: n(mp && mp.none_live),
                    flag_without_row: n(orphan && orphan.c),
                },
            });
        } catch (e) {
            console.error('[new-products] placement-overview', e);
            res.status(500).json({ success: false, error: e.message || 'Ошибка сводки' });
        }
    });

    /**
     * KPI контент-отдела: добавления/день, время до размещения, доработки.
     * Query: from, to (YYYY-MM-DD), channel=all|almamed|marketplaces.
     */
    router.get('/content-stats', async (req, res) => {
        try {
            await ensureSchema(db);

            const channelRaw = String(req.query.channel || 'all').trim().toLowerCase();
            const channel =
                channelRaw === 'almamed' || channelRaw === 'marketplaces' ? channelRaw : 'all';

            const today = new Date();
            const todayYmd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

            function parseYmd(s) {
                const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
                if (!m) return null;
                const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
                if (Number.isNaN(d.getTime())) return null;
                return `${m[1]}-${m[2]}-${m[3]}`;
            }

            function addDaysYmd(ymd, delta) {
                const [y, mo, da] = ymd.split('-').map(Number);
                const d = new Date(y, mo - 1, da);
                d.setDate(d.getDate() + delta);
                return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            }

            function daysInclusive(fromYmd, toYmd) {
                const [y1, m1, d1] = fromYmd.split('-').map(Number);
                const [y2, m2, d2] = toYmd.split('-').map(Number);
                const a = Date.UTC(y1, m1 - 1, d1);
                const b = Date.UTC(y2, m2 - 1, d2);
                return Math.max(1, Math.floor((b - a) / 86400000) + 1);
            }

            let toYmd = parseYmd(req.query.to) || todayYmd;
            let fromYmd = parseYmd(req.query.from) || addDaysYmd(toYmd, -29);
            if (fromYmd > toYmd) {
                const tmp = fromYmd;
                fromYmd = toYmd;
                toYmd = tmp;
            }
            const periodDays = daysInclusive(fromYmd, toYmd);
            const fromTs = `${fromYmd} 00:00:00`;
            const toExclusive = `${addDaysYmd(toYmd, 1)} 00:00:00`;

            const channelSql = channel === 'all' ? '' : ' AND np.channel = ? ';
            const channelParams = channel === 'all' ? [] : [channel];

            function emptyMetrics(userId, name) {
                return {
                    user_id: userId == null ? null : Number(userId),
                    name: name || (userId == null ? 'Без ответственного' : `ID ${userId}`),
                    created_count: 0,
                    created_per_day: 0,
                    placement_count: 0,
                    placement_avg_hours: null,
                    placement_median_hours: null,
                    revision_events: 0,
                    revision_products: 0,
                    revision_avg_per_product: null,
                    verified_count: 0,
                    wip_now: {
                        in_progress: 0,
                        revision: 0,
                        review: 0,
                        new: 0,
                        not_added: 0,
                        total: 0,
                    },
                    crm_task_id: null,
                    crm_task_title: null,
                    crm_hours: null,
                    crm_hours_per_placement: null,
                    crm_links: {},
                };
            }

            function bucketKey(uid) {
                return uid == null || uid === '' || Number(uid) === 0 ? 'none' : String(Number(uid));
            }

            const buckets = new Map();
            function ensureBucket(uid, name) {
                const key = bucketKey(uid);
                if (!buckets.has(key)) {
                    buckets.set(key, emptyMetrics(key === 'none' ? null : Number(uid), name));
                } else if (name && buckets.get(key).name.startsWith('ID ')) {
                    buckets.get(key).name = name;
                }
                return buckets.get(key);
            }

            const [responsibles] = await db.query(
                `SELECT u.id, u.username, u.full_name
                   FROM users u
                   INNER JOIN specialties s ON s.id = u.specialty_id
                  WHERE COALESCE(u.is_archived, 0) = 0
                    AND LOWER(TRIM(s.name)) = LOWER(?)
                  ORDER BY COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) ASC`,
                ['Контент-Менеджер']
            );
            for (const u of responsibles || []) {
                const label = String(u.full_name || u.username || '').trim() || String(u.username);
                ensureBucket(u.id, label);
            }

            const [createdRows] = await db.query(
                `SELECT np.responsible_user_id AS uid,
                        MAX(NULLIF(TRIM(np.responsible_name), '')) AS rname,
                        COUNT(*) AS cnt
                   FROM dg_new_products np
                  WHERE np.status <> 'removed'
                    AND np.created_at >= ? AND np.created_at < ?
                    ${channelSql}
                  GROUP BY np.responsible_user_id`,
                [fromTs, toExclusive, ...channelParams]
            );
            for (const r of createdRows || []) {
                const b = ensureBucket(r.uid, r.rname);
                b.created_count = Number(r.cnt) || 0;
                b.created_per_day = Math.round((b.created_count / periodDays) * 100) / 100;
            }

            const placementHoursByKey = new Map();
            function pushPlacement(uid, name, createdAt, placementAt) {
                const c = createdAt ? new Date(createdAt).getTime() : NaN;
                const p = placementAt ? new Date(placementAt).getTime() : NaN;
                if (!Number.isFinite(c) || !Number.isFinite(p) || p <= c) return;
                const hours = (p - c) / 3600000;
                if (!(hours > 0)) return;
                const key = bucketKey(uid);
                ensureBucket(uid, name);
                if (!placementHoursByKey.has(key)) placementHoursByKey.set(key, []);
                placementHoursByKey.get(key).push(hours);
            }

            const [placeDated] = await db.query(
                `SELECT np.responsible_user_id AS uid,
                        NULLIF(TRIM(np.responsible_name), '') AS rname,
                        np.created_at,
                        COALESCE(np.placement_date, np.almamed_added_at) AS placement_ts
                   FROM dg_new_products np
                  WHERE np.status <> 'removed'
                    AND COALESCE(np.placement_date, np.almamed_added_at) IS NOT NULL
                    AND COALESCE(np.placement_date, np.almamed_added_at) >= ?
                    AND COALESCE(np.placement_date, np.almamed_added_at) < ?
                    ${channelSql}`,
                [fromTs, toExclusive, ...channelParams]
            );
            for (const r of placeDated || []) {
                pushPlacement(r.uid, r.rname, r.created_at, r.placement_ts);
            }

            const [placeLog] = await db.query(
                `SELECT np.responsible_user_id AS uid,
                        NULLIF(TRIM(np.responsible_name), '') AS rname,
                        np.created_at,
                        MIN(l.changed_at) AS placement_ts
                   FROM dg_new_products_log l
                   INNER JOIN dg_new_products np ON np.id = l.product_id
                  WHERE np.status <> 'removed'
                    AND COALESCE(np.placement_date, np.almamed_added_at) IS NULL
                    AND l.field = 'status'
                    AND l.new_value IN ('Добавлен', 'Проверен')
                    AND l.changed_at >= ? AND l.changed_at < ?
                    ${channelSql}
                  GROUP BY np.id, np.responsible_user_id, np.responsible_name, np.created_at`,
                [fromTs, toExclusive, ...channelParams]
            );
            for (const r of placeLog || []) {
                pushPlacement(r.uid, r.rname, r.created_at, r.placement_ts);
            }

            function median(arr) {
                if (!arr || !arr.length) return null;
                const s = arr.slice().sort((a, b) => a - b);
                const mid = Math.floor(s.length / 2);
                const v = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
                return Math.round(v * 10) / 10;
            }

            for (const [key, hours] of placementHoursByKey.entries()) {
                const b = buckets.get(key) || ensureBucket(key === 'none' ? null : Number(key));
                b.placement_count = hours.length;
                const sum = hours.reduce((a, h) => a + h, 0);
                b.placement_avg_hours = Math.round((sum / hours.length) * 10) / 10;
                b.placement_median_hours = median(hours);
            }

            const [revRows] = await db.query(
                `SELECT np.responsible_user_id AS uid,
                        MAX(NULLIF(TRIM(np.responsible_name), '')) AS rname,
                        COUNT(*) AS events,
                        COUNT(DISTINCT l.product_id) AS products
                   FROM dg_new_products_log l
                   INNER JOIN dg_new_products np ON np.id = l.product_id
                  WHERE l.field = 'status'
                    AND l.new_value = 'На доработке'
                    AND l.changed_at >= ? AND l.changed_at < ?
                    ${channelSql}
                  GROUP BY np.responsible_user_id`,
                [fromTs, toExclusive, ...channelParams]
            );
            for (const r of revRows || []) {
                const b = ensureBucket(r.uid, r.rname);
                b.revision_events = Number(r.events) || 0;
                b.revision_products = Number(r.products) || 0;
                b.revision_avg_per_product =
                    b.revision_products > 0
                        ? Math.round((b.revision_events / b.revision_products) * 100) / 100
                        : null;
            }

            const [verRows] = await db.query(
                `SELECT np.responsible_user_id AS uid,
                        MAX(NULLIF(TRIM(np.responsible_name), '')) AS rname,
                        COUNT(*) AS cnt
                   FROM dg_new_products_log l
                   INNER JOIN dg_new_products np ON np.id = l.product_id
                  WHERE l.field = 'status'
                    AND l.new_value = 'Проверен'
                    AND l.changed_at >= ? AND l.changed_at < ?
                    ${channelSql}
                  GROUP BY np.responsible_user_id`,
                [fromTs, toExclusive, ...channelParams]
            );
            for (const r of verRows || []) {
                const b = ensureBucket(r.uid, r.rname);
                b.verified_count = Number(r.cnt) || 0;
            }

            const [wipRows] = await db.query(
                `SELECT np.responsible_user_id AS uid,
                        MAX(NULLIF(TRIM(np.responsible_name), '')) AS rname,
                        np.status,
                        COUNT(*) AS cnt
                   FROM dg_new_products np
                  WHERE np.status IN ('new', 'not_added', 'in_progress', 'revision', 'review')
                    ${channelSql}
                  GROUP BY np.responsible_user_id, np.status`,
                [...channelParams]
            );
            for (const r of wipRows || []) {
                const b = ensureBucket(r.uid, r.rname);
                const st = String(r.status || '');
                const n = Number(r.cnt) || 0;
                if (st in b.wip_now) b.wip_now[st] = n;
                b.wip_now.total += n;
            }

            const managers = [];
            let unassigned = null;
            for (const [key, b] of buckets.entries()) {
                if (key === 'none') {
                    unassigned = b;
                } else {
                    managers.push(b);
                }
            }
            managers.sort((a, b) =>
                String(a.name || '').localeCompare(String(b.name || ''), 'ru', { sensitivity: 'base' })
            );
            if (!unassigned) unassigned = emptyMetrics(null, 'Без ответственного');

            // Привязка CRM-задач: scope = channel (almamed|marketplaces); для all — оба scope, часы суммируются.
            const crmScopes =
                channel === 'almamed' || channel === 'marketplaces' ? [channel] : ['almamed', 'marketplaces'];
            const [linkRows] = await db.query(
                `SELECT user_id, scope, crm_task_id FROM dg_np_crm_task_links WHERE scope IN (?)`,
                [crmScopes]
            );
            /** @type {Map<number, Map<string, number>>} */
            const tasksByUserScope = new Map();
            const allTaskIds = new Set();
            for (const r of linkRows || []) {
                const uid = Number(r.user_id);
                const tid = Number(r.crm_task_id);
                const sc = String(r.scope || '');
                if (!Number.isFinite(uid) || !Number.isFinite(tid) || tid < 1) continue;
                if (sc !== 'almamed' && sc !== 'marketplaces') continue;
                if (!tasksByUserScope.has(uid)) tasksByUserScope.set(uid, new Map());
                tasksByUserScope.get(uid).set(sc, tid);
                allTaskIds.add(tid);
            }
            const taskIds = [...allTaskIds];
            let crmMeta = {
                configured: crmPrime.isCrmConfigured(),
                scopes: crmScopes,
                scope: crmScopes.length === 1 ? crmScopes[0] : 'all',
                error: null,
            };
            const hoursRes = await crmPrime.sumHoursByTaskIds(taskIds, fromYmd, toYmd);
            const titlesRes = await crmPrime.fetchTaskTitles(taskIds);
            if (hoursRes.error) crmMeta.error = hoursRes.error;
            else if (titlesRes.error) crmMeta.error = titlesRes.error;
            crmMeta.configured = !!(hoursRes.configured || titlesRes.configured);

            for (const m of managers) {
                const uid = Number(m.user_id);
                const byScope = tasksByUserScope.get(uid) || new Map();
                const links = {};
                let hoursSum = null;
                let primaryTid = null;
                let primaryTitle = null;
                for (const sc of crmScopes) {
                    const tid = byScope.get(sc);
                    if (!tid) {
                        links[sc] = { crm_task_id: null, crm_task_title: null, crm_hours: null };
                        continue;
                    }
                    let h = null;
                    if (hoursRes.hoursByTaskId.has(tid)) h = hoursRes.hoursByTaskId.get(tid);
                    else if (crmMeta.configured && !hoursRes.error) h = 0;
                    links[sc] = {
                        crm_task_id: tid,
                        crm_task_title: titlesRes.titles.get(tid) || null,
                        crm_hours: h,
                    };
                    if (h != null) hoursSum = (hoursSum == null ? 0 : hoursSum) + h;
                    if (primaryTid == null) {
                        primaryTid = tid;
                        primaryTitle = links[sc].crm_task_title;
                    }
                }
                m.crm_links = links;
                if (crmScopes.length === 1) {
                    const only = links[crmScopes[0]] || {};
                    m.crm_task_id = only.crm_task_id != null ? only.crm_task_id : null;
                    m.crm_task_title = only.crm_task_title || null;
                    m.crm_hours = only.crm_hours;
                } else {
                    // «Альмамед + Маркеты»: обе привязки; crm_task_id = маркетов (или альмамед), для сортировки.
                    const mp = links.marketplaces || {};
                    const al = links.almamed || {};
                    m.crm_task_id =
                        mp.crm_task_id != null
                            ? mp.crm_task_id
                            : al.crm_task_id != null
                              ? al.crm_task_id
                              : null;
                    m.crm_task_title = mp.crm_task_title || al.crm_task_title || primaryTitle;
                    m.crm_hours = hoursSum;
                }
                if (m.crm_hours != null && Number(m.placement_count) > 0) {
                    m.crm_hours_per_placement =
                        Math.round((m.crm_hours / Number(m.placement_count)) * 100) / 100;
                }
            }

            res.json({
                success: true,
                period: { from: fromYmd, to: toYmd, days: periodDays },
                channel,
                crm: crmMeta,
                managers,
                unassigned,
            });
            return;
        } catch (e) {
            res.status(500).json({ success: false, error: e.message || 'Ошибка content-stats' });
        }
    });

    /**
     * Постоянные задачи КМ: инфографика (норма 10 карточек/день).
     * Query: from, to (YYYY-MM-DD). Scope CRM = infographic.
     */
    router.get('/standing-stats', async (req, res) => {
        try {
            await ensureSchema(db);
            const QUOTA_PER_DAY = 10;

            const today = new Date();
            const todayYmd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

            function parseYmd(s) {
                const m = String(s || '')
                    .trim()
                    .match(/^(\d{4})-(\d{2})-(\d{2})$/);
                if (!m) return null;
                const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
                if (Number.isNaN(d.getTime())) return null;
                return `${m[1]}-${m[2]}-${m[3]}`;
            }

            function addDaysYmd(ymd, delta) {
                const [y, mo, da] = ymd.split('-').map(Number);
                const d = new Date(y, mo - 1, da);
                d.setDate(d.getDate() + delta);
                return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            }

            function daysInclusive(fromYmd, toYmd) {
                const [y1, m1, d1] = fromYmd.split('-').map(Number);
                const [y2, m2, d2] = toYmd.split('-').map(Number);
                const a = Date.UTC(y1, m1 - 1, d1);
                const b = Date.UTC(y2, m2 - 1, d2);
                return Math.max(1, Math.floor((b - a) / 86400000) + 1);
            }

            let toYmd = parseYmd(req.query.to) || todayYmd;
            let fromYmd = parseYmd(req.query.from) || addDaysYmd(toYmd, -29);
            if (fromYmd > toYmd) {
                const tmp = fromYmd;
                fromYmd = toYmd;
                toYmd = tmp;
            }
            const periodDays = daysInclusive(fromYmd, toYmd);
            const linkScope = 'infographic';

            const [responsibles] = await db.query(
                `SELECT u.id, u.username, u.full_name
                   FROM users u
                   INNER JOIN specialties s ON s.id = u.specialty_id
                  WHERE COALESCE(u.is_archived, 0) = 0
                    AND LOWER(TRIM(s.name)) = LOWER(?)
                  ORDER BY COALESCE(NULLIF(TRIM(u.full_name), ''), u.username) ASC`,
                ['Контент-Менеджер']
            );

            const [linkRows] = await db.query(
                `SELECT user_id, crm_task_id FROM dg_np_crm_task_links WHERE scope = ?`,
                [linkScope]
            );
            const taskByUser = new Map();
            for (const r of linkRows || []) {
                const uid = Number(r.user_id);
                const tid = Number(r.crm_task_id);
                if (Number.isFinite(uid) && Number.isFinite(tid) && tid > 0) taskByUser.set(uid, tid);
            }
            const taskIds = [...new Set(taskByUser.values())];
            const hoursRes = await crmPrime.sumHoursByTaskIds(taskIds, fromYmd, toYmd);
            const titlesRes = await crmPrime.fetchTaskTitles(taskIds);
            const crmMeta = {
                configured: !!(hoursRes.configured || titlesRes.configured),
                scope: linkScope,
                error: hoursRes.error || titlesRes.error || null,
            };

            const managers = [];
            for (const u of responsibles || []) {
                const uid = Number(u.id);
                const name =
                    String(u.full_name || u.username || '').trim() || String(u.username || `ID ${uid}`);
                const tid = taskByUser.get(uid) || null;
                let crmHours = null;
                let crmTitle = null;
                if (tid) {
                    crmTitle = titlesRes.titles.get(tid) || null;
                    if (hoursRes.hoursByTaskId.has(tid)) crmHours = hoursRes.hoursByTaskId.get(tid);
                    else if (crmMeta.configured && !hoursRes.error) crmHours = 0;
                }
                // Средние по календарным дням периода (не «норма × дни» — работа не каждый день).
                let hoursPerTen = null;
                let minutesPerCard = null;
                if (crmHours != null && periodDays > 0) {
                    hoursPerTen = Math.round((crmHours / periodDays) * 100) / 100;
                    minutesPerCard =
                        Math.round(((crmHours * 60) / (periodDays * QUOTA_PER_DAY)) * 10) / 10;
                }
                managers.push({
                    user_id: uid,
                    name,
                    crm_task_id: tid,
                    crm_task_title: crmTitle,
                    crm_hours: crmHours,
                    period_days: periodDays,
                    hours_per_ten: hoursPerTen,
                    minutes_per_card: minutesPerCard,
                });
            }

            managers.sort((a, b) =>
                String(a.name || '').localeCompare(String(b.name || ''), 'ru', { sensitivity: 'base' })
            );

            res.json({
                success: true,
                period: { from: fromYmd, to: toYmd, days: periodDays },
                quota_per_day: QUOTA_PER_DAY,
                task_title: 'Проработка инфографики на товарах',
                crm: crmMeta,
                managers,
            });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message || 'Ошибка standing-stats' });
        }
    });

    /** Привязки КМ → CRM task_id. scope: almamed | marketplaces | infographic. */
    router.get('/crm-task-links', async (req, res) => {
        try {
            const scope = normCrmScope(req.query.scope, 'marketplaces');
            const denied = assertActorPageAccess(req.datagonActor, crmScopePageKey(scope), { write: false });
            if (denied) {
                return res.status(denied.status).json({
                    success: false,
                    error: denied.error,
                    code: denied.code,
                });
            }
            await ensureSchema(db);
            const [rows] = await db.query(
                `SELECT user_id, scope, crm_task_id, updated_at FROM dg_np_crm_task_links WHERE scope = ?`,
                [scope]
            );
            res.json({
                success: true,
                scope,
                crm_configured: crmPrime.isCrmConfigured(),
                links: (rows || []).map((r) => ({
                    user_id: Number(r.user_id),
                    scope: r.scope,
                    crm_task_id: Number(r.crm_task_id),
                    updated_at: r.updated_at,
                })),
            });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message || 'Ошибка crm-task-links' });
        }
    });

    router.put('/crm-task-links', async (req, res) => {
        try {
            const body = req.body || {};
            const scope = normCrmScope(body.scope, 'marketplaces');
            const denied = assertActorPageAccess(req.datagonActor, crmScopePageKey(scope), { write: true });
            if (denied) {
                return res.status(denied.status).json({
                    success: false,
                    error: denied.error,
                    code: denied.code,
                });
            }
            await ensureSchema(db);
            const userId = parseInt(body.user_id, 10);
            if (!Number.isFinite(userId) || userId < 1) {
                return res.status(400).json({ success: false, error: 'Нужен user_id' });
            }
            const rawTask = body.crm_task_id;
            const clear =
                rawTask == null ||
                rawTask === '' ||
                String(rawTask).trim() === '0' ||
                String(rawTask).trim().toLowerCase() === 'null';
            if (clear) {
                await db.query(`DELETE FROM dg_np_crm_task_links WHERE user_id = ? AND scope = ?`, [
                    userId,
                    scope,
                ]);
                return res.json({ success: true, scope, user_id: userId, crm_task_id: null });
            }
            const taskId = parseInt(rawTask, 10);
            if (!Number.isFinite(taskId) || taskId < 1) {
                return res.status(400).json({ success: false, error: 'Некорректный crm_task_id' });
            }
            await db.query(
                `INSERT INTO dg_np_crm_task_links (user_id, scope, crm_task_id)
                 VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE crm_task_id = VALUES(crm_task_id)`,
                [userId, scope, taskId]
            );
            let title = null;
            if (crmPrime.isCrmConfigured()) {
                const t = await crmPrime.fetchTaskTitles([taskId]);
                title = t.titles.get(taskId) || null;
            }
            res.json({
                success: true,
                scope,
                user_id: userId,
                crm_task_id: taskId,
                crm_task_title: title,
                crm_configured: crmPrime.isCrmConfigured(),
            });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message || 'Ошибка сохранения привязки' });
        }
    });

    router.get('/', async (req, res) => {
        try {
            await ensureSchema(db);
            const channel = normChannel(req.query.channel);
            const search = String(req.query.search || '').trim();
            const status = String(req.query.status || '').trim();
            const priority = String(req.query.priority || '').trim();
            const brand = String(req.query.brand || '').trim();
            const responsible = String(req.query.responsible || '').trim();
            const manager = String(req.query.manager || '').trim();
            const excludeVerified =
                channel === 'almamed' &&
                (String(req.query.exclude_verified || '') === '1' ||
                    String(req.query.hide_placed || '') === '1' ||
                    String(req.query.hide_placed || '').toLowerCase() === 'yes');
            const wipOnly = String(req.query.wip || '') === '1';
            let staleDays = parseInt(req.query.stale_days, 10);
            if (!Number.isFinite(staleDays) || staleDays < 1) staleDays = 0;
            const placement = String(req.query.placement || '')
                .trim()
                .toLowerCase();
            const gapRaw = String(req.query.gap || '').trim();
            const gap = markets.PRESENCE_GAP_KEYS.has(gapRaw) ? gapRaw : '';

            let limit = parseInt(req.query.limit, 10);
            if (!Number.isFinite(limit) || limit < 1) limit = 100;
            if (limit > 500) limit = 500;
            let offset = parseInt(req.query.offset, 10);
            if (!Number.isFinite(offset) || offset < 0) offset = 0;

            let sortBy = String(req.query.sort_by || 'priority').trim();
            if (!SORT_KEYS.has(sortBy)) sortBy = 'priority';
            const sortDesc = String(req.query.sort_dir || 'asc').toLowerCase() === 'desc';

            const where = ['channel = ?'];
            const params = [channel];
            const WIP_SQL = `status IN ('new','not_added','in_progress','revision','review')`;

            const marketFilter = channel === 'marketplaces'
                ? marketplaceListFilter({ status, wipOnly, staleDays }) : null;
            if (marketFilter) {
                where.push(marketFilter.sql);
            } else if (status && STATUSES.has(status)) {
                where.push('status = ?');
                params.push(status);
            } else {
                // переданные в МС и удалённые не показываем в очереди Альмамед
                where.push("status <> 'transferred'");
                where.push("status <> 'removed'");
                // пресет «Убрать размещенные»: скрыть «Проверен» без soft-delete
                if (excludeVerified) {
                    where.push("status <> 'verified'");
                }
            }
            if (!marketFilter && (wipOnly || staleDays > 0) && !(status && STATUSES.has(status))) {
                where.push(WIP_SQL);
            }
            if (staleDays > 0) {
                where.push('DATEDIFF(CURDATE(), DATE(created_at)) > ?');
                params.push(staleDays);
            }
            if (placement === 'none') {
                where.push(
                    'COALESCE(placement_ozon,0)=0 AND COALESCE(placement_wb,0)=0 AND COALESCE(placement_ym,0)=0'
                );
            } else if (placement === 'all3') {
                where.push(
                    'COALESCE(placement_ozon,0)=1 AND COALESCE(placement_wb,0)=1 AND COALESCE(placement_ym,0)=1'
                );
            } else if (placement === 'any') {
                where.push(
                    '(COALESCE(placement_ozon,0)=1 OR COALESCE(placement_wb,0)=1 OR COALESCE(placement_ym,0)=1)'
                );
            }
            if (priority && PRIORITIES.has(priority)) {
                where.push('priority = ?');
                params.push(priority);
            }
            if (brand) {
                where.push('brand LIKE ?');
                params.push(`%${brand}%`);
            }
            if (responsible === 'none') {
                where.push('responsible_user_id IS NULL');
            } else if (responsible) {
                const rid = parseInt(responsible, 10);
                if (Number.isFinite(rid) && rid > 0) {
                    where.push('responsible_user_id = ?');
                    params.push(rid);
                }
            }
            if (manager === 'none') {
                where.push('product_manager_user_id IS NULL');
            } else if (manager) {
                const mid = parseInt(manager, 10);
                if (Number.isFinite(mid) && mid > 0) {
                    where.push('product_manager_user_id = ?');
                    params.push(mid);
                }
            }
            if (search) {
                const rawSearch = String(search || '')
                    .replace(/[\u200B-\u200D\uFEFF]/g, '')
                    .replace(/\u00a0/g, ' ')
                    .trim();
                const idOnly = /^id:\s*\d+$/i.test(rawSearch);
                const idNum = parseInt(rawSearch.replace(/^id:\s*/i, '').trim(), 10);
                // Только «id:123» — строго по channel_num/id. Чистый «40642» — ещё артикул/код
                // (коды МС часто чисто числовые; иначе умный поиск «не находит»).
                if (idOnly && Number.isFinite(idNum) && idNum > 0) {
                    where.push('(channel_num = ? OR id = ?)');
                    params.push(idNum, idNum);
                } else {
                    const like = `%${rawSearch}%`;
                    const parts = [
                        'title LIKE ?',
                        'article LIKE ?',
                        'brand LIKE ?',
                        'supplier_url LIKE ?',
                        'comment LIKE ?',
                        "COALESCE(manager_comment,'') LIKE ?",
                        'product_manager_name LIKE ?',
                        'responsible_name LIKE ?',
                        "COALESCE(product_code,'') LIKE ?",
                        "COALESCE(barcode,'') LIKE ?",
                        "COALESCE(ru_url,'') LIKE ?",
                        "COALESCE(ss_ds_url,'') LIKE ?",
                        'CAST(COALESCE(channel_num, id) AS CHAR) LIKE ?',
                    ];
                    const likeParams = [
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                        like,
                    ];
                    if (Number.isFinite(idNum) && idNum > 0 && /^\d+$/.test(rawSearch)) {
                        parts.push('channel_num = ?', 'id = ?', 'article = ?', 'product_code = ?');
                        likeParams.push(idNum, idNum, rawSearch, rawSearch);
                    }
                    where.push('(' + parts.join(' OR ') + ')');
                    params.push(...likeParams);
                }
            }

            let whereSql = where.join(' AND ');
            if (gap) {
                const gapIds = await markets.idsMissingPresenceGap(db, whereSql, params, gap);
                if (!gapIds.length) {
                    return res.json({
                        success: true,
                        data: [],
                        total: 0,
                        limit,
                        offset,
                        channel,
                        incomplete_count: 0,
                        sync_script: getNewProductsSyncMeta(),
                        required_fields: channel === 'marketplaces' ? markets.MARKETS_REQUIRED : REQUIRED_KEYS,
                        can_edit_huckster: actorCanEditHuckster(req.datagonActor),
                        can_set_verified: actorCanSetVerified(req.datagonActor),
                        applied_filters: {
                            ...(marketFilter ? marketFilter.summary : {}),
                            search,
                            status: marketFilter ? marketFilter.summary.status : status || '',
                            priority: priority || '',
                            brand,
                            responsible,
                            manager,
                            exclude_verified: excludeVerified ? '1' : '0',
                            wip: wipOnly ? '1' : '0',
                            stale_days: staleDays > 0 ? String(staleDays) : '',
                            placement:
                                placement === 'none' || placement === 'all3' || placement === 'any' ? placement : '',
                            gap,
                        },
                        sort_by: sortBy,
                        sort_dir: sortDesc ? 'desc' : 'asc',
                    });
                }
                where.push(`id IN (${gapIds.map(() => '?').join(',')})`);
                params.push(...gapIds);
                whereSql = where.join(' AND ');
            }
            let orderSql;
            if (sortBy === 'priority') {
                orderSql = `${PRIORITY_ORDER_SQL} ${sortDesc ? 'DESC' : 'ASC'}, COALESCE(channel_num, id) DESC`;
            } else if (sortBy === 'id') {
                orderSql = `COALESCE(channel_num, id) ${sortDesc ? 'DESC' : 'ASC'}, id DESC`;
            } else {
                orderSql = `\`${sortBy}\` ${sortDesc ? 'DESC' : 'ASC'}, COALESCE(channel_num, id) DESC`;
            }

            const [[cnt]] = await db.query(
                `SELECT COUNT(*) AS total FROM dg_new_products WHERE ${whereSql}`,
                params
            );
            const [rows] = await db.query(
                `SELECT * FROM dg_new_products WHERE ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );

            const mapped = (rows || []).map(mapRow);
            await markets.attachKitsToMapped(db, mapped);
            if (marketFilter) {
                for (const row of mapped) row.kits = row.kits.filter(marketFilter.matchesKit);
            }
            await markets.attachCrossChannelLinks(db, mapped);
            await markets.attachPresenceBadges(db, mapped);
            await markets.stampAlmamedAddedAtFromPresence(db, mapped);
            // Не зовём enrichMarketsRowsFromMs на GET списка: N×SQL + UPDATE/лог на каждую
            // недозаполненную строку маркетов держали ответ 30–60+ с («вечная Загрузка…»).
            // Обогащение из МС — на sync-markets-queue / точечных PATCH / upsert из Альмамед.
            // Лёгкая ретрозапись в журнал (название/ответственный уже в строке, лога не было).
            if (channel === 'marketplaces') {
                try {
                    await markets.backfillMissingMsEnrichLogs(db, mapped);
                } catch (be) {
                    console.warn('[new-products] backfill markets logs', be && be.message);
                }
            }
            const incomplete = mapped.filter((r) => r.missing_required && r.missing_required.length).length;

            res.json({
                success: true,
                data: mapped,
                total: Number(cnt?.total || 0),
                limit,
                offset,
                channel,
                incomplete_count: incomplete,
                sync_script: getNewProductsSyncMeta(),
                required_fields: channel === 'marketplaces' ? markets.MARKETS_REQUIRED : REQUIRED_KEYS,
                can_edit_huckster: actorCanEditHuckster(req.datagonActor),
                can_set_verified: actorCanSetVerified(req.datagonActor),
                applied_filters: {
                    ...(marketFilter ? marketFilter.summary : {}),
                    search,
                    status: marketFilter ? marketFilter.summary.status : status || '',
                    priority: priority || '',
                    brand,
                    responsible,
                    manager,
                    exclude_verified: excludeVerified ? '1' : '0',
                    wip: wipOnly ? '1' : '0',
                    stale_days: staleDays > 0 ? String(staleDays) : '',
                    placement: placement === 'none' || placement === 'all3' || placement === 'any' ? placement : '',
                    gap,
                },
                sort_by: sortBy,
                sort_dir: sortDesc ? 'desc' : 'asc',
            });
        } catch (e) {
            console.error('[new-products] GET /', e);
            res.status(500).json({ error: e.message || 'Ошибка списка' });
        }
    });

    router.post('/', async (req, res) => {
        try {
            await ensureSchema(db);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const channel = normChannel(body.channel);
            const title = clip(body.title, 128);
            const comment = clip(body.comment, 65535);

            let status = normStatus(body.status) || 'new';
            if (channel === 'marketplaces') {
                if (!markets.MARKETS_STATUSES.has(status) || status === 'removed') status = 'new';
            } else if (!AUTO_STATUSES.has(status) && status !== 'in_progress') {
                status = 'new';
            }

            const manager = await resolveUserLabel(db, body.product_manager_user_id);
            const responsible = await resolveUserLabel(db, body.responsible_user_id);
            const actor = req.datagonActor;

            const draft = {
                article: clip(body.article, 128) || null,
                title,
                price_almamed: parsePrice(body.price_almamed),
                supplier_url: clip(body.supplier_url, 2048) || null,
                priority: normPriority(body.priority),
                product_code: clip(body.product_code, 128) || null,
                barcode: clip(body.barcode, 512) || null,
                price_markets: parsePrice(body.price_markets),
                dimensions_text: clip(body.dimensions_text, 512) || null,
                length_cm: markets.parseNum(body.length_cm),
                width_cm: markets.parseNum(body.width_cm),
                height_cm: markets.parseNum(body.height_cm),
                weight_kg: markets.parseNum(body.weight_kg),
                vat: clip(body.vat, 64) || null,
                ru_url: clip(body.ru_url, 2048) || null,
                ss_ds_url: clip(body.ss_ds_url, 2048) || null,
                comment: comment || null,
                placement_ozon: 0,
                placement_wb: 0,
                placement_ym: 0,
            };
            const auto = resolveAutoStatus(status, draft, channel);
            status = auto.status;
            if (channel === 'marketplaces' && status === 'revision' && !comment) {
                return res.status(400).json({ error: 'Для статуса «На доработке» нужен комментарий' });
            }
            if (channel !== 'marketplaces' && status === 'revision' && !comment) {
                return res.status(400).json({ error: 'Для статуса «На доработке» нужен комментарий' });
            }

            let almamedAddedAt = null;
            if (status === 'added') almamedAddedAt = new Date();

            if (channel === 'marketplaces' && draft.product_code) {
                const conflict = await findMarketsCodeConflict(draft.product_code);
                if (conflict) {
                    return res.status(409).json({
                        error: conflict.message,
                        code: 'DUPLICATE_PRODUCT_CODE',
                        conflict,
                    });
                }
            }

            const channelNum = await markets.allocChannelNum(db, channel);
            const [ins] = await db.query(
                `INSERT INTO dg_new_products (
                    channel, channel_num, product_manager_user_id, product_manager_name,
                    responsible_user_id, responsible_name, article, title, price_almamed,
                    supplier_url, brand, priority, status, comment, almamed_added_at, almamed_url,
                    product_code, barcode, price_markets, dimensions_text, length_cm, width_cm, height_cm, weight_kg,
                    vat, ru_url, ss_ds_url, created_by_user_id
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    channel,
                    channelNum,
                    manager.id,
                    manager.name,
                    responsible.id,
                    responsible.name,
                    draft.article,
                    title,
                    draft.price_almamed,
                    draft.supplier_url,
                    clip(body.brand, 255) || null,
                    draft.priority,
                    status,
                    comment || null,
                    almamedAddedAt,
                    clip(body.almamed_url, 2048) || null,
                    draft.product_code,
                    draft.barcode,
                    draft.price_markets,
                    draft.dimensions_text,
                    draft.length_cm,
                    draft.width_cm,
                    draft.height_cm,
                    draft.weight_kg,
                    draft.vat,
                    draft.ru_url,
                    draft.ss_ds_url,
                    actor && actor.id != null ? Number(actor.id) : null,
                ]
            );

            const [[row]] = await db.query('SELECT * FROM dg_new_products WHERE id = ? LIMIT 1', [ins.insertId]);
            try {
                await insertProductLog(db, {
                    productId: ins.insertId,
                    channel,
                    field: '_row',
                    oldValue: null,
                    newValue: clipLogVal(row.title || row.article || '#' + ins.insertId),
                    action: 'create',
                    source: 'ui',
                    actor,
                });
            } catch (le) {
                console.warn('[new-products] create log', le);
            }
            const mapped = mapRow(row);
            crmNotify.scheduleInstant(db);
            res.json({
                success: true,
                data: mapped,
                missing_required: mapped.missing_required,
                auto_status_changed: auto.changed,
            });
        } catch (e) {
            console.error('[new-products] POST /', e);
            res.status(500).json({ error: e.message || 'Ошибка создания' });
        }
    });

    /**
     * Массовое добавление: строки «артикул;название» (разделитель — первая `;`).
     * Body: { channel, text } или { channel, lines: [{article,title},…] }.
     */
    router.post('/bulk', async (req, res) => {
        const t0 = Date.now();
        try {
            await ensureSchema(db);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const channel = normChannel(body.channel);
            const actor = req.datagonActor;
            const MAX_LINES = 500;

            const parsed = [];
            const errors = [];
            let rawLines = [];
            if (Array.isArray(body.lines)) {
                rawLines = body.lines.map((x, i) => {
                    if (x && typeof x === 'object') {
                        return {
                            lineNo: i + 1,
                            article: String(x.article || '').trim(),
                            title: String(x.title || '').trim(),
                        };
                    }
                    return { lineNo: i + 1, raw: String(x == null ? '' : x) };
                });
            } else {
                const text = String(body.text != null ? body.text : body.urls_text || '');
                text.split(/\r?\n/).forEach((line, i) => {
                    rawLines.push({ lineNo: i + 1, raw: line });
                });
            }

            for (const item of rawLines) {
                if (parsed.length >= MAX_LINES) {
                    errors.push({
                        line: item.lineNo,
                        error: `Лимит ${MAX_LINES} строк за один запрос`,
                    });
                    break;
                }
                let article = '';
                let title = '';
                if (item.article != null || item.title != null) {
                    article = clip(item.article, 128);
                    title = clip(item.title, 128);
                } else {
                    const raw = String(item.raw || '').trim();
                    if (!raw || raw.startsWith('#')) continue;
                    const sep = raw.indexOf(';');
                    if (sep < 0) {
                        errors.push({
                            line: item.lineNo,
                            code: raw.slice(0, 64),
                            error: 'Нет разделителя «;» (формат: артикул;название)',
                        });
                        continue;
                    }
                    article = clip(raw.slice(0, sep).trim(), 128);
                    title = clip(raw.slice(sep + 1).trim(), 128);
                }
                if (!article) {
                    errors.push({ line: item.lineNo, error: 'Пустой артикул' });
                    continue;
                }
                if (!title) {
                    errors.push({
                        line: item.lineNo,
                        code: article,
                        error: 'Пустое название после «;»',
                    });
                    continue;
                }
                parsed.push({ lineNo: item.lineNo, article, title });
            }

            if (!parsed.length) {
                return res.status(400).json({
                    success: false,
                    error: 'Нет корректных строк для добавления',
                    total: rawLines.length,
                    created: 0,
                    skipped: errors.length,
                    errors: errors.slice(0, 20),
                    duration_sec: Math.round((Date.now() - t0) / 1000),
                });
            }

            let created = 0;
            const createdIds = [];
            for (const row of parsed) {
                try {
                    const status = 'new';
                    const channelNum = await markets.allocChannelNum(db, channel);
                    const [ins] = await db.query(
                        `INSERT INTO dg_new_products (
                            channel, channel_num, product_manager_user_id, product_manager_name,
                            responsible_user_id, responsible_name, article, title, price_almamed,
                            supplier_url, brand, priority, status, comment, almamed_added_at, almamed_url,
                            product_code, barcode, price_markets, dimensions_text, length_cm, width_cm, height_cm, weight_kg,
                            vat, ru_url, created_by_user_id
                         ) VALUES (?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, NULL, 'normal', ?, NULL, NULL, NULL,
                            NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
                        [
                            channel,
                            channelNum,
                            row.article,
                            row.title,
                            status,
                            actor && actor.id != null ? Number(actor.id) : null,
                        ]
                    );
                    created += 1;
                    createdIds.push(ins.insertId);
                    try {
                        await insertProductLog(db, {
                            productId: ins.insertId,
                            channel,
                            field: '_row',
                            oldValue: null,
                            newValue: clipLogVal(row.title || row.article || '#' + ins.insertId),
                            action: 'create',
                            source: 'bulk',
                            actor,
                            note: 'Массовое добавление',
                        });
                    } catch (le) {
                        console.warn('[new-products] bulk create log', le);
                    }
                } catch (ie) {
                    errors.push({
                        line: row.lineNo,
                        code: row.article,
                        error: (ie && ie.message) || 'Ошибка вставки',
                    });
                }
            }

            const durationSec = Math.round((Date.now() - t0) / 1000);
            if (created > 0) crmNotify.scheduleInstant(db);
            res.json({
                success: true,
                channel,
                total: parsed.length,
                to_create: parsed.length,
                created,
                skipped: errors.length,
                created_ids: createdIds.slice(0, 50),
                errors: errors.slice(0, 20),
                duration_sec: durationSec,
                dry_run: false,
            });
        } catch (e) {
            console.error('[new-products] POST /bulk', e);
            res.status(500).json({ error: e.message || 'Ошибка массового добавления' });
        }
    });

    router.patch('/:id', async (req, res) => {
        try {
            await ensureSchema(db);
            const id = parseInt(req.params.id, 10);
            if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'Некорректный id' });

            const [[cur]] = await db.query('SELECT * FROM dg_new_products WHERE id = ? LIMIT 1', [id]);
            if (!cur) return res.status(404).json({ error: 'Запись не найдена' });
            if (cur.status === 'transferred' || cur.status === 'removed') {
                return res.status(400).json({ error: 'Запись уже закрыта и не редактируется' });
            }

            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const channel = cur.channel === 'marketplaces' ? 'marketplaces' : 'almamed';
            const fields = {};

            if ('title' in body) fields.title = clip(body.title, 128);
            if ('article' in body) {
                fields.article = clip(body.article, 128) || null;
                if (String(fields.article || '') !== String(cur.article || '')) {
                    fields.collision_detached = 0;
                }
            }
            if ('price_almamed' in body) fields.price_almamed = parsePrice(body.price_almamed);
            if ('supplier_url' in body) fields.supplier_url = clip(body.supplier_url, 2048) || null;
            if ('brand' in body) fields.brand = clip(body.brand, 255) || null;
            if ('priority' in body) fields.priority = normPriority(body.priority);
            if ('almamed_url' in body) fields.almamed_url = clip(body.almamed_url, 2048) || null;
            if ('comment' in body) fields.comment = clip(body.comment, 65535) || null;
            if ('manager_comment' in body) {
                fields.manager_comment = clip(body.manager_comment, 65535) || null;
            }
            if ('sell_on_markets' in body && channel === 'almamed') {
                fields.sell_on_markets =
                    body.sell_on_markets === true ||
                    body.sell_on_markets === 1 ||
                    String(body.sell_on_markets) === '1'
                        ? 1
                        : 0;
            }
            if ('has_kits' in body && channel === 'almamed') {
                fields.has_kits =
                    body.has_kits === true || body.has_kits === 1 || String(body.has_kits) === '1' ? 1 : 0;
            }
            if ('main_not_for_sale' in body) {
                fields.main_not_for_sale =
                    body.main_not_for_sale === true ||
                    body.main_not_for_sale === 1 ||
                    String(body.main_not_for_sale) === '1'
                        ? 1
                        : 0;
            }
            if ('product_code' in body) {
                const nextCode = clip(body.product_code, 128) || null;
                if (nextCode && channel === 'marketplaces') {
                    const conflict = await findMarketsCodeConflict(nextCode, { excludeProductId: id });
                    if (conflict) {
                        return res.status(409).json({
                            error: conflict.message,
                            code: 'DUPLICATE_PRODUCT_CODE',
                            conflict,
                        });
                    }
                }
                fields.product_code = nextCode;
            }
            if ('barcode' in body) fields.barcode = clip(body.barcode, 512) || null;
            if ('price_markets' in body) fields.price_markets = parsePrice(body.price_markets);
            if ('dimensions_text' in body) fields.dimensions_text = clip(body.dimensions_text, 512) || null;
            if ('length_cm' in body) fields.length_cm = markets.parseNum(body.length_cm);
            if ('width_cm' in body) fields.width_cm = markets.parseNum(body.width_cm);
            if ('height_cm' in body) fields.height_cm = markets.parseNum(body.height_cm);
            if ('weight_kg' in body) fields.weight_kg = markets.parseNum(body.weight_kg);
            if ('vat' in body) fields.vat = clip(body.vat, 64) || null;
            if ('ru_url' in body) fields.ru_url = clip(body.ru_url, 2048) || null;
            if ('ss_ds_url' in body) fields.ss_ds_url = clip(body.ss_ds_url, 2048) || null;
            if ('infographic' in body && channel === 'marketplaces') {
                if (body.infographic == null || body.infographic === '') {
                    fields.infographic = null;
                } else {
                    const ig = markets.normInfographic(body.infographic);
                    if (!ig) return res.status(400).json({ error: 'Некорректное значение «Инфографика»' });
                    fields.infographic = ig;
                }
            }
            if ('photo' in body && channel === 'marketplaces') {
                if (body.photo == null || body.photo === '') {
                    fields.photo = null;
                } else {
                    const ph = markets.normPhoto(body.photo);
                    if (!ph) return res.status(400).json({ error: 'Некорректное значение «Фото»' });
                    fields.photo = ph;
                }
            }
            if ('huckster' in body && channel === 'marketplaces') {
                if (!actorCanEditHuckster(req.datagonActor)) {
                    return res.status(403).json({
                        error: 'Менять «Huckster» может только менеджер маркетплейсов',
                        code: 'HUCKSTER_FORBIDDEN',
                    });
                }
                if (body.huckster == null || body.huckster === '') {
                    fields.huckster = null;
                } else {
                    const hk = markets.normHuckster(body.huckster);
                    if (!hk) return res.status(400).json({ error: 'Некорректное значение «Huckster»' });
                    fields.huckster = hk;
                }
            }

            if (
                !('dimensions_text' in body) &&
                ('length_cm' in fields || 'width_cm' in fields || 'height_cm' in fields || 'weight_kg' in fields)
            ) {
                const dimMerged = {
                    length_cm: 'length_cm' in fields ? fields.length_cm : cur.length_cm,
                    width_cm: 'width_cm' in fields ? fields.width_cm : cur.width_cm,
                    height_cm: 'height_cm' in fields ? fields.height_cm : cur.height_cm,
                    weight_kg: 'weight_kg' in fields ? fields.weight_kg : cur.weight_kg,
                };
                fields.dimensions_text = markets.formatDimensions(dimMerged) || null;
            }

            if ('product_manager_user_id' in body) {
                const m = await resolveUserLabel(db, body.product_manager_user_id);
                fields.product_manager_user_id = m.id;
                fields.product_manager_name = m.name;
            }
            if ('responsible_user_id' in body) {
                const r = await resolveUserLabel(db, body.responsible_user_id);
                fields.responsible_user_id = r.id;
                fields.responsible_name = r.name;
            }

            let nextStatus = cur.status;
            let statusExplicit = false;
            if ('status' in body) {
                const st = normStatus(body.status);
                if (!st || st === 'transferred' || st === 'removed') {
                    return res.status(400).json({ error: 'Некорректный статус' });
                }
                if (channel === 'marketplaces' && !markets.MARKETS_STATUSES.has(st)) {
                    return res.status(400).json({ error: 'Некорректный статус для маркетов' });
                }
                if (st === 'verified') {
                    if (!actorCanSetVerified(req.datagonActor)) {
                        return res.status(403).json({
                            error: 'Статус «Проверен» может поставить только проверка контента (admin / Полный доступ)',
                            code: 'VERIFIED_FORBIDDEN',
                        });
                    }
                    const mgrOk =
                        'manager_checked' in fields
                            ? Number(fields.manager_checked) === 1
                            : Number(cur.manager_checked) === 1;
                    if (!mgrOk) {
                        return res.status(400).json({
                            error: 'Сначала нужна галочка «Проверено менеджером»',
                            code: 'MANAGER_CHECK_REQUIRED',
                        });
                    }
                }
                nextStatus = st;
                statusExplicit = true;
                fields.status = st;
            }

            const merged = {
                ...cur,
                ...fields,
                article: 'article' in fields ? fields.article : cur.article,
                title: 'title' in fields ? fields.title : cur.title,
                price_almamed: 'price_almamed' in fields ? fields.price_almamed : cur.price_almamed,
                supplier_url: 'supplier_url' in fields ? fields.supplier_url : cur.supplier_url,
                priority: 'priority' in fields ? fields.priority : cur.priority,
                comment: 'comment' in fields ? fields.comment : cur.comment,
                product_code: 'product_code' in fields ? fields.product_code : cur.product_code,
                barcode: 'barcode' in fields ? fields.barcode : cur.barcode,
                price_markets: 'price_markets' in fields ? fields.price_markets : cur.price_markets,
                dimensions_text: 'dimensions_text' in fields ? fields.dimensions_text : cur.dimensions_text,
                length_cm: 'length_cm' in fields ? fields.length_cm : cur.length_cm,
                width_cm: 'width_cm' in fields ? fields.width_cm : cur.width_cm,
                height_cm: 'height_cm' in fields ? fields.height_cm : cur.height_cm,
                weight_kg: 'weight_kg' in fields ? fields.weight_kg : cur.weight_kg,
                vat: 'vat' in fields ? fields.vat : cur.vat,
                ru_url: 'ru_url' in fields ? fields.ru_url : cur.ru_url,
                ss_ds_url: 'ss_ds_url' in fields ? fields.ss_ds_url : cur.ss_ds_url,
                placement_ozon: cur.placement_ozon,
                placement_wb: cur.placement_wb,
                placement_ym: cur.placement_ym,
                manager_checked:
                    'manager_checked' in fields ? fields.manager_checked : cur.manager_checked,
            };

            if (channel === 'marketplaces') {
                // Ручные lock-статусы сохраняем при явном выборе; иначе полный авто-пересчёт
                const locked = markets.MANUAL_LOCK_STATUSES.has(String(statusExplicit ? nextStatus : cur.status));
                if (!locked || !statusExplicit) {
                    if (!(statusExplicit && markets.MANUAL_LOCK_STATUSES.has(nextStatus))) {
                        const auto = resolveAutoStatus(statusExplicit ? nextStatus : cur.status, merged, channel);
                        nextStatus = auto.status;
                        fields.status = nextStatus;
                        if (nextStatus === 'added' && !cur.placement_date) {
                            fields.placement_date = new Date();
                        }
                    }
                }
            } else if (!statusExplicit || AUTO_STATUSES.has(nextStatus)) {
                const base = statusExplicit ? nextStatus : cur.status;
                const auto = resolveAutoStatus(AUTO_STATUSES.has(base) ? base : 'new', merged, channel);
                if (AUTO_STATUSES.has(String(cur.status)) || (statusExplicit && AUTO_STATUSES.has(nextStatus))) {
                    nextStatus = auto.status;
                    fields.status = nextStatus;
                }
            }

            if ('manager_checked' in body) {
                const on = truthyFlag(body.manager_checked);
                fields.manager_checked = on ? 1 : 0;
                if (on) {
                    fields.manager_checked_at = new Date();
                    const actor = req.datagonActor;
                    fields.manager_checked_by_user_id =
                        actor && actor.id != null && Number.isFinite(Number(actor.id))
                            ? Number(actor.id)
                            : null;
                } else {
                    fields.manager_checked_at = null;
                    fields.manager_checked_by_user_id = null;
                    // Снятие галочки с уже «Проверен» — возвращаем на проверку.
                    if (String(nextStatus) === 'verified' && !statusExplicit) {
                        nextStatus = 'review';
                        fields.status = 'review';
                    }
                }
            }

            const nextComment = 'comment' in fields ? fields.comment : cur.comment;
            if (nextStatus === 'revision' && !String(nextComment || '').trim() && statusExplicit) {
                return res.status(400).json({ error: 'Для статуса «На доработке» нужен комментарий' });
            }

            if (nextStatus === 'verified') {
                const mgrOk =
                    'manager_checked' in fields
                        ? Number(fields.manager_checked) === 1
                        : Number(cur.manager_checked) === 1;
                if (!mgrOk) {
                    return res.status(400).json({
                        error: 'Сначала нужна галочка «Проверено менеджером»',
                        code: 'MANAGER_CHECK_REQUIRED',
                    });
                }
            }

            if (nextStatus === 'added' && cur.status !== 'added' && !cur.almamed_added_at) {
                fields.almamed_added_at = new Date();
            }

            if (!Object.keys(fields).length) {
                return res.status(400).json({ error: 'Нет полей для сохранения' });
            }

            const cols = Object.keys(fields);
            const vals = cols.map((k) => fields[k]);
            await db.query(
                `UPDATE dg_new_products SET ${cols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`,
                [...vals, id]
            );

            try {
                await logProductFieldChanges(db, {
                    productId: id,
                    channel,
                    before: cur,
                    fields,
                    actor: req.datagonActor,
                    source: 'ui',
                });
            } catch (le) {
                console.warn('[new-products] patch log', le);
            }

            const [[row]] = await db.query('SELECT * FROM dg_new_products WHERE id = ? LIMIT 1', [id]);
            let marketsSync = null;
            if (
                channel === 'almamed' &&
                (Number(row.sell_on_markets) === 1 ||
                    Number(row.has_kits) === 1 ||
                    Number(row.main_not_for_sale) === 1)
            ) {
                try {
                    const forceCreate =
                        body.markets_collision_action === 'create_new' ||
                        body.markets_collision_action === 'create' ||
                        body.markets_force_create === true ||
                        body.markets_force_create === 1 ||
                        String(body.markets_force_create) === '1';
                    if (forceCreate && Number(row.collision_detached) !== 1) {
                        await db.query(
                            `UPDATE dg_new_products SET collision_detached = 1 WHERE id = ?`,
                            [id]
                        );
                        row.collision_detached = 1;
                    }
                    marketsSync = await markets.upsertMarketsFromAlmamed(db, row, {
                        syncFields: true,
                        forceCreate,
                    });
                    // Коллизия без подтверждения — галочки не оставляем включёнными (иначе следующий PATCH снова откроет модалку).
                    if (
                        marketsSync &&
                        marketsSync.needs_confirm &&
                        marketsSync.reason === 'code_collision'
                    ) {
                        if (Number(row.sell_on_markets) === 1 && 'sell_on_markets' in fields) {
                            await db.query(
                                `UPDATE dg_new_products SET sell_on_markets = 0 WHERE id = ?`,
                                [id]
                            );
                            row.sell_on_markets = 0;
                        }
                        if (Number(row.has_kits) === 1 && 'has_kits' in fields) {
                            await db.query(
                                `UPDATE dg_new_products SET has_kits = 0 WHERE id = ?`,
                                [id]
                            );
                            row.has_kits = 0;
                        }
                        if (Number(row.main_not_for_sale) === 1 && 'main_not_for_sale' in fields) {
                            await db.query(
                                `UPDATE dg_new_products SET main_not_for_sale = 0 WHERE id = ?`,
                                [id]
                            );
                            row.main_not_for_sale = 0;
                        }
                    }
                } catch (se) {
                    marketsSync = { error: se.message || 'Ошибка постановки в маркеты' };
                    console.warn('[new-products] sell_on_markets/has_kits sync', se);
                }
            } else if (
                channel === 'almamed' &&
                ('main_not_for_sale' in fields || 'has_kits' in fields)
            ) {
                try {
                    await db.query(
                        `UPDATE dg_new_products
                            SET main_not_for_sale = ?, has_kits = ?
                          WHERE channel = 'marketplaces' AND source_almamed_id = ?`,
                        [
                            Number(row.main_not_for_sale) === 1 ? 1 : 0,
                            Number(row.has_kits) === 1 ? 1 : 0,
                            id,
                        ]
                    );
                } catch (se) {
                    console.warn('[new-products] main_not_for_sale/has_kits propagate', se);
                }
            }
            const mapped = mapRow(row);
            if (channel === 'marketplaces') {
                const prodCodeChanged =
                    'product_code' in fields &&
                    String(fields.product_code || '').trim() !== String(cur.product_code || '').trim();
                if (prodCodeChanged && !('price_markets' in fields) && mapped.product_code) {
                    try {
                        const enr = await markets.enrichFromMsWithLiveFallback(db, mapped.product_code, {
                            allowLive: true,
                        });
                        if (enr && enr.sale_price != null && Number(enr.sale_price) > 0) {
                            const nextPrice = Number(enr.sale_price);
                            await db.query(
                                `UPDATE dg_new_products SET price_markets = ? WHERE id = ?`,
                                [nextPrice, id]
                            );
                            mapped.price_markets = nextPrice;
                        }
                    } catch (_) {
                        /* ignore */
                    }
                }
                await markets.enrichMarketsRowsFromMs(db, [mapped], {
                    allowLive: true,
                    liveBudget: 1,
                });
                await markets.attachKitsToMapped(db, [mapped]);
            } else if (channel === 'almamed') {
                // Чтобы сразу появилась ссылка «Марк #N» после галочки.
                await markets.attachCrossChannelLinks(db, [mapped]);
            }
            if (
                marketsSync &&
                marketsSync.channel_num == null &&
                mapped.markets_channel_num != null
            ) {
                marketsSync.channel_num = mapped.markets_channel_num;
            }
            crmNotify.scheduleInstant(db);
            res.json({
                success: true,
                data: mapped,
                missing_required: mapped.missing_required,
                auto_status_changed: mapped.status !== cur.status,
                markets_sync: marketsSync,
            });
        } catch (e) {
            console.error('[new-products] PATCH', e);
            res.status(500).json({ error: e.message || 'Ошибка сохранения' });
        }
    });

    async function findMarketsCodeConflict(codeRaw, { excludeProductId, excludeKitId } = {}) {
        const c = String(codeRaw || '').trim();
        if (!c) return null;
        const [prodRows] = await db.query(
            `SELECT id, channel_num, title, article, product_code
               FROM dg_new_products
              WHERE channel = 'marketplaces'
                AND status <> 'removed'
                AND product_code = ?
                ${excludeProductId ? 'AND id <> ?' : ''}
              ORDER BY id ASC
              LIMIT 1`,
            excludeProductId ? [c, excludeProductId] : [c]
        );
        if (prodRows && prodRows[0]) {
            const p = prodRows[0];
            const num = p.channel_num != null ? `Марк #${p.channel_num}` : `id=${p.id}`;
            const t = String(p.title || '').trim();
            return {
                kind: 'product',
                product_id: Number(p.id),
                channel_num: p.channel_num != null ? Number(p.channel_num) : null,
                title: t || null,
                message: `Код «${c}» уже занят в «Размещение на маркеты» (${num}${t ? `, «${t.slice(0, 60)}»` : ''}). Повторяющиеся коды сохранять нельзя.`,
            };
        }
        const [kitRows] = await db.query(
            `SELECT k.id AS kit_id, k.title AS kit_title, k.product_code, k.parent_product_id,
                    p.channel_num AS parent_channel_num, p.title AS parent_title
               FROM dg_new_product_kits k
               JOIN dg_new_products p ON p.id = k.parent_product_id
              WHERE p.channel = 'marketplaces'
                AND p.status <> 'removed'
                AND k.product_code = ?
                ${excludeKitId ? 'AND k.id <> ?' : ''}
              ORDER BY k.id ASC
              LIMIT 1`,
            excludeKitId ? [c, excludeKitId] : [c]
        );
        if (kitRows && kitRows[0]) {
            const k = kitRows[0];
            const num = k.parent_channel_num != null ? `Марк #${k.parent_channel_num}` : `id=${k.parent_product_id}`;
            const kt = String(k.kit_title || k.parent_title || '').trim();
            return {
                kind: 'kit',
                kit_id: Number(k.kit_id),
                product_id: Number(k.parent_product_id),
                channel_num: k.parent_channel_num != null ? Number(k.parent_channel_num) : null,
                title: kt || null,
                message: `Код «${c}» уже используется в комплекте у строки ${num}${kt ? ` («${kt.slice(0, 60)}»)` : ''}. Повторяющиеся коды сохранять нельзя.`,
            };
        }
        return null;
    }

    router.post('/:id/kits', async (req, res) => {
        try {
            await ensureSchema(db);
            const parentId = parseInt(req.params.id, 10);
            if (!Number.isFinite(parentId) || parentId < 1) {
                return res.status(400).json({ error: 'Некорректный id' });
            }
            const [[parent]] = await db.query('SELECT * FROM dg_new_products WHERE id = ? LIMIT 1', [
                parentId,
            ]);
            if (!parent) return res.status(404).json({ error: 'Товар не найден' });
            if (parent.channel !== 'marketplaces') {
                return res.status(400).json({ error: 'Комплекты только для вкладки «Размещение на маркеты»' });
            }
            if (Number(parent.has_kits) !== 1 && Number(parent.main_not_for_sale) !== 1) {
                return res.status(400).json({
                    error: 'Сначала отметьте «Комплект» или «Основной товар не для продажи» на вкладке Альмамед',
                });
            }
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const title = clip(body.title, 255) || '';
            const [[ord]] = await db.query(
                `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_ord
                   FROM dg_new_product_kits WHERE parent_product_id = ?`,
                [parentId]
            );
            const seedCodeRaw = body.product_code != null ? clip(body.product_code, 128) : null;
            if (seedCodeRaw) {
                const conflict = await findMarketsCodeConflict(seedCodeRaw);
                if (conflict) {
                    return res.status(409).json({
                        error: conflict.message,
                        code: 'DUPLICATE_PRODUCT_CODE',
                        conflict,
                    });
                }
            }
            const seedCode = seedCodeRaw || null;
            const seedArticle = clip(body.article != null ? body.article : parent.article, 128) || null;
            const seedRu = clip(parent.ru_url, 2048) || null;
            const [ins] = await db.query(
                `INSERT INTO dg_new_product_kits (
                    parent_product_id, title, sort_order,
                    product_code, article, barcode, price_markets, status, comment,
                    dimensions_text, vat, ru_url
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    parentId,
                    title,
                    Number(ord?.next_ord) || 1,
                    seedCode,
                    seedArticle,
                    null,
                    null,
                    'new',
                    null,
                    null,
                    null,
                    seedRu,
                ]
            );
            let [[kit]] = await db.query('SELECT * FROM dg_new_product_kits WHERE id = ? LIMIT 1', [
                ins.insertId,
            ]);
            // Штрихкод / НДС комплекта — из МС по коду комплекта (не копируем с родителя).
            if (kit && String(kit.product_code || '').trim()) {
                try {
                    const enr = await markets.enrichAndPersistKitFromMs(db, kit, {
                        allowLive: true,
                        force: false,
                    });
                    if (enr && enr.kit) kit = enr.kit;
                } catch (ee) {
                    console.warn('[new-products] kit MS enrich on create', ee && ee.message);
                }
            }
            const mapped = markets.mapKitRow(kit);
            mapped.ru_url = String(parent.ru_url || '').trim();
            mapped.ss_ds_url = String(parent.ss_ds_url || '').trim();
            try {
                await insertProductLog(db, {
                    productId: parentId,
                    channel: 'marketplaces',
                    kitId: kit.id,
                    field: 'kit_title',
                    oldValue: null,
                    newValue: kit.title || '(новый комплект)',
                    action: 'kit_add',
                    source: 'ui',
                    actor: req.datagonActor,
                });
            } catch (le) {
                console.warn('[new-products] kit add log', le);
            }
            res.json({ success: true, data: mapped });
        } catch (e) {
            console.error('[new-products] POST kits', e);
            res.status(500).json({ error: e.message || 'Ошибка добавления комплекта' });
        }
    });

    router.patch('/:id/kits/:kitId', async (req, res) => {
        try {
            await ensureSchema(db);
            const parentId = parseInt(req.params.id, 10);
            const kitId = parseInt(req.params.kitId, 10);
            if (!Number.isFinite(parentId) || parentId < 1 || !Number.isFinite(kitId) || kitId < 1) {
                return res.status(400).json({ error: 'Некорректный id' });
            }
            const [[kit]] = await db.query(
                `SELECT * FROM dg_new_product_kits WHERE id = ? AND parent_product_id = ? LIMIT 1`,
                [kitId, parentId]
            );
            if (!kit) return res.status(404).json({ error: 'Комплект не найден' });
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const fields = {};
            if ('title' in body) fields.title = clip(body.title, 255);
            if ('product_code' in body) {
                const nextCode = clip(body.product_code, 128) || null;
                if (nextCode) {
                    const conflict = await findMarketsCodeConflict(nextCode, { excludeKitId: kitId });
                    if (conflict) {
                        return res.status(409).json({
                            error: conflict.message,
                            code: 'DUPLICATE_PRODUCT_CODE',
                            conflict,
                        });
                    }
                }
                fields.product_code = nextCode;
            }
            // article / barcode / vat / ru_url у комплекта не редактируются:
            // артикул/штрихкод/НДС — только просмотр; РУ всегда с родительского товара в Датагоне.
            if ('price_markets' in body) fields.price_markets = parsePrice(body.price_markets);
            if ('comment' in body) fields.comment = clip(body.comment, 65535) || null;
            if ('dimensions_text' in body) fields.dimensions_text = clip(body.dimensions_text, 512) || null;
            if ('length_cm' in body) fields.length_cm = markets.parseNum(body.length_cm);
            if ('width_cm' in body) fields.width_cm = markets.parseNum(body.width_cm);
            if ('height_cm' in body) fields.height_cm = markets.parseNum(body.height_cm);
            if ('weight_kg' in body) fields.weight_kg = markets.parseNum(body.weight_kg);
            if ('status' in body) {
                const st = normStatus(body.status);
                if (!st || !markets.MARKETS_STATUSES.has(st) || st === 'removed') {
                    return res.status(400).json({ error: 'Некорректный статус комплекта' });
                }
                if (st === 'revision' && !String(('comment' in fields ? fields.comment : kit.comment) || '').trim()) {
                    return res.status(400).json({ error: 'Для статуса «На доработке» нужен комментарий' });
                }
                fields.status = st;
            }
            if (
                !('dimensions_text' in body) &&
                ('length_cm' in fields || 'width_cm' in fields || 'height_cm' in fields || 'weight_kg' in fields)
            ) {
                const dimMerged = {
                    length_cm: 'length_cm' in fields ? fields.length_cm : kit.length_cm,
                    width_cm: 'width_cm' in fields ? fields.width_cm : kit.width_cm,
                    height_cm: 'height_cm' in fields ? fields.height_cm : kit.height_cm,
                    weight_kg: 'weight_kg' in fields ? fields.weight_kg : kit.weight_kg,
                };
                fields.dimensions_text = markets.formatDimensions(dimMerged) || null;
            }
            if (!Object.keys(fields).length) {
                return res.status(400).json({ error: 'Нет полей для сохранения' });
            }
            const cols = Object.keys(fields);
            await db.query(
                `UPDATE dg_new_product_kits SET ${cols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`,
                [...cols.map((c) => fields[c]), kitId]
            );
            try {
                for (const key of cols) {
                    const logField = key === 'title' ? 'kit_title' : key;
                    if (valuesEqualForLog(key, kit[key], fields[key])) continue;
                    await insertProductLog(db, {
                        productId: parentId,
                        channel: 'marketplaces',
                        kitId,
                        field: logField,
                        oldValue: formatFieldForLog(key, kit[key], 'marketplaces'),
                        newValue: formatFieldForLog(key, fields[key], 'marketplaces'),
                        action: 'kit_set',
                        source: 'ui',
                        actor: req.datagonActor,
                    });
                }
            } catch (le) {
                console.warn('[new-products] kit patch log', le);
            }
            let [[updated]] = await db.query('SELECT * FROM dg_new_product_kits WHERE id = ? LIMIT 1', [
                kitId,
            ]);
            // Смена кода комплекта → перечитать штрихкод/НДС из МС (комплект = отдельная сущность).
            const codeChanged =
                'product_code' in fields &&
                String(fields.product_code || '').trim() !== String(kit.product_code || '').trim();
            const needMs =
                codeChanged ||
                !String((updated && updated.barcode) || '').trim() ||
                !String((updated && updated.vat) || '').trim() ||
                !updated ||
                updated.price_markets == null ||
                Number(updated.price_markets) <= 0;
            if (needMs && updated && String(updated.product_code || '').trim()) {
                try {
                    const enr = await markets.enrichAndPersistKitFromMs(db, updated, {
                        allowLive: true,
                        force: codeChanged,
                    });
                    if (enr && enr.kit) updated = enr.kit;
                    if (enr && enr.patch) {
                        for (const key of Object.keys(enr.patch)) {
                            if (valuesEqualForLog(key, kit[key], enr.patch[key])) continue;
                            await insertProductLog(db, {
                                productId: parentId,
                                channel: 'marketplaces',
                                kitId,
                                field: key,
                                oldValue: formatFieldForLog(key, kit[key], 'marketplaces'),
                                newValue: formatFieldForLog(key, enr.patch[key], 'marketplaces'),
                                action: 'kit_ms_enrich',
                                source: 'ms',
                                actor: req.datagonActor,
                                note: 'Подтянуто из МойСклад (комплект)',
                            }).catch(() => {});
                        }
                    }
                } catch (ee) {
                    console.warn('[new-products] kit MS enrich on patch', ee && ee.message);
                }
            }
            const [[parent]] = await db.query(
                'SELECT ru_url, ss_ds_url FROM dg_new_products WHERE id = ? LIMIT 1',
                [parentId]
            );
            const mapped = markets.mapKitRow(updated);
            mapped.ru_url = String((parent && parent.ru_url) || '').trim();
            mapped.ss_ds_url = String((parent && parent.ss_ds_url) || '').trim();
            res.json({ success: true, data: mapped });
        } catch (e) {
            console.error('[new-products] PATCH kit', e);
            res.status(500).json({ error: e.message || 'Ошибка сохранения комплекта' });
        }
    });

    router.delete('/:id/kits/:kitId', async (req, res) => {
        try {
            await ensureSchema(db);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const confirm = body.confirm === true || body.confirm === 1 || body.confirm === '1';
            if (!confirm) {
                return res.status(400).json({ error: 'confirm required', code: 'CONFIRM_REQUIRED' });
            }
            const parentId = parseInt(req.params.id, 10);
            const kitId = parseInt(req.params.kitId, 10);
            if (!Number.isFinite(parentId) || parentId < 1 || !Number.isFinite(kitId) || kitId < 1) {
                return res.status(400).json({ error: 'Некорректный id' });
            }
            const [[kit]] = await db.query(
                `SELECT * FROM dg_new_product_kits WHERE id = ? AND parent_product_id = ? LIMIT 1`,
                [kitId, parentId]
            );
            if (!kit) return res.status(404).json({ error: 'Комплект не найден' });
            const [r] = await db.query(
                `DELETE FROM dg_new_product_kits WHERE id = ? AND parent_product_id = ?`,
                [kitId, parentId]
            );
            if (!r.affectedRows) return res.status(404).json({ error: 'Комплект не найден' });
            try {
                await insertProductLog(db, {
                    productId: parentId,
                    channel: 'marketplaces',
                    kitId,
                    field: 'kit_title',
                    oldValue: kit.title || '',
                    newValue: null,
                    action: 'kit_delete',
                    source: 'ui',
                    actor: req.datagonActor,
                });
            } catch (le) {
                console.warn('[new-products] kit delete log', le);
            }
            res.json({ success: true, deleted: kitId });
        } catch (e) {
            console.error('[new-products] DELETE kit', e);
            res.status(500).json({ error: e.message || 'Ошибка удаления комплекта' });
        }
    });

    router.get('/:id/log', async (req, res) => {
        try {
            await ensureSchema(db);
            const id = parseInt(req.params.id, 10);
            if (!Number.isFinite(id) || id < 1) {
                return res.status(400).json({ success: false, error: 'Некорректный id' });
            }
            const rawLimit = Number(req.query.limit);
            const limit = Math.min(
                500,
                Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 100)
            );
            const rawOffset = Number(req.query.offset);
            const offset = Math.max(0, Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0);
            const field = String(req.query.field || '').trim();
            const where = ['product_id = ?'];
            const params = [id];
            if (field) {
                where.push('field = ?');
                params.push(field);
            }
            const whereSql = `WHERE ${where.join(' AND ')}`;
            const [[cnt]] = await db.query(
                `SELECT COUNT(*) AS total FROM dg_new_products_log ${whereSql}`,
                params
            );
            const [rows] = await db.query(
                `SELECT id, product_id, channel, kit_id, field, old_value, new_value, action, source,
                        changed_by_user_id, changed_by_name, note, changed_at
                   FROM dg_new_products_log ${whereSql}
                  ORDER BY id DESC
                  LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );
            const out = (rows || []).map((r) => ({
                id: Number(r.id),
                product_id: Number(r.product_id),
                channel: r.channel || '',
                kit_id: r.kit_id != null ? Number(r.kit_id) : null,
                field: String(r.field || ''),
                field_label: FIELD_LOG_LABELS[r.field] || String(r.field || ''),
                old_value: r.old_value != null ? String(r.old_value) : null,
                new_value: r.new_value != null ? String(r.new_value) : null,
                action: String(r.action || 'set'),
                source: String(r.source || 'ui'),
                changed_by_user_id: r.changed_by_user_id != null ? Number(r.changed_by_user_id) : null,
                changed_by_name: r.changed_by_name != null ? String(r.changed_by_name) : '',
                note: r.note != null ? String(r.note) : '',
                changed_at: r.changed_at ? new Date(r.changed_at).toISOString() : '',
            }));
            const [[prod]] = await db.query(
                `SELECT id, title, article, product_code, channel FROM dg_new_products WHERE id = ? LIMIT 1`,
                [id]
            );
            res.json({
                success: true,
                product_id: id,
                product: prod
                    ? {
                          id: Number(prod.id),
                          title: prod.title || '',
                          article: prod.article || '',
                          product_code: prod.product_code || '',
                          channel: prod.channel || '',
                      }
                    : null,
                rows: out,
                total: Number(cnt?.total || 0),
                limit,
                offset,
            });
        } catch (e) {
            console.error('[new-products] GET log', e);
            res.status(500).json({ success: false, error: e.message || 'Ошибка чтения журнала' });
        }
    });

    router.delete('/:id', async (req, res) => {
        try {
            await ensureSchema(db);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const confirm = body.confirm === true || body.confirm === 1 || body.confirm === '1';
            if (!confirm) {
                return res.status(400).json({ error: 'confirm required', code: 'CONFIRM_REQUIRED' });
            }
            const id = parseInt(req.params.id, 10);
            if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'Некорректный id' });
            const [[cur]] = await db.query('SELECT * FROM dg_new_products WHERE id = ? LIMIT 1', [id]);
            if (!cur) return res.status(404).json({ error: 'Запись не найдена' });
            if (String(cur.status) === 'removed') {
                return res.status(400).json({ error: 'Запись уже в удалённых' });
            }
            try {
                await insertProductLog(db, {
                    productId: id,
                    channel: cur.channel || 'almamed',
                    field: '_row',
                    oldValue: clipLogVal(cur.title || cur.article || '#' + id),
                    newValue: 'удалено',
                    action: 'delete',
                    source: 'ui',
                    actor: req.datagonActor,
                });
            } catch (le) {
                console.warn('[new-products] delete log', le);
            }
            const result = await markets.softRemoveProduct(db, cur, { cascadeFromAlmamed: true });
            res.json({
                success: true,
                soft_deleted: true,
                cascaded_markets: result.cascaded || 0,
            });
        } catch (e) {
            res.status(500).json({ error: e.message || 'Ошибка удаления' });
        }
    });

    /** Восстановить из «Удалённые» (status removed → new). */
    router.post('/:id/restore', async (req, res) => {
        try {
            await ensureSchema(db);
            const id = parseInt(req.params.id, 10);
            if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'Некорректный id' });
            const [[cur]] = await db.query('SELECT * FROM dg_new_products WHERE id = ? LIMIT 1', [id]);
            if (!cur) return res.status(404).json({ error: 'Запись не найдена' });
            if (String(cur.status) !== 'removed') {
                return res.status(400).json({ error: 'Восстановить можно только удалённую запись' });
            }
            await markets.softRestoreProduct(db, cur);
            try {
                await insertProductLog(db, {
                    productId: id,
                    channel: cur.channel || 'almamed',
                    field: '_row',
                    oldValue: 'удалено',
                    newValue: 'восстановлено',
                    action: 'restore',
                    source: 'ui',
                    actor: req.datagonActor,
                });
            } catch (le) {
                console.warn('[new-products] restore log', le);
            }
            let marketsSync = null;
            const [[row]] = await db.query('SELECT * FROM dg_new_products WHERE id = ? LIMIT 1', [id]);
            if (
                row &&
                row.channel === 'almamed' &&
                (Number(row.sell_on_markets) === 1 ||
                    Number(row.has_kits) === 1 ||
                    Number(row.main_not_for_sale) === 1)
            ) {
                try {
                    marketsSync = await markets.upsertMarketsFromAlmamed(db, row, { syncFields: true });
                } catch (se) {
                    marketsSync = { error: se.message || 'Ошибка синхронизации маркетов' };
                }
            }
            const mapped = mapRow(row);
            if (mapped.channel === 'marketplaces') {
                await markets.attachKitsToMapped(db, [mapped]);
            }
            res.json({ success: true, data: mapped, markets_sync: marketsSync });
        } catch (e) {
            res.status(500).json({ error: e.message || 'Ошибка восстановления' });
        }
    });

    /**
     * Раздать поровну строки без ответственного (или scope=all / unassigned) между активными
     * контент-менеджерами. Не round-robin по одной строке, а **подряд идущие блоки** в порядке
     * списка (приоритет, id): похожие SKU, внесённые пачкой, остаются у одного человека —
     * удобнее копировать поля при отличии в одной характеристике.
     * Body: { channel, scope?: 'unassigned'|'all', user_ids?: number[] }
     */
    router.post('/distribute', async (req, res) => {
        try {
            await ensureSchema(db);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const channel = normChannel(body.channel);
            const scope = String(body.scope || 'unassigned').trim().toLowerCase();

            let users;
            if (Array.isArray(body.user_ids) && body.user_ids.length) {
                const ids = body.user_ids.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0);
                if (!ids.length) return res.status(400).json({ error: 'Пустой список user_ids' });
                const [rows] = await db.query(
                    `SELECT id, username, full_name FROM users
                      WHERE id IN (${ids.map(() => '?').join(',')}) AND COALESCE(is_archived, 0) = 0`,
                    ids
                );
                users = rows || [];
            } else {
                const [rows] = await db.query(
                    `SELECT u.id, u.username, u.full_name
                       FROM users u
                       INNER JOIN specialties s ON s.id = u.specialty_id
                      WHERE COALESCE(u.is_archived, 0) = 0
                        AND LOWER(TRIM(s.name)) = LOWER(?)
                      ORDER BY u.id ASC`,
                    ['Контент-Менеджер']
                );
                users = rows || [];
            }
            if (!users.length) {
                return res.status(400).json({ error: 'Нет активных контент-менеджеров для раздачи' });
            }

            const where =
                scope === 'all'
                    ? "channel = ? AND status <> 'transferred'"
                    : "channel = ? AND responsible_user_id IS NULL AND status <> 'transferred'";
            const [rows] = await db.query(
                `SELECT id, responsible_user_id, responsible_name FROM dg_new_products WHERE ${where} ORDER BY ${PRIORITY_ORDER_SQL} ASC, id ASC`,
                [channel]
            );
            if (!rows.length) {
                return res.json({ success: true, assigned: 0, users: users.length, message: 'Нечего раздавать' });
            }

            const actor = req.datagonActor;
            const m = users.length;
            const n = rows.length;
            let assigned = 0;
            let mirroredToMarkets = 0;
            let rowIdx = 0;
            for (let uIdx = 0; uIdx < m && rowIdx < n; uIdx++) {
                const remainingRows = n - rowIdx;
                const remainingUsers = m - uIdx;
                const chunk = Math.ceil(remainingRows / remainingUsers);
                const u = users[uIdx];
                const name = String(u.full_name || u.username || '').trim() || String(u.username);
                for (let k = 0; k < chunk && rowIdx < n; k++, rowIdx++) {
                    const before = rows[rowIdx];
                    await db.query(
                        `UPDATE dg_new_products
                            SET responsible_user_id = ?, responsible_name = ?
                          WHERE id = ?`,
                        [u.id, name, before.id]
                    );
                    if (channel === 'almamed') {
                        const [mirRows] = await db.query(
                            `SELECT id, responsible_user_id, responsible_name, channel
                               FROM dg_new_products
                              WHERE channel = 'marketplaces'
                                AND source_almamed_id = ?
                                AND responsible_user_id IS NULL
                                AND status <> 'transferred'`,
                            [before.id]
                        );
                        if (mirRows && mirRows.length) {
                            const [mir] = await db.query(
                                `UPDATE dg_new_products
                                    SET responsible_user_id = ?, responsible_name = ?
                                  WHERE channel = 'marketplaces'
                                    AND source_almamed_id = ?
                                    AND responsible_user_id IS NULL
                                    AND status <> 'transferred'`,
                                [u.id, name, before.id]
                            );
                            mirroredToMarkets += Number(mir && mir.affectedRows) || 0;
                            for (const mr of mirRows) {
                                try {
                                    await logProductFieldChanges(db, {
                                        productId: mr.id,
                                        channel: 'marketplaces',
                                        before: mr,
                                        fields: {
                                            responsible_user_id: u.id,
                                            responsible_name: name,
                                        },
                                        actor,
                                        source: 'distribute',
                                    });
                                } catch (mle) {
                                    console.warn('[new-products] distribute markets log', mle);
                                }
                            }
                        }
                    }
                    try {
                        await logProductFieldChanges(db, {
                            productId: before.id,
                            channel,
                            before,
                            fields: {
                                responsible_user_id: u.id,
                                responsible_name: name,
                            },
                            actor,
                            source: 'distribute',
                        });
                    } catch (le) {
                        console.warn('[new-products] distribute log', le);
                    }
                    assigned += 1;
                }
            }

            if (assigned > 0) crmNotify.scheduleInstant(db);
            res.json({
                success: true,
                assigned,
                users: users.length,
                channel,
                scope: scope === 'all' ? 'all' : 'unassigned',
                mode: 'contiguous_blocks',
                mirrored_to_markets: mirroredToMarkets,
            });
        } catch (e) {
            console.error('[new-products] distribute', e);
            res.status(500).json({ error: e.message || 'Ошибка раздачи' });
        }
    });

    /**
     * Фоновый прогон «Обновить очередь маркетов» — HTTP больше не ждёт 10–20 мин
     * (иначе браузер/nginx рвут с 499 / Failed to fetch).
     */
    const marketsQueueSyncJob = {
        active: false,
        done: false,
        error: null,
        message: '',
        started_at: null,
        finished_at: null,
        result: null,
        duration_sec: null,
    };

    function marketsQueueSyncSnapshot() {
        const startedMs = marketsQueueSyncJob.started_at
            ? Date.parse(marketsQueueSyncJob.started_at)
            : null;
        const elapsed_sec =
            marketsQueueSyncJob.active && Number.isFinite(startedMs)
                ? Math.max(0, Math.round((Date.now() - startedMs) / 1000))
                : marketsQueueSyncJob.duration_sec;
        return {
            success: true,
            active: marketsQueueSyncJob.active,
            done: marketsQueueSyncJob.done,
            error: marketsQueueSyncJob.error,
            message: marketsQueueSyncJob.message || '',
            started_at: marketsQueueSyncJob.started_at,
            finished_at: marketsQueueSyncJob.finished_at,
            elapsed_sec: elapsed_sec != null ? elapsed_sec : null,
            duration_sec: marketsQueueSyncJob.duration_sec,
            result: marketsQueueSyncJob.result,
        };
    }

    async function runMarketsQueueSyncJob() {
        const t0 = marketsQueueSyncJob.started_at
            ? Date.parse(marketsQueueSyncJob.started_at) || Date.now()
            : Date.now();
        marketsQueueSyncJob.active = true;
        marketsQueueSyncJob.done = false;
        marketsQueueSyncJob.error = null;
        if (!marketsQueueSyncJob.started_at) {
            marketsQueueSyncJob.started_at = new Date().toISOString();
        }
        marketsQueueSyncJob.message = 'Обновление очереди маркетов…';
        try {
            await ensureSchema(db);
            const result = await markets.refreshMarketsQueue(db);
            crmNotify.scheduleInstant(db);
            marketsQueueSyncJob.result = result;
            marketsQueueSyncJob.message = 'Готово';
            marketsQueueSyncJob.done = true;
            marketsQueueSyncJob.duration_sec = Math.round((Date.now() - t0) / 1000);
            marketsQueueSyncJob.finished_at = new Date().toISOString();
            console.log(
                '[new-products] sync-markets-queue done',
                marketsQueueSyncJob.duration_sec + 's',
                result
            );
        } catch (e) {
            console.error('[new-products] sync-markets-queue', e);
            marketsQueueSyncJob.error = (e && e.message) || 'Ошибка обновления очереди маркетов';
            marketsQueueSyncJob.message = marketsQueueSyncJob.error;
            marketsQueueSyncJob.done = true;
            marketsQueueSyncJob.duration_sec = Math.round((Date.now() - t0) / 1000);
            marketsQueueSyncJob.finished_at = new Date().toISOString();
        } finally {
            marketsQueueSyncJob.active = false;
        }
    }

    router.get('/sync-markets-queue-status', async (req, res) => {
        res.json(marketsQueueSyncSnapshot());
    });

    /** Поставить в фон обновление очереди маркетов. Ответ сразу; статус — GET …/sync-markets-queue-status. */
    router.post('/sync-markets-queue', async (req, res) => {
        try {
            if (marketsQueueSyncJob.active) {
                return res.json({
                    ...marketsQueueSyncSnapshot(),
                    queued: false,
                    already_running: true,
                });
            }
            // Сразу active — иначе между ответом POST и setImmediate статус «пустой».
            marketsQueueSyncJob.active = true;
            marketsQueueSyncJob.done = false;
            marketsQueueSyncJob.error = null;
            marketsQueueSyncJob.result = null;
            marketsQueueSyncJob.duration_sec = null;
            marketsQueueSyncJob.finished_at = null;
            marketsQueueSyncJob.started_at = new Date().toISOString();
            marketsQueueSyncJob.message = 'В очереди…';
            setImmediate(() => {
                runMarketsQueueSyncJob().catch((e) => {
                    console.error('[new-products] sync-markets-queue bg', e);
                    marketsQueueSyncJob.active = false;
                    marketsQueueSyncJob.done = true;
                    marketsQueueSyncJob.error = (e && e.message) || 'bg fail';
                    marketsQueueSyncJob.finished_at = new Date().toISOString();
                });
            });
            res.json({
                success: true,
                queued: true,
                already_running: false,
                message: 'Поставлено в фон',
                active: true,
                done: false,
                started_at: marketsQueueSyncJob.started_at,
            });
        } catch (e) {
            console.error('[new-products] sync-markets-queue queue', e);
            res.status(500).json({ error: e.message || 'Ошибка постановки обновления очереди' });
        }
    });

    /** Retired destructive endpoint: stale clients must not turn completed work into removals. */
    router.post('/remove-placed', (_req, res) => {
        res.status(410).json({
            success: false,
            code: 'FILTER_ONLY',
            error: 'Используйте фильтр списка: завершённые скрываются без удаления записей.',
            filter: { channel: 'marketplaces', status: '' },
            removed: 0,
            sync_script: getNewProductsSyncMeta(),
        });
    });

    const CRM_NOTIFY_PAGE = 'exports-new-products-crm-notify';

    function denyCrmNotify(res, denied) {
        return res.status(denied.status).json({
            success: false,
            error: denied.error,
            code: denied.code,
        });
    }

    router.get('/crm-notify', async (req, res) => {
        try {
            const denied = assertActorPageAccess(req.datagonActor, CRM_NOTIFY_PAGE, { write: false });
            if (denied) return denyCrmNotify(res, denied);
            const preview = await crmNotify.buildPreview(db);
            res.json({ success: true, ...preview });
        } catch (e) {
            console.error('[new-products] crm-notify GET', e);
            res.status(500).json({ success: false, error: e.message || 'Ошибка настроек уведомлений' });
        }
    });

    router.post('/crm-notify', async (req, res) => {
        try {
            const denied = assertActorPageAccess(req.datagonActor, CRM_NOTIFY_PAGE, { write: true });
            if (denied) return denyCrmNotify(res, denied);
            const saved = await crmNotify.saveSettings(db, appSettings, req.body || {});
            const preview = await crmNotify.buildPreview(db);
            res.json({
                success: true,
                baselined_now: saved.baselined_now,
                settings: preview.settings,
                people: preview.people,
                waiting_total: preview.waiting_total,
                crm_configured: preview.crm_configured,
                script: preview.script,
            });
        } catch (e) {
            console.error('[new-products] crm-notify POST', e);
            res.status(500).json({ success: false, error: e.message || 'Ошибка сохранения уведомлений' });
        }
    });

    router.post('/crm-notify/run', async (req, res) => {
        const t0 = Date.now();
        try {
            const denied = assertActorPageAccess(req.datagonActor, CRM_NOTIFY_PAGE, { write: true });
            if (denied) return denyCrmNotify(res, denied);
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const dryRun =
                String(body.dry_run != null ? body.dry_run : req.query.dry_run || '') === '1' ||
                body.dry_run === true;
            const instant =
                body.instant === true || body.instant === 1 || body.mode === 'instant' || body.mode === 'both';
            const digest =
                body.digest === true || body.digest === 1 || body.mode === 'digest' || body.mode === 'both';
            if (!instant && !digest) {
                return res.status(400).json({ success: false, error: 'Укажите instant и/или digest' });
            }
            const result = await crmNotify.run(db, {
                instant,
                digest,
                digestNow: digest,
                dry_run: dryRun,
                force: true,
                allowBaseline: true,
            });
            const ok = !result.error_count;
            res.json({
                success: ok,
                ...result,
                duration_sec: result.duration_sec != null ? result.duration_sec : Math.round((Date.now() - t0) / 1000),
            });
        } catch (e) {
            console.error('[new-products] crm-notify run', e);
            res.status(500).json({ success: false, error: e.message || 'Ошибка отправки уведомлений' });
        }
    });

    return router;
};
