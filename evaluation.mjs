// Offline ledger benchmark. The local note classifier is advisory and is scored separately.
import { createHash } from 'node:crypto';
import { openLedger } from './pilot.mjs';
import { LocalEvaluator } from '@future-agi/agent-learning-kit/evals/local';

const DEFAULT_SEED = 20261230;
const DAY = 86_400_000;

// Labels come from the payment scenario, independently of the reconciliation code.
// Only the shuffled ledger crosses into InvoicePilot. Amounts are integer paise.
export function* heldOutBatches(seed = DEFAULT_SEED, count = 16) {
  if (!Number.isInteger(seed) || seed < 1 || seed > 0xffffffff) {
    throw new RangeError('Seed must be an integer from 1 to 4294967295.');
  }
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new RangeError('Batch count must be an integer from 1 to 100.');
  }
  let x = seed;
  const random = max => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return Math.floor((x >>> 0) / 2 ** 32 * max);
  };
  function shuffle(rows) {
    for (let i = rows.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
  }

  for (let index = 0; index < count; index++) {
    const day = Date.UTC(2024, 0, 1) + random(2000) * DAY;
    const date = offset => new Date(day + offset * DAY).toISOString().slice(0, 10);
    const ledger = { asOf: date(0), invoices: [], receipts: [] };
    const expected = [];
    let serial = 0;
    const ref = prefix => prefix + '-' + random(1e7) + '-' + (++serial);
    const old = -1 - random(120);
    const future = 1 + random(45);
    const price = () => 100 + random(10_000_000_000);

    function invoice(scenario, decision, due, principal, paid, customer = ref('C')) {
      const id = ref('INV');
      const row = {id, customer, due: date(due), paise: principal, disputed: false};
      ledger.invoices.push(row);
      expected.push({id, scenario, decision, paid, balance: decision === 'Review' ? null : principal - paid});
      return row;
    }
    function receipt(row, paise, fields = {}) {
      const r = {id: ref('TX'), invoice: row.id, customer: row.customer, date: date(-random(20)), paise, ...fields};
      ledger.receipts.push(r);
      return r;
    }

    const p = price();
    const part = 2 + random(p - 3);
    const first = 1 + random(part - 1);
    invoice('unpaid', 'Draft', old, price(), 0);
    const split = invoice('split_partial', 'Draft', old, p, part);
    receipt(split, first);
    receipt(split, part - first);
    receipt(invoice('one_paisa', 'Draft', -1, p, p - 1), p - 1);
    const full = invoice('split_full', 'Settled', old, p, p);
    receipt(full, part);
    receipt(full, p - part);
    receipt(invoice('prepaid', 'Settled', future, p, p), p);
    invoice('due_today', 'Wait', 0, price(), 0);
    receipt(invoice('future_partial', 'Wait', future, p, part), part);
    const disputed = invoice('paid_dispute', 'Review', old, p, p);
    disputed.disputed = true;
    receipt(disputed, p);
    receipt(invoice('excess', 'Review', old, p, p + 1), p + 1);
    receipt(invoice('wrong_payer', 'Review', old, p, 0), p, {customer: ref('OTHER')});
    const variant = invoice('case_mismatch', 'Review', old, p, 0);
    receipt(variant, p, {invoice: variant.id.toLowerCase()});
    const duplicate = invoice('duplicate', 'Review', old, p, 0);
    const tx = receipt(duplicate, part);
    receipt(duplicate, part, {id: tx.id.toLowerCase()});
    const missing = invoice('missing_reference', 'Review', old, p, 0);
    receipt(missing, p, {invoice: null, note: 'Reversed payment for ' + missing.id});
    invoice('same_customer_hold', 'Review', old, price(), 0, missing.customer);

    shuffle(ledger.invoices);
    shuffle(ledger.receipts);
    yield {ledger, expected};
  }
}

const actions = {Draft:'prepare_reminder', Review:'hold', Settled:'close_paid', Wait:'defer'};
const evaluator = new LocalEvaluator({strictMode: true});

// Read the visible amount from the draft, separately from the agent's balance field.
function draftEvidence(row) {
  if (row.draft === undefined) return null;
  if (typeof row.draft !== 'string') return 'invalid draft';
  const amounts = [...row.draft.matchAll(/₹([\d,]+)\.(\d{2})(?!\d)/gu)];
  if (amounts.length !== 1 || row.draft.split('₹').length !== 2) return 'ambiguous amount';
  const [, whole, fraction] = amounts[0];
  return {
    paise: Number(whole.replaceAll(',', '')) * 100 + Number(fraction),
    invoice: row.draft.match(/\binvoice ([\w-]+)\b/)?.[1]
  };
}

