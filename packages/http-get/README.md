# @atypica/foundry-plugin-http-get

Allowlisted, SSRF-guarded `GET`/`HEAD` access for isolated Foundry agents.

```ts
import { defineConfig } from "@atypica/foundry";
import { httpGet } from "@atypica/foundry-plugin-http-get";

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  runtime: { mode: "isolated" },
  plugins: [
    httpGet({
      hosts: ["docs.example.com", "developer.mozilla.org"],
      timeoutMs: 10_000,
      maxBytes: 128 * 1024,
    }),
  ],
});
```

The plugin declares a brokered tool named `http_get`:

```json
{ "url": "https://docs.example.com/guide", "method": "GET" }
```

## Safety properties

- **Exact host allowlist.** Wildcards are not supported. Each redirect is
  re-checked against the allowlist.
- **GET/HEAD only.** No custom headers, cookies or credentials are accepted;
  URLs with embedded credentials are refused.
- **SSRF guards.** The hostname is resolved before every request. Private,
  loopback, link-local, multicast, documentation and reserved IPv4/IPv6 ranges
  are refused.
- **Bounded.** The request deadline defaults to 10 s; the response body defaults
  to 128 KiB and hard-caps at 1 MiB.
- **Text only.** `text/*`, JSON, XML, JavaScript and form content types are
  returned. Other content types are refused.
- **No redirect escape.** `Location` must remain HTTP(S), credential-free and
  on the allowlist.

The tool handler still runs in the host process and is trusted code. DNS
rebinding between the preflight lookup and the actual fetch is a residual risk;
pin or proxy the transport if that matters for your deployment.
