const { ensureMatchSourceIdentitySchema, loadMatchSources } = require('../lib/matchSourceIdentity');
const express = require('express');
const crypto = require('crypto');
const { recordDatagonActivity } = require('../lib/datagonActivity');
const {
    getArchiveParentCategoryIndex,
    summarizeParentCategories,
    productIdsForRoot,
    parentCategoryLabelsForProduct,
} = require('../lib/datagonMatchArchiveCategories');
const { getMatchesMatchMeta } = require('../lib/matchesMatchRevision');
const {
    SKU_V2_LEVEL_SCORE,
    createSkuV2Index,
    collectSkuV2Candidates,
    pickSkuV2,
} = require('../lib/matchSkuV2');
const {
    NAME_WORDS_THRESHOLD,
    tokenizeNameWords,
    nameWordsSimilarity,
    createNameWordsIndex,
    indexNameWordsRow,
    collectNameWordCandidates,
} = require('../lib/matchNameWords');
const {
    NAME_WORDS_V2_THRESHOLD,
    AMBIGUOUS_DELTA,
    tokenizeV2,
    scoreNameWordsV2,
    createNameWordsV2Index,
    indexNameWordsV2Row,
    finalizeNameWordsV2Index,
    weightsFor: nameWordsV2Weights,
    collectNameWordsV2Candidates,
    learnFromReviewedPairs,
} = require('../lib/matchNameWordsV2');
const router = express.Router();

// Функция расстояния Левенштейна для умного поиска
function levenshtein(str1, str2) {
    const m = str1.length, n = str2.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            if (str1[i - 1] === str2[j - 1]) dp[i][j] = dp[i - 1][j - 1];
            else dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
        }
    }
    return dp[m][n];
}

function similarity(s1, s2) {
    if (!s1 || !s2) return 0;
    const maxLen = Math.max(s1.length, s2.length);
    if (maxLen === 0) return 1;
    return (maxLen - levenshtein(s1.toLowerCase(), s2.toLowerCase())) / maxLen;
}

/** Нормализация SKU/названия из product_matches ↔ my_products (NBSP, zero-width, trim). */
function normalizeProductMatchLookup(v) {
    return String(v || '')
        .replace(/\u00a0/g, ' ')
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .trim();
}

/**
 * Сопоставление берёт только «товары» из прайса (как /results.html?page_type=product).
 * LEFT JOIN pages + COALESCE: строки без page_id / без типа остаются в пуле (legacy).
 */
const SQL_PRICES_PRODUCT_JOIN = 'LEFT JOIN pages pg ON pg.id = p.page_id';
const SQL_PRICES_IS_PRODUCT = "COALESCE(pg.page_type, 'product') = 'product'";

/**
 * Коэффициент упаковки на паре.
 * @returns {{ ok: true, pack_qty: number|null, pack_basis: 'ours'|'competitor'|null } | { ok: false, error: string }}
 */
function parseMatchPackFields(body) {
    const src = body && typeof body === 'object' ? body : {};
    const rawQty = src.pack_qty;
    const rawBasis = String(src.pack_basis || '')
        .trim()
        .toLowerCase();
    const qtyEmpty =
        rawQty == null ||
        rawQty === '' ||
        String(rawQty).trim() === '' ||
        String(rawQty).trim() === '0' ||
        String(rawQty).trim() === '1';
    const basisEmpty = !rawBasis || rawBasis === 'none' || rawBasis === 'null';
    if (qtyEmpty && basisEmpty) {
        return { ok: true, pack_qty: null, pack_basis: null };
    }
    if (qtyEmpty || basisEmpty) {
        return { ok: false, error: 'Укажите и режим упаковки, и количество N ≥ 2 (или оба пусто)' };
    }
    if (rawBasis !== 'ours' && rawBasis !== 'competitor') {
        return { ok: false, error: 'pack_basis: ours | competitor' };
    }
    const qty = parseInt(String(rawQty).trim(), 10);
    if (!Number.isFinite(qty) || qty < 2) {
        return { ok: false, error: 'pack_qty должно быть целым ≥ 2' };
    }
    return { ok: true, pack_qty: qty, pack_basis: rawBasis };
}

/** Сопоставимая цена конкурента с учётом упаковки. */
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

/** Одна строка DP Левенштейна; если итоговое расстояние > maxDist, возвращает maxDist+1 (ранний отказ не делаем — maxDist уже узкий). */
function levenshteinBounded(a, b, maxDist) {
    if (a === b) return 0;
    const m = a.length;
    const n = b.length;
    if (m === 0) return n <= maxDist ? n : maxDist + 1;
    if (n === 0) return m <= maxDist ? m : maxDist + 1;
    if (Math.abs(m - n) > maxDist) return maxDist + 1;
    const row = new Array(n + 1);
    for (let j = 0; j <= n; j += 1) row[j] = j;
    for (let i = 1; i <= m; i += 1) {
        let prevDiag = row[0];
        row[0] = i;
        for (let j = 1; j <= n; j += 1) {
            const tmp = row[j];
            const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prevDiag + cost);
            prevDiag = tmp;
        }
    }
    const d = row[n];
    return d > maxDist ? maxDist + 1 : d;
}

/**
 * Схожесть по нормализованным строкам (уже lower-case).
 * Отсечения без полного LD: верхняя граница score при лучшем расстоянии |L1-L2| = minL/maxL;
 * затем LD только если потенциально score > bestScore и >= threshold.
 */
function nameSimilarityThresholded(normMy, normComp, threshold, bestScore) {
    const L1 = normMy.length;
    const L2 = normComp.length;
    if (L1 < 3 || L2 < 3) return 0;
    if (normMy === normComp) return 1;
    const maxL = Math.max(L1, L2);
    const minL = Math.min(L1, L2);
    if (minL / maxL < threshold) return 0;
    const minDiff = Math.abs(L1 - L2);
    const maxDistForThreshold = maxL * (1 - threshold);
    if (minDiff > maxDistForThreshold + 1e-12) return 0;
    const bar = Math.max(threshold, bestScore);
    let maxDist = Math.floor(maxL * (1 - bar) + 1e-12);
    if (maxDist < 0) maxDist = 0;
    const d = levenshteinBounded(normMy, normComp, maxDist);
    if (d > maxDist) return 0;
    return (maxL - d) / maxL;
}

