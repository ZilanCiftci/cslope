import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./app-store";
import { performRedo, performUndo } from "./selectors";

describe("undo history across models", () => {
  beforeEach(() => {
    useAppStore.getState().newProject();
    useAppStore.temporal.getState().clear();
  });

  it("does not let Undo write the previous model into a newly added model", () => {
    const store = useAppStore.getState();
    const modelA = store.activeModelId;
    const [x, y] = store.coordinates[1];
    store.setCoordinate(1, [x, y + 42]);
    const editedA = useAppStore.getState().coordinates;

    store.addModel("Model B");
    const s1 = useAppStore.getState();
    const modelB = s1.activeModelId;
    const coordsB = s1.coordinates;
    expect(modelB).not.toBe(modelA);

    performUndo();

    const s2 = useAppStore.getState();
    expect(s2.activeModelId).toBe(modelB);
    expect(s2.coordinates).toEqual(coordsB);
    s2.switchModel(modelA);
    expect(useAppStore.getState().coordinates).toEqual(editedA);
  });

  it("still undoes edits made within one model", () => {
    const store = useAppStore.getState();
    const before = store.coordinates;
    const [x, y] = before[1];
    store.setCoordinate(1, [x + 3, y]);
    performUndo();
    expect(useAppStore.getState().coordinates).toEqual(before);
  });

  it("takes an edit as a step, and not the cursor, a pan of the sheet or an edit that changes nothing", () => {
    const steps = () => useAppStore.temporal.getState().pastStates.length;
    const store = useAppStore.getState();
    const before = store.coordinates;
    const [x, y] = before[1];

    store.setCursorWorld([1, 2]);
    store.setCursorWorld([3, 4]);
    expect(steps()).toBe(0);
    const { paperFrame } = useAppStore.getState().resultViewSettings;
    store.setResultViewSettings({ paperFrame: { ...paperFrame, offsetX: 25 } });
    expect(steps()).toBe(0);
    // Other objects with the same contents are still told by their contents.
    useAppStore.setState({ coordinates: structuredClone(before) });
    expect(steps()).toBe(0);

    store.setCoordinate(1, [x + 3, y]);
    expect(steps()).toBe(1);
    const edited = useAppStore.getState().coordinates;
    store.setCursorWorld([5, 6]);
    expect(steps()).toBe(1);

    performUndo();
    expect(useAppStore.getState().coordinates).toEqual(before);
    // Moving the cursor after Undo does not take Redo away.
    store.setCursorWorld([7, 8]);
    performRedo();
    expect(useAppStore.getState().coordinates).toEqual(edited);
  });
});
