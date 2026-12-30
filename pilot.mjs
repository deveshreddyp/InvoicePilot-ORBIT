import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { runAgent, tool } from '@future-agi/omega-core';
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
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notes (batch TEXT, position INTEGER, evidence TEXT NOT NULL,
      PRIMARY KEY(batch, position));
    CREATE TABLE IF NOT EXISTS results (batch TEXT, invoice TEXT, report TEXT NOT NULL,
      PRIMARY KEY(batch, invoice));`);
  const load = key => {
    const row = db.prepare('SELECT payload FROM batches WHERE id=?').get(key);
    requireThat(row,'Unknown batch');
    return JSON.parse(row.payload);
  };
  return {
    create(data) {
      validate(data);
      const key=randomUUID();
      db.prepare('INSERT INTO batches VALUES (?,?)').run(key, JSON.stringify(data));
      return key;
    },
    state(key) {
      const data = load(key);
      const done = db.prepare('SELECT report FROM results WHERE batch=? ORDER BY rowid').all(key)
        .map(row=>JSON.parse(row.report));
      const pending=data.invoices.filter(i=>!done.some(x=>x.id===i.id));
      const orphans=data.receipts.filter(r=>!data.invoices.some(i=>i.id===r.invoice && i.customer===r.customer));
      return {key,data,done,pending:pending.map(i=>i.id),unallocated:orphans.map(r=>r.id)};
    },
    async step(key) {
      const {data,pending} = this.state(key);
      if (!pending.length) return this.state(key);
      const id = pending[0];
      const inspect=async customer=>{
        const notes=[];
        for(const [index,r] of data.receipts.entries()) {
          if(r.invoice!==null || r.customer!==customer) continue;
          const get=()=>db.prepare('SELECT evidence FROM notes WHERE batch=? AND position=?').get(key,index);
          if(!get()){
            const evidence=await inspectNote(data,r,reader);
            db.prepare('INSERT OR IGNORE INTO notes VALUES (?,?,?)').run(key,index,JSON.stringify(evidence));
          }
          notes.push(JSON.parse(get().evidence));
        }
        return notes;
      };
      const result = await processOne(data,id,inspect);
      // One atomic insert is both the work product and checkpoint. No outbound effects.
      db.prepare('INSERT OR IGNORE INTO results VALUES (?,?,?)').run(key,id,JSON.stringify(result));
      return this.state(key);
    },
    close:()=>db.close()
  };
}

// Local policy provider uses the previous Omega tool observation to choose a safe action.
// It has no network access, secrets or ability to write arbitrary messages.
async function processOne(data,id,inspect) {
  let verified, record;
  const action = {Review:'hold',Settled:'close_paid',Wait:'defer',Draft:'prepare_reminder'};
  const tools = [tool({name:'match_ledger',description:'Match invoice to evidence and check for exceptions.',
    inputSchema:{id:'string'},execute: async args=>{
      requireThat(args.id===id,'Invoice out of scope');
      verified = reconcile(data,id);
      verified.notes=await inspect(verified.customer);
      // Keep raw notes out of the decision provider.
      return {id,decision:verified.decision};
    }})];
  for (const [decision, name] of Object.entries(action)) {
    tools.push(tool({name,description:'Record '+decision+' for a verified invoice.',inputSchema:{id:'string'},
      execute:args=>{
        requireThat(args.id===id && verified?.decision===decision && !record,'Unsafe decision');
        record = {...verified};
        if (decision==='Draft') record.draft = 'Hello, our records as of '+data.asOf+' show '+
          currency(verified.balance)+' outstanding on invoice '+id+' (due '+verified.due+
          '). Could you confirm the expected payment date or share a reference if already paid? Thank you.';
        return {id,decision};
      }}));
  }
  const policy = {
    id:'local-reconciliation',supports:['text'],billing:'free',
    async generate({messages}) {
      const last=messages.at(-1);
      const call = name=>({content:'',toolCalls:[{name,id:randomUUID(),arguments:{id}}]});
      if(last.role==='user') return call('match_ledger');
      requireThat(last.role==='tool','Missing tool evidence');
      const observation=JSON.parse(last.content);
      requireThat(observation.id===id && Object.hasOwn(action,observation.decision),'Missing decision');
      if(last.name==='match_ledger') return call(action[observation.decision]);
      return {content:observation.decision};
    }
  };
  const output=await runAgent({name:'InvoicePilot',model:policy.id,tools,
    instructions:'Match one invoice and use the evidence to choose exactly one local action.'},
    'Check '+id,{providers:[policy]});
  requireThat(record && output.toolResults.length===2 && output.toolResults.every(t=>t.ok)
    && output.content===record.decision, 'Incomplete Omega run');
  return {...record,traceId:output.traceId,steps:output.toolResults.map(t=>t.name)};
}
