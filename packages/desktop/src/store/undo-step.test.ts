import { beforeEach, describe, expect, it } from "vitest";
import { undoableState, useAppStore } from "./app-store";
import { performUndo } from "./selectors";
import { asOneUndoStep } from "./undo-step";

const store = () => useAppStore.getState();
const history = () => useAppStore.temporal.getState();
const snapshot = () => JSON.stringify(undoableState(store()));

describe("asOneUndoStep", () => {
  beforeEach(() => {
    store().newProject();
    history().clear();
  });

  it("makes several changes one step that Undo takes back", () => {
    const before = snapshot();
    const result = asOneUndoStep(() => {
      store().setOptions({ slices: 41 });
      store().setOptions({ iterations: 1234 });
      return "done";
    });
    expect(result).toBe("done");
    expect(history().pastStates).toHaveLength(1);
    performUndo();
    expect(snapshot()).toBe(before);
  });

  it("makes no step when nothing changed", () => {
    asOneUndoStep(() => store().setOptions({ slices: store().options.slices }));
    expect(history().pastStates).toHaveLength(0);
  });

  it("keeps what a change that threw had changed as a step, and records again afterwards", () => {
    const before = snapshot();
    expect(() =>
      asOneUndoStep(() => {
        store().setOptions({ slices: 41 });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store().options.slices).toBe(41);
    expect(history().isTracking).toBe(true);
    expect(history().pastStates).toHaveLength(1);
    performUndo();
    expect(snapshot()).toBe(before);
    // The next edit is a step of its own.
    store().setOptions({ slices: 42 });
    expect(history().pastStates).toHaveLength(1);
  });

  it("makes no step for a change that threw before it changed anything", () => {
    expect(() =>
      asOneUndoStep(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(history().pastStates).toHaveLength(0);
    expect(history().isTracking).toBe(true);
  });
});
