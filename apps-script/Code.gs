/**
 * kidtang — Google Apps Script API (container-bound to the `shared_expense` spreadsheet).
 *
 * SECRETS NEVER LIVE IN THIS FILE OR IN THE REPO. The PIN hash, salt, session tokens and reset codes
 * are kept only in Script Properties (Project Settings > Script properties).
 */

var TZ = 'Asia/Bangkok';
var SESSION_HOURS = 12;
var MAX_FAILS = 5;
var LOCK_MIN = 5;
var PIN_LEN = 6;
var RESET_CODE_MIN = 10;
var RESET_MAX_ATTEMPTS = 5;
var RESET_GAP_SEC = 60;
var RESET_PER_HOUR = 3;
var RESET_PER_DAY = 5;

var HISTORY_SHEET = 'History';
var HISTORY_HEAD = ['id', 'at', 'by', 'action', 'entity', 'entity_id', 'summary', 'changes'];
var HISTORY_SEND = 300; // newest entries sent to the app on bootstrap

var CH_FIELDS = ['name', 'kind', 'owner', 'last4', 'limit_group', 'credit_limit', 'cycle_start_day', 'due_day', 'due_month_offset',
  'pay_to_bank', 'pay_to_account', 'sort_order', 'color'];
var CH_KINDS = ['credit_card', 'cash_card', 'promptpay', 'spaylater', 'bank_transfer', 'cash', 'other'];
var DEBT_FIELDS = ['name', 'group', 'channel_id', 'debtor', 'creditor', 'principal', 'interest_rate', 'monthly_payment',
  'total_installments', 'start_date', 'note', 'status', 'sort_order'];
var DEBT_HEAD = ['id'].concat(DEBT_FIELDS, ['created_at']);
var INST_FIELDS = ['debt_id', 'date', 'amount', 'principal_part', 'interest_part', 'paid_by', 'note'];
var INST_HEAD = ['id'].concat(INST_FIELDS, ['created_at', 'deleted_at']);

var TRIP_FIELDS = ['name', 'icon', 'start_date', 'end_date', 'budget', 'members', 'note', 'status'];
var TRIP_HEAD = ['id'].concat(TRIP_FIELDS, ['created_by', 'created_at', 'updated_at']);
// kind 'expense' = someone paid for the people in `among` ('A|B|m1'; `shares` JSON when not equal); 'transfer' = paid_by sent money to `among`
var TITEM_FIELDS = ['trip_id', 'kind', 'date', 'description', 'amount', 'amount_expr', 'category', 'paid_by', 'among', 'shares', 'note', 'channel_id'];
var TITEM_HEAD = ['id'].concat(TITEM_FIELDS, ['created_by', 'created_at', 'updated_at', 'deleted_at']);

var TX_FIELDS = ['date', 'description', 'amount', 'category_id', 'channel_id', 'paid_by', 'split_a_pct',
  'billing_cycle', 'bucket_id', 'note', 'receipt_url', 'amount_expr', 'amount_pending', 'installments', 'pay_cycle', 'installments_paid'];

// ---------------------------------------------------------------- web app entry

function doGet() {
  return json_({ ok: true, app: 'kidtang' });
}

function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad_request' }); }
  try {
    switch (req.action) {
      case 'login': return json_(login_(req));
      case 'reset_request': return json_(resetRequest_(req));
      case 'reset_verify': return json_(resetVerify_(req));
    }
    if (!validToken_(req.token)) return json_({ ok: false, error: 'unauthorized' });
    switch (req.action) {
      case 'bootstrap': return json_(bootstrap_());
      case 'batch': return json_(batch_(req.ops || []));
      case 'change_pin': return json_(changePin_(req));
      default: return json_({ ok: false, error: 'unknown_action' });
    }
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: 'server_error' });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------- PIN / session

function props_() { return PropertiesService.getScriptProperties(); }

function hash_(secret, salt) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + secret, Utilities.Charset.UTF_8);
  return Utilities.base64Encode(bytes);
}

function safeEq_(a, b) {
  if (a.length !== b.length) return false;
  var r = 0;
  for (var i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function randomDigits_(n) {
  var out = '';
  while (out.length < n) {
    var b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Utilities.getUuid() + Date.now());
    for (var i = 0; i < b.length && out.length < n; i++) {
      var v = b[i] & 0xff;
      if (v < 250) out += String(v % 10); // reject 250..255 to avoid modulo bias
    }
  }
  return out;
}

function pinProblem_(pin) {
  pin = String(pin || '');
  // exactly 6 digits; repeated or running digits are allowed (5 wrong tries lock it for a while)
  if (!/^\d{6}$/.test(pin)) return 'PIN ต้องเป็นตัวเลข 6 หลัก';
  return '';
}

/** Run ONCE from the editor. Reads INITIAL_PIN from Script Properties, stores its hash, deletes the plain value. */
function initPin() {
  var p = props_();
  var pin = p.getProperty('INITIAL_PIN');
  if (!pin) throw new Error('ตั้งค่า Script property ชื่อ INITIAL_PIN ก่อน');
  var prob = pinProblem_(pin);
  if (prob) throw new Error(prob);
  var salt = Utilities.getUuid();
  p.setProperty('PIN_SALT', salt);
  p.setProperty('PIN_HASH', hash_(pin, salt));
  p.deleteProperty('INITIAL_PIN');
  p.deleteProperty('FAILS');
  p.deleteProperty('LOCK_UNTIL');
  console.log('PIN ถูกตั้งแล้ว และลบ INITIAL_PIN ออกจาก Script properties แล้ว');
}

function login_(req) {
  var p = props_(), now = Date.now();
  var lockUntil = Number(p.getProperty('LOCK_UNTIL') || 0);
  if (lockUntil > now) return { ok: false, error: 'locked', retry_after_sec: Math.ceil((lockUntil - now) / 1000) };
  var salt = p.getProperty('PIN_SALT'), stored = p.getProperty('PIN_HASH');
  if (!salt || !stored) return { ok: false, error: 'pin_not_set' };
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (safeEq_(hash_(String(req.pin || ''), salt), stored)) {
      p.deleteProperty('FAILS');
      return { ok: true, token: newToken_() };
    }
    var fails = Number(p.getProperty('FAILS') || 0) + 1;
    if (fails >= MAX_FAILS) {
      p.setProperty('LOCK_UNTIL', String(now + LOCK_MIN * 60000));
      p.deleteProperty('FAILS');
      return { ok: false, error: 'locked', retry_after_sec: LOCK_MIN * 60 };
    }
    p.setProperty('FAILS', String(fails));
    return { ok: false, error: 'wrong_pin', attempts_left: MAX_FAILS - fails };
  } finally { lock.releaseLock(); }
}

