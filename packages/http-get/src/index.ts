import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  FoundryError,
  definePlugin,
  type BrokeredTool,
  type BrokeredToolContext,
  type FoundryPlugin,
  type ToolResult,
} from "@atypica/foundry";

const TOOL_NAME = "http_get";
const PLUGIN_ID = "atypica.http-get";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 128 * 1024;
const MAX_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;
const MAX_REDIRECTS = 10;
const USER_AGENT = "@atypica/foundry-plugin-http-get";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** A request presented to the optional policy callback for each hop. */
export interface HttpGetRequest {
  /** The normalized URL for this hop. */
  url: string;
  /** The lowercase hostname for this hop. */
  host: string;
  /** The HTTP method for this hop. */
  method: "GET" | "HEAD";
}

/** One completed call, for host-side auditing. */
export interface HttpGetAuditEntry {
  /** The host run that invoked the tool. */
  runID: string;
  /** The OpenCode session that invoked the tool. */
  sessionID: string;
  /** The agent descriptor resolved for the session. */
  agentID: string;
  /** The unique tool call id. */
  callID: string;
  /** The HTTP method of the final hop. */
  method: "GET" | "HEAD";
  /** The URL of the final hop. */
  url: string;
  /** The lowercase hostname of the final hop. */
  host: string;
  /** The final response status, when a response was received. */
  status?: number;
  /** Total call duration in milliseconds. */
  durationMs: number;
  /** Response body bytes, when a body was read. */
  responseBytes?: number;
  /** Number of redirects followed. */
  redirects: number;
  /** Whether the final hop was authorized when a policy callback is configured. */
  authorized?: boolean;
  /** A short failure label; never response bodies. */
  error?: string;
}

/** Options for the allowlisted HTTP GET/HEAD brokered tool. */
export interface HttpGetOptions {
  /** Exact hostnames the tool may fetch; wildcards are not supported. */
  hosts: readonly string[];
  /** Per-request deadline; default 10 seconds, maximum 60 seconds. */
  timeoutMs?: number;
  /** Maximum response body bytes; default 128 KiB, maximum 1 MiB. */
  maxBytes?: number;
  /** Maximum redirects followed; default 3, maximum 10. */
  maxRedirects?: number;
  /** The outgoing User-Agent; defaults to the package name. */
  userAgent?: string;
  /**
   * Optional per-hop policy evaluated after the exact host allowlist and
   * before DNS lookup or fetch. Redirect hops are checked again. Return `true`
   * to allow; any other return or a throw denies.
   */
  authorize?: (
    request: HttpGetRequest,
    context: BrokeredToolContext,
  ) => boolean | Promise<boolean>;
  /** Optional host-side audit sink; errors are swallowed. */
  audit?: (entry: HttpGetAuditEntry) => void;
}

/** Test seams for DNS and fetch; not part of the public plugin configuration. */
export interface HttpGetDependencies {
  fetch?: typeof globalThis.fetch;
  lookup?: (
    host: string,
  ) => Promise<readonly { address: string; family: number }[]>;
}

interface ResolvedOptions {
  hosts: ReadonlySet<string>;
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  userAgent: string;
  authorize?: (
    request: HttpGetRequest,
    context: BrokeredToolContext,
  ) => boolean | Promise<boolean>;
  audit?: (entry: HttpGetAuditEntry) => void;
}

interface HttpTrace {
  method: "GET" | "HEAD";
  url: string;
  host: string;
  status?: number;
  responseBytes?: number;
  redirects: number;
  authorized?: boolean;
  error?: string;
}

interface ParsedInput {
  url: URL;
  method: "GET" | "HEAD";
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function failure(message: string): ToolResult {
  return { content: message, isError: true };
}

function normalizeHosts(hosts: unknown): ReadonlySet<string> {
  if (!Array.isArray(hosts) || hosts.length === 0) {
    invalid("http-get: hosts must be a non-empty array of hostnames");
  }
  const normalized = new Set<string>();
  for (const value of hosts) {
    if (typeof value !== "string") {
      invalid("http-get: every host must be a string");
    }
    const host = value.trim().toLowerCase();
    if (
      host === "" ||
      host.includes("*") ||
      host.includes("/") ||
      host.includes("@") ||
      host.includes(":") ||
      host.includes(" ") ||
      host.startsWith(".") ||
      host.endsWith(".") ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)
    ) {
      invalid(`http-get: invalid host "${value}"`);
    }
    normalized.add(host);
  }
  return normalized;
}

