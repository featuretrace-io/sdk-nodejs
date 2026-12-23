import { callMade } from './metrics';
import { resourceOf } from './resource';
import { flushOnStop, isStopping } from './shutdown';
import { TraceContext, currentTrace, newSpanId, propagationHeaders } from './trace-context';

/**
 * Spans, sent to the FeatureTrace Agent as OTLP/HTTP JSON.
 *
 * Spans are on when OTEL_EXPORTER_OTLP_ENDPOINT (the agent's OTLP/HTTP
 * address, for example http://featuretrace-agent:4318) or
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set. traceMiddleware opens one server
 * span per request; tracedFetch adds a client span per call and sends the
 * W3C traceparent header, so the next service's span nests under it. The
 * agent judges a trace's spans and logs together.
 */

export const SDK_VERSION = '0.5.0';

/** OpenTelemetry span kinds, numbered as OTLP numbers them. */
export const SpanKind = { Internal: 1, Server: 2, Client: 3 } as const;
export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

// Wall-clock nanoseconds with hrtime precision: hrtime plus an offset.
//
// Date.now() alone cannot give the offset. It drops everything below a
// millisecond, so an offset read from it is up to 1 ms behind, for the life of
// the process: this service's spans then end before those of the services it
// called have started. performance.timeOrigin is precise to the microsecond.
//
// hrtime is also CLOCK_MONOTONIC, which stops while the machine is suspended and
// does not follow wall-clock steps. Each reading therefore checks the offset
// against Date.now(), which puts the wall clock inside one known millisecond,
// and moves it only as far as needed to agree. Repeated readings narrow it down.
const MS_NS = 1_000_000n;
let monoToWallNs =
  BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6)) - process.hrtime.bigint();

/** @internal The wall clock, in nanoseconds, at an hrtime reading just taken. */
export function wallNs(mono: bigint = process.hrtime.bigint()): bigint {
  const wall = BigInt(Date.now()) * MS_NS;
  // Date.now() ran between mono and this second reading, however long that took.
  const lowest = wall - process.hrtime.bigint();
  const highest = wall + MS_NS - mono;
  if (monoToWallNs < lowest) monoToWallNs = lowest;
  else if (monoToWallNs > highest) monoToWallNs = highest;
  return monoToWallNs + mono;
}

/** @internal wallNs as RFC 3339 with nanoseconds, so logs line up with spans. */
export function wallTimestamp(): string {
  const ns = wallNs();
  const seconds = new Date(Number(ns / MS_NS)).toISOString().slice(0, 19);
  return `${seconds}.${(ns % 1_000_000_000n).toString().padStart(9, '0')}Z`;
}

const W3C_TRACE_ID = /^[0-9a-f]{32}$/;
const W3C_SPAN_ID = /^[0-9a-f]{16}$/;

/** A W3C trace id: 32 lowercase hex, not all zero. Only those travel on spans. */
export function isW3CTraceId(id: string | undefined): id is string {
  return !!id && W3C_TRACE_ID.test(id) && !/^0+$/.test(id);
}

/** Reads "00-<trace id>-<parent span id>-<flags>". */
export function parseTraceparent(value: string | undefined): { traceId: string; parentSpanId: string } | undefined {
  const parts = (value ?? '').trim().toLowerCase().split('-');
  if (parts.length < 4 || parts[0].length !== 2 || parts[0] === 'ff') return undefined;
  const [, traceId, parentSpanId] = parts;
  if (!isW3CTraceId(traceId) || !W3C_SPAN_ID.test(parentSpanId) || /^0+$/.test(parentSpanId)) return undefined;
  return { traceId, parentSpanId };
}

export function formatTraceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

/** One timed operation of a trace. end() hands it to the exporter. */
export class Span {
  private readonly startMono = process.hrtime.bigint();
  readonly startNs = wallNs(this.startMono);
  private endNs = 0n;
  private readonly attributes: Record<string, string> = {};
  private errorMessage: string | undefined;
  private ended = false;

  constructor(
    readonly traceId: string,
    readonly spanId: string,
    readonly parentSpanId: string | undefined,
    public name: string,
    readonly kind: SpanKind,
    private readonly trace?: TraceContext,
  ) {}

  setAttribute(key: string, value: unknown): void {
    if (value === undefined || value === null) return;
    this.attributes[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }

  /** Marks the span failed; the agent keeps error traces when its policy does. */
  setError(message: string): void {
    this.errorMessage = message;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    // The duration comes from the monotonic clock alone, so a wall-clock
    // step during the span cannot make it negative.
    this.endNs = this.startNs + (process.hrtime.bigint() - this.startMono);
    if (this.trace?.feature) this.attributes['featuretrace.feature'] = this.trace.feature;
    if (isW3CTraceId(this.traceId)) exporter()?.add(this);
  }

  /** @internal OTLP/JSON: hex ids, nanosecond strings. */
  toOtlp(): Record<string, unknown> {
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: this.startNs.toString(),
      endTimeUnixNano: this.endNs.toString(),
      attributes: Object.entries(this.attributes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({ key, value: { stringValue: value } })),
      status: this.errorMessage === undefined ? { code: 0 } : { code: 2, message: this.errorMessage },
    };
  }