function newToken_() {
  var p = props_(), now = Date.now(), all = p.getProperties();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('tok_') === 0 && Number(all[k]) < now) p.deleteProperty(k);
  });
  var t = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  p.setProperty('tok_' + t, String(now + SESSION_HOURS * 3600000));
  return t;
}

function validToken_(t) {
  if (!t || typeof t !== 'string' || t.length < 32) return false;
  var exp = Number(props_().getProperty('tok_' + t) || 0);
  return exp > Date.now();
}

function revokeAllTokens_() {
  var p = props_(), all = p.getProperties();
  Object.keys(all).forEach(function (k) { if (k.indexOf('tok_') === 0) p.deleteProperty(k); });
}

function changePin_(req) {
  var p = props_();
  var prob = pinProblem_(req.new_pin);
  if (prob) return { ok: false, error: 'weak_pin', message: prob };
  if (!safeEq_(hash_(String(req.old_pin || ''), p.getProperty('PIN_SALT')), p.getProperty('PIN_HASH')))
    return { ok: false, error: 'wrong_pin' };
  setPin_(req.new_pin);
  return { ok: true, token: newToken_() };
}

function setPin_(pin) {
  var p = props_(), salt = Utilities.getUuid();
  p.setProperty('PIN_SALT', salt);
  p.setProperty('PIN_HASH', hash_(pin, salt));
  p.deleteProperty('FAILS');
  p.deleteProperty('LOCK_UNTIL');
  revokeAllTokens_();
}

// ---------------------------------------------------------------- forgot PIN (email one-time code)

function notifyEmails_() {
  var s = settings_();
  return String(s.notify_emails || '').split(',').map(function (x) { return x.trim(); }).filter(String);
}

function mask_(email) {
  var parts = email.split('@');
  return parts[0].slice(0, 2) + '***@' + parts[1];
}

function resetRequest_(req) {
  var p = props_(), now = Date.now();
  var emails = notifyEmails_();
  var idx = req.which === 'B' ? 1 : 0;
  var log = JSON.parse(p.getProperty('RESET_LOG') || '[]').filter(function (t) { return now - t < 86400000; });
  var last = log.length ? log[log.length - 1] : 0;
  var inHour = log.filter(function (t) { return now - t < 3600000; }).length;
  if (now - last < RESET_GAP_SEC * 1000) return { ok: false, error: 'too_soon', retry_after_sec: Math.ceil((RESET_GAP_SEC * 1000 - (now - last)) / 1000) };
  if (inHour >= RESET_PER_HOUR || log.length >= RESET_PER_DAY) return { ok: false, error: 'rate_limited' };
  log.push(now);
  p.setProperty('RESET_LOG', JSON.stringify(log));
  if (emails[idx]) {
    var code = randomDigits_(6), salt = Utilities.getUuid();
    p.setProperty('RESET', JSON.stringify({ hash: hash_(code, salt), salt: salt, exp: now + RESET_CODE_MIN * 60000, attempts: 0 }));
    MailApp.sendEmail({
      to: emails[idx],
      subject: 'kidtang: รหัสยืนยันสำหรับรีเซ็ต PIN',
      body: 'รหัสยืนยันของคุณคือ ' + code + '\nใช้ได้ครั้งเดียว หมดอายุใน ' + RESET_CODE_MIN +
        ' นาที\nถ้าคุณไม่ได้เป็นคนขอ ให้ไม่ต้องทำอะไร และแจ้งอีกคนที่ใช้แอปร่วมกัน'
    });
  }
  // same answer whether or not the address exists, so the app never reveals more than the masked hint
  return { ok: true, sent_to: emails[idx] ? mask_(emails[idx]) : null };
}

function resetVerify_(req) {
  var p = props_(), now = Date.now();
  var st = JSON.parse(p.getProperty('RESET') || 'null');
  if (!st || st.exp < now) return { ok: false, error: 'code_expired' };
  if (st.attempts >= RESET_MAX_ATTEMPTS) { p.deleteProperty('RESET'); return { ok: false, error: 'code_expired' }; }
  var prob = pinProblem_(req.new_pin);
  if (prob) return { ok: false, error: 'weak_pin', message: prob };
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    st.attempts++;
    if (!safeEq_(hash_(String(req.code || ''), st.salt), st.hash)) {
      if (st.attempts >= RESET_MAX_ATTEMPTS) p.deleteProperty('RESET'); else p.setProperty('RESET', JSON.stringify(st));
      return { ok: false, error: 'wrong_code', attempts_left: Math.max(0, RESET_MAX_ATTEMPTS - st.attempts) };
    }
    if (safeEq_(hash_(String(req.new_pin), p.getProperty('PIN_SALT')), p.getProperty('PIN_HASH')))
      return { ok: false, error: 'weak_pin', message: 'PIN ใหม่ต้องไม่ซ้ำกับ PIN เดิม' };
    p.deleteProperty('RESET');
    setPin_(req.new_pin);
  } finally { lock.releaseLock(); }
  notifyEmails_().forEach(function (to) {
    MailApp.sendEmail({ to: to, subject: 'kidtang: PIN ถูกรีเซ็ตแล้ว',
      body: 'PIN ของแอป kidtang ถูกรีเซ็ตเมื่อ ' + Utilities.formatDate(new Date(), TZ, 'd MMM yyyy HH:mm') +
        '\nทุกเครื่องถูกออกจากระบบแล้ว ถ้าไม่ใช่คุณหรืออีกคน ให้เปลี่ยนรหัสผ่านอีเมลทันที' });
  });
  return { ok: true, token: newToken_() };
}

