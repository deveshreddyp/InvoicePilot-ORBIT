import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { runAgent, tool } from '@future-agi/omega-core';
import { traceWork } from './tracing.mjs';
import { checkOutput } from './guard.mjs';
import { planReceipt, reviewWindow } from './planner.mjs';
import { inspectNote } from './remittance.mjs';

function requireThat(value, message) {
  if (!value) throw new Error(message);
}
const validDate = d => typeof d === 'string' && /^20\d\d-\d\d-\d\d$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,35}$/.test(id);
const money = n => Number.isSafeInteger(n) && n > 0 && n <= 1e11;
const currency = n => '₹' + (n/100).toLocaleString('en-IN', {minimumFractionDigits:2, maximumFractionDigits:2});

export function validate(batch) {
  requireThat(validDate(batch?.asOf), 'Use a valid YYYY-MM-DD reconciliation date.');
  const {invoices, receipts} = batch;
  requireThat(Array.isArray(invoices) && invoices.length && invoices.length<=200 &&
    Array.isArray(receipts) && receipts.length<=2000, 'Expected 1–200 invoices and 0–2000 receipts.');
  const seen = new Set();
  for (const row of invoices) {
    requireThat(validId(row?.id) && !seen.has(row.id.toUpperCase()), 'Invalid or duplicate invoice ID.');
    seen.add(row.id.toUpperCase());
    requireThat(validId(row.customer) && money(row.paise) && validDate(row.due) &&
      typeof row.disputed === 'boolean', 'Check customer, paise, due date and dispute flag on '+row.id);
  }
  for (const row of receipts) {
    const reference=validId(row?.invoice) && row.note===undefined;
    const unallocated=row?.invoice===null && typeof row.note==='string' && row.note.trim() && row.note.length<=500;
    requireThat(validId(row?.id) && validId(row.customer) && (reference||unallocated) && money(row.paise)
      && validDate(row.date) && row.date <= batch.asOf, 'Invalid or future receipt. Check the ledger.');
  }
}

export function reconcile(batch, id) {
  const invoice = batch.invoices.find(x=>x.id===id);
  requireThat(invoice, 'Unknown invoice');
  const related = batch.receipts.filter(r=>r.invoice?.toUpperCase()===id.toUpperCase());
  const flags = new Set();
  let paid = 0;
  for (const r of related) {
    if (batch.receipts.filter(x=>x.id.toUpperCase()===r.id.toUpperCase()).length>1) flags.add('Repeated receipt ID');
    else if (r.customer!==invoice.customer || r.invoice!==id) flags.add('Reference mismatch');
    else paid += r.paise;
  }
  if (invoice.disputed) flags.add('Open dispute');
  // A case variant is enough to pause collection, never enough to credit a payment.
  if (batch.receipts.some(r=>r.customer.toUpperCase()===invoice.customer.toUpperCase() &&
      !batch.invoices.some(i=>i.id===r.invoice && i.customer===r.customer)))
    flags.add('Unallocated receipt');
  if (paid>invoice.paise) flags.add('Overpayment');
  const balance = invoice.paise-paid;
  const days = (Date.parse(batch.asOf)-Date.parse(invoice.due))/86400000;
  const decision = flags.size ? 'Review' : balance===0 ? 'Settled' : days<=0 ? 'Wait' : 'Draft';
  const reason = flags.size ? [...flags].join(' · ') : decision==='Settled' ? 'Paid in full' :
    decision==='Wait' ? 'Within terms' : days+' day'+(days===1?'':'s')+' overdue';
  return {id,customer:invoice.customer,decision,reason,paid,balance:flags.size?null:balance,
    receipts:related.map(x=>x.id),due:invoice.due,paise:invoice.paise};
}

