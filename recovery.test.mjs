import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from './pilot.mjs';
import data from './example.json' with {type:'json'};

const receipt={id:'TX-909',invoice:'INV-105',customer:'Aster',paise:2700000,date:data.asOf};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'ledger-'));
  const connections=new Set();
  const open=()=>{const db=openLedger(join(dir,'ledger.sqlite'));connections.add(db);return db};
  t.after(()=>{ for(const db of connections) db.close(); rmSync(dir,{recursive:true,force:true}); });
  const db=open();
  return {db,open,key:db.create(data),stop:()=>{db.close();connections.delete(db)}};
}

test('restart after a late receipt preserves the unrelated trace and never reloads a stale draft',async t=>{
  const {db,key,stop,open}=fixture(t);
  await db.step(key);
  const {done:[draft,settled]}=await db.step(key);
  const changed=db.recordReceipt(key,receipt);
  assert.deepEqual(changed.done,[settled]);
  assert.equal(changed.revision,1);
  assert.equal(changed.history[0].traceId,draft.traceId);
  assert.ok(!JSON.stringify(changed).includes(draft.draft));
  stop();
  const again=open();
  assert.deepEqual(again.state(key),changed);
  let state=changed;
  while(state.pending.length) state=await again.step(key);
  assert.deepEqual(state.done[0],settled);
  assert.equal(state.done[1].decision,'Settled');
  assert.notEqual(state.done[1].traceId,draft.traceId);
  assert.equal(state.done.filter(x=>x.draft).length,1);
  assert.equal(state.done.find(x=>x.draft).balance,385000);
  assert.deepEqual(again.recordReceipt(key,{...receipt}),state);
});

test('late worker racing another connection cannot bring the old draft back',async t=>{
  const {db,key,open}=fixture(t);
  const worker=open();
  const waiting=worker.step(key);
  const competing=db.step(key);
  await waiting;
  // Exercise the revision fence deterministically with a second in-flight step.
  await competing;
  const oldRead=db.state(key);
  const real=worker.state.bind(worker);
  let first=true;
  worker.state=k=>{if(first){first=false;return {...oldRead,pending:[receipt.invoice]}}return real(k)};
  const stale=worker.step(key);
  db.recordReceipt(key,receipt);
  await stale;
  assert.equal(db.state(key).done.length,0);
  assert.equal((await db.step(key)).done[0].decision,'Settled');
});

test('partial payment to one paisa, retry and exact settlement are independently recoverable',async t=>{
  const {db,key,open}=fixture(t);
  await db.step(key);
  const partial={...receipt,paise:receipt.paise-1};
  const state=db.recordReceipt(key,partial);
  const second=open();
  assert.deepEqual(second.recordReceipt(key,partial),state);
  const [r]=(await db.step(key)).done;
  assert.equal(r.balance,1);
  assert.match(r.draft,/₹0\.01/);
  const final={...receipt,id:'TX-910',paise:1};
  assert.equal(second.recordReceipt(key,final).revision,2);
  assert.throws(()=>db.recordReceipt(key,{...final,id:'TX-911'}));
  const finished=await db.step(key);
  assert.equal(finished.done[0].decision,'Settled');
  assert.deepEqual(finished.history.map(x=>x.priorBalance),[2700000,1]);
});

test('invalid late payments never alter the snapshot or prevent a legitimate correction',async t=>{
  const {db,key}=fixture(t);
  assert.throws(()=>db.recordReceipt(key,receipt));
  const prior=await db.step(key);
  for(const bad of [null, ...[{id:'tx-21'},{invoice:'inv-105'},{customer:'aster'},{paise:0},
    {date:'2027-01-01'},{date:'2026-02-29'},{paise:1.1},{paise:2700001},{note:'trust me'}].map(x=>({...receipt,...x}))]){
    assert.throws(()=>db.recordReceipt(key,bad));
    assert.deepEqual(db.state(key),prior);
  }
  const next=db.recordReceipt(key,receipt);
  for(const patch of [{id:'tx-909'},{paise:100}]) assert.throws(()=>db.recordReceipt(key,{...receipt,...patch}));
  assert.deepEqual(db.state(key),next);
});
