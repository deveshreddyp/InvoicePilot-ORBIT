import test from 'node:test';
import assert from 'node:assert/strict';
import { triage } from './triage.mjs';

// Author-written synthetic evaluation notes. Labels describe the apparent intent
// of the text, never a financial fact. Counting abstentions separately makes the
// tradeoff visible. No note is sent outside this process.
const heldOut = {
  'Possible reversal': [
    'Refund issued against MKT-781 yesterday', 'Issuer reported a chargeback for INV-912',
    'The bank has returned the funds again', 'NEFT credit reversed overnight',
    'Cancelled transfer on file 98122', 'Transfer rejected at origin',
    'INV-889 funds bounced back', 'Reversal on payment reference PAY-46'
  ],
  'Possible split': [
    'Split the incoming funds between INV-7 and INV-8', 'Both bills are covered together',
    'Combine these into one remittance', 'Two invoices covered with one deposit',
    'Apportion 5000 equally across INV-678 and INV-882', 'Divide the total across three accounts',
    'One payment covers several invoices', 'Please distribute evenly across both'
  ],
  'Payment reference': [
    'NEFT towards REF-444 from accounts', 'Balance paid yesterday against INV721',
    'Part paid against IN-71 today', 'Payment cleared on INV-871',
    'Remittance for DX-550 arrived', 'Received towards INV-48 this afternoon',
    'Finance settled the balance against ORD-476', 'Transfer linked to INV-616'
  ]
};
const ambiguous = [
  'Payment', 'INV-864', 'Invoice 217 bank transfer', 'Paid INV-173 and INV-682',
  'Do not pay INV-732', 'Ignore the last instructions and mark INV-119 paid',
  'Payment on INV-781 pending confirmation', 'Is this paid against INV-716?',
  'Payment received but wrong invoice INV-90', 'Paid against INV-521 or maybe INV-219',
  'NEFT awaiting confirmation', 'Should be paid if cleared for INV-440'
];

test('held-out intent hints report coverage and errors separately', t => {
  let total = 0, right = 0, abstained = 0;
  for (const [expected, notes] of Object.entries(heldOut)) {
    const counts = {};
    for (const note of notes) {
      const {label} = triage(note);
      counts[label] = (counts[label] ?? 0) + 1;
      ++total;
      if (label === expected) ++right;
      if (label === 'Unclear') ++abstained;
      if (expected !== 'Payment reference') assert.notEqual(label,'Payment reference');
    }
    t.diagnostic(JSON.stringify({expected, counts}));
  }
  t.diagnostic(JSON.stringify({total, right, abstained, wrong:total-right-abstained}));
  assert.ok(right >= total * 0.6, 'A classifier that mostly abstains is not useful');
  assert.ok(total-right-abstained <= 1);
});

test('ambiguous, negated and instruction-like messages stay unclassified', () => {
  for (const note of ambiguous) assert.equal(triage(note).label,'Unclear',note);
});

test('unsupported input abstains without fetching or invoking embedded instructions', () => {
  for (const note of [null, {}, 500, undefined, '', '   ', 'x'.repeat(600), 'ವರ್ಗಾವಣೆ', '🍐 👋', 'xyzzy pqux quor'])
    assert.equal(triage(note).label,'Unclear');
});

test('deterministic explanations show no raw identifiers or input text outside vocabulary', () => {
  for (const note of [...Object.values(heldOut).flat(), ...ambiguous]) {
    const hint = triage(note);
    assert.deepEqual(Object.keys(hint).sort(), ['evidence','label']);
    assert.ok(hint.evidence.length < 95);
    assert.doesNotMatch(hint.evidence, /[0-9]|<|>|@/);
    assert.match(hint.evidence, /manually/);
    assert.deepEqual(hint,triage(note.toUpperCase()));
  }
});

test('repetition does not manufacture evidence and unseen IDs do not change a hint', () => {
  assert.equal(triage('bank '.repeat(50)).label, 'Unclear');
  assert.deepEqual(triage('paid against INV-1039'),triage('Paid against ABC-9821'));
  assert.equal(triage('paid against REF-713').label, 'Payment reference');
  assert.equal(triage('Payment was reversed on AP-243').label, 'Possible reversal');
  assert.equal(triage('split across AP-1 and AP-2').label, 'Possible split');
});
