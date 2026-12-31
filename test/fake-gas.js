// Tiny in-memory stand-in for the Google Apps Script services that Code.gs uses. Works in node and in the browser.
(function (root) {
  function create(codeGs, tabs) {
    var props = {}, sheets = {}, uid = 0;
    function sheet(rows) {
      return {
        rows: rows,
        getLastRow: function () { return rows.length; },
        getLastColumn: function () { return rows.length ? rows[0].length : 0; },
        appendRow: function (r) { rows.push(r.map(clean)); },
        setFrozenRows: function () {},
        getDataRange: function () { return this.getRange(1, 1, rows.length, this.getLastColumn()); },
        getRange: function (r, c, h, w) {
          h = h || 1; w = w || 1;
          return {
            getValues: function () { var o = []; for (var i = 0; i < h; i++) { o.push([]); for (var j = 0; j < w; j++) { var v = (rows[r - 1 + i] || [])[c - 1 + j]; o[i].push(v === undefined ? '' : v); } } return o; },
            setValues: function (v) { v.forEach(function (row, i) { rows[r - 1 + i] = rows[r - 1 + i] || []; row.forEach(function (x, j) { rows[r - 1 + i][c - 1 + j] = clean(x); }); }); return this; },
            setValue: function (x) { return this.setValues([[x]]); },
            setFontWeight: function () { return this; }
          };
        }
      };
    }
    function clean(v) { return typeof v === 'string' && v.charAt(0) === "'" ? v.slice(1) : v; }   // leading ' = "keep as text"
    Object.keys(tabs).forEach(function (k) { sheets[k] = sheet(tabs[k]); });
    var ss = { getSheetByName: function (n) { return sheets[n] || null; }, insertSheet: function (n) { return (sheets[n] = sheet([])); } };
    var p2 = function (n) { return ('0' + n).slice(-2); };
    var env = {
      SpreadsheetApp: { getActiveSpreadsheet: function () { return ss; } },
      PropertiesService: { getScriptProperties: function () { return { getProperty: function (k) { return k in props ? props[k] : null; }, setProperty: function (k, v) { props[k] = v; }, deleteProperty: function (k) { delete props[k]; }, getProperties: function () { return Object.assign({}, props); } }; } },
      LockService: { getScriptLock: function () { return { waitLock: function () {}, releaseLock: function () {} }; } },
      ContentService: { MimeType: {}, createTextOutput: function (t) { return { text: t, setMimeType: function () { return this; } }; } },
      Utilities: {
        DigestAlgorithm: {}, Charset: {},
        getUuid: function () { return ('00000000' + (++uid).toString(16)).slice(-8) + '-0000-4000-8000-000000000000'; },
        computeDigest: function (a, s) { return Array.from(String(s)).map(function (c) { return c.charCodeAt(0) & 127; }); },
        base64Encode: function (b) { return b.join('.'); },
        formatDate: function (d, tz, f) { var day = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); return f === 'yyyy-MM-dd' ? day : day + 'T' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()); }
      }
    };
    var names = Object.keys(env);
    var gs = new Function(names.join(','), codeGs + '\nreturn { doPost: doPost, initPin: initPin };').apply(null, names.map(function (k) { return env[k]; }));
    props.INITIAL_PIN = '123456'; var log = console.log; console.log = function () {}; gs.initPin(); console.log = log;
    return { sheets: sheets, post: function (body) { return JSON.parse(gs.doPost({ postData: { contents: JSON.stringify(body) } }).text); } };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = create; else root.fakeGas = create;
})(typeof window !== 'undefined' ? window : this);
