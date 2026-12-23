import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { IntervalHistogram, PerformanceObserver, constants, monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { SDK_VERSION, isW3CTraceId, serviceName, wallNs } from './spans';
import { resourceOf } from './resource';
import { flushOnStop } from './shutdown';
import { currentTrace } from './trace-context';

/**
 * Metrics, sent to the FeatureTrace Agent as OTLP/HTTP JSON.
 *
 * Make an instrument once, usually as a module constant, and record from
 * anywhere. Inside a request the value carries the request's feature, and an
 * example trace:
 *
 *   const orders = createCounter('orders.placed', { unit: '{order}' });
 *   orders.add(1, { plan: 'pro' });
 *
 * The SDK also measures HTTP requests handled and made, and the Node.js
 * process. Metrics go where spans go (OTEL_EXPORTER_OTLP_ENDPOINT) and are
 * never sampled.
 */

/**
 * A value's dimensions. Each distinct set is a series: use values from a
 * short list (a plan, a status), never ids.
 */
export type Labels = Record<string, string | number | boolean | undefined>;

export interface MetricOptions {
  /** As OpenTelemetry writes it: "s", "ms", "By", "{order}". */
  unit?: string;
  /** What it measures, for the people who read it. */
  description?: string;
}

export interface HistogramOptions extends MetricOptions {
  /** Upper bounds. Choose them around the values that matter: percentiles are read from them. */
  buckets?: number[];
}

type Kind = 'counter' | 'updown' | 'gauge' | 'histogram';

// OpenTelemetry's limit per instrument. Values of further label sets are
// added up under otel.metric.overflow.
const MAX_SERIES = 2000;
const OVERFLOW = 'otel.metric.overflow';
const EXEMPLARS = 5;
const FEATURE = 'featuretrace.feature';
const DEFAULT_INTERVAL_MS = 15_000; // the agent's own; OpenTelemetry's default is 60 s

/** OpenTelemetry's bounds for HTTP durations, in seconds. */
const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];
/** OpenTelemetry's bounds for a histogram that names none. */
const DEFAULT_BUCKETS = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000];

interface Attribute {
  key: string;
  value: { stringValue: string };
}

interface Exemplar {
  traceId: string;
  spanId: string;
  timeUnixNano: string;
  asDouble: number;
}

/** The running total of one label set. */
interface Series {
  attributes: Attribute[];
  value: number;
  count: number;
  buckets: number[];
  exemplars: Exemplar[]; // since the last export
  next: number; // the exemplar a counter replaces
}

class Instrument {
  private readonly series = new Map<string, Series>();

  constructor(
    readonly name: string,
    readonly kind: Kind,
    private readonly options: MetricOptions,
    private readonly bounds: number[] = [],
  ) {}

  /** trace: false leaves out the request's feature and trace. */
  record(value: number, labels?: Labels, trace = true): void {
    if (!Number.isFinite(value) || !meter()) return;
    const ctx = trace ? currentTrace() : undefined;
    const s = this.at(attributesOf(labels, ctx?.feature));
    if (this.kind === 'gauge') {
      s.value = value;
      return;
    }
    s.value += value;
    if (this.kind === 'histogram') {
      if (s.buckets.length === 0) s.buckets = new Array<number>(this.bounds.length + 1).fill(0);
      const bucket = this.bounds.findIndex((bound) => value <= bound);
      s.buckets[bucket < 0 ? this.bounds.length : bucket]++;
      s.count++;
    }
    if (ctx && this.kind !== 'updown' && isW3CTraceId(ctx.traceId)) {
      this.example(s, { traceId: ctx.traceId, spanId: ctx.spanId, timeUnixNano: wallNs().toString(), asDouble: value });
    }
  }

  /** The value as a whole, for what is read at each export. */
  set(value: number, labels?: Labels): void {
    if (Number.isFinite(value)) this.at(attributesOf(labels)).value = value;
  }

