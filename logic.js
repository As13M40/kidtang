// Pure money logic shared by the app and the tests. No DOM here.
(function (root) {
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function r2(x) { return Math.round(x * 100) / 100; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function isoOf(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function ym(iso) { return String(iso).slice(0, 7); } // '2026-11'
  function addMonths(ymStr, k) {
    var y = Number(ymStr.slice(0, 4)), m = Number(ymStr.slice(5, 7)) - 1 + k;
    y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
    return y + '-' + pad(m + 1);
  }
  function labelOfYm(ymStr) { return MON[Number(ymStr.slice(5, 7)) - 1] + '-' + ymStr.slice(2, 4); } // '2026-11' -> 'Nov-26'
  /** 'Dec 2026' for '2026-12'. */
  function monthName(ymStr) { return MON[Number(ymStr.slice(5, 7)) - 1] + ' ' + Number(ymStr.slice(0, 4)); }
  function isCard(ch) { return !!ch && (ch.kind === 'credit_card' || ch.kind === 'cash_card'); }

  /** Same rule as the server: spend on/after the cycle start day goes to the next month's bill. */
  function billingCycle(iso, ch) {
    var y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7)) - 1, d = Number(iso.slice(8, 10));
    var start = isCard(ch) ? Number(ch.cycle_start_day) : 0;
    if (start && d >= start) { m++; if (m > 11) { m = 0; y++; } }
    return MON[m] + '-' + String(y).slice(2);
  }

  function lastDay(y, m0) { return new Date(y, m0 + 1, 0).getDate(); }

  /** Due date for a card bill label like 'Nov-26'. due_day 31 means the last day of that month. */
  function dueDate(ch, label) {
    var p = label.split('-'), m0 = MON.indexOf(p[0]), y = 2000 + Number(p[1]);
    var day = Math.min(Number(ch.due_day) || 31, lastDay(y, m0));
    return y + '-' + pad(m0 + 1) + '-' + pad(day);
  }

  /** The payer carries the whole amount: A -> 100% A, B -> 0% A. null when no payer yet. */
  /** Cards: whoever swiped pays the whole bill line (A -> 100% A, B -> 0% A). null when no payer yet. */
  function shareA(t) { return t.paid_by === 'A' ? 100 : t.paid_by === 'B' ? 0 : null; }
  /** Paid by a friend on a trip ('F:<name>'): counts as spending, but never as a debt between A and B. */
  function isFriend(v) { return /^F:/.test(String(v || '')); }
  function hasPayer(t) { return shareA(t) !== null || isFriend(t.paid_by); }
  /** Non-card: A's share in %, from split_a_pct (set by the "pay back" amount); payer carries all when it is blank. */
  function splitA(t) {
    if (!hasPayer(t)) return null;
    var p = t.split_a_pct;
    return p === '' || p === null || p === undefined || isNaN(Number(p)) ? shareA(t) : Number(p);
  }
  /** How much the other person owes the payer for one item (2 decimals). */
  function repayOf(t) {
    var pa = splitA(t), amt = Number(t.amount) || 0;
    if (pa === null) return 0;
    return r2(t.paid_by === 'A' ? amt * (100 - pa) / 100 : amt * pa / 100);
  }
  /** split_a_pct that encodes "the other person pays back `repay`" for an item of `amount` paid by `payer`. */
  function splitFromRepay(payer, amount, repay) {
    if (!(amount > 0)) return payer === 'A' ? 100 : 0;
    return payer === 'A' ? (amount - repay) / amount * 100 : repay / amount * 100;
  }

  /** Dashboard numbers for one calendar month (by spend date, like Summary_Monthly). */
  function monthSummary(txs, ymStr, chById) {
    var rows = txs.filter(function (t) { return ym(t.date) === ymStr; });
    var total = 0, byCat = {}, byCh = {}, paidA = 0, paidB = 0, friend = 0, unknown = 0;
    rows.forEach(function (t) {
      var a = Number(t.amount) || 0;
      total += a;
      byCat[t.category_id || ''] = (byCat[t.category_id || ''] || 0) + a;
      var ck = t.channel_id || (isFriend(t.paid_by) ? 'friend' : '');
      byCh[ck] = (byCh[ck] || 0) + a;
      if (t.paid_by === 'A') paidA += a; else if (t.paid_by === 'B') paidB += a; else if (isFriend(t.paid_by)) friend += a; else unknown += a;
    });
    return { ym: ymStr, total: r2(total), count: rows.length, byCat: byCat, byCh: byCh, paidA: r2(paidA), paidB: r2(paidB), friend: r2(friend), unknown: r2(unknown), rows: rows };
  }

  /**
   * Who owes whom for non-card channels (settle_rule 'owe').
   * Positive result = A owes B; negative = B owes A. Repay settlements reduce the debt.
   */
  function owe(txs, chById, settlements) {
    var aOwesB = 0, skipped = 0;
    txs.forEach(function (t) {
      var ch = chById[t.channel_id];
      if (!ch || ch.settle_rule === 'card_split' || ch.kind === 'spaylater') return;
      if (!hasPayer(t)) { skipped++; return; }
      var back = repayOf(t);
      if (t.paid_by === 'B') aOwesB += back; else aOwesB -= back;
    });
    (settlements || []).forEach(function (s) {
      if (s.kind !== 'repay') return;
      var amt = Number(s.amount) || 0;
      if (s.from === 'A' && s.to === 'B') aOwesB -= amt;
      else if (s.from === 'B' && s.to === 'A') aOwesB += amt;
    });
    return { aOwesB: r2(aOwesB), skipped: skipped };
  }

  /**
   * Both directions behind owe(): what each person owes the other from non-card items, and what was already sent back.
   * net > 0 = A owes B (same sign as owe().aOwesB).
   */
  function oweDetail(txs, chById, settlements) {
    var r = { bOwesA: 0, aOwesB: 0, itemsBOwesA: [], itemsAOwesB: [], sentBA: 0, sentAB: 0, repays: [], skipped: 0 };
    txs.forEach(function (t) {
      var ch = chById[t.channel_id];
      if (!ch || ch.settle_rule === 'card_split' || ch.kind === 'spaylater') return;
      if (!hasPayer(t)) { r.skipped++; return; }
      var back = repayOf(t);
      if (!back) return;
      if (t.paid_by === 'A') { r.bOwesA += back; r.itemsBOwesA.push({ t: t, back: back }); }
      else { r.aOwesB += back; r.itemsAOwesB.push({ t: t, back: back }); }
    });
    (settlements || []).forEach(function (s) {
      if (s.kind !== 'repay') return;
      var amt = Number(s.amount) || 0;
      if (s.from === 'B' && s.to === 'A') r.sentBA += amt; else if (s.from === 'A' && s.to === 'B') r.sentAB += amt; else return;
      r.repays.push(s);
    });
    ['bOwesA', 'aOwesB', 'sentBA', 'sentAB'].forEach(function (k) { r[k] = r2(r[k]); });
    r.net = r2(r.aOwesB - r.bOwesA - r.sentAB + r.sentBA);
    return r;
  }

  /**
   * PromptPay debt split by the month it was spent in, oldest first. net / left are signed like owe() (+ = A owes B).
   * A repay tagged 'pp|2026-12' pays that month; every other repay, and debts going the other way, clear the oldest month first.
   * The `left` values always add up to the overall balance (plus `extra` when someone sent back more than they owed).
   */
  function oweMonths(txs, chById, settlements) {
    var by = {}, pool = 0, total = 0;
    txs.forEach(function (t) {
      var ch = chById[t.channel_id];
      if (!ch || ch.settle_rule === 'card_split' || ch.kind === 'spaylater' || !hasPayer(t)) return;
      var back = Math.round(repayOf(t) * 100), k = ym(t.date);
      if (!back) return;
      var m = by[k] = by[k] || { ym: k, net: 0, paid: 0, items: [] };
      m.net += t.paid_by === 'B' ? back : -back;
      m.items.push({ t: t, back: back / 100 });
    });
    (settlements || []).forEach(function (s) {
      if (s.kind !== 'repay') return;
      var v = Math.round((Number(s.amount) || 0) * 100), ref = /^pp\|(\d{4}-\d{2})$/.exec(String(s.cycle_or_ref || ''));
      v = s.from === 'A' && s.to === 'B' ? -v : s.from === 'B' && s.to === 'A' ? v : 0;
      if (ref && by[ref[1]]) by[ref[1]].paid += v; else pool += v;
    });
    var list = Object.keys(by).sort().map(function (k) { return by[k]; });
    list.forEach(function (m) {
      m.rest = m.net + m.paid;
      if (m.rest * m.net <= 0) { pool += m.rest; m.rest = 0; }   // paid more than the month: the excess counts toward the others
      total += m.rest;
    });
    total += pool;
    var rem = Math.abs(total), dir = total > 0 ? 1 : -1;
    for (var i = list.length - 1; i >= 0; i--) {
      var x = list[i], take = x.rest * dir > 0 ? Math.min(rem, Math.abs(x.rest)) : 0;
      rem -= take; x.left = take ? take * dir / 100 : 0; x.net = x.net / 100; delete x.rest; delete x.paid;
    }
    return { months: list, net: total / 100, extra: rem / 100 };
  }

  var CYCLE_RE = /^[A-Z][a-z]{2}-\d{2}$/;
  function isCycle(label) { return CYCLE_RE.test(String(label || '')); }
  /** 'Dec-26' shifted by k months, e.g. shiftCycle('Dec-26', 1) = 'Jan-27'. */
  function shiftCycle(label, k) {
    var p = String(label).split('-'), m0 = MON.indexOf(p[0]);
    return labelOfYm(addMonths((2000 + Number(p[1])) + '-' + pad(m0 + 1), k));
  }
  /** ym '2026-12' of a cycle label 'Dec-26'. */
  function ymOfCycle(label) { var p = String(label).split('-'); return (2000 + Number(p[1])) + '-' + pad(MON.indexOf(p[0]) + 1); }

  /** Each person's share of one card bill, minus what they already recorded as paid. */
  function cardBill(txs, ch, label, settlements) {
    var rows = txs.filter(function (t) { return t.channel_id === ch.id && t.billing_cycle === label; });
    var total = 0, a = 0, b = 0, unknown = 0;
    var pending = 0;
    rows.forEach(function (t) {
      var amt = Number(t.amount) || 0;
      total += amt;
      if (isPending(t)) pending++;
      var pa = shareA(t);
      if (pa === null) { unknown += amt; return; }
      a += amt * pa / 100; b += amt * (100 - pa) / 100;
    });
    var ref = ch.id + '|' + label, paidA = 0, paidB = 0;
    (settlements || []).forEach(function (s) {
      if (s.kind !== 'card_payment' || s.cycle_or_ref !== ref) return;
      if (s.from === 'A') paidA += Number(s.amount) || 0; else if (s.from === 'B') paidB += Number(s.amount) || 0;
    });
    return { label: label, due: dueDate(ch, label), count: rows.length, total: r2(total), a: r2(a), b: r2(b), unknown: r2(unknown),
      pending: pending, paidA: r2(paidA), paidB: r2(paidB), leftA: r2(Math.max(0, a - paidA)), leftB: r2(Math.max(0, b - paidB)), ref: ref };
  }

  /** Card bills past their due date with something still unpaid, from fromYm ('2026-11') on. Oldest first. */
  function overdueBills(txs, channels, settlements, todayIso, fromYm) {
    var labels = {};
    (txs || []).forEach(function (t) { if (isCycle(t.billing_cycle) && ymOfCycle(t.billing_cycle) >= fromYm) labels[t.billing_cycle] = true; });
    var out = [];
    (channels || []).forEach(function (ch) {
      if (ch.settle_rule !== 'card_split' || ch.active === false || ch.active === 'FALSE') return;
      Object.keys(labels).forEach(function (label) {
        if (dueDate(ch, label) >= todayIso) return;
        var b = cardBill(txs, ch, label, settlements);
        if (b.leftA + b.leftB + b.unknown >= 0.01) out.push({ ch: ch, label: label, bill: b });
      });
    });
    return out.sort(function (x, y) { return x.bill.due < y.bill.due ? -1 : x.bill.due > y.bill.due ? 1 : 0; });
  }

  /** One monthly instalment of a Spaylater purchase split over n months (1-5), 2 decimals. */
  function installmentOf(amount, n) { n = Math.max(1, Math.floor(Number(n)) || 1); return r2((Number(amount) || 0) / n); }

  /** Instalment numbers ticked as paid, from the stored text '1|3' -> [1, 3] (only 1..n, no repeats). */
  function paidList(txt, n) {
    var out = [];
    String(txt === undefined || txt === null ? '' : txt).split(/[|,]/).forEach(function (x) {
      var k = Number(x);
      if (k >= 1 && k <= n && k === Math.floor(k) && out.indexOf(k) < 0) out.push(k);
    });
    return out.sort(function (a, b) { return a - b; });
  }
  /** What is still owed on a Spaylater purchase: the last instalment takes the rounding difference. */
  function spayRemaining(amount, n, paid) {
    n = Math.max(1, Math.floor(Number(n)) || 1);
    var each = installmentOf(amount, n), left = Number(amount) || 0;
    paid.forEach(function (k) { left -= k === n ? (Number(amount) || 0) - each * (n - 1) : each; });
    return r2(Math.max(0, left));
  }

  /** Amount is a placeholder until the real one shows on the statement (e.g. MRT taps that only show a 1 baht hold). */
  function isPending(t) { return t.amount_pending === true || t.amount_pending === 'TRUE' || t.amount_pending === 'true'; }
  /** Best guess for a pending item: the latest confirmed amount with the same description (same channel first). */
  function estimateFor(txs, desc, channelId) {
    var d = String(desc || '').trim().toLowerCase();
    if (!d) return null;
    var same = (txs || []).filter(function (t) { return String(t.description || '').trim().toLowerCase() === d && !isPending(t) && Number(t.amount) > 0; })
      .sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var hit = same.filter(function (t) { return t.channel_id === channelId; })[0] || same[0];
    return hit ? Number(hit.amount) : null;
  }

  /** Recurring items due on or before today. */
  function dueRecurring(rec, todayIso) {
    return (rec || []).filter(function (r) { return r.active !== false && r.active !== 'FALSE' && r.next_date && String(r.next_date) <= todayIso; });
  }

  /** Next occurrence after `iso` for a monthly item on day_of_month (clamped to month end). */
  function nextMonthly(iso, day) {
    var y = Number(iso.slice(0, 4)), m0 = Number(iso.slice(5, 7)) - 1 + 1;
    if (m0 > 11) { m0 = 0; y++; }
    return y + '-' + pad(m0 + 1) + '-' + pad(Math.min(Number(day) || 1, lastDay(y, m0)));
  }

  /** Outstanding item (Debts row) against its payments (Installments rows). */
  function debtStats(d, insts) {
    var paid = 0, interest = 0, count = 0;
    (insts || []).forEach(function (i) {
      if (i.debt_id !== d.id || i.deleted_at) return;
      paid += Number(i.principal_part) || 0; interest += Number(i.interest_part) || 0; count++;
    });
    var principal = Number(d.principal) || 0;
    return { principal: r2(principal), paid: r2(paid), interest: r2(interest), remaining: r2(Math.max(0, principal - paid)), count: count,
      closed: d.status === 'closed', pct: principal > 0 ? Math.min(100, Math.max(0, paid / principal * 100)) : 0 };
  }

  /** Totals of open items: owed[debtor][creditor] (creditor '' = a bank/card, i.e. the debtor pays it off themself). */
  function debtTotals(debts, insts, group) {
    var o = {};
    (debts || []).forEach(function (d) {
      if (d.status === 'closed' || d.status === 'deleted') return;
      if (group && (d.group || 'loan') !== group) return;
      var k = (d.debtor || 'B') + '>' + (d.creditor || '');
      o[k] = r2((o[k] || 0) + debtStats(d, insts).remaining);
    });
    return o;
  }

  /** Next statement cut (the cycle start day) on or after today, e.g. '2026-12-05'. */
  function nextCut(ch, todayIso) {
    var day = Number(ch && ch.cycle_start_day);
    if (!day) return null;
    var y = Number(todayIso.slice(0, 4)), m0 = Number(todayIso.slice(5, 7)) - 1, d = Number(todayIso.slice(8, 10));
    if (d >= Math.min(day, lastDay(y, m0))) { m0++; if (m0 > 11) { m0 = 0; y++; } }
    return y + '-' + pad(m0 + 1) + '-' + pad(Math.min(day, lastDay(y, m0)));
  }

  /** Recorded spend not yet past its due date, over the card's shared limit group. Approximate: only what is in the app. */
  function cardUsage(txs, channels, ch, todayIso) {
    var members = ch.limit_group ? (channels || []).filter(function (c) { return c.limit_group === ch.limit_group && isCard(c); }) : [ch];
    var byId = {}; members.forEach(function (c) { byId[c.id] = c; });
    var used = 0;
    (txs || []).forEach(function (t) {
      var c = byId[t.channel_id];
      if (!c || !isCycle(t.billing_cycle)) return;
      if (dueDate(c, t.billing_cycle) >= todayIso) used += Number(t.amount) || 0;
    });
    var limit = Number(ch.credit_limit) || 0;
    return { used: r2(used), limit: limit, left: r2(limit - used), members: members };
  }

  // ---------------------------------------------------------------- trips (any number of people; money in satang to stay exact)
  function cents(x) { return Math.round((Number(x) || 0) * 100); }
  function idList(txt) { return String(txt === undefined || txt === null ? '' : txt).split('|').filter(String); }
  function parseJson(txt, d) { if (txt && typeof txt === 'object') return txt; try { return JSON.parse(txt) || d; } catch (e) { return d; } }
  /** Trip members from the stored JSON text: [{id, name}]. */
  function tripMembers(trip) { var m = parseJson(trip && trip.members, []); return Array.isArray(m) ? m : []; }
  /** Share of one trip expense per member id, in satang. Always adds up to the amount: leftover satang go to the first people. */
  function tripShares(it) {
    var total = cents(it.amount), out = {}, custom = parseJson(it.shares, null);
    if (custom && Object.keys(custom).length) {
      Object.keys(custom).forEach(function (k) { if (cents(custom[k])) out[k] = cents(custom[k]); });
      return out;
    }
    var ids = idList(it.among);
    if (!ids.length) return out;
    var each = Math.floor(total / ids.length), rest = total - each * ids.length;
    ids.forEach(function (k, i) { out[k] = each + (i < rest ? 1 : 0); });
    return out;
  }
  /** Fewest-step way to clear the balances: biggest debtor pays biggest creditor. net in satang (+ = gets money back). */
  function tripTransfers(net) {
    var owe = [], get = [], out = [];
    Object.keys(net).forEach(function (k) { if (net[k] < 0) owe.push({ id: k, v: -net[k] }); else if (net[k] > 0) get.push({ id: k, v: net[k] }); });
    function big(a, b) { return b.v - a.v || (a.id < b.id ? -1 : 1); }
    while (owe.length && get.length) {
      owe.sort(big); get.sort(big);
      var v = Math.min(owe[0].v, get[0].v);
      out.push({ from: owe[0].id, to: get[0].id, amount: v / 100 });
      owe[0].v -= v; get[0].v -= v;
      if (!owe[0].v) owe.shift();
      if (!get[0].v) get.shift();
    }
    return out;
  }
  /** Everything a trip page shows: total, by category, per person paid / share / net, and who should transfer to whom. */
  function tripStats(trip, items) {
    var per = {}, net = {}, total = 0, byCat = {}, count = 0;
    function p(id) { if (!per[id]) { per[id] = { paid: 0, share: 0, sent: 0, got: 0 }; } return per[id]; }
    tripMembers(trip).forEach(function (m) { p(m.id); });
    (items || []).forEach(function (it) {
      if (it.trip_id !== trip.id || it.deleted_at) return;
      var c = cents(it.amount);
      if (it.kind === 'transfer') { p(it.paid_by).sent += c; p(idList(it.among)[0]).got += c; return; }
      total += c; count++;
      byCat[it.category || 'other'] = (byCat[it.category || 'other'] || 0) + c;
      p(it.paid_by).paid += c;
      var sh = tripShares(it);
      Object.keys(sh).forEach(function (k) { p(k).share += sh[k]; });
    });
    Object.keys(per).forEach(function (k) {
      var x = per[k]; net[k] = x.paid - x.share + x.sent - x.got;
      per[k] = { paid: x.paid / 100, share: x.share / 100, sent: x.sent / 100, got: x.got / 100, net: net[k] / 100 };
    });
    Object.keys(byCat).forEach(function (k) { byCat[k] = byCat[k] / 100; });
    return { total: total / 100, count: count, byCat: byCat, per: per, transfers: tripTransfers(net) };
  }
  /** Days in the trip including both ends (0 when dates are missing or reversed). */
  function tripDays(a, b) {
    var x = Date.parse(String(a) + 'T00:00:00Z'), y = Date.parse(String(b) + 'T00:00:00Z');
    return isNaN(x) || isNaN(y) || y < x ? 0 : Math.round((y - x) / 86400000) + 1;
  }

  var api = { tripMembers: tripMembers, tripShares: tripShares, tripTransfers: tripTransfers, tripStats: tripStats, tripDays: tripDays, idList: idList, paidList: paidList, spayRemaining: spayRemaining, installmentOf: installmentOf, MON: MON, r2: r2, isoOf: isoOf, ym: ym, addMonths: addMonths, labelOfYm: labelOfYm, monthName: monthName, isCard: isCard,
    billingCycle: billingCycle, dueDate: dueDate, shareA: shareA, splitA: splitA, repayOf: repayOf, splitFromRepay: splitFromRepay, isFriend: isFriend, hasPayer: hasPayer, hasSplit: hasPayer, monthSummary: monthSummary, owe: owe, cardBill: cardBill,
    oweDetail: oweDetail, oweMonths: oweMonths, isPending: isPending, estimateFor: estimateFor, overdueBills: overdueBills, isCycle: isCycle, shiftCycle: shiftCycle, ymOfCycle: ymOfCycle, dueRecurring: dueRecurring, nextMonthly: nextMonthly, debtStats: debtStats, debtTotals: debtTotals, nextCut: nextCut, cardUsage: cardUsage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.KTLogic = api;
})(typeof window !== 'undefined' ? window : this);
