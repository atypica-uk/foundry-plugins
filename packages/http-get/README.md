# @atypica/foundry-plugin-http-get

Allowlisted, SSRF-guarded `GET`/`HEAD` access for isolated Foundry agents.
Ships a self-contained sidecar handler bundle for Foundry's default isolated
`runtime.broker.mode: "sidecar"` plus the legacy host `execute` handler for
explicit `runtime.broker.mode: "host"` compatibility.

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
- **SSRF guards.** In sidecar mode the host-owned egress relay resolves every
  hostname, rejects loopback/private/link-local/multicast/reserved addresses,
  and pins the validated address for the connection with TLS/SNI validation. In
  host compatibility mode the handler performs a preflight lookup, which retains
  the documented DNS-rebinding residual; use sidecar mode for enforced egress.
- **Bounded.** The request deadline defaults to 10 s; the response body defaults
  to 128 KiB and hard-caps at 1 MiB. The sidecar relay also enforces the declared
  declared `maxEgressBytes` across request and response bodies (at least the
  1 MiB default, raised with `maxBytes`).
- **Text only.** `text/*`, JSON, XML, JavaScript and form content types are
  returned. Other content types are refused.
- **No redirect escape.** `Location` must remain on the allowlist and
  credential-free; each redirect hop is re-validated by the handler and by the
  host egress relay in sidecar mode. Sidecar mode is HTTPS-only because the
  declared egress origins are HTTPS; host compatibility mode still accepts
  HTTP(S).

## Sidecar mode and host hooks

Sidecar mode is the default for isolated Foundry and runs the bundled handler in
the networkless broker container. The bundle carries only serializable options
and needs no credentials. `context.fetch` goes through the host relay, so the
handler does not perform DNS lookup itself.

`authorize` and `audit` are host-process callbacks and cannot cross the sidecar
boundary. Configuring either one omits the sidecar descriptor fail-closed so the
tool cannot silently lose its policy or audit hook; set
`runtime.broker.mode: "host"` for callback-based configurations until a narrowly
typed declarative hook is designed (Foundry FUP-28). The global host allowlist,
redirect revalidation, content-type checks and byte/time bounds remain enforced
in both modes.

## Per-agent policy and audit (host mode)

In `runtime.broker.mode: "host"`, add `authorize(request, context)` and
`audit(entry)` to narrow host access per agent or stage and attribute calls:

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