  private at(attributes: Attribute[]): Series {
    let key = keyOf(attributes);
    let s = this.series.get(key);
    if (!s && this.series.size >= MAX_SERIES) {
      attributes = [{ key: OVERFLOW, value: { stringValue: 'true' } }];
      key = keyOf(attributes);
      s = this.series.get(key);
    }
    if (!s) {
      s = { attributes, value: 0, count: 0, buckets: [], exemplars: [], next: 0 };
      this.series.set(key, s);
    }
    return s;
  }

  // A few traces per export: a histogram's largest values, a counter's latest.
  private example(s: Series, e: Exemplar): void {
    if (s.exemplars.length < EXEMPLARS) {
      s.exemplars.push(e);
      return;
    }
    let at = s.next % EXEMPLARS;
    if (this.kind === 'histogram') {
      s.exemplars.forEach((have, i) => {
        if (have.asDouble < s.exemplars[at].asDouble) at = i;
      });
      if (s.exemplars[at].asDouble >= e.asDouble) return;
    }
    s.exemplars[at] = e;
    s.next++;
  }

  /** OTLP/JSON with running totals, or undefined when nothing was recorded. */
  collect(start: string, now: string): Record<string, unknown> | undefined {
    if (this.series.size === 0) return undefined;
    const dataPoints = [...this.series.values()].map((s) => {
      const exemplars = s.exemplars;
      s.exemplars = [];
      const point = {
        attributes: s.attributes,
        timeUnixNano: now,
        ...(this.kind === 'gauge' ? {} : { startTimeUnixNano: start }),
        ...(exemplars.length ? { exemplars } : {}),
      };
      if (this.kind !== 'histogram') return { ...point, asDouble: s.value };
      return { ...point, count: String(s.count), sum: s.value, bucketCounts: s.buckets.map(String), explicitBounds: this.bounds };
    });
    const head = { name: this.name, unit: this.options.unit ?? '', description: this.options.description ?? '' };
    const aggregationTemporality = 2; // cumulative, OTLP's default
    switch (this.kind) {
      case 'gauge':
        return { ...head, gauge: { dataPoints } };
      case 'histogram':
        return { ...head, histogram: { aggregationTemporality, dataPoints } };
      default:
        return { ...head, sum: { aggregationTemporality, isMonotonic: this.kind === 'counter', dataPoints } };
    }
  }
}

function attributesOf(labels?: Labels, feature?: string): Attribute[] {
  const all: Labels = feature ? { ...labels, [FEATURE]: feature } : { ...labels };
  return Object.keys(all)
    .filter((key) => key && all[key] !== undefined && all[key] !== null)
    .sort()
    .map((key) => ({ key, value: { stringValue: String(all[key]) } }));
}

function keyOf(attributes: Attribute[]): string {
  return attributes.map((a) => `${a.key}\0${a.value.stringValue}`).join('\0');
}

// ── Instruments ─────────────────────────────────────────────────────

const instruments = new Map<string, Instrument>();

/** The instrument of that name; asking again returns the same one. */
function instrument(name: string, kind: Kind, options: MetricOptions, bounds?: number[]): Instrument {
  const key = `${kind}/${name}`;
  let i = instruments.get(key);
  if (!i) {
    i = new Instrument(name, kind, options, bounds);
    instruments.set(key, i);
  }
  return i;
}

/** Counts what only adds up: orders placed, bytes sent. */
export function createCounter(name: string, options: MetricOptions = {}) {
  const i = instrument(name, 'counter', options);
  return {
    /** Counts n more. A negative n is ignored. */
    add(n: number, labels?: Labels): void {
      if (n >= 0) i.record(n, labels);
    },
  };
}

/** A level known by its changes: jobs running, items queued. */
export function createUpDownCounter(name: string, options: MetricOptions = {}) {
  const i = instrument(name, 'updown', options);
  return { add: (n: number, labels?: Labels): void => i.record(n, labels) };
}

/** A level known as a whole: the length of a queue. */
export function createGauge(name: string, options: MetricOptions = {}) {
  const i = instrument(name, 'gauge', options);
  return { record: (value: number, labels?: Labels): void => i.record(value, labels) };
}

