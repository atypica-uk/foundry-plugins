import { FoundryError, type ModelMetadata } from "@atypica/foundry";
import type { VertexTokenSource } from "./token.js";

const DEFAULT_PROVIDER_ID = "vertex";
const DEFAULT_LOCATION = "global";
const DEFAULT_CANONICAL = "google-vertex";
const DEFAULT_SCOPES = ["https://www.googleapis.com/auth/cloud-platform"] as const;
const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const PROJECT_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const LOCATION_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Options for the Google Vertex AI provider route. */
export interface VertexOptions {
  /** GCP project ID; defaults to `GOOGLE_CLOUD_PROJECT` or `GCLOUD_PROJECT`. */
  project?: string;
  /** Vertex location such as `us-central1` or `global`; defaults to `GOOGLE_CLOUD_LOCATION`, `GOOGLE_VERTEX_LOCATION` or `global`. */
  location?: string;
  /** Provider ID used by the model policy; defaults to `vertex`. */
  providerID?: string;
  /** Service-account key file passed to `google-auth-library`; defaults to application default credentials. */
  keyFilename?: string;
  /** OAuth scopes for the token source; defaults to the cloud-platform scope. */
  scopes?: readonly string[];
  /** Host-side token source override; bypasses application default credentials. */
  getToken?: VertexTokenSource["getToken"];
  /**
   * OpenCode catalog provider id to inherit model metadata from. Defaults to
   * `google-vertex`. Set `false` to require explicit `models` metadata.
   */
  canonical?: string | false;
  /** Explicit model metadata, merged over the canonical catalog by model id. */
  models?: ModelMetadata[];
}

/** Normalized options used by the plugin internals. */
export interface ResolvedVertexOptions {
  project: string;
  location: string;
  providerID: string;
  keyFilename?: string;
  scopes: readonly string[];
  getToken?: VertexTokenSource["getToken"];
  canonical?: string;
  models?: ModelMetadata[];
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

function normalizeProject(value: string | undefined): string {
  const project =
    value ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  if (project === undefined || project.trim() === "") {
    invalid(
      "vertex: project is required (set project, GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT)",
    );
  }
  const normalized = project.trim();
  if (!PROJECT_PATTERN.test(normalized)) {
    invalid("vertex: project must be a GCP project ID");
  }
  return normalized;
}

function normalizeLocation(value: string | undefined): string {
  const location =
    value ??
    process.env.GOOGLE_CLOUD_LOCATION ??
    process.env.GOOGLE_VERTEX_LOCATION ??
    DEFAULT_LOCATION;
  const normalized = requiredString("location", location);
  if (!LOCATION_PATTERN.test(normalized)) {
    invalid(`vertex: invalid location "${normalized}"`);
  }
  return normalized;
}

function normalizeProviderID(value: string | undefined): string {
  const providerID = value === undefined ? DEFAULT_PROVIDER_ID : requiredString("providerID", value);
  if (!PROVIDER_ID_PATTERN.test(providerID)) {
    invalid(`vertex: invalid providerID "${providerID}"`);
  }
  return providerID;
}

function normalizeScopes(value: readonly string[] | undefined): readonly string[] {
  if (value === undefined) return DEFAULT_SCOPES;
  if (!Array.isArray(value) || value.length === 0) {
    invalid("vertex: scopes must be a non-empty array of strings");
  }
  return value.map((scope) => requiredString("scope", scope));
}

function normalizeCanonical(value: string | false | undefined): string | undefined {
  if (value === false) return undefined;
  if (value === undefined) return DEFAULT_CANONICAL;
  const canonical = requiredString("canonical", value);
  if (!PROVIDER_ID_PATTERN.test(canonical)) {
    invalid(`vertex: invalid canonical "${canonical}"`);
  }
  return canonical;
}

function normalizeModels(value: ModelMetadata[] | undefined): ModelMetadata[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    invalid("vertex: models must be an array of model metadata");
  }
  return value;
}

/** Validates plugin options and resolves environment defaults. */
export function resolveOptions(options: VertexOptions): ResolvedVertexOptions {
  if (typeof options !== "object" || options === null) {
    invalid("vertex: options must be an object");
  }
  if (options.getToken !== undefined && typeof options.getToken !== "function") {
    invalid("vertex: getToken must be a function");
  }
  const canonical = normalizeCanonical(options.canonical);
  const models = normalizeModels(options.models);
  if (canonical === undefined && (models === undefined || models.length === 0)) {
    invalid("vertex: models are required when canonical is false");
  }
  return {
    project: normalizeProject(options.project),
    location: normalizeLocation(options.location),
    providerID: normalizeProviderID(options.providerID),
    keyFilename:
      options.keyFilename === undefined
        ? undefined
        : requiredString("keyFilename", options.keyFilename),
    scopes: normalizeScopes(options.scopes),
    getToken: options.getToken,
    ...(canonical === undefined ? {} : { canonical }),
    ...(models === undefined ? {} : { models }),
  };
}
