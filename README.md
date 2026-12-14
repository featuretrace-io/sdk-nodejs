# @featuretrace/sdk

FeatureTrace SDK for NestJS. It writes JSON logs with the trace id and the feature, propagates the trace between services (W3C `traceparent`), and sends spans to the FeatureTrace Agent over OTLP/HTTP.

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
  instrument(app); // trace middleware, server spans, @Feature() tagging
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

A full example is the demo shop: https://github.com/featuretrace-io/demos

## Releasing

Set `version` in `package.json` and `SDK_VERSION` in `src/spans.ts`, commit, then push a matching tag:

```bash
git tag v0.2.0 && git push origin v0.2.0
```

`.github/workflows/release.yml` builds and publishes to npm with provenance (npm trusted publishing).

## License

Apache 2.0
