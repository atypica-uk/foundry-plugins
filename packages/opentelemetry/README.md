# @atypica/foundry-plugin-opentelemetry

OTLP traces and metrics for `@atypica/foundry`, built on the event-sink plugin
contract. It works in embedded, client and isolated modes because sinks are
host-side observers.

```sh
npm install @atypica/foundry-plugin-opentelemetry
```

```ts
import { defineConfig } from "@atypica/foundry";
import { otel } from "@atypica/foundry-plugin-opentelemetry";

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  plugins: [
    otel({
      endpoint: "http://collector:4318",
      serviceName: "my-foundry",
    }),
  ],
});
```

Without options, the standard OpenTelemetry environment variables apply:

- `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
  `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`
- `OTEL_EXPORTER_OTLP_HEADERS`
- `OTEL_SERVICE_NAME`

The OTLP/HTTP default is `http://localhost:4318`.

## Options

| Option | Meaning | Default |
|---|---|---|
| `endpoint` | OTLP/HTTP base URL; `/v1/traces` and `/v1/metrics` are appended | OTLP env vars |
| `tracesEndpoint` | Full traces URL, overriding `endpoint` | OTLP env vars |
| `metricsEndpoint` | Full metrics URL, overriding `endpoint` | OTLP env vars |
| `serviceName` | `service.name` resource attribute | `OTEL_SERVICE_NAME` or `foundry` |
| `serviceVersion` | `service.version` resource attribute | unset |
| `headers` | OTLP headers | `OTEL_EXPORTER_OTLP_HEADERS` |
| `exportIntervalMs` | Metric export interval, 100–300000 | `OTEL_METRIC_EXPORT_INTERVAL` or `60000` |
| `enabled` | Install an inert sink and create no providers | `true` unless `OTEL_SDK_DISABLED=true` |

The endpoint must be an absolute `http:`/`https:` URL without credentials,
query or fragment.

## What it emits

Traces:

- `foundry.workflow`, `foundry.step`, `foundry.verify` and `foundry.command`
  spans; step and run spans nest under the workflow and step spans.
- `foundry.run` spans for every agent run, with `gen_ai.*` model and usage
  attributes.
- `foundry.executor.step` spans for the isolated executor boot timeline.
- Span events for retries, fallbacks, budget wrap-ups, output repairs, tool
  calls, artifacts, and `forEach`/loop/parallel progress.

Metrics:

- `foundry.tokens` (input, output, reasoning, cache read/write)
- `foundry.cost`
- `foundry.turns`
- `foundry.tool.calls` and `foundry.tool.errors`
- `foundry.errors`
- `foundry.run.duration`, `foundry.step.duration`,
  `foundry.workflow.duration`, `foundry.executor.step.duration`

Metric labels are bounded: model provider and ID, tool name, token type, error
code and scope. Run/session IDs, prompts, tool inputs and results, artifact
values and error messages are deliberately excluded. Spans carry run,
workflow, step, session, executor and verify IDs, and span events carry artifact
names but not their values.

## Failure isolation

A sink never fails a run. Instrumentation errors are swallowed by the sink and
OTLP export failures stay inside the OpenTelemetry SDK. Enable SDK diagnostics
with `OTEL_LOG_LEVEL=debug` when troubleshooting an exporter.

The plugin owns the OTLP providers it creates and shuts them down at
`Foundry.close()`; `close()` flushes spans and metrics. To reuse existing
providers (for example in tests), pass a `Tracer` and `Meter` as the second
argument; the plugin will not shut those down.

## Known limitations

Run spans are parented to the most recently started step span for the same
workflow and step ID. With concurrent `forEach` items that share a step ID, a
run span can be parented to a sibling item's step; the run-scope sink event does
not carry the loop or `forEach` position yet.

## Security

Sinks receive sensitive runtime data. This exporter records identifiers, model
and provider names, usage, tool names, error codes and artifact names only. It
does not record prompts, outputs, tool payloads or artifact values. The OTLP
collector is trusted infrastructure and receives whatever the configured
exporters send. See Foundry's threat model for the sink trust boundary.
