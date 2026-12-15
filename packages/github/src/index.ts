import {
  FoundryError,
  definePlugin,
  type BrokeredTool,
  type BrokeredToolContext,
  type FoundryPlugin,
  type Json,
  type ToolResult,
} from "@atypica/foundry";
import { GithubClient } from "./client.js";
import {
  resolveOptions,
  type GithubAuditEntry,
  type GithubOptions,
  type GithubPolicyRequest,
  type GithubWriteRequest,
  type ResolvedGithubOptions,
} from "./options.js";
import {
  classifyRead,
  classifyWrite,
  validatePath,
  writeSummary,
  WRITE_SPECS,
} from "./paths.js";

export type {
  GithubAuditEntry,
  GithubOptions,
  GithubPolicyRequest,
  GithubWriteOperation,
  GithubWriteRequest,
} from "./options.js";

const PLUGIN_ID = "atypica.github";
const TOOL_NAME = "github_api";
const MAX_BODY_BYTES = 128 * 1024;
const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const FORBIDDEN_QUERY_KEYS = new Set([
  "access_token",
  "token",
  "client_secret",
  "api_key",
]);

/** Test seams; not part of the public plugin configuration. */
export interface GithubDependencies {
  fetch?: typeof globalThis.fetch;
}

interface ParsedInput {
  method: string;
  path: string;
  query: Record<string, string>;
  queryParams?: URLSearchParams;
  body?: Record<string, Json>;
}

function failure(message: string): ToolResult {
  return { content: message, isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseQuery(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new Error("github_api query must be an object");
  }
  const query: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) {
      throw new Error(`github_api query key "${key}" is invalid`);
    }
    if (FORBIDDEN_QUERY_KEYS.has(key.toLowerCase())) {
      throw new Error(`github_api query key "${key}" is not allowed`);
    }
    if (typeof entry === "string") {
      if (/[\u0000-\u001f\u007f]/.test(entry)) {
        throw new Error(`github_api query value for "${key}" contains control characters`);
      }
      query[key] = entry;
      continue;
    }
    if (typeof entry === "number") {
      if (!Number.isFinite(entry)) {
        throw new Error(`github_api query value for "${key}" must be finite`);
      }
      query[key] = String(entry);
      continue;
    }
    if (typeof entry === "boolean") {
      query[key] = entry ? "true" : "false";
      continue;
    }
    throw new Error(`github_api query value for "${key}" must be a string, number or boolean`);
  }

  if (query.per_page !== undefined) {
    const perPage = Number(query.per_page);
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) {
      throw new Error("github_api per_page must be an integer from 1 to 100");
    }
  }
  if (query.page !== undefined) {
    const page = Number(query.page);
    if (!Number.isInteger(page) || page < 1) {
      throw new Error("github_api page must be a positive integer");
    }
  }
  return query;
}

function parseInput(value: unknown): ParsedInput {
  if (!isRecord(value)) {
    throw new Error("github_api input must be an object");
  }
  for (const key of Object.keys(value)) {
    if (key !== "method" && key !== "path" && key !== "query" && key !== "body") {
      throw new Error(`github_api input has unknown key "${key}"`);
    }
  }
  if (typeof value.method !== "string") {
    throw new Error("github_api method must be a string");
  }
  const method = value.method.toUpperCase();
  if (method !== "GET" && !WRITE_METHODS.has(method)) {
    throw new Error("github_api method must be GET, POST, PATCH, PUT or DELETE");
  }
  const path = validatePath(value.path);
  const query = parseQuery(value.query);

  let body: Record<string, Json> | undefined;
  if (value.body !== undefined) {
    if (!isRecord(value.body)) {
      throw new Error("github_api body must be a JSON object");
    }
    body = value.body as Record<string, Json>;
  }
  if (method === "GET" && body !== undefined) {
    throw new Error("github_api GET requests must not include a body");
  }
  if (method !== "GET" && method !== "DELETE" && body === undefined) {
    throw new Error(`github_api ${method} requests require a body object`);
  }
  if (body !== undefined && Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) {
    throw new Error(`github_api body must be at most ${MAX_BODY_BYTES} bytes`);
  }

  const queryParams = new URLSearchParams(query);
  return {
    method,
    path,
    query,
    ...(queryParams.size === 0 ? {} : { queryParams }),
    ...(body === undefined ? {} : { body }),
  };
}

