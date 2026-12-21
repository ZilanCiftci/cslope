/**
 * The analysis and its result: `run_analysis` runs the active model as Run
 * does (in the analysis workers) and waits for the outcome; `get_results`
 * reads the result the app holds. Both answer with the engine's summary of
 * the result, and the panel shows F from the app's own result, never from
 * the model's text (DECISIONS.md, AI assistant).
 */
import { summarizeResult, type AnalysisResult } from "@cslope/engine";
import { useAppStore } from "../../../store/app-store";
import { isResultOutOfDate } from "../../../store/out-of-date";
import type { AppState } from "../../../store/types";
import { defineTool, reject } from "./model-view";
import type { ToolDisplay, ToolOutcome, ToolStore } from "./types";

/** The summary a model gets: what the result means, as the app's report states it. */
export function resultSummary(result: AnalysisResult, state: AppState) {
  const { engineBuild: _build, ...summary } = summarizeResult(result, state.options);
  void _build;
  return {
    ...summary,
    // The governing F as the app shows it (Min F), with what it is.
    minF: result.minFOS,
    ...(isResultOutOfDate(result) ? { outOfDate: true } : {}),
    ...(result.femError ? { femError: result.femError } : {}),
  };
}

/** F as the panel shows it: read from the app's result. */
export function resultDisplay(state: AppState): ToolDisplay | undefined {
  if (state.runState === "done" && state.result) {
    return { kind: "result", fos: state.result.minFOS, method: state.result.method, designValues: !!state.options.partialFactors };
  }
  if (state.runState === "error" && state.errorMessage) return { kind: "analysis-error", message: state.errorMessage };
  return undefined;
}

/** Resolves once the active model's run has ended (done, failed or cancelled), or the signal aborts. */
function runEnded(signal: AbortSignal): Promise<"ended" | "aborted"> {
  return new Promise((resolve) => {
    if (useAppStore.getState().runState !== "running") return resolve("ended");
    let unsubscribe = () => {};
    const onAbort = () => {
      unsubscribe();
      resolve("aborted");
    };
    unsubscribe = useAppStore.subscribe((s) => {
      if (s.runState === "running") return;
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
      resolve("ended");
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const runAnalysisTool = defineTool<Record<string, never>>({
  name: "run_analysis",
  description:
    "Runs the analysis of the active model with its current options (as the Run button does: the app shows the result view) and waits for it. Returns " +
    "the summary of the result: `minF` and `fosText` (F, or the over-design factor on design values), the method, the " +
    "critical surface, the warnings and the surfaces without a solution; or the error of the run, which says what to " +
    "check. Run it after edits when the user asks for a result. State F only as this answer or get_results gives it.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  mutates: false,
  waits: true,
  run: async (_input, store: ToolStore, { signal }): Promise<ToolOutcome> => {
    const before = store.getState();
    if (before.runAll?.running) return reject("Run all is going on; wait until it has ended, then run the analysis.");
    const modelId = before.activeModelId;
    // As Run does: the run, and the result view, where the user sees it.
    before.runAnalysis();
    store.getState().setMode("result");
    const ended = await runEnded(signal);
    const s = store.getState();
    if (ended === "aborted") {
      if (s.runState === "running" && s.activeModelId === modelId) s.cancelAnalysis();
      return reject("The user stopped the analysis; there is no result.");
    }
    if (s.activeModelId !== modelId) return reject("Another model became active while the analysis ran.");
    if (s.runState === "error") {
      return { ...reject(`The analysis failed: ${s.errorMessage ?? "no reason was given."}`), display: resultDisplay(s) };
    }
    if (s.runState !== "done" || !s.result) {
      return reject("The analysis was stopped or its input changed while it ran; there is no result. Run it again if the user still wants one.");
    }
    return { ok: true, data: resultSummary(s.result, s), changes: [], display: resultDisplay(s) };
  },
});

export const getResultsTool = defineTool<Record<string, never>>({
  name: "get_results",
  description:
    "Returns the summary of the active model's current result, as run_analysis does (`outOfDate` when it was computed " +
    "for other input); an error when there is none, or the model was changed since (then run_analysis).",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  mutates: false,
  run: (_input, store) => {
    const s = store.getState();
    if (s.runState === "running") return reject("The analysis is running; call run_analysis to wait for its result.");
    if (s.runState === "error") return reject(`The last analysis failed: ${s.errorMessage ?? "no reason was given."}`);
    if (!s.result) return reject("There is no result: the model was not analyzed, or it changed since. Call run_analysis.");
    return { ok: true, data: resultSummary(s.result, s), changes: [] };
  },
});