/** A gauge read when metrics are sent. */
export function createObservableGauge(name: string, read: () => number, options: MetricOptions = {}): void {
  const i = instrument(name, 'gauge', options);
  observers.push(() => i.set(read()));
}

/**
 * How values are spread: durations, sizes, amounts. Set buckets for values
 * that are not milliseconds up to 10 seconds.
 */
export function createHistogram(name: string, options: HistogramOptions = {}) {
  const bounds = [...(options.buckets ?? DEFAULT_BUCKETS)].sort((a, b) => a - b);
  const i = instrument(name, 'histogram', options, bounds);
  return { record: (value: number, labels?: Labels): void => i.record(value, labels) };
}

// ── HTTP, with OpenTelemetry's names ────────────────────────────────

const serverDuration = instrument('http.server.request.duration', 'histogram',
  { unit: 's', description: 'Duration of HTTP server requests.' }, SECONDS);
const clientDuration = instrument('http.client.request.duration', 'histogram',
  { unit: 's', description: 'Duration of HTTP client requests.' }, SECONDS);
const activeRequests = instrument('http.server.active_requests', 'updown',
  { unit: '{request}', description: 'Number of active HTTP server requests.' });

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE']);

/** Methods a client made up share one name, so they cannot make series. */
function methodLabel(method: string): string {
  return METHODS.has(method) ? method : '_OTHER';
}

/** @internal Counts a request in, and returns what counts it out. */
export function requestStarted(method: string, scheme: string) {
  const start = process.hrtime.bigint();
  const active = { 'http.request.method': methodLabel(method), 'url.scheme': scheme };
  activeRequests.record(1, active, false);
  let open = true;
  return {
    /** The client went away, or the answer was sent: the request is over. */
    closed(): void {
      if (open) activeRequests.record(-1, active, false);
      open = false;
    },
    answered(status: number, route?: string): void {
      serverDuration.record(seconds(start), {
        ...active,
        'http.route': route,
        'http.response.status_code': status,
        'error.type': status >= 500 ? status : undefined,
      });
    },
  };
}

/** @internal Measures one outgoing call. No status: no answer came. */
export function callMade(method: string, url: URL, start: bigint, status?: number): void {
  clientDuration.record(seconds(start), {
    'http.request.method': methodLabel(method),
    'server.address': url.hostname,
    'server.port': url.port || (url.protocol === 'https:' ? '443' : '80'),
    'http.response.status_code': status,
    'error.type': status === undefined ? 'connection_error' : status >= 400 ? status : undefined,
  });
}

function seconds(start: bigint): number {
  return Number(process.hrtime.bigint() - start) / 1e9;
}

// ── The Node.js process ─────────────────────────────────────────────

const observers: (() => void)[] = [];

const GC_KINDS: Record<number, string> = {
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

function observeProcess(): void {
  const cpu = instrument('process.cpu.time', 'counter', { unit: 's', description: 'Total CPU seconds broken down by different CPU modes.' });
  const memory = instrument('process.memory.usage', 'updown', { unit: 'By', description: 'The amount of physical memory in use.' });
  const heapUsed = instrument('v8js.memory.heap.used', 'updown', { unit: 'By', description: 'Heap memory in use.' });
  const heapTotal = instrument('v8js.memory.heap.limit', 'updown', { unit: 'By', description: 'Heap memory allocated by V8.' });
  const uptime = instrument('process.uptime', 'gauge', { unit: 's', description: 'The time the process has been running.' });
  const busy = instrument('nodejs.eventloop.utilization', 'gauge', { unit: '1', description: 'Share of the interval the event loop was busy.' });
  const delay = (stat: string) => instrument(`nodejs.eventloop.delay.${stat}`, 'gauge', { unit: 's', description: `Event loop ${stat} delay over the interval.` });
  const delays = { mean: delay('mean'), p50: delay('p50'), p99: delay('p99'), max: delay('max') };

  const loop: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let last = performance.eventLoopUtilization();
  observers.push(() => {
    const used = process.cpuUsage();
    cpu.set(used.user / 1e6, { 'cpu.mode': 'user' });
    cpu.set(used.system / 1e6, { 'cpu.mode': 'system' });
    const m = process.memoryUsage();
    memory.set(m.rss);
    heapUsed.set(m.heapUsed);
    heapTotal.set(m.heapTotal);
    uptime.set(process.uptime());
    const now = performance.eventLoopUtilization();
    busy.set(performance.eventLoopUtilization(now, last).utilization);
    last = now;
    if (loop.max > 0) {
      delays.mean.set(loop.mean / 1e9);
      delays.p50.set(loop.percentile(50) / 1e9);
      delays.p99.set(loop.percentile(99) / 1e9);
      delays.max.set(loop.max / 1e9);
      loop.reset();
    }
  });

  const gc = instrument('v8js.gc.duration', 'histogram', { unit: 's', description: 'Garbage collection duration.' }, [0.01, 0.1, 1, 10]);
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const kind = (entry as unknown as { detail?: { kind?: number } }).detail?.kind ?? -1;
        gc.record(entry.duration / 1000, { 'v8js.gc.type': GC_KINDS[kind] ?? 'other' }, false);
      }
    }).observe({ entryTypes: ['gc'] });
  } catch {
    // A runtime that does not report garbage collection.
  }
}

