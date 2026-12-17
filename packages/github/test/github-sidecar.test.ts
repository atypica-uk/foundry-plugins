import { describe, expect, it, vi } from "vitest";
import { github, type GithubOptions } from "../src/index";
import { run as runGithubSidecar } from "../src/sidecar";

const TOKEN = "ghp_sidecar_token_123456";

function definition(options: GithubOptions = {}) {
  const plugin = github({ token: TOKEN, ...options });
  const tool = plugin.brokeredTools?.[0];
  if (tool === undefined) throw new Error("expected a brokered tool");
  return tool;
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

function context(
  fetch: typeof globalThis.fetch,
  options: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
) {
  return {
    fetch,
    signal: new AbortController().signal,
    progress: () => undefined,
    options: {
      timeoutMs: 1_000,
      maxBytes: 1024,
      userAgent: "@atypica/foundry-plugin-github",
      ...options,
    },
    credentials: { GITHUB_TOKEN: TOKEN },
    runID: "run-sidecar",
    sessionID: "ses-sidecar",
    agentID: "agent-sidecar",
    callID: "call-sidecar",
    ...overrides,
  };
}

function parse(result: { content: string }) {
  return JSON.parse(result.content) as Record<string, unknown>;
}

describe("github_api sidecar descriptor", () => {
  it("declares serializable sidecar options and host-resolved token credentials", () => {
    const tool = definition({
      timeoutMs: 5_000,
      maxBytes: 2_048,
      userAgent: "sidecar-agent",
      writes: { allow: ["create_issue_comment", "remove_label"] },
    });
    expect(tool.sidecar).toMatchObject({
      module: expect.stringMatching(/sidecar\.mjs$/),
      export: "run",
      options: {
        timeoutMs: 5_000,
        maxBytes: 2_048,
        userAgent: "sidecar-agent",
        writes: { allow: ["create_issue_comment", "remove_label"] },
      },
      credentials: { GITHUB_TOKEN: TOKEN },
    });
    expect(tool.maxEgressBytes).toBe(1_048_576);
    expect(JSON.stringify(tool.sidecar?.options)).not.toContain(TOKEN);
    expect(JSON.stringify(tool.sidecar?.options)).not.toContain("policy");
    expect(JSON.stringify(tool.sidecar?.options)).not.toContain("audit");
    expect(JSON.stringify(tool.sidecar?.options)).not.toContain("authorize");
  });

  it("accepts a refreshing token source as the sidecar credential", async () => {
    const source = { getToken: async () => ({ token: TOKEN }) };
    const tool = definition({ token: source });
    const credential = tool.sidecar?.credentials?.GITHUB_TOKEN as {
      getToken: (context: { signal: AbortSignal }) => Promise<{ token: string }>;
    };
    expect(credential).not.toBe(source);
    await expect(credential.getToken({ signal: new AbortController().signal })).resolves.toEqual({
      token: TOKEN,
    });
  });

  it("omits the sidecar descriptor fail-closed for host-only hooks", () => {
    expect(definition({ policy: () => true }).sidecar).toBeUndefined();
    expect(definition({ audit: () => undefined }).sidecar).toBeUndefined();
    expect(
      definition({
        writes: { allow: ["create_issue"], authorize: () => true },
      }).sidecar,
    ).toBeUndefined();
  });
});

describe("github_api sidecar handler", () => {
  it("reads through context.fetch with the credential and configured options", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse(
        { full_name: "acme/app" },
        200,
        { "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1700000000" },
      ),
    );
    const result = await runGithubSidecar(
      { method: "GET", path: "/repos/acme/app" },
      context(fetch, { userAgent: "sidecar-agent" }),
    );
    expect(result.isError).toBeUndefined();
    expect(parse(result)).toEqual({
      status: 200,
      data: { full_name: "acme/app" },
      rateLimit: { remaining: 42, reset: 1_700_000_000 },
    });
    const [url, init] = fetch.mock.calls[0]! as unknown as [RequestInfo, RequestInit];
    expect(String(url)).toBe("https://api.github.com/repos/acme/app");
    expect(init.method).toBe("GET");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("user-agent")).toBe("sidecar-agent");
    expect(result.content).not.toContain(TOKEN);
  });

  it("enforces the writes allowlist, method/path checks and redirects", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return jsonResponse({ title: "updated" }, 200);
      }
      if (init?.method === "GET") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/next" },
        });
      }
      return jsonResponse({ id: 7 }, 201);
    });

    const disabled = await runGithubSidecar(
      {
        method: "POST",
        path: "/repos/acme/app/issues/7/comments",
        body: { body: "hello" },
      },
      context(fetch, { writes: { allow: ["create_issue"] } }),
    );
    expect(disabled.isError).toBe(true);
    expect(disabled.content).toContain("disabled");
    expect(fetch).not.toHaveBeenCalled();

    const enabled = await runGithubSidecar(
      {
        method: "PATCH",
        path: "/repos/acme/app/issues/7",
        body: { title: "updated" },
      },
      context(fetch, { writes: { allow: ["update_issue"] } }),
    );
    expect(enabled.isError).toBeUndefined();
    expect(parse(enabled).data).toEqual({ title: "updated" });
    const [, init] = fetch.mock.calls[0]! as unknown as [RequestInfo, RequestInit];
    expect(init.method).toBe("PATCH");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ title: "updated" }));

    const redirected = await runGithubSidecar(
      { method: "GET", path: "/repos/acme/app" },
      context(fetch),
    );
    expect(redirected.isError).toBe(true);
    expect(redirected.content).toContain("redirects are refused");
  });

  it("fails closed for missing credentials, invalid input and response bounds", async () => {
    const fetch = vi.fn(async () =>
      new Response("x".repeat(200), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const missing = await runGithubSidecar(
      { method: "GET", path: "/repos/acme/app" },
      context(fetch, {}, { credentials: {} }),
    );
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("token unavailable");
    expect(fetch).not.toHaveBeenCalled();

    for (const input of [
      { method: "GET", path: "https://api.github.com/repos/acme/app" },
      { method: "GET", path: "/repos/acme/app?x=1" },
      { method: "GET", path: "/repos/acme/app", query: { access_token: "x" } },
      { method: "GET", path: "/repos/acme/app", body: {} },
    ]) {
      const result = await runGithubSidecar(input, context(fetch));
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }

    const oversized = await runGithubSidecar(
      { method: "GET", path: "/repos/acme/app" },
      context(fetch, { maxBytes: 50 }),
    );
    expect(oversized.isError).toBe(true);
    expect(oversized.content).toContain("response exceeded 50 bytes");

    for (const options of [
      { timeoutMs: 0 },
      { timeoutMs: 60_001 },
      { maxBytes: 0 },
      { maxBytes: 1024 * 1024 + 1 },
      { userAgent: "" },
      { writes: {} },
      { writes: { allow: [] } },
      { writes: { allow: ["unknown"] } },
    ]) {
      await expect(
        runGithubSidecar(
          { method: "GET", path: "/repos/acme/app" },
          context(fetch, options),
        ),
        JSON.stringify(options),
      ).rejects.toThrow(/github: /);
    }
  });

  it("declares a compatible maxEgressBytes bound for large responses", () => {
    const tool = definition({ maxBytes: 1024 * 1024 });
    expect(tool.maxEgressBytes).toBeGreaterThan(1_048_576);
    expect(tool.maxEgressBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it("redacts echoed tokens, forwards progress and handles cancellation/timeout", async () => {
    const progress: string[] = [];
    const redacted = await runGithubSidecar(
      { method: "GET", path: "/user" },
      context(
        async () =>
          jsonResponse({ message: `bad token ${TOKEN}` }, 500, {
            "x-ratelimit-remaining": "42",
          }),
        {},
        { progress: (status: string) => progress.push(status) },
      ),
    );
    expect(redacted.isError).toBe(true);
    expect(redacted.content).not.toContain(TOKEN);
    expect(redacted.content).toContain("[REDACTED]");
    expect(progress).toContain("github: GET /user");
    expect(progress).toContain("github: GET /user -> 500");

    const controller = new AbortController();
    controller.abort();
    const cancelled = await runGithubSidecar(
      { method: "GET", path: "/user" },
      context(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new DOMException("Aborted", "AbortError"));
              return;
            }
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
        {},
        { signal: controller.signal },
      ),
    );
    expect(cancelled.isError).toBe(true);
    expect(cancelled.content).toContain("cancelled");

    const timedOut = await runGithubSidecar(
      { method: "GET", path: "/user" },
      context(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
        { timeoutMs: 10 },
      ),
    );
    expect(timedOut.isError).toBe(true);
    expect(timedOut.content).toContain("timed out");
  });
});
