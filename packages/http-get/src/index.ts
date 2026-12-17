import { lookup as dnsLookup } from "node:dns/promises";
import { fileURLToPath } from "node:url";
import {
  FoundryError,
  definePlugin,
  type BrokeredTool,
  type BrokeredToolContext,
  type FoundryPlugin,
  type ToolResult,
} from "@atypica/foundry";
import {
  normalizeHttpGetOptions,
  runHttpGetHandler,
  type HttpGetAuditEntry,
  type HttpGetHandlerHooks,
  type HttpGetRequest,
  type ResolvedHttpGetOptions,
} from "./handler.js";

export type { HttpGetAuditEntry, HttpGetRequest } from "./handler.js";

const TOOL_NAME = "http_get";
const PLUGIN_ID = "atypica.http-get";
const SIDECAR_MODULE = fileURLToPath(new URL("./sidecar.mjs", import.meta.url));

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
   * to allow; any other return or a throw denies. Host-mode only.
   */
  authorize?: (
    request: HttpGetRequest,
    context: BrokeredToolContext,
  ) => boolean | Promise<boolean>;
  /** Optional host-side audit sink; errors are swallowed. Host-mode only. */
  audit?: (entry: HttpGetAuditEntry) => void;
}

/** Test seams for DNS and fetch; not part of the public plugin configuration. */
export interface HttpGetDependencies {
  fetch?: typeof globalThis.fetch;
  lookup?: (
    host: string,
  ) => Promise<readonly { address: string; family: number }[]>;
}

interface ResolvedOptions extends ResolvedHttpGetOptions {
  authorize?: (
    request: HttpGetRequest,
    context: BrokeredToolContext,
  ) => boolean | Promise<boolean>;
  audit?: (entry: HttpGetAuditEntry) => void;
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function normalizeOptions(options: HttpGetOptions): ResolvedOptions {
  if (typeof options !== "object" || options === null) {
    invalid("http-get: options must be an object");
  }
  let normalized: ResolvedHttpGetOptions;
  try {
    normalized = normalizeHttpGetOptions(options);
  } catch (error) {
    invalid(error instanceof Error ? error.message : String(error));
  }
  if (options.authorize !== undefined && typeof options.authorize !== "function") {
    invalid("http-get: authorize must be a function");
  }
  if (options.audit !== undefined && typeof options.audit !== "function") {
    invalid("http-get: audit must be a function");
  }
  return {
    ...normalized,
    ...(options.authorize === undefined ? {} : { authorize: options.authorize }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
  };
}

function serializableOptions(options: ResolvedHttpGetOptions): {
  hosts: string[];
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  userAgent: string;
} {
  return {
    hosts: [...options.hosts],
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    maxRedirects: options.maxRedirects,
    userAgent: options.userAgent,
  };
}

/**
 * Creates the first-party `http_get` brokered tool plugin.
 *
 * The sidecar handler allows GET/HEAD only, requires an exact hostname
 * allowlist, follows redirects only to allowlisted hosts, bounds responses and
 * returns textual content. Private/reserved-address and DNS-pinning checks are
 * enforced by the host egress relay in sidecar mode and by the host handler's
 * preflight lookup in host compatibility mode. Policy and audit callbacks are
 * host-mode only and omit the sidecar descriptor fail-closed.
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

  const hasHostHooks = resolved.authorize !== undefined || resolved.audit !== undefined;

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
    maxEgressBytes: Math.min(
      Math.max(1_048_576, resolved.maxBytes + 256 * 1024),
      16 * 1024 * 1024,
    ),
    async execute(input, context: BrokeredToolContext): Promise<ToolResult> {
      const hooks: HttpGetHandlerHooks = {
        ...(resolved.authorize === undefined
          ? {}
          : {
              authorize: (request: HttpGetRequest) =>
                resolved.authorize!(request, context),
            }),
        ...(resolved.audit === undefined ? {} : { audit: resolved.audit }),
      };
      return runHttpGetHandler(input, resolved, {
        fetch: deps.fetch,
        lookup: deps.lookup,
        signal: context.signal,
        progress: context.progress,
        runID: context.runID,
        sessionID: context.sessionID,
        agentID: context.agentID,
        callID: context.callID,
        hooks,
      });
    },
    ...(hasHostHooks
      ? {}
      : {
          sidecar: {
            module: SIDECAR_MODULE,
            export: "run",
            options: serializableOptions(resolved),
          },
        }),
  };

  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    brokeredTools: [tool],
  });
}

export default httpGet;
