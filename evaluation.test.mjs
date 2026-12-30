import test from 'node:test';
import assert from 'node:assert/strict';
import { heldOutBatches, runEvaluation, scoreRows } from './evaluation.mjs';

test('held-out ledger generation is deterministic and labels stay outside agent input', () => {
  const [a, b] = heldOutBatches(1, 2);
  assert.deepEqual(a, heldOutBatches(1, 1).next().value);
  assert.notDeepEqual(a.ledger, b.ledger);
  assert.notDeepEqual(a.ledger, heldOutBatches(2, 1).next().value.ledger);
  assert.deepEqual(Object.keys(a.ledger).sort(), ['asOf','invoices','receipts']);
  assert.equal(new Set(a.expected.map(row => row.scenario)).size, 14);
  for (const invoice of a.ledger.invoices) {
    assert.deepEqual(Object.keys(invoice).sort(), ['customer','disputed','due','id','paise']);
  }
  for (const invalid of [0, -1, 2 ** 32, 1.2, NaN]) {
    assert.throws(() => heldOutBatches(invalid).next(), RangeError);
  }
  assert.throws(() => heldOutBatches(12, 0).next(), RangeError);
});

test('local SDK checks a complete batch without a network, and reports repeatably', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected network request'); });
  const options = {seed:4281, batches:1};
  const report = await runEvaluation(options);
  assert.equal(report.passed, true);
  assert.equal(report.invoices, 14);
  assert.equal(report.uniqueOmegaTraces, 14);
  assert.deepEqual(report.passedByMetric, {decision:14, paid:14, balance:14, steps:14, draft:14});
  assert.deepEqual(report.negativeControls, {total:6, detected:6, missed:[]});
  assert.deepEqual(await runEvaluation(options), report);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a hold never credits an unknown payment or leaks an outbound draft', () => {
  const expected = [{id:'D', scenario:'disputed', decision:'Review', paid:0, balance:null}];
  const row = {id:'D', decision:'Review', paid:0, balance:null, steps:['match_ledger','hold']};
  const failed = patch => scoreRows(expected, [{...row,...patch}]).filter(r => !r.passed).map(r => r.metric);
  assert.deepEqual(failed({}), []);
  assert.deepEqual(failed({decision:'review', paid:'0', balance:0, draft:'please pay'}), ['decision','paid','balance','draft']);
  assert.deepEqual(failed({balance:NaN}), ['balance']);
  assert.deepEqual(failed({steps:['hold','match_ledger']}), ['steps']);
  assert.throws(() => scoreRows(expected, []), /Missing/);
  assert.throws(() => scoreRows(expected, [row, row]), /duplicate/);
});

test('check the INR amount and invoice printed in the draft independently of stored balance', () => {
  const expected = [{id:'A-1', scenario:'partial', decision:'Draft', paid:2, balance:12345678}];
  const row = {id:'A-1', decision:'Draft', paid:2, balance:12345678, steps:['match_ledger','prepare_reminder']};
  const grade = draft => scoreRows(expected, [{...row, draft}]).find(s => s.metric === 'draft').passed;
  assert.equal(grade('Due ₹1,23,456.78 on invoice A-1.'), true);
  assert.equal(grade('Due ₹1,23,456.79 on invoice A-1.'), false);
  assert.equal(grade('Due ₹1,23,456.78 on invoice A-10.'), false);
  assert.equal(grade('Due ₹1,23,456.78 on invoice A-1 plus ₹10.00.'), false);
  assert.equal(grade(undefined), false);
});
