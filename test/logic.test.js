const assert = require('assert');
const L = require('../logic.js');

const uob = { id: 'ch_uob_one', kind: 'credit_card', cycle_start_day: 5, due_day: 31, settle_rule: 'card_split' };
const ktc = { id: 'ch_ktc', kind: 'credit_card', cycle_start_day: 17, due_day: 31, settle_rule: 'card_split' };
const pp = { id: 'ch_promptpay', kind: 'promptpay', settle_rule: 'owe' };
const chById = { ch_uob_one: uob, ch_ktc: ktc, ch_promptpay: pp };

// billing cycle matches the old sheet's "รอบจ่าย"
assert.strictEqual(L.billingCycle('2025-10-08', uob), 'Nov-25');
assert.strictEqual(L.billingCycle('2025-11-04', uob), 'Nov-25');
assert.strictEqual(L.billingCycle('2025-11-05', uob), 'Dec-25');
assert.strictEqual(L.billingCycle('2025-10-21', ktc), 'Nov-25');
assert.strictEqual(L.billingCycle('2025-12-20', ktc), 'Jan-26');
assert.strictEqual(L.billingCycle('2025-12-20', pp), 'Dec-25');

// due day 31 -> last day of shorter months
assert.strictEqual(L.dueDate(uob, 'Nov-26'), '2026-11-30');
assert.strictEqual(L.dueDate(uob, 'Feb-28'), '2028-02-29');
assert.strictEqual(L.dueDate(uob, 'Feb-27'), '2027-02-28');
assert.strictEqual(L.dueDate(uob, 'Dec-26'), '2026-12-31');

// who owes whom (non-card only): split_a_pct encodes the pay-back amount
const txs = [
  { date: '2026-11-01', amount: 100, channel_id: 'ch_promptpay', paid_by: 'A', split_a_pct: 50 }, // B owes A 50
  { date: '2026-11-02', amount: 300, channel_id: 'ch_promptpay', paid_by: 'B', split_a_pct: 100 }, // A owes B 300
  { date: '2026-11-03', amount: 999, channel_id: 'ch_uob_one', paid_by: 'A', split_a_pct: 50, billing_cycle: 'Dec-26' }, // card: ignored
  { date: '2026-11-04', amount: 80, channel_id: 'ch_promptpay', paid_by: '', split_a_pct: '' }, // not filled: skipped
];
let o = L.owe(txs, chById, []);
assert.deepStrictEqual(o, { aOwesB: 250, skipped: 1 });
o = L.owe(txs, chById, [{ kind: 'repay', from: 'A', to: 'B', amount: 200 }]);
assert.strictEqual(o.aOwesB, 50);

// card bill shares
const bill = L.cardBill(txs.concat([{ amount: 1, channel_id: 'ch_uob_one', billing_cycle: 'Dec-26', split_a_pct: '' }]), uob, 'Dec-26',
  [{ kind: 'card_payment', cycle_or_ref: 'ch_uob_one|Dec-26', from: 'A', amount: 100 }]);
assert.strictEqual(bill.total, 1000); assert.strictEqual(bill.a, 999); assert.strictEqual(bill.b, 0);
assert.strictEqual(bill.unknown, 1); assert.strictEqual(bill.leftA, 899); assert.strictEqual(bill.leftB, 0); assert.strictEqual(bill.due, '2026-12-31');

// card bill follows the payer even if an old split value is stored
const b2 = L.cardBill([{ amount: 200, channel_id: 'ch_ktc', billing_cycle: 'Jan-27', paid_by: 'B', split_a_pct: 50 }], ktc, 'Jan-27', []);
assert.strictEqual(b2.b, 200); assert.strictEqual(b2.a, 0);
assert.strictEqual(L.hasPayer({ paid_by: 'A' }), true); assert.strictEqual(L.hasPayer({ paid_by: '' }), false);

