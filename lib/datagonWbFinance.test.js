'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const wb = require('./datagonWbFinance');

test('canSubsetSum finds week + day-cut that equal withdraw_delta', () => {
    assert.equal(wb.canSubsetSum([490741.14, 170395.86, 541679.82], 661137), true);
    assert.equal(wb.canSubsetSum([490741.14, 541679.82], 661137), false);
});

test('amountAlreadyTracked: exact open match', () => {
    assert.equal(wb.amountAlreadyTracked(661137, [661137, 743277.64], [], []), true);
});

test('amountAlreadyTracked: week covered by larger withdraw_delta via day-cut remainder', () => {
    const weeks = [541679.82, 490741.14, 170395.86, 743277.64, 533825.48];
    assert.equal(
        wb.amountAlreadyTracked(490741.14, [661137, 743277.64, 541679.82], [], weeks),
        true
    );
    assert.equal(
        wb.amountAlreadyTracked(541679.82, [661137, 743277.64], [], weeks),
        false
    );
});

test('voidBankPaymentCoveredByWithdrawDeltas voids the ghost week under withdraw_delta', async () => {
    const store = new Map([
        [
            24,
            {
                id: 24,
                amount: 541679.82,
                status: 'open',
                source: 'bank_payment_sum',
                note: 'week 2026-10-18..2026-10-24',
            },
        ],
        [
            25,
            {
                id: 25,
                amount: 490741.14,
                status: 'open',
                source: 'bank_payment_sum',
                note: 'week 2026-10-25..2026-10-30',
            },
        ],
        [
            26,
            {
                id: 26,
                amount: 661137,
                status: 'open',
                source: 'withdraw_delta',
                note: 'fw 661137→0',
            },
        ],
    ]);
    const db = {
        async query(sql, params) {
            if (/FROM dg_mp_wb_payout_inflight[\s\S]*status = 'open'/i.test(sql)) {
                return [[...store.values()].filter((r) => r.status === 'open'), []];
            }
            if (/FROM dg_mp_wb_sales_report/i.test(sql)) {
                return [
                    [
                        {
                            date_from: '2026-10-18',
                            date_to: '2026-10-24',
                            bank_sum: 541679.82,
                            for_pay_sum: 0,
                        },
                        {
                            date_from: '2026-10-25',
                            date_to: '2026-10-30',
                            bank_sum: 490741.14,
                            for_pay_sum: 0,
                        },
                        {
                            date_from: '2026-10-31',
                            date_to: '2026-10-31',
                            bank_sum: 170395.86,
                            for_pay_sum: 0,
                        },
                        {
                            date_from: '2026-11-01',
                            date_to: '2026-11-07',
                            bank_sum: 743277.64,
                            for_pay_sum: 0,
                        },
                    ],
                    [],
                ];
            }
            if (/UPDATE dg_mp_wb_payout_inflight/i.test(sql) && /status = 'void'/i.test(sql)) {
                const id = params[1];
                const row = store.get(id);
                assert.ok(row);
                row.status = 'void';
                row.note = params[0];
                return [{ affectedRows: 1 }, []];
            }
            return [[], []];
        },
    };
    const res = await wb.voidBankPaymentCoveredByWithdrawDeltas(db);
    assert.equal(res.voided, 1);
    assert.equal(res.items[0].id, 25);
    assert.equal(store.get(25).status, 'void');
    assert.equal(store.get(24).status, 'open');
    assert.equal(store.get(26).status, 'open');
    assert.match(store.get(25).note, /покрыто withdraw_delta #26/);
});

test('sync meta bumped to 1.2.3', () => {
    const meta = wb.getWbFinanceSyncMeta();
    assert.equal(meta.version, '1.2.3');
    assert.equal(meta.revision, 7);
});
