/**
 * Курсы ЦБ РФ (cbr-xml-daily.ru) — общий кэш для «Мои товары» / «Цены сети».
 * Берём курс, который действует сегодня по Москве. ЦБ публикует завтрашний
 * курс заранее: если Date в ответе позже текущей даты МСК — берём Previous.
 */
const axios = require('axios');

let fxRatesCache = {
    usd_to_rub: 90,
    eur_to_rub: 100,
    updated_at: null,
    source: 'fallback',
    cbr_date: null,
    fetched_on: null,
};

let fxAutoUpdateStarted = false;
let inflight = null;

function moscowYmd(date) {
    const d = date instanceof Date ? date : new Date();
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Moscow',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(d);
}

function cbrDateYmd(raw) {
    const m = String(raw || '')
        .trim()
        .match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
}

function valuteRate(node, usePrevious) {
    if (!node || typeof node !== 'object') return NaN;
    const primary = Number(usePrevious ? node.Previous : node.Value);
    if (Number.isFinite(primary) && primary > 0) return primary;
    const fallback = Number(usePrevious ? node.Value : node.Previous);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : NaN;
}

/**
 * Курс на календарную дату Москвы.
 * daily_json.Date — дата действия Value; вечером ЦБ уже кладёт завтрашний курс.
 */
function pickCbrRatesForMoscowToday(data, todayYmd) {
    const today = todayYmd || moscowYmd();
    const publishedYmd = cbrDateYmd(data && data.Date);
    const previousYmd = cbrDateYmd(data && data.PreviousDate);
    const usePrevious = Boolean(publishedYmd && publishedYmd > today);
    const usd = valuteRate(data && data.Valute && data.Valute.USD, usePrevious);
    const eur = valuteRate(data && data.Valute && data.Valute.EUR, usePrevious);
    const cbrDate = usePrevious ? previousYmd || today : publishedYmd || today;
    return {
        usd_to_rub: usd,
        eur_to_rub: eur,
        cbr_date: cbrDate,
        used_previous: usePrevious,
    };
}

function snapshotFx() {
    return {
        usd_to_rub: Number(fxRatesCache.usd_to_rub || 90),
        eur_to_rub: Number(fxRatesCache.eur_to_rub || 100),
        updated_at: fxRatesCache.updated_at,
        source: fxRatesCache.source || 'fallback',
        cbr_date: fxRatesCache.cbr_date || null,
    };
}

async function updateFxRates() {
    try {
        const { data } = await axios.get('https://www.cbr-xml-daily.ru/daily_json.js', { timeout: 8000 });
        const picked = pickCbrRatesForMoscowToday(data);
        if (Number.isFinite(picked.usd_to_rub) && Number.isFinite(picked.eur_to_rub) && picked.usd_to_rub > 0 && picked.eur_to_rub > 0) {
            fxRatesCache = {
                usd_to_rub: picked.usd_to_rub,
                eur_to_rub: picked.eur_to_rub,
                updated_at: new Date().toISOString(),
                source: 'cbr',
                cbr_date: picked.cbr_date,
                fetched_on: moscowYmd(),
            };
            return true;
        }
    } catch (_) {
        /* keep last */
    }
    return false;
}

function ensureFxAutoUpdater() {
    if (fxAutoUpdateStarted) return;
    fxAutoUpdateStarted = true;
    updateFxRates().catch(() => {});
    setInterval(() => {
        updateFxRates().catch(() => {});
    }, 60 * 60 * 1000);
}

/** Актуальный снимок: если кэш старше ~6 ч, fallback или сменилась дата МСК — обновляем. */
async function getFxRates(opts) {
    const o = opts || {};
    ensureFxAutoUpdater();
    const today = moscowYmd();
    const ageMs = fxRatesCache.updated_at
        ? Date.now() - new Date(fxRatesCache.updated_at).getTime()
        : Infinity;
    const stale = !Number.isFinite(ageMs) || ageMs > 6 * 60 * 60 * 1000;
    const dayChanged = Boolean(fxRatesCache.fetched_on && fxRatesCache.fetched_on !== today);
    const need =
        o.force === true || fxRatesCache.source === 'fallback' || stale || dayChanged;
    if (need) {
        if (!inflight) {
            inflight = updateFxRates().finally(() => {
                inflight = null;
            });
        }
        await inflight;
    }
    return snapshotFx();
}

function normalizeCurrency(currency) {
    const cur = String(currency || 'RUB')
        .trim()
        .toUpperCase();
    if (cur === 'RUR' || cur === '₽' || cur === 'РУБ' || cur === 'РУБ.') return 'RUB';
    if (cur === '$' || cur === 'USD.') return 'USD';
    if (cur === '€' || cur === 'EUR.') return 'EUR';
    return cur || 'RUB';
}

/** Цена → рубли по курсу (как в my-products gap). */
function toRub(price, currency, fx) {
    const value = Number(price);
    if (!Number.isFinite(value)) return null;
    const rates = fx || snapshotFx();
    const usdRate = Math.max(0.0001, Number(rates.usd_to_rub || 90));
    const eurRate = Math.max(0.0001, Number(rates.eur_to_rub || 100));
    const cur = normalizeCurrency(currency);
    if (cur === 'RUB') return value;
    if (cur === 'USD') return value * usdRate;
    if (cur === 'EUR') return value * eurRate;
    return value;
}

/**
 * Рубли → валюта товара.
 * Если передан rate из Webasyst `shop_currency` (primary = price * rate) — делим на rate.
 * Иначе USD/EUR через ЦБ; неизвестную валюту не конвертируем (null).
 */
function fromRub(rubValue, targetCurrency, fx, shopRate) {
    const n = Number(rubValue);
    if (!Number.isFinite(n)) return null;
    const cur = normalizeCurrency(targetCurrency);
    if (cur === 'RUB') return n;
    const waRate = Number(shopRate);
    if (Number.isFinite(waRate) && waRate > 0) return n / waRate;
    const rates = fx || snapshotFx();
    const usdRate = Math.max(0.0001, Number(rates.usd_to_rub || 90));
    const eurRate = Math.max(0.0001, Number(rates.eur_to_rub || 100));
    if (cur === 'USD') return n / usdRate;
    if (cur === 'EUR') return n / eurRate;
    return null;
}

module.exports = {
    getFxRates,
    updateFxRates,
    ensureFxAutoUpdater,
    snapshotFx,
    toRub,
    fromRub,
    normalizeCurrency,
    moscowYmd,
    pickCbrRatesForMoscowToday,
};
