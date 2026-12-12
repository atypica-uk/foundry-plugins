import { describe, expect, it, vi } from "vitest";
import { FoundryError } from "@atypica/foundry";
import { vertex, type VertexOptions } from "../src/index";

const tokenSource = async () => ({ token: "ya29.test" });

describe("vertex", () => {
  it("declares a global provider route", () => {
    const plugin = vertex({ project: "my-project", getToken: tokenSource });

    expect(plugin.id).toBe("atypica.vertex");
    expect(plugin.apiVersion).toBe(1);
    const route = plugin.providerRoutes?.[0];
    expect(route?.providerID).toBe("vertex");
    expect(route?.baseURL).toBe("https://aiplatform.googleapis.com");
    expect(route?.auth).toEqual({ type: "bearer" });
    expect(route?.modelPaths).toContain(
      "/v1/projects/*/locations/*/publishers/*/models/*",
    );
  });

  it("uses the regional endpoint", () => {
    const route = vertex({
      project: "my-project",
      location: "europe-west4",
      getToken: tokenSource,
    }).providerRoutes?.[0];

    expect(route?.baseURL).toBe("https://europe-west4-aiplatform.googleapis.com");
  });

  it("honours the provider id override", () => {
    const route = vertex({
      project: "my-project",
      providerID: "google-vertex",
      getToken: tokenSource,
    }).providerRoutes?.[0];

    expect(route?.providerID).toBe("google-vertex");
  });

  it("rejects invalid options", () => {
    for (const options of [
      { project: "", getToken: tokenSource },
      { project: "Bad/Project", getToken: tokenSource },
      { project: "my-project", location: "us-central1/other", getToken: tokenSource },
      { project: "my-project", providerID: "bad id", getToken: tokenSource },
      { project: "my-project" },
      { project: "my-project", getToken: "ya29.test" },
    ]) {
      expect(() => vertex(options as VertexOptions), JSON.stringify(options)).toThrow(
        FoundryError,
      );
    }
  });

  it("passes the token source through", async () => {
    const getToken = vi.fn(async () => ({ token: "ya29.test", expiresAt: new Date(0) }));
    const credential = vertex({ project: "my-project", getToken }).providerRoutes?.[0]
      ?.credential;
    if (credential === undefined || typeof credential === "string") {
      throw new Error("expected a token source");
    }

    const result = await credential.getToken({
      signal: new AbortController().signal,
    });

    expect(result.token).toBe("ya29.test");
    expect(getToken).toHaveBeenCalledOnce();
  });
});
