import {
  FoundryError,
  type BrokeredToolContext,
  type CredentialSource,
  type Json,
} from "@atypica/foundry";
import {
  WRITE_OPERATIONS,
  type GithubWriteOperation,
} from "./operations.js";

export { WRITE_OPERATIONS, type GithubWriteOperation } from "./operations.js";

/** A request presented to the policy callback and, for writes, authorize. */
export interface GithubPolicyRequest {
  /** The HTTP method. */
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** The canonical API path, such as `/repos/acme/app/issues/7/comments`. */
  path: string;
  /** Validated query parameters. */
  query: Record<string, string>;
  /** The request body, when present. Untrusted; never logged by the plugin. */
  body?: Record<string, Json>;
  /** The write operation, when the request is a write. */
  operation?: GithubWriteOperation;
  /** The repository owner parsed from the path, when present. */
  owner?: string;
  /** The repository name parsed from the path, when present. */
  repo?: string;
  /** The issue or pull-request number parsed from the path, when present. */
  number?: number;
  /** A short human-readable summary, for logs or approval prompts. */
  summary: string;
}

/** A write request presented to the optional authorization callback. */
export interface GithubWriteRequest extends GithubPolicyRequest {
  /** The operation selected by the method and path. */
  operation: GithubWriteOperation;
  /** The HTTP method. */
  method: "POST" | "PATCH" | "PUT" | "DELETE";
}

/** One completed request, for host-side auditing. */
export interface GithubAuditEntry {
  /** The host run that invoked the tool. */
  runID: string;
  /** The OpenCode session that invoked the tool. */
  sessionID: string;
  /** The agent descriptor resolved for the session. */
  agentID: string;
  /** The unique tool call id. */
  callID: string;
  /** The HTTP method. */
  method: string;
  /** The canonical API path. */
  path: string;
  /** The response status, when a response was received. */
  status?: number;
  /** Total request duration in milliseconds. */
  durationMs: number;
  /** The write operation, when the request was a write. */
  operation?: GithubWriteOperation;
  /** Whether authorization allowed a write; false when a policy denied one. */
  authorized?: boolean;
  /** The policy callback decision, when a policy callback is configured. */
  policy?: "allow" | "deny" | "error";
  /** Request body bytes, without the body content. */
  requestBytes?: number;
  /** Response body bytes. */
  responseBytes?: number;
  /** A short failure label; never the token or request/response bodies. */
  error?: string;
}

/** Options for the GitHub REST brokered tool. */
export interface GithubOptions {
  /**
   * A static token or a host-side refreshing source. Defaults to
   * `GITHUB_TOKEN`; the token never enters the agent container.
   */
  token?: string | CredentialSource;
  /** Per-request deadline; default 15 seconds, maximum 60 seconds. */
  timeoutMs?: number;
  /** Maximum response body bytes; default 256 KiB, maximum 1 MiB. */
  maxBytes?: number;
  /** The outgoing User-Agent; defaults to the package name. */
  userAgent?: string;
  /**
   * Optional per-request policy evaluated for reads and writes before any
   * upstream call. Return `true` to allow; any other return or a throw denies.
   * The callback receives the broker context so a host can apply per-agent
   * repository/path/method scopes. Host-mode only; configuring it omits the
   * sidecar descriptor and requires `runtime.broker.mode: "host"`.
   */
  policy?: (
    request: GithubPolicyRequest,
    context: BrokeredToolContext,
  ) => boolean | Promise<boolean>;
  /**
   * Explicit write opt-in. Omitted means every non-GET request is denied.
   * `allow` must be non-empty and names the enabled operations.
   */
  writes?: {
    allow: readonly GithubWriteOperation[];
    /**
     * Return `false` to deny a write. A throw also denies. Host-mode only;
     * configuring it omits the sidecar descriptor and requires
     * `runtime.broker.mode: "host"`.
     */
    authorize?: (
      request: GithubWriteRequest,
      context: BrokeredToolContext,
    ) => boolean | Promise<boolean>;
  };
  /**
   * Optional host-side audit sink; errors are swallowed. Host-mode only;
   * configuring it omits the sidecar descriptor and requires
   * `runtime.broker.mode: "host"`.
   */
  audit?: (entry: GithubAuditEntry) => void;
}

