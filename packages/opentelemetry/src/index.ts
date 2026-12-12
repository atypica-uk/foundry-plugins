import { definePlugin, type FoundryPlugin } from "@atypica/foundry";
import { createSink } from "./sink.js";
import { createTelemetry } from "./telemetry.js";
import { resolveOptions } from "./options.js";
import type { OtelDependencies, OtelOptions } from "./options.js";

export type { OtelDependencies, OtelOptions } from "./options.js";

const PLUGIN_ID = "atypica.opentelemetry";

/**
 * Creates the first-party OpenTelemetry plugin.
 *
 * Emits OTLP traces for runs, workflows, steps, verify and command nodes, and
 * executor boot steps, plus metrics for tokens, cost, turns, tool calls, errors
 * and durations. Configuration follows the standard `OTEL_EXPORTER_OTLP_*`
 * environment variables unless `endpoint` or the signal endpoints are set.
 *
 * A sink never fails a run: instrumentation and export errors stay inside the
 * plugin or the OpenTelemetry SDK.
 */
export function otel(
  options: OtelOptions = {},
  dependencies: OtelDependencies = {},
): FoundryPlugin {
  const resolved = resolveOptions(options);
  if (!resolved.enabled) {
    return definePlugin({
      id: PLUGIN_ID,
      apiVersion: 1,
      sinks: [{ id: "otel", onEvent() {} }],
    });
  }
  const telemetry = createTelemetry(resolved, dependencies);
  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    sinks: [createSink(telemetry.tracer, telemetry.meter, telemetry.shutdown)],
  });
}

export default otel;
