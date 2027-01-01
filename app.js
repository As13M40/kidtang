/* kidtang — PWA client. Talks to the Apps Script API; keeps a local copy and an offline queue. */
(function () {
  'use strict';
  var L = window.KTLogic, C = window.KTCalc;
  var IDLE_MS = 5 * 60 * 1000, LOCAL_MAX_FAILS = 5, LOCAL_LOCK_MS = 5 * 60 * 1000;

  // ------------------------------------------------------------ themes (per device)
  var THEMES = [
    { id: 'pink', name: 'ชมพูพาสเทล', sw: ['#fff3f6', '#ffb3c7', '#ffd9e3'] },
    { id: 'blue', name: 'ฟ้าพาสเทล', sw: ['#f0f8fd', '#a9d4f0', '#d3eafa'] },
    { id: 'lilac', name: 'ม่วงพาสเทล', sw: ['#f7f3fd', '#cbb6f0', '#e6dcfa'] },
    { id: 'beige', name: 'เบจคลีน', sw: ['#faf7f2', '#dcc9b0', '#f0e8dc'] },
    { id: 'espresso', name: 'Espresso (มืด)', sw: ['#1c1714', '#d9c2a3', '#4a3b2f'] }
  ];
  function applyTheme(id) {
    var t = THEMES.filter(function (x) { return x.id === id; })[0] || THEMES[0];
    document.documentElement.setAttribute('data-theme', t.id);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--band').trim() || t.sw[0]);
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
    listType: 'all',
    openBills: {},
    undone: {},
    listQuery: '',
    syncing: false,
    afterSave: null,
    prefill: null
  };

  function save() { LS.set('kt_data', S.data); LS.set('kt_queue', S.queue); }
  if (LS.get('kt_theme', '') === 'ivory') LS.set('kt_theme', 'beige');   // Ivory was replaced by the clean beige
  applyTheme(LS.get('kt_theme', 'pink'));
  function $(sel, el) { return (el || document).querySelector(sel); }
  function $$(sel, el) { return Array.prototype.slice.call((el || document).querySelectorAll(sel)); }
  function esc(s) { return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(n) { return (Number(n) || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function today() { return L.isoOf(new Date()); }
  function newId(prefix) {
    var r = (window.crypto && crypto.randomUUID) ? crypto.randomUUID().replace(/-/g, '').slice(0, 10) : Math.random().toString(36).slice(2, 12);
    return prefix + Date.now().toString(36) + r;
  }
  function toast(msg, ms, act) {
    var t = $('#toast'); t.textContent = msg; t.hidden = false;
    if (act) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'toast-act'; b.textContent = act.label || 'เลิกทำ';
      b.onclick = function () { t.hidden = true; clearTimeout(toast._t); act.fn(); };
      t.appendChild(b);
    }
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, ms || (act ? 7000 : 2600));
  }
  /** Cycle auto-computed from the spend date; a different stored cycle means someone moved the item. */
  function autoCycle(t) { return L.billingCycle(t.date, chById()[t.channel_id]); }
  function isMoved(t) { return isCardCh(chById()[t.channel_id]) && L.isCycle(t.billing_cycle) && t.billing_cycle !== autoCycle(t); }
  function cycleName(label) { return 'บิล ' + cyc(label); }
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
      // Never rebuild the screen under someone who is typing: render() replaces #app's innerHTML, which wipes
      // half-filled forms. Data is already in S.data; the next navigation renders it.
      if (S.unlocked) { if (!isEditing()) render(); checkRecurring(); }
    });
  }

  var FORM_PAGES = { add: 1, edit: 1, debtedit: 1, channel: 1, debt: 1, settings: 1, tripedit: 1, tripitem: 1 };
  function isEditing() {
    var page = (location.hash || '#home').slice(1).split('/')[0];
    if (FORM_PAGES[page]) return true;
    var a = document.activeElement;
    return !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest && a.closest('#app'));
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
          { billing_cycle: L.isCycle(d.billing_cycle) ? d.billing_cycle : L.billingCycle(d.date, ch[d.channel_id]), _pending: true }));
        break;
      case 'tx_update': {
        var i = find(S.data.transactions, op.id);
        if (i < 0) return;
        var bc0 = S.data.transactions[i].billing_cycle;
        var t = Object.assign(S.data.transactions[i], d, { _pending: true });
        if (L.isCycle(d.billing_cycle)) t.billing_cycle = d.billing_cycle;
        else if (d.date) t.billing_cycle = L.billingCycle(t.date, ch[t.channel_id]);
        else t.billing_cycle = bc0;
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
      case 'settle_delete': {
        var si = find(S.data.settlements || [], op.id);
        if (si >= 0) S.data.settlements.splice(si, 1);
        break;
      }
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
      case 'trip_add':
        S.data.trips = S.data.trips || [];
        if (find(S.data.trips, op.id) < 0) S.data.trips.push(Object.assign({ id: op.id, status: 'open' }, d));
        break;
      case 'trip_update': {
        var ti = find(S.data.trips || [], op.id);
        if (ti < 0) break;
        if (d.status === 'deleted') S.data.trips.splice(ti, 1); else Object.assign(S.data.trips[ti], d);
        break;
      }
      case 'titem_add':
        S.data.trip_items = S.data.trip_items || [];
        if (find(S.data.trip_items, op.id) < 0) S.data.trip_items.push(Object.assign({ id: op.id, _pending: true }, d));
        break;
      case 'titem_update': {
        var tj = find(S.data.trip_items || [], op.id);
        if (tj >= 0) Object.assign(S.data.trip_items[tj], d, { _pending: true });
        break;
      }
      case 'titem_delete': {
        var tk = find(S.data.trip_items || [], op.id);
        if (tk >= 0) S.data.trip_items.splice(tk, 1);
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
  window.addEventListener('hashchange', function () {
    if (location.hash !== '#add') { S.prefill = null; S.afterSave = null; }   // a cancelled prefill must not leak into the next new item
    if (S.unlocked) render(); });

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
  /** Phones show date boxes in their own calendar (e.g. BE 2570). Cover the text with "1 Jan 2027"; a tap still opens the phone's picker. */
  function dressDates() {
    $$('#app input[type=date]:not(.spdate)').forEach(function (el) {
      if (el.parentNode.classList.contains('datebox')) return;
      var box = document.createElement('div'), txt = document.createElement('span');
      box.className = 'datebox'; txt.setAttribute('aria-hidden', 'true');
      el.parentNode.insertBefore(box, el); box.appendChild(txt); box.appendChild(el);
      function show() { txt.textContent = el.value ? dayLabel(el.value) : 'เลือกวันที่'; txt.className = el.value ? '' : 'muted'; }
      el.addEventListener('input', show); el.addEventListener('change', show); show();
    });
    // desktop browsers only open the picker from their small icon, which is hidden here
    $$('#app input[type=date]').forEach(function (el) { el.onclick = function () { try { el.showPicker(); } catch (e) {} }; });
  }
  function render() { draw(); dressDates(); }
  function draw() {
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
    if (page === 'settings') { renderSettings(app); if (route[1] && $('#' + route[1])) $('#' + route[1]).scrollIntoView(); return; }
    if (page === 'menu') return renderMenu(app);
    if (page === 'trips') return renderTrips(app);
    if (page === 'trip') return renderTrip(app, route[1]);
    if (page === 'tripedit') return renderTripForm(app, route[1] || 'new');
    if (page === 'tripitem') return renderTripItem(app, route[1], route[2] || 'new');
    if (page === 'history') return renderHistory(app);
    if (page === 'channels') return renderChannels(app);
    if (page === 'channel') return renderChannelForm(app, route[1] || 'new');
    if (page === 'owe') return renderOwe(app);
    if (page === 'debt') return renderDebt(app, route[1]);
    if (page === 'debtedit') return renderDebtForm(app, route[1] || 'new');
    return renderHome(app);
  }

  var SVG = function (body) { return '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>'; };
  var ICONS = {
    home: SVG('<path class="f" d="M4 11.2 12 4.4l8 6.8V19a1.6 1.6 0 0 1-1.6 1.6H5.6A1.6 1.6 0 0 1 4 19z"/><path d="M9.6 20.4v-5h4.8v5"/>'),
    list: SVG('<rect class="f" x="4.6" y="4.4" width="14.8" height="16.2" rx="3"/><path d="M8.4 3v3M15.6 3v3M8.2 11h7.600M8.2 15.200h5"/>'),
    trips: SVG('<rect class="f" x="3.6" y="7.6" width="16.8" height="12" rx="3"/><path d="M8.8 7.400V5.800A1.8 1.8 0 0 1 10.6 4h2.800a1.8 1.8 0 0 1 1.8 1.800v1.600M8 11v5M16 11v5"/>'),
    menu: SVG('<rect class="f" x="4" y="4" width="6.8" height="6.8" rx="2"/><rect x="13.2" y="4" width="6.8" height="6.8" rx="2"/><rect x="4" y="13.2" width="6.8" height="6.8" rx="2"/><rect class="f" x="13.2" y="13.2" width="6.8" height="6.8" rx="2"/>')
  };
  // pages without a tab of their own light up the one they belong to; addHref lets a trip page point "+" at its own form
  var NAV_OF = { due: 'home', settle: 'home', owe: 'home', '': 'menu' };
  function nav(on, addHref) {
    on = NAV_OF[on] || on;
    var items = [['home', 'หน้าแรก'], ['list', 'รายการ'], ['add', 'บันทึก'], ['trips', 'ทริป'], ['menu', 'เมนู']];
    return '<nav class="tabs">' + items.map(function (i) {
      if (i[0] === 'add') return '<a href="' + (addHref || '#add') + '" class="add" aria-label="' + (addHref ? 'เพิ่มรายจ่ายในทริป' : 'บันทึกรายการ') + '"><b>+</b></a>';
      return '<a href="#' + i[0] + '"' + (on === i[0] ? ' class="on" aria-current="page"' : '') + '><b>' + ICONS[i[0]] + '</b>' + i[1] + '</a>';
    }).join('') + '</nav>';
  }

  // the little cat that peeks over the page edge (drawn for this app)
  var CAT = '<svg class="cat" viewBox="0 0 84 50" aria-hidden="true"><path d="M14 50C10 30 13 14 17 5c1-3 4-3 6-1l9 8c6-2 14-2 20 0l9-8c2-2 5-2 6 1 4 9 7 25 3 45z" fill="#fffaf2" stroke="#5a3a2e" stroke-width="2.4"/>' +
    '<path d="M52 12l9-8c2-2 5-2 6 1 3 7 5 15 5 24-9 1-18-5-20-17z" fill="#f3a65a"/><path d="M52 12l9-8c2-2 5-2 6 1 4 9 7 25 3 45" fill="none" stroke="#5a3a2e" stroke-width="2.4"/>' +
    '<path d="M27 30q3-4 6 0M51 30q3-4 6 0M39 35q1.500 3 3 0q1.500 3 3 0" fill="none" stroke="#5a3a2e" stroke-width="2.200" stroke-linecap="round"/><circle cx="24" cy="36" r="3.400" fill="#f7b3ae"/><circle cx="60" cy="36" r="3.400" fill="#f7b3ae"/></svg>';
  var SUBTABS = [['home', 'ภาพรวม'], ['due', 'บัตรเครดิต'], ['settle', 'PromptPay'], ['owe', 'ยอดค้าง']];
  function header(title, right, tab) {
    return '<header class="top"><div class="row between"><h1>' + esc(title) + '</h1>' + (right || '<a href="#settings">ตั้งค่า</a>') + '</div>' + (tab ? CAT : '') + '</header>' +
      (tab ? '<div class="subtabs">' + SUBTABS.map(function (x) { return '<a href="#' + x[0] + '"' + (x[0] === tab ? ' class="on" aria-current="page"' : '') + '>' + x[1] + '</a>'; }).join('') + '</div>' : '') +
      (S.queue.length ? '<div class="banner">รอส่งเข้า Sheet ' + S.queue.length + ' รายการ' + (navigator.onLine ? '' : ' (ออฟไลน์)') + '</div>' : '');
  }
  function catEmoji(name) {
    var E = [[/ของใช้|ครัวเรือน/, '🧴'], [/อาหาร|กิน|ข้าว/, '🍜'], [/กาแฟ|ดื่ม/, '🧋'], [/ที่อยู่|บ้าน|เช่า|คอนโด/, '🏠'], [/สาธารณู|น้ำ|ไฟ|เน็ต|โทร/, '💡'], [/เดินทาง|รถ|น้ำมัน|ขนส่ง/, '🚌'], [/ช้อป|ซื้อ|เสื้อ/, '🛍️'],
      [/บันเทิง|สมาชิก|หนัง|เกม/, '🍿'], [/สุขภาพ|ยา|หมอ/, '💊'], [/สวย|ความงาม/, '💄'], [/เรียน|ศึกษา/, '🎒'], [/สัตว์|แมว|หมา/, '🐱'],
      [/เที่ยว|ทริป/, '🧳'], [/การเงิน|ผ่อน|ประกัน|ดอกเบี้ย/, '🏦'], [/ของขวัญ|บริจาค|ทำบุญ/, '🎁'], [/ครอบครัว|ลูก/, '👨‍👩‍👧'], [/ออม|ลงทุน/, '🐷']];
    for (var i = 0; i < E.length; i++) if (E[i][0].test(name || '')) return E[i][1];
    return name ? '📦' : '❔';
  }
  function keypadHtml() {
    return '<div class="keypad" id="kp" aria-hidden="true"><div class="kp-pv" id="kpv"></div><div class="kp-grid">' + ['C()÷', '789×', '456−', '123+', '.0⌫%'].map(function (row) {
      return row.split('').map(function (k) {
        return '<button type="button" class="' + (/[0-9.]/.test(k) ? 'd' : k === 'C' || k === '⌫' ? 'f' : 'o') + '" data-k="' + k + '">' + k + '</button>';
      }).join('');
    }).join('') + '<button type="button" class="eq" data-k="=">=</button></div></div>';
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

  // ---- PIN lock: 6 dots that fill as digits are typed, keypad with a press feel, spinner while checking
  function pressFeel(root) {
    $$('button', root).forEach(function (b) {
      function on() { b.classList.add('press'); }
      function off() { setTimeout(function () { b.classList.remove('press'); }, 110); }
      b.addEventListener('pointerdown', on);
      ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (ev) { b.addEventListener(ev, off); });
    });
  }
  function renderLock(app) {
    var pin = '', msg = '', busy = false;
    app.innerHTML = '<div class="lock"><div class="lockhead"><h1>kidtang</h1><p class="muted">ใส่ PIN 6 หลัก</p>' +
      '<div class="slots" id="slots">' + [0, 1, 2, 3, 4, 5].map(function () { return '<span class="slot"></span>'; }).join('') + '</div>' +
      '<div class="lockmsg" id="lmsg" role="status" aria-live="polite"></div></div>' +
      '<div class="pinpad" id="pad">' + [1, 2, 3, 4, 5, 6, 7, 8, 9, '', 0, 'del'].map(function (k) {
        if (k === '') return '<span></span>';
        return '<button type="button" data-k="' + k + '"' + (k === 'del' ? ' class="fn" aria-label="ลบ"' : '') + '>' + (k === 'del' ? '⌫' : k) + '</button>';
      }).join('') + '</div>' +
      '<p class="forgot"><a href="#" id="forgot">ลืม PIN</a></p></div>' +
      '<div class="lockload" id="lockload" hidden><span class="spin" role="img" aria-label="กำลังเข้าใช้"></span></div>';
    function draw() {
      $$('#slots .slot').forEach(function (s, i) { s.classList.toggle('on', i < pin.length); });
      var m = $('#lmsg');
      m.textContent = busy ? '' : msg;
      $('#lockload').hidden = !busy;
    }
    function key(k) {
      if (busy) return;
      if (k === 'del') pin = pin.slice(0, -1);
      else if (pin.length < 6) pin += k;
      msg = '';
      draw();
      if (navigator.vibrate) try { navigator.vibrate(8); } catch (x) {}
      if (pin.length === 6) setTimeout(submit, 120);   // let the last digit show before checking
    }
    function submit() {
      busy = true; draw();
      var p = pin;
      unlockWith(p, function (m) {
        busy = false; pin = ''; msg = m; draw();
        var sl = $('#slots'); sl.classList.remove('shake'); void sl.offsetWidth; sl.classList.add('shake');
      });
    }
    $$('#pad button').forEach(function (b) { b.onclick = function () { key(b.dataset.k); }; });
    pressFeel($('#pad'));
    function onKey(e) {
      if (!$('#pad')) return document.removeEventListener('keydown', onKey);
      if (/^\d$/.test(e.key)) key(e.key); else if (e.key === 'Backspace') key('del');
    }
    document.addEventListener('keydown', onKey);
    $('#forgot').onclick = function (e) { e.preventDefault(); document.removeEventListener('keydown', onKey); renderReset(app); };
    draw();
  }

  // ---- forgot PIN: emailed 6-digit code
  function renderReset(app) {
    var n = names();
    app.innerHTML = '<h1>รีเซ็ต PIN</h1><p class="muted">ส่งรหัสยืนยัน 6 หลักไปที่อีเมลที่ลงทะเบียนไว้</p>' +
      '<label>ส่งรหัสไปที่อีเมลของ</label><div class="seg" id="who"><button data-v="A">' + esc(n.A) + ' (A)</button><button data-v="B">' + esc(n.B) + ' (B)</button></div>' +
      '<p></p><button class="btn" id="send">ส่งรหัส</button><p class="muted small" id="sent"></p>' +
      '<label>รหัสยืนยัน 6 หลัก</label><input id="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code">' +
      '<label>PIN ใหม่ (ตัวเลข 6 หลัก)</label><input id="p1" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password">' +
      '<label>ใส่ PIN ใหม่อีกครั้ง</label><input id="p2" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password">' +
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
      if (!/^\d{6}$/.test(p1)) return toast('PIN ต้องเป็นตัวเลข 6 หลัก');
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
      if (k && colors[k] && colors[k] !== 'var(--c-other)') rows.push({ emo: catEmoji(nameOf(k)), id: k, v: byCat[k], name: nameOf(k), color: colors[k] });
      else if (!k) rows.push({ emo: '❔', id: '', v: byCat[k], name: nameOf(''), color: 'var(--c-none)' });
      else { other += byCat[k]; otherIds.push(k); }
    });
    rows.sort(function (a, b) { return b.v - a.v; });
    if (other > 0) rows.push({ emo: otherIds.length === 1 ? catEmoji(nameOf(otherIds[0])) : '📦', id: '_other', v: other, name: otherIds.length === 1 ? nameOf(otherIds[0]) : 'อื่นๆ', color: 'var(--c-other)' });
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
        return '<div class="lg tile" data-i="' + i + '"><span class="ico">' + x.emo + '</span><span class="grow"><span class="small lgn"><i style="background:' + x.color + '"></i>' + esc(x.name) + '</span>' +
          '<b class="num">' + money(x.v) + '</b><span class="muted small">' + (x.v / total * 100).toFixed(2) + '%</span></span></div>';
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
    var diff = prev.total ? L.r2(s.total - prev.total) : null;
    var unfilled = txs().filter(function (t) { return !L.hasPayer(t); }).length;
    var pendingN = txs().filter(L.isPending).length;
    var months = monthOptions(), back = L.addMonths(L.ym(today()), -5);
    while (months[months.length - 1] > back || months[months.length - 1] > ym) months.push(L.addMonths(months[months.length - 1], -1));
    while (months[0] < ym) months.unshift(L.addMonths(months[0], 1));
    months.reverse();
    var going = (S.data.trips || []).filter(tripOn);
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
    app.innerHTML = header('สวัสดี ' + n[S.cfg.me], '', 'home') +
      '<div class="months" id="months">' + months.map(function (m) {
        return '<button type="button" data-m="' + m + '"' + (m === ym ? ' class="on" aria-current="true"' : '') + '>' + L.monthName(m).split(' ')[0] + '<small>' + m.slice(0, 4) + '</small></button>';
      }).join('') + '</div>' +
      going.map(tripCard).join('') +
      (unfilled ? '<a href="#list" id="gofill" class="banner" style="display:block;text-decoration:none">ยังไม่ระบุคนจ่ายเงิน ' + unfilled + ' รายการ แตะเพื่อเติม</a>' : '') +
      (pendingN ? '<a href="#list" id="gopend" class="banner" style="display:block;text-decoration:none">รอยอดจริง ' + pendingN + ' รายการ (เช่น MRT) แตะเพื่อใส่ยอดจริง</a>' : '') +
      '<div id="mview" class="swipe"><div class="card" id="sw"><div class="hero"><span class="muted">รายจ่าย ' + L.monthName(ym) + '</span><b class="num total">' + money(s.total) + '</b>' +
      '<span class="muted small">' + s.count + ' รายการ' + (diff ? ' · <span class="' + (diff > 0 ? 'up' : 'plus') + '">' + (diff > 0 ? 'มากกว่า' : 'น้อยกว่า') + 'เดือนก่อน ' + money(Math.abs(diff)) + '</span>' : '') + '</span></div>' +
      '<div class="stats"><div><span class="muted small">' + esc(n.A) + ' จ่าย</span><b class="num">' + money(s.paidA) + '</b></div><div><span class="muted small">' + esc(n.B) + ' จ่าย</span><b class="num">' + money(s.paidB) + '</b></div>' +
      (s.friend ? '<div><span class="muted small">เพื่อนจ่าย</span><b class="num">' + money(s.friend) + '</b></div>' : '') +
      (s.unknown ? '<div><span class="muted small">ไม่ระบุ</span><b class="num">' + money(s.unknown) + '</b></div>' : '') + '</div></div>' +
      '<div class="card"><h2 class="h0">ตามหมวดหมู่</h2>' + catPie(s.byCat, s.total, function (id) { return id ? (cats[id] ? cats[id].name : id) : 'ยังไม่ระบุหมวด'; }) + '</div>' +
      '<div class="card"><h2 class="h0">ย้อนหลัง 6 เดือน</h2>' +
      '<div class="bars">' + bars.map(function (b) {
        return '<div class="bar' + (b[0] === ym ? ' cur' : '') + '"><i style="height:' + (max ? Math.max(2, b[1] / max * 100) : 2) + '%"></i>' + L.monthName(b[0]).split(' ')[0] + '</div>';
      }).join('') + '</div></div>' +
      '<div class="card"><h2 class="h0">ตามช่องทางจ่าย</h2>' + breakdown(s.byCh, function (id) { return id === 'friend' ? 'เพื่อนจ่ายในทริป' : chLabel(chs[id]); }) + '</div></div>' + nav('home');
    function setMonth(m) { S.swipeIn = m > ym ? 1 : m < ym ? -1 : 0; S.month = m; render(); }
    $$('#months [data-m]').forEach(function (b) { b.onclick = function () { setMonth(b.dataset.m); }; });
    var mb = $('#months'), mc = $('#months .on'); mb.scrollLeft = mc.offsetLeft - mb.offsetLeft - (mb.clientWidth - mc.offsetWidth) / 2;
    if ($('#gofill')) $('#gofill').onclick = function () { S.listFilter = 'unfilled'; };
    if ($('#gopend')) $('#gopend').onclick = function () { S.listFilter = 'pending'; };
    bindPie(s.total);
    monthSwipe($('#mview'), ym, setMonth);
  }

  /** Month view that follows the finger; past the threshold it slides out and the next month slides in. */
  function monthSwipe(mv, ym, setMonth) {
    var calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // new month slides in from the side the finger moved away from
    if (S.swipeIn && !calm) {
      mv.style.transition = 'none';
      mv.style.transform = 'translateX(' + (S.swipeIn > 0 ? 35 : -35) + '%)'; mv.style.opacity = '0';
      void mv.offsetWidth;
      mv.style.transition = 'transform .24s cubic-bezier(.2,.8,.2,1), opacity .24s ease-out';
      mv.style.transform = ''; mv.style.opacity = '';
    }
    S.swipeIn = 0;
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
  // ---- list
  var LIST_TYPES = [['all', 'ทั้งหมด'], ['card', 'บัตรเครดิต'], ['pp', 'PromptPay'], ['other', 'อื่นๆ']];
  function txType(t, chs) {
    var c = chs[t.channel_id];
    if (isCardCh(c)) return 'card';
    return c && c.kind === 'promptpay' ? 'pp' : 'other';
  }
  function dayLabel(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
    return m ? (+m[3]) + ' ' + L.MON[+m[2] - 1] + ' ' + m[1] : iso ? String(iso) : '-';
  }
  /** Bill cycle for people: 'Dec-26' -> 'Dec 2026'. Also works inside a longer text. */
  function cyc(txt) { return String(txt || '-').replace(/\b([A-Z][a-z]{2})-(\d{2})\b/g, '$1 20$2'); }

  function renderList(app) {
    var chs = chById(), cats = catById(), n = names(), ym = S.month, f = S.listFilter, byMonth = f !== 'unfilled' && f !== 'pending';
    var pendingN = txs().filter(L.isPending).length;
    if (f === 'pending' && !pendingN) { f = S.listFilter = 'all'; byMonth = true; }
    var base = txs().filter(function (t) { return byMonth ? L.ym(t.date) === ym : f === 'pending' ? L.isPending(t) : !L.hasPayer(t); });
    if (S.listQuery) { var q = S.listQuery.toLowerCase(); base = base.filter(function (t) { return String(t.description).toLowerCase().indexOf(q) >= 0; }); }
    var cnt = { all: base.length, card: 0, pp: 0, other: 0 };
    base.forEach(function (t) { cnt[txType(t, chs)]++; });
    var type = S.listType || 'all';
    var rows = type === 'all' ? base : base.filter(function (t) { return txType(t, chs) === type; });
    rows.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var total = rows.reduce(function (x, t) { return x + (Number(t.amount) || 0); }, 0);
    var shown = rows.slice(0, 300), lastDay = '';
    var hasOther = activeChannels().some(function (c) { return !isCardCh(c) && c.kind !== 'promptpay'; }) || cnt.other > 0;
    app.innerHTML = header('รายการ', '<span class="row" style="gap:14px"><a href="#history" class="muted">↺ ประวัติ</a><a href="#settings" class="muted" aria-label="ตั้งค่า">⚙︎ ตั้งค่า</a></span>') +
      '<div class="seg"><button data-f="all" class="' + (byMonth ? 'on' : '') + '">ตามเดือน</button>' +
      '<button data-f="unfilled" class="' + (f === 'unfilled' ? 'on' : '') + '">ยังไม่ระบุคนจ่าย</button>' +
      (pendingN ? '<button data-f="pending" class="' + (f === 'pending' ? 'on' : '') + '">รอยอดจริง ' + pendingN + '</button>' : '') + '</div>' +
      (f === 'pending' ? '<p class="muted small">ยอดของรายการเหล่านี้ยังเป็นตัวเลขประมาณ พอเห็นยอดจริงในบิลหรือแอปธนาคาร แตะรายการเพื่อแก้ยอด แล้วเอาเครื่องหมาย "รอยอดจริง" ออก</p>' : '') +
      (byMonth ? '<div class="row mnav"><button class="btn ghost small" id="pm" aria-label="เดือนก่อน">‹</button><b class="grow" style="text-align:center">' + L.monthName(ym) + '</b><button class="btn ghost small" id="nm" aria-label="เดือนถัดไป">›</button></div>' : '') +
      '<div class="chips">' + LIST_TYPES.filter(function (x) { return x[0] !== 'other' || hasOther; }).map(function (x) {
        return '<button type="button" data-type="' + x[0] + '" class="' + (type === x[0] ? 'on' : '') + '">' + x[1] + ' <span>' + cnt[x[0]] + '</span></button>';
      }).join('') + '</div>' +
      '<input id="q" placeholder="ค้นหารายการ" value="' + esc(S.listQuery) + '" style="margin-top:8px">' +
      '<div id="mview" class="swipe"><p class="muted small">' + rows.length + ' รายการ · รวม ' + money(total) + ' บาท' + (rows.length > shown.length ? ' (แสดง 300 รายการล่าสุด)' : '') +
      (byMonth ? ' · ปัดซ้าย-ขวาเพื่อเปลี่ยนเดือน' : '') + '</p>' +
      (shown.length ? shown.map(function (t, i) {
        var day = '';
        if (t.date !== lastDay) {
          var dsum = 0; shown.forEach(function (x) { if (x.date === t.date) dsum += Number(x.amount) || 0; });
          day = (i ? '</div>' : '') + '<div class="card list daybox"><div class="daylabel row between"><span>' + esc(dayLabel(t.date)) + '</span><span class="daysum">รวม ' + money(dsum) + ' บาท</span></div>';
        }
        lastDay = t.date;
        var who = t.paid_by ? '<span class="pill ' + (L.isFriend(t.paid_by) ? '' : t.paid_by.toLowerCase()) + '">' + esc(payerName(t.paid_by)) + (isCardCh(chs[t.channel_id]) ? ' รูดบัตร' : ' จ่าย' + (L.repayOf(t) > 0 ? ' · ' + esc(n[t.paid_by === 'A' ? 'B' : 'A']) + ' คืน ' + money(L.repayOf(t)) : '')) + '</span>' : '<span class="pill warn">ยังไม่ระบุ</span>';
        var src = tripOfTx(t);
        if (src) return day + '<div class="item" data-id="' + esc(t.id) + '"><span class="ico">' + tripCat(src.item.category)[1] + '</span><div class="grow"><div>' + esc(t.description) + (t._pending ? ' <span class="pill">รอส่ง</span>' : '') + (L.isPending(t) ? ' <span class="pill warn">รอยอดจริง</span>' : '') + '</div>' +
          '<div class="muted small">' + tripItemInfo(src.trip, src.item, t.channel_id) + '</div>' + tripTag(t) + '</div><div class="num">' + (L.isPending(t) ? '~' : '') + money(t.amount) + '</div></div>';
        return day + '<div class="item" data-id="' + esc(t.id) + '"><span class="ico">' + catEmoji(cats[t.category_id] ? cats[t.category_id].name : '') + '</span><div class="grow"><div>' + esc(t.description) + (t._pending ? ' <span class="pill">รอส่ง</span>' : '') + (L.isPending(t) ? ' <span class="pill warn">รอยอดจริง</span>' : '') + '</div>' +
          '<div class="muted small">' + esc(chLabel(chs[t.channel_id])) + (t.category_id && cats[t.category_id] ? ' · ' + esc(cats[t.category_id].name) : '') + (Number(t.installments) > 0 ? ' · ผ่อน ' + Number(t.installments) + ' เดือน (งวดละ ' + money(L.installmentOf(t.amount, t.installments)) + ')' + (/^\d{4}-\d{2}-\d{2}$/.test(String(t.pay_cycle || '')) ? ' · รอบจ่าย ' + dayLabel(t.pay_cycle) : '') : ' · รอบ ' + esc(cyc(t.billing_cycle)) + (isMoved(t) ? ' (ย้ายรอบ)' : '')) + '</div>' + who + '</div>' +
          '<div class="num">' + (L.isPending(t) ? '~' : '') + money(t.amount) + '</div></div>';
      }).join('') + '</div>' : '<div class="card list"><p class="muted">ไม่มีรายการ</p></div>') + '</div>' + nav('list');
    $$('.seg button[data-f]').forEach(function (b) { b.onclick = function () { S.listFilter = b.dataset.f; render(); }; });
    $$('.chips button[data-type]').forEach(function (b) { b.onclick = function () { S.listType = b.dataset.type; render(); }; });
    function setMonth(m) { S.swipeIn = m > ym ? 1 : m < ym ? -1 : 0; S.month = m; render(); }
    if (byMonth) {
      $('#pm').onclick = function () { setMonth(L.addMonths(ym, -1)); };
      $('#nm').onclick = function () { setMonth(L.addMonths(ym, 1)); };
      monthSwipe($('#mview'), ym, setMonth);
    } else S.swipeIn = 0;
    $('#q').oninput = function () { S.listQuery = this.value; clearTimeout(renderList._t); renderList._t = setTimeout(function () { render(); var q = $('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }, 300); };
    $$('.item').forEach(function (el) { el.onclick = function () { location.hash = '#edit/' + el.dataset.id; }; });
  }

  // ---- edit history (who added / edited / deleted what). "Who" = the person this device is set to.
  var H_VERB = { add: 'เพิ่ม', edit: 'แก้ไข', 'delete': 'ลบ', stop: 'หยุด', close: 'ปิดยอด', reopen: 'เปิดยอดอีกครั้ง' };
  var H_ENT = { tx: 'รายการ', settle: 'การโอน', rec: 'รายการประจำ', ch: 'ช่องทางจ่าย', trip: 'ทริป', titem: 'รายจ่ายในทริป', debt: 'ยอดค้าง', inst: 'การจ่ายยอดค้าง' };
  var H_FIELD = { date: 'วันที่', description: 'ชื่อรายการ', amount: 'จำนวนเงิน', category_id: 'หมวดหมู่', channel_id: 'จ่ายผ่าน',
    paid_by: 'คนจ่ายเงิน', repay: 'ยอดจ่ายคืน', billing_cycle: 'รอบบิล', installments: 'ผ่อน (เดือน)', installments_paid: 'งวดที่จ่ายแล้ว', pay_cycle: 'รอบจ่าย', amount_pending: 'รอยอดจริง', note: 'โน้ต', bucket_id: 'กลุ่ม', receipt_url: 'ใบเสร็จ',
    name: 'ชื่อ', kind: 'ประเภท', last4: 'เลขท้ายบัตร', credit_limit: 'วงเงิน', limit_group: 'กลุ่มวงเงิน', cycle_start_day: 'วันตัดรอบ', due_day: 'วันครบกำหนด',
    pay_to_bank: 'ธนาคาร', pay_to_account: 'เลขบัญชี', color: 'สี', active: 'ใช้งาน', principal: 'ยอดเงิน', monthly_payment: 'เดือนละ',
    total_installments: 'จำนวนงวด', interest_rate: 'ดอกเบี้ย %', group: 'หมวด', debtor: 'คนจ่าย', creditor: 'จ่ายคืนให้', status: 'สถานะ', start_date: 'วันไป', end_date: 'วันกลับ', budget: 'งบ', sort_order: 'ลำดับ' };
  var OP_H = { tx_add: ['add', 'tx'], tx_update: ['edit', 'tx'], tx_delete: ['delete', 'tx'], settle_add: ['add', 'settle'], settle_delete: ['delete', 'settle'], rec_add: ['add', 'rec'], rec_stop: ['stop', 'rec'],
    ch_add: ['add', 'ch'], ch_update: ['edit', 'ch'], ch_delete: ['delete', 'ch'], debt_add: ['add', 'debt'], debt_update: ['edit', 'debt'], inst_add: ['add', 'inst'], inst_delete: ['delete', 'inst'],
    trip_add: ['add', 'trip'], trip_update: ['edit', 'trip'], titem_add: ['add', 'titem'], titem_update: ['edit', 'titem'], titem_delete: ['delete', 'titem'] };

  function payerName(v) { return L.isFriend(v) ? String(v).slice(2) : names()[v] || v; }
  function histVal(f, v) {
    if (v === '' || v === null || v === undefined) return '(ว่าง)';
    if (f === 'amount' || f === 'repay' || f === 'principal' || f === 'monthly_payment' || f === 'credit_limit' || f === 'budget') return money(v);
    if (f === 'debtor' || f === 'creditor') return names()[v] || v;
    if (f === 'kind') return CH_KIND[v] || v;
    if (f === 'paid_by') return payerName(v);
    if (f === 'category_id') { var c = catById()[v]; return c ? c.name : v; }
    if (f === 'channel_id') { var ch = chById()[v]; return ch ? chLabel(ch) : v; }
    if (/^(date|start_date|end_date|pay_cycle)$/.test(f)) return dayLabel(v);
    if (f === 'billing_cycle') return cyc(v);
    if (f === 'amount_pending') return v === true || v === 'TRUE' || v === 'true' ? 'ใช่' : 'ไม่';
    return v;
  }

  function histRows() {
    var byId = {}; txs().forEach(function (t) { byId[t.id] = t; });
    var rec = {}; (S.data.recurring || []).forEach(function (r) { rec[r.id] = r; });
    // ops still waiting to be sent show on top
    var pending = S.queue.filter(function (op) { return OP_H[op.op]; }).map(function (op) {
      var d = op.data || {}, src = op.op.indexOf('rec') === 0 ? rec[op.id] : byId[op.id];
      if (op.op === 'settle_delete') d = (S.data.settlements || []).filter(function (x) { return x.id === op.id; })[0] || S.undone[op.id] || {};
      var t = Object.assign({}, src || {}, d);
      var sum = op.op.indexOf('settle_') === 0 ? (d.kind === 'repay' ? 'โอนคืน ' : 'จ่ายบัตร ' + (d.cycle_or_ref || '') + ' ') + money(d.amount)
        : op.op.indexOf('trip_') === 0 ? (d.name || (tripById(op.id) || {}).name || '') : (t.description || '') + ' ' + money(t.amount);
      return { by: op.by, action: OP_H[op.op][0], entity: OP_H[op.op][1], entity_id: op.id, summary: sum,
        changes: op.op.indexOf('settle_') === 0 ? { from: [null, d.from], to: [null, d.to] } : null, at: '', pending: true };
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
        var day = h.pending ? 'รอส่งเข้า Sheet' : dayLabel(h.at);
        var dl = day !== lastDay ? '<div class="daylabel">' + esc(day) + '</div>' : ''; lastDay = day;
        var who = h.by === 'A' || h.by === 'B' ? '<span class="pill ' + h.by.toLowerCase() + '">' + esc(n[h.by]) + '</span>' : '<span class="pill">ไม่ทราบ</span>';
        var verb = h.entity === 'settle' && h.action === 'add' ? 'บันทึก' : (H_VERB[h.action] || h.action), ent = H_ENT[h.entity] === undefined ? h.entity : H_ENT[h.entity];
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
          '<div>' + esc(cyc(h.summary)) + '</div>' + lines + '</div>' +
          '<div class="muted small">' + esc(h.pending ? '' : String(h.at).slice(11, 16)) + '</div></div>';
      }).join('') : '<p class="muted">ยังไม่มีประวัติ (เริ่มบันทึกหลังอัปเดต Apps Script)</p>') + '</div>' + nav('list');
    $$('.seg button[data-w]').forEach(function (b) { b.onclick = function () { S.histWho = b.dataset.w; render(); }; });
    $$('[data-open]').forEach(function (el) { el.onclick = function () { location.hash = '#edit/' + el.dataset.open; }; });
  }

  // ---- payment channels (cards, PromptPay, bank transfer ...)
  var CH_KIND = { credit_card: 'บัตรเครดิต', cash_card: 'บัตรกดเงินสด', promptpay: 'PromptPay', spaylater: 'Spaylater (ผ่อนชำระ)', bank_transfer: 'โอนบัญชี', cash: 'เงินสด', other: 'อื่นๆ' };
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
  function cardKind(k) { return k === 'credit_card' || k === 'cash_card'; }
  function bySort(a, b) { return (Number(a.sort_order) || 999) - (Number(b.sort_order) || 999); }
  function isActive(c) { return c.active !== false && c.active !== 'FALSE'; }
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
    var dz = designOf(c), D = dz && CARD_DESIGNS[dz];
    var tag = still === true ? 'div' : 'a';
    return '<' + tag + ' class="ccard' + (dz ? ' d-' + dz : '') + '"' + (tag === 'a' ? ' href="#channel/' + esc(c.id) + '"' : '') + (dz ? '' : ' style="--cc:' + esc(cardColor(c)) + '"') + '>' +
      (D ? '<div class="cc-head"><span class="cc-brand">' + brandHtml(D.brand) + '</span><span class="cc-prod">' + D.prod + '</span></div>'
        : '<div class="cc-head"><b class="cc-name">' + esc(c.name) + '</b></div>') +
      '<div class="cc-mid"><span class="cc-chip"></span><span class="cc-num">•••• ' + esc(c.last4 || '····') + '</span>' + '</div>' +
      (u.limit ? '<div class="row between cc-lim"><span>วงเงิน</span><b class="num">' + money(u.limit) + '</b></div>' +
        '<div class="cc-small">ใช้ไป ~' + money(u.used) + '</div>'
        : '<div class="cc-small">ยังไม่ได้ใส่วงเงิน</div>') +
      (shared.length ? '<div class="cc-small">ใช้วงเงินร่วมกับ ' + esc(shared.join(', ')) + '</div>' : '') +
      '<div class="cc-small">ตัดรอบ ~' + dayLabel(cut) + ' · ครบกำหนด ~' + dayLabel(nextDue(c, t)) + '</div></' + tag + '>';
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
  var OWE_GROUPS = [['loan', 'รายการผ่อน + อื่นๆ'], ['monthly', 'ยอดค้าง PromptPay']];
  function trackFrom() { return String((S.data.settings || {}).track_bills_from || '2026-11'); }
  function overdue() { return L.overdueBills(txs(), activeChannels(), S.data.settlements || [], today(), trackFrom()); }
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
    var od = overdue();
    var odHtml = od.length ? '<div class="card overdue"><h2 class="h0">บิลบัตรเลยกำหนด ยังไม่ได้โอน</h2>' + od.map(function (x) {
      var b = x.bill;
      function who(p) {
        var left = p === 'A' ? b.leftA : b.leftB;
        return left > 0 ? '<div class="row between" style="margin-top:6px"><span>' + esc(n[p]) + ' ค้าง ' + money(left) + '</span>' +
          '<button class="btn small" data-odpay="' + p + '" data-ref="' + esc(b.ref) + '" data-amt="' + left + '">' + esc(n[p]) + ' โอนแล้ว</button></div>' : '';
      }
      return '<div class="odbill"><div class="row between"><b>' + esc(chLabel(x.ch)) + ' · ' + esc(cyc(x.label)) + '</b><span class="pill warn">เลยกำหนด ' + dayLabel(b.due) + '</span></div>' +
        '<div class="muted small">โอนเข้า ' + esc(x.ch.pay_to_bank) + ' ' + esc(x.ch.pay_to_account) + '</div>' + who('A') + who('B') +
        (b.unknown ? '<div class="muted small">ยังไม่ระบุคนจ่าย ' + money(b.unknown) + '</div>' : '') + '</div>';
    }).join('') + '</div>' : '';
    var spay = txs().filter(function (t) { return Number(t.installments) > 0 && (chs[t.channel_id] || {}).kind === 'spaylater'; })
      .sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    function spItem(t) {
      var k = Number(t.installments), pc = /^\d{4}-\d{2}-\d{2}$/.test(String(t.pay_cycle || '')) ? t.pay_cycle : '';
      var paid = L.paidList(t.installments_paid, k), left = L.spayRemaining(t.amount, k, paid), chips = '';
      for (var q = 1; q <= k; q++) chips += '<button type="button" class="chk spchk' + (paid.indexOf(q) >= 0 ? ' on' : '') + '" data-spt="' + esc(t.id) + '" data-q="' + q + '" aria-label="งวดที่ ' + q + '">' + '<i>' + (paid.indexOf(q) >= 0 ? '✓' : q) + '</i>' + money(q === k ? L.r2(Number(t.amount) - L.installmentOf(t.amount, k) * (k - 1)) : L.installmentOf(t.amount, k)) + '</button>';
      var dl = '<label class="spdl' + (pc ? '' : ' none') + '">' + (pc ? 'รอบจ่าย ' + esc(dayLabel(pc)) : '+ เลือกรอบจ่าย') +
        '<input type="date" class="spdate" data-spc="' + esc(t.id) + '" value="' + esc(pc) + '" aria-label="รอบจ่าย"></label>';
      return '<div class="item spitem">' + dl + '<div class="row between"><b>' + esc(t.description) + '</b>' + tripTag(t) + '<b class="num">' + money(t.amount) + '</b></div>' +
        '<div class="muted small">' + dayLabel(t.date) + ' · ผ่อน ' + k + ' เดือน · งวดละ ' + money(L.installmentOf(t.amount, k)) + ' · ' + esc(n[t.paid_by] || '') + '</div>' +
        '<div class="row between" style="margin-top:6px"><span class="small muted">จ่ายแล้ว ' + paid.length + '/' + k + ' งวด (แตะเพื่อติ๊ก)</span><b class="num">' + (left > 0 ? 'ค้าง ' + money(left) : '<span class="muted">จ่ายครบ</span>') + '</b></div>' +
        '<div class="pbar"><i style="width:' + (paid.length / k * 100) + '%"></i></div><div class="spgrid">' + chips + '</div></div>';
    }
    function spDone(t) { var k = Number(t.installments); return L.spayRemaining(t.amount, k, L.paidList(t.installments_paid, k)) <= 0; }
    function spKey(t) { return /^\d{4}-\d{2}-\d{2}$/.test(String(t.pay_cycle || '')) ? t.pay_cycle : ''; }
    function spGroups(list) {
      var sorted = list.slice().sort(function (a, b) {
        var x = spKey(a) || '9999', y = spKey(b) || '9999';
        return x < y ? -1 : x > y ? 1 : (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
      }), out = [], last = null;
      sorted.forEach(function (t) {
        if (last === null || last.key !== spKey(t)) { last = { key: spKey(t), items: [] }; out.push(last); }
        last.items.push(t);
      });
      return out.map(function (g2) { return '<div class="card list">' + g2.items.map(spItem).join('') + '</div>'; }).join('');
    }
    var spOpen = spay.filter(function (t) { return !spDone(t); }), spClosed = spay.filter(spDone);
    var tabsHtml = '<div class="seg">' + OWE_GROUPS.concat([['spay', 'Spaylater']]).map(function (x) { return '<button data-g="' + x[0] + '" class="' + (g === x[0] ? 'on' : '') + '">' + x[1] + '</button>'; }).join('') + '</div>';
    var tabBody = g === 'spay'
      ? '<p class="muted small">แตะเลขงวดเพื่อติ๊กว่าจ่ายแล้ว ติ๊กครบแล้วรายการจะพับเก็บ</p>' +
        (spOpen.length ? spGroups(spOpen) : '<div class="card"><p class="muted">ไม่มียอดค้าง Spaylater</p></div>') +
        (spClosed.length ? '<details class="card"><summary>จ่ายครบแล้ว (' + spClosed.length + ')</summary>' + spGroups(spClosed) + '</details>' : '')
      : '<p class="muted small">แตะวงกลมเพื่อปิดยอด แตะรายการเพื่อดูรายละเอียดหรือบันทึกการจ่าย</p>' +
        '<div class="card list">' + (open.length ? open.map(item).join('') : '<p class="muted">ไม่มียอดค้างในหมวดนี้</p>') + '</div>' +
        (closed.length ? '<details class="card"><summary>ปิดยอดแล้ว (' + closed.length + ')</summary><div class="list">' + closed.map(item).join('') + '</div></details>' : '') +
        '<p></p><button class="btn" id="d_new">+ เพิ่มยอดค้าง</button>';
    app.innerHTML = header('ยอดค้าง', '', 'owe') + odHtml +
      '<div class="card">' + (summary || '<p class="muted">ไม่มียอดค้าง</p>') +
      (liveAmt > 0 ? '<a class="row between small plain" href="#settle" style="margin-top:8px"><span class="muted">+ ยอดจากรายการ PromptPay ในแอป (' + esc(n[liveDebtor]) + ' ต้องคืน)</span><span class="num">' + money(liveAmt) + ' ›</span></a>' : '') +
      (chLines ? '<div class="sep"></div>' + chLines : '') + '</div>' +
      tabsHtml + tabBody + nav('owe');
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
    $$('[data-spt]').forEach(function (b) {
      b.onclick = function () {
        var t = txs().filter(function (x) { return x.id === b.dataset.spt; })[0];
        if (!t) return;
        var k = Number(t.installments), q = Number(b.dataset.q), paid = L.paidList(t.installments_paid, k), i = paid.indexOf(q);
        if (i >= 0) paid.splice(i, 1); else paid.push(q);
        paid.sort(function (x, y) { return x - y; });
        enqueue({ op: 'tx_update', id: t.id, data: { installments_paid: paid.join('|') } });
        render();
      };
    });
    $$('[data-spc]').forEach(function (el) { el.onchange = function () { enqueue({ op: 'tx_update', id: el.dataset.spc, data: { pay_cycle: el.value } }); toast(el.value ? 'บันทึกรอบจ่ายแล้ว' : 'ล้างรอบจ่ายแล้ว'); }; });
    if ($('#d_new')) $('#d_new').onclick = function () { location.hash = '#debtedit/new'; };
    $$('[data-odpay]').forEach(function (b) {
      b.onclick = function () {
        var who = b.dataset.odpay, amt = Number(b.dataset.amt);
        if (!confirm(n[who] + ' โอน ' + money(amt) + ' บาท เข้าบัญชีจ่ายบัตรแล้ว?')) return;
        addSettle({ date: today(), from: who, to: 'card', amount: amt, kind: 'card_payment', cycle_or_ref: b.dataset.ref, note: '' }, 'บันทึกการโอนแล้ว');
      };
    });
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
        return '<div class="item"><div class="grow">' + esc(dayLabel(i.date)) + (i._pending ? ' <span class="pill">รอส่ง</span>' : '') +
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
    var friend = L.isFriend(v.paid_by), src = t && tripOfTx(t);   // friend: paid by someone on a trip who is not A or B
    var startVal = t ? (Number(v.amount) || 0).toFixed(2) : (v.amount_expr || '');
    app.innerHTML = header(t ? 'แก้ไขรายการ' : 'บันทึกค่าใช้จ่าย', '<a href="' + esc(v.back || '#list') + '" class="muted">ยกเลิก</a>') +
      (v.trip ? '<div class="banner">มาจากทริป ' + esc(v.trip) + ' ตรวจแล้วกดบันทึกได้เลย เรื่องหารกันคิดไว้ในทริปแล้ว จึงไม่ต้องใส่ยอดจ่ายคืนซ้ำ</div>' : '') +
      (src ? '<a class="banner" style="display:block;text-decoration:none" href="#trip/' + esc(src.trip.id) + '">มาจากทริป ' + esc(src.trip.name) + ' ถ้าแก้ที่ทริป รายการนี้จะเปลี่ยนตาม แตะเพื่อไปที่ทริป</a>' : '') +
      '<label>จำนวนเงิน</label>' +
      '<input id="amt" class="amount" inputmode="none" autocomplete="off" value="' + esc(startVal) + '" placeholder="0.00">' +
      '<div class="preview muted" id="pv"></div>' +
      '<label class="chk-line"><input type="checkbox" id="pend"' + (t && L.isPending(t) ? ' checked' : '') + '> <span>รอยอดจริง <span class="muted small">ยอดตอนนี้เป็นตัวเลขประมาณ เช่น MRT ที่แจ้งตัดแค่ 1 บาท</span></span></label>' +
      '<label>หมวดหมู่</label><select id="cat" hidden><option value="">— ไม่ระบุ —</option>' + cats.map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (c.id === v.category_id ? ' selected' : '') + '>' + esc(c.name) + '</option>';
      }).join('') + '</select>' + '<div class="cattiles">' + cats.map(function (c) {
        return '<button type="button" data-cat="' + esc(c.id) + '" class="' + (c.id === v.category_id ? 'on' : '') + '"><span>' + catEmoji(c.name) + '</span>' + esc(String(c.name).replace(/\s*\(.*\)/, '')) + '</button>';
      }).join('') + '</div>' +
      '<label>รายการ</label><input id="desc" value="' + esc(v.description) + '" placeholder="เช่น ข้าวเย็น, Grab" autocomplete="off">' +
      '<label>วันที่</label><input id="date" type="date" value="' + esc(v.date) + '">' +
      '<div' + (friend ? ' hidden' : '') + '><label>จ่ายผ่าน</label><select id="ch"><option value="">— เลือก —</option>' + activeChannels().map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (c.id === v.channel_id ? ' selected' : '') + '>' + esc(chLabel(c)) + '</option>';
      }).join('') + '</select></div>' +
      '<div id="spw" hidden><label>ผ่อนชำระ (เดือน)</label><div class="seg" id="sp_seg">' + [1, 2, 3, 4, 5].map(function (k) {
        return '<button type="button" data-n="' + k + '" class="' + (Math.max(1, Number(v.installments) || 1) === k ? 'on' : '') + '">' + k + '</button>';
      }).join('') + '</div><div class="muted small" id="sp_each" style="margin-top:4px"></div>' +
      '<label>รอบจ่าย <span class="muted small">ไม่บังคับ เลือกทีหลังได้</span></label><input id="sp_cycle" type="date" value="' + esc(/^\d{4}-\d{2}-\d{2}$/.test(String(v.pay_cycle || '')) ? v.pay_cycle : '') + '"></div>' +
      '<div id="bcw" hidden><label>รอบบิล</label><select id="bc"></select>' +
      '<div class="muted small" style="margin-top:4px">ปกติคิดจากวันตัดรอบโดยประมาณ ถ้าบิลจริงตัดต่างไป เลือกรอบเองได้</div></div>' +
      '<label id="pbl">คนจ่ายเงิน</label><div class="seg" id="pb"' + (friend ? ' hidden' : '') + '><button type="button" data-v="A" class="' + (v.paid_by === 'A' ? 'on' : '') + '">' + esc(n.A) + '</button>' +
      '<button type="button" data-v="B" class="' + (v.paid_by === 'B' ? 'on' : '') + '">' + esc(n.B) + '</button></div>' +
      '<div class="muted small" id="pbh" style="margin-top:6px"></div>' +
      '<div id="rpw" hidden><label id="rpl">จำนวนที่ต้องจ่ายคืน</label>' +
      '<input id="rp" class="amount" inputmode="none" autocomplete="off" placeholder="0.00" value="' + (t && L.repayOf(t) > 0 ? L.repayOf(t).toFixed(2) : '') + '">' +
      '<div class="preview muted" id="rpv"></div></div>' +
      '<label>หมายเหตุ</label><input id="note" value="' + esc(v.note) + '">' +
      '<p></p><button class="btn" id="save">บันทึก</button>' +
      (t ? '<p></p><button class="btn danger" id="del">ลบรายการนี้</button>' : '') + nav('add') +
      keypadHtml();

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
      // after a good "=" the key turns into "done"; any other key turns it back
      setDone((el === amt ? $('#pv') : $('#rpv')).className.indexOf('err') < 0);
    }
    function setDone(on) {
      var b = $('#kp [data-k="="]');
      if (!b) return;
      b.classList.toggle('done', on); b.textContent = on ? 'done' : '=';
      b.setAttribute('aria-label', on ? 'เสร็จ ปิดแป้น' : 'เท่ากับ');
    }
    [amt, rp].forEach(function (el) {
      el.oninput = function () { if (el.value.indexOf('=') >= 0) equals(el); else { setDone(false); previewBox(el); } };
      el.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); equals(el); } };
      el.addEventListener('focus', function () { cur = el; setDone(false); previewBox(el); kpShow(true); });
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
        if (k === '=') {
          if (b.classList.contains('done')) { setDone(false); el.blur(); return; }
          equals(el); return;
        }
        setDone(false);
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
      if (friend) { $('#pbh').textContent = payerName(v.paid_by) + ' จ่ายในทริป'; $('#rpw').hidden = true; return; }
      var c = chById()[$('#ch').value], h = $('#pbh'), card = isCardCh(c), other = paidBy === 'A' ? 'B' : 'A';
      $('#pbl').textContent = card ? 'คนรูดบัตร' : 'คนจ่ายเงิน';
      h.textContent = card && paidBy ? n[paidBy] + ' ชำระยอดนี้เองในบิล ' + chLabel(c) : '';
      $('#rpw').hidden = !c || card || c.kind === 'spaylater' || !paidBy;
      if (paidBy) $('#rpl').textContent = 'จำนวนที่ ' + n[other] + ' ต้องจ่ายคืน ' + n[paidBy];
    }
    // Spaylater: pick 1-5 monthly instalments and write the pay cycle yourself
    var spN = Math.max(1, Number(v.installments) || 1);
    function spayInfo() {
      var c = chById()[$('#ch').value], on = !!c && c.kind === 'spaylater';
      $('#spw').hidden = !on;
      if (!on) return;
      var a = 0; try { a = C.evaluate(clean(amt)); } catch (e) {}
      var k = spN;
      $('#sp_each').textContent = a > 0 ? 'งวดละ ~' + money(L.installmentOf(a, k)) + ' บาท x ' + k + ' งวด' : '';
    }
    $$('#sp_seg button').forEach(function (b) { b.onclick = function () { spN = Number(b.dataset.n); $$('#sp_seg button').forEach(function (x) { x.classList.toggle('on', x === b); }); spayInfo(); }; });
    $('#ch').addEventListener('change', spayInfo); amt.addEventListener('input', spayInfo); spayInfo();
    $('#ch').addEventListener('change', payerHint); payerHint();
    // billing cycle: auto from the cut day, or moved one cycle back/forward (real cut dates vary by a day or two)
    var bcPick = t && isMoved(t) ? t.billing_cycle : '';
    function fillCycle() {
      var c = chById()[$('#ch').value], date = $('#date').value, card = isCardCh(c);
      $('#bcw').hidden = !card || !/^\d{4}-\d{2}-\d{2}$/.test(date);
      if ($('#bcw').hidden) return;
      var auto = L.billingCycle(date, c), opts = [L.shiftCycle(auto, -1), L.shiftCycle(auto, 1)];
      if (bcPick && bcPick !== auto && opts.indexOf(bcPick) < 0) opts.push(bcPick);
      if (bcPick === auto) bcPick = '';
      $('#bc').innerHTML = '<option value="">อัตโนมัติ: ' + esc(cycleName(auto)) + '</option>' + opts.map(function (x) {
        return '<option value="' + x + '"' + (x === bcPick ? ' selected' : '') + '>ย้ายไป ' + esc(cycleName(x)) + '</option>';
      }).join('');
    }
    $('#bc').onchange = function () { bcPick = this.value; };
    $('#ch').addEventListener('change', fillCycle); $('#date').addEventListener('change', fillCycle); fillCycle();
    // pending amount: MRT taps only show a 1 baht hold; keep an estimate until the statement shows the real fare
    var pendTouched = !!t, wasPending = !!(t && L.isPending(t)), amt0 = amt.value;
    function estimate() { return L.estimateFor(txs(), $('#desc').value, $('#ch').value); }
    function pendHint() {
      var e = $('#pend').checked ? estimate() : null;
      amt.placeholder = e ? '~' + e.toFixed(2) + ' (ยอดประมาณ)' : '0.00';
    }
    $('#pend').onchange = function () { pendTouched = true; pendHint(); };
    $('#desc').addEventListener('input', function () {
      if (!pendTouched) $('#pend').checked = /^mrt\b/i.test(this.value.trim()) && isCardCh(chById()[$('#ch').value]);
      pendHint();
    });
    $('#ch').addEventListener('change', function () {
      if (!pendTouched) $('#pend').checked = /^mrt\b/i.test($('#desc').value.trim()) && isCardCh(chById()[this.value]);
      pendHint();
    });
    // editing a pending item: typing the real amount clears the flag (tick it again if it is still a guess)
    amt.addEventListener('input', function () { if (wasPending && amt.value !== amt0) { $('#pend').checked = false; wasPending = false; } });
    pendHint();
    // tapping the chosen tile again clears the category
    $$('[data-cat]').forEach(function (b) {
      b.onclick = function () {
        var on = !b.classList.contains('on');
        $$('[data-cat]').forEach(function (x) { x.classList.toggle('on', on && x === b); });
        $('#cat').value = on ? b.dataset.cat : ''; $('#cat').dispatchEvent(new Event('change'));
      };
    });
    $('#cat').onchange = function () { if (!$('#ch').value && lastCh[this.value]) { $('#ch').value = lastCh[this.value]; payerHint(); } };
    $$('#pb button').forEach(function (b) { b.onclick = function () { paidBy = b.dataset.v; $$('#pb button').forEach(function (x) { x.classList.toggle('on', x === b); }); payerHint(); }; });
    $('#save').onclick = function () {
      var amount = preview(), typed = clean(amt), expr = '';
      if (isExpr(typed)) expr = typed;
      else if (lastExpr && amount !== null) { try { if (C.evaluate(lastExpr) === amount) expr = lastExpr; } catch (e) {} }
      var pend = $('#pend').checked;
      if (amount === null && pend && !typed) {
        amount = estimate();
        if (amount === null) return toast('ใส่ยอดประมาณไว้ก่อน เช่น 22');
      }
      if (amount === null) return toast('จำนวนเงินไม่ถูกต้อง');
      var desc = $('#desc').value.trim(), date = $('#date').value, ch = $('#ch').value;
      if (!desc) return toast('ใส่ชื่อรายการ');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return toast('เลือกวันที่');
      if (!ch && !friend) return toast('เลือกว่าจ่ายผ่านอะไร');
      var card = isCardCh(chById()[ch]), spay = (chById()[ch] || {}).kind === 'spaylater';
      if (!paidBy) return toast(card ? 'เลือกคนรูดบัตร' : 'เลือกคนจ่ายเงิน');
      var repay = 0;
      if (!card && !spay && !friend) {
        try { repay = evalBox(rp); } catch (e) { repay = NaN; }
        if (!isFinite(repay) || repay < 0) return toast('จำนวนที่ต้องจ่ายคืนไม่ถูกต้อง');
        repay = Math.round(repay * 100) / 100;
        if (repay > Math.abs(amount)) return toast('จำนวนที่ต้องจ่ายคืนต้องไม่เกินยอดรายการ');
      }
      var data = { date: date, description: desc, amount: amount, amount_expr: expr,
        category_id: $('#cat').value, channel_id: ch, paid_by: paidBy,
        split_a_pct: friend ? '' : card || spay ? (paidBy === 'A' ? 100 : 0) : L.splitFromRepay(paidBy, Math.abs(amount), repay), note: $('#note').value.trim(),
        billing_cycle: card ? $('#bc').value : '', amount_pending: pend ? true : '' };
      var chRow = chById()[ch];
      data.installments = chRow && chRow.kind === 'spaylater' ? spN : '';
      data.pay_cycle = chRow && chRow.kind === 'spaylater' ? $('#sp_cycle').value : '';
      if ($('#cat').value && ch) { lastCh[$('#cat').value] = ch; LS.set('kt_lastch', lastCh); }
      enqueue({ op: t ? 'tx_update' : 'tx_add', id: t ? t.id : v.tx_id || newId('tx_'), data: data });
      if (S.afterSave) { S.afterSave(); S.afterSave = null; }
      S.prefill = null;
      toast(t ? 'แก้ไขแล้ว' : 'บันทึกแล้ว');
      S.month = L.ym(date);
      location.hash = t ? '#list' : v.back || '#home';
    };
    if ($('#del')) $('#del').onclick = function () {
      if (!confirm('ลบ "' + t.description + '" ' + money(t.amount) + ' บาท?')) return;
      enqueue({ op: 'tx_delete', id: t.id, data: {} });
      toast('ลบแล้ว'); location.hash = '#list';
    };
    if (!t && !v.trip) setTimeout(function () { amt.focus(); }, 50);
  }

  // ---- undo a recorded transfer (card payment or repay)
  function undoSettle(sid, ask) {
    var st = (S.data.settlements || []).filter(function (x) { return x.id === sid; })[0];
    if (!st) return;
    var n = names();
    if (ask && !confirm('ยกเลิกรายการ ' + (n[st.from] || st.from) + ' โอน ' + money(st.amount) + ' บาท (' + dayLabel(st.date) + ')?')) return;
    S.undone[sid] = Object.assign({}, st);
    enqueue({ op: 'settle_delete', id: sid, data: {} });
    render();
    toast('ยกเลิกรายการโอนแล้ว');
  }
  function addSettle(data, msg) {
    var sid = newId('st_');
    enqueue({ op: 'settle_add', id: sid, data: data });
    render();
    toast(msg, 0, { label: 'เลิกทำ', fn: function () { undoSettle(sid, false); } });
  }
  function moveTx(id, to) {
    var t = txs().filter(function (x) { return x.id === id; })[0];
    if (!t || !L.isCycle(to)) return;
    var from = t.billing_cycle;
    enqueue({ op: 'tx_update', id: id, data: { billing_cycle: to } });
    render();
    toast('ย้าย "' + t.description + '" ไปบิล ' + cyc(to) + ' แล้ว', 0, { label: 'เลิกทำ', fn: function () {
      enqueue({ op: 'tx_update', id: id, data: { billing_cycle: from } }); render(); toast('ย้ายกลับบิล ' + cyc(from) + ' แล้ว');
    } });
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
    var prevL = L.shiftCycle(label, -1), nextL = L.shiftCycle(label, 1);
    function billItems(c) {
      var cut = Number(c.cycle_start_day) || 0;
      var rows = txs().filter(function (t) { return t.channel_id === c.id && t.billing_cycle === label; })
        .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
      return rows.map(function (t) {
        var d = Number(String(t.date).slice(8, 10)), near = cut && Math.abs(d - cut) <= 2;
        return '<div class="item mv"><div class="grow"><div>' + esc(t.description) + tripTag(t) + (t._pending ? ' <span class="pill">รอส่ง</span>' : '') + (L.isPending(t) ? ' <span class="pill warn">รอยอดจริง</span>' : '') + '</div>' +
          '<div class="muted small">' + dayLabel(t.date) + (t.paid_by ? ' · ' + esc(n[t.paid_by]) + ' รูด' : '') +
          (isMoved(t) ? ' · <span class="pill">ย้ายมาจาก ' + esc(cyc(autoCycle(t))) + '</span>' : near ? ' · <span class="pill warn">ใกล้วันตัดรอบ</span>' : '') + '</div></div>' +
          '<div class="mvr"><div class="num">' + (L.isPending(t) ? '~' : '') + money(t.amount) + '</div><div class="mvb">' +
          '<button type="button" data-mv="' + esc(t.id) + '" data-to="' + prevL + '" aria-label="ย้ายไปบิล ' + cyc(prevL) + '">‹ ' + cyc(prevL) + '</button>' +
          '<button type="button" data-mv="' + esc(t.id) + '" data-to="' + nextL + '" aria-label="ย้ายไปบิล ' + cyc(nextL) + '">' + cyc(nextL) + ' ›</button></div></div></div>';
      }).join('');
    }
    function paidLines(b) {
      var ps = settlements.filter(function (s) { return s.kind === 'card_payment' && s.cycle_or_ref === b.ref; });
      if (!ps.length) return '';
      return '<div class="paid">' + ps.map(function (s) {
        return '<div class="row between small"><span>' + esc(n[s.from] || s.from) + ' โอนแล้ว ' + money(s.amount) + ' <span class="muted">· ' + dayLabel(s.date) + '</span></span>' +
          '<button type="button" class="undo" data-undo="' + esc(s.id) + '">ยกเลิก</button></div>';
      }).join('') + '</div>';
    }
    app.innerHTML = header('บัตรเครดิต', '', 'due') +
      (tiles.length ? '<div class="row between"><h2>บัตรของเรา</h2><a href="#channels" class="small">จัดการบัตร ›</a></div><div class="cards hscroll">' + tiles.map(cardTile).join('') + '</div>' +
        '<p class="muted small">ยอดใช้ไปคิดจากรายการที่บันทึกในแอปและยังไม่ถึงกำหนดจ่าย เป็นตัวเลขโดยประมาณ</p>' : '') +
      '<div class="row"><button class="btn ghost small" id="pm">‹</button><div class="grow" style="text-align:center"><b>บิลรอบ ' + L.monthName(S.dueYm) + '</b><div class="muted small">ปัดซ้าย-ขวาเพื่อเปลี่ยนเดือน</div></div><button class="btn ghost small" id="nm">›</button></div>' +
      '<div id="mview" class="swipe">' +
      (Object.keys(byAcc).length ? '<div class="card"><h2 class="h0">สรุปยอดโอนเข้าบัญชีจ่ายบัตร</h2>' + Object.keys(byAcc).map(function (k) {
        var x = byAcc[k];
        return '<div style="margin:8px 0"><b>' + esc(k) + '</b><div class="row between"><span>' + esc(n.A) + ' โอนอีก</span><span class="num">' + money(x.a) + '</span></div>' +
          '<div class="row between"><span>' + esc(n.B) + ' โอนอีก</span><span class="num">' + money(x.b) + '</span></div>' +
          (x.unknown ? '<div class="row between warn"><span class="pill warn">ยังไม่ระบุคนจ่ายเงิน</span><span class="num">' + money(x.unknown) + '</span></div>' : '') + '</div>';
      }).join('') + '</div>' : '<p class="muted">ไม่มีบิลบัตรในรอบนี้</p>') +
      bills.map(function (x) {
        var b = x.bill;
        var late = b.due < today() && L.isCycle(label) && L.ymOfCycle(label) >= trackFrom() && b.leftA + b.leftB + b.unknown >= 0.01;
        return '<div class="card"><div class="row between"><b>' + esc(chLabel(x.ch)) + (late ? ' <span class="pill warn">เลยกำหนด</span>' : '') + '</b><span class="num">' + money(b.total) + '</span></div>' +
          '<div class="muted small">ครบกำหนด ' + dayLabel(b.due) + ' · ' + b.count + ' รายการ · โอนเข้า ' + esc(x.ch.pay_to_bank) + ' ' + esc(x.ch.pay_to_account) + '</div>' +
          '<div class="row between" style="margin-top:8px"><span>' + esc(n.A) + ': ' + money(b.a) + (b.paidA ? ' (โอนแล้ว ' + money(b.paidA) + ')' : '') + '</span>' +
          (b.leftA > 0 ? '<button class="btn small" data-pay="A" data-ref="' + esc(b.ref) + '" data-amt="' + b.leftA + '">' + esc(n.A) + ' โอนแล้ว</button>' : (b.a > 0 ? '<span class="pill a">ครบ</span>' : '')) + '</div>' +
          '<div class="row between" style="margin-top:6px"><span>' + esc(n.B) + ': ' + money(b.b) + (b.paidB ? ' (โอนแล้ว ' + money(b.paidB) + ')' : '') + '</span>' +
          (b.leftB > 0 ? '<button class="btn small" data-pay="B" data-ref="' + esc(b.ref) + '" data-amt="' + b.leftB + '">' + esc(n.B) + ' โอนแล้ว</button>' : (b.b > 0 ? '<span class="pill b">ครบ</span>' : '')) + '</div>' +
          paidLines(b) +
          (b.unknown ? '<div class="banner">ยังไม่ระบุคนจ่ายเงิน ' + money(b.unknown) + ' บาท ไปเติมที่หน้ารายการ</div>' : '') +
          (b.pending ? '<div class="banner">มี ' + b.pending + ' รายการที่ยังเป็นยอดประมาณ (รอยอดจริง) ยอดบิลนี้อาจยังไม่ตรง เช็กกับบิลจริงก่อนโอน</div>' : '') +
          '<details class="billitems" data-ref="' + esc(b.ref) + '"' + (S.openBills[b.ref] ? ' open' : '') + '><summary>รายการในบิลนี้ (' + b.count + ') · ย้ายไปบิลอื่น</summary>' +
          '<p class="muted small">วันตัดรอบที่ตั้งไว้เป็นค่าประมาณ ถ้าบิลจริงตัดต่างไป กด ‹ หรือ › เพื่อย้ายรายการไปบิลก่อนหน้าหรือบิลถัดไป</p>' +
          '<div class="list">' + billItems(x.ch) + '</div></details></div>';
      }).join('') + '</div>' +
      (debts.length ? '<h2>ผ่อนกับบัตร/สินเชื่อ</h2>' + debts.map(function (d) {
        var st = L.debtStats(d, S.data.installments || []);
        return '<a class="card row between plain" href="#debt/' + esc(d.id) + '"><span>' + esc(d.name) + '<div class="muted small">เดือนละ ' + money(d.monthly_payment) +
          (d.total_installments ? ' · จ่ายแล้ว ' + st.count + '/' + esc(d.total_installments) + ' งวด' : '') + '</div></span><span class="num">คงเหลือ ' + money(st.remaining) + '</span></a>';
      }).join('') : '') + nav('due');
    var dym = S.dueYm;
    function setMonth(m) { S.swipeIn = m > dym ? 1 : m < dym ? -1 : 0; S.dueYm = m; render(); }
    $('#pm').onclick = function () { setMonth(L.addMonths(dym, -1)); };
    $('#nm').onclick = function () { setMonth(L.addMonths(dym, 1)); };
    monthSwipe($('#mview'), dym, setMonth);
    $$('[data-pay]').forEach(function (b) {
      b.onclick = function () {
        var who = b.dataset.pay, amt = Number(b.dataset.amt);
        if (!confirm(names()[who] + ' โอน ' + money(amt) + ' บาท เข้าบัญชีจ่ายบัตรแล้ว?')) return;
        addSettle({ date: today(), from: who, to: 'card', amount: amt, kind: 'card_payment', cycle_or_ref: b.dataset.ref, note: '' }, 'บันทึกการโอนแล้ว');
      };
    });
    $$('[data-undo]').forEach(function (b) { b.onclick = function () { undoSettle(b.dataset.undo, true); }; });
    $$('details.billitems').forEach(function (d) { d.addEventListener('toggle', function () { S.openBills[d.dataset.ref] = d.open; }); });
    $$('[data-mv]').forEach(function (b) { b.onclick = function () { moveTx(b.dataset.mv, b.dataset.to); }; });
  }

  // ---- who owes whom (non-card channels), both directions, netted
  function renderSettle(app) {
    var n = names(), o = L.oweDetail(txs(), chById(), S.data.settlements || []), chs = chById();
    var debtor = o.net > 0 ? 'A' : 'B', creditor = debtor === 'A' ? 'B' : 'A', amt = Math.abs(o.net);
    function line(label, v, cls) { return '<div class="row between' + (cls ? ' ' + cls : '') + '" style="margin:6px 0"><span>' + label + '</span><span class="num">' + v + '</span></div>'; }
    function items(list, who) {
      var rows = list.slice().sort(function (a, b) { return a.t.date < b.t.date ? 1 : a.t.date > b.t.date ? -1 : 0; });
      return rows.slice(0, 80).map(function (x) {
        return '<div class="item" data-id="' + esc(x.t.id) + '"><div class="grow"><div>' + esc(x.t.description) + tripTag(x.t) + '</div><div class="muted small">' + esc(dayLabel(x.t.date)) + ' · ' + esc(chLabel(chs[x.t.channel_id])) +
          (who ? ' · ' + esc(n[x.t.paid_by]) + ' จ่าย ' : ' · ยอด ') + money(x.t.amount) + '</div></div><div class="num">' + money(x.back) + '</div></div>';
      }).join('') + (rows.length > 80 ? '<p class="muted small">แสดง 80 รายการล่าสุด ดูทั้งหมดที่แท็ปรายการ</p>' : '');
    }
    var hist = o.repays.slice().sort(function (a, b) { return String(a.date) < String(b.date) ? 1 : String(a.date) > String(b.date) ? -1 : 0; }).slice(0, 30);
    var om = L.oweMonths(txs(), chs, S.data.settlements || []), nowYm = today().slice(0, 7);
    function dirOf(v) { return v > 0 ? ['A', 'B'] : ['B', 'A']; }
    var late = om.months.filter(function (m) { return m.ym < nowYm && Math.abs(m.left) >= 0.01; });
    var cur = om.months.filter(function (m) { return m.ym >= nowYm && Math.abs(m.left) >= 0.01; });
    var monthsHtml = (late.length ? '<h2>ค้างจากเดือนก่อน</h2>' + late.map(function (m) {
      var w = dirOf(m.left), left = Math.abs(m.left), full = Math.abs(m.net), cut = L.r2(full - left);
      return '<div class="card ppm"><div class="row between"><b>' + L.monthName(m.ym) + '</b><span class="pill warn">ยังไม่ชำระ</span></div>' +
        '<div class="row between" style="margin-top:6px"><span>' + esc(n[w[0]]) + ' ต้องโอนให้ ' + esc(n[w[1]]) + '</span><b class="num lead">' + money(left) + '</b></div>' +
        (cut >= 0.01 ? '<div class="muted small">ยอดของเดือน ' + money(full) + ' · โอนหรือหักลบแล้ว ' + money(cut) + '</div>' : '') +
        '<p style="margin:10px 0 0"><button class="btn small" data-ppm="' + m.ym + '" data-from="' + w[0] + '" data-amt="' + left + '">บันทึกว่าโอนยอด ' + L.monthName(m.ym) + ' แล้ว</button></p>' +
        '<details style="margin-top:10px"><summary>รายการในเดือนนี้ (' + m.items.length + ')</summary><div class="list">' + items(m.items, true) + '</div></details></div>';
    }).join('') : '') + cur.map(function (m) {
      var w = dirOf(m.left);
      return '<div class="card row between"><span><b>' + L.monthName(m.ym) + '</b><div class="muted small">' + (m.ym === nowYm ? 'เดือนนี้ ยังไม่ปิดยอด' : 'ยังไม่ถึงเดือน') + ' · ' + esc(n[w[0]]) + ' ต้องโอนให้ ' + esc(n[w[1]]) + '</div></span><span class="num">' + money(Math.abs(m.left)) + '</span></div>';
    }).join('');
    var gross = o.bOwesA - o.sentBA, gross2 = o.aOwesB - o.sentAB;
    app.innerHTML = header('PromptPay', '', 'settle') +
      '<div class="card">' +
      (amt < 0.01 ? '<div class="big">ไม่มีใครค้างใคร</div>' :
        '<div class="muted">หักลบสองฝั่งแล้ว ' + esc(n[debtor]) + ' ต้องโอนให้ ' + esc(n[creditor]) + '</div><div class="big num">' + money(amt) + '</div>' +
        '<p></p><button class="btn" id="repay" data-from="' + debtor + '">บันทึกว่า ' + esc(n[debtor]) + ' โอนให้ ' + esc(n[creditor]) + ' แล้ว</button>') +
      '<p style="margin:10px 0 0"><button class="btn ghost small" id="repay2" data-from="' + (amt < 0.01 ? 'A' : creditor) + '">บันทึกการโอนอีกทาง (' + esc(n[amt < 0.01 ? 'A' : creditor]) + ' → ' + esc(n[amt < 0.01 ? 'B' : debtor]) + ')</button></p>' +
      (o.skipped ? '<div class="banner">มี ' + o.skipped + ' รายการที่ยังไม่ระบุคนจ่ายเงิน จึงยังไม่นับ</div>' : '') + '</div>' + monthsHtml +
      '<div class="card"><h2 class="h0">ที่มาของยอด</h2>' +
      line(esc(n.B) + ' ต้องคืน ' + esc(n.A) + ' <span class="muted small">(' + o.itemsBOwesA.length + ' รายการที่ ' + esc(n.A) + ' จ่าย)</span>', money(o.bOwesA)) +
      (o.sentBA ? line('<span class="muted">' + esc(n.B) + ' โอนคืนแล้ว</span>', '−' + money(o.sentBA), 'muted') : '') +
      line(esc(n.A) + ' ต้องคืน ' + esc(n.B) + ' <span class="muted small">(' + o.itemsAOwesB.length + ' รายการที่ ' + esc(n.B) + ' จ่าย)</span>', money(o.aOwesB)) +
      (o.sentAB ? line('<span class="muted">' + esc(n.A) + ' โอนคืนแล้ว</span>', '−' + money(o.sentAB), 'muted') : '') +
      '<div class="sep"></div>' +
      line('<b>หักลบกัน</b> <span class="muted small">' + money(gross) + ' − ' + money(gross2) + '</span>', amt < 0.01 ? '0.00' : '<b>' + esc(n[debtor]) + ' โอน ' + money(amt) + '</b>') +
      '<p class="muted small" style="margin-bottom:0">ทั้งสองคนต่างมียอดต้องคืนกัน แอปจึงเอามาหักลบกันให้ก่อน แล้วเหลือโอนทางเดียว ไม่ต้องโอนไปกลับ (นับเฉพาะรายการที่ไม่ใช่บัตรเครดิต)</p></div>' +
      (o.itemsBOwesA.length ? '<details class="card"><summary>รายการที่ ' + esc(n.A) + ' จ่าย · ' + esc(n.B) + ' ต้องคืน (' + o.itemsBOwesA.length + ')</summary><div class="list">' + items(o.itemsBOwesA) + '</div></details>' : '') +
      (o.itemsAOwesB.length ? '<details class="card"><summary>รายการที่ ' + esc(n.B) + ' จ่าย · ' + esc(n.A) + ' ต้องคืน (' + o.itemsAOwesB.length + ')</summary><div class="list">' + items(o.itemsAOwesB) + '</div></details>' : '') +
      (hist.length ? '<h2>ประวัติการโอนคืน</h2><div class="card list">' + hist.map(function (s) {
        return '<div class="item static"><div class="grow">' + esc(n[s.from] || s.from) + ' → ' + esc(n[s.to] || s.to) + '<div class="muted small">' + esc(dayLabel(s.date)) + (/^pp\|/.test(s.cycle_or_ref) ? ' · ยอด ' + L.monthName(String(s.cycle_or_ref).slice(3)) : '') + '</div></div><div class="num">' + money(s.amount) + '</div>' +
          '<button type="button" class="undo" data-undo="' + esc(s.id) + '">ยกเลิก</button></div>';
      }).join('') + '</div>' : '') + nav('settle');
    function ask(from, def, month) {
      var to = from === 'A' ? 'B' : 'A';
      var v = prompt('จำนวนที่ ' + n[from] + ' โอนให้ ' + n[to], def ? def.toFixed(2) : '');
      if (v === null) return;
      var x; try { x = C.evaluate(v); } catch (e) { return toast(e.message); }
      if (!(x > 0)) return toast('จำนวนเงินไม่ถูกต้อง');
      addSettle({ date: today(), from: from, to: to, amount: x, kind: 'repay', cycle_or_ref: month ? 'pp|' + month : '', note: '' }, 'บันทึก ' + n[from] + ' โอนให้ ' + n[to] + ' ' + money(x) + ' แล้ว');
    }
    if ($('#repay')) $('#repay').onclick = function () { ask(debtor, amt); };
    $$('[data-ppm]').forEach(function (b) { b.onclick = function () { ask(b.dataset.from, Number(b.dataset.amt), b.dataset.ppm); }; });
    $('#repay2').onclick = function () { ask(this.dataset.from, 0); };
    $$('[data-undo]').forEach(function (b) { b.onclick = function () { undoSettle(b.dataset.undo, true); }; });
    $$('details .item[data-id]').forEach(function (el) { el.onclick = function () { location.hash = '#edit/' + el.dataset.id; }; });
  }

  // ---- settings
  function renderSettings(app) {
    var n = names(), rec = (S.data.recurring || []).filter(function (r) { return r.active !== false && r.active !== 'FALSE'; }), chs = chById();
    var curTheme = LS.get('kt_theme', 'pink');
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
      '<h2 id="rec">รายการประจำ</h2><div class="card list">' + (rec.length ? rec.map(function (r) {
        return '<div class="item"><div class="grow">' + esc(r.description) + '<div class="muted small">ทุกวันที่ ' + esc(r.day_of_month) + ' · ' + esc(chLabel(chs[r.channel_id])) + ' · ครั้งถัดไป ' + esc(dayLabel(r.next_date)) + '</div></div>' +
          '<div><div class="num">' + money(r.amount) + '</div><button class="btn ghost small" data-stop="' + esc(r.id) + '">หยุด</button></div></div>';
      }).join('') : '<p class="muted">ยังไม่มี</p>') + '</div>' +
      '<details class="card"><summary>เพิ่มรายการประจำ</summary>' +
      '<label>รายการ</label><input id="r_desc"><label>จำนวนเงิน</label><input id="r_amt" inputmode="decimal">' +
      '<label>ทุกวันที่ (1-31)</label><input id="r_day" inputmode="numeric">' +
      '<label>ช่องทาง</label><select id="r_ch">' + activeChannels().map(function (c) { return '<option value="' + esc(c.id) + '">' + esc(chLabel(c)) + '</option>'; }).join('') + '</select>' +
      '<label>คนจ่ายเงิน</label><select id="r_pb"><option value="A">' + esc(n.A) + '</option><option value="B">' + esc(n.B) + '</option></select>' +
      '<p></p><button class="btn" id="r_add">เพิ่ม</button></details>' +
      '<details class="card"><summary>เปลี่ยน PIN</summary><label>PIN เดิม</label><input id="o_pin" type="password" inputmode="numeric">' +
      '<label>PIN ใหม่ (ตัวเลข 6 หลัก)</label><input id="n_pin" type="password" inputmode="numeric" maxlength="6"><label>ใส่ PIN ใหม่อีกครั้ง</label><input id="n_pin2" type="password" inputmode="numeric" maxlength="6">' +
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
      if (!/^\d{6}$/.test(p1)) return toast('PIN ต้องเป็นตัวเลข 6 หลัก');
      if (p1 !== p2) return toast('PIN ใหม่สองช่องไม่ตรงกัน');
      if (!navigator.onLine) return toast('ต้องต่อเน็ตก่อน');
      api('change_pin', { old_pin: o, new_pin: p1 }).then(function (r) {
        if (r.ok) { S.token = r.token; LS.set('kt_token', r.token); storeLocalVerifier(p1); toast('เปลี่ยน PIN แล้ว เครื่องอื่นต้องเข้าใหม่'); render(); }
        else toast(r.error === 'wrong_pin' ? 'PIN เดิมไม่ถูกต้อง' : (r.message || 'ไม่สำเร็จ'));
      }).catch(function () { toast('ไม่สำเร็จ'); });
    };
  }

  // ---- trips: expenses shared by any number of people, kept apart from the monthly totals and from who-owes-whom
  var TRIP_CATS = [['food', '🍜', 'อาหาร'], ['drink', '🧋', 'เครื่องดื่ม'], ['stay', '🏨', 'ที่พัก'], ['travel', '🚗', 'เดินทาง'], ['fuel', '⛽', 'น้ำมัน/ทางด่วน'],
    ['ticket', '🎟️', 'ตั๋ว/กิจกรรม'], ['gift', '🛍️', 'ของฝาก'], ['other', '📦', 'อื่นๆ']];
  var TRIP_ICONS = ['🏖️', '⛰️', '🏕️', '✈️', '🚗', '🏙️', '🎡', '🍜'];
  var ME_COLORS = ['--c1', '--c2', '--c4', '--c5', '--c8', '--c7', '--c3', '--c6'];
  function tripsReady() { return !!(S.data && S.data.trips); }   // older Apps Script does not send this list
  function tripById(id) { return ((S.data && S.data.trips) || []).filter(function (t) { return t.id === id; })[0]; }
  function tripItems(id) { return ((S.data && S.data.trip_items) || []).filter(function (i) { return i.trip_id === id; }); }
  function tripCat(id) { return TRIP_CATS.filter(function (c) { return c[0] === id; })[0] || TRIP_CATS[TRIP_CATS.length - 1]; }
  function whoIn(trip, id) {
    if (id === 'A' || id === 'B') return names()[id];
    var m = L.tripMembers(trip).filter(function (x) { return x.id === id; })[0];
    return m ? m.name : id;
  }
  function avatar(trip, id) {
    var i = L.tripMembers(trip).map(function (m) { return m.id; }).indexOf(id);
    return '<span class="ava" style="background:var(' + ME_COLORS[(i < 0 ? 0 : i) % ME_COLORS.length] + ')">' + esc(Array.from(String(whoIn(trip, id)).replace(/^[เแโใไ]/, ''))[0] || '?') + '</span>';
  }
  function tripDates(t) {
    if (!t.start_date) return 'ยังไม่ระบุวัน';
    return !t.end_date || t.end_date === t.start_date ? dayLabel(t.start_date) : dayLabel(t.start_date) + ' - ' + dayLabel(t.end_date);
  }
  function tripOn(t) { return t.status !== 'closed' && t.start_date && t.start_date <= today() && (t.end_date || t.start_date) >= today(); }
  function tripCard(t) {
    var s = L.tripStats(t, tripItems(t.id));
    return '<a class="card plain tripcard" href="#trip/' + esc(t.id) + '"><span class="ico big-ico">' + esc(t.icon || '✈️') + '</span><span class="grow"><b>' + esc(t.name) + '</b>' +
      (tripOn(t) ? ' <span class="pill a">กำลังเที่ยว</span>' : '') + '<div class="muted small">' + tripDates(t) + ' · ' + L.tripMembers(t).length + ' คน</div>' +
      '<div class="muted small">' + (s.transfers.length ? 'ยังต้องโอนกัน ' + s.transfers.length + ' รายการ' : s.count ? 'เคลียร์กันครบแล้ว' : 'ยังไม่มีรายจ่าย') + '</div></span>' +
      '<b class="num">' + money(s.total) + '</b></a>';
  }

  // A trip expense copied to the normal list keeps the trip item's id inside its own id, so the link needs no extra column.
  function tripTx(i) { var p = 'tx_' + i.id + '_'; return txs().filter(function (t) { return String(t.id).indexOf(p) === 0; })[0]; }
  /** The trip and trip item behind a normal entry, or null (also null once the trip or the item is deleted). */
  function tripOfTx(t) {
    var m = /^tx_(.+)_[^_]*$/.exec(String(t.id));
    var i = m && ((S.data && S.data.trip_items) || []).filter(function (x) { return x.id === m[1]; })[0], tr = i && tripById(i.trip_id);
    return tr ? { trip: tr, item: i } : null;
  }
  /** Small label naming the trip a normal entry came from: 'ทริปเชียงใหม่'. Empty for everything else. */
  function tripTag(t) { var s = tripOfTx(t); return s ? ' <span class="pill triptag">' + esc(/^ทริป/.test(s.trip.name) ? s.trip.name : 'ทริป' + s.trip.name) + '</span>' : ''; }
  function isUs(k) { return k === 'A' || k === 'B'; }
  /** Who a trip expense is recorded under in the normal list: us, or a friend by name. */
  function txPayer(t, k) { return isUs(k) ? k : 'F:' + whoIn(t, k); }
  /** 'พิม จ่าย · หารทุกคน · UOB ONE', the same line in the trip and in the normal list. */
  function tripItemInfo(t, i, chId) {
    var ids = Object.keys(L.tripShares(i)), c = chById()[chId || i.channel_id];
    return esc(whoIn(t, i.paid_by)) + ' จ่าย · ' + (i.shares ? 'แบ่งเอง ' + ids.length + ' คน' : ids.length === L.tripMembers(t).length ? 'หารทุกคน' : ids.length === 1 ? 'ของ ' + esc(whoIn(t, ids[0])) : 'หาร ' + ids.length + ' คน') + (c ? ' · ' + esc(chLabel(c)) : '');
  }
  /** After a trip expense is edited, carry only what changed over to its copy in the normal list. */
  function syncTx(t, was, now) {
    var x = tripTx(now), d = {};
    if (!x) return false;
    if (L.r2(Number(was.amount)) !== L.r2(Number(now.amount))) { d.amount = Number(now.amount); d.amount_expr = ''; d.amount_pending = ''; }
    if (was.date !== now.date) d.date = now.date;
    if (was.description !== now.description) d.description = now.description;
    if (was.category !== now.category) d.category_id = guessCat(now.category);
    if (was.paid_by !== now.paid_by || (was.channel_id || '') !== (now.channel_id || '')) {
      var spay = (chById()[now.channel_id] || {}).kind === 'spaylater';
      Object.assign(d, { paid_by: txPayer(t, now.paid_by), channel_id: now.channel_id || '', split_a_pct: now.paid_by === 'A' ? 100 : now.paid_by === 'B' ? 0 : '',
        date: now.date, billing_cycle: '', installments: spay ? x.installments || 1 : '', pay_cycle: spay ? x.pay_cycle || '' : '', installments_paid: spay ? x.installments_paid || '' : '' });
    }
    if (!Object.keys(d).length) return false;
    enqueue({ op: 'tx_update', id: x.id, data: d });
    return true;
  }
  function guessCat(tc) {
    var R = { food: /อาหาร/, drink: /ดื่ม|อาหาร/, stay: /เที่ยว|ที่พัก|โรงแรม/, travel: /เดินทาง/, fuel: /เดินทาง|น้ำมัน/, ticket: /เที่ยว|บันเทิง/, gift: /ช้อป|ของฝาก/ }[tc];
    var cs = (S.data.categories || []).filter(function (c) { return c.active !== false; });
    var hit = R && cs.filter(function (c) { return R.test(c.name); })[0] || cs.filter(function (c) { return /^อื่น/.test(c.name); })[0];
    return hit ? hit.id : '';
  }
  /** Opens the normal form filled in from a trip expense; saving it there adds it to the monthly list. */
  function copyToList(t, i) {
    if (tripTx(i)) return toast('รายการนี้อยู่ในรายการปกติแล้ว');
    var xid = newId('tx_' + i.id + '_');
    if (!isUs(i.paid_by)) {       // a friend paid: no channel, bill or pay-back to fill in, so add it right away
      enqueue({ op: 'tx_add', id: xid, data: { date: i.date, description: i.description, amount: Number(i.amount), amount_expr: '', category_id: guessCat(i.category),
        channel_id: '', paid_by: txPayer(t, i.paid_by), split_a_pct: '', note: 'ทริป ' + t.name } });
      render();
      return toast('เพิ่มในรายการปกติแล้ว', 0, { label: 'เลิกทำ', fn: function () { enqueue({ op: 'tx_delete', id: xid, data: {} }); render(); } });
    }
    S.afterSave = function () {   // the channel picked in the form is also the trip expense's channel
      var ch = $('#ch').value;
      if (ch !== (i.channel_id || '')) enqueue({ op: 'titem_update', id: i.id, data: { channel_id: ch } });
    };
    S.prefill = { tx_id: xid, trip: t.name, back: '#trip/' + t.id, date: i.date, description: i.description, amount_expr: Number(i.amount).toFixed(2),
      category_id: guessCat(i.category), channel_id: i.channel_id || '', paid_by: i.paid_by, note: 'ทริป ' + t.name };
    location.hash = '#add';
  }
  function copyBtn(i) {
    if (i.kind === 'transfer') return '';
    var x = tripTx(i);
    if (!x) return '<button type="button" class="tolist" data-copy-ti="' + esc(i.id) + '">+ เพิ่มในรายการปกติ</button>';
    var same = L.r2(Number(x.amount)) === L.r2(Number(i.amount));
    return '<button type="button" class="tolist ' + (same ? 'ok' : 'diff') + '" data-open-tx="' + esc(x.id) + '">' + (same ? '✓ อยู่ในรายการปกติ' : 'ยอดในรายการปกติเป็น ' + money(x.amount)) + '</button>';
  }

  function renderTrips(app) {
    var all = (S.data.trips || []).slice().sort(function (a, b) { return String(a.start_date) < String(b.start_date) ? 1 : -1; });
    var open = all.filter(function (t) { return t.status !== 'closed'; }), closed = all.filter(function (t) { return t.status === 'closed'; });
    app.innerHTML = header('ทริปเที่ยว') + (!tripsReady()
      ? '<div class="card empty"><div class="hero-emo">🧳</div><b>อีกขั้นเดียวก็ใช้ได้</b><p class="muted small">ต้องอัปเดต Apps Script ก่อน: วางโค้ด Code.gs ชุดใหม่ แล้วกด Deploy → Manage deployments → New version จากนั้นเปิดแอปใหม่</p></div>'
      : (open.length ? open.map(tripCard).join('') : '<div class="card empty"><div class="hero-emo">🏖️</div><b>ยังไม่มีทริป</b><p class="muted small">สร้างทริป ใส่ชื่อคนที่ไป แล้วจดว่าใครจ่ายอะไร แอปจะสรุปให้ว่าใครต้องโอนให้ใคร</p></div>') +
        '<p></p><button class="btn" id="t_new">+ สร้างทริป</button>' +
        (closed.length ? '<details class="card"><summary>ทริปที่ปิดแล้ว (' + closed.length + ')</summary>' + closed.map(tripCard).join('') + '</details>' : '') +
        '<p class="muted small">ค่าใช้จ่ายในทริปแยกจากยอดรายเดือน ถ้าอยากให้นับด้วย กด "เพิ่มในรายการปกติ" ใต้รายการนั้น</p>') + nav('trips');
    if ($('#t_new')) $('#t_new').onclick = function () { location.hash = '#tripedit/new'; };
  }

  /** Half-circle budget gauge; over budget turns red. */
  function gauge(spent, budget) {
    var pct = spent / budget * 100, len = Math.PI * 80, on = Math.min(1, spent / budget) * len;
    return '<svg class="gauge" viewBox="0 0 200 112" role="img" aria-label="ใช้ไป ' + pct.toFixed(0) + '% ของงบ">' +
      '<path d="M20 100 A80 80 0 0 1 180 100" fill="none" stroke="var(--line)" stroke-width="18" stroke-linecap="round"/>' +
      (on > 0 ? '<path d="M20 100 A80 80 0 0 1 180 100" fill="none" stroke="var(' + (pct > 100 ? '--bad' : '--c5') + ')" stroke-width="18" stroke-linecap="round" stroke-dasharray="' + on.toFixed(1) + ' 999"/>' : '') +
      '<text x="100" y="66" text-anchor="middle" class="pie-l">' + pct.toFixed(0) + '%</text><text x="100" y="90" text-anchor="middle" class="gauge-v">' + money(spent) + '</text></svg>';
  }

  function tripSummaryText(t, s) {
    var out = [(t.icon || '') + ' ' + t.name + ' (' + tripDates(t) + ')', 'รวม ' + money(s.total) + ' บาท', ''];
    L.tripMembers(t).forEach(function (m) { var p = s.per[m.id]; out.push(whoIn(t, m.id) + ': จ่ายไป ' + money(p.paid) + ' / ส่วนของตัวเอง ' + money(p.share)); });
    out.push('', s.transfers.length ? 'โอนกันตามนี้' : 'เคลียร์กันครบแล้ว');
    s.transfers.forEach(function (x) { out.push('• ' + whoIn(t, x.from) + ' โอนให้ ' + whoIn(t, x.to) + ' ' + money(x.amount) + ' บาท'); });
    return out.join('\n');
  }

  function renderTrip(app, id) {
    var t = tripById(id);
    if (!t) { location.hash = '#trips'; return; }
    var all = tripItems(id), s = L.tripStats(t, all), tab = S.tripTab || 'items', closed = t.status === 'closed';
    var exps = all.filter(function (i) { return i.kind !== 'transfer'; }).sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
    var moves = all.filter(function (i) { return i.kind === 'transfer'; });
    var days = L.tripDays(t.start_date, t.end_date || t.start_date), budget = Number(t.budget) || 0, mine = s.per[S.cfg.me];
    function stat(k, v) { return '<div><span class="muted small">' + k + '</span><b class="num">' + v + '</b></div>'; }
    var top = '<div class="card">' + (budget
      ? '<div class="gaugebox">' + gauge(s.total, budget) + '<div><span class="muted small">' + (s.total > budget ? 'เกินงบ' : 'ใช้ได้อีก') + '</span><b class="num lead' + (s.total > budget ? ' up' : '') + '">' + money(Math.abs(L.r2(budget - s.total))) + '</b><span class="muted small">จากงบ ' + money(budget) + '</span></div></div>'
      : '<div class="hero"><span class="muted">ใช้ไปทั้งทริป</span><b class="num total">' + money(s.total) + '</b></div>') +
      '<div class="stats">' + stat('รายการ', s.count) + (days ? stat('เฉลี่ยต่อวัน', money(s.total / days)) : '') + (mine ? stat('ส่วนของฉัน', money(mine.share)) : '') + '</div></div>';

    var last = '', cats = Object.keys(s.byCat).sort(function (a, b) { return s.byCat[b] - s.byCat[a]; });
    var itemsHtml = (cats.length ? '<div class="tiles">' + cats.map(function (k) {
        var c = tripCat(k);
        return '<div class="tile"><span class="ico">' + c[1] + '</span><span class="grow"><span class="small">' + c[2] + '</span><b class="num">' + money(s.byCat[k]) + '</b></span></div>';
      }).join('') + '</div>' : '') +
      (exps.length ? exps.map(function (i, n) {
        var head = '';
        if (i.date !== last) {
          var sum = exps.reduce(function (x, y) { return x + (y.date === i.date ? Number(y.amount) : 0); }, 0);
          head = (n ? '</div>' : '') + '<div class="card list daybox"><div class="daylabel row between"><span>' + esc(dayLabel(i.date)) + '</span><span class="daysum">รวม ' + money(sum) + ' บาท</span></div>';
          last = i.date;
        }
        return head + '<div class="item" data-ti="' + esc(i.id) + '"><span class="ico">' + tripCat(i.category)[1] + '</span><div class="grow"><div>' + esc(i.description) + (i._pending ? ' <span class="pill">รอส่ง</span>' : '') + '</div>' +
          '<div class="muted small">' + tripItemInfo(t, i) + '</div>' + copyBtn(i) + '</div><div class="num">' + money(i.amount) + '</div></div>';
      }).join('') + '</div>' : '<div class="card empty"><div class="hero-emo">🧾</div><p class="muted">ยังไม่มีรายจ่ายในทริปนี้</p></div>');

    var settleHtml = '<div class="card"><h2 class="h0">ใครต้องโอนให้ใคร</h2>' +
      (s.transfers.length ? s.transfers.map(function (x, n) {
        return '<div class="xfer">' + avatar(t, x.from) + '<div class="grow"><div>' + esc(whoIn(t, x.from)) + ' โอนให้ ' + esc(whoIn(t, x.to)) + '</div><b class="num lead">' + money(x.amount) + '</b></div>' +
          '<button class="btn small" data-x="' + n + '">โอนแล้ว</button></div>';
      }).join('') : '<p class="muted">' + (s.count ? '🎉 เคลียร์กันครบแล้ว ไม่มีใครค้างใคร' : 'เพิ่มรายจ่ายก่อน แล้วแอปจะคิดให้') + '</p>') +
      (s.count ? '<button class="btn ghost" id="t_copy" style="margin-top:12px">คัดลอกสรุปส่งให้เพื่อน</button>' : '') + '</div>' +
      '<div class="card"><h2 class="h0">สรุปรายคน</h2>' + L.tripMembers(t).map(function (m) {
        var p = s.per[m.id];
        return '<div class="xfer">' + avatar(t, m.id) + '<div class="grow"><div>' + esc(whoIn(t, m.id)) + '</div><div class="muted small">จ่ายไป ' + money(p.paid) + ' · ส่วนของตัวเอง ' + money(p.share) + '</div></div>' +
          '<div style="text-align:right"><div class="muted small">' + (p.net > 0 ? 'รอรับคืน' : p.net < 0 ? 'ต้องโอน' : 'ครบแล้ว') + '</div><b class="num ' + (p.net > 0 ? 'plus' : p.net < 0 ? 'up' : 'muted') + '">' + money(Math.abs(p.net)) + '</b></div></div>';
      }).join('') + '</div>' +
      (moves.length ? '<div class="card"><h2 class="h0">โอนกันแล้ว</h2><div class="list">' + moves.map(function (m) {
        return '<div class="item static"><div class="grow">' + esc(whoIn(t, m.paid_by)) + ' → ' + esc(whoIn(t, L.idList(m.among)[0])) + '<div class="muted small">' + esc(dayLabel(m.date)) + '</div></div><div class="num">' + money(m.amount) + '</div>' +
          (closed ? '' : '<button type="button" class="undo" data-xdel="' + esc(m.id) + '">ยกเลิก</button>') + '</div>';
      }).join('') + '</div></div>' : '') +
      '<button class="btn ghost" id="t_close">' + (closed ? 'เปิดทริปอีกครั้ง' : 'ปิดทริป') + '</button>';

    app.innerHTML = header((t.icon || '✈️') + ' ' + t.name, '<span class="row"><a href="#trips">‹ ทริป</a>' + (closed ? '' : '<a href="#tripedit/' + esc(id) + '">แก้ไข</a>') + '</span>') +
      '<p class="muted small tripmeta">' + tripDates(t) + ' · ' + L.tripMembers(t).map(function (m) { return esc(whoIn(t, m.id)); }).join(', ') + (closed ? ' · <span class="pill">ปิดแล้ว</span>' : '') + '</p>' + top +
      '<div class="seg"><button data-tt="items" class="' + (tab === 'items' ? 'on' : '') + '">รายจ่าย</button><button data-tt="settle" class="' + (tab === 'settle' ? 'on' : '') + '">คิดเงิน</button></div>' +
      (tab === 'items' ? itemsHtml + (closed ? '' : '<p></p><button class="btn" id="t_add">+ เพิ่มรายจ่ายในทริป</button>') : settleHtml) + nav('trips', closed ? '' : '#tripitem/' + id + '/new');
    $$('[data-tt]').forEach(function (b) { b.onclick = function () { S.tripTab = b.dataset.tt; render(); }; });
    if ($('#t_add')) $('#t_add').onclick = function () { location.hash = '#tripitem/' + id + '/new'; };
    if (!closed) $$('[data-ti]').forEach(function (el) { el.onclick = function () { location.hash = '#tripitem/' + id + '/' + el.dataset.ti; }; });
    $$('[data-copy-ti]').forEach(function (b) { b.onclick = function (e) { e.stopPropagation(); copyToList(t, exps.filter(function (i) { return i.id === b.dataset.copyTi; })[0]); }; });
    $$('[data-open-tx]').forEach(function (b) { b.onclick = function (e) { e.stopPropagation(); location.hash = '#edit/' + b.dataset.openTx; }; });
    if (closed) $$('[data-x]').forEach(function (b) { b.hidden = true; });
    $$('[data-x]').forEach(function (b) {
      b.onclick = function () {
        var x = s.transfers[Number(b.dataset.x)], xid = newId('ti_');
        enqueue({ op: 'titem_add', id: xid, data: { trip_id: id, kind: 'transfer', date: today(), description: 'โอนคืน', amount: x.amount, paid_by: x.from, among: x.to } });
        render();
        toast('บันทึกการโอนแล้ว', 0, { label: 'เลิกทำ', fn: function () { enqueue({ op: 'titem_delete', id: xid, data: {} }); render(); } });
      };
    });
    $$('[data-xdel]').forEach(function (b) { b.onclick = function () { if (confirm('ยกเลิกการโอนนี้?')) { enqueue({ op: 'titem_delete', id: b.dataset.xdel, data: {} }); render(); } }; });
    if ($('#t_copy')) $('#t_copy').onclick = function () {
      (navigator.clipboard ? navigator.clipboard.writeText(tripSummaryText(t, s)) : Promise.reject()).then(function () { toast('คัดลอกแล้ว วางในแชทได้เลย'); }, function () { toast('คัดลอกไม่ได้บนเครื่องนี้'); });
    };
    if ($('#t_close')) $('#t_close').onclick = function () {
      if (!closed && s.transfers.length && !confirm('ยังโอนกันไม่ครบ ปิดทริปเลยไหม?')) return;
      enqueue({ op: 'trip_update', id: id, data: { status: closed ? 'open' : 'closed' } });
      toast(closed ? 'เปิดทริปแล้ว' : 'ปิดทริปแล้ว'); render();
    };
  }

  function renderTripForm(app, id) {
    if (!tripsReady()) { location.hash = '#trips'; return; }
    var t = id !== 'new' ? tripById(id) : null;
    if (id !== 'new' && !t) { location.hash = '#trips'; return; }
    var v = t || { icon: TRIP_ICONS[0], start_date: today(), end_date: today() }, icon = v.icon || TRIP_ICONS[0];
    var members = t ? L.tripMembers(t).map(function (m) { return { id: m.id, name: m.name }; }) : [{ id: 'A' }, { id: 'B' }], used = {};
    if (t) tripItems(t.id).forEach(function (i) { used[i.paid_by] = 1; L.idList(i.among).forEach(function (k) { used[k] = 1; }); });
    app.innerHTML = header(t ? 'แก้ไขทริป' : 'สร้างทริป', '<a href="' + (t ? '#trip/' + esc(t.id) : '#trips') + '">‹ กลับ</a>') +
      '<div class="card"><label for="t_name">ชื่อทริป</label><input id="t_name" value="' + esc(v.name) + '" placeholder="เช่น เชียงใหม่ปีใหม่" autocomplete="off">' +
      '<label>ไอคอน</label><div class="iconpick">' + TRIP_ICONS.map(function (e) { return '<button type="button" data-ic="' + e + '" class="' + (e === icon ? 'on' : '') + '">' + e + '</button>'; }).join('') + '</div>' +
      '<div class="two"><div><label for="t_from">วันไป</label><input id="t_from" type="date" value="' + esc(v.start_date) + '"></div><div><label for="t_to">วันกลับ</label><input id="t_to" type="date" value="' + esc(v.end_date) + '"></div></div>' +
      '<label for="t_budget">งบทั้งทริป (ไม่บังคับ)</label><input id="t_budget" inputmode="decimal" value="' + esc(v.budget) + '" placeholder="เช่น 10000"></div>' +
      '<div class="card"><h2 class="h0">คนที่ไป</h2><div id="t_mem"></div>' +
      '<div class="row" style="margin-top:10px"><input id="t_new" placeholder="ชื่อเพื่อน" autocomplete="off" aria-label="ชื่อเพื่อน"><button type="button" class="btn small" id="t_addm" style="flex:none">เพิ่ม</button></div></div>' +
      '<p></p><button class="btn" id="t_save">บันทึก</button>' + (t ? '<p></p><button class="btn ghost" id="t_del">ลบทริปนี้</button>' : '') + nav('trips');
    function draw() {
      $('#t_mem').innerHTML = members.map(function (m, i) {
        return '<div class="xfer">' + avatar({ members: members }, m.id) + '<span class="grow">' + esc(whoIn({ members: members }, m.id)) + '</span>' +
          (used[m.id] ? '<span class="muted small">มีรายการแล้ว</span>' : '<button type="button" class="x" data-rm="' + i + '" aria-label="เอาออก">×</button>') + '</div>';
      }).join('') + ['A', 'B'].filter(function (k) { return !members.some(function (m) { return m.id === k; }); }).map(function (k) {
        return '<button type="button" class="btn ghost small" data-back="' + k + '" style="margin:8px 6px 0 0">+ ' + esc(names()[k]) + '</button>';
      }).join('');
      $$('[data-rm]').forEach(function (b) { b.onclick = function () { members.splice(Number(b.dataset.rm), 1); draw(); }; });
      $$('[data-back]').forEach(function (b) { b.onclick = function () { members.push({ id: b.dataset.back }); draw(); }; });
    }
    function addMember() {
      var nm = $('#t_new').value.trim();
      if (!nm) return true;
      if (members.some(function (m) { return whoIn({ members: members }, m.id) === nm; })) { toast('มีชื่อนี้แล้ว'); return false; }
      members.push({ id: newId('m'), name: nm }); $('#t_new').value = ''; draw(); return true;
    }
    draw();
    $$('[data-ic]').forEach(function (b) { b.onclick = function () { icon = b.dataset.ic; $$('[data-ic]').forEach(function (x) { x.classList.toggle('on', x === b); }); }; });
    $('#t_addm').onclick = addMember;
    $('#t_new').onkeydown = function (e) { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addMember(); } };
    $('#t_save').onclick = function () {
      var name = $('#t_name').value.trim(), a = $('#t_from').value, b = $('#t_to').value || a, bt = $('#t_budget').value.replace(/,/g, '').trim(), budget = '';
      if (!name) return toast('ใส่ชื่อทริป');
      if (!addMember()) return;           // a typed name that was not added yet still counts
      if (!members.length) return toast('เพิ่มคนที่ไปอย่างน้อย 1 คน');
      if (a && b < a) return toast('วันกลับต้องไม่ก่อนวันไป');
      if (bt) { try { budget = C.evaluate(bt); } catch (e) { return toast('งบไม่ถูกต้อง'); } if (budget < 0) return toast('งบต้องไม่ติดลบ'); }
      var tid = t ? t.id : newId('tr_');
      enqueue({ op: t ? 'trip_update' : 'trip_add', id: tid, data: { name: name, icon: icon, start_date: a, end_date: b, budget: budget, members: JSON.stringify(members) } });
      toast('บันทึกแล้ว'); if (!t) S.tripTab = 'items'; location.hash = '#trip/' + tid;
    };
    if (t) $('#t_del').onclick = function () {
      if (!confirm('ลบทริป "' + t.name + '" และรายจ่ายทั้งหมดในทริป?')) return;
      enqueue({ op: 'trip_update', id: t.id, data: { status: 'deleted' } }); toast('ลบแล้ว'); location.hash = '#trips';
    };
  }

  function renderTripItem(app, tid, id) {
    var t = tripById(tid);
    if (!t || t.status === 'closed') { location.hash = t ? '#trip/' + tid : '#trips'; return; }
    var it = id && id !== 'new' ? tripItems(tid).filter(function (x) { return x.id === id; })[0] : null;
    if (id !== 'new' && !it) { location.hash = '#trip/' + tid; return; }
    var mem = L.tripMembers(t).map(function (m) { return m.id; }), td = today();
    var inTrip = !t.start_date || (td >= t.start_date && td <= (t.end_date || t.start_date));
    var v = it || { date: inTrip ? td : t.start_date, category: 'food', paid_by: mem.indexOf(S.cfg.me) >= 0 ? S.cfg.me : mem[0], among: mem.join('|') };
    var cat = v.category || 'other', payer = v.paid_by, among = L.idList(v.among), custom = !!v.shares, sh0 = custom ? L.tripShares(v) : {};
    app.innerHTML = header(it ? 'แก้ไขรายจ่าย' : 'เพิ่มรายจ่าย', '<a href="#trip/' + esc(tid) + '">ยกเลิก</a>') +
      '<p class="muted small tripmeta">' + esc((t.icon || '') + ' ' + t.name) + '</p>' +
      '<label for="amt">จำนวนเงิน</label><input id="amt" class="amount" inputmode="none" autocomplete="off" placeholder="0.00" value="' + (it ? Number(it.amount).toFixed(2) : '') + '"><div class="preview muted" id="pv"></div>' +
      '<label>หมวด</label><div class="cattiles">' + TRIP_CATS.map(function (c) { return '<button type="button" data-tc="' + c[0] + '" class="' + (c[0] === cat ? 'on' : '') + '"><span>' + c[1] + '</span>' + c[2] + '</button>'; }).join('') + '</div>' +
      '<label for="desc">รายการ</label><input id="desc" value="' + esc(v.description) + '" placeholder="เว้นว่างได้ จะใช้ชื่อหมวด" autocomplete="off">' +
      '<label for="date">วันที่</label><input id="date" type="date" value="' + esc(v.date) + '">' +
      '<label>ใครจ่าย</label><div class="people">' + mem.map(function (k) { return '<button type="button" data-py="' + esc(k) + '" class="' + (k === payer ? 'on' : '') + '">' + avatar(t, k) + esc(whoIn(t, k)) + '</button>'; }).join('') + '</div>' +
      '<div id="chw"><label for="tch">จ่ายผ่าน (ไม่บังคับ)</label><select id="tch"><option value="">ไม่ระบุ</option>' + activeChannels().map(function (c) { return '<option value="' + esc(c.id) + '"' + (c.id === v.channel_id ? ' selected' : '') + '>' + esc(chLabel(c)) + '</option>'; }).join('') + '</select></div>' +
      '<label>หารกับใครบ้าง</label><div class="seg"><button type="button" data-sp="0" class="' + (custom ? '' : 'on') + '">หารเท่ากัน</button><button type="button" data-sp="1" class="' + (custom ? 'on' : '') + '">ใส่ยอดเอง</button></div>' +
      '<div id="eq" class="people">' + mem.map(function (k) { return '<button type="button" data-am="' + esc(k) + '">' + avatar(t, k) + esc(whoIn(t, k)) + '</button>'; }).join('') + '</div>' +
      '<div id="cu">' + mem.map(function (k) { return '<div class="xfer">' + avatar(t, k) + '<span class="grow">' + esc(whoIn(t, k)) + '</span><input inputmode="decimal" class="sharebox" data-sh="' + esc(k) + '" aria-label="ส่วนของ ' + esc(whoIn(t, k)) + '" placeholder="0" value="' + (sh0[k] ? (sh0[k] / 100).toFixed(2) : '') + '"></div>'; }).join('') + '</div>' +
      '<div class="muted small" id="each"></div>' +
      '<label for="note">หมายเหตุ</label><input id="note" value="' + esc(v.note) + '">' +
      '<p></p><button class="btn" id="save">บันทึก</button>' + (it ? '<p></p><button class="btn ghost" id="del">ลบรายจ่ายนี้</button>' : '') + nav('trips', '#tripitem/' + tid + '/new') + keypadHtml();
    var amt = $('#amt');
    function amount() { try { return amt.value.trim() ? C.evaluate(amt.value) : null; } catch (e) { return null; } }
    function shares() {
      var o = {}, sum = 0;
      $$('[data-sh]').forEach(function (el) { var x = 0; try { x = el.value.trim() ? L.r2(C.evaluate(el.value)) : 0; } catch (e) { x = NaN; } if (x) o[el.dataset.sh] = x; sum += x; });
      return { map: o, sum: L.r2(sum) };
    }
    function draw() {
      var a = amount() || 0;
      $('#chw').hidden = payer !== 'A' && payer !== 'B';   // a friend's own card or account is not one of our channels
      $('#eq').hidden = custom; $('#cu').hidden = !custom;
      $$('[data-am]').forEach(function (b) { b.classList.toggle('on', among.indexOf(b.dataset.am) >= 0); });
      if (custom) { var left = L.r2(a - shares().sum); $('#each').textContent = isNaN(left) ? 'มียอดที่ไม่ใช่ตัวเลข' : left === 0 ? 'แบ่งครบพอดี' : left > 0 ? 'ยังเหลือ ' + money(left) + ' บาท' : 'เกินไป ' + money(-left) + ' บาท'; }
      else $('#each').textContent = among.length ? 'คนละ ' + (a && Math.round(a * 100) % among.length ? '~' : '') + money(a / among.length) + ' บาท (' + among.length + ' คน)' : 'เลือกอย่างน้อย 1 คน';
    }
    bindKeypad(amt, $('#pv'), draw); draw();
    $$('[data-tc]').forEach(function (b) { b.onclick = function () { cat = b.dataset.tc; $$('[data-tc]').forEach(function (x) { x.classList.toggle('on', x === b); }); }; });
    $$('[data-py]').forEach(function (b) { b.onclick = function () { payer = b.dataset.py; $$('[data-py]').forEach(function (x) { x.classList.toggle('on', x === b); }); draw(); }; });
    $$('[data-sp]').forEach(function (b) { b.onclick = function () { custom = b.dataset.sp === '1'; $$('[data-sp]').forEach(function (x) { x.classList.toggle('on', x === b); }); draw(); }; });
    $$('[data-am]').forEach(function (b) { b.onclick = function () { var i = among.indexOf(b.dataset.am); if (i >= 0) among.splice(i, 1); else among.push(b.dataset.am); draw(); }; });
    $$('[data-sh]').forEach(function (el) { el.oninput = draw; });
    $('#save').onclick = function () {
      var a = amount(), date = $('#date').value, sh = shares();
      if (!(a > 0)) return toast('จำนวนเงินไม่ถูกต้อง');
      a = L.r2(a);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return toast('เลือกวันที่');
      if (custom ? isNaN(sh.sum) || sh.sum !== a || Object.keys(sh.map).some(function (k) { return sh.map[k] < 0; }) : !among.length) return toast(custom ? 'ยอดที่แบ่งรวมกันต้องเท่ากับ ' + money(a) : 'เลือกคนหารอย่างน้อย 1 คน');
      var who = custom ? Object.keys(sh.map) : mem.filter(function (k) { return among.indexOf(k) >= 0; });
      var iid = it ? it.id : newId('ti_'), tch = $('#chw').hidden ? '' : $('#tch').value, was = it ? Object.assign({}, it) : null;
      if (it && tripTx(it) && isUs(payer) && !tch) return toast('เลือกว่าจ่ายผ่านอะไร เพราะรายการนี้อยู่ในรายการปกติด้วย');
      enqueue({ op: it ? 'titem_update' : 'titem_add', id: iid, data: { channel_id: tch, trip_id: tid, kind: 'expense', date: date, description: $('#desc').value.trim() || tripCat(cat)[2],
        amount: a, category: cat, paid_by: payer, among: who.join('|'), shares: custom ? JSON.stringify(sh.map) : '', note: $('#note').value.trim() } });
      S.tripTab = 'items';
      var now = tripItems(tid).filter(function (x) { return x.id === iid; })[0], ask = now && (tch || !isUs(payer)) && !tripTx(now), synced = was && now && syncTx(t, was, now);
      toast(synced ? 'แก้ไขแล้ว ทั้งในทริปและรายการปกติ' : it ? 'แก้ไขแล้ว' : 'บันทึกแล้ว', 0, ask ? { label: 'เพิ่มในรายการปกติ', fn: function () { copyToList(t, now); } } : null); location.hash = '#trip/' + tid;
    };
    if (it) $('#del').onclick = function () {
      if (!confirm('ลบ "' + it.description + '" ' + money(it.amount) + ' บาท?')) return;
      var copy = tripTx(it);
      if (copy && confirm('ลบรายการเดียวกันในรายการปกติด้วยไหม?')) enqueue({ op: 'tx_delete', id: copy.id, data: {} });
      enqueue({ op: 'titem_delete', id: it.id, data: {} }); toast('ลบแล้ว'); location.hash = '#trip/' + tid;
    };
    if (!it) setTimeout(function () { amt.focus(); }, 50);
  }

  /** Same calculator keys as the main form, for a single amount box. "=" works out the sum; pressing it again closes the pad. */
  function bindKeypad(el, pv, onChange) {
    var kp = $('#kp');
    function show(on) { kp.classList.toggle('open', on); document.body.classList.toggle('kp-open', on); }
    function changed(done) {
      var s = el.value.trim(), r = null, err = '';
      if (s) try { r = C.evaluate(s); } catch (e) { err = e.message; }
      pv.textContent = $('#kpv').textContent = err || (r !== null && /[+\-−×÷*/()%]/.test(s) ? '= ' + money(r) : '');
      pv.className = 'preview ' + (err ? 'err' : 'muted'); $('#kpv').className = 'kp-pv' + (err ? ' err' : '');
      var b = $('[data-k="="]', kp); b.classList.toggle('done', !!done && !err); b.textContent = done && !err ? 'done' : '=';
      onChange(); return r;
    }
    function equals() { var r = changed(); if (r !== null) el.value = r.toFixed(2); changed(true); }
    el.oninput = function () { if (el.value.indexOf('=') >= 0) { el.value = el.value.replace(/=/g, ''); equals(); } else changed(); };
    el.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); equals(); } };
    el.addEventListener('focus', function () { changed(); show(true); });
    el.addEventListener('blur', function () { show(false); });
    ['pointerdown', 'mousedown'].forEach(function (ev) { kp.addEventListener(ev, function (e) { e.preventDefault(); }); });
    $$('button', kp).forEach(function (b) {
      b.onclick = function () {
        var k = b.dataset.k, v = el.value, s = el.selectionStart === null ? v.length : el.selectionStart, e = el.selectionEnd === null ? s : el.selectionEnd;
        if (k === '=') { if (b.classList.contains('done')) el.blur(); else equals(); return; }
        if (k === 'C') { v = ''; s = 0; }
        else if (k === '⌫') { if (s === e && s > 0) s--; v = v.slice(0, s) + v.slice(e); }
        else { v = v.slice(0, s) + k + v.slice(e); s += k.length; }
        el.value = v; el.setSelectionRange(s, s); changed();
      };
    });
  }

  // ---- menu: every tool in one place
  function renderMenu(app) {
    var T = [['#due', '💳', 'บิลบัตร'], ['#settle', '💸', 'PromptPay'], ['#owe', '⏰', 'ยอดค้าง'], ['#trips', '🧳', 'ทริปเที่ยว'],
      ['#channels', '👛', 'ช่องทางจ่าย'], ['#settings/rec', '🔁', 'รายการประจำ'], ['#history', '📝', 'ประวัติแก้ไข'], ['#settings', '🎨', 'ธีมสี']];
    app.innerHTML = header('เมนู') + '<div class="card"><h2 class="h0">เครื่องมือต่างๆ</h2><div class="cattiles">' + T.map(function (x) {
      return '<a href="' + x[0] + '"><span>' + x[1] + '</span>' + x[2] + '</a>';
    }).join('') + '</div></div><div class="card list"><a class="item plain" href="#settings"><span class="ico">⚙️</span><span class="grow">ตั้งค่า<div class="muted small">ธีม, PIN, ซิงก์, ล็อกแอป</div></span><span class="muted">›</span></a></div>' + nav('menu');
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
    el.innerHTML = '<div class="sheet"><h2 class="h0">ถึงรอบรายการประจำ</h2><p><b>' + esc(r.description) + '</b> ' + money(r.amount) + ' บาท<br>' +
      '<span class="muted small">วันที่ ' + esc(dayLabel(r.next_date)) + ' · ' + esc(chLabel(chs[r.channel_id])) + (canAuto ? ' · ' + esc(n[r.paid_by]) + ' จ่าย' : '') + '</span></p>' +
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
