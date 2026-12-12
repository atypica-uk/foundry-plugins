import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FoundryError,
  type FoundryEvent,
  type RunUsage,
  type SinkEvent,
  type WorkflowEvent,
} from "@atypica/foundry";
import { SpanStatusCode, type Meter, type Tracer } from "@opentelemetry/api";
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from "@opentelemetry/sdk-metrics";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { otel, type OtelOptions } from "../src/index";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function harness() {
  const spans = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
  });
  const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const meterProvider = new MeterProvider({
    readers: [
      new PeriodicExportingMetricReader({
        exporter: metrics,
        exportIntervalMillis: 60_000,
      }),
    ],
  });
  const plugin = otel(
    { serviceName: "test" },
    {
      tracer: tracerProvider.getTracer("test"),
      meter: meterProvider.getMeter("test"),
    },
  );
  const sink = plugin.sinks?.[0];
  if (sink === undefined) throw new Error("expected an event sink");
  closers.push(async () => {
    await tracerProvider.shutdown();
    await meterProvider.shutdown();
  });
  return { sink, spans, metrics, meterProvider };
}

function runEvent(
  runID: string,
  event: FoundryEvent,
  extra: { workflowID?: string; stepID?: string } = {},
): SinkEvent {
  return { scope: "run", runID, ...extra, event };
}

function workflowEvent(event: WorkflowEvent): SinkEvent {
  return { scope: "workflow", event };
}

function usage(overrides: Partial<RunUsage> = {}): RunUsage {
  return {
    inputTokens: 10,
    outputTokens: 5,
    cost: 0.02,
    turns: 2,
    durationMs: 120,
    model: { providerID: "openai", modelID: "gpt-4o-mini" },
    ...overrides,
  };
}

function completed(runID: string, runUsage: RunUsage = usage()) {
  return {
    runID,
    sessionID: "session",
    output: "ok",
    status: "completed" as const,
    usage: runUsage,
  };
}

