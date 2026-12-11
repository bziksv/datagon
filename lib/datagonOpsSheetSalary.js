'use strict';

/**
 * Оклад для ops-sheet с окт. 2026: live-расчёт из графика работы
 * (ws_work_log + ws_employee_comp), тот же base что «Оклад с учетом отработанных дней».
 * Без записи в ws_payroll_entry.
 */

const calc = require('./datagonWorkScheduleCalc');
const empComp = require('./datagonWorkScheduleComp');
const { OPS_AUTO_FROM, isOpsAutoEra, round2 } = require('./opsSheetCalc');

function pad2(n) {
    return String(n).padStart(2, '0');
}

function monthBounds(year, month) {
    const ym = `${year}-${pad2(month)}`;
    const dim = calc.daysInMonthYm(ym);
    return {
        ym,
        from: `${ym}-01`,
        to: `${ym}-${pad2(dim)}`,
    };
}

function autoMonthRange(year) {
    const y = Number(year);
    if (!Number.isFinite(y)) return null;
    if (y > OPS_AUTO_FROM.year) return { fromMonth: 1, toMonth: 12 };
    if (y < OPS_AUTO_FROM.year) return null;
    return { fromMonth: OPS_AUTO_FROM.month, toMonth: 12 };
}

/**
 * @returns {Promise<Record<string, { base_salary: number|null, salary_rate: number, pay_type: string, worked_days: number, norm_days: number, hours_worked: number, has_card: boolean, active: boolean }>>}
 * ключ `${user_id}:${month}`
 */
async function fetchWorkScheduleSalariesForYear(db, year, managerUserIds) {
    const out = {};
    const range = autoMonthRange(year);
    const mids = (managerUserIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0);
    if (!range || !mids.length) return out;

    const y = Number(year);
    const rangeFrom = monthBounds(y, range.fromMonth).from;
    const rangeTo = monthBounds(y, range.toMonth).to;

    let emps;
    try {
        const [rows] = await db.query(
            `SELECT e.id, e.user_id, e.salary, e.pay_type,
                    DATE_FORMAT(e.hire_date, '%Y-%m-%d') AS hire_date,
                    DATE_FORMAT(e.fire_date, '%Y-%m-%d') AS fire_date,
                    e.personal_schedule_type, e.personal_work_hours_per_day,
                    e.personal_rate_full_hours, e.personal_rate_half_hours,
                    e.personal_premium_rule_json,
                    d.schedule_type, d.norm_hours, d.rate_full_hours, d.rate_half_hours,
                    d.premium_rule_json AS dept_premium_rule_json
               FROM ws_employee e
               INNER JOIN ws_department d ON d.id = e.department_id
              WHERE e.user_id IN (?)`,
            [mids]
        );
        emps = rows || [];
    } catch (e) {
        if (e && (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146)) return out;
        throw e;
    }
    if (!emps.length) return out;

    const empIds = emps.map((e) => Number(e.id)).filter((id) => id > 0);
    const byUser = {};
    emps.forEach((e) => {
        byUser[Number(e.user_id)] = e;
    });

    let logs = [];
    let comps = [];
    try {
        const [logRows] = await db.query(
            `SELECT employee_id,
                    DATE_FORMAT(work_date, '%Y-%m-%d') AS work_ymd,
                    type, rate, hours_worked, hours_bitcop
               FROM ws_work_log
              WHERE employee_id IN (?)
                AND work_date BETWEEN ? AND ?`,
            [empIds, rangeFrom, rangeTo]
        );
        logs = logRows || [];
        const [compRows] = await db.query(
            `SELECT id, employee_id,
                    DATE_FORMAT(date_from, '%Y-%m-%d') AS date_from,
                    DATE_FORMAT(date_to, '%Y-%m-%d') AS date_to,
                    pay_type, salary, premium_rule_json
               FROM ws_employee_comp
              WHERE employee_id IN (?)
                AND date_from <= ?
                AND (date_to IS NULL OR date_to >= ?)
              ORDER BY date_from ASC, id ASC`,
            [empIds, rangeTo, rangeFrom]
        );
        comps = (compRows || []).map((r) => empComp.normalizeRow(r)).filter(Boolean);
    } catch (e) {
        if (e && (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146)) return out;
        throw e;
    }

    const logsByEmp = {};
    logs.forEach((L) => {
        const eid = Number(L.employee_id);
        if (!logsByEmp[eid]) logsByEmp[eid] = [];
        logsByEmp[eid].push(L);
    });
    const compsByEmp = {};
    comps.forEach((c) => {
        const eid = Number(c.employee_id);
        if (!compsByEmp[eid]) compsByEmp[eid] = [];
        compsByEmp[eid].push(c);
    });

    const normCache = {};
    for (let month = range.fromMonth; month <= range.toMonth; month += 1) {
        if (!isOpsAutoEra(y, month)) continue;
        const { ym, from, to } = monthBounds(y, month);
        for (const emp of emps) {
            const uid = Number(emp.user_id);
            const eid = Number(emp.id);
            const key = `${uid}:${month}`;
            const hire = emp.hire_date ? String(emp.hire_date) : null;
            const fire = emp.fire_date ? String(emp.fire_date) : null;
            const active = (!hire || hire <= to) && (!fire || fire >= from);
            if (!active) {
                out[key] = {
                    base_salary: null,
                    salary_rate: 0,
                    pay_type: calc.normalizePayType(emp.pay_type),
                    worked_days: 0,
                    norm_days: 0,
                    hours_worked: 0,
                    has_card: true,
                    active: false,
                };
                continue;
            }

            const thr = calc.resolveEmployeeThresholds(emp, emp);
            const st = thr.scheduleType || emp.schedule_type || '5/2';
            if (normCache[st] == null) {
                // eslint-disable-next-line no-await-in-loop
                normCache[st] = await calc.monthNormDays(db, ym, st);
            }
            const normDays = Number(normCache[st]) || 21;
            const empComps = compsByEmp[eid] || [];
            const monthLogs = (logsByEmp[eid] || []).filter((L) => {
                const d = String(L.work_ymd || '');
                return d >= from && d <= to;
            });
            const monthComps = empComps.filter((c) => {
                const df = c.date_from || '';
                const dt = c.date_to;
                return df <= to && (dt == null || dt >= from);
            });
            const onFirst = empComp.pickCompOnDate(monthComps, from, emp);
            const payBits = empComp.computePayFromLogs(
                monthLogs,
                monthComps,
                emp,
                { premium_rule_json: emp.dept_premium_rule_json },
                normDays
            );
            out[key] = {
                base_salary: round2(payBits.base),
                salary_rate: Number(onFirst && onFirst.salary) || Number(emp.salary) || 0,
                pay_type: calc.normalizePayType(onFirst && onFirst.pay_type),
                worked_days: payBits.worked_days,
                norm_days: normDays,
                hours_worked: payBits.hours_worked,
                has_card: true,
                active: true,
            };
        }

        // менеджеры без карточки ws_employee
        mids.forEach((uid) => {
            const key = `${uid}:${month}`;
            if (out[key]) return;
            if (byUser[uid]) return;
            out[key] = {
                base_salary: null,
                salary_rate: 0,
                pay_type: 'salary',
                worked_days: 0,
                norm_days: 0,
                hours_worked: 0,
                has_card: false,
                active: false,
            };
        });
    }

    return out;
}

module.exports = {
    fetchWorkScheduleSalariesForYear,
    autoMonthRange,
};
