import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  FEATURE_HEADER,
  TRACE_ID_HEADER,
  TraceContext,
  newSpanId,
  newTraceId,
  runWithTrace,
} from './trace-context';

const logger = new Logger('HTTP');

// Accept caller-supplied ids only if they look like ids.
const ID_PATTERN = /^[\w-]{1,64}$/;

/**
 * Opens a span for every incoming request, joining the caller's trace when it
 * sends x-trace-id, and logs the outcome once the response is sent.
 */
export function traceMiddleware(req: Request, res: Response, next: NextFunction) {
  const ctx: TraceContext = {
    traceId: idHeader(req, TRACE_ID_HEADER) ?? newTraceId(),
    spanId: newSpanId(),
    feature: idHeader(req, FEATURE_HEADER),
  };
  res.setHeader(TRACE_ID_HEADER, ctx.traceId);

  if (req.path !== '/health') {
    const start = process.hrtime.bigint();
    res.on('finish', () =>
      runWithTrace(ctx, () => {
        const status = res.statusCode;
        const entry = {
          message: `${req.method} ${req.originalUrl} ${status}`,
          event_name: 'featuretrace.trace.finished',
          'featuretrace.trace.outcome': status >= 400 ? 'failure' : 'success',
          'http.request.method': req.method,
          'url.path': req.originalUrl,
          'http.response.status_code': String(status),
          duration_ms: (Number(process.hrtime.bigint() - start) / 1e6).toFixed(1),
        };
        if (res.statusCode >= 500) logger.error(entry);
        else if (res.statusCode >= 400) logger.warn(entry);
        else logger.log(entry);
      }),
    );
  }

  runWithTrace(ctx, next);
}

function idHeader(req: Request, name: string): string | undefined {
  const value = req.header(name);
  return value && ID_PATTERN.test(value) ? value : undefined;
}
