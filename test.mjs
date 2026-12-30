import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger,validate,reconcile } from './pilot.mjs';
import data from './example.json' with {type:'json'};

test('hard stop after two checkpoints, reopen and resume exactly once', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pilot-'));
  const path=join(dir,'test.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {openLedger} from './pilot.mjs';
    import data from './example.json' with {type:'json'};
    const db=openLedger(process.argv[1]);
    const key=db.create(data);
    await db.step(key);
    const {done}=await db.step(key);
    process.stdout.write(JSON.stringify({key,done}),()=>process.kill(process.pid,'SIGKILL'));
  `,path],{cwd:new URL('.',import.meta.url),encoding:'utf8',timeout:30000});
  if(process.platform!=='win32') assert.equal(child.signal,'SIGKILL',child.stderr);
  const {key,done}=JSON.parse(child.stdout);
  assert.equal(done.length,2);
  const db=openLedger(path);
  try{
    assert.deepEqual(db.state(key).done,done);
    for(let i=0;i<3;i++) await db.step(key);
    const state=db.state(key);
    assert.deepEqual(state.pending,[]);
    assert.deepEqual(state.done.slice(0,2),done);
    assert.deepEqual(state.done.map(r=>r.decision),['Draft','Settled','Review','Wait','Draft']);
    assert.equal(state.done.filter(r=>r.draft).length,2);
    assert.match(state.done[0].draft,/₹27,000\.00/);
    assert.equal(new Set(state.done.map(r=>r.traceId)).size,5);
    assert.deepEqual(await db.step(key),state);
  } finally {db.close()}
});

test('concurrent requests cannot store duplicate drafts',async()=>{
  const db=openLedger();
  try{
    const key=db.create(data);
    await Promise.all([db.step(key),db.step(key)]);
    const {done}=db.state(key);
    assert.equal(done.length,1);
    assert.deepEqual(done[0].steps,['match_ledger','prepare_reminder']);
  }finally{db.close()}
});

for (const [label,modify] of [
  ['duplicate',d=>d.receipts.push({...d.receipts[0],id:'tx-21'})],
  ['wrong payer',d=>d.receipts[0].customer='Nova'],
  ['orphan',d=>d.receipts[0].invoice='UNKNOWN'],
  ['dispute',d=>d.invoices[0].disputed=true],
  ['overpayment',d=>d.receipts[0].paise=4200001]
]) test('hold for review on '+label,async()=>{
  const d=structuredClone(data);
  modify(d);
  const db=openLedger();
  try{
    const [row]=(await db.step(db.create(d))).done;
    assert.equal(row.balance,null);
    assert.equal(row.decision,'Review');
    assert.equal(row.draft,undefined);
    assert.deepEqual(row.steps,['match_ledger','hold']);
  }finally{db.close()}
});

test('reject malformed input before any work',()=>{
  for(const edit of [
    d=>d.invoices[1].id='inv-105',d=>d.invoices[0].paise=0.5,
    d=>d.receipts[0].date='2026-12-30',d=>d.invoices[0].due='2026-02-29',
    d=>d.invoices[1].customer='<script>',d=>d.receipts[0].paise=-1
  ]) {
    const d=structuredClone(data);
    edit(d);
    assert.throws(()=>validate(d));
  }
});

test('sum split payments down to the last paisa and respect due date',()=>{
  const d=structuredClone(data);
  d.receipts.push({...d.receipts[0],id:'TX-23',paise:2699999});
  const check=()=>reconcile(d,'INV-105');
  assert.equal(check().balance,1);
  assert.equal(check().decision,'Draft');
  d.invoices[0].due=d.asOf;
  assert.equal(check().decision,'Wait');
  d.receipts.at(-1).paise++;
  assert.equal(check().decision,'Settled');
});
