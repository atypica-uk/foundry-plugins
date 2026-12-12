import {
  FoundryError,
  definePlugin,
  type EventSink,
  type FoundryPlugin,
  type SinkEvent,
} from "@atypica/foundry";

const PLUGIN_ID = "atypica.opentelemetry";
const SINK_ID = "otel";
const DEFAULT_SERVICE_NAME = "foundry";

/** Options for the OpenTelemetry exporter. */
export interface OtelOptions {
  /** OTLP/HTTP endpoint; defaults to `OTEL_EXPORTER_OTLP_ENDPOINT`. */
  endpoint?: string;
  /** Service name resource attribute; defaults to `foundry`. */
  serviceName?: string;
}

/** Test seams for the event sink; not part of the public plugin configuration. */
export interface OtelDependencies {
  onEvent?: (event: SinkEvent) => void;
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function normalizeEndpoint(value: string | undefined): string | undefined {
  const endpoint = value ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint === undefined) return undefined;
  if (typeof endpoint !== "string" || endpoint.trim() === "") {
    invalid("otel: endpoint must be a non-empty URL");
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    invalid("otel: endpoint must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    invalid("otel: endpoint must use http or https");
  }
  return endpoint;
}

function normalizeServiceName(value: string | undefined): string {
  const serviceName = value ?? DEFAULT_SERVICE_NAME;
  if (typeof serviceName !== "string" || serviceName.trim() === "") {
    invalid("otel: serviceName must be a non-empty string");
  }
  return serviceName;
}

/**
 * Creates the first-party OpenTelemetry plugin scaffold.
 *
 * The scaffold validates its options and installs an observer-only `otel` sink.
 * Span and metric export to the configured collector is tracked in
 * [issue #137](https://github.com/atypica-uk/foundry/issues/137).
 */
export function otel(
  options: OtelOptions = {},
  dependencies: OtelDependencies = {},
): FoundryPlugin {
  if (typeof options !== "object" || options === null) {
    invalid("otel: options must be an object");
  }
  normalizeEndpoint(options.endpoint);
  normalizeServiceName(options.serviceName);

  const sink: EventSink = {
    id: SINK_ID,
    onEvent(event) {
      dependencies.onEvent?.(event);
    },
  };

  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    sinks: [sink],
  });
}

export default otel;
