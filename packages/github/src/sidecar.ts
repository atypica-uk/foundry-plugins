import type { CredentialSource } from "@atypica/foundry";
import { GithubClient } from "./client.js";
import {
  runGithubHandler,
  type GithubHandlerResult,
} from "./handler.js";
import {
  WRITE_OPERATIONS,
  type GithubWriteOperation,
} from "./operations.js";
import type { ResolvedGithubOptions } from "./options.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const MAX_MAX_BYTES = 1024 * 1024;
const DEFAULT_USER_AGENT = "@atypica/foundry-plugin-github";
const WRITE_OPERATION_SET = new Set<string>(WRITE_OPERATIONS);

interface GithubSidecarContext {
  fetch: typeof globalThis.fetch;
  signal: AbortSignal;
  progress: (status: string) => void;
  options?: unknown;
  credentials?: Readonly<Record<string, string>>;
  runID: string;
  sessionID: string;
  agentID: string;
  callID: string;
}

interface NormalizedSidecarOptions {
  timeoutMs: number;
  maxBytes: number;
  userAgent: string;
  writes: { allow: Set<GithubWriteOperation> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    throw new Error(`github: ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function normalizeSidecarOptions(options: unknown): NormalizedSidecarOptions {
  if (!isRecord(options)) {
    throw new Error("github: options must be an object");
  }
  let userAgent = DEFAULT_USER_AGENT;
  if (options.userAgent !== undefined) {
    if (typeof options.userAgent !== "string" || options.userAgent.trim() === "") {
      throw new Error("github: userAgent must be a non-empty string");
    }
    userAgent = options.userAgent;
  }
  const allowed = new Set<GithubWriteOperation>();
  if (options.writes !== undefined) {
    if (!isRecord(options.writes)) {
      throw new Error("github: writes must be an object");
    }
    if (options.writes.allow !== undefined) {
      if (!Array.isArray(options.writes.allow)) {
        throw new Error("github: writes.allow must be a non-empty array");
      }
      for (const operation of options.writes.allow) {
        if (
          typeof operation !== "string" ||
          !WRITE_OPERATION_SET.has(operation)
        ) {
          throw new Error(`github: unknown write operation "${String(operation)}"`);
        }
        allowed.add(operation as GithubWriteOperation);
      }
      if (allowed.size === 0) {
        throw new Error("github: writes.allow must be a non-empty array");
      }
    }
  }
  return {
    timeoutMs: boundedInteger(
      "timeoutMs",
      options.timeoutMs,
      DEFAULT_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    maxBytes: boundedInteger(
      "maxBytes",
      options.maxBytes,
      DEFAULT_MAX_BYTES,
      1,
      MAX_MAX_BYTES,
    ),
    userAgent,
    writes: { allow: allowed },
  };
}

/** Sidecar worker entrypoint for the first-party github_api brokered tool. */
export async function run(
  input: unknown,
  context: GithubSidecarContext,
): Promise<GithubHandlerResult> {
  const token = context.credentials?.GITHUB_TOKEN;
  if (typeof token !== "string" || token.trim() === "") {
    return {
      content: JSON.stringify({ error: "GitHub token unavailable" }),
      isError: true,
    };
  }
  const normalized = normalizeSidecarOptions(context.options ?? {});
  const resolved: ResolvedGithubOptions = {
    token: token as string | CredentialSource,
    timeoutMs: normalized.timeoutMs,
    maxBytes: normalized.maxBytes,
    userAgent: normalized.userAgent,
    writes: { allow: normalized.writes.allow },
  };
  const client = new GithubClient(resolved, context.fetch);
  return runGithubHandler(input, client, normalized.writes.allow, {
    signal: context.signal,
    progress: context.progress,
    runID: context.runID,
    sessionID: context.sessionID,
    agentID: context.agentID,
    callID: context.callID,
  });
}
