/**
 * Tests only: analysis workers that run the engine in the test itself, so
 * the store's Run (and the assistant's run_analysis) gives a real result
 * without Web Workers. One thread; a run answers on the next task, as a
 * worker would. `fail` makes the next runs fail with that message; `hold`
 * keeps them running (no answer) until they are cancelled.
 */
import { runAnalysis, type AnalysisResult, type SlopeDefinition, type AnalysisOptions } from "@cslope/engine";
import { setAnalysisThreads, stopIdleWorkers } from "../../../store/analysis-workers";

interface Request {
  type: string;
  id?: string;
  slope?: SlopeDefinition;
  options?: AnalysisOptions;
}

export function installEngineWorker() {
  const original = globalThis.Worker;
  const control = { fail: null as string | null, hold: false, runs: 0 };
  class EngineWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    postMessage(request: Request) {
      if (request.type !== "run-analysis") return;
      control.runs++;
      const failure = control.fail;
      if (control.hold) return;
      setTimeout(() => {
        if (failure) {
          this.onmessage?.({ data: { type: "analysis-error", id: request.id, error: failure } } as MessageEvent);
          return;
        }
        let result: AnalysisResult;
        try {
          result = runAnalysis(request.slope!, request.options!);
        } catch (err) {
          this.onmessage?.({ data: { type: "analysis-error", id: request.id, error: String(err) } } as MessageEvent);
          return;
        }
        this.onmessage?.({ data: { type: "analysis-complete", id: request.id, result } } as MessageEvent);
      }, 0);
    }
    terminate() {}
  }
  Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: EngineWorker });
  setAnalysisThreads(1);
  return {
    control,
    restore: () => {
      stopIdleWorkers();
      setAnalysisThreads(null);
      Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: original });
    },
  };
}
