import type { Json } from "@atypica/foundry";
import type { ResolvedGithubOptions } from "./options.js";

/** The fixed GitHub REST API origin. */
export const API_ORIGIN = "https://api.github.com";

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const API_VERSION = "2022-11-28";

/** One request issued to the GitHub API. */
export interface GithubRequest {
  method: string;
  path: string;
  query?: URLSearchParams;
  body?: Record<string, Json>;
}

/** The result of one GitHub API call. */
export interface GithubCallResult {
  content: string;
  isError?: boolean;
  status?: number;
  durationMs: number;
  responseBytes?: number;
  error?: string;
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

function isJsonContentType(value: string): boolean {
  const contentType = value.toLowerCase();
  return contentType.includes("application/json") || contentType.includes("+json");
}

function nextLink(header: string | null): string | undefined {
  if (header === null) return undefined;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?([^";]+)"?/.exec(part.trim());
    if (match === null) continue;
    if (!match[2]!.split(/\s+/).includes("next")) continue;
    try {
      const url = new URL(match[1]!);
      if (url.protocol !== "https:" || url.hostname !== "api.github.com") continue;
      return `${url.pathname}${url.search}`;
    } catch {
      continue;
    }
  }
  return undefined;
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
        message: `github_api response exceeded ${maxBytes} bytes`,
      };
    }
    chunks.push(Buffer.from(value));
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8"), bytes: total };
}

function redact(value: string, token: string): string {
  if (token === "") return value;
  return value.split(token).join("[REDACTED]");
}

function errorMessage(
  status: number,
  data: Json | string | null,
  remaining: string | null,
  reset: string | null,
): string {
  if (status === 401) return "GitHub authentication failed";
  if (status === 403 && remaining === "0") {
    if (reset !== null && /^\d+$/.test(reset)) {
      const at = new Date(Number(reset) * 1_000).toISOString();
      return `GitHub API rate limit exceeded; resets at ${at}`;
    }
    return "GitHub API rate limit exceeded";
  }
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const message = (data as Record<string, unknown>).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return `GitHub API returned HTTP ${status}`;
}

/** GitHub REST client with a host-held token and bounded responses. */
export class GithubClient {
  readonly #options: ResolvedGithubOptions;
  readonly #fetch: typeof globalThis.fetch;
  #cachedToken: { token: string; expiresAt?: number } | undefined;

  constructor(options: ResolvedGithubOptions, fetchImpl: typeof globalThis.fetch) {
    this.#options = options;
    this.#fetch = fetchImpl;
  }

