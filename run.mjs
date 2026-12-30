import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';

const usage = `InvoicePilot · local reconciliation of fictional ledgers
  node run.mjs example.json [--limit 2] [--delay-ms 500]
  node run.mjs --resume KEY [--limit 2] [--delay-ms 500]
  node run.mjs --resume latest

LEDGER_PATH defaults to invoicepilot.sqlite in this directory.
“latest” selects the most recently created batch, including dashboard batches.
--limit counts only new checks. --delay-ms spaces checks for live interruption.
Output is JSON Lines. Amounts are integer paise. No network or message delivery.`;

function parseIntOption(value, name, min, max) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max)
    throw new Error('Invalid '+name+'. Expected an integer from '+min+' to '+max+'.');
  return n;
}

function latest(path) {
  // All writes go through openLedger. rowid follows batch creation, not the last step.
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('SELECT id FROM batches ORDER BY rowid DESC LIMIT 1').get();
    if (!row) throw new Error('No saved batch to resume.');
    return row.id;
  } finally { db.close(); }
}

function emit(record) {
  process.stdout.write(JSON.stringify(record)+'\n');
}

function evidence(key, origin, row) {
  emit({
    event: 'decision', key, origin, invoice: row.id, decision: row.decision,
    reason: row.reason, invoicedPaise: row.paise, matchedPaise: row.paid,
    balancePaise: row.balance, receipts: row.receipts, steps: row.steps,
    traceId: row.traceId, guard: row.guard
  });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      resume: { type: 'string' }, limit: { type: 'string' },
      'delay-ms': { type: 'string' }, help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help) { console.log(usage); return; }
  const resume = values.resume !== undefined;
  if (positionals.length !== (resume ? 0 : 1) || (resume && !values.resume))
    throw new Error('Specify either one ledger JSON file or --resume KEY. See --help.');
  const limit = values.limit === undefined ? Infinity :
    parseIntOption(values.limit, '--limit', 1, Number.MAX_SAFE_INTEGER);
  const delay = parseIntOption(values['delay-ms'] ?? '0', '--delay-ms', 0, 60000);
  const path = process.env.LEDGER_PATH || 'invoicepilot.sqlite';
  let input;
  if (!resume) {
    const data = readFileSync(positionals[0], 'utf8');
    if (data.length > 400000) throw new Error('Ledger is too large.');
    try { input = JSON.parse(data); }
    catch { throw new Error('Check the ledger JSON syntax.'); }
  }

  // Always use the offline reader, even if the web server has optional inference enabled.
  const { openLedger } = await import('./pilot.mjs');
  const ledger = openLedger(path);
  try {
    const key = !resume ? ledger.create(input) :
      values.resume === 'latest' ? latest(path) : values.resume;
    let state = ledger.state(key);
    emit({event:'batch', key, asOf:state.data.asOf, revision:state.revision ?? 0,
      total:state.data.invoices.length, saved:state.done.length, pending:state.pending.length});
    for (const row of state.done) evidence(key, 'saved', row);
    let checked = 0;
    while (state.pending.length && checked < limit) {
      const invoice = state.pending[0];
      state = await ledger.step(key);
      const row = state.done.find(item => item.id === invoice);
      if (!row) throw new Error('Ledger changed during a check. Resume the batch to refresh it.');
      evidence(key, 'new', row);
      checked++;
      if (delay && state.pending.length && checked < limit) await wait(delay);
    }
    const drafts = state.done.filter(row => row.decision === 'Draft');
    emit({
      event:'summary', key, status:state.pending.length ? 'paused' : 'complete',
      checked, completed:state.done.length, pending:state.pending,
      drafts:drafts.length, draftBalancePaise:drafts.reduce((sum,row)=>sum+row.balance,0),
      reviews:state.done.filter(row=>row.decision==='Review').length,
      unallocated:state.unallocated, revision:state.revision ?? 0,
      ...(state.pending.length ? { resume:'node run.mjs --resume '+key } : {})
    });
  } finally { ledger.close(); }
}

main().catch(error=>{
  console.error('InvoicePilot: '+error.message);
  process.exitCode = 1;
});
