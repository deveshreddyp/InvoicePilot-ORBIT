import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-cli-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const options = {
    cwd:new URL('.',import.meta.url),
    env:{...process.env, LEDGER_PATH:join(dir,'ledger.sqlite'), NODE_COMPILE_CACHE:join(dir,'cache')}
  };
  const run = (...args)=>spawnSync(process.execPath,['run.mjs',...args],
    {...options, encoding:'utf8', timeout:90000});
  const ok = (...args)=>{
    const result=run(...args);
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim().split('\n').map(line=>JSON.parse(line));
  };
  return {run,ok,options};
}

test('CLI limit counts new decisions only and latest follows creation order',t=>{
  const {ok}=fixture(t);
  const first=ok('example.json','--limit','2');
  assert.equal(first.length,4);
  assert.equal(first[1].balancePaise,2700000);
  assert.ok(first[1].guard.total>0);
  assert.equal(first[1].guard.passed,first[1].guard.total);
  assert.equal(first.at(-1).status,'paused');
  assert.deepEqual(first.at(-1).pending,['INV-107','INV-108','INV-109']);
  const second=ok('example.json','--limit','1');
  assert.notEqual(second[0].key,first[0].key);
  const earlier=ok('--resume',first[0].key,'--limit','1');
  assert.equal(earlier.at(-1).completed,3);
  assert.equal(earlier.at(-1).checked,1);
  const latest=ok('--resume','latest');
  assert.equal(latest[0].key,second[0].key);
  assert.equal(latest[1].traceId,second[1].traceId);
  assert.equal(latest.at(-1).draftBalancePaise,3085000);
  assert.equal(latest.at(-1).status,'complete');
  const repeat=ok('--resume','latest');
  assert.equal(repeat.at(-1).checked,0);
  assert.deepEqual(repeat.slice(1,-1).map(r=>r.traceId),latest.slice(1,-1).map(r=>r.traceId));
});

test('SIGKILL during a paced run, then resume the same stored batch in a new process',async t=>{
  const {ok,options}=fixture(t);
  const child=spawn(process.execPath,['run.mjs','example.json','--delay-ms','10000'],
    {...options,stdio:['ignore','pipe','pipe'],timeout:90000});
  const exited=once(child,'close');
  const lines=createInterface({input:child.stdout});
  const events=[];
  try {
    for await(const line of lines) {
      events.push(JSON.parse(line));
      if(events.length===2) {child.kill('SIGKILL');break}
    }
  } finally {
    lines.close();
    if(!child.killed)child.kill('SIGKILL');
  }
  const [,signal]=await exited;
  if(process.platform!=='win32')assert.equal(signal,'SIGKILL');
  assert.equal(events.length,2);
  const [start,first]=events;
  assert.equal(first.event,'decision');
  const recovered=ok('--resume',start.key);
  assert.equal(recovered[0].saved,1);
  assert.deepEqual(recovered[1],{...first,origin:'saved'});
  const reports=recovered.slice(1,-1);
  assert.deepEqual(reports.map(r=>r.decision),['Draft','Settled','Review','Wait','Draft']);
  assert.equal(new Set(reports.map(r=>r.traceId)).size,5);
  assert.equal(recovered.at(-1).checked,4);
  assert.deepEqual(recovered.at(-1).pending,[]);
});

test('bad CLI arguments fail before creating a batch',t=>{
  const {run}=fixture(t);
  for (const args of [
    ['example.json','--limit','-1'],['example.json','--delay-ms','1.4'],
    ['example.json','--resume','latest'],['--resume','unknown']
  ]){
    const result=run(...args);
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/InvoicePilot:/);
  }
  assert.match(run('--resume','latest').stderr,/No saved batch/);
});