  /** @internal */
  get service(): string {
    return this.trace?.service || defaultService;
  }
}

/**
 * fetch on the current request's trace: a client span around the call, and
 * the propagation headers (traceparent, x-trace-id, x-feature). Outside a
 * request it is plain fetch, measured as http.client.request.duration like
 * the others.
 */
export async function tracedFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const trace = currentTrace();
  const url = new URL(String(input));
  const method = (init.method ?? 'GET').toUpperCase();
  if (!trace) return measuredFetch(method, url, init);
  const span = new Span(trace.traceId, newSpanId(), trace.spanId, `${method} ${url.host}`, SpanKind.Client, trace);
  span.setAttribute('http.request.method', method);
  span.setAttribute('server.address', url.host);
  span.setAttribute('url.full', `${url.origin}${url.pathname}`);
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(propagationHeaders(span.spanId))) headers.set(key, value);
  try {
    const res = await measuredFetch(method, url, { ...init, headers });
    span.setAttribute('http.response.status_code', String(res.status));
    if (res.status >= 500) span.setError(`HTTP ${res.status}`);
    return res;
  } catch (err) {
    span.setError(String(err));
    throw err;
  } finally {
    span.end();
  }
}

async function measuredFetch(method: string, url: URL, init: RequestInit): Promise<Response> {
  const start = process.hrtime.bigint();
  let status: number | undefined;
  try {
    const res = await fetch(url, init);
    status = res.status;
    return res;
  } finally {
    callMade(method, url, start, status);
  }
}

/**
 * Sends the spans still buffered. A process ended by a signal, or by having
 * nothing left to do, does it by itself; call it before process.exit().
 */
export async function flushSpans(): Promise<void> {
  await current?.flush();
}

// ── Exporter ────────────────────────────────────────────────────────

let defaultService = process.env.OTEL_SERVICE_NAME ?? '';

/** @internal The JSON logger names the service spans are reported under. */
export function setDefaultService(service: string): void {
  if (!process.env.OTEL_SERVICE_NAME && service) defaultService = service;
}

/** @internal */
export function serviceName(): string {
  return defaultService;
}

function tracesEndpoint(): string | undefined {
  if ((process.env.OTEL_SDK_DISABLED ?? '').toLowerCase() === 'true') return undefined;
  if (process.env.OTEL_TRACES_EXPORTER === 'none') return undefined;
  const direct = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  if (direct) return direct;
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  return base ? `${base.replace(/\/+$/, '')}/v1/traces` : undefined;
}

const INTERVAL_MS = 500;
const BATCH = 256;
// Past this the agent is unreachable or too slow; drop rather than grow.
const BUFFER = 4096;

class Exporter {
  private buf: Span[] = [];
  private dropped = 0;
  private sending: Promise<void> | undefined;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly url: string) {
    this.timer = setInterval(() => void this.flush(), INTERVAL_MS);
    this.timer.unref();
  }

  add(span: Span): void {
    if (this.buf.length >= BUFFER) {
      this.dropped++;
      return;
    }
    this.buf.push(span);
    if (this.buf.length >= BATCH || isStopping()) void this.flush();
  }

  async flush(): Promise<void> {
    while (this.sending) await this.sending;
    if (this.dropped > 0) {
      process.stderr.write(`featuretrace sdk: ${this.dropped} spans dropped (agent too slow or unreachable)\n`);
      this.dropped = 0;
    }
    while (this.buf.length > 0) {
      const batch = this.buf.splice(0, BATCH);
      this.sending = this.send(batch).finally(() => (this.sending = undefined));
      await this.sending;
    }
  }

  private async send(batch: Span[]): Promise<void> {
    const byService = new Map<string, Record<string, unknown>[]>();
    for (const span of batch) {
      const list = byService.get(span.service) ?? [];
      list.push(span.toOtlp());
      byService.set(span.service, list);
    }
    const body = {
      resourceSpans: [...byService].map(([service, spans]) => ({
        resource: { attributes: resourceOf(service) },
        scopeSpans: [{ scope: { name: '@featuretrace/sdk', version: SDK_VERSION }, spans }],
      })),
    };
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      await res.arrayBuffer();
    } catch (err) {
      process.stderr.write(`featuretrace sdk: ${batch.length} spans not sent to ${this.url}: ${String(err)}\n`);
    }
  }
}

let current: Exporter | undefined;
let resolved = false;

function exporter(): Exporter | undefined {
  if (!resolved) {
    resolved = true;
    const url = tracesEndpoint();
    if (url) {
      const spans = (current = new Exporter(url));
      flushOnStop(() => spans.flush());
    }
  }
  return current;
}