// ---------------------------------------------------------------- sheet helpers

function ss_() {
  var a = SpreadsheetApp.getActiveSpreadsheet();
  if (a) return a;
  return SpreadsheetApp.openById(props_().getProperty('SHEET_ID'));
}

function table_(name) {
  var sh = ss_().getSheetByName(name);
  var v = sh.getDataRange().getValues();
  var head = v.shift();
  return v.filter(function (r) { return r[0] !== ''; }).map(function (r) {
    var o = {};
    head.forEach(function (h, i) { o[h] = cell_(r[i]); });
    return o;
  });
}

/** Like table_, but an empty list when the tab does not exist yet. */
function tableIf_(name) { return ss_().getSheetByName(name) ? table_(name) : []; }

/** Creates the tab with its header row the first time it is needed; adds missing columns later on. */
function ensureSheet_(name, head) {
  var ss = ss_(), sh = ss.getSheetByName(name);
  if (sh) return ensureCols_(name, head);
  sh = ss.insertSheet(name);
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  sh.setFrozenRows(1);
}

function cell_(x) {
  if (x instanceof Date) return Utilities.formatDate(x, TZ, 'yyyy-MM-dd');
  return x;
}

function settings_() {
  var o = {};
  table_('Settings').forEach(function (r) { o[r.key] = r.value; });
  return o;
}

function appendRow_(name, obj) {
  var sh = ss_().getSheetByName(name);
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  sh.appendRow(head.map(function (h) { return obj[h] === undefined ? '' : obj[h]; }));
}

function findRow_(name, id) {
  var sh = ss_().getSheetByName(name);
  var last = sh.getLastRow();
  if (last < 2) return -1;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return -1;
}

function rowObj_(name, id) {
  var row = findRow_(name, id);
  if (row < 0) return null;
  var sh = ss_().getSheetByName(name);
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  var v = sh.getRange(row, 1, 1, head.length).getValues()[0];
  var o = {};
  head.forEach(function (h, i) { o[h] = cell_(v[i]); });
  return o;
}

function updateRow_(name, id, obj) {
  var row = findRow_(name, id);
  if (row < 0) return false;
  var sh = ss_().getSheetByName(name);
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  head.forEach(function (h, i) {
    if (obj[h] !== undefined) sh.getRange(row, i + 1).setValue(obj[h]);
  });
  return true;
}

/** Adds any missing header columns (new fields on an older sheet). */
function ensureCols_(name, cols) {
  var sh = ss_().getSheetByName(name);
  var last = sh.getLastColumn();
  var head = last ? sh.getRange(1, 1, 1, last).getValues()[0] : [];
  var add = cols.filter(function (c) { return head.indexOf(c) < 0; });
  if (add.length) sh.getRange(1, last + 1, 1, add.length).setValues([add]).setFontWeight('bold');
}

function pick_(d, fields) {
  var o = {};
  fields.forEach(function (f) { if (d[f] !== undefined) o[f] = d[f]; });
  return o;
}

function diff_(before, upd, fields) {
  var o = {};
  fields.forEach(function (f) { if (upd[f] !== undefined && !sameVal_(before[f], upd[f])) o[f] = [before[f], upd[f]]; });
  return o;
}

/** Channel rows: card numbers are never stored in full, and digits keep their leading zeros. */
function cleanChannel_(d) {
  var o = pick_(d, CH_FIELDS);
  if (o.kind !== undefined && CH_KINDS.indexOf(o.kind) < 0) throw new Error('bad_kind');
  if (o.last4 !== undefined) {
    o.last4 = String(o.last4).replace(/\D/g, '');
    if (o.last4 && o.last4.length !== 4) throw new Error('last4_only');
    if (o.last4) o.last4 = "'" + o.last4;
  }
  if (o.pay_to_account !== undefined && o.pay_to_account !== '') o.pay_to_account = "'" + String(o.pay_to_account).replace(/[^\d-]/g, '');
  ['credit_limit', 'cycle_start_day', 'due_day', 'due_month_offset', 'sort_order'].forEach(function (f) {
    if (o[f] !== undefined && o[f] !== '') { var n = Number(o[f]); if (!isFinite(n)) throw new Error('bad_' + f); o[f] = n; }
  });
  if (o.cycle_start_day && (o.cycle_start_day < 1 || o.cycle_start_day > 31)) throw new Error('bad_cycle_start_day');
  if (o.due_day && (o.due_day < 1 || o.due_day > 31)) throw new Error('bad_due_day');
  if (o.kind !== undefined) o.settle_rule = (o.kind === 'credit_card' || o.kind === 'cash_card') ? 'card_split' : 'owe';
  return o;
}

function cleanDebt_(d) {
  var o = pick_(d, DEBT_FIELDS);
  ['principal', 'interest_rate', 'monthly_payment', 'total_installments', 'sort_order'].forEach(function (f) {
    if (o[f] !== undefined && o[f] !== '') { var n = Number(o[f]); if (!isFinite(n)) throw new Error('bad_' + f); o[f] = n; }
  });
  if (o.status !== undefined && ['open', 'closed', 'deleted'].indexOf(o.status) < 0) throw new Error('bad_status');
  if (o.debtor !== undefined && ['A', 'B'].indexOf(o.debtor) < 0) throw new Error('bad_debtor');
  if (o.creditor !== undefined && ['A', 'B', ''].indexOf(o.creditor) < 0) throw new Error('bad_creditor');
  if (o.start_date) o.start_date = toDate_(o.start_date);
  return o;
}

function cleanTrip_(d) {
  var o = pick_(d, TRIP_FIELDS);
  if (o.name !== undefined && !String(o.name).trim()) throw new Error('need_name');
  if (o.status !== undefined && ['open', 'closed', 'deleted'].indexOf(o.status) < 0) throw new Error('bad_status');
  if (o.budget !== undefined && o.budget !== '') { o.budget = Number(o.budget); if (!(o.budget >= 0) || !isFinite(o.budget)) throw new Error('bad_budget'); }
  if (o.members !== undefined) {
    var m = JSON.parse(o.members);
    if (!Array.isArray(m) || !m.length) throw new Error('bad_members');
  }
  if (o.start_date) o.start_date = toDate_(o.start_date);
  if (o.end_date) o.end_date = toDate_(o.end_date);
  return o;
}

