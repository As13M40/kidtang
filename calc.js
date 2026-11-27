// Calculator-style amount parser. No eval. Works in browser (window.KTCalc) and Node (module.exports).
// % semantics: 1000+7% = 1070, 1000-10% = 900, 500*10% = 50, 50% = 0.5
(function (root) {
  function tokenize(src) {
    var s = String(src).replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-').replace(/,/g, '').replace(/\s+/g, '');
    var out = [], i = 0;
    while (i < s.length) {
      var c = s[i];
      if (/[0-9.]/.test(c)) {
        var j = i;
        while (j < s.length && /[0-9.]/.test(s[j])) j++;
        var t = s.slice(i, j);
        if ((t.match(/\./g) || []).length > 1 || t === '.') throw new Error('ตัวเลขไม่ถูกต้อง');
        out.push({ t: 'n', v: parseFloat(t) });
        i = j;
      } else if ('+-*/()%'.indexOf(c) >= 0) {
        out.push({ t: c });
        i++;
      } else {
        throw new Error('มีตัวอักษรที่ไม่รองรับ');
      }
    }
    return out;
  }

  function evaluate(src) {
    var tk = tokenize(src), p = 0;
    if (!tk.length) throw new Error('ยังไม่ได้ใส่จำนวนเงิน');
    function peek() { return tk[p] && tk[p].t; }

    // factor: number | (expr), optionally followed by %
    function factor() {
      var v, isPct = false, raw;
      if (peek() === 'n') { v = tk[p++].v; }
      else if (peek() === '(') { p++; v = expr(); if (peek() !== ')') throw new Error('วงเล็บไม่ครบ'); p++; }
      else if (peek() === '-') { p++; var f = factor(); return { v: -f.v, pct: false }; }
      else throw new Error('นิพจน์ไม่ถูกต้อง');
      if (peek() === '%') { p++; isPct = true; raw = v; v = v / 100; }
      return { v: v, pct: isPct, raw: raw };
    }
    // term: factor (('*'|'/') factor)*  — remembers if it is a lone percent
    function term() {
      var f = factor(), v = f.v, single = f.pct ? f.raw : null;
      while (peek() === '*' || peek() === '/') {
        var op = tk[p++].t, r = factor();
        single = null;
        if (op === '*') v *= r.v;
        else { if (r.v === 0) throw new Error('หารด้วยศูนย์ไม่ได้'); v /= r.v; }
      }
      return { v: v, single: single };
    }
    function expr() {
      var l = term().v;
      while (peek() === '+' || peek() === '-') {
        var op = tk[p++].t, r = term();
        var add = r.single !== null ? l * r.single / 100 : r.v; // a+b% => a + a*b/100
        l = op === '+' ? l + add : l - add;
      }
      return l;
    }
    var result = expr();
    if (p < tk.length) throw new Error('นิพจน์ไม่ถูกต้อง');
    if (!isFinite(result)) throw new Error('คำนวณไม่ได้');
    result = Math.round(result * 100) / 100;
    if (!(result > 0)) throw new Error('จำนวนเงินต้องมากกว่า 0');
    return result;
  }

  var api = { evaluate: evaluate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.KTCalc = api;
})(typeof window !== 'undefined' ? window : this);
