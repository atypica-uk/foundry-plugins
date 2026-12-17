import { describe, expect, it } from "vitest";
import { github } from "../src/index";

const enabled =
  process.env.FOUNDRY_GITHUB_INTEGRATION === "1" && process.env.GITHUB_TOKEN !== undefined;
const repo = process.env.FOUNDRY_GITHUB_REPO;

function context() {
  return {
    signal: new AbortController().signal,
    runID: "run",
    sessionID: "ses",
    agentID: "agent",
    callID: "call",
    progress: () => undefined,
  };
}

describe.skipIf(!enabled)("GitHub integration", () => {
  it("reads the configured repository", async () => {
    if (repo === undefined || !/^[^/]+\/[^/]+$/.test(repo)) {
      throw new Error("FOUNDRY_GITHUB_REPO must be owner/repo");
    }
    const plugin = github();
    const tool = plugin.brokeredTools?.[0];
    if (tool === undefined || tool.execute === undefined) {
      throw new Error("expected a brokered tool");
    }

    const result = await tool.execute({ method: "GET", path: `/repos/${repo}` }, context());
    expect(result.isError).toBeUndefined();
    const body = JSON.parse(result.content) as {
      status: number;
      data: { full_name?: string };
    };
    expect(body.status).toBe(200);
    expect(body.data.full_name?.toLowerCase()).toBe(repo.toLowerCase());
  });
});
