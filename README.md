# @featuretrace/sdk

FeatureTrace SDK for NestJS. It writes JSON logs with the trace id and the feature, propagates the trace between services (W3C `traceparent`), and sends spans and metrics to the FeatureTrace Agent over OTLP/HTTP.

```bash
npm install @featuretrace/sdk
```

Needs NestJS 11 and Node 18 or later.

```ts
import { NestFactory } from '@nestjs/core';
import { JsonLogger, instrument } from '@featuretrace/sdk';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: new JsonLogger('catalog-api') });
  instrument(app); // trace middleware, server spans, HTTP and process metrics, @Feature() tagging
  await app.listen(3000);
}
bootstrap();
```

```ts
import { Feature, tracedFetch } from '@featuretrace/sdk';

@Post()
@Feature('checkout')
create() { /* ... */ }

// A client span, and the trace headers forwarded to the next service.
await tracedFetch('http://payments-api:3000/charges', { method: 'POST', body });
```

Spans are sent when `OTEL_EXPORTER_OTLP_ENDPOINT` points at the agent (for example `http://featuretrace-agent:4318`). Logs go to stdout, where the agent tails them.

## Metrics

```ts
import { createCounter, createHistogram, createObservableGauge } from '@featuretrace/sdk';

const orders = createCounter('orders.placed', { unit: '{order}', description: 'Orders placed.' });
const basket = createHistogram('basket.value', { unit: 'EUR', buckets: [10, 25, 50, 100, 250, 500] });
createObservableGauge('queue.depth', () => queue.length);

orders.add(1, { plan: 'pro' });
basket.record(59.9);
```

Make an instrument once and record from anywhere. Inside a request the value carries the request's feature, and an example trace to open from the chart. There is also `createUpDownCounter` for a level known by its changes, and `createGauge` for one known as a whole.

Measured without any code, with OpenTelemetry's names:

| Metric | |
| --- | --- |
| `http.server.request.duration`, `http.server.active_requests` | every request, by method, route and status |
| `http.client.request.duration` | every `tracedFetch`, by host and status |
| `nodejs.eventloop.utilization`, `nodejs.eventloop.delay.*` | how busy the event loop is |
| `v8js.memory.heap.*`, `v8js.gc.duration`, `process.memory.usage`, `process.cpu.time`, `process.uptime` | the process |

Metrics go out as OTLP every 15 seconds, to the same endpoint as spans, so any OpenTelemetry collector can read them.

Keep labels to short lists of values (a plan, a status, a queue). Each distinct set is its own series, so an id as a label makes one series per id: past 2,000 in an instrument, further sets are added up under `otel.metric.overflow`.

| Variable | |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | the agent, for spans and metrics |
| `OTEL_RESOURCE_ATTRIBUTES` | `service.version=2.4.1,deployment.environment.name=prod`: FeatureTrace marks each new version as a deploy and compares every feature before and after it |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | a full URL for metrics only |
| `OTEL_METRIC_EXPORT_INTERVAL` | milliseconds between exports, 15000 by default |
| `OTEL_METRICS_EXPORTER=none` | spans without metrics |

A full example is the demo shop: https://github.com/featuretrace-io/demos

## When a process stops

What is still buffered is sent before the process ends: on `SIGTERM` and `SIGINT`, and when a job has nothing left to do. The SDK does not change how a process ends. Your own signal handlers and Nest's `enableShutdownHooks()` run to the end, and an agent that does not answer holds the process two seconds at most.

Only `process.exit()` leaves no time for it. Before calling it yourself:

```ts
await app.close();
await Promise.all([flushSpans(), flushMetrics()]);
process.exit(0);
```

## What is not recorded

Query strings: they may name a person or hold a token. Spans and request lines have the path (`/orders`) and the route (`/orders/:id`), and `tracedFetch` records the address without its query.

## Releasing

Set `version` in `package.json` and `SDK_VERSION` in `src/spans.ts`, commit, then push a matching tag:

```bash
git tag v0.2.0 && git push origin v0.2.0
```

`.github/workflows/release.yml` builds and publishes to npm with provenance (npm trusted publishing).

## License

Apache 2.0