/** Checks a whole trip item (new, or old values with the edit on top): the shares must add up to the amount. */
function checkTripItem_(t) {
  var amt = Number(t.amount);
  if (!(amt > 0) || !isFinite(amt)) throw new Error('bad_amount');
  if (['expense', 'transfer'].indexOf(t.kind) < 0) throw new Error('bad_kind');
  if (!t.paid_by || !t.among) throw new Error('bad_people');
  if (t.shares) {
    var sh = JSON.parse(t.shares), sum = 0;
    Object.keys(sh).forEach(function (k) { if (!(Number(sh[k]) >= 0)) throw new Error('bad_shares'); sum += Math.round(Number(sh[k]) * 100); });
    if (sum !== Math.round(amt * 100)) throw new Error('bad_shares');
  }
}

function toDate_(iso) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
  if (!m) throw new Error('bad_date');
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
}

var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function isCycle_(s) { return /^[A-Z][a-z]{2}-\d{2}$/.test(String(s || '')) && MON.indexOf(String(s).slice(0, 3)) >= 0; }

/** billing_cycle = payment month label. Spend on/after the cycle start day belongs to next month's bill. */
function billingCycle_(iso, channel) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  var y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  var start = channel && Number(channel.cycle_start_day);
  if (start && d >= start) { mo++; if (mo > 11) { mo = 0; y++; } }
  return MON[mo] + '-' + String(y).slice(2);
}

// ---------------------------------------------------------------- data

function bootstrap_() {
  var tx = table_('Transactions').filter(function (r) { return !r.deleted_at; });
  return {
    ok: true,
    server_time: new Date().toISOString(),
    settings: settings_(),
    channels: table_('Channels'),
    categories: table_('Categories'),
    transactions: tx,
    settlements: table_('Settlements').filter(function (r) { return !r.deleted_at; }),
    recurring: table_('Recurring'),
    debts: table_('Debts').filter(function (r) { return r.status !== 'deleted'; }),
    installments: table_('Installments').filter(function (r) { return !r.deleted_at; }),
    trips: tableIf_('Trips').filter(function (r) { return r.status !== 'deleted'; }),
    trip_items: tableIf_('TripItems').filter(function (r) { return !r.deleted_at; }),
    history: recentHistory_(HISTORY_SEND)
  };
}

// ---------------------------------------------------------------- edit history (who added / edited / deleted what)

function historySheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(HISTORY_SHEET);
  if (!sh) {
    sh = ss.insertSheet(HISTORY_SHEET);
    sh.getRange(1, 1, 1, HISTORY_HEAD.length).setValues([HISTORY_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** by = A/B as chosen on the device (the PIN is shared, so this is the device's "I am" setting). */
function history_(by, action, entity, entityId, summary, changes) {
  historySheet_().appendRow([
    'h_' + Utilities.getUuid().slice(0, 12), now_(), by || '', action, entity, entityId,
    summary || '', changes ? JSON.stringify(changes) : ''
  ]);
}

function recentHistory_(n) {
  var sh = ss_().getSheetByName(HISTORY_SHEET);
  if (!sh) return [];
  var last = sh.getLastRow();
  if (last < 2) return [];
  var from = Math.max(2, last - n + 1);
  var v = sh.getRange(from, 1, last - from + 1, HISTORY_HEAD.length).getValues();
  return v.filter(function (r) { return r[0] !== ''; }).map(function (r) {
    var o = {};
    HISTORY_HEAD.forEach(function (h, i) { o[h] = r[i] instanceof Date ? Utilities.formatDate(r[i], TZ, "yyyy-MM-dd'T'HH:mm:ss") : r[i]; });
    if (o.changes) { try { o.changes = JSON.parse(o.changes); } catch (e) { o.changes = null; } }
    return o;
  }).reverse();
}

function debtSummary_(d) {
  return String(d.name || '') + ' ' + Number(d.principal || 0).toFixed(2);
}

function txSummary_(t) {
  return String(t.description || '') + ' ' + Number(t.amount || 0).toFixed(2);
}

/** Amount the other person pays back (same rule as logic.js repayOf). */
function repayOf_(t) {
  var amt = Number(t.amount) || 0, pa = Number(t.split_a_pct);
  if (t.paid_by !== 'A' && t.paid_by !== 'B') return 0;
  if (t.split_a_pct === '' || t.split_a_pct === null || t.split_a_pct === undefined || !isFinite(pa)) pa = t.paid_by === 'A' ? 100 : 0;
  var v = t.paid_by === 'A' ? amt * (100 - pa) / 100 : amt * pa / 100;
  return Math.round(v * 100) / 100;
}

function sameVal_(a, b) {
  if (a === b) return true;
  var na = Number(a), nb = Number(b);
  if (a !== '' && b !== '' && a !== null && b !== null && isFinite(na) && isFinite(nb)) return na === nb;
  return String(a === undefined || a === null ? '' : a) === String(b === undefined || b === null ? '' : b);
}

function batch_(ops) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var results = [];
  try {
    var channels = table_('Channels');
    if (ops.some(function (op) { return op.op === 'settle_delete'; })) ensureCols_('Settlements', ['deleted_at']);
    if (ops.some(function (op) { return /^tx_(add|update)$/.test(op.op) && op.data && (op.data.amount_pending !== undefined || op.data.installments !== undefined || op.data.pay_cycle !== undefined || op.data.installments_paid !== undefined); })) ensureCols_('Transactions', ['amount_pending', 'installments', 'pay_cycle', 'installments_paid']);
    if (ops.some(function (op) { return /^(ch|debt|inst)_/.test(op.op); })) {
      ensureCols_('Channels', ['color']);
      ensureCols_('Debts', DEBT_HEAD);
      ensureCols_('Installments', INST_HEAD);
    }
    if (ops.some(function (op) { return /^(trip|titem)_/.test(op.op); })) {
      ensureSheet_('Trips', TRIP_HEAD);
      ensureSheet_('TripItems', TITEM_HEAD);
    }
    ops.forEach(function (op) {
      try { results.push({ id: op.id, ok: true, dup: !!applyOp_(op, channels) }); }
      catch (err) { results.push({ id: op.id, ok: false, error: String(err.message || err) }); }
    });
  } finally { lock.releaseLock(); }
  return { ok: true, results: results };
}

function now_() { return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ss"); }

/** Returns true when the op was already applied (idempotent by client id). */
function applyOp_(op, channels) {
  var d = op.data || {};
  switch (op.op) {
    case 'tx_add': {
      if (findRow_('Transactions', op.id) > 0) return true;
      var amount = Number(d.amount);
      if (!(amount > 0 || amount < 0) || !isFinite(amount)) throw new Error('bad_amount');
      var ch = channels.filter(function (c) { return c.id === d.channel_id; })[0];
      if (!ch && !(/^F:/.test(d.paid_by) && !d.channel_id)) throw new Error('bad_channel');   // 'F:<name>' = a friend paid on a trip, not one of our channels
      var row = { id: op.id, created_by: op.by || '', created_at: now_(), updated_at: now_() };
      TX_FIELDS.forEach(function (f) { if (d[f] !== undefined) row[f] = d[f]; });
      row.amount = amount;
      row.date = toDate_(d.date);
      // an explicit cycle (moved because the real statement cut differed) wins over the computed one
      row.billing_cycle = isCycle_(d.billing_cycle) ? d.billing_cycle : billingCycle_(d.date, ch && (ch.kind === 'credit_card' || ch.kind === 'cash_card') ? ch : null);
      var label = row.billing_cycle;
      row.billing_cycle = "'" + label; // keep 'Dec-26' as text (Sheets would turn it into a date)
      appendRow_('Transactions', row);
      row.billing_cycle = label;
      history_(op.by, 'add', 'tx', op.id, txSummary_(row), null);
      return false;
    }
    case 'tx_update': {
      var before = rowObj_('Transactions', op.id);
      if (!before) throw new Error('not_found');
      var upd = { updated_at: now_() };
      TX_FIELDS.forEach(function (f) { if (d[f] !== undefined) upd[f] = d[f]; });
      var bcSet = isCycle_(d.billing_cycle);
      if (upd.date) {
        var chn = channels.filter(function (c) { return c.id === (d.channel_id !== undefined ? d.channel_id : before.channel_id || ''); })[0];
        if (!bcSet) upd.billing_cycle = billingCycle_(upd.date, chn && (chn.kind === 'credit_card' || chn.kind === 'cash_card') ? chn : null);
        upd.date = toDate_(upd.date);
      } else if (!bcSet) delete upd.billing_cycle;
      var after = Object.assign({}, before, d);
      var diff = {};
      TX_FIELDS.forEach(function (f) {
        if (f === 'billing_cycle' || f === 'amount_expr' || f === 'split_a_pct' || d[f] === undefined) return;
        if (!sameVal_(before[f], d[f])) diff[f] = [before[f], d[f]];
      });
      var bcBefore = String(before.billing_cycle || '').replace(/^'/, '');
      if (upd.billing_cycle !== undefined && bcBefore !== upd.billing_cycle) diff.billing_cycle = [bcBefore, upd.billing_cycle];
      var rb = repayOf_(before), ra = repayOf_(after);
      if (!sameVal_(rb, ra)) diff.repay = [rb, ra];
      if (upd.billing_cycle !== undefined) upd.billing_cycle = "'" + upd.billing_cycle;
      if (!updateRow_('Transactions', op.id, upd)) throw new Error('not_found');
      if (Object.keys(diff).length) history_(op.by, 'edit', 'tx', op.id, txSummary_(after), diff);
      return false;
    }
    case 'tx_delete': {
      var gone = rowObj_('Transactions', op.id);
      if (!gone) throw new Error('not_found');
      if (gone.deleted_at) return true;
      updateRow_('Transactions', op.id, { deleted_at: now_() });
      history_(op.by, 'delete', 'tx', op.id, txSummary_(gone), null);
      return false;
    }
    case 'settle_add': {
      if (findRow_('Settlements', op.id) > 0) return true;
      appendRow_('Settlements', { id: op.id, date: toDate_(d.date), from: d.from, to: d.to, amount: Number(d.amount),
        kind: d.kind, cycle_or_ref: d.cycle_or_ref || '', note: d.note || '', created_at: now_() });
      history_(op.by, 'add', 'settle', op.id, (d.kind === 'repay' ? 'โอนคืน ' : 'จ่ายบัตร ' + (d.cycle_or_ref || '') + ' ')
        + Number(d.amount).toFixed(2), { from: [null, d.from], to: [null, d.to] });
      return false;
    }
    case 'settle_delete': {
      var st = rowObj_('Settlements', op.id);
      if (!st) throw new Error('not_found');
      if (st.deleted_at) return true;
      updateRow_('Settlements', op.id, { deleted_at: now_() });
      history_(op.by, 'delete', 'settle', op.id, (st.kind === 'repay' ? 'โอนคืน ' : 'จ่ายบัตร ' + (st.cycle_or_ref || '') + ' ')
        + Number(st.amount).toFixed(2), { from: [null, st.from], to: [null, st.to] });
      return false;
    }
    case 'rec_add': {
      if (findRow_('Recurring', op.id) > 0) return true;
      appendRow_('Recurring', { id: op.id, description: d.description, amount: Number(d.amount), category_id: d.category_id || '',
        channel_id: d.channel_id, paid_by: d.paid_by || '', split_a_pct: d.split_a_pct === undefined ? '' : d.split_a_pct,
        bucket_id: d.bucket_id || '', day_of_month: Number(d.day_of_month), next_date: toDate_(d.next_date),
        remind_days_before: Number(d.remind_days_before || 3), active: true });
      history_(op.by, 'add', 'rec', op.id, txSummary_(d), null);
      return false;
    }
    case 'rec_set_next':
      if (!updateRow_('Recurring', op.id, { next_date: toDate_(d.next_date) })) throw new Error('not_found');
      return false;
    case 'rec_stop': {
      var rc = rowObj_('Recurring', op.id);
      if (!rc) throw new Error('not_found');
      updateRow_('Recurring', op.id, { active: false });
      history_(op.by, 'stop', 'rec', op.id, txSummary_(rc), null);
      return false;
    }
    case 'ch_add': {
      if (findRow_('Channels', op.id) > 0) return true;
      if (!String(d.name || '').trim()) throw new Error('need_name');
      var cr = cleanChannel_(d);
      if (!cr.kind) throw new Error('bad_kind');
      cr.id = op.id; cr.active = true;
      appendRow_('Channels', cr);
      channels.push(Object.assign({}, cr, { last4: String(cr.last4 || '').replace("'", '') }));
      history_(op.by, 'add', 'ch', op.id, String(d.name), null);
      return false;
    }
    case 'ch_update': {
      var cb = rowObj_('Channels', op.id);
      if (!cb) throw new Error('not_found');
      var cu = cleanChannel_(d);
      if (d.active !== undefined) cu.active = d.active === true || d.active === 'TRUE';
      var cdiff = diff_(cb, pick_(d, CH_FIELDS.concat(['active'])), CH_FIELDS.concat(['active']));
      updateRow_('Channels', op.id, cu);
      channels.forEach(function (c) { if (c.id === op.id) Object.assign(c, d); });
      if (Object.keys(cdiff).length) history_(op.by, 'edit', 'ch', op.id, String(d.name || cb.name), cdiff);
      return false;
    }
    case 'ch_delete': {
      var cg = rowObj_('Channels', op.id);
      if (!cg) throw new Error('not_found');
      updateRow_('Channels', op.id, { active: false }); // soft: old records keep their channel name
      history_(op.by, 'delete', 'ch', op.id, String(cg.name), null);
      return false;
    }
    case 'debt_add': {
      if (findRow_('Debts', op.id) > 0) return true;
      if (!String(d.name || '').trim()) throw new Error('need_name');
      var dr = cleanDebt_(d);
      if (!(Number(dr.principal) > 0)) throw new Error('bad_amount');
      dr.id = op.id; dr.status = dr.status || 'open'; dr.group = dr.group || 'loan'; dr.created_at = now_();
      appendRow_('Debts', dr);
      history_(op.by, 'add', 'debt', op.id, debtSummary_(d), null);
      return false;
    }
    case 'debt_update': {
      var db = rowObj_('Debts', op.id);
      if (!db) throw new Error('not_found');
      var du = cleanDebt_(d);
      var ddiff = diff_(db, pick_(d, DEBT_FIELDS), DEBT_FIELDS);
      updateRow_('Debts', op.id, du);
      var act = du.status === 'closed' && db.status !== 'closed' ? 'close' : du.status === 'open' && db.status === 'closed' ? 'reopen'
        : du.status === 'deleted' ? 'delete' : 'edit';
      if (act !== 'edit') ddiff = null;
      if (act !== 'edit' || Object.keys(ddiff).length) history_(op.by, act, 'debt', op.id, debtSummary_(Object.assign({}, db, d)), ddiff);
      return false;
    }
    case 'inst_add': {
      if (findRow_('Installments', op.id) > 0) return true;
      var debt = rowObj_('Debts', d.debt_id);
      if (!debt) throw new Error('not_found');
      var ia = Number(d.amount), ii = Number(d.interest_part || 0);
      if (!(ia > 0) || !isFinite(ia) || !(ii >= 0) || ii > ia) throw new Error('bad_amount');
      appendRow_('Installments', { id: op.id, debt_id: d.debt_id, date: toDate_(d.date), amount: ia, principal_part: Math.round((ia - ii) * 100) / 100,
        interest_part: ii || '', paid_by: d.paid_by || '', note: d.note || '', created_at: now_() });
      history_(op.by, 'add', 'inst', op.id, String(debt.name) + ' ' + ia.toFixed(2), null);
      return false;
    }
    case 'inst_delete': {
      var ig = rowObj_('Installments', op.id);
      if (!ig) throw new Error('not_found');
      if (ig.deleted_at) return true;
      updateRow_('Installments', op.id, { deleted_at: now_() });
      var idb = rowObj_('Debts', ig.debt_id) || {};
      history_(op.by, 'delete', 'inst', op.id, String(idb.name || '') + ' ' + Number(ig.amount).toFixed(2), null);
      return false;
    }
    case 'trip_add': {
      if (findRow_('Trips', op.id) > 0) return true;
      var tr = cleanTrip_(d);
      if (!tr.name || !tr.members) throw new Error('need_name');
      Object.assign(tr, { id: op.id, status: tr.status || 'open', created_by: op.by || '', created_at: now_(), updated_at: now_() });
      appendRow_('Trips', tr);
      history_(op.by, 'add', 'trip', op.id, String(d.name), null);
      return false;
    }
    case 'trip_update': {
      var tb = rowObj_('Trips', op.id);
      if (!tb) throw new Error('not_found');
      var tu = cleanTrip_(d);
      tu.updated_at = now_();
      updateRow_('Trips', op.id, tu);
      var ta = tu.status === 'deleted' ? 'delete' : tu.status === 'closed' && tb.status !== 'closed' ? 'close' : tu.status === 'open' && tb.status === 'closed' ? 'reopen' : 'edit';
      var tdiff = diff_(tb, d, ['name', 'start_date', 'end_date', 'budget', 'note']);
      history_(op.by, ta, 'trip', op.id, String(d.name || tb.name), ta === 'edit' && Object.keys(tdiff).length ? tdiff : null);
      return false;
    }
    case 'titem_add': {
      if (findRow_('TripItems', op.id) > 0) return true;
      var tp = rowObj_('Trips', d.trip_id);
      if (!tp || tp.status === 'deleted') throw new Error('trip_not_found');
      checkTripItem_(d);
      var ti = pick_(d, TITEM_FIELDS);
      Object.assign(ti, { id: op.id, amount: Number(d.amount), date: toDate_(d.date), created_by: op.by || '', created_at: now_(), updated_at: now_() });
      appendRow_('TripItems', ti);
      history_(op.by, 'add', 'titem', op.id, String(tp.name) + ': ' + txSummary_(d), null);
      return false;
    }
    case 'titem_update': {
      var ib = rowObj_('TripItems', op.id);
      if (!ib || ib.deleted_at) throw new Error('not_found');
      var im = Object.assign({}, ib, d);
      checkTripItem_(im);
      var iu = pick_(d, TITEM_FIELDS);
      delete iu.trip_id;
      if (iu.amount !== undefined) iu.amount = Number(iu.amount);
      if (iu.date) iu.date = toDate_(iu.date);
      iu.updated_at = now_();
      updateRow_('TripItems', op.id, iu);
      var idiff = diff_(ib, d, ['date', 'description', 'amount', 'note']);
      history_(op.by, 'edit', 'titem', op.id, txSummary_(im), Object.keys(idiff).length ? idiff : null);
      return false;
    }
    case 'titem_delete': {
      var ix = rowObj_('TripItems', op.id);
      if (!ix) throw new Error('not_found');
      if (ix.deleted_at) return true;
      updateRow_('TripItems', op.id, { deleted_at: now_() });
      history_(op.by, 'delete', 'titem', op.id, txSummary_(ix), null);
      return false;
    }
    default: throw new Error('unknown_op');
  }
}

// ---------------------------------------------------------------- reminders (daily trigger), backup (weekly trigger)

function lastDayOf_(y, mo) { return new Date(y, mo + 1, 0).getDate(); }

function parseCycle_(label) { // 'Nov-25' -> {y:2025, mo:10}
  var p = label.split('-');
  return { y: 2000 + Number(p[1]), mo: MON.indexOf(p[0]) };
}

function dueDate_(ch, label) {
  var c = parseCycle_(label), day = Number(ch.due_day) || 31;
  return new Date(c.y, c.mo, Math.min(day, lastDayOf_(c.y, c.mo)), 12, 0, 0); // 31 -> last day when the month is shorter
}

var APP_URL = 'https://as13m40.github.io/kidtang/';
var TRACK_FROM_DEFAULT = '2026-11'; // bills before this month were settled outside the app

function ymd_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); }
function money_(n) { return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function r2_(x) { return Math.round(x * 100) / 100; }
function cycleOfYm_(y, mo) { y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12; return MON[mo] + '-' + String(y).slice(2); }

/** Same as logic.js cardBill: each person's share of a card bill minus what they recorded as paid. */
function cardBill_(tx, settlements, ch, label) {
  var total = 0, a = 0, b = 0, unknown = 0, paidA = 0, paidB = 0, pending = 0, ref = ch.id + '|' + label;
  tx.forEach(function (t) {
    if (t.channel_id !== ch.id || String(t.billing_cycle).replace(/^'/, '') !== label) return;
    var amt = Number(t.amount) || 0;
    total += amt;
    if (t.amount_pending === true || t.amount_pending === 'TRUE') pending++;
    if (t.paid_by === 'A') a += amt; else if (t.paid_by === 'B') b += amt; else unknown += amt;
  });
  settlements.forEach(function (s) {
    if (s.kind !== 'card_payment' || s.cycle_or_ref !== ref) return;
    if (s.from === 'A') paidA += Number(s.amount) || 0; else if (s.from === 'B') paidB += Number(s.amount) || 0;
  });
  return { total: r2_(total), unknown: r2_(unknown), pending: pending, leftA: r2_(Math.max(0, a - paidA)), leftB: r2_(Math.max(0, b - paidB)) };
}

/**
 * Card bills that need a reminder today:
 *  - 'upcoming': due within remind_days_before days (sent once per bill)
 *  - 'overdue' : due date passed and someone still has something left to pay (sent once per bill)
 * Only bills from track_bills_from (yyyy-MM) on; older ones were paid before the app.
 */
function billsToRemind_(today, s, done) {
  var days = Number(s.remind_days_before || 3), from = String(s.track_bills_from || TRACK_FROM_DEFAULT);
  var fy = Number(from.slice(0, 4)), fm = Number(from.slice(5, 7)) - 1;
  var tx = table_('Transactions').filter(function (r) { return !r.deleted_at; });
  var st = table_('Settlements').filter(function (r) { return !r.deleted_at; });
  var out = [];
  table_('Channels').filter(function (c) { return c.settle_rule === 'card_split' && c.active !== false && c.active !== 'FALSE'; }).forEach(function (ch) {
    var months = (today.getFullYear() - fy) * 12 + today.getMonth() - fm + 2;
    for (var k = 0; k < months; k++) {
      var label = cycleOfYm_(fy, fm + k), due = dueDate_(ch, label);
      var daysTo = Math.round((due.getTime() - today.getTime()) / 86400000);
      var kind = daysTo < 0 ? 'overdue' : daysTo <= days ? 'upcoming' : null;
      if (!kind || done['card|' + ch.id + '|' + label + '|' + kind]) continue;
      var bill = cardBill_(tx, st, ch, label);
      if (bill.leftA + bill.leftB + bill.unknown < 0.01) continue;
      out.push({ kind: kind, ch: ch, label: label, due: due, bill: bill, daysTo: daysTo });
    }
  });
  return out;
}

function dailyJob() {
  var s = settings_();
  var today = new Date(); today.setHours(12, 0, 0, 0);
  var emails = notifyEmails_(), names = { A: s.user_a_name || 'A', B: s.user_b_name || 'B' };
  var done = {};
  table_('Reminders').forEach(function (r) {
    var status = r.status === 'sent' ? 'upcoming' : r.status; // rows from the first version
    done[r.source + '|' + r.source_id + '|' + status] = true;
  });
  var items = billsToRemind_(today, s, done);
  if (!items.length) return;
  var cal = calendar_(s.calendar_name || 'คิดตัง', emails);

  items.forEach(function (it) {
    var b = it.bill, ch = it.ch;
    var who = [];
    if (b.leftA > 0) who.push(names.A + ' ' + money_(b.leftA));
    if (b.leftB > 0) who.push(names.B + ' ' + money_(b.leftB));
    if (b.unknown > 0) who.push('ยังไม่ระบุคนจ่าย ' + money_(b.unknown));
    it.title = (it.kind === 'overdue' ? 'เลยกำหนด: ' : '') + 'จ่ายบัตร ' + ch.name + ' (' + String(ch.last4).replace(/^'/, '') + ') ' + it.label.replace('-', ' 20'); // Dec-26 -> Dec 2026
    it.lines = who;
    var evDay = it.kind === 'overdue' ? today : it.due;
    var ev = cal.createAllDayEvent(it.title + ' · ' + who.join(', '), evDay,
      { description: 'ครบกำหนด ' + Utilities.formatDate(it.due, TZ, 'd MMM yyyy') + '\nโอนเข้า ' + (ch.pay_to_bank || '') + ' ' + String(ch.pay_to_account || '').replace(/^'/, '') + '\n' + APP_URL + '#due' });
    if (it.kind === 'upcoming') ev.addPopupReminder(24 * 60);
    it.eventId = ev.getId();
  });

  // one email per person, listing only the bills where they still have something to pay
  ['A', 'B'].forEach(function (p, idx) {
    var to = emails[idx];
    if (!to) return;
    var mine = items.filter(function (it) { return (p === 'A' ? it.bill.leftA : it.bill.leftB) > 0 || it.bill.unknown > 0; });
    if (!mine.length) return;
    var over = mine.filter(function (it) { return it.kind === 'overdue'; }).length;
    var subject = 'kidtang: ' + (over ? 'บิลบัตรเลยกำหนดยังไม่ได้จ่าย ' + over + ' ใบ' : 'ใกล้ครบกำหนดจ่ายบัตร ' + mine.length + ' ใบ');
    var body = 'สวัสดี ' + names[p] + '\n\n' + mine.map(function (it) {
      var left = p === 'A' ? it.bill.leftA : it.bill.leftB;
      return it.title + '\n' +
        '  ครบกำหนด ' + Utilities.formatDate(it.due, TZ, 'd MMM yyyy') + (it.kind === 'upcoming' ? ' (อีก ' + it.daysTo + ' วัน)' : '') + '\n' +
        '  ส่วนของคุณที่ยังไม่ได้โอน ' + money_(left) + ' บาท' + (it.bill.unknown > 0 ? ' (มีรายการที่ยังไม่ระบุคนจ่าย ' + money_(it.bill.unknown) + ')' : '') + '\n' +
        '  โอนเข้า ' + (it.ch.pay_to_bank || '') + ' ' + String(it.ch.pay_to_account || '').replace(/^'/, '') +
        (it.bill.pending ? '\n  มี ' + it.bill.pending + ' รายการที่ยังเป็นยอดประมาณ (รอยอดจริง เช่น MRT) เช็กยอดในบิลแล้วแก้ในแอปก่อนโอน' : '');
    }).join('\n\n') + '\n\n' + (over ? 'บิลที่เลยกำหนดย้ายไปแสดงในแท็บ "ยอดค้าง" แล้ว ' : '') +
      'โอนแล้วกด "โอนแล้ว" ในแอปเพื่อหยุดแจ้งเตือน\n' + APP_URL + (over ? '#owe' : '#due');
    MailApp.sendEmail(to, subject, body);
  });

  items.forEach(function (it) {
    appendRow_('Reminders', { id: 'rm_' + Utilities.getUuid().slice(0, 8), source: 'card', source_id: it.ch.id + '|' + it.label,
      for_date: it.due, channel: 'email+calendar', calendar_event_id: it.eventId, sent_at: now_(), status: it.kind });
  });
}

function calendar_(name, emails) {
  var found = CalendarApp.getCalendarsByName(name);
  if (found.length) return found[0];
  // shareCalendar() shares it with B (installTriggers runs it once).
  return CalendarApp.createCalendar(name, { timeZone: TZ });
}

/** Weekly: copy the spreadsheet into the `backup` folder (BACKUP_FOLDER_ID property), keep the newest 12. */
function weeklyBackup() {
  var id = props_().getProperty('BACKUP_FOLDER_ID');
  if (!id) throw new Error('ตั้ง Script property BACKUP_FOLDER_ID ก่อน');
  var folder = DriveApp.getFolderById(id);
  var file = DriveApp.getFileById(ss_().getId());
  file.makeCopy('shared_expense_backup_' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), folder);
  var files = [], it = folder.getFiles();
  while (it.hasNext()) { var f = it.next(); if (f.getName().indexOf('shared_expense_backup_') === 0) files.push(f); }
  files.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
  files.slice(12).forEach(function (f) { f.setTrashed(true); });
}

/**
 * Shares the reminder calendar (see events, read-only) with the second address in Settings → notify_emails.
 * Needs the Calendar advanced service: Apps Script editor → Services (+) → Google Calendar API → Add.
 * Safe to run again: does nothing when it is already shared.
 */
function shareCalendar() {
  var s = settings_(), emails = notifyEmails_(), to = emails[1];
  if (!to) throw new Error('ใส่อีเมลคนที่ 2 ใน Settings → notify_emails ก่อน');
  if (typeof Calendar === 'undefined') throw new Error('ยังไม่ได้เปิด Google Calendar API: ในหน้า Apps Script กด Services (+) → Google Calendar API → Add แล้วรันใหม่');
  var id = calendar_(s.calendar_name || 'คิดตัง', emails).getId();
  var rules = Calendar.Acl.list(id).items || [];
  if (rules.some(function (r) { return r.scope && String(r.scope.value).toLowerCase() === to.toLowerCase(); })) {
    console.log('แชร์ปฏิทินกับ ' + to + ' อยู่แล้ว');
    return 'already_shared';
  }
  Calendar.Acl.insert({ role: 'reader', scope: { type: 'user', value: to } }, id);
  console.log('แชร์ปฏิทินกับ ' + to + ' แล้ว');
  return 'shared';
}

/** Run once from the editor: daily (08:00) and weekly (Sunday 03:00) triggers, then shares the calendar with B. */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('dailyJob').timeBased().atHour(8).everyDays(1).inTimezone(TZ).create();
  ScriptApp.newTrigger('weeklyBackup').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(3).inTimezone(TZ).create();
  console.log('ตั้งงานแจ้งเตือนรายวันและสำรองข้อมูลรายสัปดาห์แล้ว');
  shareCalendar();
}