// ── Sending ─────────────────────────────────────────────────────────

// Names this process among the replicas of its service.
const INSTANCE = `${hostname() || randomBytes(8).toString('hex')}:${process.pid}`;

function metricsEndpoint(): string | undefined {
  if ((process.env.OTEL_SDK_DISABLED ?? '').toLowerCase() === 'true') return undefined;
  if (process.env.OTEL_METRICS_EXPORTER === 'none') return undefined;
  const direct = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim();
  if (direct) return direct;
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  return base ? `${base.replace(/\/+$/, '')}/v1/metrics` : undefined;
}

class Meter {
  private readonly start = wallNs().toString();
  private failing = false;
  private sending: Promise<void> = Promise.resolve();

  constructor(private readonly url: string) {
    const ms = Number(process.env.OTEL_METRIC_EXPORT_INTERVAL);
    const timer = setInterval(() => void this.flush(), ms > 0 ? Math.max(ms, 100) : DEFAULT_INTERVAL_MS);
    timer.unref();
  }

  /** One export at a time, so totals arrive in order. */
  flush(): Promise<void> {
    this.sending = this.sending.then(() => this.send());
    return this.sending;
  }

  // A failed export loses nothing: the next one carries the same totals,
  // grown. It is said once.
  private async send(): Promise<void> {
    try {
      for (const read of observers) read();
      const now = wallNs().toString();
      const metrics = [...instruments.values()].map((i) => i.collect(this.start, now)).filter((m) => m !== undefined);
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceMetrics: [{
            resource: { attributes: resourceOf(serviceName(), { 'service.instance.id': INSTANCE }) },
            scopeMetrics: [{ scope: { name: '@featuretrace/sdk', version: SDK_VERSION }, metrics }],
          }],
        }),
        signal: AbortSignal.timeout(5000),
      });
      await res.arrayBuffer();
      if (!res.ok) throw new Error(`status ${res.status}`);
      if (this.failing) process.stderr.write('featuretrace sdk: metrics are sent again\n');
      this.failing = false;
    } catch (err) {
      if (!this.failing) {
        process.stderr.write(`featuretrace sdk: metrics not sent to ${this.url}, trying again at each interval: ${String(err)}\n`);
      }
      this.failing = true;
    }
  }
}

let current: Meter | undefined;
let resolved = false;

/** @internal Starts sending on first use; undefined when metrics are off. */
export function meter(): Meter | undefined {
  if (!resolved) {
    resolved = true;
    const url = metricsEndpoint();
    if (url) {
      const metrics = (current = new Meter(url));
      flushOnStop(() => metrics.flush());
      observeProcess();
    }
  }
  return current;
}

/** Sends the metrics now. When to call it: as flushSpans. */
export async function flushMetrics(): Promise<void> {
  await current?.flush();
}
