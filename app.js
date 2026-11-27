/* kidtang — PWA client. Talks to the Apps Script API; keeps a local copy and an offline queue. */
(function () {
  'use strict';
  var L = window.KTLogic, C = window.KTCalc;
  var IDLE_MS = 5 * 60 * 1000, LOCAL_MAX_FAILS = 5, LOCAL_LOCK_MS = 5 * 60 * 1000, PIN_MIN = 6;

  // ------------------------------------------------------------ themes (per device)
  var THEMES = [
    { id: 'ivory', name: 'Ivory', sw: ['#faf6ef', '#6f4e37', '#ecdcc8'] },
    { id: 'beige', name: 'เบจ+ดำ', sw: ['#f3ede3', '#111111', '#8b5e3c'] },
    { id: 'espresso', name: 'Espresso', sw: ['#1c1714', '#d9c2a3', '#4a3b2f'] },
    { id: 'pink', name: 'ชมพู', sw: ['#FFE5EC', '#FF8FAB', '#FFC2D1'] },
    { id: 'blue', name: 'ฟ้า', sw: ['#DAFAFA', '#93B9DD', '#C3EEFA'] }
  ];
  function applyTheme(id) {
    var t = THEMES.filter(function (x) { return x.id === id; })[0] || THEMES[0];
    document.documentElement.setAttribute('data-theme', t.id);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t.sw[0]);
    return t.id;
  }

  // ------------------------------------------------------------ storage
  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { localStorage.setItem(k, JSON.stringify(v)); },
    del: function (k) { localStorage.removeItem(k); }
  };

  var S = {
    cfg: LS.get('kt_cfg', null),            // { apiUrl, me: 'A'|'B' }
    token: LS.get('kt_token', null),
    data: LS.get('kt_data', null),          // last bootstrap + local changes
    queue: LS.get('kt_queue', []),          // ops waiting to be sent
    unlocked: false,
    lastActive: Date.now(),
    month: L.ym(L.isoOf(new Date())),
    dueYm: L.ym(L.isoOf(new Date())),
    listFilter: 'all',
    listQuery: '',
    syncing: false,
    afterSave: null,
    prefill: null
  };

  function save() { LS.set('kt_data', S.data); LS.set('kt_queue', S.queue); }
  applyTheme(LS.get('kt_theme', 'ivory'));
  function $(sel, el) { return (el || document).querySelector(sel); }
  function $$(sel, el) { return Array.prototype.slice.call((el || document).querySelectorAll(sel)); }
  function esc(s) { return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(n) { return (Number(n) || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function today() { return L.isoOf(new Date()); }
  function newId(prefix) {
    var r = (window.crypto && crypto.randomUUID) ? crypto.randomUUID().replace(/-/g, '').slice(0, 10) : Math.random().toString(36).slice(2, 12);
    return prefix + Date.now().toString(36) + r;
  }
  function toast(msg, ms) {
    var t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, ms || 2600);
  }
  function names() {
    var s = (S.data && S.data.settings) || {};
    return { A: s.user_a_name || 'A', B: s.user_b_name || 'B' };
  }
  function chById() { var o = {}; ((S.data && S.data.channels) || []).forEach(function (c) { o[c.id] = c; }); return o; }
  function isCardCh(c) { return !!c && c.settle_rule === 'card_split'; }
  function catById() { var o = {}; ((S.data && S.data.categories) || []).forEach(function (c) { o[c.id] = c; }); return o; }
  function chLabel(c) { return c ? c.name + (c.last4 ? ' ••' + c.last4 : '') : 'ไม่ระบุช่องทาง'; }
  function activeChannels() { return ((S.data && S.data.channels) || []).filter(function (c) { return c.active !== false && c.active !== 'FALSE'; }); }
  function txs() { return (S.data && S.data.transactions) || []; }

  // ------------------------------------------------------------ crypto for offline unlock
  function b64(buf) { return btoa(String.fromCharCode.apply(null, new Uint8Array(buf))); }
  function unb64(s) { return Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); }); }
  function pbkdf2(pin, saltB64) {
    var enc = new TextEncoder();
    return crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']).then(function (key) {
      return crypto.subtle.deriveBits({ name: 'PBKDF2', salt: unb64(saltB64), iterations: 200000, hash: 'SHA-256' }, key, 256);
    }).then(b64);
  }
  function storeLocalVerifier(pin) {
    var salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    return pbkdf2(pin, salt).then(function (h) { LS.set('kt_pinv', { salt: salt, hash: h }); LS.del('kt_lfail'); LS.del('kt_llock'); });
  }

  // ------------------------------------------------------------ API
  function api(action, payload) {
    var body = Object.assign({ action: action, token: S.token }, payload || {});
    return fetch(S.cfg.apiUrl, { method: 'POST', body: JSON.stringify(body), redirect: 'follow' })
      .then(function (r) { if (!r.ok) throw new Error('http_' + r.status); return r.json(); })
      .then(function (res) {
        if (res && res.error === 'unauthorized') {
          S.token = null; LS.del('kt_token');
          if (S.unlocked) { S.unlocked = false; toast('เซสชันหมดอายุ ใส่ PIN อีกครั้ง'); render(); }
        }
        return res;
      });
  }

  function sync(quiet) {
    if (S.syncing || !S.token || !navigator.onLine || !S.cfg) return Promise.resolve();
    S.syncing = true;
    var sending = S.queue.slice(0, 50);
    var p = sending.length ? api('batch', { ops: sending }) : Promise.resolve({ ok: true, results: [] });
    return p.then(function (res) {
      if (!res.ok) throw new Error(res.error || 'sync_failed');
      var failed = res.results.filter(function (r) { return !r.ok; });
      // the server answers every op it was sent (ok, duplicate or rejected); ops added meanwhile stay queued
      S.queue = S.queue.slice(sending.length);
      if (failed.length) toast('บันทึกไม่สำเร็จ ' + failed.length + ' รายการ: ' + failed[0].error, 5000);
      return api('bootstrap');
    }).then(function (boot) {
      if (!boot || !boot.ok) return;
      S.data = boot;
      S.queue.forEach(applyLocal); // still-pending ops stay visible
      save();
      if (S.queue.length) return;  // more to send: next round
    }).catch(function (e) {
      if (!quiet) toast('ซิงก์ไม่สำเร็จ จะลองใหม่เมื่อมีเน็ต');
    }).then(function () {
      S.syncing = false;
      if (S.queue.length && navigator.onLine && S.token) setTimeout(function () { sync(true); }, 500);
      if (S.unlocked) { render(); checkRecurring(); }
    });
  }

  function enqueue(op) {
    op.by = S.cfg.me;
    S.queue.push(op);
    applyLocal(op);
    save();
    sync(true);
  }

  function applyLocal(op) {
    if (!S.data) return;
    var d = op.data || {}, ch = chById();
    function find(list, id) { for (var i = 0; i < list.length; i++) if (list[i].id === id) return i; return -1; }
    switch (op.op) {
      case 'tx_add':
        if (find(S.data.transactions, op.id) >= 0) return;
        S.data.transactions.push(Object.assign({ id: op.id, created_by: op.by }, d,
          { billing_cycle: L.billingCycle(d.date, ch[d.channel_id]), _pending: true }));
        break;
      case 'tx_update': {
        var i = find(S.data.transactions, op.id);
        if (i < 0) return;
        var t = Object.assign(S.data.transactions[i], d, { _pending: true });
        t.billing_cycle = L.billingCycle(t.date, ch[t.channel_id]);
        break;
      }
      case 'tx_delete': {
        var j = find(S.data.transactions, op.id);
        if (j >= 0) S.data.transactions.splice(j, 1);
        break;
      }
      case 'settle_add':
        if (find(S.data.settlements, op.id) < 0) S.data.settlements.push(Object.assign({ id: op.id }, d));
        break;
      case 'rec_add':
        if (find(S.data.recurring, op.id) < 0) S.data.recurring.push(Object.assign({ id: op.id, active: true }, d));
        break;
      case 'rec_set_next': {
        var k = find(S.data.recurring, op.id);
        if (k >= 0) S.data.recurring[k].next_date = d.next_date;
        break;
      }
      case 'rec_stop': {
        var m = find(S.data.recurring, op.id);
        if (m >= 0) S.data.recurring[m].active = false;
        break;
      }
      case 'ch_add':
        if (find(S.data.channels, op.id) < 0) S.data.channels.push(Object.assign({ id: op.id, active: true, settle_rule: cardKind(d.kind) ? 'card_split' : 'owe' }, d));
        break;
      case 'ch_update': {
        var ci = find(S.data.channels, op.id);
        if (ci >= 0) { Object.assign(S.data.channels[ci], d); if (d.kind) S.data.channels[ci].settle_rule = cardKind(d.kind) ? 'card_split' : 'owe'; }
        break;
      }
      case 'ch_delete': {
        var cj = find(S.data.channels, op.id);
        if (cj >= 0) S.data.channels[cj].active = false;
        break;
      }
      case 'debt_add':
        S.data.debts = S.data.debts || [];
        if (find(S.data.debts, op.id) < 0) S.data.debts.push(Object.assign({ id: op.id, status: 'open', group: 'loan' }, d));
        break;
      case 'debt_update': {
        var di = find(S.data.debts || [], op.id);
        if (di < 0) break;
        if (d.status === 'deleted') S.data.debts.splice(di, 1); else Object.assign(S.data.debts[di], d);
        break;
      }
      case 'inst_add':
        S.data.installments = S.data.installments || [];
        if (find(S.data.installments, op.id) < 0) S.data.installments.push(Object.assign({ id: op.id, _pending: true }, d,
          { principal_part: L.r2(Number(d.amount) - Number(d.interest_part || 0)) }));
        break;
      case 'inst_delete': {
        var ii = find(S.data.installments || [], op.id);
        if (ii >= 0) S.data.installments.splice(ii, 1);
        break;
      }
    }
  }

  // ------------------------------------------------------------ lock / idle
  function touch() { S.lastActive = Date.now(); }
  ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) { document.addEventListener(ev, touch, { passive: true }); });
  function idleCheck() {
    if (S.unlocked && Date.now() - S.lastActive > IDLE_MS) { S.unlocked = false; render(); }
  }
  setInterval(idleCheck, 15000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') { idleCheck(); if (S.unlocked) sync(true); }
  });
  window.addEventListener('online', function () { if (S.unlocked) sync(true); });
  window.addEventListener('hashchange', function () { if (S.unlocked) render(); });

  function unlockWith(pin, onErr) {
    if (navigator.onLine) {
      return api('login', { pin: pin }).then(function (res) {
        if (res.ok) {
          S.token = res.token; LS.set('kt_token', res.token);
          return storeLocalVerifier(pin).then(function () { afterUnlock(); });
        }
        if (res.error === 'locked') return onErr('ใส่ผิดเกินกำหนด ล็อกอีก ' + Math.ceil(res.retry_after_sec / 60) + ' นาที');
        if (res.error === 'wrong_pin') return onErr('PIN ไม่ถูกต้อง เหลืออีก ' + res.attempts_left + ' ครั้ง');
        if (res.error === 'pin_not_set') return onErr('ยังไม่ได้ตั้ง PIN ฝั่ง Apps Script (ดูคู่มือใน README)');
        return onErr('เข้าใช้ไม่ได้: ' + (res.error || 'unknown'));
      }).catch(function () { return offlineUnlock(pin, onErr); });
    }
    return offlineUnlock(pin, onErr);
  }

  function offlineUnlock(pin, onErr) {
    var v = LS.get('kt_pinv', null), lockUntil = LS.get('kt_llock', 0);
    if (!v) return onErr('ออฟไลน์อยู่ และเครื่องนี้ยังไม่เคยเข้าใช้ตอนออนไลน์');
    if (lockUntil > Date.now()) return onErr('ใส่ผิดเกินกำหนด ล็อกอีก ' + Math.ceil((lockUntil - Date.now()) / 60000) + ' นาที');
    return pbkdf2(pin, v.salt).then(function (h) {
      if (h === v.hash) { LS.del('kt_lfail'); afterUnlock(); toast('ออฟไลน์: รายการใหม่จะส่งเมื่อมีเน็ต'); return; }
      var f = LS.get('kt_lfail', 0) + 1;
      if (f >= LOCAL_MAX_FAILS) { LS.set('kt_llock', Date.now() + LOCAL_LOCK_MS); LS.del('kt_lfail'); return onErr('ใส่ผิดเกินกำหนด ล็อก 5 นาที'); }
      LS.set('kt_lfail', f);
      onErr('PIN ไม่ถูกต้อง เหลืออีก ' + (LOCAL_MAX_FAILS - f) + ' ครั้ง');
    });
  }

  function afterUnlock() {
    S.unlocked = true; touch();
    if (!S.data) { $('#app').innerHTML = '<div class="center muted">กำลังโหลดข้อมูล…</div>'; }
    else render();
    sync(false);
  }

  // ------------------------------------------------------------ screens
  function render() {
    var app = $('#app');
    if (!S.cfg) return renderSetup(app);
    if (!S.unlocked) return renderLock(app);
    if (!S.data) { app.innerHTML = '<div class="center muted">ยังไม่มีข้อมูล ต่อเน็ตแล้วลองใหม่</div>' + nav(''); return; }
    var route = (location.hash || '#home').slice(1).split('/');
    var page = route[0];
    if (page === 'add') return renderForm(app, null);
    if (page === 'edit') return renderForm(app, route[1]);
    if (page === 'list') return renderList(app);
    if (page === 'due') return renderDue(app);
    if (page === 'settle') return renderSettle(app);
    if (page === 'settings') return renderSettings(app);
    if (page === 'history') return renderHistory(app);
    if (page === 'channels') return renderChannels(app);
    if (page === 'channel') return renderChannelForm(app, route[1] || 'new');
    if (page === 'owe') return renderOwe(app);
    if (page === 'debt') return renderDebt(app, route[1]);
    if (page === 'debtedit') return renderDebtForm(app, route[1] || 'new');
    return renderHome(app);
  }

  var SVG = function (body) { return '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>'; };
  var ICON_CARD = SVG('<rect x="2.5" y="5" width="19" height="14" rx="2.6"/><path d="M2.5 8.6h19M2.5 11h19M5.4 14.4h4M5.4 16.6h5.6"/><circle cx="15.3" cy="15.4" r="2"/><circle cx="17.9" cy="15.4" r="2"/>');
  var ICON_PP = SVG('<path d="M9.2 7.2 8 3.9M14.8 7.2 16 3.9"/><circle cx="7.8" cy="3.4" r="1.1" fill="currentColor"/><circle cx="16.2" cy="3.4" r="1.1" fill="currentColor"/>' +
    '<rect x="4.2" y="7.2" width="15.6" height="11.6" rx="4.6"/><path d="M7 20.8h3.2M13.8 20.8h3.2"/><circle cx="4.4" cy="7.6" r="1.9" fill="currentColor" stroke="none"/>' +
    '<text x="12" y="15.3" text-anchor="middle" font-size="6.2" font-weight="800" font-family="system-ui,sans-serif" fill="currentColor" stroke="none">Pay</text>');
  var ICON_OWE = SVG('<circle cx="13.6" cy="13.2" r="6.6"/><path d="M11.8 3.6h3.6M13.6 3.6v3M18.6 7.4l1.4-1.4M13.6 9.8v3.4h2.6"/>' +
    '<path d="M6 13.4 2.2 20.1h7.6z" fill="var(--card)"/><path d="M6 15.9v1.6"/><circle cx="6" cy="18.8" r=".35" fill="currentColor"/>');
  function nav(on) {
    var items = [['home', '⌂', 'ภาพรวม'], ['list', '☰', 'รายการ'], ['add', '+', 'บันทึก'], ['due', ICON_CARD, 'บัตรเครดิต'], ['settle', ICON_PP, 'PromptPay'], ['owe', ICON_OWE, 'ยอดค้าง']];
    return '<nav class="tabs">' + items.map(function (i) {
      return '<a href="#' + i[0] + '" class="' + (on === i[0] ? 'on ' : '') + (i[0] === 'add' ? 'add' : '') + '"><b>' + i[1] + '</b>' + i[2] + '</a>';
    }).join('') + '</nav>';
  }

  function header(title, right) {
    return '<div class="row between"><h1>' + esc(title) + '</h1>' + (right || '<a href="#settings" class="muted" aria-label="ตั้งค่า">⚙︎ ตั้งค่า</a>') + '</div>' +
      (S.queue.length ? '<div class="banner">รอส่งเข้า Sheet ' + S.queue.length + ' รายการ' + (navigator.onLine ? '' : ' (ออฟไลน์)') + '</div>' : '');
  }

  // ---- setup (first run on this device)
  function renderSetup(app) {
    app.innerHTML = '<h1>ตั้งค่าเครื่องนี้</h1><p class="muted">ทำครั้งเดียวต่อเครื่อง</p>' +
      '<label>ลิงก์ Apps Script (ลงท้ายด้วย /exec)</label><input id="u" type="url" placeholder="https://script.google.com/macros/s/…/exec" autocomplete="off">' +
      '<label>เครื่องนี้เป็นของ</label><div class="seg" id="me"><button data-v="A">A</button><button data-v="B">B</button></div>' +
      '<p></p><button class="btn" id="go">บันทึก</button>';
    var me = '';
    $$('#me button').forEach(function (b) { b.onclick = function () { me = b.dataset.v; $$('#me button').forEach(function (x) { x.classList.toggle('on', x === b); }); }; });
    $('#go').onclick = function () {
      var u = $('#u').value.trim();
      if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(u)) return toast('ลิงก์ต้องเป็น https://script.google.com/macros/s/…/exec');
      if (!me) return toast('เลือก A หรือ B');
      S.cfg = { apiUrl: u, me: me }; LS.set('kt_cfg', S.cfg); render();
    };
  }

  // ---- PIN lock
  function renderLock(app) {
    var pin = '', msg = '';
    function draw() {
      app.innerHTML = '<div style="padding-top:8vh"><h1 style="text-align:center">kidtang</h1>' +
        '<p class="muted" style="text-align:center">ใส่ PIN (' + PIN_MIN + ' หลักขึ้นไป)</p>' +
        '<div class="dots">' + (pin ? pin.replace(/./g, '●') : '&nbsp;') + '</div>' +
        '<p style="text-align:center;color:var(--bad);min-height:22px">' + esc(msg) + '</p>' +
        '<div class="pinpad">' + [1, 2, 3, 4, 5, 6, 7, 8, 9, 'del', 0, 'ok'].map(function (k) {
          return '<button data-k="' + k + '">' + (k === 'del' ? '⌫' : k === 'ok' ? 'ตกลง' : k) + '</button>';
        }).join('') + '</div>' +
        '<p style="text-align:center"><a href="#" id="forgot">ลืม PIN</a></p></div>';
      $$('.pinpad button').forEach(function (b) {
        b.onclick = function () {
          var k = b.dataset.k;
          if (k === 'del') pin = pin.slice(0, -1);
          else if (k === 'ok') return submit();
          else if (pin.length < 12) pin += k;
          msg = ''; draw();
        };
      });
      $('#forgot').onclick = function (e) { e.preventDefault(); renderReset(app); };
    }
    function submit() {
      if (pin.length < PIN_MIN) { msg = 'PIN ต้องมีอย่างน้อย ' + PIN_MIN + ' หลัก'; return draw(); }
      msg = 'กำลังตรวจสอบ…'; draw();
      var p = pin; pin = '';
      unlockWith(p, function (m) { msg = m; draw(); });
    }
    draw();
  }

  // ---- forgot PIN: emailed 6-digit code
  function renderReset(app) {
    var n = names();
    app.innerHTML = '<h1>รีเซ็ต PIN</h1><p class="muted">ส่งรหัสยืนยัน 6 หลักไปที่อีเมลที่ลงทะเบียนไว้</p>' +
      '<label>ส่งรหัสไปที่อีเมลของ</label><div class="seg" id="who"><button data-v="A">' + esc(n.A) + ' (A)</button><button data-v="B">' + esc(n.B) + ' (B)</button></div>' +
      '<p></p><button class="btn" id="send">ส่งรหัส</button><p class="muted small" id="sent"></p>' +
      '<label>รหัสยืนยัน 6 หลัก</label><input id="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code">' +
      '<label>PIN ใหม่ (' + PIN_MIN + ' หลักขึ้นไป)</label><input id="p1" type="password" inputmode="numeric" autocomplete="new-password">' +
      '<label>ใส่ PIN ใหม่อีกครั้ง</label><input id="p2" type="password" inputmode="numeric" autocomplete="new-password">' +
      '<p></p><button class="btn" id="ok">ตั้ง PIN ใหม่</button><p></p><button class="btn ghost" id="back">กลับ</button>';
    var who = '';
    $$('#who button').forEach(function (b) { b.onclick = function () { who = b.dataset.v; $$('#who button').forEach(function (x) { x.classList.toggle('on', x === b); }); }; });
    $('#back').onclick = function () { render(); };
    $('#send').onclick = function () {
      if (!who) return toast('เลือกว่าจะส่งไปอีเมลของใคร');
      if (!navigator.onLine) return toast('ต้องต่อเน็ตก่อน');
      $('#send').disabled = true;
      api('reset_request', { which: who }).then(function (r) {
        if (r.ok) $('#sent').textContent = r.sent_to ? 'ส่งรหัสไปที่ ' + r.sent_to + ' แล้ว (หมดอายุใน 10 นาที)' : 'ส่งคำขอแล้ว';
        else if (r.error === 'too_soon') toast('รออีก ' + r.retry_after_sec + ' วินาทีแล้วค่อยขอใหม่');
        else if (r.error === 'rate_limited') toast('ขอรหัสบ่อยเกินไป ลองใหม่ภายหลัง');
        else toast('ส่งไม่สำเร็จ');
      }).catch(function () { toast('ส่งไม่สำเร็จ'); }).then(function () { $('#send').disabled = false; });
    };
    $('#ok').onclick = function () {
      var code = $('#code').value.trim(), p1 = $('#p1').value, p2 = $('#p2').value;
      if (!/^\d{6}$/.test(code)) return toast('ใส่รหัส 6 หลักจากอีเมล');
      if (!/^\d+$/.test(p1) || p1.length < PIN_MIN) return toast('PIN ต้องเป็นตัวเลขอย่างน้อย ' + PIN_MIN + ' หลัก');
      if (p1 !== p2) return toast('PIN ทั้งสองช่องไม่ตรงกัน');
      api('reset_verify', { code: code, new_pin: p1 }).then(function (r) {
        if (r.ok) {
          S.token = r.token; LS.set('kt_token', r.token);
          return storeLocalVerifier(p1).then(function () { toast('ตั้ง PIN ใหม่แล้ว'); location.hash = '#home'; afterUnlock(); });
        }
        if (r.error === 'wrong_code') toast('รหัสไม่ถูกต้อง เหลืออีก ' + r.attempts_left + ' ครั้ง');
        else if (r.error === 'code_expired') toast('รหัสหมดอายุหรือใช้ไม่ได้แล้ว ขอรหัสใหม่');
        else if (r.error === 'weak_pin') toast(r.message);
        else toast('ไม่สำเร็จ');
      }).catch(function () { toast('ต้องต่อเน็ตก่อน'); });
    };
  }

  // ---- home dashboard
  function monthOptions() {
    var first = txs().reduce(function (m, t) { var y = L.ym(t.date); return y < m ? y : m; }, L.ym(today()));
    var out = [], cur = L.addMonths(L.ym(today()), 1);
    for (var m = cur; m >= first; m = L.addMonths(m, -1)) out.push(m);
    return out;
  }

  // ---- category donut: colors follow the category (sort order), never its rank this month
  var PIE_SLOTS = 8;
  function catColorMap() {
    var cats = ((S.data && S.data.categories) || []).filter(function (c) { return c.id !== 'cat_other'; })
      .slice().sort(function (a, b) { return (Number(a.sort_order) || 99) - (Number(b.sort_order) || 99); });
    var m = {};
    cats.forEach(function (c, i) { m[c.id] = i < PIE_SLOTS ? 'var(--c' + (i + 1) + ')' : 'var(--c-other)'; });
    return m;
  }
  function catPie(byCat, total, nameOf) {
    if (!total) return '<p class="muted small">ยังไม่มีรายการ</p>';
    var colors = catColorMap(), other = 0, otherIds = [];
    var rows = [];
    Object.keys(byCat).forEach(function (k) {
      if (!(byCat[k] > 0)) return;
      if (k && colors[k] && colors[k] !== 'var(--c-other)') rows.push({ id: k, v: byCat[k], name: nameOf(k), color: colors[k] });
      else if (!k) rows.push({ id: '', v: byCat[k], name: nameOf(''), color: 'var(--c-none)' });
      else { other += byCat[k]; otherIds.push(k); }
    });
    rows.sort(function (a, b) { return b.v - a.v; });
    if (other > 0) rows.push({ id: '_other', v: other, name: otherIds.length === 1 ? nameOf(otherIds[0]) : 'อื่นๆ', color: 'var(--c-other)' });
    catPie.rows = rows;
    var R = 70, r0 = 44, cx = 80, cy = 80, ang = -Math.PI / 2, paths = '';
    function pt(rad, a) { return (cx + rad * Math.cos(a)).toFixed(2) + ' ' + (cy + rad * Math.sin(a)).toFixed(2); }
    rows.forEach(function (x, i) {
      var frac = x.v / total, a1 = ang + frac * 2 * Math.PI;
      if (rows.length === 1) {
        paths += '<circle data-i="' + i + '" cx="' + cx + '" cy="' + cy + '" r="' + ((R + r0) / 2) + '" fill="none" stroke="' + x.color + '" stroke-width="' + (R - r0) + '"/>';
      } else {
        var big = frac > 0.5 ? 1 : 0;
        paths += '<path data-i="' + i + '" fill="' + x.color + '" stroke="var(--card)" stroke-width="2" stroke-linejoin="round" d="M' + pt(R, ang) +
          ' A' + R + ' ' + R + ' 0 ' + big + ' 1 ' + pt(R, a1) + ' L' + pt(r0, a1) + ' A' + r0 + ' ' + r0 + ' 0 ' + big + ' 0 ' + pt(r0, ang) + ' Z"/>';
      }
      ang = a1;
    });
    return '<div class="pie"><svg viewBox="0 0 160 160" role="img" aria-label="สัดส่วนค่าใช้จ่ายตามหมวดหมู่">' + paths +
      '<text x="80" y="76" text-anchor="middle" class="pie-l" id="pie_l">รวม</text>' +
      '<text x="80" y="94" text-anchor="middle" class="pie-v" id="pie_v">' + money(total) + '</text></svg></div>' +
      '<div class="legend">' + rows.map(function (x, i) {
        return '<div class="lg" data-i="' + i + '"><i style="background:' + x.color + '"></i><span class="grow">' + esc(x.name) + '</span>' +
          '<span class="muted small">' + (x.v / total * 100).toFixed(2) + '%</span><span class="num">' + money(x.v) + '</span></div>';
      }).join('') + '</div>';
  }
  function bindPie(total) {
    var rows = catPie.rows || [], cur = null, pinned = null;
    if (!$('#pie_l')) return;
    function show(i) {
      cur = i;
      $$('.pie [data-i], .legend .lg').forEach(function (el) { el.classList.toggle('dim', cur !== null && Number(el.dataset.i) !== cur); });
      $('#pie_l').textContent = cur === null ? 'รวม' : (rows[cur].v / total * 100).toFixed(2) + '%';
      $('#pie_v').textContent = money(cur === null ? total : rows[cur].v);
    }
    // tap pins a slice (tap again to clear); mouse hover previews it
    $$('.pie [data-i], .legend .lg').forEach(function (el) {
      var i = Number(el.dataset.i);
      el.addEventListener('click', function () { pinned = pinned === i ? null : i; show(pinned); });
      el.addEventListener('mouseenter', function () { show(i); });
      el.addEventListener('mouseleave', function () { show(pinned); });
    });
  }

  function renderHome(app) {
    var chs = chById(), cats = catById(), ym = S.month;
    var s = L.monthSummary(txs(), ym, chs), prev = L.monthSummary(txs(), L.addMonths(ym, -1), chs);
    var diff = prev.total ? (s.total - prev.total) / prev.total * 100 : null;
    var unfilled = txs().filter(function (t) { return !L.hasPayer(t); }).length;
    var months = monthOptions(), years = {};
    months.forEach(function (m) { years[m.slice(0, 4)] = true; });
    var bars = [], max = 0;
    for (var k = 5; k >= 0; k--) { var m = L.addMonths(ym, -k), v = L.monthSummary(txs(), m, chs).total; bars.push([m, v]); if (v > max) max = v; }
    function breakdown(obj, nameOf) {
      var rows = Object.keys(obj).map(function (k) { return [k, obj[k]]; }).sort(function (a, b) { return b[1] - a[1]; });
      if (!rows.length) return '<p class="muted small">ยังไม่มีรายการ</p>';
      return rows.map(function (r) {
        var pct = s.total ? Math.max(2, r[1] / s.total * 100) : 0;
        return '<div style="margin:8px 0"><div class="row between"><span>' + esc(nameOf(r[0])) + '</span><span class="num">' + money(r[1]) + '</span></div>' +
          '<div class="meter"><i style="width:' + pct.toFixed(2) + '%"></i></div></div>';
      }).join('');
    }
    var n = names();
    app.innerHTML = header('ภาพรวม') +
      '<div class="row"><select id="mm" class="grow">' + L.MON.map(function (_, i) {
        var v = ('0' + (i + 1)).slice(-2); return '<option value="' + v + '"' + (ym.slice(5) === v ? ' selected' : '') + '>' + L.thMonth('2000-' + v).split(' ')[0] + '</option>';
      }).join('') + '</select><select id="yy" class="grow">' + Object.keys(years).sort().reverse().map(function (y) {
        return '<option value="' + y + '"' + (ym.slice(0, 4) === y ? ' selected' : '') + '>' + (Number(y) + 543) + '</option>';
      }).join('') + '</select></div>' +
      (unfilled ? '<a href="#list" id="gofill" class="banner" style="display:block;text-decoration:none">ยังไม่ระบุคนจ่ายเงิน ' + unfilled + ' รายการ แตะเพื่อเติม</a>' : '') +
      '<div id="mview" class="swipe"><div class="card" id="sw"><div class="row between"><span class="muted">' + L.thMonth(ym) + '</span><span class="muted small">ปัดซ้าย-ขวาเพื่อเปลี่ยนเดือน</span></div>' +
      '<div class="big num">' + money(s.total) + '</div>' +
      '<div class="muted small">' + s.count + ' รายการ' + (diff === null ? '' : ' · <span class="' + (diff > 0 ? 'up' : 'down') + '">' + (diff > 0 ? '▲' : '▼') + Math.abs(diff).toFixed(2) + '%</span> จากเดือนก่อน') + '</div>' +
      '<div class="row" style="margin-top:10px;gap:14px"><span class="pill a">' + esc(n.A) + ' จ่าย ' + money(s.paidA) + '</span><span class="pill b">' + esc(n.B) + ' จ่าย ' + money(s.paidB) + '</span>' +
      (s.unknown ? '<span class="pill warn">ไม่ระบุ ' + money(s.unknown) + '</span>' : '') + '</div>' +
      '<div class="bars">' + bars.map(function (b) {
        return '<div class="bar' + (b[0] === ym ? ' cur' : '') + '"><i style="height:' + (max ? Math.max(2, b[1] / max * 100) : 2) + '%"></i>' + L.thMonth(b[0]).split(' ')[0] + '</div>';
      }).join('') + '</div></div>' +
      '<div class="card"><h2 style="margin-top:0">ตามหมวดหมู่</h2>' + catPie(s.byCat, s.total, function (id) { return id ? (cats[id] ? cats[id].name : id) : 'ยังไม่ระบุหมวด'; }) + '</div>' +
      '<div class="card"><h2 style="margin-top:0">ตามช่องทางจ่าย</h2>' + breakdown(s.byCh, function (id) { return chLabel(chs[id]); }) + '</div></div>' + nav('home');
    var mv = $('#mview'), calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // new month slides in from the side the finger moved away from
    if (S.swipeIn && !calm) {
      mv.style.transition = 'none';
      mv.style.transform = 'translateX(' + (S.swipeIn > 0 ? 35 : -35) + '%)'; mv.style.opacity = '0';
      void mv.offsetWidth;
      mv.style.transition = 'transform .24s cubic-bezier(.2,.8,.2,1), opacity .24s ease-out';
      mv.style.transform = ''; mv.style.opacity = '';
    }
    S.swipeIn = 0;
    function setMonth(m) { S.swipeIn = m > ym ? 1 : m < ym ? -1 : 0; S.month = m; render(); }
    $('#mm').onchange = $('#yy').onchange = function () { setMonth($('#yy').value + '-' + $('#mm').value); };
    if ($('#gofill')) $('#gofill').onclick = function () { S.listFilter = 'unfilled'; };
    bindPie(s.total);
    // drag follows the finger; past the threshold it slides out and the next month slides in
    var x0 = null, y0 = 0, t0 = 0, dx = 0, lock = null, busy = false;
    mv.addEventListener('touchstart', function (e) {
      if (busy || e.touches.length > 1) return;
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now(); dx = 0; lock = null;
      mv.style.transition = 'none';
    }, { passive: true });
    mv.addEventListener('touchmove', function (e) {
      if (x0 === null) return;
      var mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
      if (!lock && (Math.abs(mx) > 8 || Math.abs(my) > 8)) lock = Math.abs(mx) > Math.abs(my) ? 'h' : 'v';
      if (lock !== 'h') return;
      dx = mx;
      mv.style.transform = 'translateX(' + dx + 'px)';
      mv.style.opacity = String(Math.max(0.35, 1 - Math.abs(dx) / (mv.offsetWidth * 1.4)));
    }, { passive: true });
    function endDrag() {
      if (x0 === null) return;
      var fast = Math.abs(dx) > 30 && Date.now() - t0 < 250, go = lock === 'h' && (Math.abs(dx) > mv.offsetWidth * 0.22 || fast);
      x0 = null;
      if (!go) {
        mv.style.transition = 'transform .2s ease-out, opacity .2s ease-out';
        mv.style.transform = ''; mv.style.opacity = '';
        return;
      }
      var dir = dx < 0 ? 1 : -1, next = L.addMonths(ym, dir);
      if (calm) return setMonth(next);
      busy = true;
      mv.style.transition = 'transform .16s ease-in, opacity .16s ease-in';
      mv.style.transform = 'translateX(' + (dir > 0 ? -100 : 100) + '%)'; mv.style.opacity = '0';
      setTimeout(function () { setMonth(next); }, 160);
    }
    mv.addEventListener('touchend', endDrag);
    mv.addEventListener('touchcancel', endDrag);
  }

  // ---- list
  function renderList(app) {
    var chs = chById(), cats = catById(), n = names();
    var rows = txs().filter(function (t) {
      if (S.listFilter === 'unfilled') return !L.hasPayer(t);
      return L.ym(t.date) === S.month;
    });
    if (S.listQuery) { var q = S.listQuery.toLowerCase(); rows = rows.filter(function (t) { return String(t.description).toLowerCase().indexOf(q) >= 0; }); }
    rows.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var shown = rows.slice(0, 300), lastDay = '';
    app.innerHTML = header('รายการ', '<span class="row" style="gap:14px"><a href="#history" class="muted">↺ ประวัติ</a><a href="#settings" class="muted" aria-label="ตั้งค่า">⚙︎ ตั้งค่า</a></span>') +
      '<div class="seg"><button data-f="all" class="' + (S.listFilter === 'all' ? 'on' : '') + '">' + L.thMonth(S.month) + '</button>' +
      '<button data-f="unfilled" class="' + (S.listFilter === 'unfilled' ? 'on' : '') + '">ยังไม่ระบุคนจ่ายเงิน</button></div>' +
      (S.listFilter === 'all' ? '<div class="row" style="margin-top:8px"><button class="btn ghost small" id="pm">‹ เดือนก่อน</button><span class="grow"></span><button class="btn ghost small" id="nm">เดือนถัดไป ›</button></div>' : '') +
      '<input id="q" placeholder="ค้นหารายการ" value="' + esc(S.listQuery) + '" style="margin-top:8px">' +
      '<p class="muted small">' + rows.length + ' รายการ' + (rows.length > shown.length ? ' (แสดง 300 รายการล่าสุด)' : '') + '</p>' +
      '<div class="card list">' + (shown.length ? shown.map(function (t) {
        var day = t.date !== lastDay ? '<div class="daylabel">' + esc(t.date) + '</div>' : ''; lastDay = t.date;
        var who = t.paid_by ? '<span class="pill ' + t.paid_by.toLowerCase() + '">' + esc(n[t.paid_by] || t.paid_by) + (isCardCh(chs[t.channel_id]) ? ' รูดบัตร' : ' จ่าย' + (L.repayOf(t) > 0 ? ' · ' + esc(n[t.paid_by === 'A' ? 'B' : 'A']) + ' คืน ' + money(L.repayOf(t)) : '')) + '</span>' : '<span class="pill warn">ยังไม่ระบุ</span>';
        return day + '<div class="item" data-id="' + esc(t.id) + '"><div class="grow"><div>' + esc(t.description) + (t._pending ? ' <span class="pill">รอส่ง</span>' : '') + '</div>' +
          '<div class="muted small">' + esc(chLabel(chs[t.channel_id])) + (t.category_id && cats[t.category_id] ? ' · ' + esc(cats[t.category_id].name) : '') + ' · รอบ ' + esc(t.billing_cycle || '-') + '</div>' + who + '</div>' +
          '<div class="num">' + money(t.amount) + '</div></div>';
      }).join('') : '<p class="muted">ไม่มีรายการ</p>') + '</div>' + nav('list');
    $$('.seg button[data-f]').forEach(function (b) { b.onclick = function () { S.listFilter = b.dataset.f; render(); }; });
    if ($('#pm')) { $('#pm').onclick = function () { S.month = L.addMonths(S.month, -1); render(); }; $('#nm').onclick = function () { S.month = L.addMonths(S.month, 1); render(); }; }
    $('#q').oninput = function () { S.listQuery = this.value; clearTimeout(renderList._t); renderList._t = setTimeout(function () { render(); var q = $('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }, 300); };
    $$('.item').forEach(function (el) { el.onclick = function () { location.hash = '#edit/' + el.dataset.id; }; });
  }

  // ---- edit history (who added / edited / deleted what). "Who" = the person this device is set to.
  var H_VERB = { add: 'เพิ่ม', edit: 'แก้ไข', 'delete': 'ลบ', stop: 'หยุด', close: 'ปิดยอด', reopen: 'เปิดยอดอีกครั้ง' };
  var H_ENT = { tx: 'รายการ', settle: 'การโอน', rec: 'รายการประจำ', ch: 'ช่องทางจ่าย', debt: 'ยอดค้าง', inst: 'การจ่ายยอดค้าง' };
  var H_FIELD = { date: 'วันที่', description: 'ชื่อรายการ', amount: 'จำนวนเงิน', category_id: 'หมวดหมู่', channel_id: 'จ่ายผ่าน',
    paid_by: 'คนจ่ายเงิน', repay: 'ยอดจ่ายคืน', note: 'โน้ต', bucket_id: 'กลุ่ม', receipt_url: 'ใบเสร็จ',
    name: 'ชื่อ', kind: 'ประเภท', last4: 'เลขท้ายบัตร', credit_limit: 'วงเงิน', limit_group: 'กลุ่มวงเงิน', cycle_start_day: 'วันตัดรอบ', due_day: 'วันครบกำหนด',
    pay_to_bank: 'ธนาคาร', pay_to_account: 'เลขบัญชี', color: 'สี', active: 'ใช้งาน', principal: 'ยอดเงิน', monthly_payment: 'เดือนละ',
    total_installments: 'จำนวนงวด', interest_rate: 'ดอกเบี้ย %', group: 'หมวด', debtor: 'คนจ่าย', creditor: 'จ่ายคืนให้', status: 'สถานะ', sort_order: 'ลำดับ' };
  var OP_H = { tx_add: ['add', 'tx'], tx_update: ['edit', 'tx'], tx_delete: ['delete', 'tx'], settle_add: ['add', 'settle'], rec_add: ['add', 'rec'], rec_stop: ['stop', 'rec'],
    ch_add: ['add', 'ch'], ch_update: ['edit', 'ch'], ch_delete: ['delete', 'ch'], debt_add: ['add', 'debt'], debt_update: ['edit', 'debt'], inst_add: ['add', 'inst'], inst_delete: ['delete', 'inst'] };

  function histVal(f, v) {
    if (v === '' || v === null || v === undefined) return '(ว่าง)';
    if (f === 'amount' || f === 'repay' || f === 'principal' || f === 'monthly_payment' || f === 'credit_limit') return money(v);
    if (f === 'debtor' || f === 'creditor') return names()[v] || v;
    if (f === 'kind') return CH_KIND[v] || v;
    if (f === 'paid_by') return names()[v] || v;
    if (f === 'category_id') { var c = catById()[v]; return c ? c.name : v; }
    if (f === 'channel_id') { var ch = chById()[v]; return ch ? chLabel(ch) : v; }
    if (f === 'date') return String(v).slice(0, 10);
    return v;
  }

  function histRows() {
    var byId = {}; txs().forEach(function (t) { byId[t.id] = t; });
    var rec = {}; (S.data.recurring || []).forEach(function (r) { rec[r.id] = r; });
    // ops still waiting to be sent show on top
    var pending = S.queue.filter(function (op) { return OP_H[op.op]; }).map(function (op) {
      var d = op.data || {}, src = op.op.indexOf('rec') === 0 ? rec[op.id] : byId[op.id];
      var t = Object.assign({}, src || {}, d);
      var sum = op.op === 'settle_add' ? (d.kind === 'repay' ? 'โอนคืน ' : 'จ่ายบัตร ' + (d.cycle_or_ref || '') + ' ') + money(d.amount)
        : (t.description || '') + ' ' + money(t.amount);
      return { by: op.by, action: OP_H[op.op][0], entity: OP_H[op.op][1], entity_id: op.id, summary: sum,
        changes: op.op === 'settle_add' ? { from: [null, d.from], to: [null, d.to] } : null, at: '', pending: true };
    }).reverse();
    return pending.concat(S.data.history || []);
  }

  function renderHistory(app) {
    var n = names(), live = {}; txs().forEach(function (t) { live[t.id] = true; });
    var f = S.histWho || 'all';
    var rows = histRows().filter(function (h) { return f === 'all' || h.by === f; });
    var lastDay = '';
    app.innerHTML = header('ประวัติการแก้ไข', '<a href="#list" class="muted">‹ กลับ</a>') +
      '<div class="seg"><button data-w="all" class="' + (f === 'all' ? 'on' : '') + '">ทั้งหมด</button>' +
      '<button data-w="A" class="' + (f === 'A' ? 'on' : '') + '">' + esc(n.A) + '</button>' +
      '<button data-w="B" class="' + (f === 'B' ? 'on' : '') + '">' + esc(n.B) + '</button></div>' +
      '<p class="muted small">แสดง 300 ครั้งล่าสุด (ทั้งหมดอยู่ในแท็บ History ของ Sheet) · ชื่อคนทำมาจากเครื่องที่ใช้บันทึก</p>' +
      '<div class="card list hist">' + (rows.length ? rows.map(function (h) {
        var day = h.pending ? 'รอส่งเข้า Sheet' : String(h.at).slice(0, 10);
        var dl = day !== lastDay ? '<div class="daylabel">' + esc(day) + '</div>' : ''; lastDay = day;
        var who = h.by === 'A' || h.by === 'B' ? '<span class="pill ' + h.by.toLowerCase() + '">' + esc(n[h.by]) + '</span>' : '<span class="pill">ไม่ทราบ</span>';
        var verb = h.entity === 'settle' ? 'บันทึก' : (H_VERB[h.action] || h.action), ent = H_ENT[h.entity] === undefined ? h.entity : H_ENT[h.entity];
        var ch = h.changes || {}, lines = '';
        if (h.entity === 'settle') {
          if (ch.from && ch.to) lines = '<div class="muted small">' + esc(n[ch.from[1]] || ch.from[1]) + ' → ' + esc(ch.to[1] === 'card' ? 'บัตร' : (n[ch.to[1]] || ch.to[1])) + '</div>';
        } else {
          lines = Object.keys(ch).map(function (k) {
            return '<div class="chg small"><span class="muted">' + esc(H_FIELD[k] || k) + '</span> <s>' + esc(histVal(k, ch[k][0])) + '</s> → <b>' + esc(histVal(k, ch[k][1])) + '</b></div>';
          }).join('');
        }
        var open = h.entity === 'tx' && h.action !== 'delete' && live[h.entity_id];
        return dl + '<div class="item hitem act-' + esc(h.action) + '"' + (open ? ' data-open="' + esc(h.entity_id) + '"' : '') + '>' +
          '<div class="grow"><div>' + who + ' <b class="hverb">' + esc(verb) + '</b>' + esc(ent || '') + (h.pending ? ' <span class="pill">รอส่ง</span>' : '') + '</div>' +
          '<div>' + esc(h.summary) + '</div>' + lines + '</div>' +
          '<div class="muted small">' + esc(h.pending ? '' : String(h.at).slice(11, 16)) + '</div></div>';
      }).join('') : '<p class="muted">ยังไม่มีประวัติ (เริ่มบันทึกหลังอัปเดต Apps Script)</p>') + '</div>' + nav('list');
    $$('.seg button[data-w]').forEach(function (b) { b.onclick = function () { S.histWho = b.dataset.w; render(); }; });
    $$('[data-open]').forEach(function (el) { el.onclick = function () { location.hash = '#edit/' + el.dataset.open; }; });
  }

  // ---- payment channels (cards, PromptPay, bank transfer ...)
  var CH_KIND = { credit_card: 'บัตรเครดิต', cash_card: 'บัตรกดเงินสด', promptpay: 'PromptPay', bank_transfer: 'โอนบัญชี', cash: 'เงินสด', other: 'อื่นๆ' };
  var CARD_COLORS = ['#1d3557', '#9b2226', '#2d6a4f', '#5a189a', '#8a6d1d', '#222222', '#0f766e', '#c2456c'];
  // card looks drawn in CSS (stored in the channel's colour field as 'd:<id>')
  var CARD_DESIGNS = {
    premier: { name: 'UOB Premier', brand: 'UOB', prod: 'PREMIER' },
    one: { name: 'UOB ONE', brand: 'UOB', prod: 'ONE' },
    simple: { name: 'UOB SIMPLE', brand: 'UOB', prod: 'SIMPLE' },
    cashplus: { name: 'UOB Cash Plus', brand: 'UOB', prod: 'CASH<i></i>PLUS' },
    ktc: { name: 'KTC Visa Platinum', brand: 'KTC', prod: 'VISA<small>Platinum</small>' }
  };
  function designOf(c) { var m = /^d:(\w+)$/.exec(String(c.color || '')); return m && CARD_DESIGNS[m[1]] ? m[1] : null; }
  function brandHtml(b) { return b === 'UOB' ? '<span class="cc-bars"></span><span class="holo">UOB</span>' : '<span class="cc-ktc">' + b + '</span>'; }
  var TH_S = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  function cardKind(k) { return k === 'credit_card' || k === 'cash_card'; }
  function bySort(a, b) { return (Number(a.sort_order) || 999) - (Number(b.sort_order) || 999); }
  function isActive(c) { return c.active !== false && c.active !== 'FALSE'; }
  function shortDate(iso) { return iso ? Number(iso.slice(8, 10)) + ' ' + TH_S[Number(iso.slice(5, 7)) - 1] : '-'; }
  function cardColor(c) {
    if (c.color && String(c.color).charAt(0) === '#') return c.color;
    var k = String(c.limit_group || c.name || ''), h = 0;
    for (var i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) >>> 0;
    return CARD_COLORS[h % CARD_COLORS.length];
  }
  function nextDue(c, t) {
    var ymNow = t.slice(0, 7), d = L.dueDate(c, L.labelOfYm(ymNow));
    return d >= t ? d : L.dueDate(c, L.labelOfYm(L.addMonths(ymNow, 1)));
  }
  function cardTile(c, still) {
    var t = today(), u = L.cardUsage(txs(), S.data.channels || [], c, t), cut = L.nextCut(c, t);
    var shared = u.members.filter(function (x) { return x.id !== c.id; }).map(function (x) { return x.name; });
    var pct = u.limit ? Math.max(0, Math.min(100, u.used / u.limit * 100)) : 0;
    var dz = designOf(c), D = dz && CARD_DESIGNS[dz];
    var tag = still === true ? 'div' : 'a';
    return '<' + tag + ' class="ccard' + (dz ? ' d-' + dz : '') + '"' + (tag === 'a' ? ' href="#channel/' + esc(c.id) + '"' : '') + (dz ? '' : ' style="--cc:' + esc(cardColor(c)) + '"') + '>' +
      (D ? '<div class="cc-head"><span class="cc-brand">' + brandHtml(D.brand) + '</span><span class="cc-prod">' + D.prod + '</span></div>'
        : '<div class="cc-head"><b class="cc-name">' + esc(c.name) + '</b></div>') +
      '<div class="cc-mid"><span class="cc-chip"></span><span class="cc-num">•••• ' + esc(c.last4 || '····') + '</span>' + '</div>' +
      (u.limit ? '<div class="row between cc-lim"><span>วงเงิน</span><b class="num">' + money(u.limit) + '</b></div>' +
        '<div class="cc-bar"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
        '<div class="cc-small">ใช้ไป ~' + money(u.used) + ' · เหลือ ~' + money(u.left) + '</div>'
        : '<div class="cc-small">ยังไม่ได้ใส่วงเงิน</div>') +
      (shared.length ? '<div class="cc-small">ใช้วงเงินร่วมกับ ' + esc(shared.join(', ')) + '</div>' : '') +
      '<div class="cc-small">ตัดรอบ ~' + shortDate(cut) + ' · ครบกำหนด ~' + shortDate(nextDue(c, t)) + '</div></' + tag + '>';
  }

  function renderChannels(app) {
    var all = (S.data.channels || []).slice().sort(bySort);
    var cards = all.filter(function (c) { return isActive(c) && cardKind(c.kind); });
    var others = all.filter(function (c) { return isActive(c) && !cardKind(c.kind); });
    var hidden = all.filter(function (c) { return !isActive(c); });
    function line(c, restore) {
      return '<div class="item" ' + (restore ? '' : 'data-go="' + esc(c.id) + '"') + '><div class="grow">' + esc(chLabel(c)) + '<div class="muted small">' + esc(CH_KIND[c.kind] || c.kind) +
        (c.pay_to_account ? ' · โอนเข้า ' + esc(c.pay_to_bank) + ' ' + esc(c.pay_to_account) : '') + '</div></div>' +
        (restore ? '<button class="btn ghost small" data-restore="' + esc(c.id) + '">กู้คืน</button>' : '<span class="muted">›</span>') + '</div>';
    }
    app.innerHTML = header('ช่องทางจ่าย', '<a href="#settings" class="muted">‹ ตั้งค่า</a>') +
      '<h2>บัตร (' + cards.length + ' ใบ)</h2><div class="cards">' + cards.map(cardTile).join('') + '</div>' +
      '<h2>ช่องทางอื่น</h2><div class="card list">' + (others.length ? others.map(function (c) { return line(c); }).join('') : '<p class="muted">ยังไม่มี</p>') + '</div>' +
      (hidden.length ? '<details class="card"><summary>ลบไปแล้ว (' + hidden.length + ')</summary><div class="list">' + hidden.map(function (c) { return line(c, true); }).join('') + '</div></details>' : '') +
      '<p></p><button class="btn" id="c_new">+ เพิ่มช่องทางจ่าย</button>' + nav('');
    $('#c_new').onclick = function () { location.hash = '#channel/new'; };
    $$('[data-go]').forEach(function (el) { el.onclick = function () { location.hash = '#channel/' + el.dataset.go; }; });
    $$('[data-restore]').forEach(function (b) { b.onclick = function () { enqueue({ op: 'ch_update', id: b.dataset.restore, data: { active: true } }); toast('กู้คืนแล้ว'); render(); }; });
  }

  function renderChannelForm(app, id) {
    var c = id !== 'new' ? chById()[id] : null;
    if (id !== 'new' && !c) { location.hash = '#channels'; return; }
    var v = c || { kind: 'credit_card' }, color = v.color || '';
    var groups = {}; (S.data.channels || []).forEach(function (x) { if (x.limit_group) groups[x.limit_group] = 1; });
    function val(k) { return esc(v[k] === undefined || v[k] === null ? '' : v[k]); }
    app.innerHTML = header(c ? 'แก้ไขช่องทาง' : 'เพิ่มช่องทางจ่าย', '<a href="#channels" class="muted">‹ กลับ</a>') +
      (c && cardKind(c.kind) ? '<div class="cards">' + cardTile(c, true) + '</div>' : '') +
      '<div class="card"><label>ชื่อ</label><input id="c_name" value="' + val('name') + '" placeholder="เช่น KTC VISA">' +
      '<label>ประเภท</label><select id="c_kind">' + Object.keys(CH_KIND).map(function (k) { return '<option value="' + k + '"' + (k === v.kind ? ' selected' : '') + '>' + CH_KIND[k] + '</option>'; }).join('') + '</select>' +
      '<div id="c_cardf">' +
      '<label>เลขท้ายบัตร 4 หลัก (ไม่ต้องใส่เลขเต็ม)</label><input id="c_last4" inputmode="numeric" maxlength="4" value="' + val('last4') + '">' +
      '<label>วงเงิน (บาท)</label><input id="c_limit" inputmode="decimal" value="' + val('credit_limit') + '">' +
      '<label>กลุ่มวงเงินร่วม (บัตรที่ใช้วงเงินก้อนเดียวกันให้ใส่ชื่อกลุ่มเหมือนกัน ไม่มีก็เว้นว่าง)</label><input id="c_group" list="c_groups" value="' + val('limit_group') + '">' +
      '<datalist id="c_groups">' + Object.keys(groups).map(function (g) { return '<option value="' + esc(g) + '">'; }).join('') + '</datalist>' +
      '<div class="row" style="gap:10px;align-items:flex-start"><div class="grow"><label>วันตัดรอบ</label><input id="c_cut" inputmode="numeric" placeholder="เช่น 5" value="' + val('cycle_start_day') + '"></div>' +
      '<div class="grow"><label>วันครบกำหนดจ่าย</label><input id="c_due" inputmode="numeric" placeholder="31 = สิ้นเดือน" value="' + val('due_day') + '"></div></div>' +
      '<p class="muted small">ยอดที่รูดตั้งแต่วันตัดรอบเป็นต้นไปจะเข้าบิลเดือนถัดไป</p>' +
      '<label>ลายบัตร</label><div class="designs">' + Object.keys(CARD_DESIGNS).map(function (k) {
        return '<button type="button" data-color="d:' + k + '" class="ccard mini d-' + k + (('d:' + k) === color ? ' on' : '') + '"><span class="cc-prod">' + CARD_DESIGNS[k].prod + '</span><em>' + esc(CARD_DESIGNS[k].name) + '</em></button>';
      }).join('') + '</div>' +
      '<label>หรือสีพื้น</label><div class="swatches">' + CARD_COLORS.map(function (k) { return '<button type="button" data-color="' + k + '" class="' + (k === color ? 'on' : '') + '" style="background:' + k + '" aria-label="สี ' + k + '"></button>'; }).join('') + '</div>' +
      '</div>' +
      '<label id="c_payl"></label><div class="row" style="gap:10px"><input id="c_bank" placeholder="ธนาคาร" value="' + val('pay_to_bank') + '" style="flex:1"><input id="c_acc" placeholder="เลขบัญชี" inputmode="numeric" value="' + val('pay_to_account') + '" style="flex:2"></div>' +
      '<p></p><button class="btn" id="c_save">บันทึก</button>' +
      (c ? '<p></p><button class="btn ghost" id="c_del">ลบช่องทางนี้</button><p class="muted small">รายการเก่าที่ใช้ช่องทางนี้ยังอยู่ครบ แค่จะไม่ให้เลือกตอนบันทึกใหม่ และกู้คืนได้ที่หน้าช่องทางจ่าย</p>' : '') +
      '</div>' + nav('');
    function syncKind() {
      var card = cardKind($('#c_kind').value);
      $('#c_cardf').style.display = card ? '' : 'none';
      $('#c_payl').textContent = card ? 'บัญชีที่ใช้โอนจ่ายบัตร' : 'บัญชีปลายทางสำหรับโอนคืน (ถ้ามี)';
    }
    $('#c_kind').onchange = syncKind; syncKind();
    $$('[data-color]').forEach(function (b) { b.onclick = function () { color = b.dataset.color; $$('[data-color]').forEach(function (x) { x.classList.toggle('on', x === b); }); }; });
    $('#c_save').onclick = function () {
      var kind = $('#c_kind').value, card = cardKind(kind);
      var d = { name: $('#c_name').value.trim(), kind: kind, pay_to_bank: $('#c_bank').value.trim(), pay_to_account: $('#c_acc').value.replace(/[^\d-]/g, '') };
      if (!d.name) return toast('ใส่ชื่อช่องทาง');
      if (card) {
        var l4 = $('#c_last4').value.trim(), lim = $('#c_limit').value.replace(/,/g, '').trim(), limN = '';
        if (l4 && !/^\d{4}$/.test(l4)) return toast('เลขท้ายบัตรต้องเป็นตัวเลข 4 หลัก');
        if (lim) { try { limN = C.evaluate(lim); } catch (e) { return toast('วงเงินไม่ถูกต้อง'); } }
        var cut = Number($('#c_cut').value), due = Number($('#c_due').value);
        if (!(cut >= 1 && cut <= 31)) return toast('วันตัดรอบต้องเป็น 1 ถึง 31');
        if (!(due >= 1 && due <= 31)) return toast('วันครบกำหนดต้องเป็น 1 ถึง 31');
        Object.assign(d, { last4: l4, credit_limit: limN, limit_group: $('#c_group').value.trim(), cycle_start_day: cut, due_day: due, color: color });
      }
      if (c) enqueue({ op: 'ch_update', id: c.id, data: d });
      else {
        d.owner = S.cfg.me;
        d.sort_order = (S.data.channels || []).reduce(function (m, x) { return Math.max(m, Number(x.sort_order) || 0); }, 0) + 1;
        enqueue({ op: 'ch_add', id: newId('ch_'), data: d });
      }
      toast('บันทึกแล้ว'); location.hash = '#channels';
    };
    if (c) $('#c_del').onclick = function () {
      if (!confirm('ลบ "' + c.name + '"?')) return;
      enqueue({ op: 'ch_delete', id: c.id, data: {} }); toast('ลบแล้ว'); location.hash = '#channels';
    };
  }

  // ---- outstanding balances (Debts + Installments): loans/help for family, and monthly PromptPay food + card amounts
  var OWE_GROUPS = [['loan', 'รายการผ่อน, ช่วยที่บ้าน'], ['monthly', 'ค่ากิน + บัตรเครดิต']];
  function debtList() { return (S.data.debts || []).filter(function (d) { return d.status !== 'deleted'; }).sort(bySort); }
  function instList() { return S.data.installments || []; }
  function debtWho(d) { var n = names(); return d.creditor ? n[d.debtor] + ' ต้องคืน ' + n[d.creditor] : n[d.debtor] + ' ผ่อน/จ่ายเอง'; }
  function payToHtml(ch) {
    if (!ch || !ch.pay_to_account) return '';
    return '<div class="payto"><span>โอนคืนเข้า <b>' + esc(ch.pay_to_bank) + ' ' + esc(ch.pay_to_account) + '</b></span>' +
      '<button class="btn ghost small" data-copy="' + esc(String(ch.pay_to_account).replace(/\D/g, '')) + '">คัดลอก</button></div>';
  }
  function bindCopy() {
    $$('[data-copy]').forEach(function (b) {
      b.onclick = function (e) {
        e.preventDefault(); e.stopPropagation();
        var v = b.dataset.copy;
        (navigator.clipboard ? navigator.clipboard.writeText(v) : Promise.reject()).then(function () { toast('คัดลอกเลขบัญชีแล้ว'); }, function () { toast(v); });
      };
    });
  }

  function renderOwe(app) {
    var n = names(), g = S.oweTab || 'loan', all = debtList(), I = instList(), chs = chById();
    var tot = L.debtTotals(all, I), live = L.owe(txs(), chs, S.data.settlements || []);
    var liveDebtor = live.aOwesB > 0 ? 'A' : 'B', liveAmt = Math.abs(live.aOwesB);
    var rows = all.filter(function (d) { return (d.group || 'loan') === g; });
    var open = rows.filter(function (d) { return d.status !== 'closed'; }), closed = rows.filter(function (d) { return d.status === 'closed'; });
    // where to transfer: open "pay back" items grouped by channel
    var byCh = {};
    all.forEach(function (d) {
      if (d.status === 'closed' || !d.creditor) return;
      var k = d.channel_id || '';
      byCh[k] = L.r2((byCh[k] || 0) + L.debtStats(d, I).remaining);
    });
    var summary = Object.keys(tot).sort(function (x, y) { return (x.slice(-1) === '>') - (y.slice(-1) === '>') || (x < y ? -1 : 1); }).map(function (k) {
      var p = k.split('>'), debtor = p[0], creditor = p[1];
      var head = creditor ? n[debtor] + ' ต้องคืน ' + n[creditor] : n[debtor] + ' ผ่อน/จ่ายเอง (บัตร/สินเชื่อ)';
      var parts = OWE_GROUPS.map(function (x) { var v = L.debtTotals(all, I, x[0])[k]; return v ? '<div class="row between small"><span class="muted">' + x[1] + '</span><span class="num">' + money(v) + '</span></div>' : ''; }).join('');
      return '<div class="osum"><div class="row between"><b>' + esc(head) + '</b><b class="num big">' + money(tot[k]) + '</b></div>' + parts + '</div>';
    }).join('');
    var chLines = Object.keys(byCh).filter(function (k) { return byCh[k] > 0; }).map(function (k) {
      var ch = chs[k];
      return '<div class="row between small"><span>ผ่าน ' + esc(ch ? ch.name : 'ไม่ระบุช่องทาง') + '</span><span class="num">' + money(byCh[k]) + '</span></div>' + payToHtml(ch);
    }).join('');
    function item(d) {
      var st = L.debtStats(d, I), ch = chs[d.channel_id], isClosed = d.status === 'closed';
      var meta = [ch ? esc(ch.name) : '', esc(debtWho(d))];
      if (Number(d.monthly_payment)) meta.push('เดือนละ ' + money(d.monthly_payment) + (d.total_installments ? ' · ' + st.count + '/' + esc(d.total_installments) + ' งวด' : ''));
      return '<div class="item debt' + (isClosed ? ' done' : '') + '" data-debt="' + esc(d.id) + '">' +
        '<button class="chk' + (isClosed ? ' on' : '') + '" data-tick="' + esc(d.id) + '" aria-label="' + (isClosed ? 'เปิดยอดอีกครั้ง' : 'ปิดยอด') + '">' + (isClosed ? '✓' : '') + '</button>' +
        '<div class="grow"><div>' + esc(d.name) + '</div><div class="muted small">' + meta.filter(String).join(' · ') + '</div>' +
        (st.paid > 0 && !isClosed ? '<div class="pbar"><i style="width:' + st.pct.toFixed(1) + '%"></i></div><div class="muted small">จ่ายแล้ว ' + money(st.paid) + ' จาก ' + money(st.principal) + '</div>' : '') +
        '</div><div class="num">' + (isClosed ? '<span class="muted">' + money(st.principal) + '</span>' : money(st.remaining)) + '</div></div>';
    }
    app.innerHTML = header('ยอดค้าง') +
      '<div class="card">' + (summary || '<p class="muted">ไม่มียอดค้าง</p>') +
      (liveAmt > 0 ? '<a class="row between small plain" href="#settle" style="margin-top:8px"><span class="muted">+ ยอดจากรายการ PromptPay ในแอป (' + esc(n[liveDebtor]) + ' ต้องคืน)</span><span class="num">' + money(liveAmt) + ' ›</span></a>' : '') +
      (chLines ? '<div class="sep"></div>' + chLines : '') + '</div>' +
      '<div class="seg">' + OWE_GROUPS.map(function (x) { return '<button data-g="' + x[0] + '" class="' + (g === x[0] ? 'on' : '') + '">' + x[1] + '</button>'; }).join('') + '</div>' +
      '<p class="muted small">แตะวงกลมเพื่อปิดยอด แตะรายการเพื่อดูรายละเอียดหรือบันทึกการจ่าย</p>' +
      '<div class="card list">' + (open.length ? open.map(item).join('') : '<p class="muted">ไม่มียอดค้างในหมวดนี้</p>') + '</div>' +
      (closed.length ? '<details class="card"><summary>ปิดยอดแล้ว (' + closed.length + ')</summary><div class="list">' + closed.map(item).join('') + '</div></details>' : '') +
      '<p></p><button class="btn" id="d_new">+ เพิ่มยอดค้าง</button>' + nav('owe');
    $$('.seg button[data-g]').forEach(function (b) { b.onclick = function () { S.oweTab = b.dataset.g; render(); }; });
    $$('[data-debt]').forEach(function (el) { el.onclick = function () { location.hash = '#debt/' + el.dataset.debt; }; });
    $$('[data-tick]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation();
        var d = all.filter(function (x) { return x.id === b.dataset.tick; })[0], closing = d.status !== 'closed';
        if (!confirm((closing ? 'ปิดยอด "' : 'เปิดยอด "') + d.name + (closing ? '" แล้ว?' : '" อีกครั้ง?'))) return;
        enqueue({ op: 'debt_update', id: d.id, data: { status: closing ? 'closed' : 'open' } });
        toast(closing ? 'ปิดยอดแล้ว' : 'เปิดยอดอีกครั้งแล้ว'); render();
      };
    });
    $('#d_new').onclick = function () { location.hash = '#debtedit/new'; };
    bindCopy();
  }

  function renderDebt(app, id) {
    var d = debtList().filter(function (x) { return x.id === id; })[0];
    if (!d) { location.hash = '#owe'; return; }
    var n = names(), I = instList(), st = L.debtStats(d, I), ch = chById()[d.channel_id], isClosed = d.status === 'closed';
    var pays = I.filter(function (i) { return i.debt_id === d.id; }).sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var showInterest = !d.creditor || Number(d.interest_rate) > 0;
    var defAmt = Number(d.monthly_payment) || (d.group === 'monthly' ? st.remaining : '');
    function rowKV(k, v) { return '<div class="row between"><span class="muted">' + k + '</span><span class="num">' + v + '</span></div>'; }
    app.innerHTML = header(d.name, '<a href="#owe" class="muted">‹ ยอดค้าง</a>') +
      '<div class="card"><div class="row between"><span>' + (isClosed ? '<span class="pill">ปิดยอดแล้ว</span>' : 'คงเหลือ') + '</span><b class="num big">' + money(st.remaining) + '</b></div>' +
      '<div class="pbar"><i style="width:' + st.pct.toFixed(1) + '%"></i></div>' +
      rowKV('เงินต้น', money(st.principal)) + rowKV('จ่ายเงินต้นแล้ว', money(st.paid)) +
      (st.interest ? rowKV('ดอกเบี้ยที่จ่ายไป', money(st.interest)) : '') +
      rowKV('ช่องทาง', esc(ch ? ch.name : 'ไม่ระบุ')) + rowKV('ใครจ่าย', esc(debtWho(d))) +
      (Number(d.monthly_payment) ? rowKV('เดือนละ', money(d.monthly_payment)) : '') +
      (d.total_installments ? rowKV('จ่ายแล้ว', st.count + ' / ' + esc(d.total_installments) + ' งวด') : '') +
      (Number(d.interest_rate) ? rowKV('ดอกเบี้ย', esc(d.interest_rate) + '% ต่อเดือน') : '') +
      (d.note ? '<p class="small pre">' + esc(d.note) + '</p>' : '') +
      (d.creditor ? payToHtml(ch) : '') + '</div>' +
      (isClosed ? '' : '<details class="card" id="payf"><summary>บันทึกการจ่าย</summary>' +
        '<label>วันที่</label><input id="p_date" type="date" value="' + today() + '">' +
        '<label>จำนวนที่จ่าย</label><input id="p_amt" inputmode="decimal" value="' + (defAmt ? L.r2(defAmt) : '') + '">' +
        (showInterest ? '<label>ในนี้เป็นดอกเบี้ย (ถ้ามี)</label><input id="p_int" inputmode="decimal" placeholder="0">' : '') +
        '<label>คนจ่าย</label><select id="p_by"><option value="A"' + (d.debtor === 'A' ? ' selected' : '') + '>' + esc(n.A) + '</option><option value="B"' + (d.debtor === 'B' ? ' selected' : '') + '>' + esc(n.B) + '</option></select>' +
        '<label>โน้ต</label><input id="p_note" placeholder="เช่น งวดที่ ' + (st.count + 1) + '">' +
        '<p></p><button class="btn" id="p_save">บันทึกการจ่าย</button></details>') +
      '<div class="row" style="gap:10px"><button class="btn ghost" id="d_tick">' + (isClosed ? 'เปิดยอดอีกครั้ง' : 'ปิดยอด') + '</button><button class="btn ghost" id="d_edit">แก้ไข</button></div>' +
      '<h2>ประวัติการจ่าย (' + pays.length + ')</h2><div class="card list">' + (pays.length ? pays.map(function (i) {
        return '<div class="item"><div class="grow">' + esc(String(i.date).slice(0, 10)) + (i._pending ? ' <span class="pill">รอส่ง</span>' : '') +
          '<div class="muted small">' + (i.paid_by ? esc(n[i.paid_by] || i.paid_by) + ' จ่าย' : '') + (Number(i.interest_part) ? ' · ต้น ' + money(i.principal_part) + ' ดอก ' + money(i.interest_part) : '') +
          (i.note ? ' · ' + esc(i.note) : '') + '</div></div><div class="num">' + money(i.amount) + '</div>' +
          '<button class="x" data-del="' + esc(i.id) + '" aria-label="ลบการจ่ายนี้">×</button></div>';
      }).join('') : '<p class="muted">ยังไม่มี</p>') + '</div>' + nav('owe');
    bindCopy();
    $('#d_edit').onclick = function () { location.hash = '#debtedit/' + d.id; };
    $('#d_tick').onclick = function () {
      if (!confirm(isClosed ? 'เปิดยอดนี้อีกครั้ง?' : 'ปิดยอดนี้?')) return;
      enqueue({ op: 'debt_update', id: d.id, data: { status: isClosed ? 'open' : 'closed' } }); render();
    };
    $$('[data-del]').forEach(function (b) {
      b.onclick = function () { if (confirm('ลบการจ่ายนี้?')) { enqueue({ op: 'inst_delete', id: b.dataset.del, data: {} }); render(); } };
    });
    if (!isClosed) $('#p_save').onclick = function () {
      var amt, ins = 0;
      try { amt = C.evaluate($('#p_amt').value.replace(/,/g, '')); } catch (e) { return toast('จำนวนเงินไม่ถูกต้อง'); }
      if (showInterest && $('#p_int').value.trim()) { try { ins = C.evaluate($('#p_int').value.replace(/,/g, '')); } catch (e) { return toast('ดอกเบี้ยไม่ถูกต้อง'); } }
      if (!(amt > 0)) return toast('จำนวนเงินต้องมากกว่า 0');
      if (ins < 0 || ins > amt) return toast('ดอกเบี้ยต้องไม่เกินจำนวนที่จ่าย');
      enqueue({ op: 'inst_add', id: newId('in_'), data: { debt_id: d.id, date: $('#p_date').value || today(), amount: L.r2(amt), interest_part: L.r2(ins),
        paid_by: $('#p_by').value, note: $('#p_note').value.trim() } });
      var left = L.debtStats(d, instList()).remaining;
      if (left <= 0.005 && confirm('จ่ายครบแล้ว ปิดยอดนี้เลยไหม?')) enqueue({ op: 'debt_update', id: d.id, data: { status: 'closed' } });
      toast('บันทึกการจ่ายแล้ว'); render();
    };
  }

  function renderDebtForm(app, id) {
    var d = id !== 'new' ? debtList().filter(function (x) { return x.id === id; })[0] : null;
    if (id !== 'new' && !d) { location.hash = '#owe'; return; }
    var n = names(), v = d || { group: S.oweTab || 'loan', debtor: 'B', creditor: 'A', channel_id: '' };
    var chs = activeChannels().slice().sort(bySort);
    if (d && d.channel_id && !chs.some(function (c) { return c.id === d.channel_id; }) && chById()[d.channel_id]) chs.push(chById()[d.channel_id]);
    var WHO = [['B>A', n.A + ' จ่ายไปก่อน ' + n.B + ' ต้องคืน ' + n.A], ['A>B', n.B + ' จ่ายไปก่อน ' + n.A + ' ต้องคืน ' + n.B],
      ['B>', n.B + ' ผ่อน/จ่ายเอง (บัตร/สินเชื่อ)'], ['A>', n.A + ' ผ่อน/จ่ายเอง (บัตร/สินเชื่อ)']];
    var who = (v.debtor || 'B') + '>' + (v.creditor || '');
    function val(k) { return esc(v[k] === undefined || v[k] === null ? '' : v[k]); }
    app.innerHTML = header(d ? 'แก้ไขยอดค้าง' : 'เพิ่มยอดค้าง', '<a href="' + (d ? '#debt/' + esc(d.id) : '#owe') + '" class="muted">‹ กลับ</a>') +
      '<div class="card"><label>ชื่อรายการ</label><input id="f_name" value="' + val('name') + '">' +
      '<label>หมวด</label><select id="f_group">' + OWE_GROUPS.map(function (x) { return '<option value="' + x[0] + '"' + (x[0] === (v.group || 'loan') ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select>' +
      '<label>ช่องทาง</label><select id="f_ch"><option value="">ไม่ระบุ</option>' + chs.map(function (c) { return '<option value="' + esc(c.id) + '"' + (c.id === v.channel_id ? ' selected' : '') + '>' + esc(chLabel(c)) + '</option>'; }).join('') + '</select>' +
      '<label>ใครจ่าย</label><select id="f_who">' + WHO.map(function (x) { return '<option value="' + x[0] + '"' + (x[0] === who ? ' selected' : '') + '>' + esc(x[1]) + '</option>'; }).join('') + '</select>' +
      '<label>เงินต้น / ยอดรวม</label><input id="f_pr" inputmode="decimal" value="' + val('principal') + '">' +
      '<div class="row" style="gap:10px;align-items:flex-start"><div class="grow"><label>ผ่อนเดือนละ (ถ้ามี)</label><input id="f_mon" inputmode="decimal" value="' + val('monthly_payment') + '"></div>' +
      '<div class="grow"><label>จำนวนงวด</label><input id="f_tot" inputmode="numeric" value="' + val('total_installments') + '"></div></div>' +
      '<label>ดอกเบี้ย % ต่อเดือน (ถ้ามี)</label><input id="f_rate" inputmode="decimal" value="' + val('interest_rate') + '">' +
      '<label>โน้ต</label><textarea id="f_note" rows="3">' + val('note') + '</textarea>' +
      '<p></p><button class="btn" id="f_save">บันทึก</button>' +
      (d ? '<p></p><button class="btn ghost" id="f_del">ลบรายการนี้</button>' : '') + '</div>' + nav('owe');
    if (!d) $('#f_ch').onchange = function () {
      var c = chById()[this.value];
      $('#f_who').value = c && cardKind(c.kind) ? 'B>' : 'B>A';
    };
    function num(sel, label) {
      var t = $(sel).value.replace(/,/g, '').trim();
      if (!t) return '';
      var x; try { x = C.evaluate(t); } catch (e) { throw new Error(label + 'ไม่ถูกต้อง'); }
      if (x < 0) throw new Error(label + 'ต้องไม่ติดลบ');
      return x;
    }
    $('#f_save').onclick = function () {
      var name = $('#f_name').value.trim(), data;
      if (!name) return toast('ใส่ชื่อรายการ');
      try {
        var w = $('#f_who').value.split('>');
        data = { name: name, group: $('#f_group').value, channel_id: $('#f_ch').value, debtor: w[0], creditor: w[1],
          principal: num('#f_pr', 'ยอดเงิน'), monthly_payment: num('#f_mon', 'ยอดผ่อน'), total_installments: num('#f_tot', 'จำนวนงวด'),
          interest_rate: num('#f_rate', 'ดอกเบี้ย'), note: $('#f_note').value.trim() };
      } catch (e) { return toast(e.message); }
      if (!(data.principal > 0)) return toast('ยอดเงินต้องมากกว่า 0');
      if (d) { enqueue({ op: 'debt_update', id: d.id, data: data }); location.hash = '#debt/' + d.id; }
      else {
        data.sort_order = debtList().reduce(function (m, x) { return Math.max(m, Number(x.sort_order) || 0); }, 0) + 1;
        S.oweTab = data.group;
        enqueue({ op: 'debt_add', id: newId('db_'), data: data }); location.hash = '#owe';
      }
      toast('บันทึกแล้ว');
    };
    if (d) $('#f_del').onclick = function () {
      if (!confirm('ลบ "' + d.name + '"? ประวัติการจ่ายของรายการนี้จะไม่แสดงอีก')) return;
      enqueue({ op: 'debt_update', id: d.id, data: { status: 'deleted' } }); toast('ลบแล้ว'); location.hash = '#owe';
    };
  }

  // ---- add / edit form with calculator amount
  function renderForm(app, id) {
    var t = id ? txs().filter(function (x) { return x.id === id; })[0] : null;
    if (id && !t) { location.hash = '#list'; return; }
    var pre = S.prefill || {};
    var v = t ? Object.assign({}, t) : Object.assign({ date: today(), paid_by: S.cfg.me }, pre);
    var lastCh = LS.get('kt_lastch', {});
    if (!t && !v.channel_id && v.category_id) v.channel_id = lastCh[v.category_id] || '';
    var n = names(), cats = (S.data.categories || []).filter(function (c) { return c.active !== false; });
    var startVal = t ? (Number(v.amount) || 0).toFixed(2) : (v.amount_expr || '');
    app.innerHTML = header(t ? 'แก้ไขรายการ' : 'บันทึกค่าใช้จ่าย', '<a href="#list" class="muted">ยกเลิก</a>') +
      '<label>จำนวนเงิน</label>' +
      '<input id="amt" class="amount" inputmode="none" autocomplete="off" value="' + esc(startVal) + '" placeholder="0.00">' +
      '<div class="preview muted" id="pv"></div>' +
      '<label>รายการ</label><input id="desc" value="' + esc(v.description) + '" placeholder="เช่น ข้าวเย็น, Grab" autocomplete="off">' +
      '<label>วันที่</label><input id="date" type="date" value="' + esc(v.date) + '">' +
      '<label>หมวดหมู่</label><select id="cat"><option value="">— ไม่ระบุ —</option>' + cats.map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (c.id === v.category_id ? ' selected' : '') + '>' + esc(c.name) + '</option>';
      }).join('') + '</select>' +
      '<label>จ่ายผ่าน</label><select id="ch"><option value="">— เลือก —</option>' + activeChannels().map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (c.id === v.channel_id ? ' selected' : '') + '>' + esc(chLabel(c)) + '</option>';
      }).join('') + '</select>' +
      '<label id="pbl">คนจ่ายเงิน</label><div class="seg" id="pb"><button type="button" data-v="A" class="' + (v.paid_by === 'A' ? 'on' : '') + '">' + esc(n.A) + '</button>' +
      '<button type="button" data-v="B" class="' + (v.paid_by === 'B' ? 'on' : '') + '">' + esc(n.B) + '</button></div>' +
      '<div class="muted small" id="pbh" style="margin-top:6px"></div>' +
      '<div id="rpw" hidden><label id="rpl">จำนวนที่ต้องจ่ายคืน</label>' +
      '<input id="rp" class="amount" inputmode="none" autocomplete="off" placeholder="0.00" value="' + (t && L.repayOf(t) > 0 ? L.repayOf(t).toFixed(2) : '') + '">' +
      '<div class="preview muted" id="rpv"></div></div>' +
      '<label>หมายเหตุ</label><input id="note" value="' + esc(v.note) + '">' +
      '<p></p><button class="btn" id="save">บันทึก</button>' +
      (t ? '<p></p><button class="btn danger" id="del">ลบรายการนี้</button>' : '') + nav('add') +
      '<div class="keypad" id="kp" aria-hidden="true"><div class="kp-pv" id="kpv"></div><div class="kp-grid">' + [["C", "(", ")", "÷"], ["7", "8", "9", "×"], ["4", "5", "6", "−"], ["1", "2", "3", "+"], [".", "0", "⌫", "%"]].map(function (row) {
        return row.map(function (k) {
          var cls = /[0-9.]/.test(k) ? 'd' : k === 'C' || k === '⌫' ? 'f' : 'o';
          return '<button type="button" class="' + cls + '" data-k="' + k + '">' + k + '</button>';
        }).join('');
      }).join('') + '<button type="button" class="f" data-k="done">ok</button><button type="button" class="eq" data-k="=">=</button></div></div>';

    var paidBy = v.paid_by || '';
    var amt = $('#amt'), rp = $('#rp'), lastExpr = v.amount_expr || '', cur = amt;
    function isExpr(s) { return /[+\-−×÷*/()%]/.test(String(s).replace(/^-/, '')); }
    function clean(el) { return el.value.replace(/=/g, '').trim(); }
    // amount must be > 0; pay-back may be empty or 0 (= nothing to pay back)
    function evalBox(el) {
      var s = clean(el);
      if (!s) return el === rp ? 0 : null;
      if (el === rp && /^0*([.,]0*)?$/.test(s)) return 0;
      return C.evaluate(s);
    }
    function previewBox(el) {
      var pv = el === amt ? $('#pv') : $('#rpv'), s = clean(el), r = null;
      try { r = evalBox(el); pv.textContent = s && isExpr(s) ? '= ' + money(r) : ''; pv.className = 'preview muted'; }
      catch (e) { pv.textContent = e.message; pv.className = 'preview err'; r = null; }
      if (el === cur) { $('#kpv').textContent = pv.textContent; $('#kpv').className = 'kp-pv ' + pv.className.replace('preview', ''); }
      return r;
    }
    function preview() { return previewBox(amt); }
    // "=" (key, button or Enter): replace the expression with its result, 2 decimals
    function equals(el) {
      var s = clean(el);
      el.value = s;
      if (s) {
        try {
          var r = evalBox(el);
          if (el === amt && isExpr(s)) lastExpr = s;
          el.value = r.toFixed(2);
          el.setSelectionRange(el.value.length, el.value.length);
        } catch (e) { /* keep the text, preview shows the error */ }
      }
      previewBox(el);
    }
    [amt, rp].forEach(function (el) {
      el.oninput = function () { if (el.value.indexOf('=') >= 0) equals(el); else previewBox(el); };
      el.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); equals(el); } };
      el.addEventListener('focus', function () { cur = el; previewBox(el); kpShow(true); });
      el.addEventListener('blur', function () { kpShow(false); });
    });
    preview(); previewBox(rp);
    var kp = $('#kp');
    function kpShow(on) {
      kp.classList.toggle('open', on); document.body.classList.toggle('kp-open', on);
      if (on) setTimeout(function () { cur.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 50);
    }
    kp.addEventListener('pointerdown', function (e) { e.preventDefault(); });   // keep focus (and the caret) in the box
    kp.addEventListener('mousedown', function (e) { e.preventDefault(); });
    $$('button', kp).forEach(function (b) {
      b.onclick = function () {
        var el = cur, k = b.dataset.k, v0 = el.value;
        var s = el.selectionStart === null ? v0.length : el.selectionStart, e = el.selectionEnd === null ? s : el.selectionEnd;
        if (document.activeElement !== el) { el.focus(); s = e = v0.length; }
        if (k === 'done') { equals(el); el.blur(); return; }
        if (k === '=') { equals(el); return; }
        if (k === 'C') { el.value = ''; s = 0; }
        else if (k === '⌫') {
          if (s !== e) { el.value = v0.slice(0, s) + v0.slice(e); }
          else if (s > 0) { el.value = v0.slice(0, s - 1) + v0.slice(s); s--; }
        } else { el.value = v0.slice(0, s) + k + v0.slice(e); s += k.length; }
        el.setSelectionRange(s, s); previewBox(el);
        if (navigator.vibrate) try { navigator.vibrate(8); } catch (x) {}
      };
    });
    // card: who swiped pays it all; other channels: payer + how much the other person pays back
    function payerHint() {
      var c = chById()[$('#ch').value], h = $('#pbh'), card = isCardCh(c), other = paidBy === 'A' ? 'B' : 'A';
      $('#pbl').textContent = card ? 'คนรูดบัตร' : 'คนจ่ายเงิน';
      h.textContent = card && paidBy ? n[paidBy] + ' ชำระยอดนี้เองในบิล ' + chLabel(c) : '';
      $('#rpw').hidden = !c || card || !paidBy;
      if (paidBy) $('#rpl').textContent = 'จำนวนที่ ' + n[other] + ' ต้องจ่ายคืน ' + n[paidBy];
    }
    $('#ch').addEventListener('change', payerHint); payerHint();
    $('#cat').onchange = function () { if (!$('#ch').value && lastCh[this.value]) { $('#ch').value = lastCh[this.value]; payerHint(); } };
    $$('#pb button').forEach(function (b) { b.onclick = function () { paidBy = b.dataset.v; $$('#pb button').forEach(function (x) { x.classList.toggle('on', x === b); }); payerHint(); }; });
    $('#save').onclick = function () {
      var amount = preview(), typed = clean(amt), expr = '';
      if (isExpr(typed)) expr = typed;
      else if (lastExpr && amount !== null) { try { if (C.evaluate(lastExpr) === amount) expr = lastExpr; } catch (e) {} }
      if (amount === null) return toast('จำนวนเงินไม่ถูกต้อง');
      var desc = $('#desc').value.trim(), date = $('#date').value, ch = $('#ch').value;
      if (!desc) return toast('ใส่ชื่อรายการ');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return toast('เลือกวันที่');
      if (!ch) return toast('เลือกว่าจ่ายผ่านอะไร');
      var card = isCardCh(chById()[ch]);
      if (!paidBy) return toast(card ? 'เลือกคนรูดบัตร' : 'เลือกคนจ่ายเงิน');
      var repay = 0;
      if (!card) {
        try { repay = evalBox(rp); } catch (e) { repay = NaN; }
        if (!isFinite(repay) || repay < 0) return toast('จำนวนที่ต้องจ่ายคืนไม่ถูกต้อง');
        repay = Math.round(repay * 100) / 100;
        if (repay > Math.abs(amount)) return toast('จำนวนที่ต้องจ่ายคืนต้องไม่เกินยอดรายการ');
      }
      var data = { date: date, description: desc, amount: amount, amount_expr: expr,
        category_id: $('#cat').value, channel_id: ch, paid_by: paidBy,
        split_a_pct: card ? (paidBy === 'A' ? 100 : 0) : L.splitFromRepay(paidBy, Math.abs(amount), repay), note: $('#note').value.trim() };
      if ($('#cat').value) { lastCh[$('#cat').value] = ch; LS.set('kt_lastch', lastCh); }
      enqueue({ op: t ? 'tx_update' : 'tx_add', id: t ? t.id : newId('tx_'), data: data });
      if (S.afterSave) { S.afterSave(); S.afterSave = null; }
      S.prefill = null;
      toast(t ? 'แก้ไขแล้ว' : 'บันทึกแล้ว');
      S.month = L.ym(date);
      location.hash = t ? '#list' : '#home';
    };
    if ($('#del')) $('#del').onclick = function () {
      if (!confirm('ลบ "' + t.description + '" ' + money(t.amount) + ' บาท?')) return;
      enqueue({ op: 'tx_delete', id: t.id, data: {} });
      toast('ลบแล้ว'); location.hash = '#list';
    };
    if (!t) setTimeout(function () { amt.focus(); }, 50);
  }

  // ---- what we must pay this month (card bills + debts)
  function renderDue(app) {
    var n = names(), label = L.labelOfYm(S.dueYm), settlements = S.data.settlements || [];
    var cards = activeChannels().filter(function (c) { return c.settle_rule === 'card_split'; });
    var bills = cards.map(function (c) { return { ch: c, bill: L.cardBill(txs(), c, label, settlements) }; }).filter(function (x) { return x.bill.count; });
    var byAcc = {};
    bills.forEach(function (x) {
      var k = (x.ch.pay_to_bank || '') + ' ' + (x.ch.pay_to_account || '');
      byAcc[k] = byAcc[k] || { a: 0, b: 0, unknown: 0 };
      byAcc[k].a += x.bill.leftA; byAcc[k].b += x.bill.leftB; byAcc[k].unknown += x.bill.unknown;
    });
    var debts = (S.data.debts || []).filter(function (d) { return d.status === 'open' && !d.creditor && Number(d.monthly_payment) > 0; });
    var tiles = cards.slice().sort(bySort);
    app.innerHTML = header('บัตรเครดิต') +
      (tiles.length ? '<div class="row between"><h2>บัตรของเรา</h2><a href="#channels" class="small">จัดการบัตร ›</a></div><div class="cards hscroll">' + tiles.map(cardTile).join('') + '</div>' +
        '<p class="muted small">วงเงินคงเหลือคิดจากยอดที่บันทึกในแอปและยังไม่ถึงกำหนดจ่าย เป็นตัวเลขโดยประมาณ</p>' : '') +
      '<div class="row"><button class="btn ghost small" id="pm">‹</button><div class="grow" style="text-align:center"><b>บิลรอบ ' + L.thMonth(S.dueYm) + '</b><div class="muted small">' + label + '</div></div><button class="btn ghost small" id="nm">›</button></div>' +
      (Object.keys(byAcc).length ? '<div class="card"><h2 style="margin-top:0">สรุปยอดโอนเข้าบัญชีจ่ายบัตร</h2>' + Object.keys(byAcc).map(function (k) {
        var x = byAcc[k];
        return '<div style="margin:8px 0"><b>' + esc(k) + '</b><div class="row between"><span>' + esc(n.A) + ' โอนอีก</span><span class="num">' + money(x.a) + '</span></div>' +
          '<div class="row between"><span>' + esc(n.B) + ' โอนอีก</span><span class="num">' + money(x.b) + '</span></div>' +
          (x.unknown ? '<div class="row between warn"><span class="pill warn">ยังไม่ระบุคนจ่ายเงิน</span><span class="num">' + money(x.unknown) + '</span></div>' : '') + '</div>';
      }).join('') + '</div>' : '<p class="muted">ไม่มีบิลบัตรในรอบนี้</p>') +
      bills.map(function (x) {
        var b = x.bill;
        return '<div class="card"><div class="row between"><b>' + esc(chLabel(x.ch)) + '</b><span class="num">' + money(b.total) + '</span></div>' +
          '<div class="muted small">ครบกำหนด ' + b.due + ' · ' + b.count + ' รายการ · โอนเข้า ' + esc(x.ch.pay_to_bank) + ' ' + esc(x.ch.pay_to_account) + '</div>' +
          '<div class="row between" style="margin-top:8px"><span>' + esc(n.A) + ': ' + money(b.a) + (b.paidA ? ' (โอนแล้ว ' + money(b.paidA) + ')' : '') + '</span>' +
          (b.leftA > 0 ? '<button class="btn small" data-pay="A" data-ref="' + esc(b.ref) + '" data-amt="' + b.leftA + '">' + esc(n.A) + ' โอนแล้ว</button>' : (b.a > 0 ? '<span class="pill a">ครบ</span>' : '')) + '</div>' +
          '<div class="row between" style="margin-top:6px"><span>' + esc(n.B) + ': ' + money(b.b) + (b.paidB ? ' (โอนแล้ว ' + money(b.paidB) + ')' : '') + '</span>' +
          (b.leftB > 0 ? '<button class="btn small" data-pay="B" data-ref="' + esc(b.ref) + '" data-amt="' + b.leftB + '">' + esc(n.B) + ' โอนแล้ว</button>' : (b.b > 0 ? '<span class="pill b">ครบ</span>' : '')) + '</div>' +
          (b.unknown ? '<div class="banner">ยังไม่ระบุคนจ่ายเงิน ' + money(b.unknown) + ' บาท ไปเติมที่หน้ารายการ</div>' : '') + '</div>';
      }).join('') +
      (debts.length ? '<h2>ผ่อนกับบัตร/สินเชื่อ</h2>' + debts.map(function (d) {
        var st = L.debtStats(d, S.data.installments || []);
        return '<a class="card row between plain" href="#debt/' + esc(d.id) + '"><span>' + esc(d.name) + '<div class="muted small">เดือนละ ' + money(d.monthly_payment) +
          (d.total_installments ? ' · จ่ายแล้ว ' + st.count + '/' + esc(d.total_installments) + ' งวด' : '') + '</div></span><span class="num">คงเหลือ ' + money(st.remaining) + '</span></a>';
      }).join('') : '') + nav('due');
    $('#pm').onclick = function () { S.dueYm = L.addMonths(S.dueYm, -1); render(); };
    $('#nm').onclick = function () { S.dueYm = L.addMonths(S.dueYm, 1); render(); };
    $$('[data-pay]').forEach(function (b) {
      b.onclick = function () {
        var who = b.dataset.pay, amt = Number(b.dataset.amt);
        if (!confirm(names()[who] + ' โอน ' + money(amt) + ' บาท เข้าบัญชีจ่ายบัตรแล้ว?')) return;
        enqueue({ op: 'settle_add', id: newId('st_'), data: { date: today(), from: who, to: 'card', amount: amt, kind: 'card_payment', cycle_or_ref: b.dataset.ref, note: '' } });
        toast('บันทึกการโอนแล้ว');
      };
    });
  }

  // ---- who owes whom (non-card channels)
  function renderSettle(app) {
    var n = names(), o = L.owe(txs(), chById(), S.data.settlements || []);
    var debtor = o.aOwesB > 0 ? 'A' : 'B', creditor = debtor === 'A' ? 'B' : 'A', amt = Math.abs(o.aOwesB);
    var hist = (S.data.settlements || []).filter(function (s) { return s.kind === 'repay'; }).slice(-20).reverse();
    app.innerHTML = header('PromptPay') +
      '<div class="card"><p class="muted small" style="margin-top:0">นับจากยอด "ต้องจ่ายคืน" ของรายการที่ไม่ใช่บัตรเครดิต เช่น PromptPay หักด้วยยอดที่โอนคืนแล้ว (บัตรเครดิตดูที่หน้า "บัตรเครดิต")</p>' +
      (amt < 0.01 ? '<div class="big">ไม่มีใครค้างใคร</div>' :
        '<div class="muted">' + esc(n[debtor]) + ' ต้องโอนให้ ' + esc(n[creditor]) + '</div><div class="big num">' + money(amt) + '</div>' +
        '<p></p><button class="btn" id="repay">บันทึกว่าโอนคืนแล้ว</button>') +
      (o.skipped ? '<div class="banner">มี ' + o.skipped + ' รายการที่ยังไม่ระบุคนจ่ายเงิน จึงยังไม่นับ</div>' : '') + '</div>' +
      (hist.length ? '<h2>ประวัติการโอนคืน</h2><div class="card list">' + hist.map(function (s) {
        return '<div class="item"><div class="grow">' + esc(n[s.from] || s.from) + ' → ' + esc(n[s.to] || s.to) + '<div class="muted small">' + esc(s.date) + '</div></div><div class="num">' + money(s.amount) + '</div></div>';
      }).join('') + '</div>' : '') + nav('settle');
    if ($('#repay')) $('#repay').onclick = function () {
      var v = prompt('จำนวนที่ ' + n[debtor] + ' โอนให้ ' + n[creditor], amt.toFixed(2));
      if (v === null) return;
      var x; try { x = C.evaluate(v); } catch (e) { return toast(e.message); }
      enqueue({ op: 'settle_add', id: newId('st_'), data: { date: today(), from: debtor, to: creditor, amount: x, kind: 'repay', cycle_or_ref: '', note: '' } });
      toast('บันทึกการโอนคืนแล้ว');
    };
  }

  // ---- settings
  function renderSettings(app) {
    var n = names(), rec = (S.data.recurring || []).filter(function (r) { return r.active !== false && r.active !== 'FALSE'; }), chs = chById();
    var curTheme = LS.get('kt_theme', 'ivory');
    app.innerHTML = header('ตั้งค่า', '<a href="#home" class="muted">เสร็จ</a>') +
      '<div class="card"><div class="muted small" style="margin-bottom:8px">ธีมสี (ตั้งแยกแต่ละเครื่อง)</div><div class="themes">' + THEMES.map(function (t) {
        return '<button data-theme-id="' + t.id + '" class="' + (t.id === curTheme ? 'on' : '') + '"><div class="sw">' +
          t.sw.map(function (c) { return '<i style="background:' + c + '"></i>'; }).join('') + '</div>' + esc(t.name) + '</button>';
      }).join('') + '</div></div>' +
      '<div class="card"><div class="row between"><span>เครื่องนี้เป็นของ</span><b>' + esc(n[S.cfg.me]) + ' (' + S.cfg.me + ')</b></div>' +
      '<div class="row between"><span>รอส่งเข้า Sheet</span><b>' + S.queue.length + '</b></div>' +
      '<div class="row between"><span>ใครเพิ่ม/แก้/ลบอะไร</span><a href="#history">ดูประวัติการแก้ไข ›</a></div>' +
      '<div class="row between"><span>บัตรและช่องทางจ่าย</span><a href="#channels">จัดการช่องทางจ่าย ›</a></div>' +
      '<p></p><button class="btn ghost" id="sync">ซิงก์ตอนนี้</button></div>' +
      '<h2>รายการประจำ</h2><div class="card list">' + (rec.length ? rec.map(function (r) {
        return '<div class="item"><div class="grow">' + esc(r.description) + '<div class="muted small">ทุกวันที่ ' + esc(r.day_of_month) + ' · ' + esc(chLabel(chs[r.channel_id])) + ' · ครั้งถัดไป ' + esc(r.next_date) + '</div></div>' +
          '<div><div class="num">' + money(r.amount) + '</div><button class="btn ghost small" data-stop="' + esc(r.id) + '">หยุด</button></div></div>';
      }).join('') : '<p class="muted">ยังไม่มี</p>') + '</div>' +
      '<details class="card"><summary>เพิ่มรายการประจำ</summary>' +
      '<label>รายการ</label><input id="r_desc"><label>จำนวนเงิน</label><input id="r_amt" inputmode="decimal">' +
      '<label>ทุกวันที่ (1-31)</label><input id="r_day" inputmode="numeric">' +
      '<label>ช่องทาง</label><select id="r_ch">' + activeChannels().map(function (c) { return '<option value="' + esc(c.id) + '">' + esc(chLabel(c)) + '</option>'; }).join('') + '</select>' +
      '<label>คนจ่ายเงิน</label><select id="r_pb"><option value="A">' + esc(n.A) + '</option><option value="B">' + esc(n.B) + '</option></select>' +
      '<p></p><button class="btn" id="r_add">เพิ่ม</button></details>' +
      '<details class="card"><summary>เปลี่ยน PIN</summary><label>PIN เดิม</label><input id="o_pin" type="password" inputmode="numeric">' +
      '<label>PIN ใหม่ (' + PIN_MIN + ' หลักขึ้นไป)</label><input id="n_pin" type="password" inputmode="numeric"><label>ใส่ PIN ใหม่อีกครั้ง</label><input id="n_pin2" type="password" inputmode="numeric">' +
      '<p></p><button class="btn" id="chpin">เปลี่ยน PIN</button></details>' +
      '<div class="card"><button class="btn ghost" id="lock">ล็อกตอนนี้</button><p></p><button class="btn ghost" id="reset">ล้างข้อมูลในเครื่องนี้</button>' +
      '<p class="muted small">ลิงก์ API: ' + esc(S.cfg.apiUrl.slice(0, 48)) + '…</p></div>' + nav('');
    $$('[data-theme-id]').forEach(function (b) { b.onclick = function () { LS.set('kt_theme', applyTheme(b.dataset.themeId)); render(); }; });
    $('#sync').onclick = function () { sync(false).then(function () { toast('ซิงก์แล้ว'); }); };
    $('#lock').onclick = function () { S.unlocked = false; location.hash = '#home'; render(); };
    $('#reset').onclick = function () {
      if (S.queue.length && !confirm('ยังมี ' + S.queue.length + ' รายการที่ยังไม่ส่งเข้า Sheet จะหายไป ยืนยันไหม?')) return;
      if (!confirm('ล้างข้อมูลและการตั้งค่าในเครื่องนี้?')) return;
      ['kt_cfg', 'kt_token', 'kt_data', 'kt_queue', 'kt_pinv', 'kt_lastch', 'kt_lfail', 'kt_llock', 'kt_theme'].forEach(LS.del);
      location.hash = ''; location.reload();
    };
    $$('[data-stop]').forEach(function (b) { b.onclick = function () { if (confirm('หยุดรายการประจำนี้?')) { enqueue({ op: 'rec_stop', id: b.dataset.stop, data: {} }); render(); } }; });
    $('#r_add').onclick = function () {
      var amt; try { amt = C.evaluate($('#r_amt').value); } catch (e) { return toast(e.message); }
      var day = Number($('#r_day').value), desc = $('#r_desc').value.trim();
      if (!desc) return toast('ใส่ชื่อรายการ');
      if (!(day >= 1 && day <= 31)) return toast('วันที่ต้องเป็น 1 ถึง 31');
      var t = today(), y = Number(t.slice(0, 4)), m0 = Number(t.slice(5, 7)) - 1;
      var thisMonth = y + '-' + t.slice(5, 7) + '-' + ('0' + Math.min(day, new Date(y, m0 + 1, 0).getDate())).slice(-2);
      var next = thisMonth >= t ? thisMonth : L.nextMonthly(thisMonth, day);
      enqueue({ op: 'rec_add', id: newId('rc_'), data: { description: desc, amount: amt, channel_id: $('#r_ch').value, paid_by: $('#r_pb').value,
        split_a_pct: $('#r_pb').value === 'A' ? 100 : 0, day_of_month: day, next_date: next, remind_days_before: 3 } });
      toast('เพิ่มรายการประจำแล้ว'); render();
    };
    $('#chpin').onclick = function () {
      var o = $('#o_pin').value, p1 = $('#n_pin').value, p2 = $('#n_pin2').value;
      if (!/^\d+$/.test(p1) || p1.length < PIN_MIN) return toast('PIN ต้องเป็นตัวเลขอย่างน้อย ' + PIN_MIN + ' หลัก');
      if (p1 !== p2) return toast('PIN ใหม่สองช่องไม่ตรงกัน');
      if (!navigator.onLine) return toast('ต้องต่อเน็ตก่อน');
      api('change_pin', { old_pin: o, new_pin: p1 }).then(function (r) {
        if (r.ok) { S.token = r.token; LS.set('kt_token', r.token); storeLocalVerifier(p1); toast('เปลี่ยน PIN แล้ว เครื่องอื่นต้องเข้าใหม่'); render(); }
        else toast(r.error === 'wrong_pin' ? 'PIN เดิมไม่ถูกต้อง' : (r.message || 'ไม่สำเร็จ'));
      }).catch(function () { toast('ไม่สำเร็จ'); });
    };
  }

  // ---- recurring popup: 3 choices
  var recShown = {};
  function checkRecurring() {
    if (!S.unlocked || !S.data || $('.modal')) return;
    var due = L.dueRecurring(S.data.recurring, today()).filter(function (r) { return !recShown[r.id + r.next_date]; });
    if (!due.length) return;
    var r = due[0], n = names(), chs = chById();
    recShown[r.id + r.next_date] = true;
    var next = L.nextMonthly(String(r.next_date), r.day_of_month);
    var canAuto = r.paid_by === 'A' || r.paid_by === 'B';
    var el = document.createElement('div');
    el.className = 'modal';
    el.innerHTML = '<div class="sheet"><h2 style="margin-top:0">ถึงรอบรายการประจำ</h2><p><b>' + esc(r.description) + '</b> ' + money(r.amount) + ' บาท<br>' +
      '<span class="muted small">วันที่ ' + esc(r.next_date) + ' · ' + esc(chLabel(chs[r.channel_id])) + (canAuto ? ' · ' + esc(n[r.paid_by]) + ' จ่าย' : '') + '</span></p>' +
      (canAuto ? '<button class="btn" data-a="auto">ให้ระบบบันทึกให้</button><p></p>' : '') +
      '<button class="btn ghost" data-a="manual">ฉันกรอกเอง</button><p></p><button class="btn ghost" data-a="skip">ข้ามรอบนี้</button></div>';
    document.body.appendChild(el);
    function close() { el.remove(); setTimeout(checkRecurring, 300); }
    function advance() { enqueue({ op: 'rec_set_next', id: r.id, data: { next_date: next } }); }
    $$('[data-a]', el).forEach(function (b) {
      b.onclick = function () {
        var a = b.dataset.a;
        if (a === 'auto') {
          enqueue({ op: 'tx_add', id: newId('tx_'), data: { date: String(r.next_date), description: r.description, amount: Number(r.amount), amount_expr: '',
            category_id: r.category_id || '', channel_id: r.channel_id, paid_by: r.paid_by, split_a_pct: r.paid_by === 'A' ? 100 : 0, note: 'รายการประจำ' } });
          advance(); toast('บันทึกแล้ว');
        } else if (a === 'manual') {
          S.prefill = { date: String(r.next_date), description: r.description, amount_expr: String(r.amount), category_id: r.category_id || '',
            channel_id: r.channel_id, paid_by: r.paid_by || S.cfg.me };
          S.afterSave = advance;
          el.remove(); location.hash = '#add'; return;
        } else advance();
        close();
      };
    });
  }

  // ------------------------------------------------------------ boot
  // Updates: files are always revalidated with the server (see sw.js), so a fresh open shows the newest version.
  // Also re-check the worker whenever the app comes back to the front.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(function (reg) {
      document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') reg.update().catch(function () {}); });
    }).catch(function () {});
  }
  render();
})();