  async #token(signal: AbortSignal): Promise<string> {
    if (typeof this.#options.token === "string") return this.#options.token;
    const now = Date.now();
    const cached = this.#cachedToken;
    if (
      cached !== undefined &&
      (cached.expiresAt === undefined || cached.expiresAt - now > TOKEN_REFRESH_MARGIN_MS)
    ) {
      return cached.token;
    }
    let result: { token: string; expiresAt?: Date };
    try {
      result = await this.#options.token.getToken({ signal });
    } catch {
      throw new Error("GitHub token source failed");
    }
    if (typeof result.token !== "string" || result.token.trim() === "") {
      throw new Error("GitHub token source returned an empty token");
    }
    this.#cachedToken = {
      token: result.token,
      ...(result.expiresAt === undefined ? {} : { expiresAt: result.expiresAt.getTime() }),
    };
    return result.token;
  }

  async request(
    request: GithubRequest,
    signal: AbortSignal,
    progress: (status: string) => void,
  ): Promise<GithubCallResult> {
    const started = Date.now();
    const query = request.query === undefined ? "" : `?${request.query.toString()}`;
    const url = `${API_ORIGIN}${request.path}${query}`;
    progress(`github: ${request.method} ${request.path}`);

    let token: string;
    try {
      token = await this.#token(signal);
    } catch (error) {
      return {
        content: JSON.stringify({
          error: error instanceof Error ? error.message : "GitHub token unavailable",
        }),
        isError: true,
        durationMs: Date.now() - started,
        error: "token unavailable",
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#options.timeoutMs);
    const onAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });

    const body =
      request.body === undefined ? undefined : JSON.stringify(request.body);
    try {
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: request.method,
          redirect: "error",
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": API_VERSION,
            "user-agent": this.#options.userAgent,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body }),
        });
      } catch (error) {
        if (timedOut) {
          return {
            content: JSON.stringify({
              error: `github_api timed out after ${this.#options.timeoutMs}ms`,
            }),
            isError: true,
            durationMs: Date.now() - started,
            error: "timeout",
          };
        }
        if (signal.aborted) {
          return {
            content: JSON.stringify({ error: "github_api was cancelled" }),
            isError: true,
            durationMs: Date.now() - started,
            error: "cancelled",
          };
        }
        const message = redact(
          `github_api request failed: ${error instanceof Error ? error.message : String(error)}`,
          token,
        );
        return {
          content: JSON.stringify({ error: message }),
          isError: true,
          durationMs: Date.now() - started,
          error: message,
        };
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return {
          content: JSON.stringify({
            status: response.status,
            error: "github_api redirects are refused",
          }),
          isError: true,
          status: response.status,
          durationMs: Date.now() - started,
          error: "redirect refused",
        };
      }

      let bounded: BoundedBody | BodyFailure;
      try {
        bounded = await readBounded(response, this.#options.maxBytes);
      } catch {
        if (timedOut) {
          return {
            content: JSON.stringify({
              error: `github_api timed out after ${this.#options.timeoutMs}ms`,
            }),
            isError: true,
            status: response.status,
            durationMs: Date.now() - started,
            error: "timeout",
          };
        }
        return {
          content: JSON.stringify({
            error: signal.aborted
              ? "github_api was cancelled"
              : "github_api response stream failed",
          }),
          isError: true,
          status: response.status,
          durationMs: Date.now() - started,
          error: signal.aborted ? "cancelled" : "response stream failed",
        };
      }
      if (!bounded.ok) {
        return {
          content: JSON.stringify({ status: response.status, error: bounded.message }),
          isError: true,
          status: response.status,
          durationMs: Date.now() - started,
          responseBytes: this.#options.maxBytes + 1,
          error: "response too large",
        };
      }

      const remaining = response.headers.get("x-ratelimit-remaining");
      const reset = response.headers.get("x-ratelimit-reset");
      const retryAfter = response.headers.get("retry-after");
      const next = nextLink(response.headers.get("link"));
      let data: Json | string | null = null;
      if (bounded.text !== "") {
        const contentType = response.headers.get("content-type") ?? "";
        if (isJsonContentType(contentType)) {
          try {
            data = JSON.parse(bounded.text) as Json;
          } catch {
            data = bounded.text;
          }
        } else {
          data = bounded.text;
        }
      }

      const envelope: Record<string, Json> = {
        status: response.status,
        data,
        ...(next === undefined ? {} : { next }),
        ...(remaining === null
          ? {}
          : {
              rateLimit: {
                remaining: Number(remaining),
                ...(reset === null ? {} : { reset: Number(reset) }),
              },
            }),
        ...(retryAfter === null ? {} : { retryAfter: Number(retryAfter) }),
      };

      if (!response.ok) {
        const message = redact(
          errorMessage(response.status, data, remaining, reset),
          token,
        );
        progress(`github: ${request.method} ${request.path} -> ${response.status}`);
        return {
          content: redact(JSON.stringify({ ...envelope, error: message }), token),
          isError: true,
          status: response.status,
          durationMs: Date.now() - started,
          responseBytes: bounded.bytes,
          error: message,
        };
      }

      progress(`github: ${request.method} ${request.path} -> ${response.status}`);
      return {
        content: redact(JSON.stringify(envelope), token),
        status: response.status,
        durationMs: Date.now() - started,
        responseBytes: bounded.bytes,
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}
