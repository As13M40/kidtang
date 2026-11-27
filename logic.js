// Pure money logic shared by the app and the tests. No DOM here.
(function (root) {
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var TH_MON = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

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
  function thMonth(ymStr) { return TH_MON[Number(ymStr.slice(5, 7)) - 1] + ' ' + (Number(ymStr.slice(0, 4)) + 543); }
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
  function hasPayer(t) { return shareA(t) !== null; }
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
    var total = 0, byCat = {}, byCh = {}, paidA = 0, paidB = 0, unknown = 0;
    rows.forEach(function (t) {
      var a = Number(t.amount) || 0;
      total += a;
      byCat[t.category_id || ''] = (byCat[t.category_id || ''] || 0) + a;
      byCh[t.channel_id || ''] = (byCh[t.channel_id || ''] || 0) + a;
      if (t.paid_by === 'A') paidA += a; else if (t.paid_by === 'B') paidB += a; else unknown += a;
    });
    return { ym: ymStr, total: r2(total), count: rows.length, byCat: byCat, byCh: byCh, paidA: r2(paidA), paidB: r2(paidB), unknown: r2(unknown), rows: rows };
  }

  /**
   * Who owes whom for non-card channels (settle_rule 'owe').
   * Positive result = A owes B; negative = B owes A. Repay settlements reduce the debt.
   */
  function owe(txs, chById, settlements) {
    var aOwesB = 0, skipped = 0;
    txs.forEach(function (t) {
      var ch = chById[t.channel_id];
      if (!ch || ch.settle_rule === 'card_split') return;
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

  /** Each person's share of one card bill, minus what they already recorded as paid. */
  function cardBill(txs, ch, label, settlements) {
    var rows = txs.filter(function (t) { return t.channel_id === ch.id && t.billing_cycle === label; });
    var total = 0, a = 0, b = 0, unknown = 0;
    rows.forEach(function (t) {
      var amt = Number(t.amount) || 0;
      total += amt;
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
      paidA: r2(paidA), paidB: r2(paidB), leftA: r2(Math.max(0, a - paidA)), leftB: r2(Math.max(0, b - paidB)), ref: ref };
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

  var api = { MON: MON, r2: r2, isoOf: isoOf, ym: ym, addMonths: addMonths, labelOfYm: labelOfYm, thMonth: thMonth, isCard: isCard,
    billingCycle: billingCycle, dueDate: dueDate, shareA: shareA, splitA: splitA, repayOf: repayOf, splitFromRepay: splitFromRepay, hasPayer: hasPayer, hasSplit: hasPayer, monthSummary: monthSummary, owe: owe, cardBill: cardBill,
    dueRecurring: dueRecurring, nextMonthly: nextMonthly };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.KTLogic = api;
})(typeof window !== 'undefined' ? window : this);
