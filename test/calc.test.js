const assert = require('assert');
const { evaluate } = require('../calc.js');

const ok = [
  ['1000+7%', 1070], ['1000-10%', 900], ['500*10%', 50], ['500×10%', 50], ['(100+50)*2', 300],
  ['1,014.50', 1014.5], ['100/3', 33.33], ['200+50%+10', 310], ['1000÷4', 250],
  ['100−20', 80], ['50%*200', 100], ['10+2*3', 16],
];
for (const [e, v] of ok) assert.strictEqual(evaluate(e), v, e + ' => ' + evaluate(e));

const bad = ['', '1/0', '5-5', '5-10', '1+', '(1+2', 'abc', '1..2', '2)', '0'];
for (const e of bad) assert.throws(() => evaluate(e), e);
console.log('calc tests passed:', ok.length + bad.length);
