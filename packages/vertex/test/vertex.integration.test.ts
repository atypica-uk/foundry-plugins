/**
 * Opt-in Vertex integration tests.
 *
 * ADC is required: `gcloud auth application-default login`, a
 * `GOOGLE_APPLICATION_CREDENTIALS` file, workload identity, or a metadata
 * server. The token-only test runs wherever ADC works. The isolated prompt test
 * additionally needs Linux, Docker, a built isolated image, and:
 *
 *   FOUNDRY_VERTEX_INTEGRATION=1
 *   FOUNDRY_VERTEX_PROJECT=my-project
 *   FOUNDRY_VERTEX_LOCATION=us-central1
 *   FOUNDRY_VERTEX_MODEL=gemini-2.5-flash
 *   FOUNDRY_VERTEX_RUN=1
 *   mise exec -- pnpm --filter @atypica/foundry-plugin-vertex test
 */
import { describe, expect, it } from "vitest";
import {
  createFoundry,
  defineAgent,
  defineModelPolicy,
} from "@atypica/foundry";
import { vertex } from "../src/index";

const enabled = process.env.FOUNDRY_VERTEX_INTEGRATION === "1";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is required for the Vertex integration test`);
  }
  return value;
}

describe.runIf(enabled)("vertex integration", () => {
  const project = enabled ? required("FOUNDRY_VERTEX_PROJECT") : "";
  const location = process.env.FOUNDRY_VERTEX_LOCATION ?? "global";

  it("mints an ADC access token", async () => {
    const plugin = vertex({ project, location });
    const credential = plugin.providerRoutes?.[0]?.credential;
    if (credential === undefined || typeof credential === "string") {
      throw new Error("expected a token source");
    }

    const result = await credential.getToken({
      signal: new AbortController().signal,
    });

    expect(result.token).not.toBe("");
    if (result.expiresAt !== undefined) {
      expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());
    }
  });

  it.runIf(
    process.env.FOUNDRY_VERTEX_RUN === "1" && process.platform === "linux",
  )(
    "runs an isolated prompt through the proxy",
    async () => {
      const modelID = required("FOUNDRY_VERTEX_MODEL");
      const model = { providerID: "vertex", modelID };
      const agent = defineAgent({
        id: "vertex-smoke",
        description: "Vertex route smoke test",
        system: "Reply with the single word OK and nothing else.",
        tools: [],
      });
      const foundry = await createFoundry({
        modelPolicy: defineModelPolicy({
          tiers: { fast: model, balanced: model, powerful: model },
          defaultTier: "balanced",
        }),
        agents: [agent],
        runtime: { mode: "isolated" },
        plugins: [vertex({ project, location })],
      });

      try {
        const result = await foundry.run("vertex-smoke", {
          prompt: "Reply with OK.",
        });
        expect(result.status).toBe("completed");
        expect(result.output.trim().length).toBeGreaterThan(0);
      } finally {
        await foundry.close();
      }
    },
    300_000,
  );
});