function writeMethods(options: ResolvedGithubOptions): string[] {
  const methods = new Set<string>();
  for (const operation of options.writes.allow) {
    methods.add(WRITE_SPECS[operation].method);
  }
  return [...methods];
}

function audit(
  options: ResolvedGithubOptions,
  context: BrokeredToolContext,
  entry: Omit<GithubAuditEntry, "runID" | "sessionID" | "agentID" | "callID">,
): void {
  if (options.audit === undefined) return;
  try {
    options.audit({
      runID: context.runID,
      sessionID: context.sessionID,
      agentID: context.agentID,
      callID: context.callID,
      ...entry,
    });
  } catch {
    // Auditing never fails a call.
  }
}

type PolicyDecision = "allow" | "deny" | "error" | "unconfigured";

async function evaluatePolicy(
  options: ResolvedGithubOptions,
  request: GithubPolicyRequest,
  context: BrokeredToolContext,
): Promise<PolicyDecision> {
  if (options.policy === undefined) return "unconfigured";
  try {
    return (await options.policy(request, context)) === true ? "allow" : "deny";
  } catch {
    return "error";
  }
}

async function authorizeWrite(
  options: ResolvedGithubOptions,
  request: GithubWriteRequest,
  context: BrokeredToolContext,
): Promise<boolean> {
  if (options.writes.authorize === undefined) return true;
  try {
    return (await options.writes.authorize(request, context)) !== false;
  } catch {
    return false;
  }
}

/**
 * Creates the first-party GitHub REST brokered tool.
 *
 * The tool runs on the host with a static token or refreshing token source; the
 * agent never receives the token. Reads are enabled by default across a fixed
 * path allowlist on `api.github.com`. Writes are disabled unless named in
 * `writes.allow`, and may be denied by an optional authorization callback.
 * Responses, input and time are bounded; redirects and absolute URLs are
 * refused.
 */
