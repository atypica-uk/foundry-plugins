# @atypica/foundry-plugin-vertex

> **Scaffold.** This is a `0.0.0` placeholder release. It reserves the npm name
> and proves the trusted-publishing path; application default credentials and
> the gated integration test are tracked in
> [#138](https://github.com/atypica-uk/foundry/issues/138). Do not depend on it
> yet.

The intended configuration is:

```ts
import { defineConfig } from "@atypica/foundry";
import { vertex } from "@atypica/foundry-plugin-vertex";

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  runtime: { mode: "isolated" },
  plugins: [
    vertex({
      project: "my-project",
      location: "europe-west4",
      getToken: async () => ({ token: await mintAccessToken() }),
    }),
  ],
});
```

## Current behaviour

- Registers the `vertex` provider route (override with `providerID`).
- Uses `https://aiplatform.googleapis.com` for `location: "global"` and
  `https://<location>-aiplatform.googleapis.com` for a region.
- Uses bearer auth and the caller's host-side `getToken` source. The token never
  enters the agent container, the generated config or an event stream.
- Allows the Vertex model, publisher-model and endpoint paths under the
  configured project and location.

Application default credentials, metadata-server discovery, token refresh
coverage and the opt-in GCP integration test land in #138. Until then, pass a
`getToken` source explicitly.

## Release

The bootstrap release is published under the `bootstrap` dist-tag. The first
real implementation lands as a breaking change (`feat!:`) so Release Please
publishes `0.1.0` to `latest`.