function normalizeText(text) {
    if (!text) return '';
    return text.toLowerCase()
        .replace(/[^a-zа-яё0-9\s]/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Индекс для режима `name`: точные имена + бакеты по длине.
 * Кандидаты только с |L1-L2| совместимым с порогом (min/max ≥ threshold) —
 * без полного прохода по 30–40k строк прайса на каждый наш товар.
 */
function buildNameMatchIndex(compNormNames) {
    const exact = new Map();
    const byLen = new Map();
    const byPrefix4 = new Map();
    const n = compNormNames ? compNormNames.length : 0;
    for (let i = 0; i < n; i += 1) {
        const s = compNormNames[i];
        if (!s || s.length < 3) continue;
        if (!exact.has(s)) exact.set(s, i);
        const L = s.length;
        let arr = byLen.get(L);
        if (!arr) {
            arr = [];
            byLen.set(L, arr);
        }
        arr.push(i);
        const pref = s.slice(0, 4);
        let parr = byPrefix4.get(pref);
        if (!parr) {
            parr = [];
            byPrefix4.set(pref, parr);
        }
        parr.push(i);
    }
    return { exact, byLen, byPrefix4 };
}

/** Индексы строк прайса, у которых длина совместима с порогом схожести к myLen. */
function collectNameLenCandidateIndices(nameIndex, myLen, threshold) {
    if (!nameIndex || myLen < 3) return [];
    const thr = Math.max(0.01, Math.min(1, Number(threshold) || 0.85));
    const minComp = Math.ceil(myLen * thr - 1e-12);
    const maxComp = Math.floor(myLen / thr + 1e-12);
    if (maxComp < minComp) return [];
    const out = [];
    const { byLen } = nameIndex;
    for (let L = minComp; L <= maxComp; L += 1) {
        const arr = byLen.get(L);
        if (!arr || !arr.length) continue;
        for (let k = 0; k < arr.length; k += 1) out.push(arr[k]);
    }
    return out;
}

/** Ключ для сопоставления SKU: NFKC, верхний регистр, Unicode-пробелы и тире унифицированы. */
function normalizeSkuForMatch(raw) {
    if (raw == null || raw === '') return '';
    let s = String(raw).normalize('NFKC').trim().toUpperCase();
    s = s.replace(/[\u00A0\s]+/g, '');
    s = s.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-');
    s = s.replace(/-+/g, '-');
    return s;
}

/**
 * Стабильный ключ одной логической пары «наш товар ↔ позиция конкурента» (без учёта id строки).
 * Используется для предотвращения дублей в product_matches и для UNIQUE INDEX.
 * При наличии обоих SKU — только по нормализованным SKU; иначе — по нормализованным названиям.
 */
function computeMatchIdentityHash(mySiteId, compSiteId, mySku, myName, compSku, compName) {
    const sid = Number(mySiteId);
    const cid = Number(compSiteId);
    const ns = normalizeSkuForMatch(mySku);
    const cs = normalizeSkuForMatch(compSku);
    if (ns && cs) {
        return crypto.createHash('sha256').update(`sku|${sid}|${cid}|${ns}|${cs}`).digest('hex');
    }
    const nn = normalizeText(myName || '');
    const cn = normalizeText(compName || '');
    return crypto.createHash('sha256').update(`name|${sid}|${cid}|${nn}|${cn}`).digest('hex');
}

/** Режим `all` (SKU→название) снят с UI/новых запусков; старые строки matching_mode=all в БД остаются. */
const MATCHING_MODES = new Set(['name', 'name_words', 'name_words_v2', 'sku', 'sku_v2', 'sku_norm', 'sku_best']);
const NAME_MODES = new Set(['name', 'name_words', 'name_words_v2']);
/** Сколько лучших карточек конкурента хранить в match_details (выбранная + альтернативы). */
const NAME_WORDS_V2_TOP_N = 6;

/** Топ кандидатов по убыванию балла; одна позиция прайса (sku + название) — один раз. */
function pushTopCandidate(top, entry, compPrices) {
    const p = compPrices[entry.ni];
    const key = `${p.sku || ''}\u0001${p.product_name || ''}`;
    for (let i = 0; i < top.length; i += 1) {
        if (top[i].key === key) {
            if (entry.score <= top[i].score) return;
            top.splice(i, 1);
            break;
        }
    }
    if (top.length >= NAME_WORDS_V2_TOP_N && entry.score <= top[top.length - 1].score) return;
    let pos = top.length;
    while (pos > 0 && top[pos - 1].score < entry.score) pos -= 1;
    top.splice(pos, 0, { ni: entry.ni, score: entry.score, key });
    if (top.length > NAME_WORDS_V2_TOP_N) top.length = NAME_WORDS_V2_TOP_N;
}

const NAME_WORDS_V2_TIE_EPS = 0.01;

function skuTieKey(raw) {
    return String(raw || '')
        .toLowerCase()
        .replace(/^\s*(арт(икул)?|art|sku|код)\b\.?\s*:?\s*/i, '')
        .replace(/[^a-zа-яё0-9]+/g, '')
        .replace(/^0+(?=\d)/, '');
}

/** Почти равный балл: выше карточка с тем же артикулом, что у нашего товара. */
function reorderTopBySku(top, compPrices, mySku) {
    const my = skuTieKey(mySku);
    if (!my || top.length < 2) return;
    const lead = top[0].score;
    let n = 0;
    while (n < top.length && lead - top[n].score < NAME_WORDS_V2_TIE_EPS) n += 1;
    if (n < 2) return;
    const head = top.slice(0, n);
    head.sort((a, b) => {
        const ea = skuTieKey(compPrices[a.ni].sku) === my ? 1 : 0;
        const eb = skuTieKey(compPrices[b.ni].sku) === my ? 1 : 0;
        return eb - ea || b.score - a.score;
    });
    for (let i = 0; i < n; i += 1) top[i] = head[i];
}

function sanitizeMatchingMode(mode) {
    const m = String(mode || '').trim();
    return MATCHING_MODES.has(m) ? m : 'sku';
}

function strictSkuKey(raw) {
    return (raw || '').trim().toUpperCase();
}

/** Один проход по прайсу конкурента: O(1) поиск по строгому SKU для режимов all/sku. */
function buildStrictSkuLookupMap(compPrices) {
    const m = new Map();
    for (const c of compPrices) {
        const k = strictSkuKey(c.sku);
        if (k && !m.has(k)) m.set(k, c);
    }
    return m;
}

/** Первое вхождение по нормализованному SKU (порядок строк как в массиве compPrices). */
function buildNormSkuFirstLookupMap(compPrices) {
    const m = new Map();
    for (const c of compPrices) {
        const nk = normalizeSkuForMatch(c.sku);
        if (nk && !m.has(nk)) m.set(nk, c);
    }
    return m;
}

/** Лучшая строка по ключу нормализованного SKU (parsed_at, затем имя и SKU). */
function buildNormSkuBestLookupMap(compPrices) {
    const byNorm = new Map();
    for (const c of compPrices) {
        const nk = normalizeSkuForMatch(c.sku);
        if (!nk) continue;
        let arr = byNorm.get(nk);
        if (!arr) {
            arr = [];
            byNorm.set(nk, arr);
        }
        arr.push(c);
    }
    const out = new Map();
    for (const [nk, cand] of byNorm) {
        cand.sort((a, b) => {
            const ta = new Date(a.parsed_at || 0).getTime();
            const tb = new Date(b.parsed_at || 0).getTime();
            if (tb !== ta) return tb - ta;
            const na = String(a.product_name || '');
            const nb = String(b.product_name || '');
            if (na !== nb) return na < nb ? -1 : na > nb ? 1 : 0;
            const sa = String(a.sku || '');
            const sb = String(b.sku || '');
            return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
        out.set(nk, cand[0]);
    }
    return out;
}

/**
 * То же, что buildNormSkuBestLookupMap, но с setImmediate и isCancelled —
 * синхронная сборка + сортировки по каждому ключу на большом прайсе иначе
 * блокируют Node: POST /stop и completeCancellation не выполняются минутами.
 */
async function buildNormSkuBestLookupMapAsync(compPrices, isCancelled) {
    const byNorm = new Map();
    const n = compPrices.length;
    for (let i = 0; i < n; i += 1) {
        if ((i & 1023) === 0) {
            if (isCancelled()) return null;
            await new Promise((r) => setImmediate(r));
        }
        const c = compPrices[i];
        const nk = normalizeSkuForMatch(c.sku);
        if (!nk) continue;
        let arr = byNorm.get(nk);
        if (!arr) {
            arr = [];
            byNorm.set(nk, arr);
        }
        arr.push(c);
    }
    const out = new Map();
    let j = 0;
    for (const [nk, cand] of byNorm) {
        if ((j & 127) === 0) {
            if (isCancelled()) return null;
            await new Promise((r) => setImmediate(r));
        }
        j += 1;
        cand.sort((a, b) => {
            const ta = new Date(a.parsed_at || 0).getTime();
            const tb = new Date(b.parsed_at || 0).getTime();
            if (tb !== ta) return tb - ta;
            const na = String(a.product_name || '');
            const nb = String(b.product_name || '');
            if (na !== nb) return na < nb ? -1 : na > nb ? 1 : 0;
            const sa = String(a.sku || '');
            const sb = String(b.sku || '');
            return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
        out.set(nk, cand[0]);
    }
    return out;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Пауза с периодической проверкой отмены — иначе sleep(1000+) задерживает реакцию на «Остановить». */
async function sleepInterruptible(ms, isCancelled) {
    if (typeof isCancelled !== 'function') return false;
    const step = 200;
    let left = Math.max(0, Number(ms) || 0);
    while (left > 0) {
        if (isCancelled()) return true;
        const chunk = Math.min(step, left);
        await sleep(chunk);
        left -= chunk;
    }
    return isCancelled();
}

/** ISO UTC для ответа API; нулевая/битая дата из MySQL даёт null. */
function isoFromDbDate(v) {
    if (v == null || v === '') return null;
    const d = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString();
}

module.exports = (db, settings) => {
    async function recordMatchingStartActivity(req, meta) {
        const actor = req.datagonActor;
        if (!actor || !actor.id) return;
        const {
            jobId,
            mySiteId,
            mode,
            productSearch = '',
            productIds,
            competitorIds,
            threshold,
            replayFromId = null,
        } = meta;
        const sid = parseInt(String(mySiteId), 10);
        if (!Number.isFinite(sid) || sid < 1) return;
        let siteLabel = `сайт #${sid}`;
        try {
            const [srows] = await db.query('SELECT name FROM my_sites WHERE id = ? LIMIT 1', [sid]);
            if (srows.length && srows[0].name) siteLabel = `${srows[0].name} (#${mySiteId})`;
        } catch (_) {}

        const pidList = Array.isArray(productIds)
            ? productIds.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0)
            : [];
        let productsPreview = [];
        if (pidList.length) {
            try {
                const slice = pidList.slice(0, 20);
                const ph = slice.map(() => '?').join(',');
                const [prows] = await db.query(
                    `SELECT id, sku, name FROM my_products WHERE site_id = ? AND id IN (${ph}) LIMIT 20`,
                    [sid, ...slice]
                );
                productsPreview = prows.map((r) => ({
                    id: r.id,
                    sku: String(r.sku || '').slice(0, 64),
                    name: String(r.name || '').slice(0, 80),
                }));
            } catch (_) {}
        }
        const compIds = Array.isArray(competitorIds)
            ? competitorIds.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0)
            : [];
        const ps = String(productSearch || '').trim();
        const labelParts = [
            replayFromId ? 'Повтор сопоставления' : 'Запуск сопоставления',
            siteLabel,
            `режим: ${mode}`,
        ];
        if (ps) labelParts.push(`фильтр: «${ps.slice(0, 80)}»`);
        if (pidList.length) labelParts.push(`выбрано товаров: ${pidList.length}`);
        else if (!ps) labelParts.push('все активные товары сайта');

        const detail = JSON.stringify({
            action: replayFromId ? 'matching_retry' : 'matching_start',
            job_id: jobId,
            my_site_id: sid,
            site_label: siteLabel,
            mode,
            product_search: ps.slice(0, 200),
            product_ids: pidList.slice(0, 500),
            product_ids_count: pidList.length,
            products_preview: productsPreview,
            competitor_ids: compIds.slice(0, 40),
            threshold: Number(threshold),
            replay_from_job_id: replayFromId,
        });

        await recordDatagonActivity(db, {
            userId: actor.id,
            kind: 'ui',
            section: 'matches',
            label: labelParts.join(' · ').slice(0, 512),
            detail,
        });
    }

    const cancelledJobs = new Set();
    /** jobId, у которых в ЭТОМ процессе крутится executeMatching (после рестарта Node пусто). */
    const activeMatchingJobs = new Set();
    let perfIndexesReady = false;
    let matchAuditColumnsReady = false;
    let productMatchesOptionalColsReady = false;
    let matchJobPhasesColReady = false;

    async function ensureMatchingJobPhasesColumn() {
        if (matchJobPhasesColReady) return;
        try {
            const [rows] = await db.query(
                `SELECT 1 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE()
                   AND TABLE_NAME = 'matching_jobs'
                   AND COLUMN_NAME = 'phases_json'
                 LIMIT 1`
            );
            if (!rows.length) await db.query('ALTER TABLE matching_jobs ADD COLUMN phases_json LONGTEXT NULL');
        } catch (_) {}
        matchJobPhasesColReady = true;
    }

    /**
     * В старых БД match_type был ENUM('auto_sku','auto_name','manual'), а код пишет sku/name/manual.
     * Невалидное значение при sql_mode без STRICT превращается в '' → UI рисует «100% по SKU» при score=1.
     */
    async function ensureMatchTypeColumnWritable() {
        try {
            const [cols] = await db.query(
                `SELECT DATA_TYPE AS data_type, COLUMN_TYPE AS column_type
                 FROM information_schema.columns
                 WHERE table_schema = DATABASE()
                   AND table_name = 'product_matches'
                   AND column_name = 'match_type'
                 LIMIT 1`
            );
            const col = cols && cols[0];
            if (!col) return;
            const dtype = String(col.data_type || '').toLowerCase();
            if (dtype === 'enum') {
                await db.query(
                    "ALTER TABLE product_matches MODIFY COLUMN match_type VARCHAR(24) NULL DEFAULT NULL"
                );
            }
            await db.query(
                `UPDATE product_matches
                 SET match_type = CASE
                   WHEN LOWER(TRIM(COALESCE(matching_mode, ''))) = 'manual' THEN 'manual'
                   WHEN LOWER(TRIM(COALESCE(matching_mode, ''))) IN ('name', 'name_words', 'name_words_v2') THEN 'name'
                   WHEN LOWER(TRIM(COALESCE(matching_mode, ''))) IN ('sku', 'sku_v2', 'sku_norm', 'sku_best') THEN 'sku'
                   WHEN LOWER(TRIM(COALESCE(matching_mode, ''))) = 'all'
                        AND COALESCE(confidence_score, 0) >= 0.9995 THEN 'sku'
                   WHEN LOWER(TRIM(COALESCE(matching_mode, ''))) = 'all' THEN 'name'
                   WHEN COALESCE(confidence_score, 0) >= 0.9995 THEN 'sku'
                   ELSE 'name'
                 END
                 WHERE TRIM(COALESCE(match_type, '')) = ''
                    OR LOWER(TRIM(COALESCE(match_type, ''))) IN ('auto_sku', 'auto_name')`
            );
        } catch (e) {
            console.error('[matches] ensureMatchTypeColumnWritable', e && e.message ? e.message : e);
        }
    }

    /** Убрать pending у товаров, которые уже confirmed с этим конкурентом (тот же my_sku / название). */
    async function clearPendingWhereConfirmed(mySiteId, competitorIds) {
        const sid = Number(mySiteId);
        const comps = (competitorIds || [])
            .map((x) => parseInt(String(x).trim(), 10))
            .filter((n) => Number.isFinite(n) && n > 0);
        if (!Number.isFinite(sid) || sid <= 0 || !comps.length) return 0;
        let deleted = 0;
        async function deleteIds(rows) {
            const list = (rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
            for (let i = 0; i < list.length; i += 500) {
                const chunk = list.slice(i, i + 500);
                const [r] = await db.query(
                    `DELETE FROM product_matches WHERE id IN (${chunk.map(() => '?').join(',')})`,
                    chunk
                );
                deleted += Number(r && r.affectedRows) || 0;
            }
        }
        for (const cid of comps) {
            const [bySku] = await db.query(
                `SELECT pm.id
                 FROM product_matches pm
                 INNER JOIN product_matches c
                   ON c.my_site_id = pm.my_site_id
                  AND c.competitor_site_id = pm.competitor_site_id
                  AND c.status = 'confirmed'
                  AND c.id <> pm.id
                  AND c.my_sku = pm.my_sku
                  AND c.my_sku IS NOT NULL
                  AND c.my_sku <> ''
                 WHERE pm.my_site_id = ?
                   AND pm.competitor_site_id = ?
                   AND pm.status = 'pending'
                 LIMIT 50000`,
                [sid, cid]
            );
            await deleteIds(bySku);
            const [byName] = await db.query(
                `SELECT pm.id
                 FROM product_matches pm
                 INNER JOIN product_matches c
                   ON c.my_site_id = pm.my_site_id
                  AND c.competitor_site_id = pm.competitor_site_id
                  AND c.status = 'confirmed'
                  AND c.id <> pm.id
                  AND c.my_product_name = pm.my_product_name
                  AND c.my_product_name IS NOT NULL
                  AND c.my_product_name <> ''
                  AND (pm.my_sku IS NULL OR pm.my_sku = '' OR c.my_sku IS NULL OR c.my_sku = '' OR c.my_sku <> pm.my_sku)
                 WHERE pm.my_site_id = ?
                   AND pm.competitor_site_id = ?
                   AND pm.status = 'pending'
                 LIMIT 50000`,
                [sid, cid]
            );
            await deleteIds(byName);
        }
        return deleted;
    }

    async function ensureProductMatchesOptionalCols() {
        await ensureMatchSourceIdentitySchema(db);
        if (productMatchesOptionalColsReady) return;
        const cols = [
            {
                name: 'matching_mode',
                ddl: 'ALTER TABLE product_matches ADD COLUMN matching_mode VARCHAR(24) NULL'
            },
            {
                name: 'pack_qty',
                ddl: 'ALTER TABLE product_matches ADD COLUMN pack_qty INT NULL'
            },
            {
                name: 'pack_basis',
                ddl: "ALTER TABLE product_matches ADD COLUMN pack_basis VARCHAR(16) NULL"
            },
            {
                name: 'match_details',
                ddl: 'ALTER TABLE product_matches ADD COLUMN match_details TEXT NULL'
            }
        ];
        let allOk = true;
        for (const c of cols) {
            try {
                const [rows] = await db.query(
                    `SELECT 1
                     FROM information_schema.columns
                     WHERE table_schema = DATABASE()
                       AND table_name = 'product_matches'
                       AND column_name = ?
                     LIMIT 1`,
                    [c.name]
                );
                if (!rows.length) await db.query(c.ddl);
            } catch (e) {
                allOk = false;
                console.error('[matches] ensureProductMatchesOptionalCols', c.name, e.message || e);
            }
        }
        await ensureMatchTypeColumnWritable();
        // Не кэшируем успех, пока pack_* не на месте — иначе confirm молча ломается.
        if (allOk) {
            try {
                const [chk] = await db.query(
                    `SELECT COLUMN_NAME AS c
                     FROM information_schema.columns
                     WHERE table_schema = DATABASE()
                       AND table_name = 'product_matches'
                       AND column_name IN ('pack_qty', 'pack_basis')`
                );
                const have = new Set((chk || []).map((r) => r.c));
                if (have.has('pack_qty') && have.has('pack_basis')) {
                    productMatchesOptionalColsReady = true;
                }
            } catch (_) {}
        }
    }

    async function ensureMatchAuditColumns() {
        if (matchAuditColumnsReady) return;
        const cols = [
            { name: 'confirmed_by', ddl: 'ALTER TABLE product_matches ADD COLUMN confirmed_by VARCHAR(100) NULL' },
            { name: 'confirmed_at', ddl: 'ALTER TABLE product_matches ADD COLUMN confirmed_at TIMESTAMP NULL' },
            { name: 'unlinked_by', ddl: 'ALTER TABLE product_matches ADD COLUMN unlinked_by VARCHAR(100) NULL' },
            { name: 'unlinked_at', ddl: 'ALTER TABLE product_matches ADD COLUMN unlinked_at TIMESTAMP NULL' },
            { name: 'rejected_by', ddl: 'ALTER TABLE product_matches ADD COLUMN rejected_by VARCHAR(100) NULL' },
            { name: 'rejected_at', ddl: 'ALTER TABLE product_matches ADD COLUMN rejected_at TIMESTAMP NULL' }
        ];
        for (const c of cols) {
            try {
                const [rows] = await db.query(
                    `SELECT 1
                     FROM information_schema.columns
                     WHERE table_schema = DATABASE()
                       AND table_name = 'product_matches'
                       AND column_name = ?
                     LIMIT 1`,
                    [c.name]
                );
                if (!rows.length) await db.query(c.ddl);
            } catch (_) {}
        }
        matchAuditColumnsReady = true;
    }

    let matchLaneTablesReady = false;
    async function ensureMatchLaneTables() {
        if (matchLaneTablesReady) return;
        const tables = [
            `CREATE TABLE IF NOT EXISTS match_exclusion (
                id INT AUTO_INCREMENT PRIMARY KEY,
                my_site_id INT NOT NULL,
                competitor_site_id INT NOT NULL,
                my_product_id INT NOT NULL,
                reason VARCHAR(24) NOT NULL,
                source_product_match_id INT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uq_match_exclusion (my_site_id, competitor_site_id, my_product_id),
                INDEX idx_mex_site (my_site_id),
                INDEX idx_mex_comp (competitor_site_id)
            )`,
            `CREATE TABLE IF NOT EXISTS match_manual_archive (
                id INT AUTO_INCREMENT PRIMARY KEY,
                my_site_id INT NOT NULL,
                competitor_site_id INT NOT NULL,
                my_product_id INT NOT NULL,
                competitor_sku VARCHAR(255) NULL,
                competitor_name VARCHAR(500) NULL,
                note VARCHAR(500) NULL,
                archive_kind VARCHAR(16) NOT NULL DEFAULT 'archive',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE KEY uq_match_manual_archive (my_site_id, competitor_site_id, my_product_id),
                INDEX idx_march_site (my_site_id),
                INDEX idx_march_comp (competitor_site_id),
                INDEX idx_march_kind (my_site_id, archive_kind)
            )`,
            `CREATE TABLE IF NOT EXISTS match_product_log (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                my_site_id INT NOT NULL,
                my_product_id INT NOT NULL,
                competitor_site_id INT NULL,
                event VARCHAR(64) NOT NULL,
                message VARCHAR(512) NULL,
                detail_json LONGTEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_mplog_prod (my_site_id, my_product_id, id)
            )`
        ];
        for (const ddl of tables) {
            try {
                await db.query(ddl);
            } catch (_) {}
        }
        const manualArchiveExtraCols = [
            { name: 'archived_by', ddl: 'ALTER TABLE match_manual_archive ADD COLUMN archived_by VARCHAR(100) NULL' },
            {
                name: 'archive_kind',
                ddl: "ALTER TABLE match_manual_archive ADD COLUMN archive_kind VARCHAR(16) NOT NULL DEFAULT 'archive'",
            },
        ];
        for (const c of manualArchiveExtraCols) {
            try {
                const [rows] = await db.query(
                    `SELECT 1
                     FROM information_schema.columns
                     WHERE table_schema = DATABASE()
                       AND table_name = 'match_manual_archive'
                       AND column_name = ?
                     LIMIT 1`,
                    [c.name]
                );
                if (!rows.length) await db.query(c.ddl);
            } catch (_) {}
        }
        try {
            const [kindIdx] = await db.query(
                `SELECT 1
                 FROM information_schema.statistics
                 WHERE table_schema = DATABASE()
                   AND table_name = 'match_manual_archive'
                   AND index_name = 'idx_march_kind'
                 LIMIT 1`
            );
            if (!kindIdx.length) {
                await db.query(
                    'ALTER TABLE match_manual_archive ADD INDEX idx_march_kind (my_site_id, archive_kind)'
                );
            }
        } catch (_) {}
        // Архив: одна запись на пару (сайт×конкурент×товар). Дубли схлопываем, затем UNIQUE.
        try {
            await db.query(`
                DELETE a FROM match_manual_archive a
                INNER JOIN match_manual_archive b
                  ON a.my_site_id = b.my_site_id
                 AND a.competitor_site_id = b.competitor_site_id
                 AND a.my_product_id = b.my_product_id
                 AND a.id < b.id
            `);
        } catch (_) {}
        try {
            const [uqRows] = await db.query(
                `SELECT 1
                 FROM information_schema.statistics
                 WHERE table_schema = DATABASE()
                   AND table_name = 'match_manual_archive'
                   AND index_name = 'uq_match_manual_archive'
                 LIMIT 1`
            );
            if (!uqRows.length) {
                await db.query(
                    `ALTER TABLE match_manual_archive
                     ADD UNIQUE KEY uq_match_manual_archive (my_site_id, competitor_site_id, my_product_id)`
                );
            }
        } catch (_) {}
        // Архив = окончательный отказ: не держим ту же пару в ручной очереди (шаг 3).
        try {
            await db.query(`
                DELETE e FROM match_exclusion e
                INNER JOIN match_manual_archive a
                  ON e.my_site_id = a.my_site_id
                 AND e.competitor_site_id = a.competitor_site_id
                 AND e.my_product_id = a.my_product_id
            `);
        } catch (_) {}
        matchLaneTablesReady = true;
    }

    async function appendMatchProductLog(dbConn, { my_site_id, my_product_id, competitor_site_id, event, message, detail }) {
        try {
            const detailJson =
                detail && typeof detail === 'object' ? JSON.stringify(detail).slice(0, 60000) : detail ? String(detail).slice(0, 60000) : null;
            await dbConn.query(
                `INSERT INTO match_product_log (my_site_id, my_product_id, competitor_site_id, event, message, detail_json)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    my_site_id,
                    my_product_id,
                    competitor_site_id == null ? null : competitor_site_id,
                    String(event || '').slice(0, 64),
                    message ? String(message).slice(0, 512) : null,
                    detailJson
                ]
            );
        } catch (_) {}
    }

    async function resolveMyProductId(dbConn, mySiteId, sku, name) {
        const s = normalizeProductMatchLookup(sku);
        const n = normalizeProductMatchLookup(name);
        if (!s && !n) return null;
        const [rows] = await dbConn.query(
            `SELECT id FROM my_products
             WHERE site_id = ?
               AND (
                 (? <> '' AND TRIM(UPPER(IFNULL(sku, ''))) = TRIM(UPPER(?)))
                 OR (? <> '' AND LOWER(TRIM(IFNULL(name, ''))) = LOWER(TRIM(?)))
                 OR (? <> '' AND TRIM(IFNULL(sku, '')) = TRIM(?))
                 OR (? <> '' AND TRIM(IFNULL(name, '')) = TRIM(?))
               )
             ORDER BY
               CASE
                 WHEN ? <> '' AND LOWER(TRIM(IFNULL(name, ''))) = LOWER(TRIM(?)) THEN 0
                 ELSE 1
               END,
               is_active DESC,
               id DESC
             LIMIT 1`,
            [mySiteId, s, s, n, n, s, s, n, n, n, n]
        );
        if (rows && rows.length) return Number(rows[0].id);
        return null;
    }

    /** Снять с ручной очереди только подтверждённую карточку (не все дубли с тем же SKU). */
    async function clearMatchExclusionForConfirmedProduct(dbConn, mySiteId, competitorSiteId, mpId, name) {
        const n = String(name || '').trim();
        let affected = 0;
        if (Number.isFinite(Number(mpId)) && Number(mpId) > 0) {
            const [r] = await dbConn.query(
                `DELETE FROM match_exclusion
                 WHERE my_site_id = ? AND competitor_site_id = ? AND my_product_id = ?`,
                [mySiteId, competitorSiteId, mpId]
            );
            affected += Number(r?.affectedRows || 0);
        }
        if (n) {
            const [r2] = await dbConn.query(
                `DELETE e FROM match_exclusion e
                 INNER JOIN my_products mp ON mp.id = e.my_product_id AND mp.site_id = e.my_site_id
                 WHERE e.my_site_id = ?
                   AND e.competitor_site_id = ?
                   AND mp.name = ?`,
                [mySiteId, competitorSiteId, n]
            );
            affected += Number(r2?.affectedRows || 0);
        }
        return affected;
    }

    async function hasConfirmedMatchForProduct(dbConn, mySiteId, compId, myProd) {
        const name = String(myProd?.name || '').trim();
        const sku = String(myProd?.sku || '').trim();
        if (!name && !sku) return false;
        // Только эта карточка (по названию). Совпадение только по SKU не считаем —
        // при неуникальном артикуле соседняя карточка остаётся без своей пары.
        if (name) {
            const [rows] = await dbConn.query(
                `SELECT 1 AS ok
                 FROM product_matches pm
                 WHERE pm.my_site_id = ? AND pm.competitor_site_id = ? AND pm.status = 'confirmed'
                   AND pm.my_product_name = ?
                 LIMIT 1`,
                [mySiteId, compId, name]
            );
            return !!(rows && rows.length);
        }
        const [rowsSku] = await dbConn.query(
            `SELECT 1 AS ok
             FROM product_matches pm
             WHERE pm.my_site_id = ? AND pm.competitor_site_id = ? AND pm.status = 'confirmed'
               AND TRIM(IFNULL(pm.my_sku, '')) <> '' AND TRIM(pm.my_sku) = ?
             LIMIT 1`,
            [mySiteId, compId, sku]
        );
        return !!(rowsSku && rowsSku.length);
    }

    /**
     * Правило: один наш товар — одна confirmed-стыковка на конкурента (сайт).
     * Остальные confirmed по тому же ключу → pending (как «Разорвать»).
     * Ключ как у фильтра multi_comp_cards: при непустом my_sku — по SKU; иначе по названию.
     * @returns {Promise<{ unlinked_ids: number[], unlinked: number }>}
     */
    async function unlinkOtherConfirmedForMyProduct(dbConn, opts) {
        const keepId = Number(opts && opts.keepId);
        const mySiteId = Number(opts && opts.mySiteId);
        const competitorSiteId = Number(opts && opts.competitorSiteId);
        const actor = String((opts && opts.actor) || '')
            .trim()
            .slice(0, 100);
        const sku = String((opts && opts.mySku) || '').trim();
        const name = String((opts && opts.myProductName) || '').trim();
        if (!Number.isFinite(keepId) || keepId < 1) return { unlinked_ids: [], unlinked: 0 };
        if (!Number.isFinite(mySiteId) || mySiteId < 1 || !Number.isFinite(competitorSiteId) || competitorSiteId < 1) {
            return { unlinked_ids: [], unlinked: 0 };
        }
        if (!sku && !name) return { unlinked_ids: [], unlinked: 0 };

        let siblings = [];
        if (sku) {
            const [rows] = await dbConn.query(
                `SELECT id
                 FROM product_matches
                 WHERE my_site_id = ?
                   AND competitor_site_id = ?
                   AND status = 'confirmed'
                   AND id <> ?
                   AND TRIM(IFNULL(my_sku, '')) <> ''
                   AND TRIM(my_sku) = ?`,
                [mySiteId, competitorSiteId, keepId, sku]
            );
            siblings = rows || [];
        } else {
            const [rows] = await dbConn.query(
                `SELECT id
                 FROM product_matches
                 WHERE my_site_id = ?
                   AND competitor_site_id = ?
                   AND status = 'confirmed'
                   AND id <> ?
                   AND TRIM(IFNULL(my_product_name, '')) = ?`,
                [mySiteId, competitorSiteId, keepId, name]
            );
            siblings = rows || [];
        }
        const ids = siblings
            .map((r) => Number(r.id))
            .filter((id) => Number.isFinite(id) && id > 0);
        if (!ids.length) return { unlinked_ids: [], unlinked: 0 };

        await dbConn.query(
            `UPDATE product_matches
             SET status = 'pending',
                 confirmed_by = NULL,
                 confirmed_at = NULL,
                 unlinked_by = ?,
                 unlinked_at = NOW(),
                 rejected_by = NULL,
                 rejected_at = NULL
             WHERE id IN (${ids.map(() => '?').join(',')})
               AND status = 'confirmed'`,
            [actor || null, ...ids]
        );
        return { unlinked_ids: ids, unlinked: ids.length };
    }

    async function isInManualArchive(dbConn, mySiteId, compId, myProductId) {
        if (!Number.isFinite(Number(mySiteId)) || !Number.isFinite(Number(compId)) || !Number.isFinite(Number(myProductId))) {
            return false;
        }
        try {
            const [rows] = await dbConn.query(
                `SELECT 1 AS ok
                 FROM match_manual_archive
                 WHERE my_site_id = ? AND competitor_site_id = ? AND my_product_id = ?
                 LIMIT 1`,
                [mySiteId, compId, myProductId]
            );
            return !!(rows && rows.length);
        } catch (_) {
            return false;
        }
    }

    async function upsertExclusionNoMatch(dbConn, mySiteId, compId, myProd) {
        if (!myProd || !Number.isFinite(Number(myProd.id))) return;
        if (await hasConfirmedMatchForProduct(dbConn, mySiteId, compId, myProd)) return;
        // Шаг 4 (архив) — финальный отказ: авто не возвращает товар в шаг 3.
        if (await isInManualArchive(dbConn, mySiteId, compId, myProd.id)) return;
        const [exRows] = await dbConn.query(
            'SELECT id, reason FROM match_exclusion WHERE my_site_id = ? AND competitor_site_id = ? AND my_product_id = ? LIMIT 1',
            [mySiteId, compId, myProd.id]
        );
        if (!exRows.length) {
            await dbConn.query(
                `INSERT INTO match_exclusion (my_site_id, competitor_site_id, my_product_id, reason, source_product_match_id)
                 VALUES (?, ?, ?, 'no_match', NULL)`,
                [mySiteId, compId, myProd.id]
            );
            return;
        }
        if (String(exRows[0].reason || '').toLowerCase() === 'rejected') return;
        await dbConn.query('UPDATE match_exclusion SET reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
            'no_match',
            exRows[0].id
        ]);
    }

    /**
     * Пакетная запись «авто не нашло» (шаг 3). Один INSERT на чанк вместо 3–4 SQL на товар.
     * rejected не затираем; архив/уже в exclusionSet отфильтровываются до вызова.
     */
    async function bulkUpsertExclusionNoMatch(dbConn, mySiteId, compId, productIds) {
        const ids = [...new Set((productIds || []).map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0))];
        if (!ids.length) return;
        const chunkSize = 500;
        for (let i = 0; i < ids.length; i += chunkSize) {
            const chunk = ids.slice(i, i + chunkSize);
            const values = chunk.map((id) => [mySiteId, compId, id, 'no_match', null]);
            await dbConn.query(
                `INSERT INTO match_exclusion
                   (my_site_id, competitor_site_id, my_product_id, reason, source_product_match_id)
                 VALUES ?
                 ON DUPLICATE KEY UPDATE
                   reason = IF(LOWER(COALESCE(reason, '')) = 'rejected', reason, 'no_match'),
                   updated_at = CURRENT_TIMESTAMP`,
                [values]
            );
        }
    }

    async function upsertExclusionRejected(dbConn, { my_site_id, competitor_site_id, my_product_id, source_product_match_id, rejected_by }) {
        if (!Number.isFinite(Number(my_site_id)) || !Number.isFinite(Number(competitor_site_id)) || !Number.isFinite(Number(my_product_id))) return;
        await dbConn.query(
            `INSERT INTO match_exclusion (my_site_id, competitor_site_id, my_product_id, reason, source_product_match_id)
             VALUES (?, ?, ?, 'rejected', ?)
             ON DUPLICATE KEY UPDATE
               reason = 'rejected',
               source_product_match_id = COALESCE(VALUES(source_product_match_id), source_product_match_id),
               updated_at = CURRENT_TIMESTAMP`,
            [my_site_id, competitor_site_id, my_product_id, source_product_match_id || null]
        );
        const who = String(rejected_by || '').trim() || 'unknown';
        const msg =
            who && who !== 'unknown'
                ? `Авто-совпадение отклонено пользователем «${who}» — товар вынесен в ручную очередь`
                : 'Авто-совпадение отклонено — товар вынесен в ручную очередь';
        await appendMatchProductLog(dbConn, {
            my_site_id,
            my_product_id,
            competitor_site_id,
            event: 'exclusion_rejected',
            message: msg.slice(0, 512),
            detail: { source_product_match_id: source_product_match_id || null, rejected_by: who }
        });
    }

    async function ensureMatchesPerfIndexes() {
        if (perfIndexesReady) return;
        const desired = [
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
                name: 'idx_my_products_site_sku_active_updated',
                ddl: 'CREATE INDEX idx_my_products_site_sku_active_updated ON my_products (site_id, sku, is_active, updated_at)'
            },
            {
                table: 'my_products',
                name: 'idx_my_products_site_name_active_updated',
                ddl: 'CREATE INDEX idx_my_products_site_name_active_updated ON my_products (site_id, name(191), is_active, updated_at)'
            },
            {
                table: 'product_matches',
                name: 'idx_pm_site_comp_status_name',
                ddl: 'CREATE INDEX idx_pm_site_comp_status_name ON product_matches (my_site_id, competitor_site_id, status, my_product_name(191))'
            },
            {
                table: 'match_exclusion',
                name: 'idx_me_site_comp_updated',
                ddl: 'CREATE INDEX idx_me_site_comp_updated ON match_exclusion (my_site_id, competitor_site_id, updated_at)'
            }
        ];
        for (const item of desired) {
            try {
                const [rows] = await db.query(
                    `SELECT 1 FROM information_schema.statistics
                     WHERE table_schema = DATABASE()
                       AND table_name = ?
                       AND index_name = ?
                     LIMIT 1`,
                    [item.table, item.name]
                );
                if (!rows.length) {
                    await db.query(item.ddl);
                }
            } catch (_) {}
        }
        perfIndexesReady = true;
    }

    let productMatchIdentityReady = false;
    let productMatchIdentityPromise = null;

    /**
     * Удаляет лишние строки с одинаковым (my_site_id, competitor_site_id, match_identity_hash).
     * Возвращает суммарное число удалённых строк. Параметр { silent } глушит per-group лог
     * (он спамил при параллельных батчах: каждый flush звал ensureProductMatchIdentitySchema
     * → dedup → лог на каждую группу).
     */
    async function dedupeProductMatchesByIdentityHash(opts) {
        const silent = !!(opts && opts.silent);
        let removedTotal = 0;
        try {
            const [groups] = await db.query(`
                SELECT
                    match_identity_hash AS h,
                    my_site_id AS sid,
                    competitor_site_id AS cid,
                    GROUP_CONCAT(
                        id ORDER BY
                            (status = 'confirmed') DESC,
                            COALESCE(confirmed_at, '1970-01-01') DESC,
                            id ASC
                        SEPARATOR ','
                    ) AS ids,
                    COUNT(*) AS cnt
                FROM product_matches
                WHERE match_identity_hash IS NOT NULL AND TRIM(match_identity_hash) <> ''
                GROUP BY match_identity_hash, my_site_id, competitor_site_id
                HAVING cnt > 1
            `);
            for (const g of groups || []) {
                const ids = String(g.ids || '')
                    .split(',')
                    .map((x) => parseInt(String(x).trim(), 10))
                    .filter((n) => Number.isFinite(n) && n > 0);
                if (ids.length < 2) continue;
                const removeIds = ids.slice(1);
                await db.query('DELETE FROM product_matches WHERE id IN (?)', [removeIds]);
                removedTotal += removeIds.length;
            }
            if (!silent && removedTotal > 0) {
                console.warn(`[matches] dedupe product_matches: removed ${removedTotal} duplicate row(s) total`);
            }
        } catch (e) {
            console.warn('[matches] dedupeProductMatchesByIdentityHash:', e && e.message ? e.message : e);
        }
        return removedTotal;
    }

    /**
     * Колонка match_identity_hash + UNIQUE(my_site_id, competitor_site_id, match_identity_hash).
     * Без этого повторный матчинг или двойное подтверждение могли создавать идентичные строки.
     *
     * Promise-singleton: первый вызов выполняет миграцию, все последующие конкурентные
     * вызовы (а их много из flushPendingMatchesCore на каждом батче) ждут одну и ту же
     * promise → нет повторного backfill/dedupe/CREATE INDEX и спама в лог.
     *
     * После первой успешной инициализации все последующие вызовы — мгновенный no-op.
     */
    function ensureProductMatchIdentitySchema() {
        if (productMatchIdentityReady) return Promise.resolve();
        if (productMatchIdentityPromise) return productMatchIdentityPromise;
        productMatchIdentityPromise = (async () => {
            // 1) Колонка
            try {
                const [col] = await db.query(
                    `SELECT 1 FROM information_schema.COLUMNS
                     WHERE TABLE_SCHEMA = DATABASE()
                       AND TABLE_NAME = 'product_matches'
                       AND COLUMN_NAME = 'match_identity_hash'
                     LIMIT 1`
                );
                if (!col.length) {
                    await db.query('ALTER TABLE product_matches ADD COLUMN match_identity_hash CHAR(64) NULL');
                }
            } catch (e) {
                console.warn('[matches] ALTER match_identity_hash:', e && e.message ? e.message : e);
            }

            // 2) Backfill хешей
            let backfilled = 0;
            try {
                for (;;) {
                    const [rows] = await db.query(
                        `SELECT id, my_site_id, competitor_site_id, my_sku, my_product_name, competitor_sku, competitor_name
                         FROM product_matches
                         WHERE match_identity_hash IS NULL OR TRIM(COALESCE(match_identity_hash, '')) = ''
                         LIMIT 800`
                    );
                    if (!rows || !rows.length) break;
                    for (const r of rows) {
                        const h = computeMatchIdentityHash(
                            r.my_site_id,
                            r.competitor_site_id,
                            r.my_sku,
                            r.my_product_name,
                            r.competitor_sku,
                            r.competitor_name
                        );
                        await db.query('UPDATE product_matches SET match_identity_hash = ? WHERE id = ?', [h, r.id]);
                        backfilled += 1;
                    }
                }
            } catch (e) {
                console.warn('[matches] backfill match_identity_hash:', e && e.message ? e.message : e);
            }

            // 3) Удаляем дубли (молча, выводим только итог)
            const removed = await dedupeProductMatchesByIdentityHash({ silent: true });

            // 4) UNIQUE INDEX. Если не получилось из-за оставшихся дублей (например,
            // gap между backfill и dedup) — повторяем dedup ещё раз и пробуем снова.
            let indexOk = false;
            for (let attempt = 0; attempt < 2 && !indexOk; attempt += 1) {
                try {
                    await db.query(
                        'CREATE UNIQUE INDEX uq_pm_site_comp_identity ON product_matches (my_site_id, competitor_site_id, match_identity_hash)'
                    );
                    indexOk = true;
                } catch (e) {
                    const msg = e && e.message ? String(e.message) : '';
                    if (/Duplicate key name|already exists/i.test(msg)) {
                        indexOk = true;
                        break;
                    }
                    if (/Duplicate entry/i.test(msg) && attempt === 0) {
                        await dedupeProductMatchesByIdentityHash({ silent: true });
                        continue;
                    }
                    console.warn('[matches] CREATE UNIQUE INDEX uq_pm_site_comp_identity:', msg);
                    break;
                }
            }

            if (backfilled > 0 || removed > 0) {
                console.log(
                    `[matches] product_matches identity schema: backfilled=${backfilled}, removed_duplicates=${removed}, unique_index=${indexOk ? 'ok' : 'failed'}`
                );
            }
            productMatchIdentityReady = true;
        })().catch((err) => {
            // На случай повторной попытки — позволяем ещё раз запустить миграцию.
            productMatchIdentityPromise = null;
            throw err;
        });
        return productMatchIdentityPromise;
    }

    async function updateJob(jobId, fields) {
        const keys = Object.keys(fields);
        if (!keys.length) return;
        const setClause = keys.map((k) => `${k} = ?`).join(', ');
        const values = keys.map((k) => fields[k]);
        const nextStatus = fields.status != null ? String(fields.status) : '';
        const terminal = nextStatus === 'cancelled' || nextStatus === 'failed' || nextStatus === 'completed';
        // Прогресс не должен «оживлять» уже отменённую задачу (после рестарта Node / orphan-finish).
        if (!terminal) {
            await db.query(
                `UPDATE matching_jobs SET ${setClause} WHERE id = ? AND status = 'running'`,
                [...values, jobId]
            );
            return;
        }
        await db.query(`UPDATE matching_jobs SET ${setClause} WHERE id = ?`, [...values, jobId]);
    }

    /** Воркер жив, если в БД ещё running. После orphan-cancel / Stop — выходим. */
    async function isMatchingJobStillRunning(jobId) {
        try {
            const [rows] = await db.query('SELECT status FROM matching_jobs WHERE id = ? LIMIT 1', [jobId]);
            return Boolean(rows.length && String(rows[0].status) === 'running');
        } catch (_) {
            return true;
        }
    }

    async function addJobLog(jobId, message) {
        await db.query('INSERT INTO matching_job_logs (job_id, message) VALUES (?, ?)', [jobId, message]);
    }

    async function resolveActorDisplayName(req) {
        // 1) Доверяем сессии: req.datagonActor проставляется глобальным auth-middleware в server.js
        //    из httpOnly-cookie dg_session. Этот источник работает всегда, когда пользователь залогинен,
        //    и не зависит от того, что фронт положил в localStorage.
        const actor = req && req.datagonActor;
        if (actor) {
            const fullName = String(actor.full_name || '').trim();
            if (fullName) return fullName;
            const actorUser = String(actor.username || '').trim();
            if (actorUser) return actorUser;
        }
        // 2) Fallback: legacy x-auth-username из localStorage (для совместимости со старым фронтом).
        const username = String((req && req.headers && req.headers['x-auth-username']) || '').trim();
        if (!username) return 'unknown';
        try {
            const [rows] = await db.query(
                'SELECT COALESCE(NULLIF(full_name, \'\'), username) AS display_name FROM users WHERE username = ? LIMIT 1',
                [username]
            );
            if (rows.length && rows[0].display_name) return String(rows[0].display_name);
        } catch (_) {}
        return username;
    }

    /** Строка совпадения + подписи сайта и проекта конкурента — для журнала активности (полные названия в detail). */
    async function loadProductMatchActivityRow(matchId) {
        const mid = parseInt(String(matchId), 10);
        if (!Number.isFinite(mid) || mid < 1) return null;
        try {
            const [rows] = await db.query(
                `SELECT pm.id,
                        pm.my_site_id,
                        pm.competitor_site_id,
                        pm.my_sku,
                        pm.my_product_name,
                        pm.competitor_sku,
                        pm.competitor_name,
                        pm.match_type,
                        pm.matching_mode,
                        pm.status,
                        pm.confidence_score,
                        ms.name AS my_site_name,
                        COALESCE(
                            NULLIF(TRIM(pr.name), ''),
                            NULLIF(TRIM(pr.domain), ''),
                            CONCAT('Проект ', pm.competitor_site_id)
                        ) AS competitor_project_label
                 FROM product_matches pm
                 LEFT JOIN my_sites ms ON ms.id = pm.my_site_id
                 LEFT JOIN projects pr ON pr.id = pm.competitor_site_id
                 WHERE pm.id = ?
                 LIMIT 1`,
                [mid]
            );
            return rows.length ? rows[0] : null;
        } catch (_) {
            return null;
        }
    }

    async function recordMatchesListUiActivity(req, verb, row, extra = {}) {
        const actorUser = req.datagonActor;
        if (!actorUser || !actorUser.id || !row) return;
        const title =
            verb === 'reject'
                ? 'Отклонено сопоставление'
                : verb === 'confirm'
                  ? 'Подтверждено сопоставление'
                  : 'Разорвана пара сопоставления';
        const myName = String(row.my_product_name || '').trim() || '— (без названия)';
        const mySku = String(row.my_sku || '').trim();
        const compName = String(row.competitor_name || '').trim() || '— (без названия у конкурента)';
        const compSku = String(row.competitor_sku || '').trim();
        const site = String(row.my_site_name || '').trim() || `сайт #${row.my_site_id}`;
        const compProj = String(row.competitor_project_label || '').trim() || `проект #${row.competitor_site_id}`;
        const parts = [title, `наш товар: «${myName}»`];
        if (mySku) parts.push(`наш SKU: ${mySku}`);
        parts.push(`конкурент: «${compName}»`);
        if (compSku) parts.push(`SKU конкурента: ${compSku}`);
        parts.push(site);
        parts.push(compProj);
        parts.push(`запись #${row.id}`);
        let label = parts.join(' · ');
        if (label.length > 512) label = `${label.slice(0, 509)}…`;
        const detail = JSON.stringify({
            ui_action:
                verb === 'reject' ? 'matches_reject' : verb === 'confirm' ? 'matches_confirm' : 'matches_unlink',
            product_match_id: row.id,
            my_site_id: row.my_site_id,
            my_site_name: row.my_site_name || null,
            competitor_site_id: row.competitor_site_id,
            competitor_project_label: row.competitor_project_label || null,
            my_product_name_full: String(row.my_product_name || '').trim() || null,
            my_sku: mySku || null,
            competitor_name_full: String(row.competitor_name || '').trim() || null,
            competitor_sku: compSku || null,
            match_type: row.match_type || null,
            matching_mode: row.matching_mode || null,
            confidence_score: row.confidence_score != null ? row.confidence_score : null,
            status_before: row.status || null,
            ...extra,
        });
        await recordDatagonActivity(db, {
            userId: actorUser.id,
            kind: 'ui',
            section: 'matches',
            label,
            detail,
        });
    }

    async function forceFinishOrphanJob(jobId, message) {
        const msg = String(message || 'Прервано: воркер не активен').slice(0, 500);
        try {
            await updateJob(jobId, {
                status: 'cancelled',
                message: msg,
                finished_at: new Date()
            });
            await addJobLog(jobId, msg);
        } catch (_) {}
        cancelledJobs.delete(jobId);
        activeMatchingJobs.delete(jobId);
    }

    /**
     * @param {object} [opts]
     * @param {boolean} [opts.reapOrphans=false] — можно ли гасить «чужие» running.
     *   GET /status всегда без reap: иначе локальный Node на общей БД убивает прод-задачу
     *   («нет живого воркера» на чанках). Reap — только start/retry/watchdog.
     */
    async function getFreshRunningJob(mySiteId, staleAfterSec = 600, opts = {}) {
        const reapOrphans = Boolean(opts && opts.reapOrphans);
        try {
            // idle только в SQL: round-trip Date через prepared params ломает TZ.
            const [jobs] = await db.query(
                `SELECT j.id, j.my_site_id, j.status, j.message, j.processed, j.total, j.started_at, j.finished_at,
                        TIMESTAMPDIFF(
                          SECOND,
                          COALESCE((SELECT MAX(l.created_at) FROM matching_job_logs l WHERE l.job_id = j.id), j.started_at),
                          NOW()
                        ) AS idle_sec
                 FROM matching_jobs j
                 WHERE j.my_site_id = ? AND j.status = "running"
                 ORDER BY j.id DESC
                 LIMIT 1`,
                [mySiteId]
            );
            if (!jobs.length) return null;
            const job = jobs[0];
            const jobIdNum = Number(job.id);
            const idleRaw = Number(job.idle_sec);
            const idleSec = Number.isFinite(idleRaw) ? Math.max(0, idleRaw) : 0;
            const inThisProcess =
                activeMatchingJobs.has(jobIdNum) || activeMatchingJobs.has(job.id);
            // Свежие логи = воркер жив (этот или другой процесс на той же БД).
            if (!inThisProcess) {
                if (!reapOrphans || idleSec <= 120) {
                    return job;
                }
                await forceFinishOrphanJob(
                    jobIdNum,
                    'Остановлено: нет живого воркера (процесс Node перезапущен или задача зависла)'
                );
                return null;
            }
            const stopping = /Остановка\s+задачи/i.test(String(job.message || ''));
            const limitSec = stopping ? Math.min(90, staleAfterSec) : staleAfterSec;
            if (idleSec <= limitSec) return job;
            if (!reapOrphans) return job;
            try {
                await updateJob(jobIdNum, {
                    status: 'failed',
                    message: `Прервано: нет активности ${idleSec}с (процесс перезапущен или завис)`,
                    finished_at: new Date()
                });
                await addJobLog(jobIdNum, `Автозавершение stale-задачи: нет активности ${idleSec}с`);
            } catch (_) {}
            activeMatchingJobs.delete(jobIdNum);
            activeMatchingJobs.delete(job.id);
            cancelledJobs.delete(jobIdNum);
            cancelledJobs.delete(job.id);
            return null;
        } catch (e) {
            console.error('[matches] getFreshRunningJob:', e && e.message ? e.message : e);
            return null;
        }
    }

    async function cleanupStaleRunningJobs(staleAfterSec = 600) {
        let rows;
        try {
            const [running] = await db.query(
                `SELECT id, my_site_id, params_json, checkpoint_comp_index, checkpoint_product_index, started_at
                 FROM matching_jobs
                 WHERE status = "running"
                 ORDER BY id DESC
                 LIMIT 50`
            );
            if (!running.length) return;
            const ids = running.map((r) => r.id);
            const [logAgg] = await db.query(
                `SELECT job_id, MAX(created_at) AS max_at
                 FROM matching_job_logs
                 WHERE job_id IN (${ids.map(() => '?').join(',')})
                 GROUP BY job_id`,
                ids
            );
            const logMap = new Map((logAgg || []).map((x) => [x.job_id, x.max_at]));
            const nowMs = Date.now();
            rows = running.map((r) => {
                const mx = logMap.get(r.id);
                const refMs = mx ? new Date(mx).getTime() : new Date(r.started_at).getTime();
                const idleSec = Math.max(0, Math.floor((nowMs - refMs) / 1000));
                return { ...r, idle_sec: idleSec };
            });
        } catch (e) {
            console.error('[matches] cleanupStaleRunningJobs:', e && e.message ? e.message : e);
            return;
        }
        for (const row of rows) {
            const idleSec = Number(row.idle_sec || 0);
            if (idleSec <= staleAfterSec) continue;
            try {
                let payload = {};
                try {
                    payload = row.params_json ? JSON.parse(row.params_json) : {};
                } catch (_) {
                    payload = {};
                }
                const autoRetryCount = Number(payload.__autoRetryCount || 0);
                await updateJob(row.id, {
                    status: 'failed',
                    message: `Прервано watchdog: нет активности ${idleSec}с`,
                    finished_at: new Date()
                });
                await addJobLog(row.id, `Watchdog: stale running job, idle ${idleSec}с`);

                // Автовосстановление: пробуем продолжить с чекпоинта.
                // Ограничиваем количество автоповторов, чтобы не уйти в бесконечный цикл.
                if (autoRetryCount >= 2) {
                    await addJobLog(row.id, 'Watchdog: автоповтор пропущен (достигнут лимит)');
                    continue;
                }
                const [stillRunning] = await db.query(
                    'SELECT id FROM matching_jobs WHERE my_site_id = ? AND status = "running" ORDER BY id DESC LIMIT 1',
                    [row.my_site_id]
                );
                if (stillRunning.length) continue;

                const competitorIds = Array.isArray(payload.competitorIds)
                    ? payload.competitorIds.map((x) => parseInt(x, 10)).filter(Number.isFinite)
                    : [];
                if (!competitorIds.length) {
                    await addJobLog(row.id, 'Watchdog: автоповтор невозможен (нет competitorIds)');
                    continue;
                }
                const replayPayload = {
                    ...payload,
                    mySiteId: parseInt(row.my_site_id, 10),
                    competitorIds,
                    resumeMode: true,
                    startCompIndex: parseInt(row.checkpoint_comp_index, 10) || 0,
                    startProductIndex: parseInt(row.checkpoint_product_index, 10) || 0,
                    __autoRetryCount: autoRetryCount + 1
                };
                const wSku = Math.max(0, Math.floor(Number(row.found_sku) || 0));
                const wNm = Math.max(0, Math.floor(Number(row.found_name) || 0));
                const wFd = Math.max(0, Math.floor(Number(row.found) || 0));
                const [ins] = await db.query(
                    'INSERT INTO matching_jobs (my_site_id, status, message, params_json, checkpoint_comp_index, checkpoint_product_index, processed, total, found, found_sku, found_name, started_at) VALUES (?, "running", "Watchdog: автовосстановление задачи...", ?, ?, ?, 0, 0, ?, ?, ?, NOW())',
                    [
                        row.my_site_id,
                        JSON.stringify(replayPayload),
                        replayPayload.startCompIndex,
                        replayPayload.startProductIndex,
                        wFd || wSku + wNm,
                        wSku,
                        wNm
                    ]
                );
                const newJobId = ins.insertId;
                await addJobLog(newJobId, `Watchdog: автоповтор задачи #${row.id}`);
                activeMatchingJobs.add(newJobId);
                executeMatching({
                    jobId: newJobId,
                    ...replayPayload,
                    seedFoundSku: Number(row.found_sku) || 0,
                    seedFoundName: Number(row.found_name) || 0,
                    resumeProcessedBaseHint: row.processed
                }).catch(async (e) => {
                    await updateJob(newJobId, {
                        status: 'failed',
                        message: `Ошибка: ${e.message}`,
                        finished_at: new Date()
                    });
                    await addJobLog(newJobId, `Ошибка: ${e.message}`);
                });
            } catch (_) {}
        }
    }

    async function executeMatching({
        jobId,
        mySiteId,
        competitorIds,
        threshold = 0.85,
        mode = 'sku',
        productIds = null,
        productSearch = '',
        resumeMode = false,
        startCompIndex = 0,
        startProductIndex = 0,
        batchSize = 200,
        batchPauseMs = 200,
        microPauseMs = 20,
        microPauseEvery = 20,
        /** При retry/watchdog — перенос счётчиков «найдено» с прерванной задачи (иначе в UI снова с нуля). */
        seedFoundSku = 0,
        seedFoundName = 0,
        /** При resume — поле processed последней задачи (точнее, чем COUNT(*) по всему сайту). */
        resumeProcessedBaseHint = null
    }) {
        const jobKey = Number(jobId);
        activeMatchingJobs.add(jobKey);
        try {
            return await executeMatchingBody(arguments[0]);
        } finally {
            activeMatchingJobs.delete(jobKey);
        }
    }

    async function executeMatchingBody({
        jobId,
        mySiteId,
        competitorIds,
        threshold = 0.85,
        mode = 'sku',
        productIds = null,
        productSearch = '',
        resumeMode = false,
        startCompIndex = 0,
        startProductIndex = 0,
        batchSize = 200,
        batchPauseMs = 200,
        microPauseMs = 20,
        microPauseEvery = 20,
        seedFoundSku = 0,
        seedFoundName = 0,
        resumeProcessedBaseHint = null
    }) {
        mode = sanitizeMatchingMode(mode);
        if (mode === 'name_words') threshold = NAME_WORDS_THRESHOLD;
        if (mode === 'name_words_v2') threshold = NAME_WORDS_V2_THRESHOLD;
        /** Счётчики «по SKU / по названию» сразу из seed (продолжение), чтобы UI не показывал 0 на фазе загрузки товаров. */
        let foundSku = Math.max(0, Math.floor(Number(seedFoundSku) || 0));
        let foundName = Math.max(0, Math.floor(Number(seedFoundName) || 0));
        const withRunningCounters = (patch) => ({ ...patch, found_sku: foundSku, found_name: foundName });
        await ensureProductMatchesOptionalCols();
        await ensureMatchesPerfIndexes();
        await ensureMatchingJobPhasesColumn();
        const jobPhases = [];
        /** Пакетная запись строк «SKU -> SKU (sku)» — иначе десятки тысяч отдельных INSERT в лог сильно замедляют прогон. */
        const jobLogBuffer = [];
        /** @param {boolean} [drainAll] если true — дописать весь буфер (при completeCancellation), иначе можно прервать между чанками при отмене */
        async function flushJobLogs(drainAll = false) {
            while (jobLogBuffer.length) {
                const chunk = jobLogBuffer.splice(0, 100);
                const ph = chunk.map(() => '(?, ?)').join(',');
                const flat = [];
                for (const line of chunk) {
                    flat.push(jobId, String(line).slice(0, 65000));
                }
                await db.query(`INSERT INTO matching_job_logs (job_id, message) VALUES ${ph}`, flat);
                if (!drainAll && cancelledJobs.has(jobId)) return;
            }
        }
        async function persistPhases() {
            await updateJob(jobId, { phases_json: JSON.stringify(jobPhases) });
        }
        async function phaseStart(key, title, meta) {
            jobPhases.push({
                key: String(key || ''),
                title: String(title || key || ''),
                startedAt: new Date().toISOString(),
                endedAt: null,
                durationMs: null,
                meta: meta && typeof meta === 'object' ? meta : {}
            });
            await persistPhases();
        }
        async function phaseEnd(result) {
            const p = jobPhases[jobPhases.length - 1];
            if (!p || p.endedAt) return;
            const end = new Date();
            p.endedAt = end.toISOString();
            p.durationMs = Math.max(0, end.getTime() - new Date(p.startedAt).getTime());
            p.result = { ...(p.result || {}), ...(result && typeof result === 'object' ? result : {}) };
            await new Promise((r) => setImmediate(r));
            await flushJobLogs();
            await persistPhases();
        }

        await updateJob(jobId, withRunningCounters({ message: 'Подготовка...' }));
        const matchScript = getMatchesMatchMeta();
        await addJobLog(
            jobId,
            `Скрипт сопоставления v${matchScript.version} · rev.${matchScript.revision}`
        );
        await addJobLog(jobId, 'Подготовка данных');
        await phaseStart('prepare', 'Подготовка данных', { mode, threshold, resumeMode, mySiteId });
        try {
            const clearedDup = await clearPendingWhereConfirmed(mySiteId, competitorIds);
            if (clearedDup > 0) {
                await addJobLog(
                    jobId,
                    `Снято pending у уже подтверждённых с выбранными конкурентами: ${clearedDup}`
                );
            }
        } catch (eClear) {
            console.error('[matches] clearPendingWhereConfirmed', eClear && eClear.message ? eClear.message : eClear);
        }
        if (!resumeMode) {
            const modeNorm = sanitizeMatchingMode(mode);
            const compIds = (competitorIds || [])
                .map((x) => parseInt(String(x).trim(), 10))
                .filter((n) => Number.isFinite(n) && n > 0);
            if (compIds.length) {
                const ph = compIds.map(() => '?').join(',');
                if (modeNorm === 'all') {
                    await db.query(
                        `DELETE FROM product_matches
                         WHERE my_site_id = ? AND status = 'pending' AND competitor_site_id IN (${ph})`,
                        [mySiteId, ...compIds]
                    );
                    await addJobLog(
                        jobId,
                        `Очищены ожидающие строки по выбранным конкурентам (режим «все поля»); другие сайты и подтверждённые/отклонённые записи не затронуты.`
                    );
                } else {
                    await db.query(
                        `DELETE FROM product_matches
                         WHERE my_site_id = ? AND status = 'pending'
                           AND competitor_site_id IN (${ph})
                           AND LOWER(TRIM(COALESCE(matching_mode, ''))) = ?`,
                        [mySiteId, ...compIds, modeNorm]
                    );
                    await addJobLog(
                        jobId,
                        `Очищены ожидающие только для режима «${modeNorm}» и выбранных конкурентов; результаты других режимов (SKU / название / …) по тем же конкурентам сохранены.`
                    );
                }
            } else {
                await db.query('DELETE FROM product_matches WHERE my_site_id = ? AND status = "pending"', [mySiteId]);
                await addJobLog(jobId, 'Очищены все ожидающие строки по сайту (нет списка конкурентов в задаче).');
            }
        } else {
            await addJobLog(jobId, 'Режим продолжения: pending-результаты не очищаются');
        }
        await phaseEnd({ clearedPending: !resumeMode });
        await phaseStart('load_my_products', 'Загрузка моих товаров', {
            productSearch: String(productSearch || '').trim().slice(0, 160),
            byIds: Boolean(Array.isArray(productIds) && productIds.length > 0)
        });
        await updateJob(jobId, withRunningCounters({ message: 'Загрузка моих активных товаров...' }));

        let myProducts = [];
        if (Array.isArray(productIds) && productIds.length > 0) {
            const ids = productIds.map((x) => parseInt(x, 10)).filter(Number.isFinite);
            if (ids.length === 0) {
                await phaseEnd({ error: 'no_valid_product_ids' });
                return { matches: [], count: 0 };
            }
            const placeholders = ids.map(() => '?').join(',');
            const [rows] = await db.query(
                `SELECT id, sku, name, price, currency FROM my_products WHERE site_id = ? AND is_active = 1 AND id IN (${placeholders})`,
                [mySiteId, ...ids]
            );
            myProducts = rows;
            await addJobLog(jobId, `Загружено выбранных товаров: ${myProducts.length}`);
            await phaseEnd({ source: 'selected_ids', count: myProducts.length });
        } else {
            const hasSearch = String(productSearch || '').trim().length > 0;
            const t0 = Date.now();
            await updateJob(jobId, withRunningCounters({ message: 'Подсчет объема моих товаров...' }));
            if (hasSearch) {
                const val = `%${String(productSearch).trim()}%`;
                const [[cntRow]] = await db.query(
                    'SELECT COUNT(*) AS cnt FROM my_products WHERE site_id = ? AND is_active = 1 AND (sku LIKE ? OR name LIKE ?)',
                    [mySiteId, val, val]
                );
                const totalProducts = Number(cntRow?.cnt || 0);
                await addJobLog(jobId, `Найдено моих товаров по фильтру: ${totalProducts}`);
                await updateJob(jobId, withRunningCounters({ message: `Загрузка моих товаров чанками... 0/${totalProducts}` }));
                const chunkSize = 2000;
                let offset = 0;
                while (offset < totalProducts) {
                    if (!(await isMatchingJobStillRunning(jobId))) {
                        cancelledJobs.add(jobId);
                        await updateJob(jobId, {
                            status: 'cancelled',
                            message: 'Остановлено пользователем',
                            finished_at: new Date(),
                            processed: 0
                        });
                        await addJobLog(jobId, 'Остановка на загрузке моих товаров');
                        return { matches: [], count: 0 };
                    }
                    const [rows] = await db.query(
                        'SELECT id, sku, name, price, currency FROM my_products WHERE site_id = ? AND is_active = 1 AND (sku LIKE ? OR name LIKE ?) ORDER BY id DESC LIMIT ? OFFSET ?',
                        [mySiteId, val, val, chunkSize, offset]
                    );
                    myProducts.push(...rows);
                    offset += rows.length;
                    await updateJob(jobId, withRunningCounters({ message: `Загрузка моих товаров чанками... ${myProducts.length}/${totalProducts}` }));
                    await addJobLog(jobId, `Чанк загружен: +${rows.length}, всего ${myProducts.length}/${totalProducts}`);
                    if (!rows.length) break;
                    await new Promise((resolve) => setImmediate(resolve));
                }
            } else {
                const [[cntRow]] = await db.query(
                    'SELECT COUNT(*) AS cnt FROM my_products WHERE site_id = ? AND is_active = 1',
                    [mySiteId]
                );
                const totalProducts = Number(cntRow?.cnt || 0);
                await addJobLog(jobId, `Найдено моих активных товаров: ${totalProducts}`);
                await updateJob(jobId, withRunningCounters({ message: `Загрузка моих товаров чанками... 0/${totalProducts}` }));
                const chunkSize = 2000;
                let offset = 0;
                while (offset < totalProducts) {
                    if (!(await isMatchingJobStillRunning(jobId))) {
                        cancelledJobs.add(jobId);
                        await updateJob(jobId, {
                            status: 'cancelled',
                            message: 'Остановлено пользователем',
                            finished_at: new Date(),
                            processed: 0
                        });
                        await addJobLog(jobId, 'Остановка на загрузке моих товаров');
                        return { matches: [], count: 0 };
                    }
                    const [rows] = await db.query(
                        'SELECT id, sku, name, price, currency FROM my_products WHERE site_id = ? AND is_active = 1 ORDER BY id DESC LIMIT ? OFFSET ?',
                        [mySiteId, chunkSize, offset]
                    );
                    myProducts.push(...rows);
                    offset += rows.length;
                    await updateJob(jobId, withRunningCounters({ message: `Загрузка моих товаров чанками... ${myProducts.length}/${totalProducts}` }));
                    await addJobLog(jobId, `Чанк загружен: +${rows.length}, всего ${myProducts.length}/${totalProducts}`);
                    if (!rows.length) break;
                    await new Promise((resolve) => setImmediate(resolve));
                }
            }
            await addJobLog(jobId, `Загрузка моих товаров завершена за ${Math.round((Date.now() - t0) / 1000)}с`);
            await phaseEnd({
                source: String(productSearch || '').trim().length > 0 ? 'smart_filter' : 'all_active',
                count: myProducts.length,
                durationSec: Math.round((Date.now() - t0) / 1000)
            });
        }

        if (resumeMode) {
            await phaseStart('resume_filter', 'Фильтр продолжения (уже сопоставленные)', { competitorIds });
            const placeholders = competitorIds.map(() => '?').join(',');
            const [existing] = await db.query(
                `SELECT DISTINCT my_sku, my_product_name
                 FROM product_matches
                 WHERE my_site_id = ?
                   AND competitor_site_id IN (${placeholders})`,
                [mySiteId, ...competitorIds]
            );
            const matchedKeys = new Set(
                existing.map((r) => `${String(r.my_sku || '').trim().toUpperCase()}||${String(r.my_product_name || '').trim().toLowerCase()}`)
            );
            await ensureMatchLaneTables();
            try {
                const [exResume] = await db.query(
                    `SELECT mp.sku, mp.name
                     FROM match_exclusion e
                     INNER JOIN my_products mp ON mp.id = e.my_product_id AND mp.site_id = e.my_site_id
                     WHERE e.my_site_id = ? AND e.competitor_site_id IN (${placeholders})
                       AND LOWER(COALESCE(e.reason, '')) = 'rejected'`,
                    [mySiteId, ...competitorIds]
                );
                for (const r of exResume) {
                    matchedKeys.add(`${String(r.sku || '').trim().toUpperCase()}||${String(r.name || '').trim().toLowerCase()}`);
                }
            } catch (_) {}
            const before = myProducts.length;
            myProducts = myProducts.filter((p) => {
                const key = `${String(p.sku || '').trim().toUpperCase()}||${String(p.name || '').trim().toLowerCase()}`;
                return !matchedKeys.has(key);
            });
            await addJobLog(jobId, `Продолжение: пропущено уже обработанных ${before - myProducts.length}, осталось ${myProducts.length}`);
            await phaseEnd({ before, after: myProducts.length, skipped: before - myProducts.length });
        }

        if (myProducts.length === 0) {
            await updateJob(
                jobId,
                withRunningCounters({
                    status: 'completed',
                    processed: 0,
                    total: 0,
                    found: 0,
                    phases_json: JSON.stringify(jobPhases),
                    message: 'Нет активных товаров для сопоставления',
                    finished_at: new Date()
                })
            );
            await addJobLog(jobId, 'Нет активных товаров для сопоставления');
            return { matches: [], count: 0 };
        }

        const totalSteps = myProducts.length * competitorIds.length;
        let resumeProcessedBase = 0;
        if (resumeMode) {
            const hinted = resumeProcessedBaseHint != null ? Number(resumeProcessedBaseHint) : NaN;
            if (Number.isFinite(hinted) && hinted >= 0) {
                resumeProcessedBase = Math.floor(hinted);
            } else {
                const [alreadyRows] = await db.query(
                    'SELECT COUNT(*) AS cnt FROM product_matches WHERE my_site_id = ?',
                    [mySiteId]
                );
                resumeProcessedBase = Number(alreadyRows?.[0]?.cnt || 0);
            }
        }
        await updateJob(
            jobId,
            withRunningCounters({
                total: totalSteps + resumeProcessedBase,
                processed: resumeProcessedBase,
                message: 'Старт сопоставления...'
            })
        );
        await addJobLog(jobId, `Старт: товаров ${myProducts.length}, конкурентов ${competitorIds.length}`);
        if (resumeMode && (foundSku > 0 || foundName > 0)) {
            await addJobLog(
                jobId,
                `Счётчики «найдено» продолжают с предыдущей задачи: по SKU ${foundSku}, по названию ${foundName}`
            );
        }

        await ensureMatchLaneTables();
        // Пропуск авто: только «Отклонить» (reason=rejected) и архив (шаг 4).
        // Промах no_match остаётся в очереди «Не нашли пару», но следующий прогон сравнивает его снова
        // и снимает строку, если пара появилась.
        const exclusionSet = new Set();
        if (competitorIds.length) {
            const phEx = competitorIds.map(() => '?').join(',');
            try {
                const [exRows] = await db.query(
                    `SELECT competitor_site_id, my_product_id
                     FROM match_exclusion
                     WHERE my_site_id = ? AND competitor_site_id IN (${phEx})
                       AND LOWER(COALESCE(reason, '')) = 'rejected'`,
                    [mySiteId, ...competitorIds]
                );
                for (const r of exRows) {
                    exclusionSet.add(`${r.competitor_site_id}:${r.my_product_id}`);
                }
            } catch (_) {}
            try {
                const [archRows] = await db.query(
                    `SELECT competitor_site_id, my_product_id FROM match_manual_archive WHERE my_site_id = ? AND competitor_site_id IN (${phEx})`,
                    [mySiteId, ...competitorIds]
                );
                for (const r of archRows) {
                    exclusionSet.add(`${r.competitor_site_id}:${r.my_product_id}`);
                }
            } catch (_) {}
        }

        const pendingMatches = [];
        let totalMatchesSaved = 0;
        let processed = 0;
        let loopCounter = 0;
        let lastProgressLogMs = Date.now();
        /** Накопление no_match для bulk-flush (общий буфер на задачу; compId в каждой записи). */
        const pendingNoMatchQueue = []; // { compId, productId }
        const NO_MATCH_FLUSH_EVERY = 500;
        async function flushPendingNoMatches() {
            if (!pendingNoMatchQueue.length) return;
            const byComp = new Map();
            while (pendingNoMatchQueue.length) {
                const row = pendingNoMatchQueue.shift();
                if (!row || !Number.isFinite(Number(row.productId))) continue;
                const cid = Number(row.compId);
                if (!byComp.has(cid)) byComp.set(cid, []);
                byComp.get(cid).push(Number(row.productId));
            }
            for (const [cid, ids] of byComp.entries()) {
                await bulkUpsertExclusionNoMatch(db, mySiteId, cid, ids);
            }
        }
        function queueNoMatch(compId, productId) {
            pendingNoMatchQueue.push({ compId, productId });
        }
        const safeBatchSize = Math.max(1, parseInt(batchSize, 10) || 200);
        const parsedBatchPause = parseInt(batchPauseMs, 10);
        const safeBatchPauseMs =
            Number.isFinite(parsedBatchPause) && parsedBatchPause >= 0 ? parsedBatchPause : 200;
        const parsedMicroPause = parseInt(microPauseMs, 10);
        const safeMicroPauseMs =
            Number.isFinite(parsedMicroPause) && parsedMicroPause >= 0 ? parsedMicroPause : 20;
        const safeMicroPauseEvery = Math.max(1, parseInt(microPauseEvery, 10) || 20);
        const saveChunkSize = Math.max(50, Math.min(500, safeBatchSize));
        /** Внутри цикла по прайсу (режим name / fallback по названию) — иначе нет новых логов минутами → stale watchdog. */
        const NAME_MATCH_INNER_HEARTBEAT_MS = 30000;
        let lastNameInnerHeartbeatMs = Date.now();

        async function clearNoMatchExclusions(rows) {
            const pairs = [];
            for (const m of rows || []) {
                const pid = Number(m.my_product_id);
                const cid = Number(m.comp_project_id);
                if (Number.isFinite(pid) && pid > 0 && Number.isFinite(cid)) pairs.push([cid, pid]);
            }
            for (let i = 0; i < pairs.length; i += 200) {
                const chunk = pairs.slice(i, i + 200);
                const ph = chunk.map(() => '(?, ?)').join(', ');
                const params = [mySiteId];
                for (const [cid, pid] of chunk) params.push(cid, pid);
                await db.query(
                    `DELETE FROM match_exclusion
                     WHERE my_site_id = ?
                       AND LOWER(COALESCE(reason, '')) = 'no_match'
                       AND (competitor_site_id, my_product_id) IN (${ph})`,
                    params
                );
            }
        }

        async function flushPendingMatchesCore() {
            if (!pendingMatches.length) return;
            await ensureProductMatchIdentitySchema();
            const savedRows = pendingMatches.slice();
            const values = pendingMatches.map((m) => [
                mySiteId,
                m.my_sku,
                m.my_name,
                m.comp_project_id,
                m.comp_sku,
                m.comp_name,
                m.comp_page_id,
                m.comp_url,
                m.match_type,
                m.matching_mode,
                m.confidence,
                m.details ? JSON.stringify(m.details) : null,
                'pending',
                computeMatchIdentityHash(
                    mySiteId,
                    m.comp_project_id,
                    m.my_sku,
                    m.my_name,
                    m.comp_sku,
                    m.comp_name
                ),
            ]);
            const [upsertRes] = await db.query(
                `
                INSERT INTO product_matches
                (my_site_id, my_sku, my_product_name, competitor_site_id, competitor_sku, competitor_name,
                 competitor_page_id, competitor_source_url, match_type, matching_mode, confidence_score, match_details, status, match_identity_hash)
                VALUES ?
                ON DUPLICATE KEY UPDATE
                  confidence_score = IF(status = 'confirmed', confidence_score,
                    GREATEST(COALESCE(confidence_score, 0), VALUES(confidence_score))),
                  match_type = IF(status = 'confirmed', match_type, VALUES(match_type)),
                  matching_mode = IF(status = 'confirmed', matching_mode, VALUES(matching_mode)),
                  match_details = IF(status = 'confirmed', match_details, VALUES(match_details)),
                  my_sku = IF(status = 'confirmed', my_sku, VALUES(my_sku)),
                  my_product_name = IF(status = 'confirmed', my_product_name, VALUES(my_product_name)),
                  competitor_sku = IF(status = 'confirmed', competitor_sku, VALUES(competitor_sku)),
                  competitor_name = IF(status = 'confirmed', competitor_name, VALUES(competitor_name)),
                  competitor_page_id = IF(status = 'confirmed', competitor_page_id, VALUES(competitor_page_id)),
                  competitor_source_url = IF(status = 'confirmed', competitor_source_url, VALUES(competitor_source_url)),
                  status = IF(status = 'confirmed', status, VALUES(status)),
                  updated_at = CURRENT_TIMESTAMP
            `,
                [values]
            );
            // affectedRows: новая строка = 1, обновлённая = 2 (updated_at меняется всегда)
            const nRows = pendingMatches.length;
            const affected = Number(upsertRes && upsertRes.affectedRows);
            totalMatchesSaved += Number.isFinite(affected)
                ? Math.max(0, Math.min(nRows, 2 * nRows - affected))
                : nRows;
            pendingMatches.length = 0;
            await clearNoMatchExclusions(savedRows);
        }

        async function flushPendingMatches() {
            await flushJobLogs();
            if (cancelledJobs.has(jobId)) {
                await completeCancellation(compPos, pIdx);
                return;
            }
            await flushPendingMatchesCore();
        }

        async function completeCancellation(compPos, pIdx) {
            await flushJobLogs(true);
            const pl = jobPhases[jobPhases.length - 1];
            if (pl && !pl.endedAt) {
                pl.endedAt = new Date().toISOString();
                pl.durationMs = Math.max(0, new Date(pl.endedAt).getTime() - new Date(pl.startedAt).getTime());
                pl.result = { ...(pl.result || {}), userCancelled: true };
                await persistPhases();
            }
            await flushPendingMatchesCore();
            await flushPendingNoMatches();
            await updateJob(
                jobId,
                withRunningCounters({
                    status: 'cancelled',
                    processed: resumeProcessedBase + processed,
                    checkpoint_comp_index: compPos,
                    checkpoint_product_index: pIdx,
                    phases_json: JSON.stringify(jobPhases),
                    message: 'Остановлено пользователем',
                    finished_at: new Date()
                })
            );
            await addJobLog(jobId, 'Задача остановлена пользователем');
            cancelledJobs.delete(jobId);
        }

        let lastDbCancelCheckMs = 0;
        async function syncCancelFromDb() {
            const now = Date.now();
            if (now - lastDbCancelCheckMs < 2000) return cancelledJobs.has(jobId);
            lastDbCancelCheckMs = now;
            if (!(await isMatchingJobStillRunning(jobId))) {
                cancelledJobs.add(jobId);
            }
            return cancelledJobs.has(jobId);
        }

        async function bailIfCancelled(compPos, pIdx) {
            if (!(await syncCancelFromDb())) return false;
            await completeCancellation(compPos, pIdx);
            return true;
        }

        let nameWordsV2Learned = null;
        if (mode === 'name_words_v2') {
            try {
                const [revRows] = await db.query(
                    `SELECT my_product_name AS my, competitor_name AS comp, status
                     FROM product_matches
                     WHERE my_site_id = ? AND status IN ('confirmed', 'rejected')
                       AND my_product_name IS NOT NULL AND competitor_name IS NOT NULL
                     ORDER BY id DESC
                     LIMIT 60000`,
                    [mySiteId]
                );
                nameWordsV2Learned = learnFromReviewedPairs(revRows || []);
                await addJobLog(
                    jobId,
                    `По словам v2: из ${(revRows || []).length} проверенных пар выучено синонимов ${nameWordsV2Learned.synonyms.size}, конфликтов ${nameWordsV2Learned.conflicts.size}`
                );
            } catch (e) {
                nameWordsV2Learned = null;
                await addJobLog(jobId, `По словам v2: обучение на парах пропущено (${e.message || e})`);
            }
        }

        for (let compPos = startCompIndex; compPos < competitorIds.length; compPos += 1) {
            const compId = competitorIds[compPos];
            const productStart = compPos === startCompIndex ? startProductIndex : 0;
            if (cancelledJobs.has(jobId)) {
                await completeCancellation(compPos, productStart);
                return { matches: [], count: totalMatchesSaved };
            }
            await updateJob(jobId, withRunningCounters({ message: `Загрузка товаров конкурента #${compId}...` }));
            await phaseStart(`c${compId}_prices`, `Конкурент ${compId}: загрузка прайса (SQL)`, { compId });
            const [compPrices] = await db.query(`
                SELECT p.page_id, p.sku, p.product_name, p.price, p.currency, p.url, pr.domain as project_domain,
                       MAX(p.parsed_at) AS parsed_at
                FROM prices p
                JOIN projects pr ON p.project_id = pr.id
                ${SQL_PRICES_PRODUCT_JOIN}
                WHERE p.project_id = ?
                  AND ${SQL_PRICES_IS_PRODUCT}
                GROUP BY p.page_id, p.sku, p.product_name, p.price, p.currency, p.url, pr.domain
                ORDER BY MAX(p.parsed_at) DESC
            `, [compId]);
            await phaseEnd({ priceRows: compPrices.length });

            if (cancelledJobs.has(jobId)) {
                await completeCancellation(compPos, productStart);
                return { matches: [], count: totalMatchesSaved };
            }

            if (compPrices.length === 0) {
                await addJobLog(jobId, `Конкурент ${compId}: нет данных цен`);
                for (let ei = 0; ei < myProducts.length; ei += 1) {
                    if ((ei & 31) === 0 && cancelledJobs.has(jobId)) {
                        await completeCancellation(compPos, productStart);
                        return { matches: [], count: totalMatchesSaved };
                    }
                    const mpRow = myProducts[ei];
                    if (exclusionSet.has(`${compId}:${mpRow.id}`)) continue;
                    await upsertExclusionNoMatch(db, mySiteId, compId, mpRow);
                }
                processed += myProducts.length;
                await updateJob(jobId, withRunningCounters({ processed: resumeProcessedBase + processed }));
                continue;
            }

            await phaseStart(`c${compId}_index`, `Конкурент ${compId}: индексация прайса`, { compId, mode });
            let skuLookupStrict = null;
            let skuLookupNormFirst = null;
            let skuLookupNormBest = null;
            if (mode === 'all' || mode === 'sku') {
                skuLookupStrict = buildStrictSkuLookupMap(compPrices);
            } else if (mode === 'sku_norm') {
                skuLookupNormFirst = buildNormSkuFirstLookupMap(compPrices);
            } else if (mode === 'sku_best') {
                skuLookupNormBest = await buildNormSkuBestLookupMapAsync(compPrices, () =>
                    cancelledJobs.has(jobId)
                );
                if (!skuLookupNormBest) {
                    await completeCancellation(compPos, productStart);
                    return { matches: [], count: totalMatchesSaved };
                }
            }

            let compNormNames = null;
            let nameMatchIndex = null;
            let nameWordsIndex = null;
            if (mode === 'name_words') {
                nameWordsIndex = createNameWordsIndex(compPrices.length);
                const cnw = compPrices.length;
                for (let ci = 0; ci < cnw; ci += 1) {
                    if ((ci & 4095) === 0 && cancelledJobs.has(jobId)) {
                        await completeCancellation(compPos, productStart);
                        return { matches: [], count: totalMatchesSaved };
                    }
                    indexNameWordsRow(nameWordsIndex, ci, compPrices[ci].product_name);
                    if (ci > 0 && (ci & 4095) === 0) {
                        await new Promise((r) => setImmediate(r));
                    }
                }
            }
            let nameWordsV2Index = null;
            let skuV2Index = null;
            if (mode === 'sku_v2') skuV2Index = createSkuV2Index(compPrices);
            if (mode === 'name_words_v2' || mode === 'sku_v2') {
                nameWordsV2Index = createNameWordsV2Index(compPrices.length);
                const cnv = compPrices.length;
                for (let ci = 0; ci < cnv; ci += 1) {
                    if ((ci & 4095) === 0 && cancelledJobs.has(jobId)) {
                        await completeCancellation(compPos, productStart);
                        return { matches: [], count: totalMatchesSaved };
                    }
                    indexNameWordsV2Row(nameWordsV2Index, ci, compPrices[ci].product_name);
                    if (ci > 0 && (ci & 4095) === 0) {
                        await new Promise((r) => setImmediate(r));
                    }
                }
                finalizeNameWordsV2Index(nameWordsV2Index);
            }
            if (mode === 'all' || mode === 'name') {
                const cn = compPrices.length;
                compNormNames = new Array(cn);
                for (let ci = 0; ci < cn; ci += 1) {
                    if ((ci & 4095) === 0 && cancelledJobs.has(jobId)) {
                        await completeCancellation(compPos, productStart);
                        return { matches: [], count: totalMatchesSaved };
                    }
                    compNormNames[ci] = normalizeText(compPrices[ci].product_name);
                    if (ci > 0 && (ci & 4095) === 0) {
                        await new Promise((r) => setImmediate(r));
                    }
                }
                nameMatchIndex = buildNameMatchIndex(compNormNames);
            }

            await phaseEnd({
                normNameRows: compNormNames ? compNormNames.length : 0,
                nameWordRows: nameWordsIndex
                    ? nameWordsIndex.tokenLists.length
                    : nameWordsV2Index
                        ? nameWordsV2Index.n
                        : 0,
                nameLenBuckets: nameMatchIndex && nameMatchIndex.byLen ? nameMatchIndex.byLen.size : 0,
                skuMap:
                    mode === 'all' || mode === 'sku'
                        ? 'strict'
                        : mode === 'sku_norm'
                            ? 'norm_first'
                            : mode === 'sku_best'
                                ? 'norm_best'
                                : mode === 'sku_v2'
                                    ? 'sku_v2'
                                : mode === 'name_words' || mode === 'name_words_v2'
                                    ? mode
                                    : 'none'
            });

            const foundSkuAtComp = foundSku;
            const foundNameAtComp = foundName;
            await phaseStart(`c${compId}_match`, `Конкурент ${compId}: сопоставление`, {
                compId,
                productsToScan: myProducts.length - productStart
            });

            const confirmedSkus = new Set();
            const confirmedSkusNorm = new Set();
            const confirmedNames = new Set();
            try {
                const [confRows] = await db.query(
                    `SELECT my_sku, my_product_name
                     FROM product_matches
                     WHERE my_site_id = ? AND competitor_site_id = ? AND status = 'confirmed'`,
                    [mySiteId, compId]
                );
                for (const row of confRows || []) {
                    const s = String(row.my_sku || '').trim();
                    if (s) confirmedSkus.add(s);
                    const sn = normalizeSkuForMatch(s);
                    if (sn) confirmedSkusNorm.add(sn);
                    const n = String(row.my_product_name || '').trim();
                    if (n) confirmedNames.add(n);
                }
            } catch (_) {}
            function productHasConfirmedMatch(prod) {
                const s = String(prod?.sku || '').trim();
                if (s && (confirmedSkus.has(s) || confirmedSkusNorm.has(normalizeSkuForMatch(s)))) return true;
                const n = String(prod?.name || '').trim();
                return Boolean(n && confirmedNames.has(n));
            }

            let batchProcessedForCompetitor = 0;
            let lastProgressDbMs = 0;
            let lastProgressProcessed = -1;
            const PROGRESS_DB_MIN_MS = 2000;
            const PROGRESS_DB_EVERY_N = 500;
            async function tickMatchProgress(pIdx, force) {
                const now = Date.now();
                const sinceLast = processed - lastProgressProcessed;
                const due =
                    force ||
                    lastProgressProcessed < 0 ||
                    sinceLast >= PROGRESS_DB_EVERY_N ||
                    now - lastProgressDbMs >= PROGRESS_DB_MIN_MS;
                if (!due) return;
                lastProgressProcessed = processed;
                lastProgressDbMs = now;
                await updateJob(jobId, {
                    processed: resumeProcessedBase + processed,
                    found_sku: foundSku,
                    found_name: foundName,
                    message: `Сопоставление: пар товар×конкурент ${resumeProcessedBase + processed} из ${resumeProcessedBase + totalSteps}`,
                    checkpoint_comp_index: compPos,
                    checkpoint_product_index: pIdx
                });
            }
            for (let pIdx = productStart; pIdx < myProducts.length; pIdx += 1) {
                const myProd = myProducts[pIdx];
                if (cancelledJobs.has(jobId)) {
                    await completeCancellation(compPos, pIdx);
                    return { matches: [], count: totalMatchesSaved };
                }
                if (exclusionSet.has(`${compId}:${myProd.id}`)) {
                    if (cancelledJobs.has(jobId)) {
                        await completeCancellation(compPos, pIdx);
                        return { matches: [], count: totalMatchesSaved };
                    }
                    processed += 1;
                    batchProcessedForCompetitor += 1;
                    loopCounter += 1;
                    // Пропуск (отклонено / архив): без sleep и без UPDATE/лога на каждый батч.
                    if ((loopCounter & 255) === 0) {
                        if (await bailIfCancelled(compPos, pIdx)) return { matches: [], count: totalMatchesSaved };
                        await new Promise((resolve) => setImmediate(resolve));
                        await tickMatchProgress(pIdx, false);
                    }
                    continue;
                }
                // Уже подтверждена пара с этим конкурентом — не предлагать вторую (в т.ч. «6 каналов» ↔ «8 каналов»).
                if (productHasConfirmedMatch(myProd)) {
                    processed += 1;
                    batchProcessedForCompetitor += 1;
                    loopCounter += 1;
                    if ((loopCounter & 255) === 0) {
                        if (await bailIfCancelled(compPos, pIdx)) return { matches: [], count: totalMatchesSaved };
                        await new Promise((resolve) => setImmediate(resolve));
                        await tickMatchProgress(pIdx, false);
                    }
                    continue;
                }
                await tickMatchProgress(pIdx, false);
                let bestMatch = null;
                let bestScore = 0;
                let matchType = 'none';
                let matchDetails = null;

                const normMySkuStrict = strictSkuKey(myProd.sku);
                const normMySkuNorm = normalizeSkuForMatch(myProd.sku);
                const normMyName = normalizeText(myProd.name);

                if (!NAME_MODES.has(mode)) {
                    let skuMatch = null;
                    if (mode === 'all' || mode === 'sku') {
                        if (normMySkuStrict && skuLookupStrict) skuMatch = skuLookupStrict.get(normMySkuStrict) || null;
                    } else if (mode === 'sku_norm') {
                        if (normMySkuNorm && skuLookupNormFirst) skuMatch = skuLookupNormFirst.get(normMySkuNorm) || null;
                    } else if (mode === 'sku_best') {
                        if (normMySkuNorm && skuLookupNormBest) skuMatch = skuLookupNormBest.get(normMySkuNorm) || null;
                    }
                    if (skuMatch) {
                        bestMatch = skuMatch;
                        bestScore = 1.0;
                        matchType = 'sku';
                    }
                    if (mode === 'sku_v2' && skuV2Index) {
                        const skuLevels = collectSkuV2Candidates(skuV2Index, myProd.sku, myProd.name);
                        if (skuLevels.length) {
                            const myTokens = tokenizeV2(myProd.name);
                            const myWeights = myTokens.length ? nameWordsV2Weights(nameWordsV2Index, myTokens) : null;
                            const nameScoreOf = (i) =>
                                myTokens.length
                                    ? scoreNameWordsV2(
                                          myTokens,
                                          myWeights,
                                          nameWordsV2Index.tokenLists[i] || [],
                                          nameWordsV2Index.weightLists[i] || [],
                                          0,
                                          null,
                                          false,
                                          true
                                      )
                                    : { score: 0 };
                            const pick = pickSkuV2(skuLevels, nameScoreOf, NAME_WORDS_V2_TOP_N);
                            if (pick) {
                                const bi = pick.best.i;
                                bestMatch = compPrices[bi];
                                bestScore = SKU_V2_LEVEL_SCORE[pick.best.level] || 0.9;
                                matchType = 'sku';
                                const ex = myTokens.length
                                    ? scoreNameWordsV2(
                                          myTokens,
                                          myWeights,
                                          nameWordsV2Index.tokenLists[bi] || [],
                                          nameWordsV2Index.weightLists[bi] || [],
                                          0,
                                          null,
                                          true,
                                          true
                                      )
                                    : {};
                                matchDetails = {
                                    v: 2,
                                    kind: 'sku',
                                    sku_how: pick.best.level,
                                    name_score: Math.round(pick.best.name * 1000) / 1000,
                                    name_doubt: pick.nameDoubt,
                                    same_sku_cards: pick.sameSkuCards,
                                    matched: ex.matched || [],
                                    miss_my: ex.missMy || [],
                                    miss_comp: ex.missComp || [],
                                    ambiguous: pick.ambiguous,
                                    cands: pick.cands.map((c) => {
                                        const p = compPrices[c.i];
                                        return {
                                            name: p.product_name,
                                            sku: p.sku || null,
                                            page_id: p.page_id || null,
                                            score: Math.round(c.name * 1000) / 1000,
                                            how: c.level,
                                            url: p.url || null,
                                            price: p.price != null ? Number(p.price) : null,
                                            currency: p.currency || null,
                                        };
                                    }),
                                };
                            }
                        }
                    }
                }

                if ((mode === 'all' || mode === 'name') && matchType !== 'sku' && normMyName.length > 3 && compNormNames) {
                    // Exact hit без скана прайса.
                    if (nameMatchIndex && nameMatchIndex.exact.has(normMyName)) {
                        const ei = nameMatchIndex.exact.get(normMyName);
                        bestMatch = compPrices[ei];
                        bestScore = 1;
                        matchType = 'name';
                    } else {
                        const candIdx = nameMatchIndex
                            ? collectNameLenCandidateIndices(nameMatchIndex, normMyName.length, threshold)
                            : null;
                        const nCand = candIdx ? candIdx.length : compNormNames.length;
                        for (let ci = 0; ci < nCand; ci += 1) {
                            const ni = candIdx ? candIdx[ci] : ci;
                            if ((ci & 255) === 0) {
                                if (cancelledJobs.has(jobId)) {
                                    await completeCancellation(compPos, pIdx);
                                    return { matches: [], count: totalMatchesSaved };
                                }
                            }
                            if ((ci & 2047) === 0) {
                                await new Promise((r) => setImmediate(r));
                                const now = Date.now();
                                if (now - lastNameInnerHeartbeatMs >= NAME_MATCH_INNER_HEARTBEAT_MS) {
                                    lastNameInnerHeartbeatMs = now;
                                    await addJobLog(
                                        jobId,
                                        `По названию: товар ${pIdx + 1}/${myProducts.length}, кандидатов ${ci}/${nCand} (конк. ${compId})`
                                    );
                                    await updateJob(
                                        jobId,
                                        withRunningCounters({
                                            message: `Сопоставление по названию: товар ${pIdx + 1}/${myProducts.length}, кандидатов ${ci}/${nCand}`
                                        })
                                    );
                                }
                            }
                            const normCompName = compNormNames[ni];
                            if (!normCompName || normCompName.length < 3) continue;
                            const score = nameSimilarityThresholded(
                                normMyName,
                                normCompName,
                                threshold,
                                bestScore
                            );
                            if (score >= threshold && score > bestScore) {
                                bestMatch = compPrices[ni];
                                bestScore = score;
                                matchType = 'name';
                                if (score >= 1) break;
                            }
                        }
                    }
                }

                if (mode === 'name_words' && nameWordsIndex && normMyName.length > 3) {
                    const myTokens = tokenizeNameWords(myProd.name);
                    if (myTokens.length) {
                        const cands = collectNameWordCandidates(nameWordsIndex, myTokens);
                        const nCand = cands.length;
                        for (let ci = 0; ci < nCand; ci += 1) {
                            if ((ci & 31) === 0 && cancelledJobs.has(jobId)) {
                                await completeCancellation(compPos, pIdx);
                                return { matches: [], count: totalMatchesSaved };
                            }
                            if (ci > 0 && (ci & 511) === 0) {
                                await new Promise((r) => setImmediate(r));
                                const now = Date.now();
                                if (now - lastNameInnerHeartbeatMs >= NAME_MATCH_INNER_HEARTBEAT_MS) {
                                    lastNameInnerHeartbeatMs = now;
                                    await addJobLog(
                                        jobId,
                                        `По словам: товар ${pIdx + 1}/${myProducts.length}, кандидатов ${ci}/${nCand} (конк. ${compId})`
                                    );
                                    await updateJob(
                                        jobId,
                                        withRunningCounters({
                                            message: `Сопоставление по словам: товар ${pIdx + 1}/${myProducts.length}, кандидатов ${ci}/${nCand}`
                                        })
                                    );
                                }
                            }
                            const ni = cands[ci];
                            const compTokens = nameWordsIndex.tokenLists[ni];
                            if (!compTokens || compTokens.length < 1) continue;
                            const score = nameWordsSimilarity(myTokens, compTokens, threshold, bestScore);
                            if (score >= threshold && score > bestScore) {
                                bestMatch = compPrices[ni];
                                bestScore = score;
                                matchType = 'name';
                                if (score >= 0.999) break;
                            }
                        }
                    }
                }

                if (mode === 'name_words_v2' && nameWordsV2Index && normMyName.length > 3) {
                    const myTokens = tokenizeV2(myProd.name);
                    if (myTokens.length) {
                        const myWeights = nameWordsV2Weights(nameWordsV2Index, myTokens);
                        const cands = collectNameWordsV2Candidates(
                            nameWordsV2Index,
                            myTokens,
                            myWeights,
                            threshold,
                            nameWordsV2Learned
                        );
                        const nCand = cands.length;
                        const top = [];
                        for (let ci = 0; ci < nCand; ci += 1) {
                            if ((ci & 31) === 0 && cancelledJobs.has(jobId)) {
                                await completeCancellation(compPos, pIdx);
                                return { matches: [], count: totalMatchesSaved };
                            }
                            if (ci > 0 && (ci & 511) === 0) {
                                await new Promise((r) => setImmediate(r));
                                const now = Date.now();
                                if (now - lastNameInnerHeartbeatMs >= NAME_MATCH_INNER_HEARTBEAT_MS) {
                                    lastNameInnerHeartbeatMs = now;
                                    await addJobLog(
                                        jobId,
                                        `По словам v2: товар ${pIdx + 1}/${myProducts.length}, кандидатов ${ci}/${nCand} (конк. ${compId})`
                                    );
                                    await updateJob(
                                        jobId,
                                        withRunningCounters({
                                            message: `Сопоставление по словам v2: товар ${pIdx + 1}/${myProducts.length}, кандидатов ${ci}/${nCand}`
                                        })
                                    );
                                }
                            }
                            const ni = cands[ci];
                            const compTokens = nameWordsV2Index.tokenLists[ni];
                            if (!compTokens || !compTokens.length) continue;
                            const res = scoreNameWordsV2(
                                myTokens,
                                myWeights,
                                compTokens,
                                nameWordsV2Index.weightLists[ni],
                                threshold,
                                nameWordsV2Learned
                            );
                            if (res.reject || res.score < threshold) continue;
                            pushTopCandidate(top, { ni, score: res.score }, compPrices);
                        }
                        reorderTopBySku(top, compPrices, myProd.sku);
                        const best = top[0] || null;
                        const second = top[1] || null;
                        if (best) {
                            bestMatch = compPrices[best.ni];
                            bestScore = Math.min(1, best.score);
                            matchType = 'name';
                            const ambiguous = Boolean(second && best.score - second.score < AMBIGUOUS_DELTA);
                            const ex = scoreNameWordsV2(
                                myTokens,
                                myWeights,
                                nameWordsV2Index.tokenLists[best.ni],
                                nameWordsV2Index.weightLists[best.ni],
                                0,
                                nameWordsV2Learned,
                                true
                            );
                            matchDetails = {
                                v: 2,
                                matched: ex.matched || [],
                                miss_my: ex.missMy || [],
                                miss_comp: ex.missComp || [],
                                ambiguous,
                                cands: top.slice(1).map((c) => {
                                    const p = compPrices[c.ni];
                                    return {
                                        name: p.product_name,
                                        sku: p.sku || null,
                                        page_id: p.page_id || null,
                                        score: Math.round(c.score * 1000) / 1000,
                                        url: p.url || null,
                                        price: p.price != null ? Number(p.price) : null,
                                        currency: p.currency || null,
                                    };
                                }),
                            };
                        }
                    }
                }

                if (bestMatch) {
                    pendingMatches.push({
                        my_product_id: myProd.id,
                        my_sku: myProd.sku,
                        my_name: myProd.name,
                        comp_sku: bestMatch.sku,
                        comp_name: bestMatch.product_name,
                        comp_page_id: bestMatch.page_id || null,
                        comp_url: bestMatch.url || null,
                        comp_project_id: compId,
                        match_type: matchType,
                        matching_mode: mode,
                        confidence: bestScore,
                        details: { ...(matchDetails || {}), sync_script: getMatchesMatchMeta(), selected: {
                            name: bestMatch.product_name, sku: bestMatch.sku || null,
                            page_id: bestMatch.page_id || null, url: bestMatch.url || null
                        } }
                    });
                    if (matchType === 'sku') foundSku += 1;
                    if (matchType === 'name') foundName += 1;
                    const logKind =
                        (mode === 'name_words' || mode === 'name_words_v2') && matchType === 'name'
                            ? mode + (matchDetails && matchDetails.ambiguous ? ', спорно' : '')
                            : mode === 'sku_v2' && matchDetails
                                ? `sku_v2: ${matchDetails.sku_how}${matchDetails.ambiguous ? ', спорно' : ''}${matchDetails.name_doubt ? ', названия расходятся' : ''}`
                                : matchType;
                    jobLogBuffer.push(`${myProd.sku || myProd.name} -> ${bestMatch.sku || bestMatch.product_name} (${logKind})`);
                    if (jobLogBuffer.length >= 50) await flushJobLogs();
                    if (await bailIfCancelled(compPos, pIdx)) return { matches: [], count: totalMatchesSaved };
                    if (pendingMatches.length >= saveChunkSize) {
                        await flushPendingMatches();
                        if (await bailIfCancelled(compPos, pIdx)) return { matches: [], count: totalMatchesSaved };
                    }
                } else if (!productHasConfirmedMatch(myProd) && Number.isFinite(Number(myProd.id))) {
                    // Мисс остаётся в очереди «Не нашли пару», но в exclusionSet не кладётся:
                    // следующий прогон сравнивает товар снова. Пропуск — только rejected и архив.
                    queueNoMatch(compId, Number(myProd.id));
                    if (pendingNoMatchQueue.length >= NO_MATCH_FLUSH_EVERY) {
                        await flushPendingNoMatches();
                        if (await bailIfCancelled(compPos, pIdx)) return { matches: [], count: totalMatchesSaved };
                    }
                }

                processed += 1;
                batchProcessedForCompetitor += 1;
                const hbNow = Date.now();
                if (hbNow - lastProgressLogMs >= 60000) {
                    lastProgressLogMs = hbNow;
                    await addJobLog(
                        jobId,
                        `Прогресс пар: ${resumeProcessedBase + processed}/${resumeProcessedBase + totalSteps} (конк. ${compId})`
                    );
                }
                loopCounter += 1;

                // Важно: регулярно освобождаем event loop, чтобы API не "зависал"
                // во время долгого сопоставления на больших объемах данных.
                if (loopCounter % safeMicroPauseEvery === 0) {
                    if (await bailIfCancelled(compPos, pIdx)) return { matches: [], count: totalMatchesSaved };
                    if (safeMicroPauseMs > 0) {
                        await sleep(safeMicroPauseMs);
                    }
                    await new Promise((resolve) => setImmediate(resolve));
                }

                if (batchProcessedForCompetitor % safeBatchSize === 0) {
                    await flushPendingMatches();
                    await flushPendingNoMatches();
                    if (await bailIfCancelled(compPos, pIdx)) return { matches: [], count: totalMatchesSaved };
                    await tickMatchProgress(pIdx, true);
                    // Лог батча не чаще раза в ~10 батчей — иначе INSERT логов тормозит как UPDATE статуса.
                    if (batchProcessedForCompetitor % (safeBatchSize * 10) === 0) {
                        await addJobLog(
                            jobId,
                            `Батч: ${batchProcessedForCompetitor} по конкуренту ${compId}, пар ${resumeProcessedBase + processed}/${resumeProcessedBase + totalSteps}`
                        );
                    }
                    if (safeBatchPauseMs > 0) {
                        const stopSleep = await sleepInterruptible(safeBatchPauseMs, () =>
                            cancelledJobs.has(jobId)
                        );
                        if (stopSleep && (await bailIfCancelled(compPos, pIdx))) {
                            return { matches: [], count: totalMatchesSaved };
                        }
                    }
                }
            }
            await flushPendingNoMatches();
            await phaseEnd({
                productsScanned: batchProcessedForCompetitor,
                newMatchesSku: foundSku - foundSkuAtComp,
                newMatchesName: foundName - foundNameAtComp
            });
        }

        await phaseStart('finalize', 'Сохранение результатов в БД', {});
        await updateJob(
            jobId,
            withRunningCounters({ message: 'Сохранение результатов...', processed: resumeProcessedBase + totalSteps })
        );
        await flushPendingMatches();
        await flushPendingNoMatches();
        await phaseEnd({ totalMatchesSaved });
        await flushJobLogs();
        await updateJob(jobId, {
            status: 'completed',
            processed: resumeProcessedBase + totalSteps,
            checkpoint_comp_index: competitorIds.length,
            checkpoint_product_index: myProducts.length,
            found: totalMatchesSaved,
            found_sku: foundSku,
            found_name: foundName,
            phases_json: JSON.stringify(jobPhases),
            message: `Готово. Новых записей в «Совпадениях»: ${totalMatchesSaved}`,
            finished_at: new Date()
        });
        await addJobLog(jobId, `Готово. Новых записей в «Совпадениях»: ${totalMatchesSaved}`);

        return { matches: [], count: totalMatchesSaved };
    }

    // 1. Получить список моих сайтов
    router.get('/my-sites', async (req, res) => {
        try {
            const [rows] = await db.query('SELECT id, name, domain FROM my_sites ORDER BY name');
            res.json(rows);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // 1.1 Список моих товаров для выбора перед сопоставлением
    router.get('/my-products', async (req, res) => {
        const { my_site_id, search = '', limit = 50, offset = 0 } = req.query;
        if (!my_site_id) return res.status(400).json({ error: 'my_site_id required' });
        try {
            const l = Math.max(1, Math.min(parseInt(limit, 10) || 50, 200));
            const o = Math.max(0, parseInt(offset, 10) || 0);
            const hasSearch = String(search || '').trim().length > 0;
            const val = `%${String(search || '').trim()}%`;

            let q =
                'SELECT id, source_id, sku, name, price, currency, updated_at FROM my_products WHERE site_id = ? AND is_active = 1';
            let qc = 'SELECT COUNT(*) AS total FROM my_products WHERE site_id = ? AND is_active = 1';
            const p = [my_site_id];
            const pc = [my_site_id];

            if (hasSearch) {
                q += ' AND (sku LIKE ? OR name LIKE ? OR source_id LIKE ?)';
                qc += ' AND (sku LIKE ? OR name LIKE ? OR source_id LIKE ?)';
                p.push(val, val, val);
                pc.push(val, val, val);
            }
            q += ' ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?';
            p.push(l, o);

            const [rows] = await db.query(q, p);
            const [count] = await db.query(qc, pc);
            return res.json({ data: rows, total: count[0].total, limit: l, offset: o });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    // 2. Получить список проектов (конкурентов)
    router.get('/competitors', async (req, res) => {
        try {
            const [rows] = await db.query('SELECT id, name, domain FROM projects ORDER BY name');
            res.json(rows);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // 3. Запуск умного сопоставления в фоне
    router.post('/start-matching', async (req, res) => {
        let { mySiteId, competitorIds, threshold = 0.85, mode = 'sku', productIds = null, productSearch = '', batchSize = 200, batchPauseMs = 0, microPauseMs = 0, microPauseEvery = 20, resumeMode = false } = req.body;
        mode = sanitizeMatchingMode(mode);
        if (mode === 'name_words') threshold = NAME_WORDS_THRESHOLD;
        if (mode === 'name_words_v2') threshold = NAME_WORDS_V2_THRESHOLD;
        if (!mySiteId || !competitorIds || competitorIds.length === 0) {
            return res.status(400).json({ error: 'Не выбраны сайты' });
        }
        const running = await getFreshRunningJob(mySiteId, 600, { reapOrphans: true });
        if (running) {
            return res.status(409).json({ error: 'Сопоставление уже выполняется' });
        }
        const payloadForReplay = JSON.stringify({
            mySiteId,
            competitorIds,
            threshold,
            mode,
            productIds,
            productSearch,
            batchSize,
            batchPauseMs,
            microPauseMs,
            microPauseEvery,
            resumeMode
        });
        const [ins] = await db.query(
            'INSERT INTO matching_jobs (my_site_id, status, message, params_json, checkpoint_comp_index, checkpoint_product_index, processed, total, found, found_sku, found_name, started_at) VALUES (?, "running", "Запуск...", ?, 0, 0, 0, 0, 0, 0, 0, NOW())',
            [mySiteId, payloadForReplay]
        );
        const jobId = ins.insertId;
        await addJobLog(jobId, 'Задача создана');

        await recordMatchingStartActivity(req, {
            jobId,
            mySiteId,
            mode,
            productSearch,
            productIds,
            competitorIds,
            threshold,
            replayFromId: null,
        });

        activeMatchingJobs.add(Number(jobId));
        executeMatching({ jobId, mySiteId, competitorIds, threshold, mode, productIds, productSearch, batchSize, batchPauseMs, microPauseMs, microPauseEvery, resumeMode, startCompIndex: 0, startProductIndex: 0 }).catch(async (e) => {
            await updateJob(jobId, {
                status: 'failed',
                message: `Ошибка: ${e.message}`,
                finished_at: new Date()
            });
            await addJobLog(jobId, `Ошибка: ${e.message}`);
        });

        return res.json({ success: true, started: true, jobId });
    });

    router.post('/retry-last', async (req, res) => {
        const {
            mySiteId,
            competitorIds = [],
            mode = 'sku',
            productSearch = '',
            batchSize = 200,
            batchPauseMs = 0,
            microPauseMs = 0,
            microPauseEvery = 20
        } = req.body;
        if (!mySiteId) return res.status(400).json({ error: 'mySiteId required' });

        const running = await getFreshRunningJob(mySiteId, 600, { reapOrphans: true });
        if (running) return res.status(409).json({ error: 'Уже есть активная задача' });

        // Сначала пытаемся продолжить именно прерванную/упавшую задачу.
        // Это важно, чтобы случайный маленький тестовый completed-job не перебивал большой прогон.
        let [prevRows] = await db.query(
            'SELECT * FROM matching_jobs WHERE my_site_id = ? AND status IN ("failed","cancelled") ORDER BY id DESC LIMIT 1',
            [mySiteId]
        );
        // Фолбэк: если прерванных нет, берем последнюю завершенную.
        if (!prevRows.length) {
            [prevRows] = await db.query(
                'SELECT * FROM matching_jobs WHERE my_site_id = ? AND status = "completed" ORDER BY id DESC LIMIT 1',
                [mySiteId]
            );
        }
        if (!prevRows.length) return res.status(404).json({ error: 'Нет предыдущей задачи для повтора' });

        let payload = {};
        try {
            payload = prevRows[0].params_json ? JSON.parse(prevRows[0].params_json) : {};
        } catch (_) {
            payload = {};
        }
        if (!payload.competitorIds || !Array.isArray(payload.competitorIds) || payload.competitorIds.length === 0) {
            if (Array.isArray(competitorIds) && competitorIds.length > 0) {
                payload.competitorIds = competitorIds.map((x) => parseInt(x, 10)).filter(Number.isFinite);
            } else {
                return res.status(400).json({ error: 'В предыдущей задаче нет competitorIds. Выберите конкурентов и попробуйте снова.' });
            }
        }
        // Всегда даем возможность переопределить параметры из UI при нажатии "Продолжить"
        payload.mode = sanitizeMatchingMode(mode || payload.mode || 'sku');
        payload.productSearch = typeof productSearch === 'string' ? productSearch : (payload.productSearch || '');
        payload.batchSize = parseInt(batchSize, 10) || payload.batchSize || 200;
        payload.batchPauseMs = parseInt(batchPauseMs, 10) || payload.batchPauseMs || 1000;
        payload.microPauseMs = parseInt(microPauseMs, 10) || payload.microPauseMs || 20;
        payload.microPauseEvery = parseInt(microPauseEvery, 10) || payload.microPauseEvery || 20;
        payload.mySiteId = parseInt(mySiteId, 10);
        payload.resumeMode = true;
        payload.startCompIndex = parseInt(prevRows[0].checkpoint_comp_index, 10) || 0;
        payload.startProductIndex = parseInt(prevRows[0].checkpoint_product_index, 10) || 0;

        const replayParams = JSON.stringify(payload);
        const prevJob = prevRows[0];
        const seedSkuPrev = Math.max(0, Math.floor(Number(prevJob.found_sku) || 0));
        const seedNamePrev = Math.max(0, Math.floor(Number(prevJob.found_name) || 0));
        const seedFoundPrev = Math.max(0, Math.floor(Number(prevJob.found) || 0));
        const [ins] = await db.query(
            'INSERT INTO matching_jobs (my_site_id, status, message, params_json, checkpoint_comp_index, checkpoint_product_index, processed, total, found, found_sku, found_name, started_at) VALUES (?, "running", "Повтор предыдущей задачи...", ?, ?, ?, 0, 0, ?, ?, ?, NOW())',
            [
                mySiteId,
                replayParams,
                payload.startCompIndex,
                payload.startProductIndex,
                seedFoundPrev || seedSkuPrev + seedNamePrev,
                seedSkuPrev,
                seedNamePrev
            ]
        );
        const jobId = ins.insertId;
        await addJobLog(jobId, `Создан повтор задачи #${prevRows[0].id} в режиме продолжения`);
        if (seedSkuPrev > 0 || seedNamePrev > 0) {
            await addJobLog(
                jobId,
                `В эту задачу перенесены счётчики с #${prevRows[0].id}: по SKU ${seedSkuPrev}, по названию ${seedNamePrev}`
            );
        }

        await recordMatchingStartActivity(req, {
            jobId,
            mySiteId: payload.mySiteId,
            mode: payload.mode,
            productSearch: payload.productSearch,
            productIds: payload.productIds,
            competitorIds: payload.competitorIds,
            threshold: payload.threshold,
            replayFromId: prevRows[0].id,
        });

        activeMatchingJobs.add(jobId);
        executeMatching({
            jobId,
            ...payload,
            seedFoundSku: seedSkuPrev,
            seedFoundName: seedNamePrev,
            resumeProcessedBaseHint: prevJob.processed
        }).catch(async (e) => {
            await updateJob(jobId, {
                status: 'failed',
                message: `Ошибка: ${e.message}`,
                finished_at: new Date()
            });
            await addJobLog(jobId, `Ошибка: ${e.message}`);
        });

        return res.json({ success: true, started: true, jobId, replayFrom: prevRows[0].id });
    });

    router.post('/stop', async (req, res) => {
        const { mySiteId } = req.body;
        if (!mySiteId) return res.status(400).json({ error: 'mySiteId required' });
        let [jobs] = await db.query(
            `SELECT id, status, message FROM matching_jobs
             WHERE my_site_id = ? AND status = "running"
             ORDER BY id DESC LIMIT 1`,
            [mySiteId]
        );
        // Зомби: orphan-cancel в БД, но логи ещё пишутся после finished_at — Stop должен сработать.
        // Обычное «Остановлено пользователем» без логов после finished_at — не зомби.
        if (!jobs.length) {
            const [zombies] = await db.query(
                `SELECT j.id, j.status, j.message
                 FROM matching_jobs j
                 WHERE j.my_site_id = ?
                   AND j.status IN ('cancelled', 'failed')
                   AND j.finished_at IS NOT NULL
                   AND EXISTS (
                     SELECT 1 FROM matching_job_logs l
                     WHERE l.job_id = j.id
                       AND l.created_at > DATE_ADD(j.finished_at, INTERVAL 2 SECOND)
                       AND l.created_at >= DATE_SUB(NOW(), INTERVAL 3 MINUTE)
                   )
                 ORDER BY j.id DESC
                 LIMIT 1`,
                [mySiteId]
            );
            jobs = zombies;
        }
        if (!jobs.length) return res.status(404).json({ error: 'Активная задача не найдена' });
        const jobId = jobs[0].id;
        cancelledJobs.add(jobId);
        await addJobLog(jobId, 'Запрошена остановка задачи');
        if (String(jobs[0].status) === 'running') {
            await updateJob(jobId, { message: 'Остановка задачи...' });
        } else {
            await addJobLog(jobId, 'Остановка зомби-задачи (в БД уже не running — ждём выход воркера)');
        }
        if (!activeMatchingJobs.has(jobId)) {
            // Воркер в другом процессе: статус уже не running — только сигнал в лог; он выйдет по проверке БД.
            if (String(jobs[0].status) === 'running') {
                await forceFinishOrphanJob(
                    jobId,
                    'Остановлено: воркер уже не работал (рестарт Node или сбой)'
                );
            }
            return res.json({ success: true, jobId, forced: true });
        }
        return res.json({ success: true, jobId });
    });

    // Для обратной совместимости старого фронта
    router.post('/find-matches', async (req, res) => {
        try {
            const result = await executeMatching(req.body);
            res.json({ success: true, ...result });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    router.get('/status', async (req, res) => {
        const { my_site_id } = req.query;
        if (!my_site_id) return res.status(400).json({ error: 'my_site_id required' });
        // Только чтение: опрос статуса не должен cancel'ить running (локальный Node на общей БД).
        try {
            const [jobs] = await db.query(
                `SELECT mj.*,
                        (SELECT MIN(l.created_at) FROM matching_job_logs l WHERE l.job_id = mj.id) AS job_first_log_at
                 FROM matching_jobs mj
                 WHERE mj.my_site_id = ?
                 ORDER BY mj.id DESC
                 LIMIT 1`,
                [my_site_id]
            );
            if (!jobs.length) {
                return res.json({
                    active: false,
                    done: false,
                    processed: 0,
                    total: 0,
                    found: 0,
                    foundSku: 0,
                    foundName: 0,
                    dbFoundSku: 0,
                    dbFoundName: 0,
                    dbMatchCountsAvailable: false,
                    phases: [],
                    logs: [],
                    message: 'Нет задач',
                    startedAt: null,
                    finishedAt: null,
                    stopPending: false,
                    match_script: getMatchesMatchMeta()
                });
            }
            const job = jobs[0];
            const numJobInt = (v) => {
                const n = Number(v);
                return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
            };
            let phases = [];
            try {
                phases = job.phases_json ? JSON.parse(job.phases_json) : [];
                if (!Array.isArray(phases)) phases = [];
            } catch (_) {
                phases = [];
            }
            const [logs] = await db.query(
                'SELECT message, created_at FROM matching_job_logs WHERE job_id = ? ORDER BY id DESC LIMIT 20',
                [job.id]
            );
            const startedFromPhase =
                phases[0] && phases[0].startedAt ? isoFromDbDate(phases[0].startedAt) : null;
            const startedAtResolved =
                isoFromDbDate(job.started_at) ||
                isoFromDbDate(job.job_first_log_at) ||
                startedFromPhase;
            const jobMsg = String(job.message || '');
            let lastLogAt = null;
            let lastLogAgeSec = null;
            try {
                const [[logMax]] = await db.query(
                    'SELECT MAX(created_at) AS max_at FROM matching_job_logs WHERE job_id = ?',
                    [job.id]
                );
                lastLogAt = isoFromDbDate(logMax && logMax.max_at);
                if (logMax && logMax.max_at) {
                    const [[age]] = await db.query(
                        'SELECT TIMESTAMPDIFF(SECOND, ?, NOW()) AS age_sec',
                        [logMax.max_at]
                    );
                    lastLogAgeSec = Number(age && age.age_sec);
                    if (!Number.isFinite(lastLogAgeSec)) lastLogAgeSec = null;
                }
            } catch (_) {}
            // Зомби = отмена/сбой в БД, но логи продолжают писаться ПОСЛЕ finished_at.
            // Не путать с нормальным «Остановлено пользователем»: последняя строка лога
            // свежая, но воркер уже вышел — иначе UI держит active и «выполняется…».
            let logsAfterFinish = false;
            try {
                if (job.finished_at && lastLogAt) {
                    const finMs = new Date(job.finished_at).getTime();
                    const logMs = Date.parse(lastLogAt);
                    if (Number.isFinite(finMs) && Number.isFinite(logMs)) {
                        logsAfterFinish = logMs > finMs + 1500;
                    }
                }
            } catch (_) {
                logsAfterFinish = false;
            }
            const zombieLive =
                (job.status === 'cancelled' || job.status === 'failed') &&
                logsAfterFinish &&
                lastLogAgeSec != null &&
                Number.isFinite(lastLogAgeSec) &&
                lastLogAgeSec <= 90;
            const active = job.status === 'running' || zombieLive;
            const stopPending =
                (job.status === 'running' || zombieLive) && /Остановка\s+задачи/i.test(jobMsg);
            /** Сколько строк уже лежит в «Совпадениях» по конкурентам из params_json (не путать со счётчиками самой задачи). */
            let dbFoundSku = 0;
            let dbFoundName = 0;
            let dbMatchCountsAvailable = false;
            try {
                let payload = {};
                try {
                    payload = job.params_json ? JSON.parse(job.params_json) : {};
                } catch (_) {
                    payload = {};
                }
                const compIds = (Array.isArray(payload.competitorIds) ? payload.competitorIds : [])
                    .map((x) => parseInt(String(x).trim(), 10))
                    .filter((n) => Number.isFinite(n) && n > 0);
                if (compIds.length && my_site_id) {
                    const ph = compIds.map(() => '?').join(',');
                    const [[aggRow]] = await db.query(
                        `SELECT
                            COALESCE(SUM(CASE
                                WHEN (
                                    LOWER(TRIM(COALESCE(pm.match_type, ''))) = 'sku'
                                    OR (TRIM(COALESCE(pm.match_type, '')) = '' AND COALESCE(pm.confidence_score, 0) >= 0.9995)
                                ) THEN 1 ELSE 0 END), 0) AS db_sku,
                            COALESCE(SUM(CASE
                                WHEN (
                                    LOWER(TRIM(COALESCE(pm.match_type, ''))) = 'name'
                                    OR (TRIM(COALESCE(pm.match_type, '')) = '' AND COALESCE(pm.confidence_score, 0) < 0.9995)
                                ) THEN 1 ELSE 0 END), 0) AS db_name
                         FROM product_matches pm
                         WHERE pm.my_site_id = ?
                           AND pm.competitor_site_id IN (${ph})
                           AND (pm.status IS NULL OR TRIM(COALESCE(pm.status, '')) = '' OR pm.status IN ('pending', 'confirmed'))`,
                        [my_site_id, ...compIds]
                    );
                    dbFoundSku = numJobInt(aggRow?.db_sku);
                    dbFoundName = numJobInt(aggRow?.db_name);
                    dbMatchCountsAvailable = true;
                }
            } catch (eDb) {
                console.error('[matches] GET /status db counts:', eDb && eDb.message ? eDb.message : eDb);
            }
            return res.json({
                id: job.id,
                active,
                zombie: zombieLive,
                done:
                    !active &&
                    (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'),
                status: job.status,
                processed: job.processed || 0,
                total: job.total || 0,
                found: job.found || 0,
                foundSku: numJobInt(job.found_sku != null ? job.found_sku : job.foundSku),
                foundName: numJobInt(job.found_name != null ? job.found_name : job.foundName),
                dbFoundSku,
                dbFoundName,
                dbMatchCountsAvailable,
                message: zombieLive
                    ? `${jobMsg || 'Идёт сопоставление'} · воркер ещё пишет логи после отмены в БД`
                    : job.message || '',
                phases,
                startedAt: startedAtResolved,
                finishedAt: active ? null : isoFromDbDate(job.finished_at),
                lastLogAt,
                lastLogAgeSec,
                stopPending,
                logs: logs.map((l) => {
                    const t = new Date(l.created_at).toLocaleTimeString('ru-RU');
                    return `[${t}] ${l.message}`;
                }),
                canRetry:
                    !active &&
                    (job.status === 'failed' || job.status === 'completed' || job.status === 'cancelled'),
                match_script: getMatchesMatchMeta()
            });
        } catch (e) {
            console.error('[matches] GET /status:', e && e.message ? e.message : e);
            return res.status(503).json({
                error: 'Временно нет связи с базой данных',
                detail: e && e.message ? e.message : String(e)
            });
        }
    });

    // 4. Получить список сопоставлений (с фильтрами)
    router.get('/list', async (req, res) => {
        const { my_site_id, limit = 100, offset = 0 } = req.query;
        const rawStatus = req.query.status;
        const status =
            rawStatus == null ||
            String(rawStatus).trim() === '' ||
            String(rawStatus).trim().toLowerCase() === 'all'
                ? null
                : String(rawStatus).trim();
        const rawMt = req.query.match_type;
        const matchTypeFilter =
            rawMt == null || String(rawMt).trim() === '' || String(rawMt).trim().toLowerCase() === 'all'
                ? null
                : String(rawMt).trim().toLowerCase();

        /** Совпадает с клиентским effectiveMatchTypeForScore: пустой match_type — по confidence vs 1. */
        function matchTypeWhereSql(usePmAlias) {
            const p = usePmAlias ? 'pm.' : '';
            if (matchTypeFilter === 'name') {
                return ` AND (LOWER(TRIM(COALESCE(${p}match_type, ''))) = 'name' OR (TRIM(COALESCE(${p}match_type, '')) = '' AND COALESCE(${p}confidence_score, 0) < 0.9995))`;
            }
            if (matchTypeFilter === 'sku') {
                return ` AND (LOWER(TRIM(COALESCE(${p}match_type, ''))) = 'sku' OR (TRIM(COALESCE(${p}match_type, '')) = '' AND COALESCE(${p}confidence_score, 0) >= 0.9995))`;
            }
            if (matchTypeFilter === 'manual') {
                return ` AND (
                    LOWER(TRIM(COALESCE(${p}match_type, ''))) = 'manual'
                    OR LOWER(TRIM(COALESCE(${p}matching_mode, ''))) = 'manual'
                )`;
            }
            return '';
        }
        const mtWhereMain = matchTypeWhereSql(true);
        const mtWhereCount = matchTypeWhereSql(false);

        try {
            await ensureMatchAuditColumns();
            await ensureProductMatchesOptionalCols();
            let q = `
                SELECT 
                    pm.*,
                    pr.domain AS competitor_domain
                FROM product_matches pm
                LEFT JOIN projects pr ON pr.id = pm.competitor_site_id
                WHERE 1=1
            `;
            let qc = 'SELECT COUNT(*) as total FROM product_matches WHERE 1=1';
            let p = [], pc = [];

            if (my_site_id) { q += ' AND pm.my_site_id = ?'; qc += ' AND my_site_id = ?'; p.push(my_site_id); pc.push(my_site_id); }
            const rawCompSite = req.query.competitor_site_id;
            const competitorSiteId = rawCompSite == null || String(rawCompSite).trim() === ''
                ? null
                : parseInt(String(rawCompSite).trim(), 10);
            if (Number.isFinite(competitorSiteId) && competitorSiteId > 0) {
                q += ' AND pm.competitor_site_id = ?';
                qc += ' AND competitor_site_id = ?';
                p.push(competitorSiteId);
                pc.push(competitorSiteId);
            }
            if (status) {
                if (status === 'pending') {
                    q += ` AND (pm.status = 'pending' OR pm.status IS NULL OR TRIM(COALESCE(pm.status, '')) = '')`;
                    qc += ` AND (status = 'pending' OR status IS NULL OR TRIM(COALESCE(status, '')) = '')`;
                } else {
                    q += ' AND pm.status = ?';
                    qc += ' AND status = ?';
                    p.push(status);
                    pc.push(status);
                }
            }
            const searchRaw = String(req.query.search ?? req.query.q ?? '').trim();
            if (searchRaw) {
                // Точный SKU (артикул/штрихкод) — без ведущего %; иначе LIKE по полям.
                const looksLikeSku = !/\s/.test(searchRaw) && searchRaw.length <= 100;
                if (looksLikeSku) {
                    q += ` AND (
                        pm.my_sku = ? OR pm.competitor_sku = ?
                        OR pm.my_sku LIKE ? OR pm.competitor_sku LIKE ?
                        OR pm.my_product_name LIKE ? OR pm.competitor_name LIKE ?
                    )`;
                    qc += ` AND (
                        my_sku = ? OR competitor_sku = ?
                        OR my_sku LIKE ? OR competitor_sku LIKE ?
                        OR my_product_name LIKE ? OR competitor_name LIKE ?
                    )`;
                    const like = `%${searchRaw}%`;
                    p.push(searchRaw, searchRaw, like, like, like, like);
                    pc.push(searchRaw, searchRaw, like, like, like, like);
                } else {
                    const like = `%${searchRaw}%`;
                    q += ` AND (
                        pm.my_sku LIKE ? OR pm.competitor_sku LIKE ?
                        OR pm.my_product_name LIKE ? OR pm.competitor_name LIKE ?
                        OR pm.confirmed_by LIKE ?
                    )`;
                    qc += ` AND (
                        my_sku LIKE ? OR competitor_sku LIKE ?
                        OR my_product_name LIKE ? OR competitor_name LIKE ?
                        OR confirmed_by LIKE ?
                    )`;
                    p.push(like, like, like, like, like);
                    pc.push(like, like, like, like, like);
                }
            }
            if (mtWhereMain) q += mtWhereMain;
            if (mtWhereCount) qc += mtWhereCount;

            const mySkuFilter = String(req.query.my_sku || '').trim().slice(0, 120);
            if (mySkuFilter) {
                const likeMy = `%${mySkuFilter}%`;
                q += ' AND pm.my_sku LIKE ?';
                qc += ' AND my_sku LIKE ?';
                p.push(likeMy);
                pc.push(likeMy);
            }
            const compSkuFilter = String(req.query.competitor_sku || '').trim().slice(0, 120);
            if (compSkuFilter) {
                const likeComp = `%${compSkuFilter}%`;
                q += ' AND pm.competitor_sku LIKE ?';
                qc += ' AND competitor_sku LIKE ?';
                p.push(likeComp);
                pc.push(likeComp);
            }
            const confMinRaw = String(req.query.confidence_min ?? req.query.conf_min ?? '').trim();
            const confMaxRaw = String(req.query.confidence_max ?? req.query.conf_max ?? '').trim();
            const confMinPct = confMinRaw === '' ? null : Number(confMinRaw);
            const confMaxPct = confMaxRaw === '' ? null : Number(confMaxRaw);
            if (Number.isFinite(confMinPct)) {
                const min01 = Math.max(0, Math.min(100, confMinPct)) / 100;
                q += ' AND COALESCE(pm.confidence_score, 0) >= ?';
                qc += ' AND COALESCE(confidence_score, 0) >= ?';
                p.push(min01);
                pc.push(min01);
            }
            if (Number.isFinite(confMaxPct)) {
                const max01 = Math.max(0, Math.min(100, confMaxPct)) / 100;
                q += ' AND COALESCE(pm.confidence_score, 0) <= ?';
                qc += ' AND COALESCE(confidence_score, 0) <= ?';
                p.push(max01);
                pc.push(max01);
            }

            // Товары, к которым confirmed >1 карточки одного и того же конкурента
            // (группа: my_site × competitor × SKU, без SKU — по названию нашего товара).
            const multiCompCards = ['1', 'true', 'yes'].includes(
                String(req.query.multi_comp_cards || '')
                    .trim()
                    .toLowerCase()
            );
            if (multiCompCards) {
                const multiExists = (myAlias) => `
                AND EXISTS (
                    SELECT 1
                    FROM product_matches pm_d
                    WHERE pm_d.my_site_id = ${myAlias}.my_site_id
                      AND pm_d.competitor_site_id = ${myAlias}.competitor_site_id
                      AND pm_d.status = 'confirmed'
                      AND (
                        (
                          TRIM(IFNULL(${myAlias}.my_sku, '')) <> ''
                          AND TRIM(IFNULL(pm_d.my_sku, '')) = TRIM(${myAlias}.my_sku)
                        )
                        OR (
                          TRIM(IFNULL(${myAlias}.my_sku, '')) = ''
                          AND TRIM(IFNULL(${myAlias}.my_product_name, '')) <> ''
                          AND TRIM(IFNULL(pm_d.my_product_name, '')) = TRIM(${myAlias}.my_product_name)
                        )
                      )
                    HAVING COUNT(*) > 1
                )`;
                q += multiExists('pm');
                qc += multiExists('product_matches');
            }

            // Подтверждённые / отклонённые — свежие сверху по дате действия.
            // Pending и смешанный список — по схожести (как раньше).
            if (status === 'confirmed') {
                q +=
                    " ORDER BY COALESCE(pm.confirmed_at, '1970-01-01') DESC, pm.id DESC LIMIT ? OFFSET ?";
            } else if (status === 'rejected') {
                q +=
                    " ORDER BY COALESCE(pm.rejected_at, '1970-01-01') DESC, pm.id DESC LIMIT ? OFFSET ?";
            } else {
                q += ' ORDER BY pm.confidence_score DESC, pm.id DESC LIMIT ? OFFSET ?';
            }
            p.push(parseInt(limit), parseInt(offset));

            const [[rows], [count]] = await Promise.all([db.query(q, p), db.query(qc, pc)]);
            if (!rows.length) {
                return res.json({ data: [], total: Number(count?.[0]?.total || 0) });
            }

            const mySiteIds = Array.from(new Set(rows.map((r) => Number(r.my_site_id)).filter(Number.isFinite)));
            const mySkus = Array.from(new Set(rows.map((r) => String(r.my_sku || '').trim()).filter(Boolean)));
            const myNames = Array.from(new Set(rows.map((r) => String(r.my_product_name || '').trim()).filter(Boolean)));

            const compSources = await loadMatchSources(db, rows);
            const myBySku = new Map();
            const myByName = new Map();
            const mySiteMeta = new Map();
            const enrichJobs = [];
            // SKU и имя — независимые выборки: при дублях артикула сначала матч по названию.
            if (mySiteIds.length && mySkus.length) {
                enrichJobs.push(
                    (async () => {
                        const params = [...mySiteIds, ...mySkus];
                        const [myRows] = await db.query(
                            `SELECT mp.site_id, mp.sku, mp.name, mp.price, mp.currency, mp.source_url, mp.source_id, mp.cms_product_id, mp.updated_at, mp.id
                             FROM my_products mp
                             WHERE mp.is_active = 1
                               AND mp.site_id IN (${mySiteIds.map(() => '?').join(',')})
                               AND TRIM(mp.sku) IN (${mySkus.map(() => '?').join(',')})
                             ORDER BY mp.updated_at DESC, mp.id DESC
                             LIMIT 2000`,
                            params
                        );
                        for (const r of myRows) {
                            const sku = String(r.sku || '').trim();
                            if (sku) {
                                const keySku = `${r.site_id}||${sku}`;
                                if (!myBySku.has(keySku)) myBySku.set(keySku, r);
                            }
                        }
                    })()
                );
            }
            if (mySiteIds.length && myNames.length) {
                enrichJobs.push(
                    (async () => {
                        const params = [...mySiteIds, ...myNames];
                        const [myRows] = await db.query(
                            `SELECT mp.site_id, mp.sku, mp.name, mp.price, mp.currency, mp.source_url, mp.source_id, mp.cms_product_id, mp.updated_at, mp.id
                             FROM my_products mp
                             WHERE mp.is_active = 1
                               AND mp.site_id IN (${mySiteIds.map(() => '?').join(',')})
                               AND mp.name IN (${myNames.map(() => '?').join(',')})
                             ORDER BY mp.updated_at DESC, mp.id DESC
                             LIMIT 2000`,
                            params
                        );
                        for (const r of myRows) {
                            const name = String(r.name || '').trim();
                            if (name) {
                                const keyName = `${r.site_id}||${name}`;
                                if (!myByName.has(keyName)) myByName.set(keyName, r);
                            }
                        }
                    })()
                );
            }
            if (mySiteIds.length) {
                enrichJobs.push(
                    (async () => {
                        const [siteRows] = await db.query(
                            `SELECT id, domain, cms_type
                             FROM my_sites
                             WHERE id IN (${mySiteIds.map(() => '?').join(',')})`,
                            mySiteIds
                        );
                        siteRows.forEach((s) => mySiteMeta.set(Number(s.id), s));
                    })()
                );
            }
            if (enrichJobs.length) await Promise.all(enrichJobs);

            const merged = rows.map((m) => {
                const mySku = String(m.my_sku || '').trim();
                const myName = String(m.my_product_name || '').trim();
                const source = compSources.get(m);
                const compMatch = source.price;
                const myMatch =
                    (myName ? myByName.get(`${m.my_site_id}||${myName}`) : null) ||
                    (mySku ? myBySku.get(`${m.my_site_id}||${mySku}`) : null) ||
                    null;
                const siteMeta = mySiteMeta.get(Number(m.my_site_id)) || {};
                const rawCompPrice = compMatch?.price ?? null;
                const packQty = m.pack_qty != null ? Number(m.pack_qty) : null;
                const packBasis = m.pack_basis || null;
                const comparable = applyPackToCompetitorPrice(rawCompPrice, packQty, packBasis);
                return {
                    ...m,
                    pack_qty: Number.isFinite(packQty) && packQty >= 2 ? packQty : null,
                    pack_basis:
                        packBasis === 'ours' || packBasis === 'competitor' ? packBasis : null,
                    my_price: myMatch?.price ?? m.my_price ?? null,
                    my_currency: myMatch?.currency || m.my_currency || null,
                    competitor_url: source.url,
                    competitor_link_reason: source.reason,
                    competitor_price: rawCompPrice,
                    competitor_price_comparable: comparable,
                    competitor_currency: compMatch?.currency || null,
                    competitor_parsed_at: compMatch?.parsed_at || null,
                    my_product_url: myMatch?.source_url || null,
                    my_source_id: myMatch?.source_id || null,
                    my_cms_product_id: myMatch?.cms_product_id || null,
                    my_site_domain: siteMeta?.domain || null,
                    my_site_cms_type: siteMeta?.cms_type || null,
                    mp_cms_product_id: myMatch?.cms_product_id || null,
                    mp_source_id: myMatch?.source_id || null,
                    mp_sku: myMatch?.sku || m.my_sku || null
                };
            });
            try {
                await enrichRowsWithMsExportStock(db, merged);
            } catch (eMs) {
                console.error('[matches] list ms_export', eMs && eMs.message ? eMs.message : eMs);
            }

            res.json({ data: merged, total: Number(count?.[0]?.total || 0) });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // 5. Подтвердить сопоставление
    router.post('/confirm', async (req, res) => {
        const { id } = req.body || {};
        try {
            await ensureMatchAuditColumns();
            await ensureMatchLaneTables();
            await ensureProductMatchIdentitySchema();
            await ensureProductMatchesOptionalCols();
            const pack = parseMatchPackFields(req.body || {});
            if (!pack.ok) return res.status(400).json({ error: pack.error });
            const actRow = await loadProductMatchActivityRow(id);
            if (!actRow) return res.status(404).json({ error: 'Запись не найдена' });
            const row = {
                my_site_id: actRow.my_site_id,
                competitor_site_id: actRow.competitor_site_id,
                my_sku: actRow.my_sku,
                my_product_name: actRow.my_product_name
            };
            const actor = await resolveActorDisplayName(req);
            const idHash = computeMatchIdentityHash(
                actRow.my_site_id,
                actRow.competitor_site_id,
                actRow.my_sku,
                actRow.my_product_name,
                actRow.competitor_sku,
                actRow.competitor_name
            );
            await db.query(
                `UPDATE product_matches
                 SET status = "confirmed",
                     confirmed_by = ?,
                     confirmed_at = NOW(),
                     unlinked_by = NULL,
                     unlinked_at = NULL,
                     rejected_by = NULL,
                     rejected_at = NULL,
                     match_identity_hash = ?,
                     pack_qty = ?,
                     pack_basis = ?
                 WHERE id = ?`,
                [actor, idHash, pack.pack_qty, pack.pack_basis, id]
            );
            await db.query(
                'DELETE FROM product_matches WHERE my_site_id = ? AND competitor_site_id = ? AND match_identity_hash = ? AND id <> ?',
                [actRow.my_site_id, actRow.competitor_site_id, idHash, id]
            );
            const released = await unlinkOtherConfirmedForMyProduct(db, {
                keepId: id,
                mySiteId: actRow.my_site_id,
                competitorSiteId: actRow.competitor_site_id,
                mySku: actRow.my_sku,
                myProductName: actRow.my_product_name,
                actor
            });
            const mpId = await resolveMyProductId(db, row.my_site_id, row.my_sku, row.my_product_name);
            await clearMatchExclusionForConfirmedProduct(
                db,
                row.my_site_id,
                row.competitor_site_id,
                mpId,
                row.my_product_name
            );
            if (mpId) {
                await appendMatchProductLog(db, {
                    my_site_id: row.my_site_id,
                    my_product_id: mpId,
                    competitor_site_id: row.competitor_site_id,
                    event: 'auto_confirmed',
                    message:
                        released.unlinked > 0
                            ? `Подтверждено авто-совпадение; снято других стыковок с этим конкурентом: ${released.unlinked}`
                            : 'Подтверждено авто-совпадение — запись снята с ручной очереди при наличии',
                    detail: {
                        product_match_id: id,
                        pack_qty: pack.pack_qty,
                        pack_basis: pack.pack_basis,
                        unlinked_ids: released.unlinked_ids
                    }
                });
            }
            await recordMatchesListUiActivity(req, 'confirm', actRow, {
                my_product_id_resolved: mpId || null,
                pack_qty: pack.pack_qty,
                pack_basis: pack.pack_basis,
                unlinked_siblings: released.unlinked
            });
            res.json({
                success: true,
                pack_qty: pack.pack_qty,
                pack_basis: pack.pack_basis,
                unlinked_siblings: released.unlinked,
                unlinked_ids: released.unlinked_ids
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    /** Правка коэффициента упаковки без смены статуса. */
    router.patch('/:id/pack', async (req, res) => {
        const id = parseInt(String(req.params.id || '').trim(), 10);
        if (!Number.isFinite(id) || id < 1) {
            return res.status(400).json({ error: 'Некорректный id' });
        }
        try {
            await ensureProductMatchesOptionalCols();
            await ensureMatchAuditColumns();
            const pack = parseMatchPackFields(req.body || {});
            if (!pack.ok) return res.status(400).json({ error: pack.error });
            const actRow = await loadProductMatchActivityRow(id);
            if (!actRow) return res.status(404).json({ error: 'Запись не найдена' });
            await db.query('UPDATE product_matches SET pack_qty = ?, pack_basis = ? WHERE id = ?', [
                pack.pack_qty,
                pack.pack_basis,
                id
            ]);
            await recordMatchesListUiActivity(req, 'pack_update', actRow, {
                pack_qty: pack.pack_qty,
                pack_basis: pack.pack_basis
            });
            return res.json({
                success: true,
                id,
                pack_qty: pack.pack_qty,
                pack_basis: pack.pack_basis
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    // 6. Отклонить сопоставление
    router.post('/reject', async (req, res) => {
        const { id } = req.body;
        try {
            await ensureMatchAuditColumns();
            await ensureMatchLaneTables();
            const r0 = await loadProductMatchActivityRow(id);
            if (!r0) return res.status(404).json({ error: 'Запись не найдена' });
            const actor = await resolveActorDisplayName(req);
            await db.query(
                'UPDATE product_matches SET status = "rejected", rejected_by = ?, rejected_at = NOW() WHERE id = ?',
                [actor, id]
            );
            const mpId = await resolveMyProductId(db, r0.my_site_id, r0.my_sku, r0.my_product_name);
            if (mpId) {
                await upsertExclusionRejected(db, {
                    my_site_id: r0.my_site_id,
                    competitor_site_id: r0.competitor_site_id,
                    my_product_id: mpId,
                    source_product_match_id: r0.id,
                    rejected_by: actor
                });
            }
            await recordMatchesListUiActivity(req, 'reject', r0, {
                exclusion_created: !!mpId,
                my_product_id_resolved: mpId || null,
            });
            res.json({ success: true, exclusion_created: !!mpId });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /**
     * Ожидающая пара → другая карточка того же конкурента из match_details.cands
     * (окно «спорно»). Статус не меняется; подтверждение — отдельным POST /confirm.
     */
    async function enrichCandsFromPrices(projectId, cands) {
        const list = (cands || []).filter((c) => c && c.name);
        if (!list.length) return [];
        const matches = list.map((c) => ({ competitor_site_id: projectId, competitor_sku: c.sku,
            competitor_name: c.name, competitor_page_id: c.page_id, competitor_source_url: c.url }));
        const sources = await loadMatchSources(db, matches);
        return list.map((c, i) => {
            const source = sources.get(matches[i]);
            const p = source.price;
            return { ...c, page_id: source.page_id, url: source.url,
                price: p ? p.price : null, currency: p ? p.currency : null };
        });
    }

    router.get('/:id/cands-info', async (req, res) => {
        const id = parseInt(String(req.params.id || '').trim(), 10);
        if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'Некорректный id' });
        try {
            await ensureProductMatchesOptionalCols();
            const [rows] = await db.query(
                'SELECT competitor_site_id, match_details FROM product_matches WHERE id = ? LIMIT 1',
                [id]
            );
            const row = rows && rows[0];
            if (!row) return res.status(404).json({ error: 'Запись не найдена' });
            let d = null;
            try {
                d = row.match_details ? JSON.parse(row.match_details) : null;
            } catch (_) {
                d = null;
            }
            const raw = d && Array.isArray(d.cands) ? d.cands : d && d.alt ? [d.alt] : [];
            const cands = await enrichCandsFromPrices(row.competitor_site_id, raw);
            return res.json({ success: true, id, cands });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/:id/switch-candidate', async (req, res) => {
        const id = parseInt(String(req.params.id || '').trim(), 10);
        if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'Некорректный id' });
        const candName = String((req.body && req.body.competitor_name) || '').trim();
        const candSku = String((req.body && req.body.competitor_sku) || '').trim();
        if (!candName) return res.status(400).json({ error: 'Не передано название карточки конкурента' });
        try {
            await ensureProductMatchesOptionalCols();
            await ensureProductMatchIdentitySchema();
            const [rows] = await db.query(
                `SELECT id, my_site_id, competitor_site_id, my_sku, my_product_name,
                        competitor_sku, competitor_name, competitor_page_id, competitor_source_url, confidence_score, status, match_details
                 FROM product_matches WHERE id = ? LIMIT 1`,
                [id]
            );
            const row = rows && rows[0];
            if (!row) return res.status(404).json({ error: 'Запись не найдена' });
            const st = String(row.status || 'pending').toLowerCase();
            if (st !== 'pending' && st !== '') {
                return res.status(409).json({ error: 'Сменить карточку можно только у ожидающей пары' });
            }
            const choice = { competitor_site_id: row.competitor_site_id, competitor_name: candName, competitor_sku: candSku,
                competitor_page_id: req.body.competitor_page_id, competitor_source_url: req.body.competitor_source_url };
            const source = (await loadMatchSources(db, [choice])).get(choice);
            if (!source.price) return res.status(409).json({ error: 'Карточка не найдена однозначно; выберите её заново', reason: source.reason });
            const priceRows = [source.price];
            const newSku = priceRows[0].sku || null;
            const newName = priceRows[0].product_name;
            const newHash = computeMatchIdentityHash(
                row.my_site_id,
                row.competitor_site_id,
                row.my_sku,
                row.my_product_name,
                newSku,
                newName
            );
            const [dupRows] = await db.query(
                `SELECT id, status FROM product_matches
                 WHERE my_site_id = ? AND competitor_site_id = ? AND match_identity_hash = ? AND id <> ?`,
                [row.my_site_id, row.competitor_site_id, newHash, id]
            );
            if ((dupRows || []).some((d) => String(d.status || '').toLowerCase() === 'confirmed')) {
                return res.status(409).json({ error: 'Эта пара уже подтверждена отдельной записью' });
            }
            if (dupRows && dupRows.length) {
                await db.query(
                    `DELETE FROM product_matches WHERE id IN (${dupRows.map(() => '?').join(',')})`,
                    dupRows.map((d) => d.id)
                );
            }

            let details = null;
            try {
                details = row.match_details ? JSON.parse(row.match_details) : null;
            } catch (_) {
                details = null;
            }
            const oldCands = details && Array.isArray(details.cands) ? details.cands : [];
            const chosen = oldCands.find(
                (c) => String(c.name || '') === String(newName) && String(c.sku || '') === String(newSku || '')
            );
            const isSkuKind = Boolean(details && details.kind === 'sku');
            let newScore;
            if (isSkuKind) {
                newScore = (chosen && SKU_V2_LEVEL_SCORE[chosen.how]) || Number(row.confidence_score) || 0;
            } else {
                newScore = chosen && Number.isFinite(Number(chosen.score))
                    ? Number(chosen.score)
                    : Number(row.confidence_score) || 0;
            }
            const [prevMain] = await enrichCandsFromPrices(row.competitor_site_id, [
                {
                    name: row.competitor_name,
                    sku: row.competitor_sku || null,
                    page_id: row.competitor_page_id,
                    url: row.competitor_source_url,
                    score: isSkuKind
                        ? Number(details.name_score) || 0
                        : Math.round((Number(row.confidence_score) || 0) * 1000) / 1000,
                    how: isSkuKind ? details.sku_how : undefined,
                },
            ]);
            const nextCands = [prevMain]
                .concat(oldCands.filter((c) => c !== chosen))
                .sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
            const nextDetails = {
                v: details && details.v ? details.v : 2,
                matched: [],
                miss_my: [],
                miss_comp: [],
                ambiguous: false,
                switched: true,
                sync_script: getMatchesMatchMeta(),
                selected: { name: newName, sku: newSku, page_id: source.page_id, url: source.url },
                cands: nextCands,
                ...(isSkuKind
                    ? {
                          kind: 'sku',
                          sku_how: chosen ? chosen.how : details.sku_how,
                          name_score: chosen ? Number(chosen.score) || 0 : 0,
                          name_doubt: false,
                          same_sku_cards: details.same_sku_cards,
                      }
                    : {}),
            };
            await db.query(
                `UPDATE product_matches
                 SET competitor_sku = ?, competitor_name = ?, confidence_score = ?,
                     match_identity_hash = ?, match_details = ?, competitor_page_id = ?, competitor_source_url = ?, updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?`,
                [newSku, newName, newScore, newHash, JSON.stringify(nextDetails), source.page_id, source.url, id]
            );
            return res.json({ success: true, id, competitor_sku: newSku, competitor_name: newName, confidence_score: newScore });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/unlink', async (req, res) => {
        const { id } = req.body;
        try {
            await ensureMatchAuditColumns();
            const actRow = await loadProductMatchActivityRow(id);
            if (!actRow) return res.status(404).json({ error: 'Запись не найдена' });
            const actor = await resolveActorDisplayName(req);
            await db.query(
                'UPDATE product_matches SET status = "pending", confirmed_by = NULL, confirmed_at = NULL, unlinked_by = ?, unlinked_at = NOW(), rejected_by = NULL, rejected_at = NULL WHERE id = ?',
                [actor, id]
            );
            await recordMatchesListUiActivity(req, 'unlink', actRow);
            res.json({ success: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    /**
     * Сброс ожидающих строк списка «Совпадения» перед новым прогоном.
     * Только status pending (и пустой status); confirmed / rejected не трогаем.
     * Body: { my_site_id, confirm?, dry_run?, competitor_site_id?, match_type? (sku|name|manual) }
     */
    router.post('/clear-pending', async (req, res) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const mySiteId = parseInt(String(body.my_site_id || body.mySiteId || '').trim(), 10);
        if (!Number.isFinite(mySiteId) || mySiteId < 1) {
            return res.status(400).json({ error: 'my_site_id required' });
        }
        const dryRun =
            body.dry_run === true ||
            body.dry_run === 1 ||
            String(body.dry_run || '').trim() === '1' ||
            !body.confirm;
        const compRaw = String(body.competitor_site_id || body.competitorSiteId || '').trim();
        const compId = compRaw === '' ? null : parseInt(compRaw, 10);
        const matchTypeRaw = String(body.match_type || body.matchType || '')
            .trim()
            .toLowerCase();
        const matchType =
            matchTypeRaw === 'sku' || matchTypeRaw === 'name' || matchTypeRaw === 'manual'
                ? matchTypeRaw
                : null;
        const t0 = Date.now();
        try {
            let whereSql = `
                WHERE my_site_id = ?
                  AND (
                    status = 'pending'
                    OR status IS NULL
                    OR TRIM(COALESCE(status, '')) = ''
                  )`;
            const params = [mySiteId];
            if (Number.isFinite(compId) && compId > 0) {
                whereSql += ' AND competitor_site_id = ?';
                params.push(compId);
            }
            if (matchType === 'manual') {
                whereSql += ` AND (
                    LOWER(TRIM(COALESCE(match_type, ''))) = 'manual'
                    OR LOWER(TRIM(COALESCE(matching_mode, ''))) = 'manual'
                )`;
            } else if (matchType === 'sku') {
                whereSql += ` AND LOWER(TRIM(COALESCE(match_type, ''))) = 'sku'
                  AND LOWER(TRIM(COALESCE(matching_mode, ''))) <> 'manual'`;
            } else if (matchType === 'name') {
                whereSql += ` AND (
                    LOWER(TRIM(COALESCE(match_type, ''))) = 'name'
                    OR LOWER(TRIM(COALESCE(matching_mode, ''))) IN ('name', 'name_words', 'name_words_v2')
                )
                  AND LOWER(TRIM(COALESCE(matching_mode, ''))) <> 'manual'`;
            }
            const [[cntRow]] = await db.query(
                `SELECT COUNT(*) AS cnt FROM product_matches ${whereSql}`,
                params
            );
            const wouldDelete = Math.max(0, Number(cntRow?.cnt || 0));
            const filters = {
                my_site_id: mySiteId,
                competitor_site_id: Number.isFinite(compId) && compId > 0 ? compId : null,
                match_type: matchType,
            };
            if (dryRun) {
                return res.json({
                    success: true,
                    dry_run: true,
                    would_delete: wouldDelete,
                    deleted: 0,
                    filters,
                    duration_sec: Math.round((Date.now() - t0) / 1000),
                });
            }
            const [delResult] = await db.query(`DELETE FROM product_matches ${whereSql}`, params);
            const deleted = Math.max(0, Number(delResult?.affectedRows || 0));
            const actorUser = req.datagonActor;
            if (actorUser && actorUser.id) {
                try {
                    await recordDatagonActivity(db, {
                        userId: actorUser.id,
                        kind: 'ui',
                        section: 'matches',
                        label: 'clear_pending',
                        detail: JSON.stringify({
                            deleted,
                            filters,
                            actor: (await resolveActorDisplayName(req)) || null,
                        }),
                    });
                } catch (_) {}
            }
            return res.json({
                success: true,
                dry_run: false,
                would_delete: wouldDelete,
                deleted,
                filters,
                duration_sec: Math.round((Date.now() - t0) / 1000),
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    function parseManualQueueFilters(src) {
        const srcObj = src && typeof src === 'object' ? src : {};
        const mySiteId = parseInt(String(srcObj.my_site_id || '').trim(), 10);
        const compRaw = String(srcObj.competitor_site_id || '').trim();
        const compId = compRaw === '' ? null : parseInt(compRaw, 10);
        const search = String(srcObj.search || '').trim().slice(0, 120);
        const reasonRaw = String(srcObj.exclusion_reason || srcObj.reason || '')
            .trim()
            .toLowerCase();
        const reasonFilter = reasonRaw === 'no_match' || reasonRaw === 'rejected' ? reasonRaw : null;
        const parseBound = (raw) => {
            if (raw == null || String(raw).trim() === '') return null;
            const text = String(raw).replace(/\s/g, '').replace(',', '.');
            return /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) && Number.isFinite(Number(text))
                ? Number(text) : NaN;
        };
        const stockMin = parseBound(srcObj.stock_min);
        const stockMax = parseBound(srcObj.stock_max);
        const positionRaw = String(srcObj.stock_position || '').trim().toLowerCase();
        const stockPosition = ['yes', 'no'].includes(positionRaw) ? positionRaw : '';
        return {
            stockMin, stockMax, stockPosition,
            stockError: (stockMin !== null && !Number.isFinite(stockMin)) ||
                (stockMax !== null && !Number.isFinite(stockMax)) ||
                (stockMin !== null && stockMax !== null && stockMin > stockMax)
                ? 'Некорректный диапазон остатка (stock_min / stock_max)' : null,
            mySiteId,
            compId: Number.isFinite(compId) && compId > 0 ? compId : null,
            search,
            reasonFilter
        };
    }

    /**
     * Ручная очередь: anti-join к материализованному DISTINCT confirmed-имён
     * вместо коррелированного NOT EXISTS (тот давал nested-loop на десятки тысяч строк
     * и шторм COUNT на 30+ минут).
     */
    function buildManualQueueParts(filters) {
        let fromSql = `
                FROM match_exclusion e
                LEFT JOIN my_products mp ON mp.id = e.my_product_id AND mp.site_id = e.my_site_id
                LEFT JOIN product_matches pm ON pm.id = e.source_product_match_id
        `;
        let whereSql = ' WHERE e.my_site_id = ?';
        const whereParams = [filters.mySiteId];
        if (filters.compId) {
            whereSql += ' AND e.competitor_site_id = ?';
            whereParams.push(filters.compId);
        }
        if (filters.search) {
            const v = `%${filters.search}%`;
            whereSql += ` AND (
                    mp.sku LIKE ? OR mp.name LIKE ? OR mp.source_id LIKE ? OR mp.cms_product_id LIKE ?
                    OR pm.my_sku LIKE ? OR pm.my_product_name LIKE ?
                )`;
            whereParams.push(v, v, v, v, v, v);
        }
        if (filters.reasonFilter) {
            whereSql += " AND LOWER(TRIM(COALESCE(e.reason, ''))) = ?";
            whereParams.push(filters.reasonFilter);
        }
        if (filters.stockMin != null || filters.stockMax != null || filters.stockPosition) {
            // Match the enrichment priority; a matching NULL stock does not fall through.
            // Unique ms_export.code keeps COUNT and pagination free of duplicated rows.
            fromSql += `
                LEFT JOIN ms_export mq_cms ON mq_cms.code = UPPER(NULLIF(TRIM(mp.cms_product_id), ''))
                LEFT JOIN ms_export mq_source ON mq_source.code = UPPER(NULLIF(TRIM(mp.source_id), ''))
                LEFT JOIN ms_export mq_sku ON mq_sku.code = UPPER(NULLIF(TRIM(COALESCE(mp.sku, pm.my_sku)), ''))
            `;
            const stockSql = `(CASE WHEN mq_cms.code IS NOT NULL THEN mq_cms.stock
                WHEN mq_source.code IS NOT NULL THEN mq_source.stock ELSE mq_sku.stock END)`;
            if (filters.stockPosition) {
                const positionSql = `LOWER(TRIM(CASE WHEN mq_cms.code IS NOT NULL THEN mq_cms.stock_position
                    WHEN mq_source.code IS NOT NULL THEN mq_source.stock_position ELSE mq_sku.stock_position END))`;
                // Unknown/blank is neither yes nor no. Never fall through a matched source's NULL.
                whereSql += filters.stockPosition === 'yes'
                    ? ` AND ${positionSql} IN ('да', 'yes', '1')`
                    : ` AND ${positionSql} IN ('нет', 'no', '0')`;
            }
            if (filters.stockMin != null) {
                whereSql += ` AND ${stockSql} >= ?`;
                whereParams.push(filters.stockMin);
            }
            if (filters.stockMax != null) {
                whereSql += ` AND ${stockSql} <= ?`;
                whereParams.push(filters.stockMax);
            }
        }
        return { fromSql, whereSql, params: whereParams };
    }

    /** @deprecated use buildManualQueueParts */
    function buildManualQueueWhere(filters) {
        const parts = buildManualQueueParts(filters);
        return { whereSql: parts.whereSql, params: parts.params, fromSql: parts.fromSql };
    }

    const MANUAL_QUEUE_MAX_EXEC_MS = 15000;
    /** In-flight COUNT по ключу фильтров — не копить одинаковые тяжёлые запросы. */
    const manualQueueCountInflight = new Map();
    const manualQueueCountCache = new Map();
    const MANUAL_QUEUE_COUNT_CACHE_MS = 15000;

    function manualQueueFilterKey(filters) {
        return [
            filters.mySiteId,
            filters.compId || 0,
            filters.search || '',
            filters.reasonFilter || '',
            filters.stockMin ?? '',
            filters.stockMax ?? '',
            filters.stockPosition || ''
        ].join('|');
    }

    function withMaxExecutionTime(sql, ms) {
        const limit = Math.max(1000, Math.min(Number(ms) || MANUAL_QUEUE_MAX_EXEC_MS, 60000));
        return String(sql || '').replace(/^\s*SELECT\b/i, `SELECT /*+ MAX_EXECUTION_TIME(${limit}) */`);
    }

    async function runManualQueueCount(filters, fromSql, whereSql, params) {
        const key = manualQueueFilterKey(filters);
        const now = Date.now();
        const cached = manualQueueCountCache.get(key);
        if (cached && now - cached.at < MANUAL_QUEUE_COUNT_CACHE_MS) {
            return { total: cached.total, approx: false, cached: true };
        }
        if (manualQueueCountInflight.has(key)) {
            return manualQueueCountInflight.get(key);
        }
        const p = (async () => {
            try {
                const qc = withMaxExecutionTime(
                    `SELECT COUNT(*) AS total ${fromSql} ${whereSql}`,
                    MANUAL_QUEUE_MAX_EXEC_MS
                );
                const [[cntRow]] = await db.query(qc, params);
                const total = Number(cntRow?.total || 0);
                manualQueueCountCache.set(key, { total, at: Date.now() });
                return { total, approx: false, cached: false };
            } finally {
                manualQueueCountInflight.delete(key);
            }
        })();
        manualQueueCountInflight.set(key, p);
        return p;
    }

    router.get('/manual-queue', async (req, res) => {
        const filters = parseManualQueueFilters(req.query);
        if (filters.stockError) return res.status(400).json({ error: filters.stockError });
        if (!Number.isFinite(filters.mySiteId) || filters.mySiteId < 1) {
            return res.status(400).json({ error: 'my_site_id required' });
        }
        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit || '100'), 10) || 100, 300));
        const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
        const includeTotal = String(req.query.include_total || '1') !== '0';
        try {
            await ensureMatchLaneTables();
            await ensureMatchesPerfIndexes();
            const { fromSql, whereSql, params } = buildManualQueueParts(filters);
            const q = withMaxExecutionTime(
                `
                SELECT e.id, e.my_site_id, e.competitor_site_id, e.my_product_id, e.reason, e.source_product_match_id,
                       e.created_at, e.updated_at,
                       COALESCE(mp.sku, pm.my_sku) AS mp_sku,
                       COALESCE(mp.name, pm.my_product_name) AS mp_name,
                       mp.price AS mp_price, mp.currency AS mp_currency, mp.source_id AS mp_source_id,
                       mp.cms_product_id AS mp_cms_product_id,
                       mp.source_url AS mp_source_url,
                       ms.domain AS my_site_domain, ms.cms_type AS my_site_cms_type,
                       pr.name AS comp_project_name, pr.domain AS comp_domain
                ${fromSql}
                LEFT JOIN my_sites ms ON ms.id = e.my_site_id
                LEFT JOIN projects pr ON pr.id = e.competitor_site_id
                ${whereSql}
                ORDER BY e.updated_at DESC LIMIT ? OFFSET ?
            `,
                MANUAL_QUEUE_MAX_EXEC_MS
            );
            // Сначала страница списка — COUNT не блокирует выдачу строк.
            const [data] = await db.query(q, [...params, limit, offset]);
            await enrichManualQueueDuplicateSkuHints(db, data);
            await enrichRowsWithMsExportStock(db, data);

            let total = offset + (Array.isArray(data) ? data.length : 0);
            let totalApprox = true;
            if (includeTotal) {
                try {
                    const cnt = await runManualQueueCount(filters, fromSql, whereSql, params);
                    total = cnt.total;
                    totalApprox = !!cnt.approx;
                } catch (cntErr) {
                    // Таймаут / kill — отдаём approx, чтобы UI не зависал.
                    if (Array.isArray(data) && data.length === limit) {
                        total = offset + data.length + 1;
                    }
                    totalApprox = true;
                    console.warn('[matches] manual-queue COUNT failed:', cntErr && cntErr.message ? cntErr.message : cntErr);
                }
            }
            return res.json({
                data,
                total,
                total_approx: totalApprox,
                limit,
                offset,
                include_total: includeTotal
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    /** Остаток и складская позиция из ms_export (код = cms_product_id / source_id / sku). */
    async function enrichRowsWithMsExportStock(dbConn, rows) {
        if (!Array.isArray(rows) || !rows.length) return;
        const codes = new Set();
        for (const row of rows) {
            for (const raw of [row.mp_cms_product_id, row.mp_source_id, row.mp_sku]) {
                const s = String(raw || '').trim();
                if (s) codes.add(s.toUpperCase());
            }
        }
        const map = new Map();
        const list = [...codes];
        for (let i = 0; i < list.length; i += 400) {
            const chunk = list.slice(i, i + 400);
            const [msRows] = await dbConn.query(
                `SELECT code, stock, stock_position, buy_price, sale_price, automation_price
                   FROM ms_export
                  WHERE code IN (${chunk.map(() => '?').join(',')})`,
                chunk
            );
            for (const ms of msRows || []) {
                map.set(String(ms.code || '').toUpperCase(), ms);
            }
        }
        for (const row of rows) {
            let hit = null;
            for (const raw of [row.mp_cms_product_id, row.mp_source_id, row.mp_sku]) {
                const s = String(raw || '').trim().toUpperCase();
                if (s && map.has(s)) {
                    hit = map.get(s);
                    break;
                }
            }
            const stockNum = hit && hit.stock != null ? Number(hit.stock) : NaN;
            row.ms_stock = Number.isFinite(stockNum) ? stockNum : null;
            row.ms_stock_position = hit ? String(hit.stock_position || '').trim() || null : null;
            row.ms_buy_price = hit ? String(hit.buy_price || '').trim() || null : null;
            row.ms_sale_price = hit ? String(hit.sale_price || '').trim() || null : null;
            row.ms_automation_price = hit ? String(hit.automation_price || '').trim() || null : null;
        }
    }

    function normalizeArchiveKind(raw) {
        const v = String(raw || '').trim().toLowerCase();
        if (v === 'markets' || v === 'market' || v === 'маркеты' || v === 'маркет') return 'markets';
        return 'archive';
    }

    /**
     * Для строк шага 3: неуникальный артикул + уже подтверждённая пара по тому же SKU
     * (другая карточка my_products).
     */
    async function enrichManualQueueDuplicateSkuHints(dbConn, rows) {
        if (!Array.isArray(rows) || !rows.length) return;
        const byKey = new Map();
        for (const row of rows) {
            const sku = String(row.mp_sku || '').trim();
            if (!sku) {
                row.sku_not_unique = false;
                row.sibling_confirmed = null;
                continue;
            }
            const key = `${Number(row.my_site_id)}||${Number(row.competitor_site_id)}||${sku}`;
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push(row);
        }
        for (const [key, group] of byKey.entries()) {
            const [siteIdRaw, compIdRaw, sku] = key.split('||');
            const siteId = Number(siteIdRaw);
            const compId = Number(compIdRaw);
            const [dupCntRows] = await dbConn.query(
                `SELECT COUNT(*) AS c
                 FROM my_products
                 WHERE site_id = ? AND is_active = 1 AND TRIM(sku) = ?`,
                [siteId, sku]
            );
            const dupCount = Number(dupCntRows?.[0]?.c || 0);
            const [confirmed] = await dbConn.query(
                `SELECT pm.id, pm.my_sku, pm.my_product_name, pm.competitor_sku, pm.competitor_name,
                        pm.confirmed_by, pm.confirmed_at,
                        mp.cms_product_id, mp.source_id, mp.source_url
                 FROM product_matches pm
                 LEFT JOIN my_products mp
                   ON mp.site_id = pm.my_site_id
                  AND mp.is_active = 1
                  AND mp.name = pm.my_product_name
                 WHERE pm.my_site_id = ?
                   AND pm.competitor_site_id = ?
                   AND pm.status = 'confirmed'
                   AND TRIM(pm.my_sku) = ?
                 ORDER BY pm.confirmed_at DESC, pm.id DESC
                 LIMIT 5`,
                [siteId, compId, sku]
            );
            const competitorUrlBySku = new Map();
            const siblingCompSkus = Array.from(
                new Set(
                    (confirmed || [])
                        .map((c) => String(c.competitor_sku || '').trim())
                        .filter(Boolean)
                )
            );
            if (siblingCompSkus.length) {
                const [priceRows] = await dbConn.query(
                    `SELECT p.sku, p.url
                     FROM prices p
                     ${SQL_PRICES_PRODUCT_JOIN}
                     WHERE p.project_id = ?
                       AND TRIM(p.sku) IN (${siblingCompSkus.map(() => '?').join(',')})
                       AND ${SQL_PRICES_IS_PRODUCT}
                     ORDER BY p.parsed_at DESC, p.id DESC
                     LIMIT 50`,
                    [compId, ...siblingCompSkus]
                );
                for (const pr of priceRows || []) {
                    const pSku = String(pr.sku || '').trim();
                    if (pSku && pr.url && !competitorUrlBySku.has(pSku)) {
                        competitorUrlBySku.set(pSku, String(pr.url));
                    }
                }
            }
            for (const row of group) {
                const myName = String(row.mp_name || '').trim();
                const sibling = (confirmed || []).find(
                    (c) => String(c.my_product_name || '').trim() !== myName
                ) || null;
                const sameSelf = (confirmed || []).find(
                    (c) => String(c.my_product_name || '').trim() === myName
                );
                row.sku_not_unique = dupCount > 1;
                row.sku_duplicate_count = dupCount;
                if (sibling && !sameSelf) {
                    const siblingCompSku = String(sibling.competitor_sku || '').trim();
                    row.sibling_confirmed = {
                        product_match_id: sibling.id,
                        my_sku: sibling.my_sku,
                        my_product_name: sibling.my_product_name,
                        cms_product_id: sibling.cms_product_id || sibling.source_id || null,
                        source_id: sibling.source_id || null,
                        source_url: sibling.source_url || null,
                        competitor_sku: sibling.competitor_sku,
                        competitor_name: sibling.competitor_name,
                        competitor_url: siblingCompSku
                            ? competitorUrlBySku.get(siblingCompSku) || null
                            : null,
                        confirmed_by: sibling.confirmed_by,
                        confirmed_at: sibling.confirmed_at
                    };
                } else {
                    row.sibling_confirmed = null;
                }
            }
        }
    }
    router.post('/manual-queue/return-to-auto', async (req, res) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (!body.confirm) {
            return res.status(400).json({ error: 'confirm required' });
        }
        const filters = parseManualQueueFilters(body);
        if (filters.stockError) return res.status(400).json({ error: filters.stockError });
        if (!Number.isFinite(filters.mySiteId) || filters.mySiteId < 1) {
            return res.status(400).json({ error: 'my_site_id required' });
        }
        const t0 = Date.now();
        try {
            await ensureMatchLaneTables();
            await ensureMatchesPerfIndexes();
            const { fromSql, whereSql, params } = buildManualQueueParts(filters);
            const [rows] = await db.query(
                withMaxExecutionTime(
                    `SELECT e.id, e.my_site_id, e.my_product_id, e.competitor_site_id, e.reason
                     ${fromSql}
                     ${whereSql}
                     ORDER BY e.id ASC
                     LIMIT 20000`,
                    MANUAL_QUEUE_MAX_EXEC_MS
                ),
                params
            );
            const filterMeta = {
                my_site_id: filters.mySiteId,
                competitor_site_id: filters.compId,
                search: filters.search || '',
                stock_min: filters.stockMin,
                stock_max: filters.stockMax,
                stock_position: filters.stockPosition,
                exclusion_reason: filters.reasonFilter || ''
            };
            if (!rows.length) {
                return res.json({
                    success: true,
                    deleted: 0,
                    duration_sec: Number(((Date.now() - t0) / 1000).toFixed(2)),
                    filters: filterMeta
                });
            }
            const ids = rows.map((r) => Number(r.id)).filter((id) => Number.isFinite(id) && id > 0);
            const CHUNK = 500;
            for (let i = 0; i < ids.length; i += CHUNK) {
                const chunk = ids.slice(i, i + CHUNK);
                await db.query(`DELETE FROM match_exclusion WHERE id IN (?)`, [chunk]);
            }
            const sample = rows.slice(0, 50);
            const logValues = sample.map((row) => [
                row.my_site_id,
                row.my_product_id,
                row.competitor_site_id == null ? null : row.competitor_site_id,
                'exclusion_cleared',
                'Массово: строка удалена из ручной очереди — товар снова участвует в авто-сопоставлении',
                JSON.stringify({
                    exclusion_id: row.id,
                    bulk: true,
                    reason: row.reason || null,
                    bulk_total: ids.length
                }).slice(0, 60000)
            ]);
            if (logValues.length) {
                await db.query(
                    `INSERT INTO match_product_log (my_site_id, my_product_id, competitor_site_id, event, message, detail_json)
                     VALUES ?`,
                    [logValues]
                );
            }
            if (ids.length > sample.length) {
                await appendMatchProductLog(db, {
                    my_site_id: filters.mySiteId,
                    my_product_id: sample[0] ? sample[0].my_product_id : null,
                    competitor_site_id: filters.compId,
                    event: 'exclusion_cleared_bulk',
                    message: `Массово вернули в авто: удалено ${ids.length} строк очереди (в лог товаров — первые ${sample.length})`,
                    detail: {
                        bulk: true,
                        deleted: ids.length,
                        logged_samples: sample.length,
                        filters: filterMeta
                    }
                });
            }
            return res.json({
                success: true,
                deleted: ids.length,
                duration_sec: Number(((Date.now() - t0) / 1000).toFixed(2)),
                filters: filterMeta
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    /**
     * Массово «В архив»: перенос match_exclusion → match_manual_archive по тем же фильтрам, что GET /manual-queue.
     * confirm: true; опционально note (общая заметка). Лог — до 50 примеров + сводка.
     */
    router.post('/manual-queue/archive-all', async (req, res) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const dryRun = body.dry_run === true || String(body.dry_run) === '1';
        if (!body.confirm && !dryRun) return res.status(400).json({ error: 'confirm required' });
        const filters = parseManualQueueFilters(body);
        if (filters.stockError) return res.status(400).json({ error: filters.stockError });
        if (!Number.isFinite(filters.mySiteId) || filters.mySiteId < 1) {
            return res.status(400).json({ error: 'my_site_id required' });
        }
        const note = String(body.note || '').trim().slice(0, 500);
        const archiveKind = normalizeArchiveKind(body.archive_kind || body.kind || 'archive');
        const t0 = Date.now();
        const report = { success: true, dry_run: dryRun, total: 0, to_update: 0, archived: 0, skipped: 0, failed: 0, errors: [] };
        const filterMeta = { my_site_id: filters.mySiteId, competitor_site_id: filters.compId,
            search: filters.search || '', stock_min: filters.stockMin, stock_max: filters.stockMax,
            stock_position: filters.stockPosition, exclusion_reason: filters.reasonFilter || '', archive_kind: archiveKind };
        const result = () => ({ ...report, duration_sec: Number(((Date.now() - t0) / 1000).toFixed(2)), filters: filterMeta });
        try {
            await ensureMatchLaneTables();
            await ensureMatchesPerfIndexes();
            const { fromSql, whereSql, params } = buildManualQueueParts(filters);
            const [[countRow]] = await db.query(withMaxExecutionTime(
                `SELECT COUNT(*) AS total ${fromSql} ${whereSql}`, MANUAL_QUEUE_MAX_EXEC_MS), params);
            report.total = Number(countRow?.total || 0);
            report.to_update = report.total;
            if (dryRun) return res.json(result());
            const actor = await resolveActorDisplayName(req);
            const [rows] = await db.query(withMaxExecutionTime(
                `SELECT e.id, e.my_site_id, e.my_product_id, e.competitor_site_id,
                    COALESCE(mp.sku, pm.my_sku) AS mp_sku
                 ${fromSql} ${whereSql} ORDER BY e.id ASC`, MANUAL_QUEUE_MAX_EXEC_MS), params);
            report.total = rows.length;
            report.to_update = rows.length;
            const CHUNK = 500;
            for (let i = 0; i < rows.length; i += CHUNK) {
                const chunk = rows.slice(i, i + CHUNK);
                const conn = await db.getConnection();
                try {
                    await conn.beginTransaction();
                    const insertValues = chunk.map(row => [
                        row.my_site_id,
                        row.competitor_site_id,
                        row.my_product_id,
                        null,
                        null,
                        note || null,
                        actor || null,
                        archiveKind
                    ]);
                    const [insRes] = await conn.query(
                        `INSERT IGNORE INTO match_manual_archive
                         (my_site_id, competitor_site_id, my_product_id, competitor_sku, competitor_name, note, archived_by, archive_kind)
                         VALUES ?`,
                        [insertValues]
                    );
                    const chunkIds = chunk.map(r => r.id);
                    await conn.query('DELETE FROM match_exclusion WHERE id IN (?)', [chunkIds]);
                    await conn.commit();
                    const inserted = Number(insRes?.affectedRows || 0);
                    report.archived += inserted;
                    report.skipped += Math.max(0, chunk.length - inserted);
                } catch (e) {
                    try { await conn.rollback(); } catch (_) {}
                    report.failed += chunk.length;
                    if (report.errors.length < 20) {
                        report.errors.push({ code: `chunk_${i + 1}_${i + chunk.length}`, error: e.message });
                    }
                } finally {
                    conn.release();
                }
            }
            const sample = rows.slice(0, 50);
            const logMsg = archiveKind === 'markets'
                ? 'Массово в архив как товар для маркетов'
                : 'Массово в архив для менеджеров';
            if (sample.length) {
                const logValues = sample.map(row => [
                    row.my_site_id,
                    row.my_product_id,
                    row.competitor_site_id,
                    'manual_archived',
                    logMsg,
                    JSON.stringify({
                        bulk: true,
                        exclusion_id: row.id,
                        note: note || null,
                        archived_by: actor,
                        archive_kind: archiveKind,
                        bulk_total: rows.length
                    }).slice(0, 60000)
                ]);
                await db.query(
                    `INSERT INTO match_product_log (my_site_id, my_product_id, competitor_site_id, event, message, detail_json)
                     VALUES ?`,
                    [logValues]
                );
            }
            if (rows.length > sample.length) {
                await appendMatchProductLog(db, {
                    my_site_id: filters.mySiteId,
                    my_product_id: sample[0] ? sample[0].my_product_id : null,
                    competitor_site_id: filters.compId,
                    event: 'manual_archived_bulk',
                    message: `${logMsg}: перенесено ${report.archived}, пропущено ${report.skipped} из ${rows.length} (в лог товаров — первые ${sample.length})`,
                    detail: {
                        bulk: true,
                        archived: report.archived,
                        skipped: report.skipped,
                        failed: report.failed,
                        logged_samples: sample.length,
                        archive_kind: archiveKind,
                        filters: filterMeta
                    }
                });
            }
            manualQueueCountCache.clear();
            return res.json(result());
        } catch (e) {
            manualQueueCountCache.clear();
            return res.status(500).json({ ...result(), success: false, error: e.message });
        }
    });

    function parseManualQueueRowIdentity(body = {}) {
        const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };
        const positiveId = v => /^\d+$/.test(String(v == null ? '' : v).trim()) && Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;
        const keys = ['my_site_id', 'competitor_site_id', 'my_product_id'];
        const hasTuple = keys.some(k => body[k] != null);
        const tuple = keys.map(k => positiveId(body[k]));
        const id = positiveId(body.exclusion_id);
        if (hasTuple && tuple.some(v => v == null)) fail(400, 'my_site_id, competitor_site_id и my_product_id обязательны вместе');
        if (!hasTuple && !id) fail(400, 'Укажите exclusion_id или полную идентичность строки очереди');
        return { id, tuple: hasTuple ? tuple : null };
    }

    // An exclusion ID can disappear/reappear between rendering and clicking. The
    // tuple is durable; never recover it by SKU (several products can share one).
    async function mutateManualQueueRow(identity, { action, note, competitorSku, competitorName, archiveKind, actor }) {
        const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };
        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();
            let tuple = identity.tuple;
            if (identity.id) {
                const [rows] = await conn.query(
                    'SELECT id, my_site_id, competitor_site_id, my_product_id FROM match_exclusion WHERE id = ? LIMIT 1', [identity.id]
                );
                if (rows.length) {
                    const found = [rows[0].my_site_id, rows[0].competitor_site_id, rows[0].my_product_id].map(Number);
                    if (tuple && tuple.some((v, i) => v !== found[i])) fail(409, 'Идентичность строки очереди изменилась; обновите список');
                    tuple = found;
                }
            }
            if (!tuple) fail(404, 'Строка очереди не найдена');
            // Stable parent lock serializes two clicks even after the exclusion
            // has been deleted; a lock on the transient exclusion alone cannot.
            const [products] = await conn.query(
                'SELECT id FROM my_products WHERE site_id = ? AND id = ? LIMIT 1 FOR UPDATE', [tuple[0], tuple[2]]
            );
            if (!products.length) fail(404, 'Товар очереди не найден на выбранном сайте');
            const where = 'my_site_id = ? AND competitor_site_id = ? AND my_product_id = ?';
            const [queue] = await conn.query(`SELECT id FROM match_exclusion WHERE ${where} FOR UPDATE`, tuple);
            const [archived] = await conn.query(`SELECT id, archive_kind FROM match_manual_archive WHERE ${where} FOR UPDATE`, tuple);
            let alreadyApplied = !queue.length;
            if (action === 'archive') {
                if (!queue.length && !archived.length) fail(404, 'Строка очереди не найдена');
                alreadyApplied = archived.length > 0;
                if (!archived.length) {
                    await conn.query(
                        `INSERT INTO match_manual_archive
                         (my_site_id, competitor_site_id, my_product_id, competitor_sku, competitor_name, note, archived_by, archive_kind)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                        [...tuple, competitorSku || null, competitorName || null, note || null, actor || null, archiveKind]
                    );
                }
            }
            if (queue.length) await conn.query(`DELETE FROM match_exclusion WHERE ${where}`, tuple);
            if (!alreadyApplied) {
                await appendMatchProductLog(conn, {
                    my_site_id: tuple[0], competitor_site_id: tuple[1], my_product_id: tuple[2],
                    event: action === 'archive' ? 'manual_archived' : 'exclusion_cleared',
                    message: action === 'archive'
                        ? (archiveKind === 'markets' ? 'После ручного сопоставления — в архив как товар для маркетов' : 'После ручного сопоставления отказ — в архив')
                        : 'Строка удалена из ручной очереди — товар снова участвует в авто-сопоставлении',
                    detail: { exclusion_id: identity.id, note: note || null, competitor_sku: competitorSku, competitor_name: competitorName, archived_by: actor, archive_kind: archiveKind }
                });
            }
            await conn.commit();
            return { success: true, already_applied: alreadyApplied,
                ...(action === 'archive' ? { archive_kind: archived[0]?.archive_kind || archiveKind } : {}) };
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    router.delete('/manual-queue/:id', async (req, res) => {
        try {
            const identity = parseManualQueueRowIdentity({ ...req.query, exclusion_id: req.params.id });
            await ensureMatchLaneTables();
            return res.json(await mutateManualQueueRow(identity, { action: 'return' }));
        } catch (e) {
            return res.status(e.status || 500).json({ error: e.message });
        }
    });

    async function archiveCmsCounts(mySiteId, compId) {
        let sql = `
            SELECT CAST(mp.cms_product_id AS UNSIGNED) AS cms_id, COUNT(*) AS n
            FROM match_manual_archive a
            JOIN my_products mp ON mp.id = a.my_product_id AND mp.site_id = a.my_site_id
            WHERE a.my_site_id = ?
              AND mp.cms_product_id REGEXP '^[0-9]+$'
        `;
        const params = [mySiteId];
        if (Number.isFinite(compId) && compId > 0) {
            sql += ' AND a.competitor_site_id = ?';
            params.push(compId);
        }
        sql += ' GROUP BY CAST(mp.cms_product_id AS UNSIGNED)';
        const [rows] = await db.query(sql, params);
        return rows || [];
    }

    async function archiveCategoryContext(mySiteId, compId) {
        const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ? LIMIT 1', [mySiteId]);
        if (!sites.length) {
            const err = new Error('Сайт не найден');
            err.status = 404;
            throw err;
        }
        const counts = await archiveCmsCounts(mySiteId, compId);
        const ids = counts.map((row) => Number(row.cms_id)).filter((n) => Number.isFinite(n) && n > 0);
        const index = await getArchiveParentCategoryIndex(db, sites[0], ids);
        return { categories: summarizeParentCategories(index, counts), index };
    }

    router.get('/manual-archive-categories', async (req, res) => {
        const mySiteId = parseInt(String(req.query.my_site_id || '').trim(), 10);
        if (!Number.isFinite(mySiteId) || mySiteId < 1) return res.status(400).json({ error: 'my_site_id required' });
        const compRaw = String(req.query.competitor_site_id || '').trim();
        const compId = compRaw === '' ? null : parseInt(compRaw, 10);
        try {
            await ensureMatchLaneTables();
            const ctx = await archiveCategoryContext(mySiteId, Number.isFinite(compId) && compId > 0 ? compId : null);
            return res.json({ data: ctx.categories });
        } catch (e) {
            const status = e && e.status ? e.status : 500;
            return res.status(status).json({ error: e.message });
        }
    });

    router.get('/manual-archive', async (req, res) => {
        const mySiteId = parseInt(String(req.query.my_site_id || '').trim(), 10);
        if (!Number.isFinite(mySiteId) || mySiteId < 1) return res.status(400).json({ error: 'my_site_id required' });
        const compRaw = String(req.query.competitor_site_id || '').trim();
        const compId = compRaw === '' ? null : parseInt(compRaw, 10);
        const parentCategoryIds = [
            ...new Set(
                String(req.query.parent_category_id || '')
                    .split(/[,\s]+/)
                    .map((part) => parseInt(part, 10))
                    .filter((n) => Number.isFinite(n) && n > 0)
            )
        ].slice(0, 40);
        const search = String(req.query.search || '').trim().slice(0, 120);
        const archiveKindRaw = String(req.query.archive_kind || req.query.kind || '').trim().toLowerCase();
        const archiveKindFilter =
            archiveKindRaw === 'markets' || archiveKindRaw === 'market' || archiveKindRaw === 'маркеты'
                ? 'markets'
                : archiveKindRaw === 'archive' || archiveKindRaw === 'архив'
                  ? 'archive'
                  : '';
        const limit = Math.max(1, Math.min(parseInt(String(req.query.limit || '100'), 10) || 100, 300));
        const offset = Math.max(0, parseInt(String(req.query.offset || '0'), 10) || 0);
        try {
            await ensureMatchLaneTables();
            const fromSql = `
                FROM match_manual_archive a
                LEFT JOIN my_products mp ON mp.id = a.my_product_id AND mp.site_id = a.my_site_id
                LEFT JOIN my_sites ms ON ms.id = a.my_site_id
                LEFT JOIN projects pr ON pr.id = a.competitor_site_id
                WHERE a.my_site_id = ?
            `;
            const p = [mySiteId];
            let whereExtra = '';
            if (Number.isFinite(compId) && compId > 0) {
                whereExtra += ' AND a.competitor_site_id = ?';
                p.push(compId);
            }
            if (archiveKindFilter) {
                whereExtra += ' AND COALESCE(a.archive_kind, ?) = ?';
                p.push('archive', archiveKindFilter);
            }
            if (search) {
                const v = `%${search}%`;
                whereExtra += ` AND (
                    mp.sku LIKE ? OR mp.name LIKE ?
                    OR a.competitor_sku LIKE ? OR a.competitor_name LIKE ?
                    OR a.note LIKE ? OR a.archived_by LIKE ?
                    OR pr.name LIKE ? OR pr.domain LIKE ?
                )`;
                p.push(v, v, v, v, v, v, v, v);
            }
            let categoryIndex = null;
            if (parentCategoryIds.length) {
                const ctx = await archiveCategoryContext(mySiteId, Number.isFinite(compId) && compId > 0 ? compId : null);
                categoryIndex = ctx.index;
                const idSet = new Set();
                for (const rootId of parentCategoryIds) {
                    for (const pid of productIdsForRoot(ctx.index, rootId)) idSet.add(pid);
                }
                const ids = [...idSet];
                if (!ids.length) {
                    whereExtra += ' AND 1 = 0';
                } else {
                    whereExtra += ` AND CAST(mp.cms_product_id AS UNSIGNED) IN (${ids.map(() => '?').join(',')})`;
                    p.push(...ids);
                }
            }
            const q = `
                SELECT a.id, a.my_site_id, a.competitor_site_id, a.my_product_id, a.competitor_sku, a.competitor_name,
                       a.note, a.archived_by, a.created_at,
                       COALESCE(NULLIF(TRIM(a.archive_kind), ''), 'archive') AS archive_kind,
                       mp.sku AS mp_sku, mp.name AS mp_name, mp.source_url AS mp_source_url,
                       mp.source_id AS mp_source_id, mp.cms_product_id AS mp_cms_product_id,
                       ms.domain AS my_site_domain, ms.cms_type AS my_site_cms_type,
                       pr.name AS comp_project_name, pr.domain AS comp_domain
                ${fromSql}
                ${whereExtra}
                ORDER BY a.id DESC LIMIT ? OFFSET ?
            `;
            const [data] = await db.query(q, [...p, limit, offset]);
            const qc = `SELECT COUNT(*) AS total ${fromSql} ${whereExtra}`;
            const [[cntRow]] = await db.query(qc, p);
            const rows = data || [];
            await enrichRowsWithMsExportStock(db, rows);
            if (!categoryIndex && rows.length) {
                const pageCmsIds = [
                    ...new Set(
                        rows
                            .map((row) => Number(row.mp_cms_product_id))
                            .filter((n) => Number.isFinite(n) && n > 0)
                    ),
                ];
                if (pageCmsIds.length) {
                    const [sites] = await db.query('SELECT * FROM my_sites WHERE id = ? LIMIT 1', [mySiteId]);
                    if (sites.length) {
                        categoryIndex = await getArchiveParentCategoryIndex(db, sites[0], pageCmsIds);
                    }
                }
            }
            if (categoryIndex) {
                for (const row of rows) {
                    const labels = parentCategoryLabelsForProduct(categoryIndex, row.mp_cms_product_id);
                    row.parent_category_ids = labels.parent_category_ids;
                    row.parent_category_names = labels.parent_category_names;
                    row.parent_category_name = labels.parent_category_name;
                }
            } else {
                for (const row of rows) {
                    row.parent_category_ids = [];
                    row.parent_category_names = [];
                    row.parent_category_name = null;
                }
            }
            return res.json({
                data: rows,
                total: Number(cntRow?.total || 0),
                limit,
                offset,
                search: search || '',
                archive_kind: archiveKindFilter || '',
                parent_category_id: parentCategoryIds.length ? parentCategoryIds.join(',') : null,
                parent_category_ids: parentCategoryIds
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.delete('/manual-archive/:id', async (req, res) => {
        const id = parseInt(String(req.params.id || '').trim(), 10);
        if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'bad id' });
        try {
            await ensureMatchLaneTables();
            const [r] = await db.query(
                'SELECT my_site_id, my_product_id, competitor_site_id FROM match_manual_archive WHERE id = ? LIMIT 1',
                [id]
            );
            if (!r.length) return res.status(404).json({ error: 'Не найдено' });
            await db.query('DELETE FROM match_manual_archive WHERE id = ?', [id]);
            await appendMatchProductLog(db, {
                my_site_id: r[0].my_site_id,
                my_product_id: r[0].my_product_id,
                competitor_site_id: r[0].competitor_site_id,
                event: 'archive_cleared',
                message: 'Запись удалена из архива после ручного отказа',
                detail: { archive_id: id }
            });
            return res.json({ success: true });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.patch('/manual-archive/:id', async (req, res) => {
        const id = parseInt(String(req.params.id || '').trim(), 10);
        if (!Number.isFinite(id) || id < 1) return res.status(400).json({ error: 'bad id' });
        const rawKind = String((req.body && (req.body.archive_kind || req.body.kind)) || '').trim().toLowerCase();
        if (rawKind !== 'archive' && rawKind !== 'markets') {
            return res.status(400).json({ error: 'archive_kind must be archive or markets' });
        }
        try {
            await ensureMatchLaneTables();
            const [r] = await db.query(
                'SELECT id, my_site_id, my_product_id, competitor_site_id, archive_kind FROM match_manual_archive WHERE id = ? LIMIT 1',
                [id]
            );
            if (!r.length) return res.status(404).json({ error: 'Не найдено' });
            const actor = await resolveActorDisplayName(req);
            await db.query(
                'UPDATE match_manual_archive SET archive_kind = ?, archived_by = ? WHERE id = ?',
                [rawKind, actor, id]
            );
            await appendMatchProductLog(db, {
                my_site_id: r[0].my_site_id,
                my_product_id: r[0].my_product_id,
                competitor_site_id: r[0].competitor_site_id,
                event: 'archive_kind_changed',
                message: rawKind === 'archive' ? 'Перенесено из маркетов в архив для менеджеров' : 'Перенесено в товары для маркетов',
                detail: { archive_id: id, from_kind: r[0].archive_kind || 'archive', to_kind: rawKind, actor }
            });
            return res.json({ success: true, id, archive_kind: rawKind });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });
    router.get('/prices-resolve-sku', async (req, res) => {
        const needle = String(req.query.sku || '').trim().slice(0, 120);
        if (!needle) return res.status(400).json({ error: 'sku required' });
        try {
            const [rows] = await db.query(
                `SELECT p.project_id AS project_id, MIN(pr.name) AS project_name
                 FROM prices p
                 INNER JOIN projects pr ON pr.id = p.project_id
                 ${SQL_PRICES_PRODUCT_JOIN}
                 WHERE p.sku IS NOT NULL AND TRIM(p.sku) <> ''
                   AND LOWER(TRIM(p.sku)) = LOWER(TRIM(?))
                   AND ${SQL_PRICES_IS_PRODUCT}
                 GROUP BY p.project_id
                 ORDER BY MIN(pr.name)
                 LIMIT 60`,
                [needle]
            );
            const count = rows.length;
            return res.json({
                data: rows,
                count,
                project_id: count === 1 ? rows[0].project_id : null,
                project_name: count === 1 ? rows[0].project_name : null
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.get('/prices-search', async (req, res) => {
        const projectId = parseInt(String(req.query.project_id || '').trim(), 10);
        const q = String(req.query.q || '').trim();
        if (!Number.isFinite(projectId) || projectId < 1) return res.status(400).json({ error: 'project_id required' });
        if (!q) return res.json({ data: [] });
        try {
            const val = `%${q.slice(0, 120)}%`;
            const lim = Math.max(1, Math.min(parseInt(String(req.query.limit || '25'), 10) || 25, 80));
            const [rows] = await db.query(
                `SELECT p.id, p.page_id, p.sku, p.product_name, p.price, p.currency, p.url, p.parsed_at
                 FROM prices p
                 ${SQL_PRICES_PRODUCT_JOIN}
                 WHERE p.project_id = ?
                   AND (p.sku LIKE ? OR p.product_name LIKE ?)
                   AND ${SQL_PRICES_IS_PRODUCT}
                 ORDER BY p.parsed_at DESC, p.id DESC LIMIT ?`,
                [projectId, val, val, lim]
            );
            return res.json({ data: rows });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    /** Старые строки лога без rejected_by в detail — подставить из product_matches (после отклонения там есть rejected_by). */
    async function enrichProductMatchLogRowsForResponse(rows, siteId) {
        if (!rows || !rows.length) return;
        const toResolve = [];
        for (const r of rows) {
            if (String(r.event || '').toLowerCase() !== 'exclusion_rejected') continue;
            let o = null;
            try {
                o = r.detail_json ? JSON.parse(r.detail_json) : {};
            } catch (_) {
                o = {};
            }
            if (!o || typeof o !== 'object') o = {};
            const rb = String(o.rejected_by || '').trim();
            if (rb && rb !== 'unknown') continue;
            const mid = parseInt(String(o.source_product_match_id || '').trim(), 10);
            if (!Number.isFinite(mid) || mid < 1) continue;
            toResolve.push({ row: r, matchId: mid, detail: o });
        }
        if (!toResolve.length) return;
        const ids = [...new Set(toResolve.map((x) => x.matchId))];
        const ph = ids.map(() => '?').join(',');
        const [pmRows] = await db.query(
            `SELECT id, rejected_by FROM product_matches WHERE my_site_id = ? AND id IN (${ph})`,
            [siteId, ...ids]
        );
        const byId = new Map((pmRows || []).map((x) => [Number(x.id), x.rejected_by]));
        for (const { row, matchId, detail } of toResolve) {
            const who = byId.get(matchId);
            const whoStr = who != null ? String(who).trim() : '';
            if (!whoStr) continue;
            detail.rejected_by = whoStr;
            row.detail_json = JSON.stringify(detail);
            const msg = String(row.message || '');
            if (!msg.includes('пользователем') && !msg.includes(whoStr)) {
                row.message = `Авто-совпадение отклонено пользователем «${whoStr}» — товар вынесен в ручную очередь`.slice(0, 512);
            }
        }
    }

    router.get('/product-match-log', async (req, res) => {
        const mySiteId = parseInt(String(req.query.my_site_id || '').trim(), 10);
        const myProductId = parseInt(String(req.query.my_product_id || '').trim(), 10);
        if (!Number.isFinite(mySiteId) || mySiteId < 1 || !Number.isFinite(myProductId) || myProductId < 1) {
            return res.status(400).json({ error: 'my_site_id and my_product_id required' });
        }
        const lim = Math.max(1, Math.min(parseInt(String(req.query.limit || '50'), 10) || 50, 200));
        try {
            await ensureMatchLaneTables();
            await ensureMatchAuditColumns();
            const [rows] = await db.query(
                `SELECT id, competitor_site_id, event, message, detail_json, created_at
                 FROM match_product_log WHERE my_site_id = ? AND my_product_id = ?
                 ORDER BY id DESC LIMIT ?`,
                [mySiteId, myProductId, lim]
            );
            await enrichProductMatchLogRowsForResponse(rows, mySiteId);
            return res.json({ data: rows });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    router.post('/manual-match/confirm', async (req, res) => {
        const mySiteId = parseInt(String(req.body.my_site_id || '').trim(), 10);
        const competitorSiteId = parseInt(String(req.body.competitor_site_id || '').trim(), 10);
        const myProductId = parseInt(String(req.body.my_product_id || '').trim(), 10);
        const competitorSku = String(req.body.competitor_sku || '').trim().slice(0, 255);
        const competitorName = String(req.body.competitor_name || '').trim().slice(0, 500);
        if (!Number.isFinite(mySiteId) || mySiteId < 1 || !Number.isFinite(competitorSiteId) || competitorSiteId < 1) {
            return res.status(400).json({ error: 'my_site_id и competitor_site_id обязательны' });
        }
        if (!Number.isFinite(myProductId) || myProductId < 1) return res.status(400).json({ error: 'my_product_id обязателен' });
        if (!competitorSku && !competitorName) {
            return res.status(400).json({ error: 'Укажите хотя бы SKU или название позиции конкурента' });
        }
        try {
            await ensureMatchLaneTables();
            await ensureMatchAuditColumns();
            await ensureProductMatchIdentitySchema();
            await ensureProductMatchesOptionalCols();
            const pack = parseMatchPackFields(req.body || {});
            if (!pack.ok) return res.status(400).json({ error: pack.error });
            const [[mp]] = await db.query(
                'SELECT id, sku, name FROM my_products WHERE id = ? AND site_id = ? AND is_active = 1 LIMIT 1',
                [myProductId, mySiteId]
            );
            if (!mp) return res.status(404).json({ error: 'Товар не найден на выбранном сайте' });
            const choice = { competitor_site_id: competitorSiteId, competitor_sku: competitorSku, competitor_name: competitorName,
                competitor_page_id: req.body.competitor_page_id, competitor_source_url: req.body.competitor_source_url };
            const source = (await loadMatchSources(db, [choice])).get(choice);
            if (!source.price) return res.status(409).json({ error: 'Карточка не найдена однозначно; выберите её заново', reason: source.reason });
            const actor = await resolveActorDisplayName(req);
            const idHash = computeMatchIdentityHash(
                mySiteId,
                competitorSiteId,
                mp.sku,
                mp.name,
                competitorSku,
                competitorName
            );
            await db.query(
                `INSERT INTO product_matches
                 (my_site_id, my_sku, my_product_name, competitor_site_id, competitor_sku, competitor_name,
                  match_type, matching_mode, confidence_score, status, confirmed_by, confirmed_at, match_identity_hash,
                  pack_qty, pack_basis, competitor_page_id, competitor_source_url)
                 VALUES (?, ?, ?, ?, ?, ?, 'manual', 'manual', 1.0000, 'confirmed', ?, NOW(), ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   status = 'confirmed',
                   confirmed_by = VALUES(confirmed_by),
                   confirmed_at = VALUES(confirmed_at),
                   match_type = 'manual',
                   matching_mode = 'manual',
                   confidence_score = 1.0000,
                   my_sku = VALUES(my_sku),
                   my_product_name = VALUES(my_product_name),
                   competitor_sku = VALUES(competitor_sku),
                   competitor_name = VALUES(competitor_name),
                   pack_qty = VALUES(pack_qty),
                   pack_basis = VALUES(pack_basis),
                   competitor_page_id = VALUES(competitor_page_id),
                   competitor_source_url = VALUES(competitor_source_url),
                   rejected_by = NULL,
                   rejected_at = NULL,
                   unlinked_by = NULL,
                   unlinked_at = NULL,
                   updated_at = CURRENT_TIMESTAMP`,
                [
                    mySiteId,
                    mp.sku || '',
                    mp.name || '',
                    competitorSiteId,
                    competitorSku || null,
                    competitorName || null,
                    actor,
                    idHash,
                    pack.pack_qty,
                    pack.pack_basis,
                    source.page_id,
                    source.url
                ]
            );
            const [[keepRow]] = await db.query(
                `SELECT id FROM product_matches
                 WHERE my_site_id = ? AND competitor_site_id = ? AND match_identity_hash = ?
                 ORDER BY (status = 'confirmed') DESC, COALESCE(confirmed_at, '1970-01-01') DESC, id ASC
                 LIMIT 1`,
                [mySiteId, competitorSiteId, idHash]
            );
            let released = { unlinked_ids: [], unlinked: 0 };
            if (keepRow && keepRow.id) {
                await db.query(
                    'DELETE FROM product_matches WHERE my_site_id = ? AND competitor_site_id = ? AND match_identity_hash = ? AND id <> ?',
                    [mySiteId, competitorSiteId, idHash, keepRow.id]
                );
                released = await unlinkOtherConfirmedForMyProduct(db, {
                    keepId: keepRow.id,
                    mySiteId,
                    competitorSiteId,
                    mySku: mp.sku,
                    myProductName: mp.name,
                    actor
                });
            }
            await clearMatchExclusionForConfirmedProduct(
                db,
                mySiteId,
                competitorSiteId,
                myProductId,
                mp.name
            );
            await db.query(
                'DELETE FROM match_manual_archive WHERE my_site_id = ? AND competitor_site_id = ? AND my_product_id = ?',
                [mySiteId, competitorSiteId, myProductId]
            );
            await appendMatchProductLog(db, {
                my_site_id: mySiteId,
                my_product_id: myProductId,
                competitor_site_id: competitorSiteId,
                event: 'manual_confirmed',
                message:
                    released.unlinked > 0
                        ? `Ручное сопоставление зафиксировано; снято других стыковок с этим конкурентом: ${released.unlinked}`
                        : 'Ручное сопоставление зафиксировано',
                detail: {
                    competitor_sku: competitorSku,
                    competitor_name: competitorName,
                    pack_qty: pack.pack_qty,
                    pack_basis: pack.pack_basis,
                    product_match_id: keepRow && keepRow.id ? keepRow.id : null,
                    unlinked_ids: released.unlinked_ids
                }
            });
            return res.json({
                success: true,
                pack_qty: pack.pack_qty,
                pack_basis: pack.pack_basis,
                unlinked_siblings: released.unlinked,
                unlinked_ids: released.unlinked_ids
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });

    /**
     * Пересвязь: подтверждённая пара конкурента с другой карточки того же SKU
     * переезжает на карточку из ручной очереди. Статус остаётся confirmed.
     */
    router.post('/manual-match/relink', async (req, res) => {
        const mySiteId = parseInt(String(req.body.my_site_id || '').trim(), 10);
        const competitorSiteId = parseInt(String(req.body.competitor_site_id || '').trim(), 10);
        const myProductId = parseInt(String(req.body.my_product_id || '').trim(), 10);
        const productMatchId = parseInt(String(req.body.product_match_id || '').trim(), 10);
        if (!Number.isFinite(mySiteId) || mySiteId < 1 || !Number.isFinite(competitorSiteId) || competitorSiteId < 1) {
            return res.status(400).json({ error: 'my_site_id и competitor_site_id обязательны' });
        }
        if (!Number.isFinite(myProductId) || myProductId < 1) {
            return res.status(400).json({ error: 'my_product_id обязателен' });
        }
        if (!Number.isFinite(productMatchId) || productMatchId < 1) {
            return res.status(400).json({ error: 'product_match_id обязателен' });
        }
        try {
            await ensureMatchLaneTables();
            await ensureMatchAuditColumns();
            await ensureProductMatchIdentitySchema();
            const [[mp]] = await db.query(
                'SELECT id, sku, name FROM my_products WHERE id = ? AND site_id = ? AND is_active = 1 LIMIT 1',
                [myProductId, mySiteId]
            );
            if (!mp) return res.status(404).json({ error: 'Товар очереди не найден' });
            const [[pm]] = await db.query(
                `SELECT id, my_site_id, competitor_site_id, my_sku, my_product_name, competitor_sku, competitor_name, status
                 FROM product_matches WHERE id = ? LIMIT 1`,
                [productMatchId]
            );
            if (!pm) return res.status(404).json({ error: 'Подтверждённая пара не найдена' });
            if (String(pm.status) !== 'confirmed') {
                return res.status(400).json({ error: 'Пересвязать можно только подтверждённую пару' });
            }
            if (Number(pm.my_site_id) !== mySiteId || Number(pm.competitor_site_id) !== competitorSiteId) {
                return res.status(400).json({ error: 'Пара относится к другому сайту или конкуренту' });
            }
            const actor = await resolveActorDisplayName(req);
            const idHash = computeMatchIdentityHash(
                mySiteId,
                competitorSiteId,
                mp.sku,
                mp.name,
                pm.competitor_sku,
                pm.competitor_name
            );
            await db.query(
                `DELETE FROM product_matches
                 WHERE my_site_id = ? AND competitor_site_id = ? AND match_identity_hash = ? AND id <> ?`,
                [mySiteId, competitorSiteId, idHash, productMatchId]
            );
            await db.query(
                `UPDATE product_matches
                    SET my_sku = ?,
                        my_product_name = ?,
                        match_type = 'manual',
                        matching_mode = 'manual',
                        confidence_score = 1.0000,
                        status = 'confirmed',
                        confirmed_by = ?,
                        confirmed_at = NOW(),
                        unlinked_by = NULL,
                        unlinked_at = NULL,
                        rejected_by = NULL,
                        rejected_at = NULL,
                        match_identity_hash = ?,
                        updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?`,
                [
                    mp.sku || '',
                    mp.name || '',
                    actor,
                    idHash,
                    productMatchId
                ]
            );
            const released = await unlinkOtherConfirmedForMyProduct(db, {
                keepId: productMatchId,
                mySiteId,
                competitorSiteId,
                mySku: mp.sku,
                myProductName: mp.name,
                actor
            });
            await clearMatchExclusionForConfirmedProduct(
                db,
                mySiteId,
                competitorSiteId,
                myProductId,
                mp.name
            );
            await appendMatchProductLog(db, {
                my_site_id: mySiteId,
                my_product_id: myProductId,
                competitor_site_id: competitorSiteId,
                event: 'manual_relinked',
                message:
                    'Пересвязь: конкурент перенесён с другой карточки того же артикула (' +
                    String(pm.my_product_name || pm.my_sku || '').trim() +
                    ')' +
                    (released.unlinked > 0
                        ? `; снято других стыковок с этим конкурентом: ${released.unlinked}`
                        : ''),
                detail: {
                    product_match_id: productMatchId,
                    from_sku: pm.my_sku,
                    from_name: pm.my_product_name,
                    competitor_sku: pm.competitor_sku,
                    competitor_name: pm.competitor_name,
                    unlinked_ids: released.unlinked_ids
                }
            });
            return res.json({
                success: true,
                product_match_id: productMatchId,
                my_product_id: myProductId,
                unlinked_siblings: released.unlinked,
                unlinked_ids: released.unlinked_ids
            });
        } catch (e) {
            return res.status(500).json({ error: e.message || 'Ошибка пересвязи' });
        }
    });

    router.post('/manual-match/archive', async (req, res) => {
        try {
            const identity = parseManualQueueRowIdentity(req.body);
            await ensureMatchLaneTables();
            const actor = await resolveActorDisplayName(req);
            return res.json(await mutateManualQueueRow(identity, {
                action: 'archive', actor,
                note: String(req.body.note || '').trim().slice(0, 500),
                competitorSku: String(req.body.competitor_sku || '').trim().slice(0, 255),
                competitorName: String(req.body.competitor_name || '').trim().slice(0, 500),
                archiveKind: normalizeArchiveKind(req.body.archive_kind || req.body.kind || 'archive')
            }));
        } catch (e) {
            return res.status(e.status || 500).json({ error: e.message });
        }
    });

    router.watchdogTick = async function watchdogTick() {
        await cleanupStaleRunningJobs(600);
    };

    /** Вынесено из GET /list: создание индексов на больших таблицах не должно блокировать загрузку страницы. */
    router.warmupMatchingIndexes = async function warmupMatchingIndexes() {
        await ensureMatchesPerfIndexes();
        await ensureProductMatchIdentitySchema();
    };

    return router;
};
