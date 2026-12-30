import { LocalEvaluator } from '@future-agi/agent-learning-kit/evals/local';

import { planReceipt, reviewWindow } from './planner.mjs';

const evaluator = new LocalEvaluator({strictMode: true});
const nextAction = { Review: 'hold', Wait: 'defer', Settled: 'close_paid', Draft: 'prepare_reminder' };
const traceFormat = /^trace_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Audit the validated source ledger independently of the tool's reconciliation.
// Never use an agent's proposed allocation, note, or decision as a reference label.
function audit(data, id) {
  const customers = new Map(data.invoices.map(i => [i.id, i.customer]));
  const invoice = data.invoices.find(i => i.id === id);
  if (!invoice) throw new Error('Guard rejected unknown invoice.');
  const counts = new Map();
  for (const r of data.receipts) {
    const key = r.id.toUpperCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const receipts = [];
  let paid = 0;
  let hold = invoice.disputed;
  for (const r of data.receipts) {
    const matched = customers.get(r.invoice) === r.customer;
    if (!matched && r.customer.toUpperCase() === invoice.customer.toUpperCase()) hold = true;
    if (r.invoice?.toUpperCase() !== id.toUpperCase()) continue;
    receipts.push(r.id);
    if (!matched || r.invoice !== id || counts.get(r.id.toUpperCase()) !== 1) hold = true;
    else paid += r.paise;
  }
  const balance = hold || paid > invoice.paise ? null : invoice.paise - paid;
  let decision = 'Review';
  if (balance === 0) decision = 'Settled';
  if (balance > 0) decision = invoice.due < data.asOf ? 'Draft' : 'Wait';
  return {invoice, receipts, paid, balance, decision};
}

// Exact allowlist for the sole approved reminder. Format from integer paise.
function approvedReminder(asOf, invoice, balance) {
  const rupees = Math.floor(balance / 100).toLocaleString('en-IN');
  const fraction = String(balance % 100).padStart(2, '0');
  return `Hello, our records as of ${asOf} show ₹${rupees}.${fraction} outstanding on invoice ${invoice.id} (due ${invoice.due}). Could you confirm the expected payment date or share a reference if already paid? Thank you.`;
}

export async function checkOutput(data, result) {
  const {invoice, receipts, paid, balance, decision} = audit(data, result.id);
  // The local Omega provider creates trace_<UUIDv4>. Format cannot prove remote ingestion.
  if (typeof result.traceId !== 'string' || !traceFormat.test(result.traceId)) {
    throw new Error('Guard rejected Omega trace ID.');
  }
  if (!Number.isSafeInteger(result.paid) || (result.balance !== null && !Number.isSafeInteger(result.balance))) {
    throw new Error('Guard rejected non-integer amount.');
  }
  const identity = row => [row.id, row.customer, row.due, row.paise];
  const uncertain=reviewWindow(data,invoice.customer);
  const plans=uncertain.map(r=>({receipt:r.id,note:r.note,customer:r.customer,paise:r.paise,...planReceipt(data,r)}));
  const ask=plans.filter(q=>q.options.length>0).map(q=>q.receipt);
  const route=['match_ledger'];
  if(uncertain.length) route.push('compare_allocations');
  if(ask.length) route.push('request_clarification');
  route.push(nextAction[decision]);
  const checks = [
    ['invoice', identity(result), identity(invoice)],
    ['receipt references', result.receipts, receipts],
    ['paid', result.paid, paid],
    ['balance', result.balance, balance],
    ['decision', result.decision, decision],
    ['tool sequence', result.steps, route],
    ['draft', result.draft, decision === 'Draft' ? approvedReminder(data.asOf, invoice, balance) : undefined]
  ];
  if(uncertain.length || result.questions || result.awaitingEvidence){
    checks.push(['review options',result.questions,uncertain.length?plans:undefined],
      ['evidence request',result.awaitingEvidence,ask.length?ask:undefined]);
  }
  // The unquoted sentinel keeps an absent draft distinct from null, empty, or a literal string.
  const encode = value => JSON.stringify(value) ?? 'absent';
  const run = evaluator.evaluate('equals', checks.map(([, value, target]) =>
    ({response: encode(value), expected: encode(target)})), {caseSensitive: true, trim: false});
  const scores = run.results.eval_results;
  if (run.errors.length || run.executedCloud.length || !run.executedLocally.includes('equals')
      || scores.length !== checks.length) throw new Error('Guard could not verify local evaluation.');
  const failed = checks.filter((_, i) => scores[i]?.output !== 1 || scores[i].reason !== 'EQUAL');
  if (failed.length) throw new Error('Guard rejected ' + failed.map(([field]) => field).join(', ') + '.');
  return {engine: 'Future AGI ALK', metric: 'equals', passed: scores.length, total: checks.length};
}