export function openLedger(path=':memory:',reader=null) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notes (batch TEXT, position INTEGER, evidence TEXT NOT NULL,
      PRIMARY KEY(batch, position));
    CREATE TABLE IF NOT EXISTS revisions (
      batch TEXT, revision INTEGER, receipt TEXT COLLATE NOCASE, audit TEXT NOT NULL,
      PRIMARY KEY(batch,revision), UNIQUE(batch,receipt));
    CREATE TABLE IF NOT EXISTS results (batch TEXT, invoice TEXT, report TEXT NOT NULL,
      PRIMARY KEY(batch, invoice));`);
  const load = key => {
    const row = db.prepare('SELECT payload FROM batches WHERE id=?').get(key);
    requireThat(row,'Unknown batch');
    return JSON.parse(row.payload);
  };
  // Never await in a transaction. All external computation happens between snapshots.
  function atomic(begin, fn) {
    db.exec(begin);
    try {
      const value=fn();
      db.exec('COMMIT');
      return value;
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw e;
    }
  }
  function snapshot(key) {
    const data = load(key);
    const done = db.prepare('SELECT report FROM results WHERE batch=? ORDER BY rowid').all(key)
      .map(row=>JSON.parse(row.report));
    const events = db.prepare('SELECT audit FROM revisions WHERE batch=? ORDER BY revision').all(key)
      .map(row=>JSON.parse(row.audit));
    const resolutions=events.filter(e=>e.kind==='clarification');
    const history=events.flatMap(e=>e.kind==='clarification' ? e.retired : [e]);
    // A question belongs to a receipt, even when it holds multiple invoices.
    const questions=new Map();
    for (const report of done) for (const q of report.questions??[]) {
      if (!questions.has(q.receipt)) questions.set(q.receipt,q);
    }
    const pending=data.invoices.filter(i=>!done.some(x=>x.id===i.id));
    const orphans=data.receipts.filter(r=>!data.invoices.some(i=>i.id===r.invoice && i.customer===r.customer));
    return {key,data,done,pending:pending.map(i=>i.id),unallocated:orphans.map(r=>r.id),revision:events.length,history,resolutions,clarifications:[...questions.values()]};
  }
  return {
    create(data) {
      validate(data);
      const key=randomUUID();
      db.prepare('INSERT INTO batches VALUES (?,?)').run(key, JSON.stringify(data));
      return key;
    },
    state(key) {
      return atomic('BEGIN',()=>snapshot(key));
    },
    recordReceipt(key, r) {
      requireThat(validId(r?.id) && validId(r.invoice) && validId(r.customer) && money(r.paise)
        && validDate(r.date) && Object.keys(r).length===5, 'Expected receipt ID, invoice, customer, paise and date.');
      return atomic('BEGIN IMMEDIATE',()=>{
        const state=snapshot(key);
        const {data,done,revision}=state;
        const duplicate=data.receipts.find(x=>x.id.toUpperCase()===r.id.toUpperCase());
        if (duplicate) {
          // Only an exact retry of a previously appended event is idempotent.
          const prior=db.prepare('SELECT audit FROM revisions WHERE batch=? AND receipt=?').get(key,r.id);
          requireThat(prior && JSON.parse(prior.audit).kind!=='clarification' && Object.keys(r).every(k=>r[k]===duplicate[k]),'Receipt ID already exists.');
          return state;
        }
        const old=done.find(x=>x.id===r.invoice);
        requireThat(old?.decision==='Draft' && old.customer===r.customer && r.paise<=old.balance,
          'Check the selected draft, customer and remaining balance.');
        data.receipts.push(r);
        validate(data);
        const updated=reconcile(data,r.invoice);
        requireThat(updated.balance===old.balance-r.paise, 'The receipt needs manual review.');
        const audit={invoice:r.invoice,revision:revision+1,receipt:r.id,decision:old.decision,
          reason:old.reason,traceId:old.traceId,priorBalance:old.balance};
        db.prepare('INSERT INTO revisions VALUES (?,?,?,?)').run(key,revision+1,r.id,JSON.stringify(audit));
        db.prepare('UPDATE batches SET payload=? WHERE id=?').run(JSON.stringify(data),key);
        db.prepare('DELETE FROM results WHERE batch=? AND invoice=?').run(key,r.invoice);
        return snapshot(key);
      });
    },
    resolve(key,request) {
      requireThat(request?.confirmed===true && validId(request.receipt) && validId(request.invoice)
        && Number.isSafeInteger(request.revision) && request.revision>=0 && Object.keys(request).length===5
        && typeof request.evidence==='string' && request.evidence===request.evidence.trim()
        && /^[A-Za-z0-9][A-Za-z0-9 _-]{2,119}$/.test(request.evidence),
        'Choose an invoice and confirm a synthetic evidence reference of 3–120 characters.');
      return atomic('BEGIN IMMEDIATE',()=>{
        const state=snapshot(key);
        const {receipt,invoice,evidence}=request;
        const prior=state.resolutions.find(x=>x.receipt===receipt);
        if(prior){
          requireThat(prior.invoice===invoice && prior.evidence===evidence && prior.revision===request.revision+1,
            'This receipt has already been resolved. Reload the ledger.');
          return state;
        }
        const {data,done,revision}=state;
        requireThat(request.revision===revision,'The ledger changed. Reload and review the new balance.');
        const question=state.clarifications.find(q=>q.receipt===receipt);
        const row=data.receipts.find(r=>r.id===receipt);
        requireThat(question && row?.invoice===null && question.status!=='blocked'
          && question.options.some(o=>o.invoice===invoice), 'No open question for this allocation.');
        // Recompute under the write lock. The browser cannot supply balances or a payout.
        const plan=planReceipt(data,row);
        const option=plan.options.find(o=>o.invoice===invoice);
        requireThat(plan.status!=='blocked' && option && row.paise<=option.remaining
          && data.receipts.filter(r=>r.id.toUpperCase()===receipt.toUpperCase()).length===1,
          'Cannot verify this receipt. Keep it on hold.');
        const {customer,note,paise}=row;
        const target=data.invoices.find(i=>i.id===invoice);
        requireThat(target?.customer===customer && !target.disputed,'Invoice and customer do not match.');
        const before=reconcile(data,invoice);
        requireThat(target.paise-before.paid===option.remaining && option.after===option.remaining-paise
          && option.after>=0,'Balance has changed.');
        // A previously unallocated receipt held every invoice of this payer, including case variants.
        const affected=data.invoices.filter(i=>i.customer.toUpperCase()===customer.toUpperCase()).map(i=>i.id);
        const retired=done.filter(old=>affected.includes(old.id)).map(old=>({
          kind:'clarification',revision:revision+1,invoice:old.id,decision:old.decision,reason:old.reason,
          receipt,traceId:old.traceId,priorBalance:old.balance
        }));
        const event={kind:'clarification',receipt,invoice,customer,paise,revision:revision+1,
          note,question:plan.question,evidence,affected,retired};
        row.invoice=invoice;
        delete row.note;
        validate(data);
        const after=reconcile(data,invoice);
        requireThat(after.paid===before.paid+paise && (after.balance===null||after.balance===option.after),
          'Payment conflict. Keep this receipt on hold.');
        db.prepare('INSERT INTO revisions VALUES (?,?,?,?)').run(key,revision+1,receipt,JSON.stringify(event));
        db.prepare('UPDATE batches SET payload=? WHERE id=?').run(JSON.stringify(data),key);
        const discard=db.prepare('DELETE FROM results WHERE batch=? AND invoice=?');
        for (const id of affected) discard.run(key,id);
        return snapshot(key);
      });
    },
    async step(key) {
      const {data,pending,revision} = this.state(key);
      if (!pending.length) return this.state(key);
      const id = pending[0];
      const inspect=async customer=>{
        const notes=[];
        const window=new Set(reviewWindow(data,customer));
        for(const [index,r] of data.receipts.entries()) {
          if(!window.has(r)) continue;
          const get=()=>db.prepare('SELECT evidence FROM notes WHERE batch=? AND position=?').get(key,index);
          if(!get()){
            const evidence=await inspectNote(data,r,reader);
            db.prepare('INSERT OR IGNORE INTO notes VALUES (?,?,?)').run(key,index,JSON.stringify(evidence));
          }
          notes.push(JSON.parse(get().evidence));
        }
        return notes;
      };
      const result = await traceWork(id, async span => {
        const result = await processOne(data,id,inspect,span);
        result.guard = await span('check_output', () => checkOutput(data,result));
        return result;
      });
      // An older worker must never resurrect a retired reminder after a late receipt.
      db.prepare(`INSERT OR IGNORE INTO results SELECT ?,?,?
        WHERE (SELECT count(*) FROM revisions WHERE batch=?)=?`).run(key,id,JSON.stringify(result),key,revision);
      return this.state(key);
    },
    close:()=>db.close()
  };
}

// Local policy provider uses the previous Omega tool observation to choose a safe action.
// It has no network access, secrets or ability to write arbitrary messages.
async function processOne(data,id,inspect,span) {
  let verified, record, openNotes, compared=false, asked=false;
  const action = {Review:'hold',Settled:'close_paid',Wait:'defer',Draft:'prepare_reminder'};
  const tools = [tool({name:'match_ledger',description:'Match invoice to evidence and check for exceptions.',
    inputSchema:{id:'string'},execute: args=>span('match_ledger',async()=>{
      requireThat(args.id===id,'Invoice out of scope');
      verified = reconcile(data,id);
      verified.notes=[];
      openNotes=reviewWindow(data,verified.customer);
      // No note text or customer identifiers are passed to the policy.
      return {id,decision:verified.decision,needsInvestigation:openNotes.length>0};
    })}),
    tool({name:'compare_allocations',description:'Test candidate allocations without touching the ledger.',
      inputSchema:{id:'string'},execute:args=>span('compare_allocations',async()=>{
        requireThat(args.id===id && verified?.decision==='Review' && openNotes?.length && !compared,'No unresolved payment');
        compared=true;
        verified.notes=await inspect(verified.customer);
        verified.questions=openNotes.map(r=>({receipt:r.id,note:r.note,customer:r.customer,
          paise:r.paise,...planReceipt(data,r)}));
        return {id,decision:'Review',canClarify:verified.questions.some(q=>q.options.length>0)};
      })}),
    tool({name:'request_clarification',description:'Queue an evidence request locally for the reviewer.',
      inputSchema:{id:'string'},execute:args=>span('request_clarification',async()=>{
        requireThat(args.id===id && compared && !asked && verified.questions.some(q=>q.options.length),
          'No safe candidate to review');
        asked=true;
        verified.awaitingEvidence=verified.questions.filter(q=>q.options.length).map(q=>q.receipt);
        return {id,decision:'Review'};
      })})];
  for (const [decision, name] of Object.entries(action)) {
    tools.push(tool({name,description:'Record '+decision+' for a verified invoice.',inputSchema:{id:'string'},
      execute:args=>span(name,async()=>{
        requireThat(args.id===id && verified?.decision===decision && !record,'Unsafe decision');
        requireThat(!openNotes.length || (compared && (asked || !verified.questions.some(q=>q.options.length))),
          'Missing allocation investigation');
        record = {...verified};
        if (decision==='Draft') record.draft = 'Hello, our records as of '+data.asOf+' show '+
          currency(verified.balance)+' outstanding on invoice '+id+' (due '+verified.due+
          '). Could you confirm the expected payment date or share a reference if already paid? Thank you.';
        return {id,decision};
      })}));
  }
  const policy = {
    id:'local-reconciliation',supports:['text'],billing:'free',
    async generate({messages}) {
      // Omega may append a system budget notice after a completed tool result.
      const last=messages.findLast(m=>m.role!=='system');
      const call = name=>({content:'',toolCalls:[{name,id:randomUUID(),arguments:{id}}]});
      if(last.role==='user') return call('match_ledger');
      requireThat(last.role==='tool','Missing tool evidence');
      const observation=JSON.parse(last.content);
      requireThat(observation.id===id && Object.hasOwn(action,observation.decision),'Missing decision');
      if(last.name==='match_ledger') return call(observation.needsInvestigation?'compare_allocations':action[observation.decision]);
      if(last.name==='compare_allocations') return call(observation.canClarify?'request_clarification':'hold');
      if(last.name==='request_clarification') return call('hold');
      return {content:observation.decision};
    }
  };
  const output=await runAgent({name:'InvoicePilot',model:policy.id,tools,
    instructions:'Match one invoice and use the evidence to choose exactly one local action.'},
    'Check '+id,{providers:[policy],maxTurns:10});
  requireThat(record && output.toolResults.length===2+Number(compared)+Number(asked) && output.toolResults.every(t=>t.ok)
    && output.content===record.decision, 'Incomplete Omega run');
  return {...record,traceId:output.traceId,steps:output.toolResults.map(t=>t.name)};
}
