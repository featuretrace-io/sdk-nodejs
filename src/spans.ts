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

export const SDK_VERSION = '0.2.0';

/** OpenTelemetry span kinds, numbered as OTLP numbers them. */
export const SpanKind = { Internal: 1, Server: 2, Client: 3 } as const;
export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

// Wall-clock nanoseconds with hrtime precision. hrtime is CLOCK_MONOTONIC,
// which stops while the machine is suspended: an offset taken once at startup
// falls behind the wall clock by every suspend since, and this service's spans
// land hours before those of the services it calls. The offset is taken again
// whenever the two clocks drift apart by more than a millisecond.
const DRIFT_NS = 1_000_000n;
let monoToWallNs = BigInt(Date.now()) * 1_000_000n - process.hrtime.bigint();
function wallNs(mono: bigint): bigint {
  const estimate = monoToWallNs + mono;
  const wall = BigInt(Date.now()) * 1_000_000n;
  const drift = wall - estimate;
  if (drift <= DRIFT_NS && drift >= -DRIFT_NS) return estimate;
  monoToWallNs = wall - mono;
  return wall;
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
 * request it is plain fetch.
 */
export async function tracedFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const trace = currentTrace();
  if (!trace) return fetch(input, init);
  const url = new URL(String(input));
  const method = (init.method ?? 'GET').toUpperCase();
  const span = new Span(trace.traceId, newSpanId(), trace.spanId, `${method} ${url.host}`, SpanKind.Client, trace);
  span.setAttribute('http.request.method', method);
  span.setAttribute('server.address', url.host);
  span.setAttribute('url.full', `${url.origin}${url.pathname}`);
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(propagationHeaders(span.spanId))) headers.set(key, value);
  try {
    const res = await fetch(input, { ...init, headers });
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

/** Sends the spans still buffered. Call it before the process exits. */
export async function flushSpans(): Promise<void> {
  await current?.flush();
}

// ── Exporter ────────────────────────────────────────────────────────

let defaultService = process.env.OTEL_SERVICE_NAME ?? '';

/** @internal The JSON logger names the service spans are reported under. */
export function setDefaultService(service: string): void {
  if (!process.env.OTEL_SERVICE_NAME && service) defaultService = service;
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
    if (this.buf.length >= BATCH) void this.flush();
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
        resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
        scopeSpans: [{ scope: { name: 'featuretrace.io/sdk', version: SDK_VERSION }, spans }],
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
    if (url) current = new Exporter(url);
  }
  return current;
}
