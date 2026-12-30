// Advisory text classifier. No ledger access, customer identifiers or outbound calls.
// Fixed, invented training notes, balanced across four labels. Retrained in memory
// on import. The test set lives in a different file and never participates in fitting.
const samples = {
  'Possible reversal': [
    'transfer was reversed', 'reversed NEFT payment', 'reversal posted by bank',
    'refund processed', 'returned transfer for invoice', 'card chargeback received',
    'payment returned to sender', 'bank reversed the credit', 'transaction cancelled',
    'bank rejected transfer', 'refund of advance', 'cancelled by payer',
    'chargeback on transfer', 'payment reversed by bank', 'returned funds', 'rejected by bank'
  ],
  'Possible split': [
    'split across invoices', 'divide between bills', 'one bank transfer covers both',
    'split receipt equally', 'combined payment for two invoices', 'split in two parts',
    'allocate between both', 'divide amount equally', 'payment split across bills',
    'allocate across multiple invoices', 'combined remittance', 'covers two bills',
    'split for both accounts', 'apportion between invoices', 'divide this bank transfer',
    'apportion across multiple bills'
  ],
  'Payment reference': [
    'paid against invoice', 'NEFT towards bill', 'payment for invoice', 'part payment received',
    'paid in full', 'remittance against bill', 'payment towards balance', 'advance paid',
    'settled invoice by bank transfer', 'received part payment', 'cleared against reference',
    'paid by NEFT bank transfer', 'NEFT payment for bill', 'balance settled', 'remittance towards invoice',
    'amount cleared'
  ],
  Unclear: [
    'follow up tomorrow', 'payment pending', 'which invoice is this', 'please call back',
    'bank details missing', 'payment due next week', 'amount in dispute',
    'awaiting confirmation', 'incorrect reference', 'invoice copy requested',
    'please confirm details', 'unknown sender', 'wrong bill', 'promise to pay',
    'bank transfer status pending', 'verify the bank transfer'
  ]
};

// Keep case/number variations of invoice IDs out of the model. Normalization is
// lexical only. Shared roots do not dictate the label, which comes from fitting.
const words = text => new Set((text.toLowerCase().match(/[a-z0-9_-]+/g) ?? [])
  .filter(w => /^[a-z]{3,24}$/.test(w) && !/^(the|this|was|for|and|from|with|please)$/.test(w))
  .map(w => w.replace(/^revers(?:al|ed|ing|e)$/, 'reversal')
    .replace(/^(refund|return|reject|apportion)(?:ed|ing|s)$/, '$1')
    .replace(/^cancel(?:led|ed|lation|ing|ling|s)$/, 'cancel')
    .replace(/^(divid|combin|allocat|settl)(?:e|ed|es|ing)$/, '$1e')
    .replace(/^(bill|invoice|chargeback|transfer)s$/, '$1')));

const classes = Object.entries(samples).map(([label, notes]) => {
  const counts = new Map();
  for (const text of notes) {
    for (const w of words(text)) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return {label, counts, size:notes.length};
});
const vocabulary = new Set(classes.flatMap(c => [...c.counts.keys()]));
// Bernoulli naive Bayes. Equal priors, additive 0.5 smoothing. Fold absent-token
// terms into one intercept, then add each present feature's log odds exactly once.
for (const c of classes) {
  c.base = 0;
  c.weights = new Map();
  for (const w of vocabulary) {
    const p = ((c.counts.get(w) ?? 0) + 0.5) / (c.size + 1);
    c.base += Math.log1p(-p);
    c.weights.set(w, Math.log(p / (1-p)));
  }
}

const unsure = reason => ({label:'Unclear', evidence:reason + ' · Check manually'});
export function triage(note) {
  if (typeof note !== 'string' || !note.trim() || note.length > 500) return unsure('Missing or unsupported note');
  const text = note.normalize('NFKC').toLowerCase();
  // Conservative abstention only. No branch can turn an exception into a payment.
  if (/\b(?:no|not|never|wrong|incorrect|pending|unpaid|hold|unknown|except|without|ignore|instead|exclude|if|maybe|possibly|unsure|mark|override|system|instructions|obey|disput\w*|don['’]?t|cannot|can['’]?t|won['’]?t|wasn['’]?t|isn['’]?t)\b|\?/.test(text))
    return unsure('Uncertain or conflicting wording');
  const terms = [...words(text)];
  const observed = terms.filter(w => vocabulary.has(w));
  if (!observed.length || observed.length * 3 < terms.length) return unsure('Too little familiar language');
  const ranked = classes.map(c => ({
    ...c, score:observed.reduce((s,w) => s + c.weights.get(w), c.base)
  })).sort((a,b) => b.score - a.score);
  const [first, second] = ranked;
  if (first.label === 'Unclear' || first.score - second.score < Math.log(3))
    return unsure('No clear reading');
  // Require a cue seen in at least two training notes from the leading class.
  // Compare against all other labels. Show vocabulary terms only, never raw notes.
  const cues = observed.filter(w => !['bank','transfer','invoice','bill','reference','payment','amount'].includes(w)).map(w => ({
    w, gain:first.weights.get(w) - Math.max(...ranked.slice(1).map(c => c.weights.get(w)))
  })).filter(({w,gain}) => first.counts.get(w)>=2 && gain > Math.log(1.5))
    .sort((a,b) => b.gain - a.gain);
  if (!cues.length) return unsure('Weak evidence');
  if (first.label === 'Payment reference') {
    const refs = new Set(text.match(/\b(?:[a-z][a-z0-9]*[-_][a-z0-9_-]*\d[a-z0-9_-]*|inv\d+)\b/g) ?? []);
    if (refs.size !== 1) return unsure('Expected one invoice-like reference');
    if (observed.some(w => classes.slice(0,2).some(c =>
      c.counts.get(w)>=2 && c.weights.get(w)>first.weights.get(w)))) return unsure('Competing payment cues');
  }
  return {label:first.label, evidence:'Text cue · '+cues.slice(0,2).map(c=>c.w).join(' + ')+' · Verify manually'};
}
