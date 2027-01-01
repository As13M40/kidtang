// Runs the real Code.gs against an in-memory sheet that has no trip tabs yet.
const assert = require('assert'), fs = require('fs'), path = require('path'), create = require('./fake-gas.js'), L = require('../logic.js');
const gas = create(fs.readFileSync(path.join(__dirname, '../apps-script/Code.gs'), 'utf8'), {
  Settings: [['key', 'value']], Channels: [['id', 'name', 'kind']], Categories: [['id', 'name']], Transactions: [['id', 'date', 'amount', 'deleted_at']],
  Settlements: [['id']], Recurring: [['id']], Debts: [['id']], Installments: [['id']] });
const token = gas.post({ action: 'login', pin: '123456' }).token;
const boot = () => gas.post({ action: 'bootstrap', token });
const run = (...ops) => gas.post({ action: 'batch', token, ops: ops.map(o => Object.assign({ by: 'A' }, o)) }).results;
assert.deepStrictEqual([boot().trips, boot().trip_items], [[], []]);
const trip = { name: 'Chiang Mai', icon: 'x', start_date: '2026-12-30', end_date: '2027-01-02', budget: 5000, members: JSON.stringify([{ id: 'A' }, { id: 'B' }, { id: 'm1', name: 'Pim' }]) };
const item = { trip_id: 't1', kind: 'expense', date: '2026-12-31', description: 'Hotel', amount: 3000, category: 'stay', paid_by: 'A', among: 'A|B|m1', shares: '', channel_id: 'uob' };
assert.ok(run({ op: 'trip_add', id: 't1', data: trip }, { op: 'titem_add', id: 'i1', data: item }).every(r => r.ok));
assert.strictEqual(run({ op: 'titem_add', id: 'i1', data: item })[0].dup, true);                 // a resend never doubles
let b = boot();
assert.deepStrictEqual([b.trips[0].start_date, b.trips[0].status, b.trip_items.length, b.trip_items[0].date, b.trip_items[0].channel_id], ['2026-12-30', 'open', 1, '2026-12-31', 'uob']);
assert.deepStrictEqual(L.tripStats(b.trips[0], b.trip_items).transfers, [{ from: 'B', to: 'A', amount: 1000 }, { from: 'm1', to: 'A', amount: 1000 }]);
// custom shares must add up; a bad edit changes nothing
assert.strictEqual(run({ op: 'titem_update', id: 'i1', data: { shares: '{"A":1,"B":2}' } })[0].error, 'bad_shares');
assert.ok(run({ op: 'titem_update', id: 'i1', data: { amount: 900, among: 'A|B', shares: '{"A":600,"B":300}' } })[0].ok);
assert.strictEqual(L.tripStats(trip2(), boot().trip_items).per.B.net, -300);
function trip2() { return boot().trips[0]; }
assert.strictEqual(run({ op: 'titem_add', id: 'i2', data: Object.assign({}, item, { trip_id: 'nope' }) })[0].error, 'trip_not_found');
assert.ok(run({ op: 'titem_delete', id: 'i1', data: {} }, { op: 'trip_update', id: 't1', data: { status: 'closed' } })[0].ok);
assert.deepStrictEqual([boot().trip_items.length, boot().trips[0].status], [0, 'closed']);
run({ op: 'trip_update', id: 't1', data: { status: 'deleted' } });
assert.strictEqual(boot().trips.length, 0);
assert.deepStrictEqual(boot().history.map(h => h.action + ' ' + h.entity).slice(0, 3), ['delete trip', 'close trip', 'delete titem']);
// a friend's expense needs no channel; anyone else's still does
const ftx = { date: '2026-12-31', description: 'Car', amount: 2400, paid_by: 'F:Pim', channel_id: '' };
assert.deepStrictEqual(run({ op: 'tx_add', id: 'x1', data: ftx }, { op: 'tx_add', id: 'x2', data: Object.assign({}, ftx, { paid_by: 'A' }) }).map(r => r.error), [undefined, 'bad_channel']);
console.log('Code.gs trip tests passed');
