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

let fromEnv: ResourceAttribute[] | undefined;

/** @internal The resource of a service: its name, more, then the environment's. */
export function resourceOf(service: string, more: Record<string, string> = {}): ResourceAttribute[] {
  fromEnv ??= parseResource(process.env.OTEL_RESOURCE_ATTRIBUTES);
  return [
    { key: 'service.name', value: { stringValue: service } },
    ...Object.entries(more).map(([key, v]) => ({ key, value: { stringValue: v } })),
    ...fromEnv,
  ];
}
