import type { GithubWriteOperation } from "./operations.js";

/** The parsed repository coordinates from an API path. */
export interface RepoCoordinates {
  owner?: string;
  repo?: string;
  number?: number;
}

/** A classified read path. */
export interface ReadPath extends RepoCoordinates {
  kind: "read";
}

/** A classified write path. */
export interface WritePath extends RepoCoordinates {
  kind: "write";
  operation: GithubWriteOperation;
}

const MAX_PATH_LENGTH = 2_048;
const NUMBER = "\\d+";
const SEGMENT = "[^/]+";

const READ_REPO_PATTERNS: RegExp[] = [
  /^$/,
  /^\/pulls$/,
  /^\/issues$/,
  new RegExp(`^/pulls/${NUMBER}$`),
  new RegExp(`^/issues/${NUMBER}$`),
  new RegExp(`^/pulls/${NUMBER}/(?:files|comments|reviews|commits|requested_reviewers)$`),
  new RegExp(`^/issues/${NUMBER}/(?:comments|events|labels|timeline)$`),
  new RegExp(`^/issues/${NUMBER}/comments/${NUMBER}$`),
  new RegExp(`^/commits(?:/${SEGMENT})?$`),
  new RegExp(`^/commits/${SEGMENT}/(?:check-runs|status)$`),
  new RegExp(`^/check-runs/${NUMBER}$`),
  /^\/contents(?:\/.*)?$/,
  new RegExp(`^/git/trees/${SEGMENT}$`),
  new RegExp(`^/labels(?:/${SEGMENT})?$`),
  new RegExp(`^/branches(?:/${SEGMENT})?$`),
  /^\/actions\/runs$/,
  new RegExp(`^/actions/runs/${NUMBER}$`),
  new RegExp(`^/actions/runs/${NUMBER}/jobs$`),
];

const READ_TOP_LEVEL_PATTERNS: RegExp[] = [
  /^\/search\/(?:issues|code|repositories|users)$/,
  /^\/rate_limit$/,
  /^\/user$/,
];

/** The method and path pattern for each write operation. */
export const WRITE_SPECS: Record<
  GithubWriteOperation,
  { method: "POST" | "PATCH" | "PUT" | "DELETE"; pattern: RegExp }
> = {
  create_issue: {
    method: "POST",
    pattern: new RegExp(`^/repos/${SEGMENT}/${SEGMENT}/issues$`),
  },
  update_issue: {
    method: "PATCH",
    pattern: new RegExp(`^/repos/${SEGMENT}/${SEGMENT}/issues/${NUMBER}$`),
  },
  create_issue_comment: {
    method: "POST",
    pattern: new RegExp(`^/repos/${SEGMENT}/${SEGMENT}/issues/${NUMBER}/comments$`),
  },
  create_pull_request_review: {
    method: "POST",
    pattern: new RegExp(`^/repos/${SEGMENT}/${SEGMENT}/pulls/${NUMBER}/reviews$`),
  },
  add_labels: {
    method: "POST",
    pattern: new RegExp(`^/repos/${SEGMENT}/${SEGMENT}/issues/${NUMBER}/labels$`),
  },
  set_labels: {
    method: "PUT",
    pattern: new RegExp(`^/repos/${SEGMENT}/${SEGMENT}/issues/${NUMBER}/labels$`),
  },
  remove_label: {
    method: "DELETE",
    pattern: new RegExp(`^/repos/${SEGMENT}/${SEGMENT}/issues/${NUMBER}/labels/${SEGMENT}$`),
  },
};

/**
 * Validates a canonical API path.
 *
 * Absolute URLs, query strings, fragments, backslashes, repeated separators,
 * dot segments and percent-encoded dot/slash/backslash are rejected. The path
 * must start with `/` and is used verbatim against the fixed API host.
 */
export function validatePath(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("github_api path must be a non-empty string");
  }
  if (value.length > MAX_PATH_LENGTH) {
    throw new Error(`github_api path must be at most ${MAX_PATH_LENGTH} characters`);
  }
  if (!value.startsWith("/")) {
    throw new Error("github_api path must start with / and must not be an absolute URL");
  }
  if (value.includes("?") || value.includes("#")) {
    throw new Error("github_api path must not contain a query or fragment; use query");
  }
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) {
    throw new Error("github_api path contains whitespace, control characters or a backslash");
  }
  if (value.includes("//")) {
    throw new Error("github_api path must not contain repeated separators");
  }
  if (/%(?![0-9A-Fa-f]{2})/.test(value)) {
    throw new Error("github_api path contains an invalid percent escape");
  }
  if (/%2e|%2f|%5c/i.test(value)) {
    throw new Error("github_api path must not contain percent-encoded dot, slash or backslash");
  }
  for (const segment of value.split("/")) {
    if (segment === "." || segment === "..") {
      throw new Error("github_api path must not contain dot segments");
    }
  }
  return value;
}

function repoCoordinates(path: string): RepoCoordinates {
  const match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
  if (match === null) return {};
  return {
    owner: match[1]!,
    repo: match[2]!,
    ...(match[3] === undefined
      ? {}
      : (() => {
          const number = /\/(?:issues|pulls)\/(\d+)(?:\/|$)/.exec(match[3]!);
          return number === null ? {} : { number: Number(number[1]) };
        })()),
  };
}

/** Returns the read classification for a path, or `undefined` when not allowed. */
export function classifyRead(path: string): ReadPath | undefined {
  if (READ_TOP_LEVEL_PATTERNS.some((pattern) => pattern.test(path))) {
    return { kind: "read" };
  }
  const match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
  if (match === null) return undefined;
  const rest = match[3] ?? "";
  if (!READ_REPO_PATTERNS.some((pattern) => pattern.test(rest))) return undefined;
  return { kind: "read", ...repoCoordinates(path) };
}

/** Returns the write classification for a method and path, or `undefined`. */
export function classifyWrite(
  method: string,
  path: string,
): WritePath | undefined {
  for (const [operation, spec] of Object.entries(WRITE_SPECS) as Array<
    [GithubWriteOperation, (typeof WRITE_SPECS)[GithubWriteOperation]]
  >) {
    if (spec.method === method && spec.pattern.test(path)) {
      return { kind: "write", operation, ...repoCoordinates(path) };
    }
  }
  return undefined;
}

/** A short summary of a write operation for approval and audit. */
export function writeSummary(
  operation: GithubWriteOperation,
  coordinates: RepoCoordinates,
): string {
  const target =
    coordinates.owner === undefined || coordinates.repo === undefined
      ? "the repository"
      : `${coordinates.owner}/${coordinates.repo}`;
  const issue =
    coordinates.number === undefined ? target : `${target}#${coordinates.number}`;
  switch (operation) {
    case "create_issue":
      return `create an issue in ${target}`;
    case "update_issue":
      return `update ${issue}`;
    case "create_issue_comment":
      return `comment on ${issue}`;
    case "create_pull_request_review":
      return `review pull request ${issue}`;
    case "add_labels":
      return `add labels to ${issue}`;
    case "set_labels":
      return `set labels on ${issue}`;
    case "remove_label":
      return `remove a label from ${issue}`;
  }
}
