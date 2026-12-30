import assert from 'node:assert/strict';
import test from 'node:test';
import { FITracer } from '@traceai/fi-core';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { traceWork } from './tracing.mjs';

test('real FITracer spans wrap the work and omit raw inputs and outputs', async t => {
  const start = t.mock.method(FITracer.prototype, 'startSpan');
  const network = t.mock.method(globalThis, 'fetch', () => { throw Error('Network forbidden'); });
  const result = await traceWork('INV-private', async span => {
    const value = await span('match_ledger', async () => 'raw remittance note');
    assert.equal(value, 'raw remittance note');
    await span('hold', () => 1);
    await span('check_output', () => true);
    return {id:'INV-private', traceId:'original', decision:'Review'};
  });
  assert.equal(result.traceId, 'original');
  assert.equal(start.mock.callCount(), 4);
  assert.equal(network.mock.callCount(), 0);
  const {traceId, spans} = result.tracing;
  assert.match(traceId, /^[0-9a-f]{32}$/);
  assert.deepEqual(spans.map(s => s.name), ['InvoicePilot', 'match_ledger', 'hold', 'check_output']);
  assert.deepEqual(spans.map(s => s.kind), ['AGENT', 'TOOL', 'TOOL', 'GUARDRAIL']);
  assert.equal(spans[0].parentSpanId, null);
  for (const s of spans) {
    assert.match(s.spanId, /^[0-9a-f]{16}$/);
    if (s !== spans[0]) assert.equal(s.parentSpanId, spans[0].spanId);
    assert.equal(s.status, 'OK');
    assert.ok(Number.isFinite(s.ms) && s.ms >= 0);
  }
  assert.doesNotMatch(JSON.stringify(result.tracing), /INV-private|raw remittance/);
});

test('interleaved work is isolated and each provider closes even on failure', async t => {
  const shutdown = t.mock.method(BasicTracerProvider.prototype, 'shutdown');
  const jobs = Array.from({length:16}, (_, i) => traceWork(i, async span => {
    await span('job_' + i, () => new Promise(resolve => setImmediate(resolve)));
    if (i === 0) await span('check_output', () => { throw Error('unsafe'); });
    return {id:i};
  }));
  const [failed, ...done] = await Promise.allSettled(jobs);
  assert.equal(failed.status, 'rejected');
  assert.match(failed.reason.message, /unsafe/);
  assert.equal(shutdown.mock.callCount(), jobs.length);
  assert.equal(new Set(done.map(r => r.value.tracing.traceId)).size, done.length);
  for (const {value} of done) {
    const [root, step] = value.tracing.spans;
    assert.equal(value.tracing.spans.length, 2);
    assert.equal(step.name, 'job_' + value.id);
    assert.equal(step.parentSpanId, root.spanId);
  }
});

test('a closed trace rejects further work and cannot be attached to another invoice', async () => {
  let late;
  await traceWork('X', async span => { late = span; return {id:'X'}; });
  await assert.rejects(late('hold', () => 1), /closed/);
  await assert.rejects(traceWork('X', () => ({id:'Y'})), /scope mismatch/);
});
