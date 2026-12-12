import { describe, expect, it, vi } from "vitest";
import { FoundryError } from "@atypica/foundry";
import { otel, type OtelOptions } from "../src/index";

describe("otel", () => {
  it("declares the event sink", () => {
    const plugin = otel();

    expect(plugin.id).toBe("atypica.opentelemetry");
    expect(plugin.apiVersion).toBe(1);
    expect(plugin.sinks?.map((sink) => sink.id)).toEqual(["otel"]);
  });

  it("rejects invalid options", () => {
    for (const options of [
      { endpoint: "" },
      { endpoint: "not a url" },
      { endpoint: "ftp://collector:4318" },
      { serviceName: "" },
      { serviceName: "   " },
    ]) {
      expect(() => otel(options as OtelOptions), JSON.stringify(options)).toThrow(
        FoundryError,
      );
    }
  });

  it("reads the default endpoint from the environment", () => {
    const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318";
    try {
      expect(() => otel()).not.toThrow();
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "not a url";
      expect(() => otel()).toThrow(FoundryError);
    } finally {
      if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
    }
  });

  it("forwards events to the test seam", () => {
    const onEvent = vi.fn();
    const plugin = otel({}, { onEvent });
    const event = {
      scope: "run" as const,
      runID: "run",
      event: { type: "text.delta" as const, text: "hello" },
    };

    plugin.sinks?.[0]?.onEvent(event);

    expect(onEvent).toHaveBeenCalledOnce();
    expect(onEvent).toHaveBeenCalledWith(event);
  });
});
