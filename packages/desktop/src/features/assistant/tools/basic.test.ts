import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASIC_TOOLS, compactModelDescription } from "./basic";
import { installEngineWorker } from "./engine-worker";
import { callToolAsync, toolDefinitions, toolSet } from "./registry";
import { validateInput } from "./schema";
import { modelSnapshot, quickSearch, store, syntheticSlope } from "./test-helpers";
import { useAppStore } from "../../../store/app-store";

const TESTED = new Set<string>();
const tool = (name: string) => {
  TESTED.add(name);
  return name;
};

const basic = (name: string, input: unknown = {}) => callToolAsync(name, input, useAppStore, { signal: new AbortController().signal }, BASIC_TOOLS);

function addWaterLine() {
  store().addPiezoLine([
    [0, 6],
    [30, 3],
    [60, -1],
  ]);
  useAppStore.temporal.getState().clear();
}

let worker: ReturnType<typeof installEngineWorker>;
beforeEach(() => {
  syntheticSlope();
  addWaterLine();
  quickSearch();
  worker = installEngineWorker();
});
afterEach(() => {
  store().cancelAnalysis();
  worker.restore();
});

describe("the basic tool set", () => {
  it("has six tools with short descriptions and inputs written for strict mode", () => {
    expect(toolSet({ basic: true, sendSheetImage: false })).toBe(BASIC_TOOLS);
    expect(BASIC_TOOLS).toHaveLength(6);
    const defs = toolDefinitions(BASIC_TOOLS);
    for (const d of defs) {
      expect(d.strict).toBe(true);
      expect(d.description.length).toBeLessThan(500);
      expect(d.inputSchema.additionalProperties).toBe(false);
      expect([...(d.inputSchema.required ?? [])].sort()).toEqual(Object.keys(d.inputSchema.properties ?? {}).sort());
    }
    // All of it far smaller than the full set's schemas.
    expect(JSON.stringify(defs).length).toBeLessThan(JSON.stringify(toolDefinitions()).length / 4);
    // The full set is not strict.
    expect(toolDefinitions().some((d) => d.strict)).toBe(false);
  });

  it("describes the model in a few lines, with the names and ids the tools take", () => {
    const text = compactModelDescription(store());
    expect(text.split("\n").length).toBeLessThan(15);
    for (const m of store().materials) expect(text).toContain(`"${m.name}" (id ${m.id})`);
    expect(text).toContain("(0, 6) (30, 3) (60, -1)");
    expect(text).toMatch(/method Morgenstern-Price, 30 slices, partial factors off/);
  });
});

describe(tool("describe_model"), () => {
  it("returns the compact description", async () => {
    const r = await basic("describe_model");
    expect(r.data).toEqual({ model: compactModelDescription(store()) });
  });
});

describe(tool("set_material"), () => {
  it("sets a field of a material named by its name, through edit_material", async () => {
    const m = store().materials[0];
    const field = "cohesion" in m.model ? "cohesion" : "unitWeight";
    const r = await basic("set_material", { material: m.name.toUpperCase(), property: field, value: 7 });
    expect(r.ok).toBe(true);
    expect((store().materials[0].model as unknown as Record<string, number>)[field]).toBe(7);
    expect(r.changes).toHaveLength(1);
  });

  it("turns down an unknown material and a field its model does not have", async () => {
    const before = modelSnapshot();
    expect((await basic("set_material", { material: "Nothing", property: "cohesion", value: 1 })).error).toMatch(/There is no material "Nothing"/);
    store().updateMaterial(store().materials[0].id, { model: { kind: "undrained", unitWeight: 18, undrainedShearStrength: 20 } as never });
    useAppStore.temporal.getState().clear();
    const after = modelSnapshot();
    expect((await basic("set_material", { material: store().materials[0].id, property: "frictionAngle", value: 30 })).ok).toBe(false);
    expect(modelSnapshot()).toBe(after);
    expect(after).not.toBe(before);
  });
});

describe(tool("set_water_line"), () => {
  it("lowers the main line by a shift, or replaces its points", async () => {
    const r = await basic("set_water_line", { line: null, shift: -1, points: null });
    expect(r.ok).toBe(true);
    expect(store().piezometricLine.lines[0].coordinates).toEqual([
      [0, 5],
      [30, 2],
      [60, -2],
    ]);
    await basic("set_water_line", { line: store().piezometricLine.lines[0].name, shift: null, points: [[0, 4], [60, 0]] });
    expect(store().piezometricLine.lines[0].coordinates).toEqual([[0, 4], [60, 0]]);
  });

  it("takes either a shift or points", async () => {
    expect((await basic("set_water_line", { line: null, shift: 1, points: [[0, 1], [60, 1]] })).ok).toBe(false);
    expect((await basic("set_water_line", { line: null, shift: null })).ok).toBe(false);
  });

  it("leaves a locked line alone", async () => {
    store().setObjectLocked({ type: "waterLine", id: store().piezometricLine.lines[0].id }, true);
    const before = modelSnapshot();
    expect((await basic("set_water_line", { line: null, shift: -1, points: null })).ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
  });
});

describe(tool("set_options"), () => {
  it("changes the method and the slices, listing each change", async () => {
    const r = await basic("set_options", { method: "Bishop", slices: 40 });
    expect(r.changes).toEqual(["Changed the analysis option Method from Morgenstern-Price to Bishop.", "Changed the analysis option Slices from 30 to 40."]);
    expect((await basic("set_options", { method: null, slices: null })).changes).toEqual([]);
    expect(validateInput(BASIC_TOOLS[3].inputSchema, { method: "Spencer", slices: null })).toHaveLength(1);
  });
});

describe(tool("run_analysis"), () => {
  it("is the full set's tool", async () => {
    const r = await basic("run_analysis");
    expect(r.ok).toBe(true);
    expect(store().runState).toBe("done");
  });
});

describe(tool("get_results"), () => {
  it("is the full set's tool", async () => {
    await basic("run_analysis");
    expect((await basic("get_results")).data).toMatchObject({ minF: store().result!.minFOS });
  });
});

describe("coverage", () => {
  it("tests every basic tool", () => {
    expect([...TESTED].sort()).toEqual(BASIC_TOOLS.map((t) => t.name).sort());
  });
});
