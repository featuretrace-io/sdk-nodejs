import { LoggerService } from '@nestjs/common';
import { logResourceOf } from './resource';
import { serviceName, setDefaultService, wallTimestamp } from './spans';
import { TraceContext, currentTrace } from './trace-context';

type Level = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** Smallest OpenTelemetry SeverityNumber of each range. */
const SEVERITY_NUMBER: Record<Level, number> = {
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};

const RESERVED = new Set([
  'message',
  'msg',
  'body',
  'level',
  'severity',
  'severity_text',
  'severity_number',
  'timestamp',
  'observed_timestamp',
  'trace_id',
  'span_id',
  'trace_flags',
  'event_name',
  'service',
  'feature',
  'attributes',
  'resource',
]);

/**
 * Nest logger writing one OpenTelemetry log record per line to stdout.
 *
 * The line is flat JSON the FeatureTrace agent parses: severity, body, trace
 * id, span id, trace flags, attributes, and resource. `message` and `level`
 * are repeated so an older reader still sees them.
 *
 * Pass an object to add attributes: logger.log({ message: 'user created', user_id }).
 * `event_name` and `attributes` are lifted onto the record. Every attribute
 * value is stringified, which is what the agent stores.
 *
 * Call markLongProcess() inside a request to tell the agent this trace should
 * be forwarded and filtered after it is stored, instead of in the agent buffer.
 */
export class JsonLogger implements LoggerService {
  constructor(private readonly service: string) {
    setDefaultService(service);
  }

  log(message: unknown, ...params: unknown[]) {
    this.write('info', message, params);
  }

  error(message: unknown, ...params: unknown[]) {
    this.write('error', message, params);
  }

  warn(message: unknown, ...params: unknown[]) {
    this.write('warn', message, params);
  }

  debug(message: unknown, ...params: unknown[]) {
    this.write('debug', message, params);
  }

  verbose(message: unknown, ...params: unknown[]) {
    this.write('debug', message, params);
  }

  fatal(message: unknown, ...params: unknown[]) {
    this.write('fatal', message, params);
  }

  /** Marks the current trace as a long process and emits the OTel event. */
  markLongProcess() {
    markLongProcess(this.service);
  }

  private write(level: Level, message: unknown, params: unknown[]) {
    const attributes: Record<string, string> = {};
    let body = '';
    let eventName = '';

    const absorb = (obj: Record<string, unknown>) => {
      if (typeof obj.event_name === 'string') eventName = obj.event_name;
      if (typeof obj.body === 'string' && obj.body) body = body || obj.body;
      if (typeof obj.message === 'string' && obj.message) body = body || obj.message;
      if (typeof obj.msg === 'string' && obj.msg) body = body || obj.msg;
      const nested = obj.attributes;
      if (nested !== null && typeof nested === 'object') {
        Object.assign(attributes, stringifyFields(nested as Record<string, unknown>));
      }
      for (const [key, value] of Object.entries(obj)) {
        if (RESERVED.has(key) || value === undefined) continue;
        attributes[key] = stringifyValue(value);
      }
    };

    // Nest passes the context (class name) last; error() puts the stack before
    // it. A trailing string with newlines is a stack, not a context.
    const rest = [...params];
    const last = rest[rest.length - 1];
    if (typeof last === 'string' && !last.includes('\n')) {
      attributes.context = last;
      rest.pop();
    }
    for (const param of rest) {
      if (typeof param === 'string') attributes.stack = param;
      else if (param !== null && typeof param === 'object') absorb(param as Record<string, unknown>);
    }

    if (message instanceof Error) {
      body = message.message;
      attributes.stack ??= message.stack ?? '';
      attributes['exception.type'] = message.name;
      if (message.stack) attributes['exception.stacktrace'] = message.stack;
    } else if (message !== null && typeof message === 'object') {
      absorb(message as Record<string, unknown>);
    } else {
      body = String(message);
    }
    body ||= attributes.context ?? level;

    const trace = currentTrace();
    if (trace) {
      trace.service = this.service;
      if (trace.longProcess && !attributes['featuretrace.trace.disposition']) {
        attributes['featuretrace.trace.disposition'] = 'long_process';
      }
    }

    emit({
      level,
      service: this.service,
      body,
      eventName,
      attributes,
      feature: trace?.feature,
      trace,
    });
  }
}

/**
 * Marks the current trace as a long process and writes the event the agent
 * watches for. No-op outside a request.
 */
export function markLongProcess(service?: string): void {
  const trace = currentTrace();
  if (!trace) return;
  trace.longProcess = true;
  emit({
    level: 'info',
    service: service || trace.service || serviceName(),
    body: 'trace marked as long process',
    eventName: 'featuretrace.trace.long_process',
    attributes: { 'featuretrace.trace.disposition': 'long_process' },
    feature: trace.feature,
    trace,
  });
}

interface Emitted {
  level: Level;
  service: string;
  body: string;
  eventName: string;
  attributes: Record<string, string>;
  feature?: string;
  trace?: TraceContext;
}

function emit(entry: Emitted) {
  const now = wallTimestamp();
  const attributes = { ...entry.attributes };
  if (entry.feature) attributes['featuretrace.feature'] = entry.feature;

  const line: Record<string, unknown> = {
    timestamp: now,
    observed_timestamp: now,
    severity_text: entry.level.toUpperCase(),
    severity_number: SEVERITY_NUMBER[entry.level],
    body: entry.body,
    message: entry.body,
    level: entry.level,
    resource: logResourceOf(entry.service),
    attributes,
  };
  if (entry.service) line.service = entry.service;
  if (entry.eventName) line.event_name = entry.eventName;
  if (entry.trace) {
    line.trace_id = entry.trace.traceId;
    line.span_id = entry.trace.spanId;
    line.trace_flags = 1;
  }

  process.stdout.write(JSON.stringify(line) + '\n');
}

function stringifyFields(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    out[key] = stringifyValue(value);
  }
  return out;
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? value.message;
  return JSON.stringify(value);
}
