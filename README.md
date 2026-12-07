# Foundry plugins

First-party plugins for [`@atypica/foundry`](https://github.com/atypica-uk/codename-foundry).

The plugin contract is defined in the core design record:
[Plugin Contract for Provider Routes, Brokered Tools and Event Sinks](https://github.com/atypica-uk/codename-foundry/blob/main/docs/superpowers/specs/2026-12-07-plugin-contract-design.md).

## Status

This repository is the home for the first-party plugins. Each package lands
with its own issue and carries a peer dependency on `@atypica/foundry`, so the
host application has exactly one Foundry instance.

| Package | Extension kind | Issue |
|---|---|---|
| `@atypica/foundry-plugin-opentelemetry` | Event sinks | [#137](https://github.com/atypica-uk/codename-foundry/issues/137) |
| `@atypica/foundry-plugin-vertex` | Provider routes | [#138](https://github.com/atypica-uk/codename-foundry/issues/138) |
| `@atypica/foundry-plugin-http-get` | Brokered tools | [#139](https://github.com/atypica-uk/codename-foundry/issues/139) |

## Packages

Packages live under `packages/`. A package is an ESM module, builds to `dist/`,
and declares `@atypica/foundry` as a peer dependency in the compatible range.
Vendor SDKs are normal dependencies of the plugin package; core stays free of
them.

```ts
import { defineConfig } from "@atypica/foundry";
import { otel } from "@atypica/foundry-plugin-opentelemetry";

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  plugins: [otel({ endpoint: "http://collector:4318" })],
});
```

## Development

```sh
pnpm install
pnpm -r --if-present typecheck
pnpm -r --if-present test
pnpm -r --if-present build
```

## License

MIT
