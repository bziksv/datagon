'use strict';

const DECISIONS = new Set(['keep', 'keep_as_is', 'discontinued', 'not_supplied', 'deactivate', 'add_site', 'do_not_add', 'needs_review']);
const CHECK_KEYS = new Set(['name', 'sku', 'brand', 'country', 'dealmed']);
const CHECK_STATUSES = new Set(['unreviewed', 'ok', 'mismatch', 'na']);
const COMMENT_SCOPES = new Set(['general', 'review', ...CHECK_KEYS]);

function badRequest(message) {
    const error = new Error(message);
    error.status = 400;
    return error;
}

function validateDecision(body) {
    const decision = String(body.decision || '').trim();
    const note = String(body.note || '').trim().slice(0, 500);
    if (decision && !DECISIONS.has(decision)) throw badRequest('Неизвестное решение');
    if (decision === 'needs_review' && !note) throw badRequest('Для уточнения нужен комментарий');
    let replacementKind = null;
    let replacementUrl = null;
    if (decision === 'discontinued') {
        // NULL is deliberately retained for legacy callers: their free-text note is not a URL.
        if (body.replacement_kind != null) {
            replacementKind = String(body.replacement_kind).trim();
            if (!['none', 'url'].includes(replacementKind)) throw badRequest('Неизвестный вид замены');
        }
        const rawUrl = String(body.replacement_url || '').trim();
        if (replacementKind === 'url') {
            let url;
            try { url = new URL(rawUrl); } catch (_) { throw badRequest('Укажите URL аналога (http/https)'); }
            if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || rawUrl.length > 2048) {
                throw badRequest('Укажите URL аналога (http/https, без пароля)');
            }
            replacementUrl = rawUrl;
        } else if (rawUrl) {
            throw badRequest('URL допустим только для replacement_kind=url');
        }
        if (replacementKind === null && !note) throw badRequest('Для «Снят / аналог» нужен комментарий или явный вид замены');
    } else if (body.replacement_kind != null || String(body.replacement_url || '').trim()) {
        throw badRequest('Замена допустима только для discontinued');
    }
    return { decision, note, replacementKind, replacementUrl };
}

function parseChecks(raw) {
    let value = raw;
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch (_) { value = {}; }
    }
    const result = {};
    for (const key of CHECK_KEYS) {
        result[key] = value && CHECK_STATUSES.has(value[key]) ? value[key] : 'unreviewed';
    }
    return result;
}

function canAccessReview(row, who) {
    return !!(who.isAdmin || who.isContentHead || (who.id > 0 &&
        (Number(row.sales_user_id) === who.id || Number(row.content_user_id) === who.id)));
}

function decisionWorkflow(decision) {
    if (decision === 'needs_review') return { status: 'with_sales', contentStatus: null };
    if (decision === 'keep_as_is' || decision === 'do_not_add') return { status: 'done', contentStatus: null };
    return { status: 'with_content', contentStatus: 'new' };
}

function siteAction(decision, replacementKind) {
    if (decision === 'discontinued' && replacementKind === 'none') return 'deactivate';
    if (decision === 'keep') return 'activate';
    if (['discontinued', 'not_supplied', 'deactivate'].includes(decision)) return decision;
    // These decisions are workflow-only, never creation or a default deactivation.
    return null;
}

module.exports = { DECISIONS, CHECK_KEYS, CHECK_STATUSES, COMMENT_SCOPES, badRequest, validateDecision, parseChecks, canAccessReview, decisionWorkflow, siteAction };
