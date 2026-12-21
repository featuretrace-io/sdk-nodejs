// Runs against dist: npm test builds first.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');

let sdk, collector, app, appUrl;
let batches = [];

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

/** Sends what was recorded, and returns the export by metric name. */
async function exported() {
  batches = [];
  await sdk.flushMetrics();
  assert.equal(batches.length, 1);
  const metrics = batches[0].resourceMetrics[0].scopeMetrics[0].metrics;
  return Object.fromEntries(metrics.map((m) => [m.name, m]));
}

const labels = (point) => Object.fromEntries(point.attributes.map((a) => [a.key, a.value.stringValue]));

before(async () => {
  collector = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/v1/metrics') batches.push(JSON.parse(body));
      res.end('{}');
    });
  });
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = await listen(collector);
  process.env.OTEL_SERVICE_NAME = 'shop';
  process.env.OTEL_METRIC_EXPORT_INTERVAL = '600000'; // the tests send
  sdk = require('../dist');

  const { traceMiddleware } = require('../dist/trace.middleware');
  app = createServer((req, res) => {
    // What express adds to a request.
    Object.assign(req, { protocol: 'http', path: req.url, originalUrl: req.url, baseUrl: '', header: (h) => req.headers[h] });
    traceMiddleware(req, res, () => {
      req.route = { path: '/orders/:id' };
      if (req.url === '/hang') return;
      sdk.currentTrace().feature = 'checkout';
      orders.add(1, { plan: 'pro' });
      res.statusCode = req.url === '/orders/bad' ? 503 : 200;
      res.end('ok');
    });
  });
  const orders = sdk.createCounter('orders.placed', { unit: '{order}', description: 'Orders placed.' });
  appUrl = await listen(app);
});

after(() => {
  app.closeAllConnections();
  app.close();
  collector.closeAllConnections();
  collector.close();
});

test('a counter sends running totals, by label set', async () => {
  const jobs = sdk.createCounter('jobs', { unit: '{job}' });
  jobs.add(2, { queue: 'mail', kind: 1 });
  jobs.add(1, { kind: 1, queue: 'mail' }); // the same set
  jobs.add(-5, { queue: 'mail', kind: 1 }); // ignored
  jobs.add(4);
  const first = (await exported()).jobs;
  assert.equal(first.unit, '{job}');
  assert.equal(first.sum.isMonotonic, true);
  assert.equal(first.sum.aggregationTemporality, 2);
  assert.deepEqual(first.sum.dataPoints.map((p) => [labels(p), p.asDouble]), [[{ kind: '1', queue: 'mail' }, 3], [{}, 4]]);
  assert.ok(BigInt(first.sum.dataPoints[0].startTimeUnixNano) < BigInt(first.sum.dataPoints[0].timeUnixNano));

  jobs.add(1);
  assert.equal((await exported()).jobs.sum.dataPoints[1].asDouble, 5);

  const resource = labels(batches[0].resourceMetrics[0].resource);
  assert.equal(resource['service.name'], 'shop');
  assert.ok(resource['service.instance.id'].endsWith(`:${process.pid}`));
});

test('gauges, up-down counters and histograms', async () => {
  const depth = sdk.createGauge('depth');
  depth.record(7);
  depth.record(3);
  depth.record(Number.NaN); // ignored
  sdk.createObservableGauge('seats', () => 42);
  const running = sdk.createUpDownCounter('running');
  running.add(3);
  running.add(-1);
  const size = sdk.createHistogram('size', { unit: 'By', buckets: [100, 10] });
  for (const v of [5, 10, 11, 1000]) size.record(v);

  const m = await exported();
  assert.equal(m.depth.gauge.dataPoints[0].asDouble, 3);
  assert.equal(m.seats.gauge.dataPoints[0].asDouble, 42);
  assert.equal(m.running.sum.isMonotonic, false);
  assert.equal(m.running.sum.dataPoints[0].asDouble, 2);
  const h = m.size.histogram.dataPoints[0];
  assert.deepEqual([h.explicitBounds, h.bucketCounts, h.count, h.sum], [[10, 100], ['2', '1', '1'], '4', 1026]);
});

