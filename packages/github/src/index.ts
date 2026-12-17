import { fileURLToPath } from "node:url";
import {
  FoundryError,
  definePlugin,
  type BrokeredTool,
  type BrokeredToolContext,
  type FoundryPlugin,
} from "@atypica/foundry";
import { GithubClient } from "./client.js";
import {
  runGithubHandler,
  type GithubHandlerHooks,
} from "./handler.js";
import {
  resolveOptions,
  type GithubAuditEntry,
  type GithubOptions,
  type GithubPolicyRequest,
  type GithubWriteRequest,
  type ResolvedGithubOptions,
} from "./options.js";
import { WRITE_SPECS } from "./paths.js";

export type {
  GithubAuditEntry,
  GithubOptions,
  GithubPolicyRequest,
  GithubWriteOperation,
  GithubWriteRequest,
} from "./options.js";

const PLUGIN_ID = "atypica.github";
const TOOL_NAME = "github_api";
const SIDECAR_MODULE = fileURLToPath(new URL("./sidecar.mjs", import.meta.url));

/** Test seams; not part of the public plugin configuration. */
export interface GithubDependencies {
  fetch?: typeof globalThis.fetch;
}

function writeMethods(options: ResolvedGithubOptions): string[] {
  const methods = new Set<string>();
  for (const operation of options.writes.allow) {
    methods.add(WRITE_SPECS[operation].method);
  }
  return [...methods];
}

function serializableOptions(options: ResolvedGithubOptions): {
  timeoutMs: number;
  maxBytes: number;
  userAgent: string;
  writes?: { allow: string[] };
} {
  const allow = [...options.writes.allow];
  return {
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    userAgent: options.userAgent,
    ...(allow.length === 0 ? {} : { writes: { allow } }),
  };
}

/**
 * Creates the first-party GitHub REST brokered tool.
 *
 * In the default isolated sidecar mode the handler runs from a self-contained
 * bundle in a networkless broker container; the GitHub token is supplied to the
 * worker as a host-resolved credential and never enters options, the manifest
 * or the agent container. Reads are enabled by default across a fixed path
 * allowlist on `api.github.com`. Writes are disabled unless named in
 * `writes.allow`. Host-only `policy`, `writes.authorize` and `audit` callbacks
 * omit the sidecar descriptor fail-closed and require host compatibility mode.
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
  const hasHostHooks =
    resolved.policy !== undefined ||
    resolved.audit !== undefined ||
    resolved.writes.authorize !== undefined;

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
    maxInputBytes: 128 * 1024 + 16 * 1024,
    maxOutputBytes: Math.min(resolved.maxBytes + 48 * 1024, 4 * 1024 * 1024),
    maxEgressBytes: Math.min(
      Math.max(1_048_576, resolved.maxBytes + 256 * 1024),
      16 * 1024 * 1024,
    ),
    async execute(input, context: BrokeredToolContext) {
      const hooks: GithubHandlerHooks = {
        ...(resolved.policy === undefined
          ? {}
          : {
              policy: (request: GithubPolicyRequest) =>
                resolved.policy!(request, context),
            }),
        ...(resolved.writes.authorize === undefined
          ? {}
          : {
              authorizeWrite: (request: GithubWriteRequest) =>
                resolved.writes.authorize!(request, context),
            }),
        ...(resolved.audit === undefined ? {} : { audit: resolved.audit }),
      };
      return runGithubHandler(
        input,
        client,
        resolved.writes.allow,
        {
          signal: context.signal,
          progress: context.progress,
          runID: context.runID,
          sessionID: context.sessionID,
          agentID: context.agentID,
          callID: context.callID,
        },
        hooks,
      );
    },
    ...(hasHostHooks
      ? {}
      : {
          sidecar: {
            module: SIDECAR_MODULE,
            export: "run",
            options: serializableOptions(resolved),
            credentials: { GITHUB_TOKEN: resolved.token },
          },
        }),
  };

  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    brokeredTools: [tool],
  });
}

export default github;