// month summary and helpers
const s = L.monthSummary(txs, '2026-11', chById);
assert.strictEqual(s.total, 1479); assert.strictEqual(s.count, 4); assert.strictEqual(s.unknown, 80);
assert.strictEqual(L.addMonths('2026-11', 2), '2027-01');
assert.strictEqual(L.addMonths('2026-01', -1), '2025-12');
assert.strictEqual(L.labelOfYm('2026-11'), 'Nov-26');
assert.strictEqual(L.nextMonthly('2026-01-31', 31), '2026-02-28');
assert.strictEqual(L.nextMonthly('2026-12-05', 5), '2027-01-05');
assert.strictEqual(L.dueRecurring([{ next_date: '2026-11-27', active: true }, { next_date: '2026-12-01', active: true }], '2026-11-27').length, 1);
console.log('logic tests passed');

// pay-back amount round-trips through split_a_pct
for (const [payer, amt, back] of [['A', 500, 250], ['B', 333, 100], ['A', 1234.56, 0.01], ['B', 77.7, 77.7], ['A', 10, 0]]) {
  const t = { paid_by: payer, amount: amt, split_a_pct: L.splitFromRepay(payer, amt, back) };
  assert.strictEqual(L.repayOf(t), back, payer + ' ' + amt + ' ' + back);
}
assert.strictEqual(L.repayOf({ paid_by: 'A', amount: 500, split_a_pct: '' }), 0);
o = L.owe([{ amount: 500, channel_id: 'ch_promptpay', paid_by: 'A', split_a_pct: L.splitFromRepay('A', 500, 200) }], chById, []);
assert.strictEqual(o.aOwesB, -200); // B owes A 200
console.log('repay tests passed');

