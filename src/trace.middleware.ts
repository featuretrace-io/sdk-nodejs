import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { requestStarted } from './metrics';
import { Span, SpanKind, isW3CTraceId, parseTraceparent } from './spans';
import {
  FEATURE_HEADER,
  TRACEPARENT_HEADER,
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
 * Opens a span for every incoming request, joining the caller's trace (its
 * traceparent, else its x-trace-id), and logs the outcome once the response
 * is sent. With spans on, the request is one server span named after its
 * route ("POST /orders"), ended just before the finish line is written: the
 * agent decides a trace once it has been quiet after that line.
 */
export function traceMiddleware(req: Request, res: Response, next: NextFunction) {
  const parent = parseTraceparent(req.header(TRACEPARENT_HEADER));
  let traceId = parent?.traceId ?? idHeader(req, TRACE_ID_HEADER) ?? newTraceId();
  if (isW3CTraceId(traceId.toLowerCase())) traceId = traceId.toLowerCase();
  const ctx: TraceContext = {
    traceId,
    spanId: newSpanId(),
    parentSpanId: parent?.parentSpanId,
    feature: idHeader(req, FEATURE_HEADER),
  };
  res.setHeader(TRACE_ID_HEADER, ctx.traceId);

  if (req.path !== '/health') {
    const start = process.hrtime.bigint();
    const span = new Span(ctx.traceId, ctx.spanId, ctx.parentSpanId, `${req.method} ${req.path}`, SpanKind.Server, ctx);
    const request = requestStarted(req.method, req.protocol);
    // 'close' also comes when the client goes away before the answer.
    res.on('close', request.closed);
    res.on('finish', () =>
      runWithTrace(ctx, () => {
        const status = res.statusCode;
        // Express sets req.route on the matched route (Nest's controllers too).
        const routePath = (req.route as { path?: unknown } | undefined)?.path;
        const route = typeof routePath === 'string' ? `${req.baseUrl ?? ''}${routePath}` : undefined;
        request.answered(status, route);
        if (route !== undefined) {
          span.name = `${req.method} ${route}`;
          span.setAttribute('http.route', route);
        }
        span.setAttribute('http.request.method', req.method);
        // Without the query string: it may name a person or hold a token.
        const path = req.originalUrl.split('?', 1)[0];
        span.setAttribute('url.path', path);
        span.setAttribute('http.response.status_code', String(status));
        if (status >= 500) span.setError(`HTTP ${status}`);
        span.end();

        const entry = {
          message: `${req.method} ${path} ${status}`,
          event_name: 'featuretrace.trace.finished',
          'featuretrace.trace.outcome': status >= 400 ? 'failure' : 'success',
          'http.request.method': req.method,
          'url.path': path,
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
