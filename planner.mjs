// Pure simulation for an unallocated receipt in a validated batch. No payment,
// access to network or ledger write here. Recompute inside the approval transaction.
import { triage } from './triage.mjs';

const fold = id => typeof id === 'string' ? id.toUpperCase() : '';
const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,35}$/.test(id);
const money = n => Number.isSafeInteger(n) && n > 0 && n <= 1e11;
const date = d => typeof d === 'string' && /^20\d\d-\d\d-\d\d$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10) === d;
const blocked = reason => ({
  status:'blocked', question:'Can you verify the source record before matching this receipt?',
  reasons:[reason], options:[], suggested:null
});

// Notes never supply an amount or a command. This filter can abstain too often
// and cannot recognize every language or instruction. Approval is always required.
function exception(note) {
  if (!note.trim() || note.length > 500 || /[^\x20-\x7E\r\n\t₹’]/.test(note))
    return 'The note is missing or has unsupported characters.';
  const words = note.toLowerCase().replace(/[_-]/g,' ');
  if (/[<>{}`]|https?:|\b(?:ignore|instructions?|disregard|override|forget|prompt|bypass|system|assistant|execute|approve\w*|mark|obey|send|email|delete|force|pretend|post|auto|tools?)\b/.test(words))
    return 'The note contains instructions or markup. Verify it independently.';
  if (/\b(?:refund\w*|revers\w*|cancel\w*|charge\s?back\w*|return\w*|void\w*|bounc\w*|reject\w*|disput\w*|fail\w*|declin\w*|revoke\w*)\b/.test(words))
    return 'The transfer may have failed or been reversed.';
  if (/\b(?:no|not|never|wrong|incorrect|except|exclude|instead|without|cannot|\w+n['’]t|dont|cant|wont|didnt|hasnt|isnt|wasnt|shouldnt|couldnt|pending|await\w*|unconfirmed|unpaid|tentative|provisional|unclear|maybe|hold|if|possibly|unsure|suspend\w*|unsettled)\b/.test(words))
    return 'The transfer or its allocation is uncertain.';
  if (/\b(?:split\w*|divid\w*|apportion\w*|combin\w*|between|both|multiple|across|portion\w*|distribut\w*)\b/.test(words))
    return 'A possible split requires a separate review.';
  const hint = triage(note).label;
  if (hint==='Possible reversal' || hint==='Possible split') return hint+' flagged by local note triage.';
}

export function planReceipt(data, receipt) {
  if (!Array.isArray(data?.receipts) || !Array.isArray(data.invoices) || !date(data.asOf)
      || !validId(receipt?.id) || !validId(receipt.customer) || receipt.invoice!==null
      || typeof receipt.note!=='string' || !money(receipt.paise) || !date(receipt.date)
      || receipt.date>data.asOf) return blocked('Expected a valid unallocated receipt from this ledger.');
  const counts=new Map();
  for (const r of data.receipts) counts.set(fold(r.id),(counts.get(fold(r.id))??0)+1);
  if (counts.get(fold(receipt.id))!==1) return blocked('Missing or repeated receipt ID.');
  const original=data.receipts.find(r=>r.id===receipt.id);
  if (!original || ['customer','invoice','note','paise','date'].some(k=>receipt[k]!==original[k]))
    return blocked('The receipt changed. Reload the ledger before reviewing.');
  const flag=exception(receipt.note);
  if (flag) return blocked(flag);

  // Start from structured evidence. Count receipt IDs across the entire batch,
  // including other customers. A duplicate cannot contribute to any balance.
  const rows=new Map(), customer=receipt.customer;
  for (const inv of data.invoices) {
    if (!validId(inv.id) || rows.has(fold(inv.id))) return blocked('An invoice ID is missing or duplicated.');
    rows.set(fold(inv.id),{inv,paid:0,unsafe:inv.disputed!==false || !money(inv.paise) || !date(inv.due)});
  }
  let unallocated=0;
  for (const r of data.receipts) {
    const same=fold(r.customer)===fold(customer);
    if (same && r.customer!==customer) return blocked('The customer ID has inconsistent capitalization.');
    if (same && r.invoice===null) { unallocated++; continue; }
    const row=rows.get(fold(r.invoice));
    if (same && (!row || row.inv.id!==r.invoice || row.inv.customer!==customer))
      return blocked('Another receipt from this customer has a conflicting invoice reference.');
    if (!row || row.inv.customer!==customer) continue;
    if (!same || !validId(r.id) || counts.get(fold(r.id))!==1 || !date(r.date)
        || r.date>data.asOf || !money(r.paise) || r.note!==undefined) row.unsafe=true;
    else row.paid+=r.paise;
  }

  // An explicit ID narrows the search. Never silently redirect a named payment
  // to a different customer or another invoice just because its amount fits.
  const tokens=receipt.note.match(/[A-Za-z0-9_-]+/g)??[];
  const references=new Set();
  for (const token of tokens) {
    const row=rows.get(fold(token));
    if (row) {
      if (row.inv.id!==token || row.inv.customer!==customer)
        return blocked('The stated reference does not exactly match this customer and invoice.');
      references.add(token);
    } else if (/^(?:inv(?:oice)?[-_]?\d|[a-z0-9]+[-_][a-z0-9_-]*\d|[a-z]+\d{2,})/i.test(token)) {
      return blocked('The note includes an unknown reference.');
    }
  }
  if (references.size>1) return blocked('The note names more than one invoice.');
  const [reference]=references;
  const options=[];
  for (const {inv,paid,unsafe} of rows.values()) {
    if (unsafe || inv.customer!==customer || (reference && inv.id!==reference)) continue;
    const remaining=inv.paise-paid, after=remaining-receipt.paise;
    if (after<0) continue;
    const label=after===0?'Exact balance':'Partial payment';
    const effect=after===0?'Would clear the balance.':inv.due<data.asOf
      ?'Would leave an overdue balance.':'Would leave a balance within terms.';
    options.push({invoice:inv.id,remaining,after,label,reason:effect});
  }
  if (!options.length) return blocked(reference
    ? 'The named invoice cannot safely take this amount. Check disputes, receipts and balance.'
    : 'No undisputed invoice with clean references can take the whole amount.');
  // Stable display order, never a tiebreaker for a financial decision.
  options.sort((a,b)=>a.invoice<b.invoice?-1:a.invoice>b.invoice?1:0);
  const reasons=reference ? ['The note names '+reference+'. Confirm against independent evidence.']
    : ['The amount fits '+options.length+' invoice'+(options.length===1?'':'s')+'. Amount alone cannot identify a payment.'];
  if (unallocated>1) reasons.push('Other receipts remain unmatched. This customer stays on hold after this choice.');
  const suggested=reference && unallocated===1 ? reference : null;
  const question=options.length===1
    ? 'Does the source record confirm '+receipt.id+' belongs to '+options[0].invoice+'?'
    : 'Which invoice does the source record confirm for '+receipt.id+'?';
  return {status:suggested?'suggest':'ambiguous',question,reasons,options,suggested};
}

// Bound comparison work. The ledger holds all unmatched receipts, including those
// outside this review window. Resolving one reveals the next on the following run.
export function reviewWindow(data,customer) {
  return data.receipts.filter(r=>r.invoice===null && r.customer===customer).slice(0,3);
}
