import test from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './platform.mjs';

const fixture={INVOICEPILOT_CONFIRM_FREE:'yes',FI_API_KEY:'example-api-stub',FI_SECRET_KEY:'example-secret-stub'};

test('default and CSV modes use a fixed synthetic batch and never contact a service',async t=>{
  const fetch = t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected request');});
  const preview = await platform([],fixture);
  assert.equal(preview.mode,'dry-run');
  assert.equal(preview.sent,false);
  assert.equal(preview.dashboardVerified,false);
  assert.equal(preview.invoices,14);
  assert.equal(preview.spans,15);
  assert.equal(preview.localChecksPassed,70);
  assert.ok(preview.bytes>0 && preview.bytes<65536);
  const csv=await platform(['--csv'],fixture);
  const [header,...rows]=csv.split('\n');
  assert.equal(header,'input,expected,response,local_checks_passed,local_checks_total');
  assert.equal(rows.length,14);
  for (const row of rows) assert.match(row,/^[a-z_]+,(Review|Draft|Wait|Settled),\1,5,5$/);
  assert.equal(fetch.mock.callCount(),0);
});

test('no implicit sending, arbitrary input files or endpoint overrides',async t=>{
  const fetch = t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected request');});
  for (const [args,env] of [[['--send'],{}],[['--send'],{INVOICEPILOT_CONFIRM_FREE:'yes'}],
    [['--send'],{...fixture,FI_BASE_URL:'https://example.invalid'}],[['--send','--csv'],fixture],
    [['customer.json'],fixture],[['--send'],{...fixture,FI_SECRET_KEY:'bad\nvalue'}]]) {
    await assert.rejects(platform(args,env));
  }
  assert.equal(fetch.mock.callCount(),0);
});

test('mock collector gets one minimized OTLP batch and no raw ledger, local evidence or credentials in body',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({}));
  const proof=await platform(['--send'],fixture);
  assert.equal(fetch.mock.callCount(),1);
  const [url,request]=fetch.mock.calls[0].arguments;
  assert.equal(url,'https://api.futureagi.com/tracer/v1/traces');
  assert.equal(request.redirect,'error');
  assert.equal(request.method,'POST');
  assert.equal(request.headers['X-Api-Key'],fixture.FI_API_KEY);
  assert.equal(request.headers['X-Secret-Key'],fixture.FI_SECRET_KEY);
  assert.doesNotMatch(request.body,/example-api|example-secret|INV-|TX-|\bnotes?\b|₹|Reversed payment|\bHello\b|trace_|\bcustomer\b|\bpaise\b/i);
  const [{resource,scopeSpans}]=JSON.parse(request.body).resourceSpans;
  assert.equal(resource.attributes.find(a=>a.key==='project_name').value.stringValue,proof.project);
  const [root,...children]=scopeSpans[0].spans;
  assert.equal(root.traceId,proof.traceId);
  assert.match(root.traceId,/^[a-f0-9]{32}$/);
  assert.equal(children.length,14);
  let previousEnd = BigInt(root.startTimeUnixNano);
  for(const child of children) {
    assert.equal(child.traceId,root.traceId);
    assert.equal(child.parentSpanId,root.spanId);
    assert.ok(BigInt(child.startTimeUnixNano)>=BigInt(root.startTimeUnixNano));
    assert.ok(BigInt(child.startTimeUnixNano)>=previousEnd);
    assert.ok(BigInt(child.endTimeUnixNano)>=BigInt(child.startTimeUnixNano));
    assert.ok(BigInt(child.endTimeUnixNano)<=BigInt(root.endTimeUnixNano));
    previousEnd = BigInt(child.endTimeUnixNano);
  }
  assert.equal(proof.mode,'collector-acknowledged');
  assert.equal(proof.dashboardVerified,false);
});

test('uncertain, rejected or partial responses fail without automatic retries or remote error leakage',async t=>{
  const responses=[
    ()=>Response.json({partialSuccess:{rejectedSpans:'1'}}),
    ()=>Response.json({partial_success:{rejected_spans:0,error_message:'do-not-print'}}),
    ()=>Response.json({status:'do-not-print'}),()=>new Response('do-not-print',{status:401}),
    ()=>new Response('do-not-print'),()=>{throw Error('do-not-print');}
  ];
  const patterns=[/Partial/,/Partial/,/Unrecognized/,/401/,/Unconfirmed/,/Transport/];
  let index=0;
  const fetch=t.mock.method(globalThis,'fetch',()=>responses[index++]());
  for (let i=0;i<responses.length;i++) {
    await assert.rejects(platform(['--send'],fixture),e=>!e.message.includes('do-not-print') && patterns[i].test(e.message));
    assert.equal(fetch.mock.callCount(),i+1);
  }
});
