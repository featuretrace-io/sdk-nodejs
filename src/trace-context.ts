import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/** Correlation fields the FeatureTrace agent promotes to first-class columns. */
export interface TraceContext {
  traceId: string;
  spanId: string;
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

/** Headers to send on outgoing calls so the next service joins this trace. */
export function propagationHeaders(): Record<string, string> {
  const ctx = currentTrace();
  if (!ctx) return {};

  const headers: Record<string, string> = { [TRACE_ID_HEADER]: ctx.traceId };
  if (ctx.feature) headers[FEATURE_HEADER] = ctx.feature;
  return headers;
}
