// The lines the SDK writes. Runs against dist, in processes of its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

/** Runs code and returns its log lines. */
function lines(code, env = {}) {
  const res = spawnSync(process.execPath, ['-e', `const sdk = require('./dist');${code}`], {
    cwd: `${__dirname}/..`,
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim().split('\n').map((line) => JSON.parse(line));
}

const trace = `{ traceId: sdk.newTraceId(), spanId: sdk.newSpanId() }`;

test('a line says its version and environment, and leaves the rest to the spans', () => {
  const [line] = lines(`new sdk.JsonLogger('shop').log('hello');`, {
    OTEL_RESOURCE_ATTRIBUTES: 'service.version=2.4.1,deployment.environment.name=prod,team=pay',
  });
  assert.deepEqual(line.resource, { 'service.name': 'shop', 'service.version': '2.4.1', 'deployment.environment.name': 'prod' });
  assert.deepEqual(lines(`new sdk.JsonLogger('shop').log('hello');`)[0].resource, { 'service.name': 'shop' });
});

test('markLongProcess() names the service of the process', () => {
  // Nothing was logged on the trace yet, so the trace does not know it.
  const run = `sdk.runWithTrace(${trace}, () => sdk.markLongProcess());`;
  const [line] = lines(`new sdk.JsonLogger('shop');${run}`);
  assert.equal(line.service, 'shop');
  assert.equal(line.resource['service.name'], 'shop');
  assert.equal(line.event_name, 'featuretrace.trace.long_process');
  assert.equal(lines(run, { OTEL_SERVICE_NAME: 'worker' })[0].service, 'worker');
});

test('the request line leaves the query string out', () => {
  const [line] = lines(`
    require('reflect-metadata');
    const { Logger } = require('@nestjs/common');
    const { createServer, get } = require('node:http');
    const { traceMiddleware } = require('./dist/trace.middleware');
    Logger.overrideLogger(new sdk.JsonLogger('shop'));
    const app = createServer((req, res) => {
      Object.assign(req, { protocol: 'http', path: req.url.split('?')[0], originalUrl: req.url, baseUrl: '', header: (h) => req.headers[h] });
      traceMiddleware(req, res, () => res.end('ok'));
    });
    app.listen(0, () => get({ port: app.address().port, path: '/orders?email=ada@example.com' }, () => {
      app.closeAllConnections();
      app.close();
    }));`);
  assert.equal(line.body, 'GET /orders 200');
  assert.equal(line.attributes['url.path'], '/orders');
  assert.ok(!JSON.stringify(line).includes('ada'));
});