function metric(exporter: InMemoryMetricExporter, name: string): MetricData | undefined {
  for (const resource of exporter.getMetrics()) {
    for (const scope of resource.scopeMetrics) {
      const found = scope.metrics.find((entry) => entry.descriptor.name === name);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function sumPoints(exporter: InMemoryMetricExporter, name: string) {
  const found = metric(exporter, name);
  if (found === undefined || found.dataPointType !== DataPointType.SUM) {
    throw new Error(`expected a sum metric named ${name}`);
  }
  return found.dataPoints;
}

function histogramPoints(exporter: InMemoryMetricExporter, name: string) {
  const found = metric(exporter, name);
  if (found === undefined || found.dataPointType !== DataPointType.HISTOGRAM) {
    throw new Error(`expected a histogram metric named ${name}`);
  }
  return found.dataPoints;
}

const noopTracer = {} as Tracer;
const noopMeter = {
  createCounter: () => ({ add() {} }),
  createHistogram: () => ({ record() {} }),
} as unknown as Meter;

describe("otel options", () => {
  it("declares the event sink", () => {
    const plugin = otel({}, { tracer: noopTracer, meter: noopMeter });
    expect(plugin.id).toBe("atypica.opentelemetry");
    expect(plugin.apiVersion).toBe(1);
    expect(plugin.sinks?.map((sink) => sink.id)).toEqual(["otel"]);
  });

  it("accepts a base endpoint, headers and an interval", () => {
    expect(() =>
      otel(
        {
          endpoint: "http://collector:4318",
          serviceVersion: "1.0.0",
          headers: { authorization: "Bearer test" },
          exportIntervalMs: 1_000,
        },
        { tracer: noopTracer, meter: noopMeter },
      ),
    ).not.toThrow();
  });

  it("rejects invalid options", () => {
    for (const options of [
      { endpoint: "" },
      { endpoint: "not a url" },
      { endpoint: "ftp://collector:4318" },
      { tracesEndpoint: "ftp://collector:4318/v1/traces" },
      { metricsEndpoint: "http://collector:4318/v1/metrics?x=1" },
      { serviceName: "" },
      { serviceVersion: "" },
      { headers: { authorization: "" } },
      { headers: [] },
      { exportIntervalMs: 0 },
      { exportIntervalMs: 300_001 },
      { enabled: "yes" },
    ]) {
      expect(() => otel(options as OtelOptions), JSON.stringify(options)).toThrow(
        FoundryError,
      );
    }
  });

  it("is inert when disabled", () => {
    const startSpan = vi.fn();
    const tracer = { startSpan } as unknown as Tracer;
    const meter = {
      createCounter: vi.fn(),
      createHistogram: vi.fn(),
    } as unknown as Meter;
    const plugin = otel({ enabled: false }, { tracer, meter });
    const sink = plugin.sinks?.[0];
    if (sink === undefined) throw new Error("expected an event sink");

    sink.onEvent(
      runEvent("run", {
        type: "run.started",
        runID: "run",
        agentID: "agent",
        sessionID: "session",
      }),
    );

    expect(startSpan).not.toHaveBeenCalled();
    expect(meter.createCounter).not.toHaveBeenCalled();
  });

  it("does not let instrumentation errors escape the sink", async () => {
    const tracer = {
      startSpan() {
        throw new Error("instrumentation failed");
      },
    } as unknown as Tracer;
    const plugin = otel({}, { tracer, meter: noopMeter });
    const sink = plugin.sinks?.[0];
    if (sink === undefined) throw new Error("expected an event sink");

    expect(() =>
      sink.onEvent(
        runEvent("run", {
          type: "run.started",
          runID: "run",
          agentID: "agent",
          sessionID: "session",
        }),
      ),
    ).not.toThrow();
    await expect(sink.close?.()).resolves.toBeUndefined();
  });
});

describe("otel traces", () => {
  it("spans a completed run and records usage", async () => {
    const { sink, spans, metrics, meterProvider } = harness();

    sink.onEvent(
      runEvent("run-1", {
        type: "run.started",
        runID: "run-1",
        agentID: "agent",
        sessionID: "session",
      }),
    );
    sink.onEvent(
      runEvent("run-1", { type: "run.completed", result: completed("run-1") }),
    );

    const finished = spans.getFinishedSpans();
    expect(finished).toHaveLength(1);
    const span = finished[0]!;
    expect(span.name).toBe("foundry.run");
    expect(span.status.code).toBe(SpanStatusCode.OK);
    expect(span.attributes["gen_ai.agent.id"]).toBe("agent");
    expect(span.attributes["gen_ai.usage.input_tokens"]).toBe(10);
    expect(span.attributes["gen_ai.usage.output_tokens"]).toBe(5);
    expect(span.attributes["gen_ai.request.model"]).toBe("gpt-4o-mini");
    expect(span.attributes["foundry.cost"]).toBe(0.02);

    await meterProvider.forceFlush();
    const input = sumPoints(metrics, "foundry.tokens").find(
      (point) => point.attributes["gen_ai.token.type"] === "input",
    );
    expect(input?.value).toBe(10);
    expect(sumPoints(metrics, "foundry.cost")[0]?.value).toBe(0.02);
    expect(sumPoints(metrics, "foundry.turns")[0]?.value).toBe(2);
    expect(histogramPoints(metrics, "foundry.run.duration")[0]?.value.sum).toBe(120);
  });

  it("marks a failed run and counts the error", async () => {
    const { sink, spans, metrics, meterProvider } = harness();
    const error = new FoundryError({
      code: "BUDGET_EXCEEDED",
      message: "budget exceeded",
    });

    sink.onEvent(
      runEvent("run-1", {
        type: "run.started",
        runID: "run-1",
        agentID: "agent",
        sessionID: "session",
      }),
    );
    sink.onEvent(
      runEvent("run-1", { type: "run.failed", error, usage: usage() }),
    );

    const span = spans.getFinishedSpans()[0]!;
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.events.some((event) => event.name === "exception")).toBe(true);

    await meterProvider.forceFlush();
    const errors = sumPoints(metrics, "foundry.errors");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.attributes["error.type"]).toBe("BUDGET_EXCEEDED");
    expect(errors[0]?.attributes["foundry.scope"]).toBe("run");
  });

  it("records retry and fallback events on the run span", () => {
    const { sink, spans } = harness();
    const from = { providerID: "openai", modelID: "gpt-4o-mini" };
    const to = { providerID: "anthropic", modelID: "claude-sonnet-4" };
    const error = new FoundryError({ code: "MODEL_UNAVAILABLE", message: "down" });

    sink.onEvent(
      runEvent("run-1", {
        type: "run.started",
        runID: "run-1",
        agentID: "agent",
        sessionID: "session",
      }),
    );
    sink.onEvent(
      runEvent("run-1", {
        type: "run.retrying",
        runID: "run-1",
        attempt: 2,
        model: from,
        delayMs: 100,
        error,
      }),
    );
    sink.onEvent(
      runEvent("run-1", {
        type: "run.fallback",
        runID: "run-1",
        from,
        to,
        error,
      }),
    );
    sink.onEvent(
      runEvent("run-1", { type: "run.completed", result: completed("run-1") }),
    );

    const span = spans.getFinishedSpans()[0]!;
    expect(span.events.map((event) => event.name)).toEqual(
      expect.arrayContaining(["retry", "fallback"]),
    );
  });

  it("nests step and run spans under the workflow", () => {
    const { sink, spans } = harness();

    sink.onEvent(workflowEvent({ type: "workflow.started", workflowID: "wf", runID: "wf-run" }));
    sink.onEvent(
      workflowEvent({
        type: "step.started",
        workflowID: "wf",
        stepID: "step",
        agentID: "agent",
      }),
    );
    sink.onEvent(
      runEvent(
        "run-1",
        {
          type: "run.started",
          runID: "run-1",
          agentID: "agent",
          sessionID: "session",
        },
        { workflowID: "wf", stepID: "step" },
      ),
    );
    sink.onEvent(
      runEvent(
        "run-1",
        { type: "run.completed", result: completed("run-1") },
        { workflowID: "wf", stepID: "step" },
      ),
    );
    sink.onEvent(
      workflowEvent({
        type: "step.completed",
        workflowID: "wf",
        stepID: "step",
        artifact: { name: "out", value: "ok" },
      }),
    );
    sink.onEvent(
      workflowEvent({
        type: "workflow.completed",
        workflowID: "wf",
        result: {
          workflowID: "wf",
          status: "completed",
          artifacts: {},
          output: undefined,
          usage: usage({ model: undefined }),
        },
      }),
    );

    const finished = spans.getFinishedSpans();
    expect(finished).toHaveLength(3);
    const workflow = finished.find((span) => span.name === "foundry.workflow")!;
    const step = finished.find((span) => span.name === "foundry.step")!;
    const run = finished.find((span) => span.name === "foundry.run")!;
    expect(step.parentSpanContext?.spanId).toBe(workflow.spanContext().spanId);
    expect(run.parentSpanContext?.spanId).toBe(step.spanContext().spanId);
    expect(step.status.code).toBe(SpanStatusCode.OK);
    expect(workflow.status.code).toBe(SpanStatusCode.OK);
  });

  it("spans executor boot steps", async () => {
    const { sink, spans, metrics, meterProvider } = harness();

    sink.onEvent({
      scope: "executor",
      event: {
        type: "executor.step.started",
        executorID: "exec",
        step: "proxy",
      },
    });
    sink.onEvent({
      scope: "executor",
      event: {
        type: "executor.step.completed",
        executorID: "exec",
        step: "proxy",
        durationMs: 42,
      },
    });

    const span = spans.getFinishedSpans()[0]!;
    expect(span.name).toBe("foundry.executor.step");
    expect(span.attributes["foundry.executor.step"]).toBe("proxy");
    expect(span.attributes["foundry.duration_ms"]).toBe(42);

    await meterProvider.forceFlush();
    expect(histogramPoints(metrics, "foundry.executor.step.duration")[0]?.value.sum).toBe(42);
  });
});

describe("otel metrics", () => {
  it("counts tool calls and tool failures", async () => {
    const { sink, metrics, meterProvider } = harness();

    sink.onEvent(
      runEvent("run-1", {
        type: "run.started",
        runID: "run-1",
        agentID: "agent",
        sessionID: "session",
      }),
    );
    sink.onEvent(
      runEvent("run-1", { type: "tool.started", tool: "read", input: {} }),
    );
    sink.onEvent(
      runEvent("run-1", {
        type: "tool.completed",
        tool: "read",
        result: { content: "ok" },
      }),
    );
    sink.onEvent(
      runEvent("run-1", { type: "tool.started", tool: "shell", input: {} }),
    );
    sink.onEvent(
      runEvent("run-1", {
        type: "tool.failed",
        tool: "shell",
        error: new FoundryError({ code: "RUN_FAILED", message: "denied" }),
      }),
    );
    sink.onEvent(
      runEvent("run-1", { type: "run.completed", result: completed("run-1") }),
    );

    await meterProvider.forceFlush();
    const calls = sumPoints(metrics, "foundry.tool.calls");
    expect(calls.find((point) => point.attributes["gen_ai.tool.name"] === "read")?.value).toBe(1);
    expect(calls.find((point) => point.attributes["gen_ai.tool.name"] === "shell")?.value).toBe(1);
    const errors = sumPoints(metrics, "foundry.tool.errors");
    expect(errors[0]?.attributes["gen_ai.tool.name"]).toBe("shell");
    expect(errors[0]?.attributes["error.type"]).toBe("RUN_FAILED");
  });
});