/** Normalized options used by the plugin internals. */
export interface ResolvedGithubOptions {
  token: string | CredentialSource;
  timeoutMs: number;
  maxBytes: number;
  userAgent: string;
  policy?: (
    request: GithubPolicyRequest,
    context: BrokeredToolContext,
  ) => boolean | Promise<boolean>;
  writes: {
    allow: ReadonlySet<GithubWriteOperation>;
    authorize?: (
      request: GithubWriteRequest,
      context: BrokeredToolContext,
    ) => boolean | Promise<boolean>;
  };
  audit?: (entry: GithubAuditEntry) => void;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const MAX_MAX_BYTES = 1024 * 1024;
const DEFAULT_USER_AGENT = "@atypica/foundry-plugin-github";

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function isOAuthShaped(value: string): boolean {
  const trimmed = value.trim();
  if (/^oauth2?:/i.test(trimmed)) return true;
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    return ["access_token", "refresh_token", "token_type", "client_id", "oauth"].some(
      (key) => key in (parsed as Record<string, unknown>),
    );
  } catch {
    return false;
  }
}

function normalizeToken(value: unknown): string | CredentialSource {
  const candidate = value ?? process.env.GITHUB_TOKEN;
  if (typeof candidate === "string") {
    if (candidate.trim() === "") {
      invalid("github: token must be a non-empty string");
    }
    if (isOAuthShaped(candidate)) {
      invalid("github: token must be a GitHub token, not an OAuth credential blob");
    }
    return candidate;
  }
  if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
    const record = candidate as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "getToken") {
        invalid(`github: unknown token source key "${key}"`);
      }
    }
    if (typeof record.getToken !== "function") {
      invalid("github: token source requires a getToken function");
    }
    const source = candidate as CredentialSource & {
      getToken: (context: { signal: AbortSignal }) => Promise<{
        token: string;
        expiresAt?: Date;
      }>;
    };
    return {
      getToken: (context) => source.getToken.call(source, context),
    };
  }
  invalid("github: a token or GITHUB_TOKEN is required");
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
    invalid(`github: ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function normalizeWrites(value: GithubOptions["writes"]): ResolvedGithubOptions["writes"] {
  if (value === undefined) return { allow: new Set() };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid("github: writes must be an object");
  }
  if (!Array.isArray(value.allow) || value.allow.length === 0) {
    invalid("github: writes.allow must be a non-empty array");
  }
  const allowed = new Set<GithubWriteOperation>();
  for (const operation of value.allow) {
    if (!(WRITE_OPERATIONS as readonly string[]).includes(operation)) {
      invalid(
        `github: unknown write operation "${String(operation)}"; expected one of ${WRITE_OPERATIONS.join(", ")}`,
      );
    }
    allowed.add(operation);
  }
  if (value.authorize !== undefined && typeof value.authorize !== "function") {
    invalid("github: writes.authorize must be a function");
  }
  return {
    allow: allowed,
    ...(value.authorize === undefined ? {} : { authorize: value.authorize }),
  };
}

/** Validates plugin options and resolves environment defaults. */
export function resolveOptions(options: GithubOptions): ResolvedGithubOptions {
  if (typeof options !== "object" || options === null) {
    invalid("github: options must be an object");
  }
  let userAgent = DEFAULT_USER_AGENT;
  if (options.userAgent !== undefined) {
    if (typeof options.userAgent !== "string" || options.userAgent.trim() === "") {
      invalid("github: userAgent must be a non-empty string");
    }
    userAgent = options.userAgent;
  }
  if (options.audit !== undefined && typeof options.audit !== "function") {
    invalid("github: audit must be a function");
  }
  if (options.policy !== undefined && typeof options.policy !== "function") {
    invalid("github: policy must be a function");
  }
  return {
    token: normalizeToken(options.token),
    timeoutMs: boundedInteger("timeoutMs", options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS),
    maxBytes: boundedInteger("maxBytes", options.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_MAX_BYTES),
    userAgent,
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    writes: normalizeWrites(options.writes),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
  };
}
