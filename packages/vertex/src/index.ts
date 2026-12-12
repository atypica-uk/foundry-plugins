import {
  FoundryError,
  definePlugin,
  type FoundryPlugin,
  type ProviderRoute,
} from "@atypica/foundry";

const PLUGIN_ID = "atypica.vertex";
const DEFAULT_PROVIDER_ID = "vertex";
const DEFAULT_LOCATION = "global";
const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const LOCATION_PATTERN = /^[a-z][a-z0-9-]*$/;

/** A host-side source for short-lived Vertex OAuth access tokens. */
export interface VertexTokenSource {
  getToken(context: { signal: AbortSignal }): Promise<{
    token: string;
    expiresAt?: Date;
  }>;
}

/** Options for the Google Vertex AI provider route. */
export interface VertexOptions {
  /** GCP project ID. */
  project: string;
  /** Vertex location such as `us-central1` or `global`; defaults to `global`. */
  location?: string;
  /** Provider ID used by the model policy; defaults to `vertex`. */
  providerID?: string;
  /** Host-side token source; application default credentials land in #138. */
  getToken: VertexTokenSource["getToken"];
}

function invalid(message: string): never {
  throw new FoundryError({ code: "INVALID_DESCRIPTOR", message });
}

function requiredString(name: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    invalid(`vertex: ${name} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeProject(value: unknown): string {
  const project = requiredString("project", value);
  if (!PROJECT_PATTERN.test(project)) {
    invalid("vertex: project must be a GCP project ID");
  }
  return project;
}

function normalizeLocation(value: unknown): string {
  const location = value === undefined ? DEFAULT_LOCATION : requiredString("location", value);
  if (!LOCATION_PATTERN.test(location)) {
    invalid(`vertex: invalid location "${location}"`);
  }
  return location;
}

function normalizeProviderID(value: unknown): string {
  const providerID = value === undefined ? DEFAULT_PROVIDER_ID : requiredString("providerID", value);
  if (!PROVIDER_ID_PATTERN.test(providerID)) {
    invalid(`vertex: invalid providerID "${providerID}"`);
  }
  return providerID;
}

/**
 * Creates the first-party Google Vertex AI provider-route plugin scaffold.
 *
 * The scaffold registers the `vertex` route with a global or regional endpoint,
 * bearer auth, bounded Vertex model paths and the caller's token source.
 * Application default credentials, metadata-server discovery and the gated
 * integration test are tracked in
 * [issue #138](https://github.com/atypica-uk/foundry/issues/138).
 */
export function vertex(options: VertexOptions): FoundryPlugin {
  if (typeof options !== "object" || options === null) {
    invalid("vertex: options must be an object");
  }
  const project = normalizeProject(options.project);
  const location = normalizeLocation(options.location);
  const providerID = normalizeProviderID(options.providerID);
  if (typeof options.getToken !== "function") {
    invalid("vertex: getToken must be a function");
  }

  const baseURL =
    location === DEFAULT_LOCATION
      ? "https://aiplatform.googleapis.com"
      : `https://${location}-aiplatform.googleapis.com`;

  const route: ProviderRoute = {
    providerID,
    baseURL,
    modelPaths: [
      "/v1/projects/*/locations/*/publishers/*/models/*",
      "/v1/projects/*/locations/*/models/*",
      "/v1/projects/*/locations/*/endpoints/*",
    ],
    auth: { type: "bearer" },
    credential: { getToken: options.getToken },
  };

  return definePlugin({
    id: PLUGIN_ID,
    apiVersion: 1,
    providerRoutes: [route],
  });
}

export default vertex;
