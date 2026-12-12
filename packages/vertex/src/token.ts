import { FoundryError } from "@atypica/foundry";

const REFRESH_SKEW_MS = 60_000;

/** The subset of a `google-auth-library` client the token source needs. */
export interface VertexAuthClient {
  getAccessToken(): Promise<{ token?: string | null }>;
  credentials?: { expiry_date?: number | null } | null;
}

/** A host-side source for short-lived Vertex OAuth access tokens. */
export interface VertexTokenSource {
  getToken(context: { signal: AbortSignal }): Promise<{
    token: string;
    expiresAt?: Date;
  }>;
}

/** Test seams for the token source clock. */
export interface TokenSourceDependencies {
  now?: () => number;
}

function abortError(): DOMException {
  return new DOMException("vertex: token request was aborted", "AbortError");
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function isFresh(
  entry: { token: string; expiresAt?: Date },
  now: number,
): boolean {
  if (entry.expiresAt === undefined) return true;
  return entry.expiresAt.getTime() - now > REFRESH_SKEW_MS;
}

/**
 * Builds a caching ADC token source. Concurrent calls share one mint; a token
 * inside the refresh skew is minted again, and a token without an expiry is
 * treated as static for the run.
 */
export function createTokenSource(
  getClient: () => Promise<VertexAuthClient>,
  dependencies: TokenSourceDependencies = {},
): VertexTokenSource {
  const now = dependencies.now ?? Date.now;
  let cached: { token: string; expiresAt?: Date } | undefined;
  let pending: Promise<{ token: string; expiresAt?: Date }> | undefined;

  async function mint(): Promise<{ token: string; expiresAt?: Date }> {
    try {
      const client = await getClient();
      const response = await client.getAccessToken();
      if (typeof response.token !== "string" || response.token === "") {
        throw new FoundryError({
          code: "MODEL_UNAVAILABLE",
          kind: "model_unavailable",
          message: "vertex: application default credentials returned no access token",
        });
      }
      const expiry = client.credentials?.expiry_date;
      const entry = {
        token: response.token,
        ...(typeof expiry === "number" && Number.isFinite(expiry)
          ? { expiresAt: new Date(expiry) }
          : {}),
      };
      cached = entry;
      return entry;
    } catch (error) {
      if (error instanceof FoundryError) throw error;
      throw new FoundryError({
        code: "MODEL_UNAVAILABLE",
        kind: "model_unavailable",
        message: `vertex: could not obtain an access token: ${
          error instanceof Error ? error.message : String(error)
        }`,
        cause: error,
      });
    }
  }

  return {
    async getToken({ signal }) {
      if (signal.aborted) throw abortError();
      if (cached !== undefined && isFresh(cached, now())) return cached;
      if (pending === undefined) {
        pending = mint().finally(() => {
          pending = undefined;
        });
      }
      return withSignal(pending, signal);
    },
  };
}
