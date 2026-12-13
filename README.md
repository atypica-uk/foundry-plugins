# Foundry plugins

First-party plugins for [`@atypica/foundry`](https://github.com/atypica-uk/foundry).

The plugin contract is defined in the core design record:
[Plugin Contract for Provider Routes, Brokered Tools and Event Sinks](https://github.com/atypica-uk/foundry/blob/main/docs/superpowers/specs/2026-12-07-plugin-contract-design.md).

## Packages

Each package lands with its own issue and carries a peer dependency on
`@atypica/foundry`, so the host application has exactly one Foundry instance.

| Package | Extension kind | Issue |
|---|---|---|
| `@atypica/foundry-plugin-github` | Brokered tools | [#183](https://github.com/atypica-uk/foundry/issues/183) |
| `@atypica/foundry-plugin-http-get` | Brokered tools | [#139](https://github.com/atypica-uk/foundry/issues/139) |
| `@atypica/foundry-plugin-opentelemetry` | Event sinks | [#137](https://github.com/atypica-uk/foundry/issues/137) |
| `@atypica/foundry-plugin-vertex` | Provider routes | [#138](https://github.com/atypica-uk/foundry/issues/138) |

The first three packages are published; `@atypica/foundry-plugin-github` follows
the new-package bootstrap flow. See [RELEASING.md](RELEASING.md) for the
versioning policy and the bootstrap steps.

```sh
npm install @atypica/foundry-plugin-http-get
```

```ts
import { defineConfig } from "@atypica/foundry";
import { httpGet } from "@atypica/foundry-plugin-http-get";

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  runtime: { mode: "isolated" },
  plugins: [httpGet({ hosts: ["docs.example.com"] })],
});
```

Packages are published independently to npm. Tags use the package directory
name and version, for example `http-get-v0.1.0`. See
[RELEASING.md](RELEASING.md) for the versioning policy, peer ranges and the
one-time bootstrap for a new package.

## Development

The repository pins Node and pnpm through [mise](https://mise.jdx.dev/). With
mise installed:

```sh
mise install
mise run install
mise run typecheck
mise run test
mise run build
mise run pack-smoke
```

Without mise, use the versions in `package.json` / `mise.toml` (Node 26.14,
pnpm 9.15.9) and the equivalent pnpm commands.

`pack-smoke` packs every public package, installs the tarball plus a compatible
`@atypica/foundry` into a clean project, then typechecks and imports it.

## License

MIT
