import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "../../../store/app-store";
import { performRedo, performUndo } from "../../../store/selectors";
import { ASSISTANT_TOOLS } from "./registry";
import { modelSnapshot, pastSteps, store, syntheticSlope } from "./test-helpers";
import { AssistantTurn, runTurn } from "./turn";
import type { AssistantTool, ToolCall } from "./types";

let n = 0;
const c = (name: string, input: unknown = {}): ToolCall => ({ id: `call-${++n}`, name, input });

beforeEach(() => syntheticSlope());

describe("the turn runner", () => {
  it("makes several edits one undo step, and redo brings them back", () => {
    const before = modelSnapshot();
    const r = runTurn([
      c("get_model"),
      c("edit_material", { action: "add", name: "Clay", model: { kind: "undrained", undrainedShearStrength: 30 } }),
      c("edit_exterior_boundary", { action: "move", index: 2, point: [21, 10] }),
      c("edit_loads", { kind: "distributed", action: "add", magnitude: 15, x1: 2, x2: 12 }),
      c("set_analysis_options", { slices: 40 }),
    ]);
    expect(r.details.every((d) => d.ok)).toBe(true);
    expect(r.changes).toEqual([
      'Added material "Clay" (Undrained).',
      "Moved point 3 of the exterior boundary from (20, 10) to (21, 10).",
      "Added a distributed load of 15 kPa from x 2 to 12 m.",
      expect.stringMatching(/^Changed the analysis option Slices from \d+ to 40\.$/),
    ]);
    expect(pastSteps()).toBe(1);
    expect(r.turn.undoable).toBe(true);
    const after = modelSnapshot();
    expect(after).not.toBe(before);

    performUndo();
    expect(modelSnapshot()).toBe(before);
    performRedo();
    expect(modelSnapshot()).toBe(after);
  });

  it("returns results in the provider's shape, one per call, in order", () => {
    const calls = [c("get_model"), c("edit_exterior_boundary", { action: "remove", index: 99 })];
    const r = runTurn(calls);
    expect(r.results.map((x) => x.id)).toEqual(calls.map((x) => x.id));
    expect(r.results[0].isError).toBeUndefined();
    expect(JSON.parse(r.results[0].content)).toMatchObject({ ok: true, changes: [] });
    expect(r.results[1].isError).toBe(true);
    expect(JSON.parse(r.results[1].content)).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it("answers an invalid input with its issues and leaves the model and the history unchanged", () => {
    const before = modelSnapshot();
    const r = runTurn([
      c("edit_material", { action: "update", id: store().materials[0].id, model: { frictionAngle: "steep" } }),
      c("set_analysis_options", { slices: 3 }),
      c("edit_interior_boundaries", { action: "add", points: [[0, 0]] }),
    ]);
    expect(r.details.map((d) => d.ok)).toEqual([false, false, false]);
    for (const d of r.details) expect(d.inputIssues?.length).toBeGreaterThan(0);
    expect(r.changes).toEqual([]);
    expect(modelSnapshot()).toBe(before);
    expect(pastSteps()).toBe(0);
    expect(r.turn.undoable).toBe(false);
  });

  it("keeps the valid edits of a turn when one call is turned down", () => {
    const r = runTurn([c("set_analysis_options", { slices: 3 }), c("set_analysis_options", { slices: 45 })]);
    expect(r.details.map((d) => d.ok)).toEqual([false, true]);
    expect(store().options.slices).toBe(45);
    expect(pastSteps()).toBe(1);
  });

  it("joins the rounds of one turn into one undo step", () => {
    const before = modelSnapshot();
    const turn = new AssistantTurn();
    turn.run([c("edit_loads", { kind: "line", action: "add", magnitude: 30, x: 8 })]);
    turn.run([c("edit_loads", { kind: "line", action: "update", id: store().lineLoads[0].id, magnitude: 35 })]);
    turn.run([c("validate_model")]);
    expect(pastSteps()).toBe(1);
    expect(turn.undoable).toBe(true);
    expect(turn.changes).toEqual(["Added a line load of 30 kN/m at x 8 m.", "Changed line load 1: P (kN/m) from 30 to 35."]);
    performUndo();
    expect(modelSnapshot()).toBe(before);
  });

  it("keeps a user's edit between two rounds as a step of its own", () => {
    const turn = new AssistantTurn();
    turn.run([c("set_analysis_options", { slices: 40 })]);
    store().setOptions({ iterations: 2000 });
    turn.run([c("set_analysis_options", { slices: 50 })]);
    expect(pastSteps()).toBe(3);
    // One Undo no longer takes back the whole turn, so the turn does not offer it.
    expect(turn.inSeveralSteps).toBe(true);
    expect(turn.undoable).toBe(false);
    performUndo();
    expect(store().options).toMatchObject({ slices: 40, iterations: 2000 });
  });

  it("knows when an undo took its changes back, and not when the history was only cleared", () => {
    const turn = new AssistantTurn();
    turn.run([c("set_analysis_options", { slices: 40 })]);
    expect(turn.inSeveralSteps).toBe(false);
    const past = () => useAppStore.temporal.getState().pastStates;
    expect(turn.leftHistoryBy(past(), false)).toBe(false);
    performUndo();
    expect(turn.leftHistoryBy(past(), true)).toBe(true);
    // told once
    expect(turn.leftHistoryBy(past(), true)).toBe(false);

    const cleared = new AssistantTurn();
    cleared.run([c("set_analysis_options", { slices: 45 })]);
    useAppStore.temporal.getState().clear();
    expect(cleared.leftHistoryBy(past(), false)).toBe(false);
    // a later undo of something else is not this turn's
    store().setOptions({ iterations: 2000 });
    performUndo();
    expect(cleared.leftHistoryBy(past(), true)).toBe(false);
  });

  it("knows when a redo brought its changes back, and its step is the one Undo takes back again", () => {
    const history = () => useAppStore.temporal.getState();
    const turn = new AssistantTurn();
    turn.run([c("set_analysis_options", { slices: 40 })]);
    const before = 30;
    expect(turn.undoable).toBe(true);
    expect(turn.takenBack).toBe(false);

    performUndo();
    expect(turn.historyChanged(history(), true)).toBe("undone");
    expect(turn.takenBack).toBe(true);
    expect(turn.undoable).toBe(false);
    // (another change of the history that is no redo)
    expect(turn.historyChanged(history(), false)).toBe(null);

    performRedo();
    expect(turn.historyChanged(history(), false)).toBe("redone");
    expect(store().options.slices).toBe(40);
    expect(turn.takenBack).toBe(false);
    expect(turn.undoable).toBe(true);
    // told once
    expect(turn.historyChanged(history(), false)).toBe(null);

    performUndo();
    expect(store().options.slices).toBe(before);
    expect(turn.historyChanged(history(), true)).toBe("undone");

    // An edit after the undo drops the redo list: the changes are not back.
    store().setOptions({ slices: 40 });
    expect(turn.historyChanged(history(), false)).toBe(null);
    expect(turn.takenBack).toBe(true);
    expect(turn.undoable).toBe(false);
  });

  it("goes on after a tool that throws, and what it had changed is in the turn's undo step", () => {
    const failing: AssistantTool = {
      name: "fail_halfway",
      description: "Test only.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      mutates: true,
      run: (_input, s) => {
        s.getState().setOptions({ slices: 41 });
        throw new Error("boom");
      },
    };
    const before = modelSnapshot();
    const turn = new AssistantTurn([...ASSISTANT_TOOLS, failing]);
    const r = turn.run([c("fail_halfway"), c("set_analysis_options", { iterations: 1234 })]);
    expect(r.details.map((d) => d.ok)).toEqual([false, true]);
    expect(r.results[0].isError).toBe(true);
    expect(r.details[0].error).toMatch(/^The tool failed: boom/);
    expect(store().options).toMatchObject({ slices: 41, iterations: 1234 });
    // The half-made change is listed, and one Undo takes back the whole round.
    expect(turn.changes).toEqual(["A change failed before it was complete (fail_halfway); a part of it can be in the model.", expect.stringContaining("1234")]);
    expect(pastSteps()).toBe(1);
    expect(turn.undoable).toBe(true);
    performUndo();
    expect(modelSnapshot()).toBe(before);
  });

  it("keeps a step for what a round changed before it failed outside a tool", () => {
    const asking: AssistantTool = {
      name: "ask_badly",
      description: "Test only.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      mutates: false,
      confirm: true,
      confirmation: () => {
        throw new Error("no question");
      },
      run: () => ({ ok: true, changes: [] }),
    };
    const before = modelSnapshot();
    const turn = new AssistantTurn([...ASSISTANT_TOOLS, asking]);
    expect(() => turn.run([c("set_analysis_options", { slices: 41 }), c("ask_badly")])).toThrow("no question");
    expect(store().options.slices).toBe(41);
    expect(pastSteps()).toBe(1);
    expect(turn.hasStep).toBe(true);
    expect(turn.undoable).toBe(true);
    expect(turn.changes).toEqual([expect.stringContaining("Slices")]);
    performUndo();
    expect(modelSnapshot()).toBe(before);
  });

  it("refuses a round after another model became active, changing nothing", () => {
    const turn = new AssistantTurn();
    turn.run([c("set_analysis_options", { slices: 40 })]);
    store().addModel("Model B");
    const b = modelSnapshot();
    const r = turn.run([c("set_analysis_options", { slices: 60 })]);
    expect(r.details[0].ok).toBe(false);
    expect(r.results[0].isError).toBe(true);
    expect(modelSnapshot()).toBe(b);
    expect(pastSteps()).toBe(0);
  });

  it("does not let Undo write one model into another when a tool switches models", () => {
    // No tool switches models; this one stands in for one that would.
    const switching: AssistantTool = {
      name: "switch_model",
      description: "Test only.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      mutates: true,
      run: (_input, s) => {
        s.getState().setOptions({ slices: 41 });
        s.getState().addModel("Model B");
        return { ok: true, changes: ["Switched."] };
      },
    };
    const turn = new AssistantTurn([...ASSISTANT_TOOLS, switching]);
    const r = turn.run([c("switch_model"), c("set_analysis_options", { slices: 55 })]);
    expect(r.details[1]).toMatchObject({ ok: false });
    const b = modelSnapshot();
    expect(useAppStore.temporal.getState().pastStates).toEqual([]);
    performUndo();
    expect(modelSnapshot()).toBe(b);
  });

  describe("unlocking with the user's approval", () => {
    function lockedBoundary(): string {
      store().addMaterialBoundary([[0, 0], [60, -2]]);
      const id = store().materialBoundaries[0].id;
      store().setObjectLocked({ type: "boundary", id }, true);
      useAppStore.temporal.getState().clear();
      return id;
    }
    const unlock = (id: string) => c("unlock", { objects: [{ kind: "interior_boundary", id }], reason: "To lower the clay layer." });

    it("sets an unlock aside, runs the other calls, and unlocks once approved in the turn's undo step", () => {
      const id = lockedBoundary();
      const before = modelSnapshot();
      const turn = new AssistantTurn();
      const call = unlock(id);
      const r = turn.run([c("set_analysis_options", { slices: 45 }), call, c("validate_model")]);
      expect(r.results.map((x) => x.id)).not.toContain(call.id);
      expect(r.results).toHaveLength(2);
      expect(r.pending).toEqual([
        { id: call.id, tool: "unlock", question: "Unlock Material boundary 1?", objects: ["Material boundary 1"], reason: "To lower the clay layer." },
      ]);
      expect(turn.pending).toHaveLength(1);
      expect(store().locks.boundaries).toEqual([id]);

      const answer = turn.resolve(call.id, true);
      expect(answer.results).toEqual([expect.objectContaining({ id: call.id })]);
      expect(answer.results[0].isError).toBeUndefined();
      expect(answer.changes).toEqual(["Unlocked Material boundary 1."]);
      expect(store().locks.boundaries).toBeUndefined();
      expect(turn.pending).toEqual([]);
      expect(pastSteps()).toBe(1);
      expect(turn.changes).toEqual([expect.stringContaining("Slices"), "Unlocked Material boundary 1."]);

      performUndo();
      expect(modelSnapshot()).toBe(before);
      expect(store().locks.boundaries).toEqual([id]);
    });

    it("answers a declined unlock and changes nothing", () => {
      const id = lockedBoundary();
      const before = modelSnapshot();
      const turn = new AssistantTurn();
      const call = unlock(id);
      expect(turn.run([call]).pending).toHaveLength(1);
      const answer = turn.resolve(call.id, false);
      expect(answer.results[0].isError).toBe(true);
      expect(JSON.parse(answer.results[0].content).error).toMatch(/^The user declined: Unlock Material boundary 1\? Nothing was changed/);
      expect(modelSnapshot()).toBe(before);
      expect(pastSteps()).toBe(0);
      expect(() => turn.resolve(call.id, true)).toThrow();
    });

    it("lets a refused edit be made again after an approved unlock, all one undo step", () => {
      const id = lockedBoundary();
      const before = modelSnapshot();
      const turn = new AssistantTurn();
      const edit = () => c("edit_interior_boundaries", { action: "update", id, points: [[0, -1], [60, -3]] });
      const first = turn.run([c("set_analysis_options", { slices: 35 }), edit(), unlock(id)]);
      expect(first.details.map((d) => d.ok)).toEqual([true, false]);
      expect(first.details[1].error).toMatch(/Material boundary 1 is locked, so this change was not made\. Ask the user to unlock it with the unlock tool/);
      expect(pastSteps()).toBe(1);
      turn.resolve(first.pending[0].id, true);
      const again = turn.run([edit()]);
      expect(again.details[0].ok).toBe(true);
      expect(store().materialBoundaries[0].coordinates).toEqual([[0, -1], [60, -3]]);
      expect(pastSteps()).toBe(1);
      expect(turn.undoable).toBe(true);
      performUndo();
      expect(modelSnapshot()).toBe(before);
      expect(store().locks.boundaries).toEqual([id]);
    });

    it("runs nothing of a round whose calls share an id, so a yes cannot be taken for another call", () => {
      const id = lockedBoundary();
      const before = modelSnapshot();
      const turn = new AssistantTurn();
      const shared = "call-shared";
      const r = turn.run([
        { id: shared, name: "set_analysis_options", input: { slices: 45 } },
        { id: shared, name: "unlock", input: { objects: [{ kind: "interior_boundary", id }], reason: "x" } },
      ]);
      expect(r.pending).toEqual([]);
      expect(r.details.map((d) => d.ok)).toEqual([false, false]);
      expect(r.details[0].error).toMatch(/the same id/);
      expect(modelSnapshot()).toBe(before);
      expect(pastSteps()).toBe(0);
    });

    it("refuses a round that uses the id of a question still waiting", () => {
      const id = lockedBoundary();
      const turn = new AssistantTurn();
      const call = unlock(id);
      expect(turn.run([call]).pending).toHaveLength(1);
      const before = modelSnapshot();
      const r = turn.run([{ id: call.id, name: "set_analysis_options", input: { slices: 45 } }]);
      expect(r.details[0].ok).toBe(false);
      expect(modelSnapshot()).toBe(before);
      // The question still waits, and still unlocks what it named.
      expect(turn.pending).toHaveLength(1);
      expect(turn.resolve(call.id, true).changes).toEqual(["Unlocked Material boundary 1."]);
    });

    it("does not act on a yes when the model changed while the question waited", () => {
      const id = lockedBoundary();
      const turn = new AssistantTurn();
      const call = unlock(id);
      expect(turn.run([call]).pending[0].question).toBe("Unlock Material boundary 1?");
      // The user removes the boundary before answering: the yes named an object that is gone.
      store().setObjectLocked({ type: "boundary", id }, false);
      store().removeMaterialBoundary(id);
      const before = modelSnapshot();
      const answer = turn.resolve(call.id, true);
      expect(answer.results[0].isError).toBe(true);
      expect(JSON.parse(answer.results[0].content).error).toMatch(/changed while the question waited/);
      expect(answer.changes).toEqual([]);
      expect(modelSnapshot()).toBe(before);
    });

    it("answers at once an unlock of objects that are not locked", () => {
      const r = runTurn([c("unlock", { objects: [{ kind: "exterior_boundary" }], reason: "x" })]);
      expect(r.pending).toEqual([]);
      expect(r.details[0].ok).toBe(false);
    });
  });
});
