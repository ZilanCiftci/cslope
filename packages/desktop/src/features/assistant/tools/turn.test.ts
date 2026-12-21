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
    performUndo();
    expect(store().options).toMatchObject({ slices: 40, iterations: 2000 });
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
});
