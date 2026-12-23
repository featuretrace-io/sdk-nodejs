/**
 * OTEL_RESOURCE_ATTRIBUTES, read once: key=value pairs separated by commas,
 * values percent-encoded, as OpenTelemetry defines it. service.version and
 * deployment.environment.name are the ones FeatureTrace reads: a new version
 * is a deploy, compared before and after. service.name stays the SDK's own
 * (OTEL_SERVICE_NAME or the logger's service).
 */
export interface ResourceAttribute {
  key: string;
  value: { stringValue: string };
}

/** @internal */
export function parseResource(value: string | undefined): ResourceAttribute[] {
  const attrs = new Map<string, string>();
  for (const pair of (value ?? '').split(',')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at).trim();
    if (!key || key === 'service.name') continue;
    let v = pair.slice(at + 1).trim();
    try {
      v = decodeURIComponent(v);
    } catch {
      // Not percent-encoded after all: kept as written.
    }
    attrs.set(key, v.trim());
  }
  return [...attrs.keys()].sort().map((key) => ({ key, value: { stringValue: attrs.get(key) as string } }));
}

let read: ResourceAttribute[] | undefined;

const fromEnv = () => (read ??= parseResource(process.env.OTEL_RESOURCE_ATTRIBUTES));

/** @internal The resource of a service: its name, more, then the environment's. */
export function resourceOf(service: string, more: Record<string, string> = {}): ResourceAttribute[] {
  return [
    { key: 'service.name', value: { stringValue: service } },
    ...Object.entries(more).map(([key, v]) => ({ key, value: { stringValue: v } })),
    ...fromEnv(),
  ];
}

// The attributes FeatureTrace reads. The rest are on spans and metrics, once
// per batch: a log line repeats its own every time.
const ON_LOG_LINES = new Set(['service.version', 'deployment.environment.name']);

/** @internal The resource of a log line, so an error says its version. */
export function logResourceOf(service: string): Record<string, string> {
  const out: Record<string, string> = service ? { 'service.name': service } : {};
  for (const { key, value } of fromEnv()) {
    if (ON_LOG_LINES.has(key) && value.stringValue) out[key] = value.stringValue;
  }
  return out;
}
