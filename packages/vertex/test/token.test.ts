import { describe, expect, it, vi } from "vitest";
import { FoundryError } from "@atypica/foundry";
import { createTokenSource, type VertexAuthClient } from "../src/token";

function client(
  getAccessToken: VertexAuthClient["getAccessToken"],
  expiry?: number | null,
): VertexAuthClient {
  return { getAccessToken, credentials: { expiry_date: expiry } };
}

describe("vertex ADC token source", () => {
  it("caches a token inside its lifetime", async () => {
    let now = 1_000_000;
    const getAccessToken = vi.fn(async () => ({ token: "t1" }));
    const source = createTokenSource(
      async () => client(getAccessToken, now + 600_000),
      { now: () => now },
    );
    const signal = new AbortController().signal;

    const first = await source.getToken({ signal });
    const second = await source.getToken({ signal });

    expect(first.token).toBe("t1");
    expect(second).toBe(first);
    expect(getAccessToken).toHaveBeenCalledOnce();
  });

  it("refreshes a token inside the refresh skew", async () => {
    let now = 1_000_000;
    const getAccessToken = vi
      .fn<VertexAuthClient["getAccessToken"]>()
      .mockResolvedValueOnce({ token: "t1" })
      .mockResolvedValueOnce({ token: "t2" });
    const source = createTokenSource(
      async () => client(getAccessToken, now + 30_000),
      { now: () => now },
    );
    const signal = new AbortController().signal;

    expect((await source.getToken({ signal })).token).toBe("t1");
    expect((await source.getToken({ signal })).token).toBe("t2");
    expect(getAccessToken).toHaveBeenCalledTimes(2);
  });

  it("refreshes an expired token", async () => {
    let now = 1_000_000;
    const getAccessToken = vi
      .fn<VertexAuthClient["getAccessToken"]>()
      .mockResolvedValueOnce({ token: "t1" })
      .mockResolvedValueOnce({ token: "t2" });
    const source = createTokenSource(
      async () => client(getAccessToken, now - 1_000),
      { now: () => now },
    );
    const signal = new AbortController().signal;

    expect((await source.getToken({ signal })).token).toBe("t1");
    expect((await source.getToken({ signal })).token).toBe("t2");
  });

  it("treats a token without an expiry as static", async () => {
    const getAccessToken = vi.fn(async () => ({ token: "t1" }));
    const source = createTokenSource(async () => client(getAccessToken, undefined));
    const signal = new AbortController().signal;

    await source.getToken({ signal });
    await source.getToken({ signal });

    expect(getAccessToken).toHaveBeenCalledOnce();
  });

  it("fails with MODEL_UNAVAILABLE when no token is returned", async () => {
    const source = createTokenSource(async () => client(async () => ({ token: null })));

    await expect(
      source.getToken({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
  });

  it("wraps auth client failures as MODEL_UNAVAILABLE", async () => {
    const source = createTokenSource(async () => {
      throw new Error("ADC unavailable");
    });

    const error = await source
      .getToken({ signal: new AbortController().signal })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(FoundryError);
    expect((error as FoundryError).code).toBe("MODEL_UNAVAILABLE");
    expect((error as FoundryError).cause).toBeInstanceOf(Error);
  });

  it("shares one mint between concurrent calls", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getAccessToken = vi.fn(async () => {
      await gate;
      return { token: "t1" };
    });
    const source = createTokenSource(async () => client(getAccessToken));
    const signal = new AbortController().signal;

    const first = source.getToken({ signal });
    const second = source.getToken({ signal });
    release();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { token: "t1" },
      { token: "t1" },
    ]);
    expect(getAccessToken).toHaveBeenCalledOnce();
  });

  it("rejects an already-aborted request without minting", async () => {
    const getClient = vi.fn(async () => client(async () => ({ token: "t1" })));
    const source = createTokenSource(getClient);
    const controller = new AbortController();
    controller.abort();

    await expect(source.getToken({ signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(getClient).not.toHaveBeenCalled();
  });

  it("rejects an in-flight request when aborted", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getAccessToken = vi.fn(async () => {
      await gate;
      return { token: "t1" };
    });
    const source = createTokenSource(async () => client(getAccessToken));
    const controller = new AbortController();
    const promise = source.getToken({ signal: controller.signal });
    const rejection = expect(promise).rejects.toMatchObject({ name: "AbortError" });

    controller.abort();
    release();

    await rejection;
  });
});
