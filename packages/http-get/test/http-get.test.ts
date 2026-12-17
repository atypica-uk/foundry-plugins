import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { FoundryError } from "@atypica/foundry";
import { run as runSidecar } from "../src/sidecar";
import {
  httpGet,
  type HttpGetAuditEntry,
  type HttpGetDependencies,
  type HttpGetOptions,
  type HttpGetRequest,
} from "../src/index";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }] as const;

function tool(
  options: Partial<HttpGetOptions> = {},
  dependencies: HttpGetDependencies = {},
) {
  const plugin = httpGet(
    { hosts: ["docs.example.com"], ...options },
    { lookup: async () => PUBLIC, ...dependencies },
  );
  const definition = plugin.brokeredTools?.[0];
  if (definition === undefined || definition.execute === undefined) {
    throw new Error("expected a brokered tool");
  }
  return { ...definition, execute: definition.execute };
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

function response(
  body: string | null,
  status: number,
  headers: Record<string, string>,
): Response {
  return new Response(body, { status, headers });
}

describe("httpGet options", () => {
  it("declares the brokered tool and egress policy", () => {
    const definition = tool({ hosts: ["docs.example.com", "example.org"] });

    expect(definition.name).toBe("http_get");
    expect(definition.egress).toEqual({
      hosts: ["docs.example.com", "example.org"],
      methods: ["GET", "HEAD"],
    });
    expect(definition.input.required).toEqual(["url"]);
  });

  it("rejects malformed hosts and bounds", () => {
    for (const options of [
      { hosts: [] },
      { hosts: ["*.example.com"] },
      { hosts: ["example.com/path"] },
      { hosts: ["user@example.com"] },
      { hosts: ["docs.example.com"], timeoutMs: 0 },
      { hosts: ["docs.example.com"], maxBytes: 2 * 1024 * 1024 },
      { hosts: ["docs.example.com"], maxRedirects: 11 },
      { hosts: ["docs.example.com"], userAgent: "" },
      { hosts: ["docs.example.com"], authorize: "nope" },
      { hosts: ["docs.example.com"], audit: "nope" },
    ]) {
      expect(() => httpGet(options as HttpGetOptions)).toThrow(FoundryError);
    }
  });
});

describe("http_get", () => {
  it("fetches text from an allowlisted public host", async () => {
    const fetch = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        response("hello", 200, { "content-type": "text/plain" }),
    );
    const result = await tool({}, { fetch }).execute(
      { url: "https://docs.example.com/guide" },
      context(),
    );

    expect(result).toEqual({ content: "hello" });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://docs.example.com/guide");
    expect(init).toMatchObject({
      method: "GET",
      redirect: "manual",
    });
    expect(new Headers(init?.headers).get("accept")).toContain("text/html");
  });

  it("accepts JSON content types with parameters", async () => {
    const result = await tool({}, {
      fetch: async () =>
        response('{"ok":true}', 200, {
          "content-type": "application/json; charset=utf-8",
        }),
    }).execute({ url: "https://docs.example.com/api" }, context());

    expect(result).toEqual({ content: '{"ok":true}' });
  });

  it("summarizes a HEAD response", async () => {
    const result = await tool({}, {
      fetch: async () =>
        response(null, 200, {
          "content-type": "text/html",
          "content-length": "1234",
        }),
    }).execute({ url: "https://docs.example.com/", method: "HEAD" }, context());

    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("HTTP 200");
    expect(result.content).toContain("content-type: text/html");
    expect(result.content).toContain("content-length: 1234");
  });

  it("evaluates a context-aware policy per hop and attributes audit entries", async () => {
    const seen: Array<{
      request: HttpGetRequest;
      context: ReturnType<typeof context>;
    }> = [];
    const audit: HttpGetAuditEntry[] = [];
    const fetch = vi.fn(
      async () =>
        response("sensitive-response-body", 200, { "content-type": "text/plain" }),
    );
    const ctx = context({
      runID: "run-http",
      sessionID: "ses-http",
      agentID: "assay-verifier",
      callID: "call-http",
    });
    const definition = tool(
      {
        hosts: ["docs.example.com", "other.example.com"],
        authorize: async (request, brokerContext) => {
          seen.push({ request, context: brokerContext as ReturnType<typeof context> });
          return request.host === "docs.example.com" && request.method === "GET";
        },
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    );

    const allowed = await definition.execute(
      { url: "https://docs.example.com/guide" },
      ctx,
    );
    expect(allowed).toEqual({ content: "sensitive-response-body" });
    expect(seen[0]?.request).toEqual({
      url: "https://docs.example.com/guide",
      host: "docs.example.com",
      method: "GET",
    });
    expect(seen[0]?.context.agentID).toBe("assay-verifier");
    expect(seen[0]?.context.callID).toBe("call-http");
    expect(audit[0]).toMatchObject({
      runID: "run-http",
      sessionID: "ses-http",
      agentID: "assay-verifier",
      callID: "call-http",
      method: "GET",
      url: "https://docs.example.com/guide",
      host: "docs.example.com",
      status: 200,
      redirects: 0,
      authorized: true,
      responseBytes: Buffer.byteLength("sensitive-response-body"),
    });
    expect(JSON.stringify(audit)).not.toContain("sensitive-response-body");

    const denied = await definition.execute(
      { url: "https://other.example.com/guide" },
      ctx,
    );
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain("denied by policy");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(audit[1]).toMatchObject({
      runID: "run-http",
      agentID: "assay-verifier",
      callID: "call-http",
      host: "other.example.com",
      authorized: false,
      error: "policy denied",
    });
    expect(audit[1]?.status).toBeUndefined();
  });

  it("re-checks policy on redirects and denies before the redirected fetch", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        response(null, 302, { location: "https://other.example.com/next" }),
      )
      .mockResolvedValueOnce(
        response("should not happen", 200, { "content-type": "text/plain" }),
      );
    const audit: HttpGetAuditEntry[] = [];
    const result = await tool(
      {
        hosts: ["docs.example.com", "other.example.com"],
        authorize: (request) => request.host === "docs.example.com",
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    ).execute({ url: "https://docs.example.com/start" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("denied by policy");
    expect(fetch).toHaveBeenCalledOnce();
    expect(audit[0]).toMatchObject({
      host: "other.example.com",
      url: "https://other.example.com/next",
      authorized: false,
      error: "policy denied",
      redirects: 1,
    });
    expect(audit[0]?.status).toBeUndefined();
  });

  it("clears prior-hop state when a redirect target is not allowlisted", async () => {
    const fetch = vi.fn(async () =>
      response(null, 302, { location: "https://evil.example/next" }),
    );
    const audit: HttpGetAuditEntry[] = [];
    const result = await tool(
      {
        authorize: (request) => request.host === "docs.example.com",
        audit: (entry) => audit.push(entry),
      },
      { fetch },
    ).execute({ url: "https://docs.example.com/start" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("not allowlisted");
    expect(fetch).toHaveBeenCalledOnce();
    expect(audit[0]).toMatchObject({
      host: "evil.example",
      url: "https://evil.example/next",
      authorized: false,
      error: "host not allowlisted",
      redirects: 1,
    });
    expect(audit[0]?.status).toBeUndefined();
    expect(audit[0]?.responseBytes).toBeUndefined();
  });

  it("fails closed when the http_get policy throws before DNS or fetch", async () => {
    const fetch = vi.fn();
    const lookup = vi.fn(async () => PUBLIC);
    const audit: HttpGetAuditEntry[] = [];
    const result = await tool(
      {
        authorize: async () => {
          throw new Error("secret policy failure");
        },
        audit: (entry) => audit.push(entry),
      },
      { fetch, lookup },
    ).execute(
      { url: "https://docs.example.com/" },
      context({ agentID: "assay-finder", callID: "call-fail" }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("policy check failed");
    expect(result.content).not.toContain("secret policy failure");
    expect(fetch).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(audit[0]).toMatchObject({
      agentID: "assay-finder",
      callID: "call-fail",
      authorized: false,
      error: "policy error",
    });
    expect(audit[0]?.status).toBeUndefined();
  });

  it("refuses a host that is not allowlisted without fetching", async () => {
    const fetch = vi.fn();
    const result = await tool({}, { fetch }).execute(
      { url: "https://evil.example/" },
      context(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("not allowlisted");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses private, loopback and reserved addresses before fetching", async () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.1",
      "::1",
      "fe80::1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "fec0::1",
      "2002:7f00:1::",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "::10.0.0.1",
      "::7f00:1",
      "224.0.0.1",
    ]) {
      const fetch = vi.fn();
      const result = await tool(
        {},
        { fetch, lookup: async () => [{ address, family: address.includes(":") ? 6 : 4 }] },
      ).execute({ url: "https://docs.example.com/" }, context());

      expect(result.isError).toBe(true);
      expect(result.content).toContain("private address");
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("follows allowlisted redirects and re-checks the host", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        response(null, 302, { location: "https://other.example/next" }),
      )
      .mockResolvedValueOnce(
        response("redirected", 200, { "content-type": "text/plain" }),
      );
    const result = await tool(
      { hosts: ["docs.example.com", "other.example"] },
      { fetch },
    ).execute({ url: "https://docs.example.com/start" }, context());

    expect(result).toEqual({ content: "redirected" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]![0])).toBe("https://other.example/next");
  });

  it("refuses a redirect to a host outside the allowlist", async () => {
    const fetch = vi.fn(async () =>
      response(null, 302, { location: "https://evil.example/next" }),
    );
    const result = await tool({}, { fetch }).execute(
      { url: "https://docs.example.com/start" },
      context(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("not allowlisted");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("refuses oversized and non-text responses", async () => {
    const oversized = await tool({ maxBytes: 5 }, {
      fetch: async () =>
        response("123456", 200, { "content-type": "text/plain" }),
    }).execute({ url: "https://docs.example.com/" }, context());
    expect(oversized.isError).toBe(true);
    expect(oversized.content).toContain("exceeded 5 bytes");

    const binary = await tool({}, {
      fetch: async () =>
        response("PNG", 200, { "content-type": "image/png" }),
    }).execute({ url: "https://docs.example.com/" }, context());
    expect(binary.isError).toBe(true);
    expect(binary.content).toContain("non-text");
  });

  it("returns an error for non-2xx responses", async () => {
    const result = await tool({}, {
      fetch: async () =>
        response("missing", 404, { "content-type": "text/plain" }),
    }).execute({ url: "https://docs.example.com/missing" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("HTTP 404");
    expect(result.content).toContain("missing");
  });

  it("times out a slow request", async () => {
    const fetch = (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    const result = await tool({ timeoutMs: 10 }, { fetch }).execute(
      { url: "https://docs.example.com/" },
      context(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("timed out");
  });

  it("rejects invalid input", async () => {
    const definition = tool();
    for (const input of [
      {},
      { url: "" },
      { url: "ftp://docs.example.com/" },
      { url: "https://user:pass@docs.example.com/" },
      { url: "https://docs.example.com:8080/" },
      { url: "https://docs.example.com/", method: "POST" },
      { url: "https://docs.example.com/", extra: true },
    ]) {
      const result = await definition.execute(input, context());
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
  });

  it("reads a real text response through the fetch seam", async () => {
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(`live ${request.method}`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("test server did not bind");
    }

    try {
      const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        url.protocol = "http:";
        url.hostname = "127.0.0.1";
        url.port = String(address.port);
        return globalThis.fetch(url, init);
      };
      const result = await tool({}, { fetch }).execute(
        { url: "https://docs.example.com/live" },
        context(),
      );
      expect(result).toEqual({ content: "live GET" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports DNS failures as errors", async () => {
    const result = await tool(
      {},
      { lookup: async () => Promise.reject(new Error("dns down")) },
    ).execute({ url: "https://docs.example.com/" }, context());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("could not resolve");
  });
});


function sidecarContext(
  fetch: typeof globalThis.fetch,
  options: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
) {
  return {
    fetch,
    signal: new AbortController().signal,
    progress: () => undefined,
    options: {
      hosts: ["docs.example.com"],
      timeoutMs: 1_000,
      maxBytes: 1024,
      maxRedirects: 2,
      userAgent: "@atypica/foundry-plugin-http-get",
      ...options,
    },
    runID: "run-sidecar",
    sessionID: "ses-sidecar",
    agentID: "agent-sidecar",
    callID: "call-sidecar",
    ...overrides,
  };
}

describe("http_get sidecar descriptor and handler", () => {
  it("declares a serializable sidecar bundle when no host hooks are configured", () => {
    const definition = tool(
      { hosts: ["docs.example.com"], timeoutMs: 5_000, maxBytes: 2_048, maxRedirects: 1 },
    );
    expect(definition.sidecar).toMatchObject({
      module: expect.stringMatching(/sidecar\.mjs$/),
      export: "run",
      options: {
        hosts: ["docs.example.com"],
        timeoutMs: 5_000,
        maxBytes: 2_048,
        maxRedirects: 1,
        userAgent: "@atypica/foundry-plugin-http-get",
      },
    });
    expect(definition.sidecar?.credentials).toBeUndefined();
    expect(JSON.stringify(definition.sidecar)).not.toContain("authorize");
    expect(JSON.stringify(definition.sidecar)).not.toContain("audit");
  });

  it("omits the sidecar descriptor fail-closed when host-only hooks are configured", () => {
    expect(tool({ authorize: () => true }).sidecar).toBeUndefined();
    expect(tool({ audit: () => undefined }).sidecar).toBeUndefined();
    expect(tool({ authorize: () => true, audit: () => undefined }).sidecar).toBeUndefined();
  });

  it("fetches through context.fetch with allowlist, headers and redirects", async () => {
    const seen: Array<{ url: string; method?: string; userAgent?: string | null }> = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({
        url,
        method: init?.method,
        userAgent: new Headers(init?.headers).get("user-agent"),
      });
      if (url === "https://docs.example.com/start") {
        return response(null, 302, { location: "https://other.example.com/next" });
      }
      return response("sidecar body", 200, {
        "content-type": "text/plain; charset=utf-8",
      });
    });
    const result = await runSidecar(
      { url: "https://docs.example.com/start" },
      sidecarContext(fetch, {
        hosts: ["docs.example.com", "other.example.com"],
        userAgent: "sidecar-agent",
      }),
    );

    expect(result).toEqual({ content: "sidecar body" });
    expect(seen).toEqual([
      {
        url: "https://docs.example.com/start",
        method: "GET",
        userAgent: "sidecar-agent",
      },
      {
        url: "https://other.example.com/next",
        method: "GET",
        userAgent: "sidecar-agent",
      },
    ]);
  });

  it("re-checks hosts, methods, bounds and timeouts without host DNS callbacks", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/slow")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return response("x".repeat(32), 200, { "content-type": "text/plain" });
    });
    const denied = await runSidecar(
      { url: "https://evil.example/" },
      sidecarContext(fetch),
    );
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain("not allowlisted");
    expect(fetch).not.toHaveBeenCalled();

    const oversized = await runSidecar(
      { url: "https://docs.example.com/large" },
      sidecarContext(fetch, { maxBytes: 4 }),
    );
    expect(oversized.isError).toBe(true);
    expect(oversized.content).toContain("exceeded 4 bytes");

    const invalid = await runSidecar(
      { url: "https://docs.example.com/", method: "POST" },
      sidecarContext(fetch),
    );
    expect(invalid.isError).toBe(true);

    const timedOut = await runSidecar(
      { url: "https://docs.example.com/slow" },
      sidecarContext(fetch, { timeoutMs: 10 }),
    );
    expect(timedOut.isError).toBe(true);
    expect(timedOut.content).toContain("timed out");
  });

  it("strips URL fragments so the relay receives fragment-free targets", async () => {
    const urls: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/redirect")) {
        return response(null, 302, {
          location: "https://docs.example.com/next#section",
        });
      }
      return response("ok", 200, {
        "content-type": "text/plain",
        ...(init?.method === "HEAD" ? {} : {}),
      });
    });
    for (const input of [
      { url: "https://docs.example.com/page#section" },
      { url: "https://docs.example.com/trailing#" },
      { url: "https://docs.example.com/redirect" },
    ]) {
      const result = await runSidecar(input, sidecarContext(fetch));
      expect(result.isError).toBeUndefined();
    }
    expect(urls).toEqual([
      "https://docs.example.com/page",
      "https://docs.example.com/trailing",
      "https://docs.example.com/redirect",
      "https://docs.example.com/next",
    ]);
  });

  it("rejects HTTP targets cleanly in sidecar mode without calling the relay", async () => {
    const fetch = vi.fn();
    const result = await runSidecar(
      { url: "http://docs.example.com/" },
      sidecarContext(fetch),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("https");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("covers redirect allowlist, redirect validation, maxRedirects, HEAD and non-text errors", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const url = String(input);
      if (url.endsWith("/outside")) {
        return response(null, 302, { location: "https://evil.example/" });
      }
      if (url.endsWith("/bad-redirect")) {
        return response(null, 302, { location: "http://user:pass@docs.example.com/" });
      }
      if (url.endsWith("/loop")) {
        return response(null, 302, { location: "https://docs.example.com/loop" });
      }
      if (url.endsWith("/binary")) {
        return response("PNG", 200, { "content-type": "image/png" });
      }
      if (init?.method === "HEAD") {
        return response(null, 200, {
          "content-type": "text/html",
          "content-length": "1234",
        });
      }
      return response("not found", 404, { "content-type": "text/plain" });
    });

    const outside = await runSidecar(
      { url: "https://docs.example.com/outside" },
      sidecarContext(fetch),
    );
    expect(outside.isError).toBe(true);
    expect(outside.content).toContain("not allowlisted");

    const badRedirect = await runSidecar(
      { url: "https://docs.example.com/bad-redirect" },
      sidecarContext(fetch),
    );
    expect(badRedirect.isError).toBe(true);
    expect(badRedirect.content).toContain("redirect is not allowed");

    const loop = await runSidecar(
      { url: "https://docs.example.com/loop" },
      sidecarContext(fetch, { maxRedirects: 1 }),
    );
    expect(loop.isError).toBe(true);
    expect(loop.content).toContain("exceeded 1 redirects");

    const binary = await runSidecar(
      { url: "https://docs.example.com/binary" },
      sidecarContext(fetch),
    );
    expect(binary.isError).toBe(true);
    expect(binary.content).toContain("non-text");

    const head = await runSidecar(
      { url: "https://docs.example.com/", method: "HEAD" },
      sidecarContext(fetch),
    );
    expect(head.content).toContain("content-length: 1234");

    const notFound = await runSidecar(
      { url: "https://docs.example.com/missing" },
      sidecarContext(fetch),
    );
    expect(notFound.isError).toBe(true);
    expect(notFound.content).toContain("HTTP 404");

    const cancelled = new AbortController();
    cancelled.abort();
    const aborted = await runSidecar(
      { url: "https://docs.example.com/" },
      sidecarContext(fetch, {}, { signal: cancelled.signal }),
    );
    expect(aborted.isError).toBe(true);
    expect(aborted.content).toContain("cancelled");
  });
});
