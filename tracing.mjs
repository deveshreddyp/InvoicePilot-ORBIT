import { FITracer } from '@traceai/fi-core';
import { ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import { AlwaysOnSampler, BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

// One private provider per invoice. No global registration, external collector, or auto-instrumentation.
// Only operation names, timing and topology leave the in-memory exporter.
export async function traceWork(id, work) {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    sampler: new AlwaysOnSampler(),
    spanProcessors: [new SimpleSpanProcessor(memory)]
  });
  try {
    const tracer = new FITracer({
      tracer: provider.getTracer('invoicepilot'),
      traceConfig: {hideInputs:true, hideOutputs:true, hideInputMessages:true, hideOutputMessages:true}
    });
    const order = [];
    function start(name, kind, context) {
      const span = tracer.startSpan(name, {}, context);
      span.setAttribute('fi.span.kind', kind);
      order.push(span.spanContext().spanId);
      return span;
    }
    async function timed(span, fn) {
      try {
        const value = await fn();
        span.setStatus({code:SpanStatusCode.OK});
        return value;
      } catch (error) {
        // Error text can contain raw invoice data.
        span.setStatus({code:SpanStatusCode.ERROR});
        throw error;
      } finally {
        span.end();
      }
    }
    const root = start('InvoicePilot', 'AGENT', ROOT_CONTEXT);
    const parent = trace.setSpan(ROOT_CONTEXT, root);
    const span = async (name, fn) => {
      if (!root.isRecording()) throw new Error('Invoice trace already closed.');
      if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(name)) {
        throw new Error('Expected a fixed operation name.');
      }
      const kind = name === 'check_output' || name === 'guard' ? 'GUARDRAIL' : 'TOOL';
      return timed(start(name, kind, parent), fn);
    };
    const result = await timed(root, () => work(span));
    if (result.id !== id) throw new Error('Invoice trace scope mismatch.');
    await provider.forceFlush();
    const {traceId, spanId:rootId} = root.spanContext();
    const finished = new Map(memory.getFinishedSpans().map(s => [s.spanContext().spanId, s]));
    const spans = order.map(spanId => {
      const s = finished.get(spanId);
      const parentSpanId = s?.parentSpanContext?.spanId ?? null;
      if (!s || s.spanContext().traceId !== traceId || parentSpanId !== (spanId === rootId ? null : rootId)) {
        throw new Error('Incomplete or inconsistent local trace.');
      }
      const [seconds, nanos] = s.duration;
      return {name:s.name, spanId, parentSpanId, kind:s.attributes['fi.span.kind'],
        status:s.status.code === SpanStatusCode.OK ? 'OK' : 'ERROR',
        ms:Math.round(seconds * 1e6 + nanos / 1000) / 1000};
    });
    return {...result, tracing:{traceId, spans}};
  } finally {
    await provider.shutdown();
  }
}
