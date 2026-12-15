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

## Per-agent policy and audit

Add `authorize(request, context)` and `audit(entry)` to narrow host access per
agent or stage and attribute calls:

```ts
httpGet({
  hosts: ["docs.example.com", "example.org"],
  authorize(request, context) {
    // request: { url, host, method }; context is BrokeredToolContext.
    return context.agentID !== "assay-summarizer" && request.host === "docs.example.com";
  },
  audit(entry) {
    // entry.agentID, runID, sessionID and callID attribute the call.
  },
});
```

`authorize` runs after the exact host allowlist check and before DNS lookup or
fetch, on the initial request and on every redirect hop. Return `true` to allow;
any other return value or a thrown error denies fail-closed as a tool error
(`http_get request denied by policy` or `http_get request policy check failed`)
without resolving or fetching the target. Denied hosts or redirects are audited
with `authorized: false` and an error label; per-hop values are reset when a
redirect advances so a blocked target never inherits the previous hop's status
or authorization.

`audit(entry)` receives run/session/agent/call attribution, the final method,
URL and host, status, duration, response bytes, redirect count, policy decision
and a short error label. It never receives response bodies. Audit failures are
swallowed. The global host allowlist, SSRF checks, redirect revalidation,
content-type checks and bounds remain the outer invariants.
