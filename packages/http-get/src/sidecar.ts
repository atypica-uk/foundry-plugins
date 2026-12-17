import {
  normalizeHttpGetOptions,
  runHttpGetHandler,
  type HttpGetHandlerResult,
} from "./handler.js";

interface HttpGetSidecarContext {
  fetch: typeof globalThis.fetch;
  signal: AbortSignal;
  progress: (status: string) => void;
  options?: unknown;
  runID: string;
  sessionID: string;
  agentID: string;
  callID: string;
}

/** Sidecar worker entrypoint for the first-party http_get brokered tool. */
export async function run(
  input: unknown,
  context: HttpGetSidecarContext,
): Promise<HttpGetHandlerResult> {
  const options = normalizeHttpGetOptions(context.options ?? {});
  return runHttpGetHandler(input, options, {
    fetch: context.fetch,
    httpsOnly: true,
    signal: context.signal,
    progress: context.progress,
    runID: context.runID,
    sessionID: context.sessionID,
    agentID: context.agentID,
    callID: context.callID,
  });
}
