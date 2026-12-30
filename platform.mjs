// Dedicated demonstration process. No network path is shared with the ledger server.
// The pinned fi-core SDK supplies FITracer. A narrow OTLP JSON encoder replaces the
// SDK's legacy 0.1.x exporter, keeping an explicit payload and accounting for partial success.
import { FITracer } from '@traceai/fi-core';
import { ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import { AlwaysOnSampler, BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { openLedger } from './pilot.mjs';
import { heldOutBatches, scoreRows } from './evaluation.mjs';

const project = 'invoicepilot-orbit-synthetic';
const collector = 'https://api.futureagi.com/tracer/v1/traces';
const seed = 20261230;
const scenarios = new Set(['unpaid','split_partial','one_paisa','split_full','prepaid','due_today',
  'future_partial','paid_dispute','excess','wrong_payer','case_mismatch','duplicate','missing_reference','same_customer_hold']);
const allowed = new Set(['Draft','Settled','Wait','Review']);
const nanos = ([s,ns]) => String(BigInt(s)*1000000000n + BigInt(ns));
const attr = (key,v) => ({key, value: typeof v === 'string' ? {stringValue:v} : {intValue:String(v)}});

// Deliberately project only generated span IDs/timestamps, fixed enums and counts.
// Do not serialize an SDK resource, complete report, input, raw attributes, notes or events.
function encode(memory, root, rows) {
  const byID = new Map(memory.getFinishedSpans().map(s => [s.spanContext().spanId,s]));
  const rootID = root.spanContext().spanId;
  const traceId = root.spanContext().traceId;
  const passed = rows.reduce((a,b)=>a+b.passed,0), total = rows.reduce((a,b)=>a+b.total,0);
  function encodeSpan(row) {
    const spanId = row ? row.spanId : rootID;
    const span = byID.get(spanId);
    if (!span || span.status.code !== SpanStatusCode.OK || span.spanContext().traceId !== traceId ||
        span.parentSpanContext?.spanId !== (row ? rootID : undefined)) throw Error('Incomplete trace.');
    const attributes = [
      attr('fi.span.kind',row?'TOOL':'AGENT'),attr('invoicepilot.dataset','synthetic'),
      attr('invoicepilot.checks_passed',row?.passed??passed),attr('invoicepilot.checks_total',row?.total??total)
    ];
    if (row) attributes.push(attr('invoicepilot.scenario',row.input),
      attr('invoicepilot.expected',row.expected),attr('invoicepilot.decision',row.response));
    else attributes.push(attr('invoicepilot.seed',seed),attr('invoicepilot.invoices',rows.length));
    return {traceId,spanId,...(row?{parentSpanId:rootID}:{}),name:span.name,kind:1,
      startTimeUnixNano:nanos(span.startTime),endTimeUnixNano:nanos(span.endTime),attributes,status:{code:1}};
  }
  const spans=[encodeSpan(),...rows.map(encodeSpan)];
  return {resourceSpans:[{
    resource:{attributes:[attr('service.name','invoicepilot'),attr('project_name',project),attr('project_type','observe')]},
    scopeSpans:[{scope:{name:'invoicepilot.synthetic'},spans}]
  }]};
}

async function measure() {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({sampler:new AlwaysOnSampler(),spanProcessors:[new SimpleSpanProcessor(memory)]});
  const tracer = new FITracer({tracer:provider.getTracer('invoicepilot.synthetic'),
    traceConfig:{hideInputs:true,hideOutputs:true,hideInputMessages:true,hideOutputMessages:true}});
  const db = openLedger(':memory:');
  // Anchor the entire batch to one wall-clock reading. Derive every span
  // boundary from the same monotonic clock, including the final child end.
  const epoch = BigInt(Date.now()) * 1_000_000n;
  const origin = process.hrtime.bigint();
  const now = () => {
    const ns = epoch + (process.hrtime.bigint() - origin);
    return [Number(ns / 1_000_000_000n), Number(ns % 1_000_000_000n)];
  };
  const root = tracer.startSpan('InvoicePilot.synthetic_batch',{startTime:now()},ROOT_CONTEXT);
  const parent = trace.setSpan(ROOT_CONTEXT,root);
  const rows = [];
  try {
    const {ledger,expected} = heldOutBatches(seed,1).next().value;
    const key = db.create(ledger);
    for (const invoice of ledger.invoices) {
      const span=tracer.startSpan('reconcile_and_check',{startTime:now()},parent);
      try {
        const {done} = await db.step(key);
        const result = done.find(r=>r.id===invoice.id);
        const ref = expected.find(r=>r.id===invoice.id);
        if (!scenarios.has(ref?.scenario) || !allowed.has(ref.decision) || !allowed.has(result?.decision))
          throw Error('Unexpected sample or decision.');
        const scores = scoreRows([ref],[result]);
        rows.push({input:ref.scenario,expected:ref.decision,response:result.decision,
          passed:scores.filter(c=>c.passed).length,total:scores.length,spanId:span.spanContext().spanId});
        span.setStatus({code:SpanStatusCode.OK});
      } finally { span.end(now()); }
    }
    if (rows.length!==scenarios.size || new Set(rows.map(r=>r.input)).size!==scenarios.size ||
        db.state(key).pending.length) throw Error('Incomplete synthetic batch.');
    root.setStatus({code:SpanStatusCode.OK});
    root.end(now());
    await provider.forceFlush();
    return {rows,payload:encode(memory,root,rows)};
  } finally {
    if (root.isRecording()) root.end(now());
    db.close();
    await provider.shutdown();
  }
}

function auth(env) {
  if (env.INVOICEPILOT_CONFIRM_FREE!=='yes') throw Error('Confirm an authorized free Observe allowance first.');
  if (env.FI_BASE_URL || env.FI_TRACES_URL || env.FI_COLLECTOR_ENDPOINT || env.FI_GRPC_URL)
    throw Error('Custom endpoints are unsupported by this cloud-only demo.');
  const keys=[env.FI_API_KEY,env.FI_SECRET_KEY];
  if (!keys.every(k=>typeof k==='string' && /^[!-~]+$/.test(k))) throw Error('Missing or invalid workspace keys.');
  return {'X-Api-Key':keys[0],'X-Secret-Key':keys[1],'Content-Type':'application/json','Accept':'application/json'};
}

// A 200 may still report rejected spans. Never log remote text or a thrown transport exception.
async function submit(headers,body) {
  let response, ack;
  try {
    response = await fetch(collector,{method:'POST',body,headers,redirect:'error',signal:AbortSignal.timeout(12000)});
  } catch {throw Error('Transport failed. Check Observe before retrying.');}
  if (response.status!==200) throw Error('Collector returned HTTP '+response.status+'. Check Observe before retrying.');
  try {ack = await response.json();} catch {throw Error('Unconfirmed collector response. Check Observe.');}
  if (!ack || Array.isArray(ack) || typeof ack!=='object' ||
      Object.keys(ack).some(k=>k!=='partialSuccess' && k!=='partial_success') || Object.keys(ack).length>1)
    throw Error('Unrecognized collector response. Check Observe.');
  const partial=Object.values(ack)[0];
  if (partial!==undefined && (!partial || typeof partial!=='object' || Array.isArray(partial) ||
      Object.entries(partial).some(([key,value])=>
        ['rejectedSpans','rejected_spans'].includes(key) ? value!==0 && value!=='0' :
        ['errorMessage','error_message'].includes(key) ? value!=='' : true)))
    throw Error('Partial or uncertain acceptance. Check Observe before retrying.');
}

export async function platform(args=[],env={}) {
  if (args.length>1 || (args.length===1 && !['--send','--csv'].includes(args[0])))
    throw Error('Usage: node platform.mjs [--csv | --send]');
  const headers = args[0]==='--send'?auth(env):null;
  const {rows,payload} = await measure();
  if (rows.some(r=>r.total===0 || r.total!==r.passed)) throw Error('Local regression failed. Nothing exported.');
  if (args[0]==='--csv') return ['input,expected,response,local_checks_passed,local_checks_total',
    ...rows.map(r=>[r.input,r.expected,r.response,r.passed,r.total].join(','))].join('\n');
  const spans = payload.resourceSpans[0].scopeSpans[0].spans;
  const body=JSON.stringify(payload);
  const summary = {project,traceId:spans[0].traceId,spans:spans.length,bytes:Buffer.byteLength(body),
    invoices:rows.length,localChecksPassed:rows.reduce((n,r)=>n+r.passed,0),dashboardVerified:false};
  if (!headers) return {...summary,mode:'dry-run',sent:false};
  await submit(headers,body);
  return {...summary,mode:'collector-acknowledged',sent:true};
}

if (import.meta.main) {
  try {
    const result=await platform(process.argv.slice(2),process.env);
    console.log(typeof result==='string'?result:JSON.stringify(result,null,2));
  } catch (error) {
    // No stack traces, remote diagnostics, request details or environment values.
    const message=error instanceof Error && /^(?:Usage: node platform|Confirm an authorized|Custom endpoints|Missing or invalid workspace|Collector returned HTTP |Partial or uncertain|Unrecognized collector|Unconfirmed collector|Transport failed|Local regression failed)/.test(error.message)
      ?error.message:'Demo failed. Verify the local installation and check Observe before retrying.';
    console.error(message);
    process.exitCode=1;
  }
}