test('requests carry their feature, route and traces', async () => {
  const traceId = 'ab'.repeat(16);
  const get = (path) => fetch(appUrl + path, { headers: { traceparent: `00-${traceId}-${'cd'.repeat(8)}-01` } }).then((r) => r.text());
  await get('/orders/1');
  await get('/orders/bad');
  const m = await exported();

  const placed = m['orders.placed'].sum.dataPoints[0];
  assert.deepEqual(labels(placed), { 'featuretrace.feature': 'checkout', plan: 'pro' });
  assert.equal(placed.exemplars.length, 2);
  assert.equal(placed.exemplars[0].traceId, traceId);

  const served = m['http.server.request.duration'];
  assert.equal(served.unit, 's');
  assert.deepEqual(served.histogram.dataPoints.map(labels), [
    {
      'featuretrace.feature': 'checkout', 'http.request.method': 'GET', 'http.response.status_code': '200',
      'http.route': '/orders/:id', 'url.scheme': 'http',
    },
    {
      'error.type': '503', 'featuretrace.feature': 'checkout', 'http.request.method': 'GET',
      'http.response.status_code': '503', 'http.route': '/orders/:id', 'url.scheme': 'http',
    },
  ]);
  // Sent once: exemplars belong to the export they were recorded in.
  assert.equal((await exported())['orders.placed'].sum.dataPoints[0].exemplars, undefined);
});

test('a client that goes away is counted out', async () => {
  const active = async () => (await exported())['http.server.active_requests'].sum.dataPoints[0].asDouble;
  const leave = new AbortController();
  const call = fetch(`${appUrl}/hang`, { signal: leave.signal }).catch(() => {});
  while ((await active()) !== 1) await new Promise((r) => setTimeout(r, 10));
  leave.abort();
  await call;
  while ((await active()) !== 0) await new Promise((r) => setTimeout(r, 10));
});

test('outgoing calls are measured', async () => {
  const port = new URL(appUrl).port;
  await sdk.tracedFetch(`${appUrl}/orders/1`);
  await assert.rejects(sdk.tracedFetch('http://127.0.0.1:1/'));
  const points = (await exported())['http.client.request.duration'].histogram.dataPoints.map(labels);
  assert.deepEqual(points, [
    { 'http.request.method': 'GET', 'http.response.status_code': '200', 'server.address': '127.0.0.1', 'server.port': port },
    { 'error.type': 'connection_error', 'http.request.method': 'GET', 'server.address': '127.0.0.1', 'server.port': '1' },
  ]);
});

test('the process is measured', async () => {
  const m = await exported();
  for (const name of ['process.cpu.time', 'process.memory.usage', 'process.uptime', 'v8js.memory.heap.used', 'nodejs.eventloop.utilization']) {
    const data = m[name].sum ?? m[name].gauge;
    assert.ok(data.dataPoints[0].asDouble >= 0, name);
  }
});

test('a label that never repeats does not grow without end', async () => {
  const hits = sdk.createCounter('hits');
  for (let i = 0; i < 2100; i++) hits.add(1, { user: i });
  const points = (await exported()).hits.sum.dataPoints;
  assert.equal(points.length, 2001);
  assert.deepEqual([labels(points[2000]), points[2000].asDouble], [{ 'otel.metric.overflow': 'true' }, 100]);
});

test('OTEL_RESOURCE_ATTRIBUTES are read, service.name stays the SDK own', () => {
  const { parseResource } = require('../dist/resource');
  assert.deepEqual(parseResource(' service.version = 2.4.1 ,deployment.environment.name=prod,service.name=x,team=pay%20ments,broken,=y'), [
    { key: 'deployment.environment.name', value: { stringValue: 'prod' } },
    { key: 'service.version', value: { stringValue: '2.4.1' } },
    { key: 'team', value: { stringValue: 'pay ments' } },
  ]);
  assert.deepEqual(parseResource(undefined), []);
});
