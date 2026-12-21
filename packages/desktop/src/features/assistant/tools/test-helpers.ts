/** Shared by the tools' tests: a synthetic model and calls on the app's store. */
import { useAppStore } from "../../../store/app-store";
import { undoableState } from "../../../store/app-store";
import { callTool, callToolAsync } from "./registry";
import type { ToolCallResult } from "./types";

export const store = () => useAppStore.getState();

/** A new project (the starter model, synthetic) with an empty undo history. */
export function freshModel(): void {
  store().newProject();
  useAppStore.temporal.getState().clear();
}

/** A synthetic slope: 0..60 m wide, ground from 10 m at the left to 0 m at the right. */
export function syntheticSlope(): void {
  freshModel();
  store().setCoordinates([
    [0, -10],
    [0, 10],
    [20, 10],
    [40, 0],
    [60, 0],
    [60, -10],
  ]);
  useAppStore.temporal.getState().clear();
}

export function call(name: string, input: unknown = {}): ToolCallResult {
  return callTool(name, input, useAppStore);
}

/** The model data the undo history keeps, as JSON (to compare before and after). */
export function modelSnapshot(): string {
  return JSON.stringify(undoableState(store()));
}

export function pastSteps(): number {
  return useAppStore.temporal.getState().pastStates.length;
}

/** A call of any tool, awaited (a tool that waits runs only so); `confirmed` as the turn runner passes it. */
export function callAsync(name: string, input: unknown = {}, confirmed = false, signal = new AbortController().signal): Promise<ToolCallResult> {
  return callToolAsync(name, input, useAppStore, { signal }, undefined, confirmed);
}

/** A quick search (500 trial surfaces), so a test's run takes little time; the undo history stays empty. */
export function quickSearch(): void {
  store().setOptions({ iterations: 500, refinedIterations: 0 });
  useAppStore.temporal.getState().clear();
}
