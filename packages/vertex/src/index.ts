import { definePlugin, type FoundryPlugin, type ProviderRoute } from "@atypica/foundry";
import { GoogleAuth } from "google-auth-library";
import {
  resolveOptions,
  type ResolvedVertexOptions,
  type VertexOptions,
} from "./options.js";
import {
  createTokenSource,
  type VertexAuthClient,
  type VertexTokenSource,
} from "./token.js";

export type { VertexOptions } from "./options.js";
export type { VertexTokenSource } from "./token.js";

const PLUGIN_ID = "atypica.vertex";

/** Injection seams for custom token clients; not needed by normal consumers. */
export interface VertexDependencies {
  /** Use this auth client factory instead of `google-auth-library` ADC. */
  getClient?: () => Promise<VertexAuthClient>;
  /** Clock override for token refresh tests. */
  now?: () => number;
}

function googleAuthClient(
  options: ResolvedVertexOptions,
): () => Promise<VertexAuthClient> {
  const auth = new GoogleAuth({
    scopes: [...options.scopes],
    ...(options.keyFilename === undefined
      ? {}
      : { keyFilename: options.keyFilename }),
  });
  return async () => (await auth.getClient()) as VertexAuthClient;
}

function baseURL(location: string): string {
  return location === "global"
    ? "https://aiplatform.googleapis.com"
    : `https://${location}-aiplatform.googleapis.com`;
}

function modelPaths(project: string, location: string): string[] {
  const prefix = `/v1/projects/${project}/locations/${location}`;
  const geminiPrefix = `/v1beta1/projects/${project}/locations/${location}`;
  return [
    `${prefix}/publishers/*/models/*`,
    `${prefix}/models/*`,
    `${prefix}/endpoints/*`,
    `${geminiPrefix}/publishers/*/models/*`,
  ];
}

/**
 * Creates the first-party Google Vertex AI provider-route plugin.
 *
 * Registers the `vertex` route with a global or regional endpoint, bearer auth,
 * the configured project/location and the caller's token source. By default the
 * route inherits OpenCode's `google-vertex` catalog metadata; pass `models` to
 * override individual models or `canonical: false` to require explicit
 * metadata. By default the token source uses application default credentials
 * (a credentials file, workload identity or the metadata server) with a
 * cloud-platform scope and refreshes before expiry. A `getToken` override or
 * injected auth client is available for tests and advanced hosts.
 *
 * Provider routes are isolated-only; embedded and client mode reject them.
 */
export function vertex(
  options: VertexOptions = {},
  dependencies: VertexDependencies = {},
): FoundryPlugin {
  const resolved = resolveOptions(options);
  const tokenSource: VertexTokenSource =
    resolved.getToken !== undefined
      ? { getToken: resolved.getToken }
      : createTokenSource(
          dependencies.getClient ?? googleAuthClient(resolved),
          dependencies.now === undefined ? {} : { now: dependencies.now },
        );

  const route: ProviderRoute = {
    providerID: resolved.providerID,
    baseURL: baseURL(resolved.location),
    modelPaths: modelPaths(resolved.project, resolved.location),
    auth: { type: "bearer" },
    credential: tokenSource,
    ...(resolved.canonical === undefined ? {} : { canonical: resolved.canonical }),
    ...(resolved.models === undefined ? {} : { models: resolved.models }),
  };

  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    providerRoutes: [route],
  });
}

export default vertex;
