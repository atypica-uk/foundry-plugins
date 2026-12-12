import { FoundryError } from "@atypica/foundry";
import type { Meter, Tracer } from "@opentelemetry/api";

const DEFAULT_SERVICE_NAME = "foundry";
const DEFAULT_EXPORT_INTERVAL_MS = 60_000;
const MIN_EXPORT_INTERVAL_MS = 100;
const MAX_EXPORT_INTERVAL_MS = 300_000;

/** Options for the OpenTelemetry exporter. */
export interface OtelOptions {
  /**
   * OTLP/HTTP base endpoint. Signal paths (`/v1/traces`, `/v1/metrics`) are
   * appended. Defaults to `OTEL_EXPORTER_OTLP_ENDPOINT`.
   */
  endpoint?: string;
  /** Full OTLP/HTTP traces URL; overrides `endpoint`. Defaults to `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. */
  tracesEndpoint?: string;
  /** Full OTLP/HTTP metrics URL; overrides `endpoint`. Defaults to `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`. */
  metricsEndpoint?: string;
  /** Service name resource attribute; defaults to `OTEL_SERVICE_NAME` or `foundry`. */
  serviceName?: string;
  /** Service version resource attribute. */
  serviceVersion?: string;
  /** OTLP headers; defaults to `OTEL_EXPORTER_OTLP_HEADERS`. */
  headers?: Record<string, string>;
  /** Metric export interval in milliseconds; defaults to 60 seconds. */
  exportIntervalMs?: number;
  /** When false, installs an inert sink and creates no providers or exporters. */
  enabled?: boolean;
}

/** Injection seams for custom providers; not needed by normal consumers. */
export interface OtelDependencies {
  /** Use this tracer instead of creating an OTLP trace provider. */
  tracer?: Tracer;
  /** Use this meter instead of creating an OTLP metric provider. */
  meter?: Meter;
}

/** Normalized options used by the plugin internals. */
export interface ResolvedOtelOptions {
  enabled: boolean;
  serviceName: string;
  serviceVersion?: string;
  tracesURL?: string;
  metricsURL?: string;
  headers?: Record<string, string>;
  exportIntervalMs: number;
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function normalizeUrl(name: string, value: unknown): URL {
  if (typeof value !== "string" || value.trim() === "") {
    invalid(`otel: ${name} must be a non-empty URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalid(`otel: ${name} must be a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    invalid(`otel: ${name} must use http or https`);
  }
  if (url.username !== "" || url.password !== "") {
    invalid(`otel: ${name} must not contain credentials`);
  }
  if (url.search !== "" || url.hash !== "") {
    invalid(`otel: ${name} must not contain a query or fragment`);
  }
  return url;
}

function signalUrl(
  name: string,
  base: string | undefined,
  signalPath: string,
): string | undefined {
  if (base === undefined) return undefined;
  const url = normalizeUrl(name, base);
  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = pathname.endsWith(signalPath) ? pathname : `${pathname}${signalPath}`;
  return url.href;
}

function normalizeHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid("otel: headers must be an object of string values");
  }
  const headers: Record<string, string> = {};
  for (const [key, header] of Object.entries(value)) {
    if (key.trim() === "" || typeof header !== "string" || header.trim() === "") {
      invalid(`otel: invalid header "${key}"`);
    }
    headers[key] = header;
  }
  return headers;
}

function boundedInteger(
  name: string,
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    invalid(`otel: ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

/** Validates plugin options and resolves environment defaults. */
export function resolveOptions(options: OtelOptions): ResolvedOtelOptions {
  if (typeof options !== "object" || options === null) {
    invalid("otel: options must be an object");
  }
  if (options.enabled !== undefined && typeof options.enabled !== "boolean") {
    invalid("otel: enabled must be a boolean");
  }
  const disabledByEnv = process.env.OTEL_SDK_DISABLED?.toLowerCase() === "true";
  const serviceName = options.serviceName ?? process.env.OTEL_SERVICE_NAME ?? DEFAULT_SERVICE_NAME;
  if (typeof serviceName !== "string" || serviceName.trim() === "") {
    invalid("otel: serviceName must be a non-empty string");
  }
  if (
    options.serviceVersion !== undefined &&
    (typeof options.serviceVersion !== "string" || options.serviceVersion.trim() === "")
  ) {
    invalid("otel: serviceVersion must be a non-empty string");
  }

  const tracesURL =
    options.tracesEndpoint === undefined
      ? signalUrl("endpoint", options.endpoint, "/v1/traces")
      : normalizeUrl("tracesEndpoint", options.tracesEndpoint).href;
  const metricsURL =
    options.metricsEndpoint === undefined
      ? signalUrl("endpoint", options.endpoint, "/v1/metrics")
      : normalizeUrl("metricsEndpoint", options.metricsEndpoint).href;

  const envInterval = process.env.OTEL_METRIC_EXPORT_INTERVAL;
  const fallbackInterval =
    envInterval === undefined ? DEFAULT_EXPORT_INTERVAL_MS : Number(envInterval);
  if (
    !Number.isInteger(fallbackInterval) ||
    fallbackInterval < MIN_EXPORT_INTERVAL_MS ||
    fallbackInterval > MAX_EXPORT_INTERVAL_MS
  ) {
    invalid(
      `otel: OTEL_METRIC_EXPORT_INTERVAL must be an integer from ${MIN_EXPORT_INTERVAL_MS} to ${MAX_EXPORT_INTERVAL_MS}`,
    );
  }

  return {
    enabled: options.enabled ?? !disabledByEnv,
    serviceName,
    serviceVersion: options.serviceVersion,
    tracesURL,
    metricsURL,
    headers: normalizeHeaders(options.headers),
    exportIntervalMs: boundedInteger(
      "exportIntervalMs",
      options.exportIntervalMs,
      fallbackInterval,
      MIN_EXPORT_INTERVAL_MS,
      MAX_EXPORT_INTERVAL_MS,
    ),
  };
}