function boundedInteger(
  name: string,
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    invalid(`http-get: ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function normalizeOptions(options: HttpGetOptions): ResolvedOptions {
  if (typeof options !== "object" || options === null) {
    invalid("http-get: options must be an object");
  }
  const hosts = normalizeHosts(options.hosts);
  const timeoutMs = boundedInteger(
    "timeoutMs",
    options.timeoutMs,
    DEFAULT_TIMEOUT_MS,
    1,
    MAX_TIMEOUT_MS,
  );
  const maxBytes = boundedInteger(
    "maxBytes",
    options.maxBytes,
    DEFAULT_MAX_BYTES,
    1,
    MAX_MAX_BYTES,
  );
  const maxRedirects = boundedInteger(
    "maxRedirects",
    options.maxRedirects,
    DEFAULT_MAX_REDIRECTS,
    0,
    MAX_REDIRECTS,
  );
  let userAgent = USER_AGENT;
  if (options.userAgent !== undefined) {
    if (typeof options.userAgent !== "string" || options.userAgent.trim() === "") {
      invalid("http-get: userAgent must be a non-empty string");
    }
    userAgent = options.userAgent;
  }
  if (options.authorize !== undefined && typeof options.authorize !== "function") {
    invalid("http-get: authorize must be a function");
  }
  if (options.audit !== undefined && typeof options.audit !== "function") {
    invalid("http-get: audit must be a function");
  }
  return {
    hosts,
    timeoutMs,
    maxBytes,
    maxRedirects,
    userAgent,
    ...(options.authorize === undefined ? {} : { authorize: options.authorize }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
  };
}

function parseInput(value: unknown): ParsedInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("http_get input must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "url" && key !== "method") {
      throw new Error(`http_get input has unknown key "${key}"`);
    }
  }
  if (typeof record.url !== "string" || record.url.trim() === "") {
    throw new Error("http_get requires a non-empty url string");
  }
  const method = record.method === undefined ? "GET" : record.method;
  if (method !== "GET" && method !== "HEAD") {
    throw new Error('http_get method must be "GET" or "HEAD"');
  }
  let url: URL;
  try {
    url = new URL(record.url);
  } catch {
    throw new Error("http_get url is not a valid URL");
  }
  assertRemoteURL(url);
  return { url, method };
}

function ipv4Value(address: string): number {
  return address
    .split(".")
    .map((part) => Number(part))
    .reduce((value, part) => value * 256 + part, 0);
}

function inV4(address: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4Value(address) & mask) === (ipv4Value(base) & mask);
}

function isPrivateIPv4(address: string): boolean {
  return (
    inV4(address, "0.0.0.0", 8) ||
    inV4(address, "10.0.0.0", 8) ||
    inV4(address, "100.64.0.0", 10) ||
    inV4(address, "127.0.0.0", 8) ||
    inV4(address, "169.254.0.0", 16) ||
    inV4(address, "172.16.0.0", 12) ||
    inV4(address, "192.0.0.0", 24) ||
    inV4(address, "192.0.2.0", 24) ||
    inV4(address, "192.168.0.0", 16) ||
    inV4(address, "198.18.0.0", 15) ||
    inV4(address, "198.51.100.0", 24) ||
    inV4(address, "203.0.113.0", 24) ||
    inV4(address, "224.0.0.0", 4) ||
    inV4(address, "240.0.0.0", 4)
  );
}

function isPrivateIPv6(address: string): boolean {
  const value = address.toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped !== null) return isPrivateIPv4(mapped[1]!);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (hexMapped !== null) {
    const high = Number.parseInt(hexMapped[1]!, 16);
    const low = Number.parseInt(hexMapped[2]!, 16);
    return isPrivateIPv4(
      `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`,
    );
  }
  if (value === "::" || value === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(value)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(value)) return true;
  if (/^fe[c-f][0-9a-f]:/.test(value)) return true;
  if (/^ff[0-9a-f]{2}:/.test(value)) return true;
  if (value.startsWith("2001:db8:")) return true;
  if (/^2001:0{1,4}:/.test(value)) return true;
  if (/^2001:(?:2|10|20):/.test(value)) return true;
  if (value.startsWith("2002:")) return true;
  if (value.startsWith("64:ff9b:")) return true;
  if (/^::(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) return true;
  if (/^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(value)) return true;
  return false;
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIPv4(address);
  if (family === 6) return isPrivateIPv6(address);
  return true;
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function isTextual(contentType: string): boolean {
  const value = contentType.toLowerCase();
  return (
    value.startsWith("text/") ||
    value.startsWith("application/json") ||
    value.startsWith("application/xml") ||
    value.startsWith("application/javascript") ||
    value.startsWith("application/x-www-form-urlencoded") ||
    value.includes("+json") ||
    value.includes("+xml")
  );
}

function assertRemoteURL(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("http_get only supports http and https URLs");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("http_get URLs must not contain credentials");
  }
  if (url.port !== "" && url.port !== "80" && url.port !== "443") {
    throw new Error("http_get URLs must use port 80 or 443");
  }
}

interface BoundedBody {
  ok: true;
  text: string;
  bytes: number;
}

interface BodyFailure {
  ok: false;
  message: string;
}

async function readBounded(
  response: Response,
  maxBytes: number,
): Promise<BoundedBody | BodyFailure> {
  const reader = response.body?.getReader();
  if (reader === undefined) return { ok: true, text: "", bytes: 0 };
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return {
        ok: false,
        message: `http_get response exceeded ${maxBytes} bytes`,
      };
    }
    chunks.push(Buffer.from(value));
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8"), bytes: total };
}

async function assertPublicHost(
  host: string,
  lookup: NonNullable<HttpGetDependencies["lookup"]>,
): Promise<void> {
  let addresses: readonly { address: string; family: number }[];
  try {
    addresses = await lookup(host);
  } catch (error) {
    throw new Error(
      `http_get could not resolve "${host}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (addresses.length === 0) {
    throw new Error(`http_get could not resolve "${host}"`);
  }
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new Error(`http_get refused private address ${entry.address} for "${host}"`);
    }
  }
}

