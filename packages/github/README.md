# @atypica/foundry-plugin-github

GitHub REST brokered tools for `@atypica/foundry` isolated agents. Ships a
self-contained sidecar handler bundle for Foundry's default isolated
`runtime.broker.mode: "sidecar"` plus the legacy host `execute` handler for
explicit `runtime.broker.mode: "host"` compatibility. The host resolves the
token and delivers it only to the declaring tool's worker for a call; the agent
container never receives a credential or network access.

Brokered tools are **isolated-only**. Embedded and client mode own their tools,
so the plugin is rejected there.

```sh
npm install @atypica/foundry-plugin-github
```

```ts
import { defineConfig } from "@atypica/foundry";
import { github } from "@atypica/foundry-plugin-github";

export default defineConfig({
  modelPolicy,
  agents: "./agents",
  runtime: { mode: "isolated" },
  plugins: [
    github({
      // Defaults to GITHUB_TOKEN when omitted.
      token: process.env.GITHUB_TOKEN,
      // Writes are disabled unless named here.
      writes: {
        allow: ["create_issue_comment", "create_pull_request_review"],
      },
    }),
  ],
});
```

Agents must declare `github_api` in `tools`:

```yaml
tools: [read, grep, glob, github_api]
```

## Sidecar mode and host hooks

Sidecar mode runs the bundled handler in the networkless broker container. The
token is declared as a host-resolved `sidecar.credentials.GITHUB_TOKEN` value
(static string or refreshing `getToken` source), never in `sidecar.options`,
argv, environment, manifest or the agent container; the host in-memory store
delivers only this tool's resolved token to the worker for the call. The host
egress relay enforces the fixed `api.github.com` origin, the enabled read/write
methods, TLS/SNI validation and `maxEgressBytes`.

`policy`, `writes.authorize` and `audit` are host-process callbacks and cannot
cross the sidecar boundary. Configuring any of them omits the sidecar descriptor
fail-closed so the tool cannot silently lose its policy, authorization or audit
logic; set `runtime.broker.mode: "host"` for callback-based configurations until
a narrowly typed declarative hook is designed (Foundry FUP-28). The fixed path
allowlist, write opt-in, method/body/query validation, response bounds and
redirect refusal are enforced in both modes.

## The `github_api` tool

One typed tool issues a request against the fixed `https://api.github.com`
origin. Absolute URLs, other hosts, query strings in `path`, fragments, dot
segments and percent-encoded dot/slash/backslash are rejected.

Input:

| Field | Meaning |
|---|---|
| `method` | `GET`, `POST`, `PATCH`, `PUT` or `DELETE`. |
| `path` | A canonical API path such as `/repos/acme/app/pulls/12`. |
| `query` | Optional string/number/boolean parameters; `per_page` is at most 100. |
| `body` | Required for `POST`/`PATCH`/`PUT`; a JSON object of at most 128 KiB. |

The result is a JSON envelope:

```json
{
  "status": 200,
  "data": { "number": 12, "title": "..." },
  "next": "/repos/acme/app/pulls?page=2",
  "rateLimit": { "remaining": 4999, "reset": 1700000000 }
}
```

`next` is present when GitHub returns a same-host next link. Errors are
`isError: true` with `{ status, data, error }`; the token is redacted from the
output even if an upstream message echoes it.

### Reads

GET reads are enabled by default for:

- repositories: `/repos/{owner}/{repo}`;
- pull requests and issues: `/pulls`, `/issues`, `/pulls/{n}`, `/issues/{n}`;
- comments, reviews, files, commits, events and labels:
  `/pulls/{n}/{files|comments|reviews|commits|requested_reviewers}`,
  `/issues/{n}/{comments|events|labels|timeline}`;
- commits and checks: `/commits`, `/commits/{sha}`,
  `/commits/{sha}/{check-runs|status}`, `/check-runs/{id}`;
- contents and trees: `/contents/...`, `/git/trees/{ref}`;
- labels and branches: `/labels`, `/labels/{name}`, `/branches`,
  `/branches/{name}`;
- actions: `/actions/runs`, `/actions/runs/{id}`, `/actions/runs/{id}/jobs`;
- search: `/search/{issues|code|repositories|users}`;
- the authenticated user and rate limit: `/user`, `/rate_limit`.

### Writes

Writes are disabled unless the operation is named in `writes.allow`:

