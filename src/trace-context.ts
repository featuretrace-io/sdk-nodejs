import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/** Correlation fields the FeatureTrace agent promotes to first-class columns. */
export interface TraceContext {
  traceId: string;
  /** The request's server span: log lines carry it. */
  spanId: string;
  /** The caller's span, from its traceparent header. */
  parentSpanId?: string;
  feature?: string;
  /** Service that opened the trace, copied from the JSON logger. */
  service?: string;
  /**
   * Set by markLongProcess(). The agent forwards the trace on its next tick
   * instead of deciding it in memory.
   */
  longProcess?: boolean;
}

export const TRACE_ID_HEADER = 'x-trace-id';
export const FEATURE_HEADER = 'x-feature';
/** W3C trace context: trace id and the caller's span, so spans nest across services. */
export const TRACEPARENT_HEADER = 'traceparent';

const storage = new AsyncLocalStorage<TraceContext>();

/** The trace of the request currently being handled, if any. */
export function currentTrace(): TraceContext | undefined {
  return storage.getStore();
}

export function runWithTrace<T>(ctx: TraceContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Headers to send on outgoing calls so the next service joins this trace:
 * x-trace-id, x-feature, and traceparent naming parentSpanId (default: the
 * request's span) as the caller. tracedFetch sends them with a client span.
 */
export function propagationHeaders(parentSpanId?: string): Record<string, string> {
  const ctx = currentTrace();
  if (!ctx) return {};

  const headers: Record<string, string> = { [TRACE_ID_HEADER]: ctx.traceId };
  if (ctx.feature) headers[FEATURE_HEADER] = ctx.feature;
  if (/^[0-9a-f]{32}$/.test(ctx.traceId)) {
    headers[TRACEPARENT_HEADER] = `00-${ctx.traceId}-${parentSpanId ?? ctx.spanId}-01`;
  }
  return headers;
}