async function fetchText(
  parsed: ParsedInput,
  options: ResolvedOptions,
  deps: Required<Pick<HttpGetDependencies, "fetch" | "lookup">>,
  signal: AbortSignal,
  progress: (status: string) => void,
  context: BrokeredToolContext,
  trace: HttpTrace,
): Promise<ToolResult> {
  let url = parsed.url;
  let method = parsed.method;

  for (let redirects = 0; ; redirects += 1) {
    const host = hostOf(url);
    trace.method = method;
    trace.url = url.href;
    trace.host = host;
    trace.authorized = undefined;
    trace.status = undefined;
    trace.responseBytes = undefined;
    if (!options.hosts.has(host)) {
      if (options.authorize !== undefined) trace.authorized = false;
      trace.error = "host not allowlisted";
      return failure(`http_get host is not allowlisted: ${host}`);
    }
    if (options.authorize !== undefined) {
      let allowed: boolean;
      try {
        allowed =
          (await options.authorize({ url: url.href, host, method }, context)) === true;
      } catch {
        trace.authorized = false;
        trace.error = "policy error";
        return failure("http_get request policy check failed");
      }
      trace.authorized = allowed;
      if (!allowed) {
        trace.error = "policy denied";
        return failure("http_get request denied by policy");
      }
    }
    try {
      await assertPublicHost(host, deps.lookup);
    } catch (error) {
      trace.error = "private or unresolvable address";
      throw error;
    }
    progress(`fetching ${url.href}`);

    let response: Response;
    try {
      response = await deps.fetch(url, {
        method,
        redirect: "manual",
        signal,
        headers: {
          "user-agent": options.userAgent,
          accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.1",
        },
      });
    } catch (error) {
      if (signal.aborted) throw error;
      trace.error = "request failed";
      return failure(
        `http_get request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    trace.status = response.status;

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (location === null) {
        trace.error = "redirect without location";
        return failure(`http_get received HTTP ${response.status} without a Location`);
      }
      if (redirects >= options.maxRedirects) {
        trace.error = "too many redirects";
        return failure(`http_get exceeded ${options.maxRedirects} redirects`);
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        trace.error = "invalid redirect";
        return failure(`http_get redirect location is invalid: ${location}`);
      }
      try {
        assertRemoteURL(next);
      } catch (error) {
        trace.error = "redirect not allowed";
        return failure(
          `http_get redirect is not allowed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (response.status === 303) method = "GET";
      trace.redirects = redirects + 1;
      url = next;
      continue;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const status = `HTTP ${response.status} ${response.statusText}`.trim();
    if (response.status < 200 || response.status >= 300) {
      trace.error = `HTTP ${response.status}`;
      if (!isTextual(contentType)) return failure(status);
      const body = await readBounded(response, options.maxBytes);
      if (!body.ok) return failure(`${status}; ${body.message}`);
      trace.responseBytes = body.bytes;
      return failure(body.text === "" ? status : `${status}\n\n${body.text}`);
    }

    if (method === "HEAD") {
      await response.body?.cancel().catch(() => undefined);
      trace.responseBytes = 0;
      return {
        content: [
          status,
          `content-type: ${contentType || "(missing)"}`,
          `content-length: ${response.headers.get("content-length") ?? "(unknown)"}`,
          `final-url: ${url.href}`,
        ].join("\n"),
      };
    }

    if (!isTextual(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      trace.error = "non-text response";
      return failure(
        `http_get refused non-text response: ${contentType || "(missing content-type)"}`,
      );
    }
    const body = await readBounded(response, options.maxBytes);
    if (!body.ok) {
      trace.error = body.message;
      return failure(body.message);
    }
    trace.responseBytes = body.bytes;
    return { content: body.text };
  }
}

/**
 * Creates the first-party `http_get` brokered tool plugin.
 *
 * The tool allows GET/HEAD only, requires an exact hostname allowlist, resolves
 * every hop and refuses private, loopback, link-local, multicast or reserved
 * addresses. Redirects are re-checked against the allowlist, responses are
 * bounded, and only textual content types are returned.
 */
export function httpGet(
  options: HttpGetOptions,
  dependencies: HttpGetDependencies = {},
): FoundryPlugin {
  const resolved = normalizeOptions(options);
  const deps = {
    fetch: dependencies.fetch ?? globalThis.fetch,
    lookup:
      dependencies.lookup ??
      (async (host: string) =>
        (await dnsLookup(host, { all: true, verbatim: true })).map((entry) => ({
          address: entry.address,
          family: entry.family,
        }))),
  };
  if (typeof deps.fetch !== "function") {
    invalid("http-get: fetch is not available");
  }

  const tool: BrokeredTool = {
    name: TOOL_NAME,
    description:
      "Fetch a text document from an allowlisted host with GET or HEAD. Private and reserved addresses are refused; redirects stay on the allowlist.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: { type: "string", format: "uri" },
        method: { type: "string", enum: ["GET", "HEAD"] },
      },
      required: ["url"],
    },
    egress: {
      hosts: [...resolved.hosts],
      methods: ["GET", "HEAD"],
    },
    timeoutMs: Math.min(resolved.timeoutMs + 5_000, 300_000),
    maxOutputBytes: Math.min(resolved.maxBytes + 16 * 1024, 4 * 1024 * 1024),
    async execute(input, context: BrokeredToolContext): Promise<ToolResult> {
      let parsed: ParsedInput;
      try {
        parsed = parseInput(input);
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }

      const started = Date.now();
      const trace: HttpTrace = {
        method: parsed.method,
        url: parsed.url.href,
        host: hostOf(parsed.url),
        redirects: 0,
      };
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, resolved.timeoutMs);
      const onAbort = () => controller.abort();
      if (context.signal.aborted) controller.abort();
      else context.signal.addEventListener("abort", onAbort, { once: true });

      let result: ToolResult;
      try {
        result = await fetchText(
          parsed,
          resolved,
          deps,
          controller.signal,
          (status) => context.progress(status),
          context,
          trace,
        );
      } catch (error) {
        if (timedOut) {
          trace.error = "timeout";
          result = failure(`http_get timed out after ${resolved.timeoutMs}ms`);
        } else if (context.signal.aborted) {
          trace.error = "cancelled";
          result = failure("http_get was cancelled");
        } else {
          trace.error ??= "request failed";
          result = failure(
            `http_get failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        clearTimeout(timer);
        context.signal.removeEventListener("abort", onAbort);
      }

      if (result.isError === true && trace.error === undefined) {
        trace.error = "request failed";
      }
      if (resolved.audit !== undefined) {
        try {
          resolved.audit({
            runID: context.runID,
            sessionID: context.sessionID,
            agentID: context.agentID,
            callID: context.callID,
            method: trace.method,
            url: trace.url,
            host: trace.host,
            durationMs: Date.now() - started,
            redirects: trace.redirects,
            ...(trace.status === undefined ? {} : { status: trace.status }),
            ...(trace.responseBytes === undefined
              ? {}
              : { responseBytes: trace.responseBytes }),
            ...(trace.authorized === undefined
              ? {}
              : { authorized: trace.authorized }),
            ...(trace.error === undefined ? {} : { error: trace.error }),
          });
        } catch {
          // Auditing never fails a call.
        }
      }
      return result;
    },
  };

  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    brokeredTools: [tool],
  });
}

export default httpGet;
