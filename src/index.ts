import { Controller, Get, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FeatureInterceptor } from './feature';
import { meter } from './metrics';
import { traceMiddleware } from './trace.middleware';

export * from './feature';
export * from './json-logger';
export {
  createCounter,
  createGauge,
  createHistogram,
  createObservableGauge,
  createUpDownCounter,
  flushMetrics,
  type HistogramOptions,
  type Labels,
  type MetricOptions,
} from './metrics';
export * from './spans';
export * from './trace-context';

/**
 * Wires trace propagation, server spans, metrics and feature tagging into a
 * Nest app. Spans and metrics go to OTEL_EXPORTER_OTLP_ENDPOINT when it is set
 * (see spans.ts and metrics.ts).
 */
export function instrument(app: INestApplication) {
  meter(); // the process is measured from now on, not from the first request
  app.use(traceMiddleware);
  app.useGlobalInterceptors(new FeatureInterceptor(app.get(Reflector)));
}

@Controller('health')
export class HealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }
}
