import type { Meter, Tracer } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  defaultResource,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { OtelDependencies, ResolvedOtelOptions } from "./options.js";

/** The tracer, meter and owned-provider shutdown for one plugin instance. */
export interface Telemetry {
  tracer: Tracer;
  meter: Meter;
  shutdown(): Promise<void>;
}

function exporterConfig(
  url: string | undefined,
  headers: Record<string, string> | undefined,
): { url?: string; headers?: Record<string, string> } {
  const config: { url?: string; headers?: Record<string, string> } = {};
  if (url !== undefined) config.url = url;
  if (headers !== undefined) config.headers = headers;
  return config;
}

function resource(options: ResolvedOtelOptions) {
  return defaultResource().merge(
    resourceFromAttributes({
      "service.name": options.serviceName,
      ...(options.serviceVersion === undefined
        ? {}
        : { "service.version": options.serviceVersion }),
    }),
  );
}

/** Creates the OTLP providers, or uses the injected tracer and meter. */
export function createTelemetry(
  options: ResolvedOtelOptions,
  dependencies: OtelDependencies,
): Telemetry {
  if (dependencies.tracer !== undefined && dependencies.meter !== undefined) {
    return {
      tracer: dependencies.tracer,
      meter: dependencies.meter,
      shutdown: async () => undefined,
    };
  }

  let tracerProvider: TracerProvider | undefined;
  let meterProvider: MeterProvider | undefined;
  let tracer = dependencies.tracer;
  let meter = dependencies.meter;
  const providerResource = resource(options);

  if (tracer === undefined) {
    tracerProvider = new TracerProvider({
      resource: providerResource,
      spanProcessors: [
        new BatchSpanProcessor({
          exporter: new OTLPTraceExporter(
            exporterConfig(options.tracesURL, options.headers),
          ),
        }),
      ],
    });
    tracer = tracerProvider.getTracer("foundry");
  }

  if (meter === undefined) {
    meterProvider = new MeterProvider({
      resource: providerResource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter(
            exporterConfig(options.metricsURL, options.headers),
          ),
          exportIntervalMillis: options.exportIntervalMs,
        }),
      ],
    });
    meter = meterProvider.getMeter("foundry");
  }

  const ownedTracerProvider = tracerProvider;
  const ownedMeterProvider = meterProvider;
  return {
    tracer,
    meter,
    async shutdown() {
      const pending: Promise<void>[] = [];
      if (ownedTracerProvider !== undefined) pending.push(ownedTracerProvider.shutdown());
      if (ownedMeterProvider !== undefined) pending.push(ownedMeterProvider.shutdown());
      await Promise.allSettled(pending);
    },
  };
}
