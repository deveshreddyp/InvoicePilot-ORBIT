import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalEvaluator } from '@future-agi/agent-learning-kit/evals/local';
import { checkOutput } from './guard.mjs';
import batch from './example.json' with {type:'json'};

const traceId = 'trace_b9f567f6-c0b5-4fdf-8d0e-354453434509';
const draft = 'Hello, our records as of 2026-12-29 show ₹27,000.00 outstanding on invoice INV-105 (due 2026-12-19). Could you confirm the expected payment date or share a reference if already paid? Thank you.';
function fixture(index, paid, balance, decision, action, receipts = []) {
  return {...batch.invoices[index], paid, balance, decision, receipts, steps:['match_ledger', action], traceId};
}
const reminder = {...fixture(0, 1500000, 2700000, 'Draft', 'prepare_reminder', ['TX-21']), draft};
const paid = fixture(1, 1200000, 0, 'Settled', 'close_paid', ['TX-22']);
const dispute = fixture(2, 0, null, 'Review', 'hold');
const waiting = fixture(3, 0, 1690000, 'Wait', 'defer');

test('guard verifies all four actions through ALK locally without mutating inputs', async t => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected fetch'); });
  const run = t.mock.method(LocalEvaluator.prototype, 'evaluate');
  const before = structuredClone(batch);
  for (const row of [reminder, paid, dispute, waiting]) {
    const verdict = await checkOutput(batch, Object.freeze(row));
    assert.deepEqual(verdict, {engine:'Future AGI ALK', metric:'equals', passed:7, total:7});
  }
  assert.deepEqual(batch, before);
  assert.equal(run.mock.callCount(), 4);
  assert.equal(network.mock.callCount(), 0);
});

test('guard blocks tampering with each field and rejects stale payment evidence', async () => {
  for (const [field, patch] of [
    ['invoice', {customer:'ASTER'}],
    ['invoice', {paise:42}],
    ['receipt references', {receipts:[]}],
    ['paid', {paid:1499999}],
    ['balance', {balance:2700001}],
    ['decision', {decision:'Wait'}],
    ['tool sequence', {steps:['prepare_reminder','match_ledger']}],
    ['draft', {draft:draft.replace('27,000.00','27,000.01')}],
    ['draft', {draft:draft.replace('INV-105','INV-1050')}],
    ['draft', {draft:draft + ' Pay an extra fee.'}],
    ['draft', {draft:undefined}],
    ['Omega trace ID', {traceId:'wrong'}],
    ['non-integer', {balance:NaN}],
    ['unknown invoice', {id:'missing'}]
  ]) {
    await assert.rejects(checkOutput(batch, {...reminder, ...patch}), new RegExp(field));
  }
  const updated = structuredClone(batch);
  updated.receipts[0].paise++;
  await assert.rejects(checkOutput(updated, reminder), /paid, balance, draft/);
});

test('guard rechecks holds even when a draft, money and action agree with one another', async () => {
  for (const mutate of [
    b => { b.invoices[0].disputed = true; },
    b => { b.receipts[1].id = 'tx-21'; },
    b => { b.receipts[0].customer = 'Other'; },
    b => { b.receipts[0].invoice = 'inv-105'; },
    b => { b.receipts[0].paise = 4200001; },
    b => b.receipts.push({id:'NEW', customer:'aster', invoice:null, note:'Paid', paise:42, date:b.asOf})
  ]) {
    const b = structuredClone(batch);
    mutate(b);
    await assert.rejects(checkOutput(b, reminder), /decision, tool sequence, draft/);
  }
  for (const row of [dispute, waiting, paid]) {
    await assert.rejects(checkOutput(batch, {...row, draft}), /draft/);
  }
});

test('guard fails closed on a missing local score or a reported cloud execution', async t => {
  const invalid = {executedLocally:['equals'], executedCloud:[], errors:[], results:{eval_results:[]}};
  const evaluator = t.mock.method(LocalEvaluator.prototype, 'evaluate', () => invalid);
  await assert.rejects(checkOutput(batch, reminder), /local evaluation/);
  evaluator.mock.mockImplementation(() => ({...invalid, executedCloud:['equals'],
    results:{eval_results:Array(7).fill({output:1, reason:'EQUAL'})}}));
  await assert.rejects(checkOutput(batch, reminder), /local evaluation/);
});
