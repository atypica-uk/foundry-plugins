import { afterEach, describe, expect, it, vi } from "vitest";
import { FoundryError } from "@atypica/foundry";
import {
  github,
  type GithubAuditEntry,
  type GithubDependencies,
  type GithubOptions,
  type GithubPolicyRequest,
  type GithubWriteRequest,
} from "../src/index";

const TOKEN = "ghp_test_token_1234567890";

function tool(
  options: Partial<GithubOptions> = {},
  dependencies: GithubDependencies = {},
) {
  const plugin = github(
    { token: TOKEN, ...options },
    dependencies,
  );
  const definition = plugin.brokeredTools?.[0];
  if (definition === undefined || definition.execute === undefined) {
    throw new Error("expected a brokered tool");
  }
  return Object.assign(definition, { execute: definition.execute });
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    signal: new AbortController().signal,
    runID: "run",
    sessionID: "ses",
    agentID: "agent",
    callID: "call",
    progress: () => undefined,
    ...overrides,
  };
}

function jsonResponse(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function parse(result: { content: string }) {
  return JSON.parse(result.content) as Record<string, any>;
}

function mockFetch(
  handler: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  return vi.fn(handler);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("github options", () => {
  it("declares the brokered tool and read-only egress by default", () => {
    const definition = tool();

    expect(definition.name).toBe("github_api");
    expect(definition.egress).toEqual({
      hosts: ["api.github.com"],
      methods: ["GET"],
    });
    expect(definition.input.required).toEqual(["method", "path"]);
  });

  it("adds enabled write methods to the egress policy", () => {
    const definition = tool({
      writes: { allow: ["create_issue_comment", "add_labels", "remove_label"] },
    });

    expect(definition.egress).toEqual({
      hosts: ["api.github.com"],
      methods: ["GET", "POST", "DELETE"],
    });
  });

  it("requires a token and rejects malformed options", () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    expect(() => github()).toThrow(FoundryError);

    for (const options of [
      { token: "" },
      { token: 42 },
      { token: { getToken: "nope" } },
      { token: { getToken: async () => ({ token: "t" }), extra: true } },
      { token: '{"access_token":"x"}' },
      { token: TOKEN, timeoutMs: 0 },
      { token: TOKEN, timeoutMs: 60_001 },
      { token: TOKEN, maxBytes: 0 },
      { token: TOKEN, maxBytes: 1024 * 1024 + 1 },
      { token: TOKEN, userAgent: "" },
      { token: TOKEN, audit: "nope" },
      { token: TOKEN, policy: "nope" },
      { token: TOKEN, writes: { allow: [] } },
      { token: TOKEN, writes: { allow: ["unknown"] } },
      { token: TOKEN, writes: { allow: ["create_issue"], authorize: "nope" } },
    ]) {
      expect(() => github(options as unknown as GithubOptions), JSON.stringify(options)).toThrow(
        FoundryError,
      );
    }
  });

  it("reads GITHUB_TOKEN when no token is passed", () => {
    vi.stubEnv("GITHUB_TOKEN", TOKEN);
    expect(tool({ token: undefined }).name).toBe("github_api");
  });
});

describe("github_api reads", () => {
  it("fetches a repository with the host-held token", async () => {
    const fetch = mockFetch(async () =>
      jsonResponse({ full_name: "acme/app", private: true }),
    );
    const audit: GithubAuditEntry[] = [];
    const result = await tool({ audit: (entry) => audit.push(entry) }, { fetch }).execute(
      { method: "GET", path: "/repos/acme/app" },
      context(),
    );

    expect(result.isError).toBeUndefined();
    const body = parse(result);
    expect(body).toEqual({
      status: 200,
      data: { full_name: "acme/app", private: true },
    });
    expect(result.content).not.toContain(TOKEN);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.github.com/repos/acme/app");
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(headers.get("content-type")).toBeNull();
    expect(audit).toEqual([
      expect.objectContaining({
        runID: "run",
        sessionID: "ses",
        agentID: "agent",
        callID: "call",
        method: "GET",
        path: "/repos/acme/app",
        status: 200,
        responseBytes: expect.any(Number),
        durationMs: expect.any(Number),
      }),
    ]);
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
  });

  it("applies a context-aware read policy and denies before fetching", async () => {
    const calls: Array<{
      request: GithubPolicyRequest;
      context: ReturnType<typeof context>;
    }> = [];
    const fetch = mockFetch(async () => jsonResponse({ ok: true }));
    const audit: GithubAuditEntry[] = [];
    const definition = tool(
      {
        policy: async (request, brokerContext) => {
          calls.push({ request, context: brokerContext as ReturnType<typeof context> });
          return request.owner === "acme" && request.path.startsWith("/repos/acme/app");
        },
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    );
    const ctx = context({
      runID: "run-7",
      sessionID: "ses-8",
      agentID: "assay-finder",
      callID: "call-9",
    });

    const allowed = await definition.execute(
      {
        method: "GET",
        path: "/repos/acme/app/pulls/12/files",
        query: { per_page: 10 },
      },
      ctx,
    );
    expect(allowed.isError).toBeUndefined();
    expect(calls[0]?.request).toMatchObject({
      method: "GET",
      path: "/repos/acme/app/pulls/12/files",
      query: { per_page: "10" },
      owner: "acme",
      repo: "app",
      number: 12,
      summary: "read /repos/acme/app/pulls/12/files",
    });
    expect(calls[0]?.context).toBe(ctx);
    expect(calls[0]?.context.agentID).toBe("assay-finder");
    expect(calls[0]?.context.callID).toBe("call-9");
    expect(audit[0]).toMatchObject({
      runID: "run-7",
      sessionID: "ses-8",
      agentID: "assay-finder",
      callID: "call-9",
      policy: "allow",
      status: 200,
    });

    const denied = await definition.execute(
      { method: "GET", path: "/repos/other/app" },
      ctx,
    );
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain("denied by policy");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(audit[1]).toMatchObject({
      runID: "run-7",
      sessionID: "ses-8",
      agentID: "assay-finder",
      callID: "call-9",
      policy: "deny",
      error: "policy denied",
    });
    expect(audit[1]?.status).toBeUndefined();
  });

  it("fails closed when the policy callback throws", async () => {
    const fetch = vi.fn();
    const audit: GithubAuditEntry[] = [];
    const result = await tool(
      {
        policy: async () => {
          throw new Error(`secret ${TOKEN}`);
        },
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    ).execute(
      { method: "GET", path: "/repos/acme/app" },
      context({ agentID: "assay-verifier" }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("policy check failed");
    expect(result.content).not.toContain(TOKEN);
    expect(fetch).not.toHaveBeenCalled();
    expect(audit[0]).toMatchObject({
      agentID: "assay-verifier",
      policy: "error",
      error: "policy error",
    });
  });

  it("encodes query parameters and bounds pagination", async () => {
    const fetch = mockFetch(async () => jsonResponse({ total_count: 0, items: [] }));
    const result = await tool({}, { fetch }).execute(
      {
        method: "GET",
        path: "/search/issues",
        query: { q: "repo:acme/app is:open", per_page: 5, page: 2, draft: false },
      },
      context(),
    );

    expect(result.isError).toBeUndefined();
    const url = new URL(String(fetch.mock.calls[0]![0]));
    expect(url.origin).toBe("https://api.github.com");
    expect(url.pathname).toBe("/search/issues");
    expect(url.searchParams.get("q")).toBe("repo:acme/app is:open");
    expect(url.searchParams.get("per_page")).toBe("5");
    expect(url.searchParams.get("page")).toBe("2");
    expect(url.searchParams.get("draft")).toBe("false");
  });

  it("exposes next-page and rate-limit headers", async () => {
    const result = await tool({}, {
      fetch: async () =>
        jsonResponse([{ number: 1 }], 200, {
          link: '<https://api.github.com/repos/acme/app/pulls?page=2>; rel="next", <https://api.github.com/repos/acme/app/pulls?page=9>; rel="last"',
          "x-ratelimit-remaining": "42",
          "x-ratelimit-reset": "1700000000",
        }),
    }).execute(
      { method: "GET", path: "/repos/acme/app/pulls" },
      context(),
    );

    expect(parse(result)).toEqual({
      status: 200,
      data: [{ number: 1 }],
      next: "/repos/acme/app/pulls?page=2",
      rateLimit: { remaining: 42, reset: 1_700_000_000 },
    });
  });

  it("does not expose an off-host next link", async () => {
    const result = await tool({}, {
      fetch: async () =>
        jsonResponse({}, 200, {
          link: '<https://evil.example/next>; rel="next"',
        }),
    }).execute({ method: "GET", path: "/repos/acme/app" }, context());

    expect(parse(result).next).toBeUndefined();
  });

  it("returns non-JSON bodies as text", async () => {
    const result = await tool({}, {
      fetch: async () =>
        new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }),
    }).execute({ method: "GET", path: "/rate_limit" }, context());

    expect(parse(result)).toEqual({ status: 200, data: "ok" });
  });

  it("rejects malformed and unsafe paths before fetching", async () => {
    const fetch = vi.fn();
    for (const path of [
      "https://api.github.com/repos/acme/app",
      "/repos/acme/app?x=1",
      "/repos/acme/app#frag",
      "/repos//app",
      "/repos/../app",
      "/repos/acme/..",
      "/repos/acme/%2e%2e",
      "/repos/acme/%2Fapp",
      "/repos/acme/app\\x",
      "/repos/acme/app x",
      "/user/keys",
      "relative/path",
    ]) {
      const result = await tool({}, { fetch }).execute(
        { method: "GET", path },
        context(),
      );
      expect(result.isError, path).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects invalid query values", async () => {
    const fetch = vi.fn();
    for (const query of [
      { per_page: 101 },
      { per_page: 0 },
      { page: 0 },
      { page: 1.5 },
      { "bad key": "x" },
      { access_token: TOKEN },
      { q: "x".repeat(0) + "\u0000" },
      { q: ["a"] },
      { q: Number.NaN },
    ]) {
      const result = await tool({}, { fetch }).execute(
        { method: "GET", path: "/search/issues", query },
        context(),
      );
      expect(result.isError, JSON.stringify(query)).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a GET body and write methods without a body", async () => {
    const fetch = vi.fn();
    expect(
      (
        await tool({}, { fetch }).execute(
          { method: "GET", path: "/repos/acme/app", body: {} },
          context(),
        )
      ).isError,
    ).toBe(true);
    expect(
      (
        await tool({}, { fetch }).execute(
          { method: "POST", path: "/repos/acme/app/issues" },
          context(),
        )
      ).isError,
    ).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("github_api writes", () => {
  it("denies writes by default without calling GitHub", async () => {
    const fetch = vi.fn();
    const audit: GithubAuditEntry[] = [];
    const result = await tool({ audit: (entry) => audit.push(entry) }, { fetch }).execute(
      {
        method: "POST",
        path: "/repos/acme/app/issues/7/comments",
        body: { body: "hello" },
      },
      context(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("disabled");
    expect(fetch).not.toHaveBeenCalled();
    expect(audit).toEqual([
      expect.objectContaining({
        operation: "create_issue_comment",
        authorized: false,
        error: "write disabled",
      }),
    ]);
  });

  it("calls an enabled write with a JSON body", async () => {
    const fetch = mockFetch(async () => jsonResponse({ id: 99 }, 201));
    const seen: GithubWriteRequest[] = [];
    const audit: GithubAuditEntry[] = [];
    const result = await tool(
      {
        writes: {
          allow: ["create_issue_comment"],
          authorize: async (request) => {
            seen.push(request);
            return true;
          },
        },
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    ).execute(
      {
        method: "POST",
        path: "/repos/acme/app/issues/7/comments",
        query: { note: "x" },
        body: { body: "hello" },
      },
      context(),
    );

    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual({ status: 201, data: { id: 99 } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.github.com/repos/acme/app/issues/7/comments?note=x");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.body).toBe(JSON.stringify({ body: "hello" }));
    expect(seen).toEqual([
      expect.objectContaining({
        operation: "create_issue_comment",
        method: "POST",
        path: "/repos/acme/app/issues/7/comments",
        owner: "acme",
        repo: "app",
        number: 7,
        summary: "comment on acme/app#7",
        body: { body: "hello" },
      }),
    ]);
    expect(audit).toEqual([
      expect.objectContaining({
        operation: "create_issue_comment",
        authorized: true,
        status: 201,
        requestBytes: Buffer.byteLength(JSON.stringify({ body: "hello" })),
      }),
    ]);
  });

  it("passes broker context to write policy and authorize callbacks", async () => {
    const fetch = mockFetch(async () => jsonResponse({ id: 1 }, 201));
    const policySeen: GithubPolicyRequest[] = [];
    const authorizeSeen: Array<{
      request: GithubWriteRequest;
      context: ReturnType<typeof context>;
    }> = [];
    const audit: GithubAuditEntry[] = [];
    const ctx = context({
      runID: "run-w",
      sessionID: "ses-w",
      agentID: "assay-suggester",
      callID: "call-w",
    });
    const result = await tool(
      {
        policy: async (request, brokerContext) => {
          expect(brokerContext.agentID).toBe("assay-suggester");
          policySeen.push(request);
          return true;
        },
        writes: {
          allow: ["create_issue_comment"],
          authorize: async (request, brokerContext) => {
            authorizeSeen.push({
              request,
              context: brokerContext as ReturnType<typeof context>,
            });
            return brokerContext.callID === "call-w";
          },
        },
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    ).execute(
      {
        method: "POST",
        path: "/repos/acme/app/issues/7/comments",
        body: { body: "sensitive-body-text" },
      },
      ctx,
    );

    expect(result.isError).toBeUndefined();
    expect(policySeen[0]).toMatchObject({
      operation: "create_issue_comment",
      owner: "acme",
      repo: "app",
      number: 7,
      summary: "comment on acme/app#7",
      body: { body: "sensitive-body-text" },
    });
    expect(policySeen[0]?.method).toBe("POST");
    expect(authorizeSeen[0]?.context).toBe(ctx);
    expect(audit[0]).toMatchObject({
      runID: "run-w",
      sessionID: "ses-w",
      agentID: "assay-suggester",
      callID: "call-w",
      policy: "allow",
      authorized: true,
      status: 201,
    });
    expect(JSON.stringify(audit)).not.toContain("sensitive-body-text");
  });

  it("denies a policy-rejected write before authorize or fetch", async () => {
    const fetch = vi.fn();
    const authorize = vi.fn(() => true);
    const audit: GithubAuditEntry[] = [];
    const result = await tool(
      {
        policy: () => false,
        writes: { allow: ["create_issue_comment"], authorize },
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    ).execute(
      {
        method: "POST",
        path: "/repos/acme/app/issues/7/comments",
        body: { body: "sensitive-body-text" },
      },
      context(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("denied by policy");
    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(audit[0]).toMatchObject({
      operation: "create_issue_comment",
      policy: "deny",
      authorized: false,
      error: "policy denied",
    });
    expect(JSON.stringify(audit)).not.toContain("sensitive-body-text");
  });

  it("honours the authorization callback and treats a throw as denial", async () => {
    const fetch = vi.fn();
    const denied = await tool(
      { writes: { allow: ["create_issue"], authorize: () => false } },
      { fetch },
    ).execute(
      { method: "POST", path: "/repos/acme/app/issues", body: { title: "x" } },
      context(),
    );
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain("denied");

    const thrown = await tool(
      {
        writes: {
          allow: ["create_issue"],
          authorize: async () => {
            throw new Error("no");
          },
        },
      },
      { fetch },
    ).execute(
      { method: "POST", path: "/repos/acme/app/issues", body: { title: "x" } },
      context(),
    );
    expect(thrown.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("maps every enabled write operation to its method and path", async () => {
    const cases: Array<{
      operation:
        | "create_issue"
        | "update_issue"
        | "create_issue_comment"
        | "create_pull_request_review"
        | "add_labels"
        | "set_labels"
        | "remove_label";
      method: "POST" | "PATCH" | "PUT" | "DELETE";
      path: string;
      body?: Record<string, unknown>;
    }> = [
      { operation: "create_issue", method: "POST", path: "/repos/acme/app/issues", body: { title: "x" } },
      { operation: "update_issue", method: "PATCH", path: "/repos/acme/app/issues/1", body: { state: "closed" } },
      { operation: "create_issue_comment", method: "POST", path: "/repos/acme/app/issues/1/comments", body: { body: "x" } },
      { operation: "create_pull_request_review", method: "POST", path: "/repos/acme/app/pulls/1/reviews", body: { event: "APPROVE" } },
      { operation: "add_labels", method: "POST", path: "/repos/acme/app/issues/1/labels", body: { labels: ["bug"] } },
      { operation: "set_labels", method: "PUT", path: "/repos/acme/app/issues/1/labels", body: { labels: ["bug"] } },
      { operation: "remove_label", method: "DELETE", path: "/repos/acme/app/issues/1/labels/bug" },
    ];

    for (const entry of cases) {
      const fetch = mockFetch(async () => jsonResponse({}, 200));
      const result = await tool(
        { writes: { allow: [entry.operation] } },
        { fetch },
      ).execute(
        {
          method: entry.method,
          path: entry.path,
          ...(entry.body === undefined ? {} : { body: entry.body }),
        },
        context(),
      );
      expect(result.isError, entry.operation).toBeUndefined();
      expect(fetch.mock.calls[0]![0], entry.operation).toBe(
        `https://api.github.com${entry.path}`,
      );
      expect(fetch.mock.calls[0]![1]?.method, entry.operation).toBe(entry.method);
    }
  });

  it("rejects a write operation that is not enabled", async () => {
    const fetch = vi.fn();
    const result = await tool(
      { writes: { allow: ["create_issue"] } },
      { fetch },
    ).execute(
      { method: "POST", path: "/repos/acme/app/issues/1/comments", body: { body: "x" } },
      context(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("disabled");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a write method on a read path and an unknown write path", async () => {
    const fetch = vi.fn();
    for (const input of [
      { method: "POST", path: "/repos/acme/app", body: {} },
      { method: "DELETE", path: "/repos/acme/app/issues/1" },
      { method: "PATCH", path: "/repos/acme/app/unknown", body: {} },
    ]) {
      const result = await tool(
        {
          writes: {
            allow: [
              "create_issue",
              "update_issue",
              "create_issue_comment",
              "create_pull_request_review",
              "add_labels",
              "set_labels",
              "remove_label",
            ],
          },
        },
        { fetch },
      ).execute(input, context());
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("github_api failures and token handling", () => {
  it("reports authentication and rate-limit errors without the token", async () => {
    const auth = await tool({}, {
      fetch: async () => jsonResponse({ message: "Bad credentials" }, 401),
    }).execute({ method: "GET", path: "/user" }, context());
    expect(auth.isError).toBe(true);
    expect(parse(auth).error).toBe("GitHub authentication failed");
    expect(auth.content).not.toContain(TOKEN);

    const limited = await tool({}, {
      fetch: async () =>
        jsonResponse(
          { message: "API rate limit exceeded" },
          403,
          { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000000" },
        ),
    }).execute({ method: "GET", path: "/user" }, context());
    expect(limited.isError).toBe(true);
    expect(parse(limited).error).toContain("rate limit exceeded");
    expect(parse(limited).error).toContain("2023-11-14");
  });

  it("redacts a token echoed in a response", async () => {
    const result = await tool({}, {
      fetch: async () => jsonResponse({ message: `bad token ${TOKEN}` }, 500),
    }).execute({ method: "GET", path: "/user" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).not.toContain(TOKEN);
    expect(result.content).toContain("[REDACTED]");
  });

  it("bounds response bodies", async () => {
    const result = await tool({ maxBytes: 32 }, {
      fetch: async () => jsonResponse({ value: "x".repeat(100) }),
    }).execute({ method: "GET", path: "/user" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("exceeded 32 bytes");
  });

  it("times out a slow request", async () => {
    const result = await tool({ timeoutMs: 10 }, {
      fetch: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    }).execute({ method: "GET", path: "/user" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("timed out");
  });

  it("uses and caches a refreshing token source", async () => {
    let calls = 0;
    const source = {
      getToken: async () => {
        calls += 1;
        return {
          token: `${TOKEN}-${calls}`,
          expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
        };
      },
    };
    const fetch = mockFetch(async () => jsonResponse({}));
    const definition = tool({ token: source }, { fetch });

    await definition.execute({ method: "GET", path: "/user" }, context());
    await definition.execute({ method: "GET", path: "/user" }, context());

    expect(calls).toBe(1);
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("authorization")).toBe(
      `Bearer ${TOKEN}-1`,
    );
  });

  it("fails closed when the token source throws", async () => {
    const result = await tool(
      {
        token: {
          getToken: async () => {
            throw new Error(`secret ${TOKEN}`);
          },
        },
      },
      { fetch: vi.fn() },
    ).execute({ method: "GET", path: "/user" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("token source failed");
    expect(result.content).not.toContain(TOKEN);
  });
});
