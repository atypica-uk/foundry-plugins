import {
  SpanStatusCode,
  context,
  trace,
  type Attributes,
  type Counter,
  type Histogram,
  type Meter,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type {
  ConcreteModel,
  EventSink,
  RunUsage,
  SinkEvent,
  WorkflowEvent,
} from "@atypica/foundry";

interface ActiveSpan {
  span: Span;
  started: number;
}

interface Instruments {
  tokens: Counter;
  cost: Counter;
  turns: Counter;
  toolCalls: Counter;
  toolErrors: Counter;
  errors: Counter;
  runDuration: Histogram;
  stepDuration: Histogram;
  workflowDuration: Histogram;
  executorDuration: Histogram;
}

interface State {
  runs: Map<string, ActiveSpan>;
  workflows: Map<string, ActiveSpan[]>;
  steps: Map<string, ActiveSpan>;
  stepByID: Map<string, Span>;
  verifies: Map<string, ActiveSpan>;
  commands: Map<string, ActiveSpan>;
  executors: Map<string, ActiveSpan>;
}

type RunEvent = Extract<SinkEvent, { scope: "run" }>;

const SCOPE_RUN = "run";
const SCOPE_WORKFLOW = "workflow";
const SCOPE_STEP = "step";
const SCOPE_VERIFY = "verify";
const SCOPE_COMMAND = "command";
const SCOPE_EXECUTOR = "executor";
const SCOPE_FOREACH = "forEach";

function modelAttributes(model: ConcreteModel | undefined): Attributes {
  if (model === undefined) return {};
  return {
    "gen_ai.provider.name": model.providerID,
    "gen_ai.request.model": model.modelID,
  };
}

function usageAttributes(usage: RunUsage): Attributes {
  return modelAttributes(usage.model);
}

function createInstruments(meter: Meter): Instruments {
  return {
    tokens: meter.createCounter("foundry.tokens", {
      description: "Tokens used by Foundry runs",
      unit: "{token}",
    }),
    cost: meter.createCounter("foundry.cost", {
      description: "Model cost of Foundry runs",
      unit: "USD",
    }),
    turns: meter.createCounter("foundry.turns", {
      description: "Model turns used by Foundry runs",
      unit: "{turn}",
    }),
    toolCalls: meter.createCounter("foundry.tool.calls", {
      description: "Tool calls made by agents",
      unit: "{call}",
    }),
    toolErrors: meter.createCounter("foundry.tool.errors", {
      description: "Tool calls that failed",
      unit: "{error}",
    }),
    errors: meter.createCounter("foundry.errors", {
      description: "Terminal Foundry errors",
      unit: "{error}",
    }),
    runDuration: meter.createHistogram("foundry.run.duration", {
      description: "Run duration",
      unit: "ms",
    }),
    stepDuration: meter.createHistogram("foundry.step.duration", {
      description: "Workflow step duration",
      unit: "ms",
    }),
    workflowDuration: meter.createHistogram("foundry.workflow.duration", {
      description: "Workflow duration",
      unit: "ms",
    }),
    executorDuration: meter.createHistogram("foundry.executor.step.duration", {
      description: "Isolated executor boot step duration",
      unit: "ms",
    }),
  };
}

function createState(): State {
  return {
    runs: new Map(),
    workflows: new Map(),
    steps: new Map(),
    stepByID: new Map(),
    verifies: new Map(),
    commands: new Map(),
    executors: new Map(),
  };
}

function keyOf(
  workflowID: string,
  id: string,
  fields: {
    loopID?: string;
    iteration?: number;
    parallelID?: string;
    forEachID?: string;
    itemIndex?: number;
  },
): string {
  return [
    workflowID,
    id,
    fields.loopID ?? "",
    fields.iteration ?? "",
    fields.parallelID ?? "",
    fields.forEachID ?? "",
    fields.itemIndex ?? "",
  ].join("\u0000");
}

function workflowKey(workflowID: string, id: string): string {
  return `${workflowID}\u0000${id}`;
}

function currentWorkflow(state: State, workflowID: string): Span | undefined {
  return state.workflows.get(workflowID)?.at(-1)?.span;
}

function popWorkflow(state: State, workflowID: string): ActiveSpan | undefined {
  const list = state.workflows.get(workflowID);
  const entry = list?.pop();
  if (list !== undefined && list.length === 0) state.workflows.delete(workflowID);
  return entry;
}

function parentContext(span: Span | undefined) {
  return span === undefined ? context.active() : trace.setSpan(context.active(), span);
}

function addTokens(
  instruments: Instruments,
  usage: RunUsage,
  attributes: Attributes,
): void {
  const add = (type: string, value: number | undefined) => {
    if (value !== undefined && value > 0) {
      instruments.tokens.add(value, { ...attributes, "gen_ai.token.type": type });
    }
  };
  add("input", usage.inputTokens);
  add("output", usage.outputTokens);
  add("reasoning", usage.reasoningTokens);
  add("cache_read", usage.cacheReadTokens);
  add("cache_write", usage.cacheWriteTokens);
}

function applyUsage(span: Span, usage: RunUsage): void {
  span.setAttribute("gen_ai.usage.input_tokens", usage.inputTokens);
  span.setAttribute("gen_ai.usage.output_tokens", usage.outputTokens);
  if (usage.reasoningTokens !== undefined) {
    span.setAttribute("gen_ai.usage.reasoning_tokens", usage.reasoningTokens);
  }
  if (usage.cacheReadTokens !== undefined) {
    span.setAttribute("gen_ai.usage.cache_read_tokens", usage.cacheReadTokens);
  }
  if (usage.cacheWriteTokens !== undefined) {
    span.setAttribute("gen_ai.usage.cache_write_tokens", usage.cacheWriteTokens);
  }
  if (usage.totalTokens !== undefined) {
    span.setAttribute("gen_ai.usage.total_tokens", usage.totalTokens);
  }
  span.setAttribute("foundry.cost", usage.cost);
  if (usage.turns !== undefined) span.setAttribute("foundry.turns", usage.turns);
  if (usage.durationMs !== undefined) {
    span.setAttribute("foundry.duration_ms", usage.durationMs);
  }
  for (const [key, value] of Object.entries(modelAttributes(usage.model))) {
    span.setAttribute(key, value);
  }
}

function recordUsage(
  instruments: Instruments,
  usage: RunUsage | undefined,
  scope: "run" | "workflow",
  measuredMs: number | undefined,
): void {
  if (usage === undefined) return;
  const attributes = usageAttributes(usage);
  addTokens(instruments, usage, attributes);
  if (usage.cost > 0) instruments.cost.add(usage.cost, attributes);
  if (usage.turns !== undefined && usage.turns > 0) {
    instruments.turns.add(usage.turns, attributes);
  }
  const duration = usage.durationMs ?? measuredMs;
  if (duration !== undefined) {
    if (scope === "run") instruments.runDuration.record(duration, attributes);
    else instruments.workflowDuration.record(duration);
  }
}

function recordError(
  instruments: Instruments,
  scope: string,
  code: string,
): void {
  instruments.errors.add(1, { "error.type": code, "foundry.scope": scope });
}

function runAttributes(runID: string): Attributes {
  return {
    "gen_ai.operation.name": "invoke_agent",
    "foundry.run.id": runID,
  };
}

function stepAttributes(event: {
  workflowID: string;
  stepID: string;
  agentID?: string;
  loopID?: string;
  iteration?: number;
  parallelID?: string;
  forEachID?: string;
  itemIndex?: number;
}): Attributes {
  const attributes: Attributes = {
    "foundry.workflow.id": event.workflowID,
    "foundry.step.id": event.stepID,
    "gen_ai.operation.name": "workflow_step",
  };
  if (event.agentID !== undefined) attributes["gen_ai.agent.id"] = event.agentID;
  if (event.loopID !== undefined) attributes["foundry.loop.id"] = event.loopID;
  if (event.iteration !== undefined) attributes["foundry.loop.iteration"] = event.iteration;
  if (event.parallelID !== undefined) attributes["foundry.parallel.id"] = event.parallelID;
  if (event.forEachID !== undefined) attributes["foundry.foreach.id"] = event.forEachID;
  if (event.itemIndex !== undefined) attributes["foundry.foreach.item"] = event.itemIndex;
  return attributes;
}

function startSpan(
  tracer: Tracer,
  name: string,
  attributes: Attributes,
  parent: Span | undefined,
): Span {
  return tracer.startSpan(name, { attributes }, parentContext(parent));
}

/** Builds the event sink that maps Foundry events to OTLP traces and metrics. */
export function createSink(
  tracer: Tracer,
  meter: Meter,
  shutdown?: () => Promise<void>,
): EventSink {
  const instruments = createInstruments(meter);
  const state = createState();

  function handleRun(event: RunEvent): void {
    const payload = event.event;
    switch (payload.type) {
      case "run.started": {
        const parent =
          event.workflowID !== undefined && event.stepID !== undefined
            ? (state.stepByID.get(workflowKey(event.workflowID, event.stepID)) ??
              currentWorkflow(state, event.workflowID))
            : undefined;
        const attributes = runAttributes(payload.runID);
        attributes["gen_ai.agent.id"] = payload.agentID;
        attributes["foundry.session.id"] = payload.sessionID;
        if (event.workflowID !== undefined) {
          attributes["foundry.workflow.id"] = event.workflowID;
        }
        if (event.stepID !== undefined) attributes["foundry.step.id"] = event.stepID;
        const span = startSpan(tracer, "foundry.run", attributes, parent);
        state.runs.set(payload.runID, { span, started: Date.now() });
        break;
      }
      case "run.completed": {
        const active = state.runs.get(payload.result.runID);
        if (active === undefined) break;
        const usage = payload.result.usage;
        if (usage !== undefined) applyUsage(active.span, usage);
        active.span.setAttribute("foundry.run.status", payload.result.status);
        if (payload.result.status === "failed") {
          const error = payload.result.error;
          if (error !== undefined) {
            active.span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
            active.span.recordException(error);
            recordError(instruments, SCOPE_RUN, error.code);
          } else {
            active.span.setStatus({ code: SpanStatusCode.ERROR });
          }
        } else if (payload.result.status === "aborted") {
          active.span.setAttribute("foundry.run.aborted", true);
        } else {
          active.span.setStatus({ code: SpanStatusCode.OK });
        }
        recordUsage(instruments, usage, SCOPE_RUN, Date.now() - active.started);
        active.span.end();
        state.runs.delete(payload.result.runID);
        break;
      }
      case "run.failed": {
        const active = state.runs.get(event.runID);
        if (active === undefined) break;
        if (payload.usage !== undefined) applyUsage(active.span, payload.usage);
        active.span.setStatus({ code: SpanStatusCode.ERROR, message: payload.error.message });
        active.span.recordException(payload.error);
        active.span.setAttribute("foundry.run.status", "failed");
        recordError(instruments, SCOPE_RUN, payload.error.code);
        recordUsage(instruments, payload.usage, SCOPE_RUN, Date.now() - active.started);
        active.span.end();
        state.runs.delete(event.runID);
        break;
      }
      case "run.retrying": {
        state.runs.get(event.runID)?.span.addEvent("retry", {
          "foundry.attempt": payload.attempt,
          "foundry.retry.delay_ms": payload.delayMs,
          "error.type": payload.error.code,
          ...modelAttributes(payload.model),
        });
        break;
      }
      case "run.fallback": {
        state.runs.get(event.runID)?.span.addEvent("fallback", {
          "foundry.model.from": `${payload.from.providerID}/${payload.from.modelID}`,
          "foundry.model.to": `${payload.to.providerID}/${payload.to.modelID}`,
          "error.type": payload.error.code,
        });
        break;
      }
      case "run.wrapUp": {
        state.runs.get(event.runID)?.span.addEvent("budget_wrap_up", {
          "foundry.budget.dimension": payload.dimension,
        });
        break;
      }
      case "run.repair": {
        state.runs.get(event.runID)?.span.addEvent("output_repair", {
          "foundry.repair.attempt": payload.attempt,
          "foundry.repair.max": payload.maxRepairs,
        });
        break;
      }
      case "tool.started": {
        state.runs.get(event.runID)?.span.addEvent("tool.started", {
          "gen_ai.tool.name": payload.tool,
        });
        instruments.toolCalls.add(1, { "gen_ai.tool.name": payload.tool });
        break;
      }
      case "tool.completed": {
        state.runs.get(event.runID)?.span.addEvent("tool.completed", {
          "gen_ai.tool.name": payload.tool,
          "foundry.tool.is_error": payload.result.isError === true,
        });
        break;
      }
      case "tool.failed": {
        state.runs.get(event.runID)?.span.addEvent("tool.failed", {
          "gen_ai.tool.name": payload.tool,
          "error.type": payload.error.code,
        });
        instruments.toolErrors.add(1, {
          "gen_ai.tool.name": payload.tool,
          "error.type": payload.error.code,
        });
        break;
      }
      case "text.delta":
        break;
    }
  }

  function handleWorkflowEvent(payload: WorkflowEvent): void {
    switch (payload.type) {
      case "workflow.started": {
        const span = startSpan(
          tracer,
          "foundry.workflow",
          {
            "gen_ai.operation.name": "workflow",
            "foundry.workflow.id": payload.workflowID,
            "foundry.run.id": payload.runID,
          },
          undefined,
        );
        const list = state.workflows.get(payload.workflowID) ?? [];
        list.push({ span, started: Date.now() });
        state.workflows.set(payload.workflowID, list);
        break;
      }
      case "workflow.completed": {
        const active = popWorkflow(state, payload.result.workflowID);
        if (active === undefined) break;
        active.span.setAttribute("foundry.workflow.status", payload.result.status);
        if (payload.result.usage !== undefined) applyUsage(active.span, payload.result.usage);
        if (payload.result.status === "aborted") {
          active.span.setAttribute("foundry.workflow.aborted", true);
        } else {
          active.span.setStatus({ code: SpanStatusCode.OK });
        }
        recordUsage(
          instruments,
          payload.result.usage,
          SCOPE_WORKFLOW,
          Date.now() - active.started,
        );
        active.span.end();
        break;
      }
      case "workflow.failed": {
        const active = popWorkflow(state, payload.workflowID);
        if (active === undefined) break;
        active.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: payload.error.message,
        });
        active.span.recordException(payload.error);
        active.span.setAttribute("foundry.workflow.status", "failed");
        recordError(instruments, SCOPE_WORKFLOW, payload.error.code);
        instruments.workflowDuration.record(Date.now() - active.started);
        active.span.end();
        break;
      }
      case "step.started": {
        const parent = currentWorkflow(state, payload.workflowID);
        const span = startSpan(
          tracer,
          "foundry.step",
          stepAttributes(payload),
          parent,
        );
        state.steps.set(keyOf(payload.workflowID, payload.stepID, payload), {
          span,
          started: Date.now(),
        });
        state.stepByID.set(
          workflowKey(payload.workflowID, payload.stepID),
          span,
        );
        break;
      }
      case "step.completed": {
        const key = keyOf(payload.workflowID, payload.stepID, payload);
        const active = state.steps.get(key);
        if (active === undefined) break;
        active.span.setAttribute("foundry.step.status", "completed");
        active.span.addEvent("artifact", {
          "foundry.artifact.name": payload.artifact.name,
        });
        instruments.stepDuration.record(Date.now() - active.started);
        active.span.setStatus({ code: SpanStatusCode.OK });
        active.span.end();
        state.steps.delete(key);
        if (
          state.stepByID.get(workflowKey(payload.workflowID, payload.stepID)) ===
          active.span
        ) {
          state.stepByID.delete(workflowKey(payload.workflowID, payload.stepID));
        }
        break;
      }
      case "step.failed": {
        const key = keyOf(payload.workflowID, payload.stepID, payload);
        const active = state.steps.get(key);
        if (active === undefined) break;
        active.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: payload.error.message,
        });
        active.span.recordException(payload.error);
        active.span.setAttribute("foundry.step.status", "failed");
        instruments.stepDuration.record(Date.now() - active.started);
        recordError(instruments, SCOPE_STEP, payload.error.code);
        active.span.end();
        state.steps.delete(key);
        if (
          state.stepByID.get(workflowKey(payload.workflowID, payload.stepID)) ===
          active.span
        ) {
          state.stepByID.delete(workflowKey(payload.workflowID, payload.stepID));
        }
        break;
      }
      case "step.skipped": {
        const key = keyOf(payload.workflowID, payload.stepID, payload);
        const active = state.steps.get(key);
        if (active === undefined) break;
        active.span.setAttribute("foundry.step.status", "skipped");
        active.span.end();
        state.steps.delete(key);
        if (
          state.stepByID.get(workflowKey(payload.workflowID, payload.stepID)) ===
          active.span
        ) {
          state.stepByID.delete(workflowKey(payload.workflowID, payload.stepID));
        }
        break;
      }
      case "artifact.captured": {
        state.steps
          .get(keyOf(payload.workflowID, payload.stepID, payload))
          ?.span.addEvent("artifact.captured", {
            "foundry.artifact.name": payload.artifact.name,
          });
        break;
      }
      case "step.event":
        break;
      case "verify.started": {
        const parent = currentWorkflow(state, payload.workflowID);
        const span = startSpan(
          tracer,
          "foundry.verify",
          {
            "gen_ai.operation.name": "verify_findings",
            "foundry.workflow.id": payload.workflowID,
            "foundry.verify.id": payload.verifyID,
            "foundry.verify.mode": payload.mode,
            "foundry.verify.findings": payload.findings,
          },
          parent,
        );
        state.verifies.set(
          keyOf(payload.workflowID, payload.verifyID, payload),
          { span, started: Date.now() },
        );
        break;
      }
      case "verify.finding.completed": {
        state.verifies
          .get(keyOf(payload.workflowID, payload.verifyID, payload))
          ?.span.addEvent("verify.finding.completed", {
            "foundry.verify.index": payload.index,
            "foundry.verify.verdict": payload.verdict,
          });
        break;
      }
      case "verify.completed": {
        const key = keyOf(payload.workflowID, payload.verifyID, payload);
        const active = state.verifies.get(key);
        if (active === undefined) break;
        active.span.setStatus({ code: SpanStatusCode.OK });
        active.span.end();
        state.verifies.delete(key);
        break;
      }
      case "verify.failed": {
        const key = keyOf(payload.workflowID, payload.verifyID, payload);
        const active = state.verifies.get(key);
        if (active === undefined) break;
        active.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: payload.error.message,
        });
        active.span.recordException(payload.error);
        recordError(instruments, SCOPE_VERIFY, payload.error.code);
        active.span.end();
        state.verifies.delete(key);
        break;
      }
      case "verify.skipped": {
        const key = keyOf(payload.workflowID, payload.verifyID, payload);
        const active = state.verifies.get(key);
        if (active === undefined) break;
        active.span.setAttribute("foundry.verify.skipped", true);
        active.span.end();
        state.verifies.delete(key);
        break;
      }
      case "command.started": {
        const parent = currentWorkflow(state, payload.workflowID);
        const span = startSpan(
          tracer,
          "foundry.command",
          {
            "gen_ai.operation.name": "run_command",
            "foundry.workflow.id": payload.workflowID,
            "foundry.command.id": payload.commandID,
          },
          parent,
        );
        state.commands.set(
          keyOf(payload.workflowID, payload.commandID, payload),
          { span, started: Date.now() },
        );
        break;
      }
      case "command.completed": {
        const key = keyOf(payload.workflowID, payload.commandID, payload);
        const active = state.commands.get(key);
        if (active === undefined) break;
        active.span.addEvent("command.completed", {
          "foundry.artifact.name": payload.artifact.name,
          "foundry.command.failed": payload.failed,
        });
        if (payload.failed) {
          active.span.setStatus({ code: SpanStatusCode.ERROR });
          recordError(instruments, SCOPE_COMMAND, "COMMAND_FAILED");
        } else {
          active.span.setStatus({ code: SpanStatusCode.OK });
        }
        active.span.end();
        state.commands.delete(key);
        break;
      }
      case "command.failed": {
        const key = keyOf(payload.workflowID, payload.commandID, payload);
        const active = state.commands.get(key);
        if (active === undefined) break;
        active.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: payload.error.message,
        });
        active.span.recordException(payload.error);
        recordError(instruments, SCOPE_COMMAND, payload.error.code);
        active.span.end();
        state.commands.delete(key);
        break;
      }
      case "command.skipped": {
        const key = keyOf(payload.workflowID, payload.commandID, payload);
        const active = state.commands.get(key);
        if (active === undefined) break;
        active.span.setAttribute("foundry.command.skipped", true);
        active.span.end();
        state.commands.delete(key);
        break;
      }
      case "forEach.started": {
        currentWorkflow(state, payload.workflowID)?.addEvent("forEach.started", {
          "foundry.foreach.id": payload.forEachID,
          "foundry.foreach.items": payload.items,
        });
        break;
      }
      case "forEach.item.started": {
        currentWorkflow(state, payload.workflowID)?.addEvent("forEach.item.started", {
          "foundry.foreach.id": payload.forEachID,
          "foundry.foreach.index": payload.index,
          "foundry.foreach.total": payload.total,
        });
        break;
      }
      case "forEach.item.completed": {
        currentWorkflow(state, payload.workflowID)?.addEvent("forEach.item.completed", {
          "foundry.foreach.id": payload.forEachID,
          "foundry.foreach.index": payload.index,
          "foundry.foreach.artifacts": payload.artifacts,
        });
        break;
      }
      case "forEach.item.failed": {
        currentWorkflow(state, payload.workflowID)?.addEvent("forEach.item.failed", {
          "foundry.foreach.id": payload.forEachID,
          "foundry.foreach.index": payload.index,
          "error.type": payload.error.code,
        });
        break;
      }
      case "forEach.completed": {
        currentWorkflow(state, payload.workflowID)?.addEvent("forEach.completed", {
          "foundry.foreach.id": payload.forEachID,
          "foundry.foreach.items": payload.items,
          "foundry.foreach.failed": payload.failed,
        });
        break;
      }
      case "forEach.failed": {
        currentWorkflow(state, payload.workflowID)?.addEvent("forEach.failed", {
          "foundry.foreach.id": payload.forEachID,
          "error.type": payload.error.code,
        });
        recordError(instruments, SCOPE_FOREACH, payload.error.code);
        break;
      }
      case "loop.started":
      case "loop.iteration":
      case "loop.completed":
      case "parallel.started":
      case "parallel.completed": {
        currentWorkflow(state, payload.workflowID)?.addEvent(payload.type, {
          ...(("loopID" in payload && payload.loopID !== undefined)
            ? { "foundry.loop.id": payload.loopID }
            : {}),
          ...(("iteration" in payload && payload.iteration !== undefined)
            ? { "foundry.loop.iteration": payload.iteration }
            : {}),
          ...(("converged" in payload && payload.converged !== undefined)
            ? { "foundry.loop.converged": payload.converged }
            : {}),
          ...(("parallelID" in payload && payload.parallelID !== undefined)
            ? { "foundry.parallel.id": payload.parallelID }
            : {}),
          ...(("branches" in payload && payload.branches !== undefined)
            ? { "foundry.parallel.branches": payload.branches }
            : {}),
          ...(("failed" in payload && payload.failed !== undefined)
            ? { "foundry.parallel.failed": payload.failed }
            : {}),
        });
        break;
      }
    }
  }

  function handleExecutor(
    payload: Extract<SinkEvent, { scope: "executor" }>["event"],
  ): void {
    const key = workflowKey(payload.executorID, payload.step);
    switch (payload.type) {
      case "executor.step.started": {
        const span = startSpan(
          tracer,
          "foundry.executor.step",
          {
            "gen_ai.operation.name": "executor_step",
            "foundry.executor.id": payload.executorID,
            "foundry.executor.step": payload.step,
          },
          undefined,
        );
        state.executors.set(key, { span, started: Date.now() });
        break;
      }
      case "executor.step.completed": {
        const active = state.executors.get(key);
        if (active === undefined) break;
        active.span.setAttribute("foundry.duration_ms", payload.durationMs);
        active.span.setStatus({ code: SpanStatusCode.OK });
        instruments.executorDuration.record(payload.durationMs, {
          "foundry.executor.step": payload.step,
        });
        active.span.end();
        state.executors.delete(key);
        break;
      }
      case "executor.step.failed": {
        const active = state.executors.get(key);
        if (active === undefined) break;
        active.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: payload.error.message,
        });
        active.span.recordException(payload.error);
        active.span.setAttribute("foundry.duration_ms", payload.durationMs);
        instruments.executorDuration.record(payload.durationMs, {
          "foundry.executor.step": payload.step,
        });
        recordError(instruments, SCOPE_EXECUTOR, payload.error.code);
        active.span.end();
        state.executors.delete(key);
        break;
      }
    }
  }

  const sink: EventSink = {
    id: "otel",
    onEvent(event) {
      try {
        if (event.scope === "run") handleRun(event);
        else if (event.scope === "workflow") handleWorkflowEvent(event.event);
        else handleExecutor(event.event);
      } catch {
        // OTel must never affect a run; export errors stay inside the SDK.
      }
    },
  };
  if (shutdown !== undefined) sink.close = shutdown;
  return sink;
}
