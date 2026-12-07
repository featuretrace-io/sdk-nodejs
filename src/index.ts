import { Controller, Get, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FeatureInterceptor } from './feature';
import { traceMiddleware } from './trace.middleware';

export * from './feature';
export * from './json-logger';
export * from './trace-context';

/** Wires trace propagation and feature tagging into a Nest app. */
export function instrument(app: INestApplication) {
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