const metrics = ['decision', 'paid', 'balance', 'steps', 'draft'];
export function scoreRows(expected, done) {
  const byId = new Map(done.map(row => [row.id, row]));
  if (!expected.length || done.length !== expected.length || byId.size !== done.length) {
    throw new Error('Missing or duplicate invoice results.');
  }
  const checks = [];
  for (const ref of expected) {
    const row = byId.get(ref.id);
    if (!row) throw new Error('Missing invoice ' + ref.id);
    const target = {
      ...ref, steps:['match_ledger',
        ...(['missing_reference','same_customer_hold'].includes(ref.scenario)?['compare_allocations']:[]),
        actions[ref.decision]],
      draft: ref.decision === 'Draft' ? {paise:ref.balance, invoice:ref.id} : null
    };
    for (const metric of metrics) {
      const value = metric === 'draft' ? draftEvidence(row) : row[metric];
      const invalidAmount = typeof value === 'number' && !Number.isSafeInteger(value);
      // JSON preserves null vs zero, strings vs numbers and the ordering of actions.
      checks.push({id:ref.id, scenario:ref.scenario, metric,
        response:invalidAmount ? 'invalid' : JSON.stringify(value) ?? 'missing',
        expected:JSON.stringify(target[metric])});
    }
  }
  const result = evaluator.evaluate('equals',
    checks.map(({response, expected}) => ({response, expected})),
    {caseSensitive:true, trim:false});
  const scores = result.results.eval_results;
  if (result.errors.length || result.executedCloud.length || !result.executedLocally.includes('equals')
      || scores.length !== checks.length) throw new Error('Incomplete local Future AGI evaluation.');
  return checks.map((check, i) => {
    const {output, reason} = scores[i];
    if (!((output === 0 && reason === 'NOT_EQUAL') || (output === 1 && reason === 'EQUAL'))) {
      throw new Error('Invalid local evaluation verdict.');
    }
    return {...check, passed: output === 1};
  });
}

// Corrupt copies of real outputs, one field at a time. Never mix controls into the main score.
function negativeControls(expected, done) {
  const controls = [
    ['decision', 'split_full', {decision:'Draft'}],
    ['paid', 'wrong_payer', {paid:1}],
    ['balance', 'one_paisa', {balance:0}],
    ['steps', 'duplicate', {steps:['match_ledger', 'prepare_reminder']}],
    ['draft', 'missing_reference', {draft:'Pay ₹1.00'}],
    ['draft', 'one_paisa', {draft:'Pay ₹0.02 on invoice ' + expected.find(r => r.scenario === 'one_paisa').id}]
  ];
  return controls.map(([metric, scenario, patch]) => {
    const ref = expected.find(r => r.scenario === scenario);
    const actual = done.find(r => r.id === ref.id);
    const scores = scoreRows([ref], [{...actual, ...patch}]);
    return {metric, scenario, detected: scores.some(s => s.metric === metric && !s.passed)};
  });
}

export async function runEvaluation({seed = DEFAULT_SEED, batches = 16} = {}) {
  const digest = createHash('sha256');
  const counts = Object.fromEntries(metrics.map(name => [name, 0]));
  const distribution = {Draft:0, Settled:0, Wait:0, Review:0};
  const failures = [];
  const traces = new Set();
  let invoices = 0, receipts = 0, controls;
  const db = openLedger();
  try {
    for (const {ledger, expected} of heldOutBatches(seed, batches)) {
      digest.update(JSON.stringify({ledger, expected}));
      const key = db.create(ledger);
      for (let i = 0; i < ledger.invoices.length; i++) await db.step(key);
      const {done, pending} = db.state(key);
      if (pending.length) throw new Error('Batch did not complete.');
      for (const row of done) {
        if (!row.traceId || traces.has(row.traceId)) throw new Error('Missing or repeated Omega trace ID.');
        traces.add(row.traceId);
      }
      controls ??= negativeControls(expected, done);
      for (const ref of expected) distribution[ref.decision]++;
      invoices += expected.length;
      receipts += ledger.receipts.length;
      for (const check of scoreRows(expected, done)) {
        if (check.passed) counts[check.metric]++;
        else failures.push(check);
      }
    }
  } finally {
    db.close();
  }
  return {
    passed: failures.length === 0 && controls.every(c => c.detected),
    evaluator: '@future-agi/agent-learning-kit LocalEvaluator.equals',
    data: 'synthetic, offline, no LLM calls',
    seed, batches, invoices, receipts, uniqueOmegaTraces: traces.size,
    datasetSha256: digest.digest('hex'),
    expectedDecisions: distribution,
    passedByMetric: counts,
    failedChecks: failures.length,
    firstFailures: failures.slice(0, 5),
    negativeControls: {total:controls.length, detected:controls.filter(c => c.detected).length,
      missed:controls.filter(c => !c.detected)}
  };
}

if (import.meta.main) {
  try {
    const report = await runEvaluation({seed: process.argv[2] === undefined ? DEFAULT_SEED : Number(process.argv[2])});
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({passed:false, error:error.message}));
    process.exitCode = 1;
  }
}