| Operation | Method and path |
|---|---|
| `create_issue` | `POST /repos/{owner}/{repo}/issues` |
| `update_issue` | `PATCH /repos/{owner}/{repo}/issues/{n}` |
| `create_issue_comment` | `POST /repos/{owner}/{repo}/issues/{n}/comments` |
| `create_pull_request_review` | `POST /repos/{owner}/{repo}/pulls/{n}/reviews` |
| `add_labels` | `POST /repos/{owner}/{repo}/issues/{n}/labels` |
| `set_labels` | `PUT /repos/{owner}/{repo}/issues/{n}/labels` |
| `remove_label` | `DELETE /repos/{owner}/{repo}/issues/{n}/labels/{name}` |

In host compatibility mode, `authorize(request, context)` runs before an enabled write and can deny it by
returning `false` or throwing. The request contains the operation, method,
path, query, body, repository coordinates and a short summary; `context` is the
Foundry `BrokeredToolContext` (`agentID`, `sessionID`, `runID`, `callID`,
`signal`). The plugin never logs the body.

`audit(entry)` receives run/session/agent/call attribution, the method, path,
status, duration, operation, authorization decision, policy decision,
request/response bytes and a short error label. It never receives the token or
the request/response bodies. Audit failures are swallowed.

## Per-agent policy (host mode)

In `runtime.broker.mode: "host"`, add `policy(request, context)` to narrow the fixed read path allowlist per agent
or stage and to gate writes in one place:

```ts
github({
  token: GITHUB_TOKEN,
  policy(request, context) {
    if (context.agentID === "assay-summarizer") return false;
    return request.owner === "acme" && request.repo === "app";
  },
  audit(entry) {
    // entry.agentID, runID, sessionID and callID attribute the call.
  },
});
```

`policy` runs for every read and write after input, path, method and write
allowlist validation, before `writes.authorize` and before any upstream fetch.
It receives the same request shape as `writes.authorize` (method, canonical
path, query, optional body, parsed repository coordinates, write operation when
applicable, short summary) plus the `BrokeredToolContext`. Return `true` to
allow; any other return value or a thrown error denies fail-closed as a tool
error (`github_api request denied by policy` or `github_api request policy check
failed`) without contacting GitHub. A denied call is audited with
`policy: "deny"` or `policy: "error"`; an allowed call records
`policy: "allow"`. The global path allowlist, fixed `api.github.com` origin,
bounds and token redaction still apply.

## Token sources

`token` accepts a static string or a refreshing source:

```ts
import { github } from "@atypica/foundry-plugin-github";

github({
  token: {
    async getToken({ signal }) {
      return { token: await mintInstallationToken(signal), expiresAt };
    },
  },
});
```

Without `token`, the plugin reads `GITHUB_TOKEN`. A source is called on the host
and cached until 60 seconds before `expiresAt`; a source failure fails the tool
call closed. In sidecar mode the same source is owned by Foundry's in-memory
sidecar credential store so refreshes reach future calls without restarting the
sidecar; a failed refresh removes the credential and fails later calls closed.
Tokens never appear in the generated config, agent environment, manifest, tool
output, progress or audit entries.

## Bounds and failure behavior

- The request deadline defaults to 15 seconds (maximum 60) and is passed to the
  broker call with a 5-second grace.
- Response bodies default to 256 KiB (maximum 1 MiB); input is capped at 128 KiB
  plus framing.
- GitHub redirects are refused: host mode uses `redirect: "error"` and the
  sidecar handler explicitly rejects 3xx responses; there is no host outside
  `api.github.com`.
- HTTP 401, rate limits, timeouts, oversized responses and authorization
  denials are tool errors, never crashes.
- `egress` declares `api.github.com` and only the write methods enabled by
  `writes.allow`. Sidecar mode enforces it in the host egress relay; host mode
  retains the declarative/trusted-handler residual.
- A configured `policy` callback is fail-closed: only an exact `true` allows
  the call, and throws or non-boolean returns deny before any fetch.

## Security

Treat the GitHub token as a host credential scoped as narrowly as possible. Use
a fine-grained personal access token or a GitHub App installation token limited
to the repositories and permissions the workflow needs. The tool is an
intentional egress channel; its output is untrusted data. Writes are explicit,
authorization-gated and audited, but idempotency and confirmation remain your
policy. See Foundry's threat model for brokered tools.
