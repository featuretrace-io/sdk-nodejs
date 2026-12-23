// What a stopping process sends. Runs against dist, in processes of its own.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { once } = require('node:events');

let agent, endpoint;
let spans = [];
let answers = true;

before(async () => {
  agent = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (!answers) return;
      if (req.url === '/v1/traces') {
        for (const r of JSON.parse(body).resourceSpans) for (const s of r.scopeSpans) spans.push(...s.spans.map((x) => x.name));
      }
      res.end('{}');
    });
  });
  agent.listen(0, '127.0.0.1');
  await once(agent, 'listening');
  endpoint = `http://127.0.0.1:${agent.address().port}`;
});

beforeEach(() => {
  spans = [];
  answers = true;
});

after(() => {
  agent.closeAllConnections();
  agent.close();
});

// A span of the given name, ended now.
const SPAN = `
  const sdk = require('./dist');
  const span = (name) => new sdk.Span(sdk.newTraceId(), sdk.newSpanId(), undefined, name, sdk.SpanKind.Internal).end();
`;

/** Runs code, signals it once it says "ready", and returns how it ended. */
async function run(code, signal) {
  const child = spawn(process.execPath, ['-e', SPAN + code], {
    cwd: `${__dirname}/..`,
    env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_SERVICE_NAME: 'shop' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  let signalled;
  child.stdout.on('data', (chunk) => {
    out += chunk;
    if (signal && !signalled && out.includes('ready')) {
      signalled = Date.now();
      child.kill(signal);
    }
  });
  const [code_, by] = await once(child, 'close');
  return { code: code_, by, out, took: Date.now() - signalled };
}

const READY = `setInterval(() => {}, 1000); span('last'); console.log('ready');`;

test('the last spans are sent, and the signal still ends the process', async () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    spans = [];
    const { by } = await run(READY, signal);
    assert.equal(by, signal);
    assert.deepEqual(spans, ['last']);
  }
});

test("the application's own handler decides when the process ends", async () => {
  const { code, out } = await run(
    `process.once('SIGTERM', () => {
       setTimeout(() => span('while closing'), 300);
       setTimeout(() => { console.log('closed'); process.exit(7); }, 400);
     });` + READY,
    'SIGTERM',
  );
  assert.equal(code, 7);
  assert.match(out, /closed/);
  assert.deepEqual(spans, ['last', 'while closing']);
});

test("a handler added after the SDK's is seen too", async () => {
  const { code } = await run(READY + `process.once('SIGTERM', () => setTimeout(() => process.exit(7), 200));`, 'SIGTERM');
  assert.equal(code, 7);
  assert.deepEqual(spans, ['last']);
});

test("Nest's shutdown hooks run to the end", async () => {
  const { by, out } = await run(
    `require('reflect-metadata');
     const { Module } = require('@nestjs/common');
     const { NestFactory } = require('@nestjs/core');
     class App {
       async onApplicationShutdown() {
         await new Promise((r) => setTimeout(r, 200));
         span('in the hook');
         console.log('hook done');
       }
     }
     Module({})(App);
     NestFactory.createApplicationContext(App, { logger: false }).then((app) => {
       app.enableShutdownHooks();
       ${READY}
     });`,
    'SIGTERM',
  );
  assert.equal(by, 'SIGTERM');
  assert.match(out, /hook done/);
  assert.deepEqual(spans, ['last', 'in the hook']);
});

test('a process with nothing left to do sends its spans', async () => {
  const { code } = await run(`span('job');`);
  assert.equal(code, 0);
  assert.deepEqual(spans, ['job']);
});

test('an agent that does not answer holds the process two seconds', async () => {
  answers = false;
  const { by, took } = await run(READY, 'SIGTERM');
  assert.equal(by, 'SIGTERM');
  assert.ok(took > 1500 && took < 3500, `took ${took} ms`);
});

test('without an endpoint the SDK does not listen to signals', async () => {
  const { out } = await run(`
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    span('nowhere');
    console.log(process.listenerCount('SIGTERM'), process.listenerCount('beforeExit'));`);
  assert.equal(out.trim(), '0 0');
});
