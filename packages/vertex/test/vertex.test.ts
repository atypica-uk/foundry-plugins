import { describe, expect, it, vi } from "vitest";
import { FoundryError } from "@atypica/foundry";
import { vertex, type VertexOptions } from "../src/index";

const tokenSource = async () => ({ token: "ya29.test" });

function route(options: VertexOptions = {}) {
  return vertex({ project: "my-project", getToken: tokenSource, ...options })
    .providerRoutes?.[0];
}

function credential(options: VertexOptions = {}) {
  const value = route(options)?.credential;
  if (value === undefined || typeof value === "string") {
    throw new Error("expected a token source");
  }
  return value;
}

describe("vertex options", () => {
  it("declares a global provider route", () => {
    const plugin = vertex({
      project: "my-project",
      location: "global",
      getToken: tokenSource,
    });

    expect(plugin.id).toBe("atypica.vertex");
    expect(plugin.apiVersion).toBe(1);
    expect(plugin.providerRoutes?.[0]?.providerID).toBe("vertex");
    expect(plugin.providerRoutes?.[0]?.baseURL).toBe(
      "https://aiplatform.googleapis.com",
    );
    expect(plugin.providerRoutes?.[0]?.auth).toEqual({ type: "bearer" });
    expect(plugin.providerRoutes?.[0]?.canonical).toBe("google-vertex");
    expect(plugin.providerRoutes?.[0]?.models).toBeUndefined();
    expect(plugin.providerRoutes?.[0]?.modelPaths).toContain(
      "/v1/projects/my-project/locations/global/publishers/*/models/*",
    );
    expect(plugin.providerRoutes?.[0]?.modelPaths).toContain(
      "/v1beta1/projects/my-project/locations/global/publishers/*/models/*",
    );
  });

  it("passes explicit model metadata and can disable the canonical catalog", () => {
    const models = [
      {
        id: "gemini-2.5-flash",
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
      },
    ];
    expect(route({ models })).toMatchObject({
      canonical: "google-vertex",
      models,
    });

    expect(route({ canonical: false, models })).toMatchObject({ models });
    expect(route({ canonical: false, models })?.canonical).toBeUndefined();
    expect(() => vertex({ project: "my-project", canonical: false, getToken: tokenSource })).toThrow(
      FoundryError,
    );
    expect(() =>
      route({ canonical: "bad id" }),
    ).toThrow(FoundryError);
  });

  it("uses the regional endpoint", () => {
    expect(
      route({ location: "europe-west4" })?.baseURL,
    ).toBe("https://europe-west4-aiplatform.googleapis.com");
    expect(route({ location: "europe-west4" })?.modelPaths).toContain(
      "/v1/projects/my-project/locations/europe-west4/publishers/*/models/*",
    );
  });

  it("honours the provider id override", () => {
    expect(route({ providerID: "google-vertex" })?.providerID).toBe(
      "google-vertex",
    );
  });

  it("reads the project and location from the environment", () => {
    const previousProject = process.env.GOOGLE_CLOUD_PROJECT;
    const previousLocation = process.env.GOOGLE_CLOUD_LOCATION;
    process.env.GOOGLE_CLOUD_PROJECT = "env-project";
    process.env.GOOGLE_CLOUD_LOCATION = "us-central1";
    try {
      const plugin = vertex({ getToken: tokenSource });
      const resolved = plugin.providerRoutes?.[0];
      expect(resolved?.baseURL).toBe("https://us-central1-aiplatform.googleapis.com");
      expect(resolved?.modelPaths).toContain(
        "/v1/projects/env-project/locations/us-central1/publishers/*/models/*",
      );
    } finally {
      if (previousProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
      else process.env.GOOGLE_CLOUD_PROJECT = previousProject;
      if (previousLocation === undefined) delete process.env.GOOGLE_CLOUD_LOCATION;
      else process.env.GOOGLE_CLOUD_LOCATION = previousLocation;
    }
  });

  it("requires a project", () => {
    const previousProject = process.env.GOOGLE_CLOUD_PROJECT;
    const previousGcloud = process.env.GCLOUD_PROJECT;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;
    try {
      expect(() => vertex({ getToken: tokenSource })).toThrow(FoundryError);
    } finally {
      if (previousProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
      else process.env.GOOGLE_CLOUD_PROJECT = previousProject;
      if (previousGcloud === undefined) delete process.env.GCLOUD_PROJECT;
      else process.env.GCLOUD_PROJECT = previousGcloud;
    }
  });

  it("rejects invalid options", () => {
    for (const options of [
      { project: "", getToken: tokenSource },
      { project: "Bad/Project", getToken: tokenSource },
      { project: "my-project", location: "us-central1/other", getToken: tokenSource },
      { project: "my-project", providerID: "bad id", getToken: tokenSource },
      { project: "my-project", keyFilename: "", getToken: tokenSource },
      { project: "my-project", scopes: [], getToken: tokenSource },
      { project: "my-project", scopes: [""], getToken: tokenSource },
      { project: "my-project", getToken: "ya29.test" },
    ]) {
      expect(() => vertex(options as VertexOptions), JSON.stringify(options)).toThrow(
        FoundryError,
      );
    }
  });

  it("passes the token source through", async () => {
    const getToken = vi.fn(async () => ({
      token: "ya29.test",
      expiresAt: new Date(0),
    }));

    const result = await credential({ project: "my-project", getToken }).getToken({
      signal: new AbortController().signal,
    });

    expect(result.token).toBe("ya29.test");
    expect(getToken).toHaveBeenCalledOnce();
  });

  it("uses the injected auth client for ADC", async () => {
    const getAccessToken = vi.fn(async () => ({ token: "ya29.adc" }));
    const plugin = vertex(
      { project: "my-project" },
      {
        getClient: async () => ({
          getAccessToken,
          credentials: { expiry_date: Date.now() + 600_000 },
        }),
      },
    );
    const value = plugin.providerRoutes?.[0]?.credential;
    if (value === undefined || typeof value === "string") {
      throw new Error("expected a token source");
    }

    const result = await value.getToken({
      signal: new AbortController().signal,
    });

    expect(result.token).toBe("ya29.adc");
    expect(getAccessToken).toHaveBeenCalledOnce();
  });
});