// outstanding items
{
  const debts = [
    { id: 'd1', principal: 1000, debtor: 'B', creditor: 'A', group: 'loan', status: 'open' },
    { id: 'd2', principal: 500, debtor: 'B', creditor: '', group: 'loan', status: 'open' },
    { id: 'd3', principal: 300, debtor: 'B', creditor: 'A', group: 'monthly', status: 'open' },
    { id: 'd4', principal: 900, debtor: 'B', creditor: 'A', group: 'monthly', status: 'closed' }];
  const insts = [
    { debt_id: 'd1', principal_part: 250, interest_part: '' },
    { debt_id: 'd1', principal_part: 100, interest_part: 0, deleted_at: '2026-11-27T10:00:00' },
    { debt_id: 'd2', principal_part: 200, interest_part: 15.5 }];
  const s1 = L.debtStats(debts[0], insts);
  assert.deepStrictEqual([s1.paid, s1.remaining, s1.count], [250, 750, 1]);
  const s2 = L.debtStats(debts[1], insts);
  assert.deepStrictEqual([s2.paid, s2.interest, s2.remaining], [200, 15.5, 300]);
  assert.deepStrictEqual(L.debtTotals(debts, insts), { 'B>A': 1050, 'B>': 300 });
  assert.deepStrictEqual(L.debtTotals(debts, insts, 'monthly'), { 'B>A': 300 });
  // overpaid never shows negative
  assert.strictEqual(L.debtStats({ id: 'x', principal: 100 }, [{ debt_id: 'x', principal_part: 120 }]).remaining, 0);
}
// next statement cut and approximate card usage
assert.strictEqual(L.nextCut(uob, '2026-11-27'), '2026-12-05');
assert.strictEqual(L.nextCut(uob, '2026-11-04'), '2026-11-05');
assert.strictEqual(L.nextCut(ktc, '2026-12-17'), '2027-01-17');
assert.strictEqual(L.nextCut(pp, '2026-12-17'), null);
{
  const a = Object.assign({ limit_group: 'G', credit_limit: 1000 }, uob);
  const b = { id: 'ch_b', kind: 'credit_card', cycle_start_day: 5, due_day: 31, limit_group: 'G', credit_limit: 1000 };
  const txs = [
    { channel_id: 'ch_uob_one', amount: 100, billing_cycle: 'Dec-26' },
    { channel_id: 'ch_b', amount: 50, billing_cycle: 'Nov-26' },
    { channel_id: 'ch_b', amount: 70, billing_cycle: 'Oct-26' },
    { channel_id: 'ch_promptpay', amount: 999, billing_cycle: 'Dec-26' }];
  const u = L.cardUsage(txs, [a, b, pp], a, '2026-11-27');
  assert.deepStrictEqual([u.used, u.left, u.members.length], [150, 850, 2]);
}
console.log('debt and card tests passed');
// moving an item to another billing cycle
assert.strictEqual(L.shiftCycle('Dec-26', 1), 'Jan-27');
assert.strictEqual(L.shiftCycle('Jan-27', -1), 'Dec-26');
assert.strictEqual(L.ymOfCycle('Mar-27'), '2027-03');
assert.ok(L.isCycle('Nov-26') && !L.isCycle('') && !L.isCycle('2026-11'));
// PromptPay: both directions, netted the same way as owe()
{
  const chs = { pp: { id: 'pp', kind: 'promptpay', settle_rule: 'owe' }, c: { id: 'c', kind: 'credit_card', settle_rule: 'card_split' } };
  const txs = [
    { id: 1, channel_id: 'pp', amount: 1000, paid_by: 'A', split_a_pct: 0 },     // B owes A 1000
    { id: 2, channel_id: 'pp', amount: 300, paid_by: 'A', split_a_pct: 50 },     // B owes A 150
    { id: 3, channel_id: 'pp', amount: 400, paid_by: 'B', split_a_pct: 100 },    // A owes B 400
    { id: 4, channel_id: 'pp', amount: 80, paid_by: 'B', split_a_pct: 0 },       // nothing back
    { id: 5, channel_id: 'c', amount: 999, paid_by: 'A', split_a_pct: 100 },     // card: ignored
    { id: 6, channel_id: 'pp', amount: 50 }];                                     // no payer yet
  const st = [{ kind: 'repay', from: 'B', to: 'A', amount: 200 }, { kind: 'repay', from: 'A', to: 'B', amount: 100 }, { kind: 'card_payment', from: 'A', to: 'card', amount: 5 }];
  const d = L.oweDetail(txs, chs, st);
  assert.deepStrictEqual([d.bOwesA, d.aOwesB, d.sentBA, d.sentAB, d.skipped], [1150, 400, 200, 100, 1]);
  assert.deepStrictEqual([d.itemsBOwesA.length, d.itemsAOwesB.length, d.repays.length], [2, 1, 2]);
  assert.strictEqual(d.net, L.owe(txs, chs, st).aOwesB);
  assert.strictEqual(d.net, -650); // B owes A 1150-200 = 950, A owes B 400-100 = 300 -> B sends A 650
}
console.log('cycle move and both-direction tests passed');
// overdue card bills (shown on the outstanding tab)
{
  const u = { id: 'u', kind: 'credit_card', settle_rule: 'card_split', cycle_start_day: 5, due_day: 30, active: true };
  const txs = [
    { channel_id: 'u', amount: 300, paid_by: 'B', billing_cycle: 'Nov-26' },
    { channel_id: 'u', amount: 100, paid_by: 'A', billing_cycle: 'Nov-26' },
    { channel_id: 'u', amount: 50, paid_by: 'B', billing_cycle: 'Oct-26' },   // before tracking starts
    { channel_id: 'u', amount: 70, paid_by: 'B', billing_cycle: 'Dec-26' }];  // not due yet
  const st = [{ kind: 'card_payment', from: 'A', to: 'card', amount: 100, cycle_or_ref: 'u|Nov-26' }];
  assert.deepStrictEqual(L.overdueBills(txs, [u], st, '2026-11-30', '2026-11'), []);
  const od = L.overdueBills(txs, [u], st, '2026-12-01', '2026-11');
  assert.deepStrictEqual(od.map(x => [x.label, x.bill.leftA, x.bill.leftB]), [['Nov-26', 0, 300]]);
  st.push({ kind: 'card_payment', from: 'B', to: 'card', amount: 300, cycle_or_ref: 'u|Nov-26' });
  assert.deepStrictEqual(L.overdueBills(txs, [u], st, '2026-12-01', '2026-11'), []);
}
console.log('overdue tests passed');
// amounts still waiting for the statement (MRT taps)
{
  const txs = [
    { id: 1, date: '2026-11-10', description: 'MRT', amount: 22, channel_id: 'one' },
    { id: 2, date: '2026-11-12', description: 'mrt', amount: 34, channel_id: 'ktc' },
    { id: 3, date: '2026-11-14', description: 'MRT', amount: 1, channel_id: 'one', amount_pending: true }];
  assert.strictEqual(L.estimateFor(txs, 'MRT', 'one'), 22);    // same channel first, pending ignored
  assert.strictEqual(L.estimateFor(txs, ' mrt ', 'x'), 34);    // else the latest anywhere
  assert.strictEqual(L.estimateFor(txs, 'Grab', 'one'), null);
  assert.ok(L.isPending({ amount_pending: 'TRUE' }) && !L.isPending({ amount_pending: '' }));
  const b = L.cardBill([{ channel_id: 'one', billing_cycle: 'Dec-26', amount: 22, paid_by: 'B', amount_pending: true }, { channel_id: 'one', billing_cycle: 'Dec-26', amount: 5, paid_by: 'B' }], { id: 'one', due_day: 31 }, 'Dec-26', []);
  assert.deepStrictEqual([b.total, b.pending], [27, 1]);
}
console.log('pending amount tests passed');
// Spaylater instalments (1-5 months)
assert.strictEqual(L.installmentOf(1000, 3), 333.33);
assert.strictEqual(L.installmentOf(1000, 1), 1000);
assert.strictEqual(L.installmentOf(500, 0), 500);
console.log('spaylater tests passed');
// Spaylater paid instalments
assert.deepStrictEqual(L.paidList('3,1,1,9,x', 3), [1, 3]);
assert.strictEqual(L.spayRemaining(1000, 3, [1]), 666.67);
assert.strictEqual(L.spayRemaining(1000, 3, [1, 2, 3]), 0);
assert.strictEqual(L.spayRemaining(1000, 3, []), 1000);
console.log('spaylater paid tests passed');
// Spaylater never creates an amount owed between the two people
{
  const chs = { sp: { id: 'sp', kind: 'spaylater', settle_rule: 'owe' }, pp: { id: 'pp', kind: 'promptpay', settle_rule: 'owe' } };
  const txs = [{ channel_id: 'sp', paid_by: 'A', amount: 900, split_a_pct: 50 }, { channel_id: 'pp', paid_by: 'A', amount: 100, split_a_pct: 50 }];
  assert.strictEqual(L.oweDetail(txs, chs, []).bOwesA, 50);
  assert.strictEqual(L.owe(txs, chs, []).aOwesB, -50);
}
console.log('spaylater no-debt tests passed');
// Trips: equal split keeps every satang, custom shares, transfers, minimal settling
{
  const trip = { id: 't1', members: JSON.stringify([{ id: 'A' }, { id: 'B' }, { id: 'm1', name: 'Pim' }]) };
  assert.deepStrictEqual(L.tripShares({ amount: 100, among: 'A|B|m1' }), { A: 3334, B: 3333, m1: 3333 });
  assert.deepStrictEqual(L.tripShares({ amount: 100, among: 'A|B', shares: '{"A":70.5,"B":29.5}' }), { A: 7050, B: 2950 });
  const items = [
    { trip_id: 't1', kind: 'expense', amount: 3000, category: 'stay', paid_by: 'A', among: 'A|B|m1' },
    { trip_id: 't1', kind: 'expense', amount: 600, category: 'food', paid_by: 'B', among: 'A|B|m1' },
    { trip_id: 't1', kind: 'expense', amount: 200, category: 'food', paid_by: 'm1', among: 'm1' },
    { trip_id: 'other', kind: 'expense', amount: 999, paid_by: 'B', among: 'A' }];
  let s = L.tripStats(trip, items);
  assert.deepStrictEqual([s.total, s.count, s.byCat.food], [3800, 3, 800]);
  assert.deepStrictEqual([s.per.A.net, s.per.B.net, s.per.m1.net], [1800, -600, -1200]);
  assert.deepStrictEqual(s.transfers, [{ from: 'm1', to: 'A', amount: 1200 }, { from: 'B', to: 'A', amount: 600 }]);
  // recording a transfer clears that debt and never changes the trip total
  s = L.tripStats(trip, items.concat([{ trip_id: 't1', kind: 'transfer', amount: 1200, paid_by: 'm1', among: 'A' }]));
  assert.deepStrictEqual([s.total, s.per.m1.net, s.transfers.length], [3800, 0, 1]);
  // odd satang still settle to exactly zero
  s = L.tripStats(trip, [{ trip_id: 't1', kind: 'expense', amount: 100.01, paid_by: 'm1', among: 'A|B|m1' }]);
  assert.strictEqual(Math.round((s.per.A.net + s.per.B.net + s.per.m1.net) * 100), 0);
  assert.strictEqual(L.tripDays('2026-12-30', '2027-01-02'), 4);
  assert.strictEqual(L.tripDays('2027-01-02', '2026-12-30'), 0);
}
console.log('trip tests passed');
// PromptPay by month: repays clear the oldest month, a tagged repay clears its own month, lefts add up to the balance
{
  const ch = { pp: { id: 'pp', kind: 'promptpay', settle_rule: 'owe' }, cc: { id: 'cc', kind: 'credit_card', settle_rule: 'card_split' } };
  const t = (date, amount, paid_by, channel_id) => ({ date, amount, paid_by, channel_id: channel_id || 'pp', split_a_pct: 50 });
  const txs = [t('2026-10-05', 200, 'A'), t('2026-11-05', 400, 'A'), t('2026-12-05', 100, 'B'), t('2026-12-09', 900, 'A', 'cc')];
  const run = s => { const r = L.oweMonths(txs, ch, s); assert.strictEqual(r.net, L.owe(txs, ch, s).aOwesB); return [r.months.map(m => m.left), r.extra]; };
  const pay = (amount, ref, from) => ({ kind: 'repay', from: from || 'B', to: from === 'A' ? 'B' : 'A', amount, cycle_or_ref: ref || '' });
  assert.deepStrictEqual(run([]), [[-50, -200, 0], 0]);                      // B's 50 from Dec is netted off the oldest month
  assert.deepStrictEqual(run([pay(50)]), [[0, -200, 0], 0]);
  assert.deepStrictEqual(run([pay(200, 'pp|2026-11')]), [[-50, 0, 0], 0]);
  assert.deepStrictEqual(run([pay(250)]), [[0, 0, 0], 0]);
  assert.deepStrictEqual(run([pay(230, 'pp|2026-11')]), [[-20, 0, 0], 0]);   // excess goes to the other months
  assert.deepStrictEqual(run([pay(300)]), [[0, 0, 50], 0]);
  assert.deepStrictEqual(run([pay(400)]), [[0, 0, 50], 100]);                // B sent too much: A owes it back
}
console.log('PromptPay month tests passed');
// A friend's trip expense counts in the month, needs no payer, and is never a debt between A and B
{
  const f = { date: '2026-12-31', amount: 900, paid_by: 'F:Pim', channel_id: '', split_a_pct: '' };
  const m = L.monthSummary([f], '2026-12', {});
  assert.deepStrictEqual([m.total, m.friend, m.unknown, m.byCh.friend, L.hasPayer(f), L.repayOf(f), L.owe([f], {}, []).aOwesB], [900, 900, 0, 900, true, 0, 0]);
}
console.log('friend payer tests passed');
