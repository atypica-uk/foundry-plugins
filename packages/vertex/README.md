# @atypica/foundry-plugin-vertex

Google Vertex AI provider route for `@atypica/foundry`, with a refreshing
host-side token source based on application default credentials.

Provider routes are **isolated-only**. Embedded and client mode own their
providers, so the plugin is rejected there.

```sh
npm install @atypica/foundry-plugin-vertex
```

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
    }),
  ],
});
```

## Options

| Option | Meaning | Default |
|---|---|---|
| `project` | GCP project ID | `GOOGLE_CLOUD_PROJECT` or `GCLOUD_PROJECT` |
| `location` | Vertex region or `global` | `GOOGLE_CLOUD_LOCATION`, `GOOGLE_VERTEX_LOCATION` or `global` |
| `providerID` | Provider ID used by the model policy | `vertex` |
| `keyFilename` | Service-account key file for ADC | application default credentials |
| `scopes` | OAuth scopes for the token source | `https://www.googleapis.com/auth/cloud-platform` |
| `getToken` | Host-side token source override | ADC |
| `canonical` | OpenCode catalog provider id inherited for model metadata | `google-vertex` |
| `models` | Explicit model metadata overrides | canonical catalog |

Application default credentials are resolved by `google-auth-library`: a
`GOOGLE_APPLICATION_CREDENTIALS` file, `gcloud auth application-default login`,
workload identity federation, or the metadata server. The plugin mints and
refreshes the token on the host; `keyFilename` selects a specific service-account
key.

## Route

- `providerID` defaults to `vertex`.
- `location: "global"` uses `https://aiplatform.googleapis.com`; a region uses
  `https://<location>-aiplatform.googleapis.com`.
- The model paths are scoped to the configured project and location:
  `/v1/projects/<project>/locations/<location>/publishers/*/models/*`,
  `/models/*`, `/endpoints/*` and
  `/v1beta1/projects/<project>/locations/<location>/publishers/*/models/*`.
- Bearer auth is used; the token never enters the agent container, the generated
  OpenCode config or an event stream.
- The route sets `canonical: "google-vertex"` so the generated config inherits
  OpenCode's bundled Vertex model limits, pricing and capabilities. Pass
  `models` to override individual models, or `canonical: false` with explicit
  `models` metadata to avoid the bundled catalog entirely. Core requires
  metadata for every used model on a custom provider, so `canonical: false`
  without enough entries fails `MODEL_UNAVAILABLE` at startup.

A failed or expired token surfaces as `MODEL_UNAVAILABLE`. The executor
refreshes the token before expiry and fails affected requests closed if a
refresh fails.

## Security

Use a dedicated service account with `roles/aiplatform.user` or narrower
Vertex AI permissions. The default OAuth scope is the broad cloud-platform
scope; the IAM policy is the effective restriction. The host process can mint a
token for that account, so keep the plugin and its credentials on a trusted
host.

## Testing

Unit tests use a stubbed auth client and run without GCP. The opt-in integration
test needs a GCP project and application default credentials:

```sh
FOUNDRY_VERTEX_INTEGRATION=1 \
FOUNDRY_VERTEX_PROJECT=my-project \
FOUNDRY_VERTEX_LOCATION=us-central1 \
FOUNDRY_VERTEX_MODEL=gemini-3.6-flash \
mise exec -- pnpm --filter @atypica/foundry-plugin-vertex test
```

The ADC token test runs wherever ADC works. The full isolated prompt test
additionally needs Linux, Docker and a built isolated image, and is enabled with
`FOUNDRY_VERTEX_RUN=1`. The route's model-path shape depends on the OpenCode
Vertex provider; the gated run is the check for that.