export function github(
  options: GithubOptions = {},
  dependencies: GithubDependencies = {},
): FoundryPlugin {
  const resolved = resolveOptions(options);
  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new FoundryError({
      code: "INVALID_DESCRIPTOR",
      message: "github: fetch is not available",
    });
  }
  const client = new GithubClient(resolved, fetchImpl);

  const tool: BrokeredTool = {
    name: TOOL_NAME,
    description:
      "Call the GitHub REST API through a fixed host and path allowlist. GET reads cover repositories, pull requests, issues, comments, reviews, checks, commits, contents, trees, labels, branches, actions runs, users and search. Writes are disabled unless enabled in the plugin options. Returns a JSON envelope with status, data, an optional next path and rate-limit headers. Use query for pagination (per_page at most 100); paths must be canonical and relative, never absolute URLs.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] },
        path: { type: "string" },
        query: {
          type: "object",
          additionalProperties: { type: ["string", "number", "boolean"] },
        },
        body: { type: "object" },
      },
      required: ["method", "path"],
    },
    egress: {
      hosts: ["api.github.com"],
      methods: ["GET", ...writeMethods(resolved)],
    },
    timeoutMs: Math.min(resolved.timeoutMs + 5_000, 300_000),
    maxInputBytes: MAX_BODY_BYTES + 16 * 1024,
    maxOutputBytes: Math.min(resolved.maxBytes + 48 * 1024, 4 * 1024 * 1024),
    async execute(input, context: BrokeredToolContext): Promise<ToolResult> {
      const started = Date.now();
      let parsed: ParsedInput;
      try {
        parsed = parseInput(input);
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }

      let operation: GithubWriteRequest["operation"] | undefined;
      let policyRequest: GithubPolicyRequest;
      let writeRequest: GithubWriteRequest | undefined;
      if (parsed.method === "GET") {
        const read = classifyRead(parsed.path);
        if (read === undefined) {
          return failure(`github_api path is not allowed for reads: ${parsed.path}`);
        }
        policyRequest = {
          method: "GET",
          path: parsed.path,
          query: parsed.query,
          ...(read.owner === undefined ? {} : { owner: read.owner }),
          ...(read.repo === undefined ? {} : { repo: read.repo }),
          ...(read.number === undefined ? {} : { number: read.number }),
          summary: `read ${parsed.path}`,
        };
      } else {
        const write = classifyWrite(parsed.method, parsed.path);
        if (write === undefined) {
          return failure(
            `github_api ${parsed.method} path is not an allowed write: ${parsed.path}`,
          );
        }
        if (!resolved.writes.allow.has(write.operation)) {
          audit(resolved, context, {
            method: parsed.method,
            path: parsed.path,
            operation: write.operation,
            durationMs: Date.now() - started,
            authorized: false,
            error: "write disabled",
          });
          return failure(
            `github_api write operation "${write.operation}" is disabled; enable it in writes.allow`,
          );
        }
        writeRequest = {
          operation: write.operation,
          method: parsed.method as GithubWriteRequest["method"],
          path: parsed.path,
          query: parsed.query,
          ...(parsed.body === undefined ? {} : { body: parsed.body }),
          ...(write.owner === undefined ? {} : { owner: write.owner }),
          ...(write.repo === undefined ? {} : { repo: write.repo }),
          ...(write.number === undefined ? {} : { number: write.number }),
          summary: writeSummary(write.operation, write),
        };
        policyRequest = writeRequest;
        operation = write.operation;
      }

      const policyDecision = await evaluatePolicy(resolved, policyRequest, context);
      if (policyDecision === "deny" || policyDecision === "error") {
        audit(resolved, context, {
          method: parsed.method,
          path: parsed.path,
          ...(operation === undefined ? {} : { operation }),
          durationMs: Date.now() - started,
          ...(operation === undefined ? {} : { authorized: false }),
          policy: policyDecision,
          error: policyDecision === "error" ? "policy error" : "policy denied",
        });
        return failure(
          policyDecision === "error"
            ? "github_api request policy check failed"
            : "github_api request denied by policy",
        );
      }
      const policyAudit =
        policyDecision === "unconfigured" ? {} : { policy: policyDecision };

      if (writeRequest !== undefined) {
        if (!(await authorizeWrite(resolved, writeRequest, context))) {
          audit(resolved, context, {
            method: parsed.method,
            path: parsed.path,
            operation: writeRequest.operation,
            durationMs: Date.now() - started,
            authorized: false,
            ...policyAudit,
            error: "write denied by authorize",
          });
          return failure(`github_api write denied by the authorization callback`);
        }
      }

      const result = await client.request(
        {
          method: parsed.method,
          path: parsed.path,
          ...(parsed.queryParams === undefined ? {} : { query: parsed.queryParams }),
          ...(parsed.body === undefined ? {} : { body: parsed.body }),
        },
        context.signal,
        (status) => context.progress(status),
      );

      audit(resolved, context, {
        method: parsed.method,
        path: parsed.path,
        durationMs: result.durationMs,
        ...(result.status === undefined ? {} : { status: result.status }),
        ...(operation === undefined ? {} : { operation }),
        ...(operation === undefined ? {} : { authorized: true }),
        ...policyAudit,
        requestBytes:
          parsed.body === undefined ? 0 : Buffer.byteLength(JSON.stringify(parsed.body)),
        ...(result.responseBytes === undefined
          ? {}
          : { responseBytes: result.responseBytes }),
        ...(result.error === undefined ? {} : { error: result.error }),
      });

      return {
        content: result.content,
        ...(result.isError === true ? { isError: true } : {}),
      };
    },
  };

  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    brokeredTools: [tool],
  });
}

export default github;
