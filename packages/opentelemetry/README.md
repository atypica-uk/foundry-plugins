# @atypica/foundry-plugin-opentelemetry

> **Scaffold.** This is a `0.0.0` placeholder release. It reserves the npm name
> and proves the trusted-publishing path; the OpenTelemetry exporter is tracked
> in [#137](https://github.com/atypica-uk/foundry/issues/137). Do not depend on
> it yet.

The intended configuration is:

```ts
import { defineConfig } from "@atypica/foundry";
import { otel } from "@atypica/foundry-plugin-opentelemetry";

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  plugins: [otel({ endpoint: "http://collector:4318", serviceName: "my-service" })],
});
```

## Current behaviour

- Validates `endpoint` (an absolute `http:`/`https:` URL, defaulting to
  `OTEL_EXPORTER_OTLP_ENDPOINT`) and `serviceName` (default `foundry`).
- Installs an observer-only event sink with the id `otel`.
- Does **not** create spans or metrics, and does **not** export to a collector.

The exporter will use OpenTelemetry packages as peer/optional dependencies of
this package, never of `@atypica/foundry`. Export failures must never fail a
run.

## Release

The bootstrap release is published under the `bootstrap` dist-tag. The first
real implementation lands as a breaking change (`feat!:`) so Release Please
publishes `0.1.0` to `latest`.
