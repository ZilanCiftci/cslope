import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../../store/app-store";
import { ASSISTANT_TOOLS, toolDefinitions } from "./registry";
import { OPTION_LABELS } from "./options";
import { validateInput } from "./schema";
import { call, callAsync, freshModel, modelSnapshot, pastSteps, quickSearch, store, syntheticSlope } from "./test-helpers";
import { installEngineWorker } from "./engine-worker";
import { callTool, callToolAsync, toolSet } from "./registry";
import { paperPngDataUrl } from "../../export/paper-png";
import { renderVectorPdf } from "../../pdf/pdf-export";
import { runTurn } from "./turn";
import type { AssistantTool } from "./types";

// The sheet is drawn by the result view's canvas, and the PDF saved as a
// download; neither exists in a test, so both are stand-ins here.
const sheet = vi.hoisted(() => ({ png: null as string | null, saved: [] as string[], framesUntilDrawn: 0 }));
vi.mock("../../export/paper-png", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../export/paper-png")>()),
  paperPngDataUrl: vi.fn(() => sheet.png),
  // (whether the result view has drawn the sheet: after `framesUntilDrawn` more looks)
  paperIsDrawn: vi.fn(() => sheet.framesUntilDrawn-- <= 0),
}));
vi.mock("../../pdf/pdf-export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../pdf/pdf-export")>();
  return {
    ...actual,
    renderVectorPdf: vi.fn((data: Parameters<typeof actual.renderVectorPdf>[0]) => {
      if (!data.result) throw new actual.PdfNoResultError();
      return { save: (name: string) => sheet.saved.push(name) };
    }),
  };
});

/** The tools this file tests, each in its own describe block. */
const TESTED = new Set<string>();
const tool = (name: string) => {
  TESTED.add(name);
  return name;
};

beforeEach(() => syntheticSlope());

describe("the registry", () => {
  it("has unique names, a description and a schema the check accepts for every tool", () => {
    const names = ASSISTANT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of ASSISTANT_TOOLS) {
      expect(t.name).toMatch(/^[a-z_]+$/);
      expect(t.description.length).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe("object");
      expect(() => validateInput(t.inputSchema, {})).not.toThrow();
    }
  });

  it("gives the tools in the provider's shape", () => {
    const defs = toolDefinitions();
    expect(defs.map((d) => d.name)).toEqual(ASSISTANT_TOOLS.map((t) => t.name));
    for (const d of defs) expect(Object.keys(d).sort()).toEqual(["description", "inputSchema", "name"]);
  });

  it("turns down an unknown tool and an input that does not match the schema, changing nothing", () => {
    const before = modelSnapshot();
    expect(call("no_such_tool").ok).toBe(false);
    const r = call("edit_exterior_boundary", { action: "move", index: "two", point: [1, 2], extra: true });
    expect(r.ok).toBe(false);
    expect(r.inputIssues?.map((i) => i.path)).toEqual(["/index", "/extra"]);
    expect(r.validation).toBeUndefined();
    expect(modelSnapshot()).toBe(before);
  });
});

describe("a tool that throws", () => {
  const failing = (change: boolean): AssistantTool => ({
    name: "fail",
    description: "Test only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutates: true,
    run: (_input, s) => {
      if (change) s.getState().setOptions({ slices: 41 });
      throw new Error("boom");
    },
  });

  it("is answered as a failed call, as a tool that waits is", () => {
    const r = callTool("fail", {}, useAppStore, [failing(false)]);
    expect(r).toEqual({ tool: "fail", ok: false, error: "The tool failed: boom", changes: [] });
  });

  it("says so in the changes when it had changed the model before it failed", () => {
    const r = callTool("fail", {}, useAppStore, [failing(true)]);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("The tool failed: boom It had changed the model before it failed: read the model again.");
    expect(r.changes).toEqual(["A change failed before it was complete (fail); a part of it can be in the model."]);
    expect(store().options.slices).toBe(41);
  });
});

describe(tool("get_model"), () => {
  it("returns the definition, the options, the search limits and the ids", () => {
    const r = call("get_model");
    expect(r.ok).toBe(true);
    const data = r.data as {
      definition: { coordinates: [number, number][]; materials: { name: string }[] };
      options: unknown;
      searchLimits: unknown;
      ids: { materials: { id: string; name: string }[] };
    };
    expect(data.definition.coordinates).toEqual(store().coordinates);
    expect(data.options).toEqual(store().options);
    expect(data.searchLimits).toEqual(store().analysisLimits);
    expect(data.ids.materials).toEqual(store().materials.map((m) => ({ id: m.id, name: m.name })));
    expect(data.definition.materials.map((m) => m.name)).toEqual(store().materials.map((m) => m.name));
    expect(r.changes).toEqual([]);
  });

  it("lists the interior boundaries in the definition's order", () => {
    call("edit_interior_boundaries", { action: "add", points: [[0, 0], [60, -5]] });
    call("edit_interior_boundaries", { action: "add", points: [[30, -2], [35, -4], [30, -6], [30, -2]] });
    const data = call("get_model").data as { definition: { materialBoundaries: { coordinates: unknown }[] }; ids: { interiorBoundaries: { id: string }[] } };
    data.ids.interiorBoundaries.forEach(({ id }, i) => {
      expect(store().materialBoundaries.find((b) => b.id === id)!.coordinates).toEqual(data.definition.materialBoundaries[i].coordinates);
    });
  });
});

describe(tool("validate_model"), () => {
  it("returns no issues for a valid model and the engine's issues for an invalid one", () => {
    expect((call("validate_model").data as { issues: unknown[] }).issues).toEqual([]);
    store().addMaterialBoundary([[10, 0], [11, 0]]);
    const issues = (call("validate_model").data as { issues: { path: string; severity: string }[] }).issues;
    expect(issues.length).toBeGreaterThan(0);
  });
});

describe(tool("edit_exterior_boundary"), () => {
  it("moves a point, and an interior boundary point on it moves along", () => {
    store().addMaterialBoundary([[0, 0], [60, 0]]);
    const r = call("edit_exterior_boundary", { action: "move", index: 2, point: [22, 10] });
    expect(r.ok).toBe(true);
    expect(r.changes).toEqual(["Moved point 3 of the exterior boundary from (20, 10) to (22, 10)."]);
    expect(store().coordinates[2]).toEqual([22, 10]);
    expect(Array.isArray(r.validation)).toBe(true);
  });

  it("replaces, inserts and removes points", () => {
    const outline: [number, number][] = [[0, -5], [0, 5], [30, 5], [30, -5]];
    expect(call("edit_exterior_boundary", { action: "set", points: outline }).changes).toEqual(["Replaced the exterior boundary with 4 points."]);
    expect(store().coordinates).toEqual(outline);
    call("edit_exterior_boundary", { action: "insert", index: 2, point: [15, 6] });
    expect(store().coordinates[2]).toEqual([15, 6]);
    const r = call("edit_exterior_boundary", { action: "remove", index: 2 });
    expect(r.changes).toEqual(["Removed point 3 (15, 6) of the exterior boundary."]);
    expect(store().coordinates).toEqual(outline);
  });

  it("turns down an index out of range and keeps at least three points", () => {
    const before = modelSnapshot();
    expect(call("edit_exterior_boundary", { action: "move", index: 6, point: [0, 0] }).ok).toBe(false);
    expect(call("edit_exterior_boundary", { action: "move", index: 1 }).ok).toBe(false);
    expect(call("edit_exterior_boundary", { action: "set", points: [[0, 0], [1, 1]] }).ok).toBe(false);
    call("edit_exterior_boundary", { action: "set", points: [[0, 0], [10, 0], [0, 10]] });
    const three = modelSnapshot();
    expect(call("edit_exterior_boundary", { action: "remove", index: 0 }).ok).toBe(false);
    expect(modelSnapshot()).toBe(three);
    expect(three).not.toBe(before);
  });
});

describe(tool("edit_material"), () => {
  it("adds a material with a model and returns its id", () => {
    const r = call("edit_material", { action: "add", name: "Clay", model: { kind: "undrained", unitWeight: 17, undrainedShearStrength: 25 } });
    expect(r.ok).toBe(true);
    expect(r.changes).toEqual(['Added material "Clay" (Undrained).']);
    const id = (r.data as { id: string }).id;
    const m = store().materials.find((x) => x.id === id)!;
    expect(m.name).toBe("Clay");
    expect(m.model).toMatchObject({ kind: "undrained", unitWeight: 17, undrainedShearStrength: 25 });
  });

  it("changes a name and fields of the model, and switches the kind", () => {
    const id = store().materials[0].id;
    const oldName = store().materials[0].name;
    const r = call("edit_material", { action: "update", id, name: "Sand", model: { cohesion: 0, frictionAngle: 34 } });
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toContain(`Changed material "${oldName}": name from "${oldName}" to "Sand"`);
    expect(r.changes[0]).toContain("friction angle from");
    expect(store().materials[0].model).toMatchObject({ kind: "mohr-coulomb", cohesion: 0, frictionAngle: 34 });
    const k = call("edit_material", { action: "update", id, model: { kind: "undrained", undrainedShearStrength: 40 } });
    expect(k.changes[0]).toContain("model from Mohr-Coulomb to Undrained");
    expect(store().materials[0].model).toMatchObject({ kind: "undrained", undrainedShearStrength: 40 });
  });

  it("turns down a model the engine rejects and changes nothing", () => {
    const id = store().materials[0].id;
    const before = modelSnapshot();
    const r = call("edit_material", { action: "update", id, model: { frictionAngle: -5, bogus: 1 } });
    expect(r.ok).toBe(false);
    expect(r.inputIssues?.some((i) => i.path === "/model/bogus")).toBe(true);
    const a = call("edit_material", { action: "add", model: { kind: "undrained", undrainedShearStrength: "a lot" } });
    expect(a.ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
    expect(pastSteps()).toBe(0);
  });

  it("removes a material but keeps the last one", () => {
    const first = store().materials[0];
    const id = (call("edit_material", { action: "add", name: "Fill" }).data as { id: string }).id;
    expect(call("edit_material", { action: "remove", id }).changes).toEqual(['Removed material "Fill".']);
    expect(store().materials.map((m) => m.id)).toEqual([first.id]);
    const r = call("edit_material", { action: "remove", id: first.id });
    expect(r.ok).toBe(false);
    expect(store().materials).toHaveLength(1);
    expect(call("edit_material", { action: "update", id: "nope", name: "X" }).ok).toBe(false);
  });
});

describe("the bounds of the analysis options", () => {
  it("refuse a tolerance and iterations a project file does not hold", () => {
    const before = modelSnapshot();
    for (const bad of [{ tolerance: 0.5 }, { tolerance: 1e-6 }, { maxIterations: 5 }, { maxIterations: 1001 }]) {
      const r = call("set_analysis_options", bad);
      expect(r, JSON.stringify(bad)).toMatchObject({ ok: false, inputIssues: [{ path: `/${Object.keys(bad)[0]}` }] });
    }
    expect(modelSnapshot()).toBe(before);
    expect(call("set_analysis_options", { tolerance: 0.1, maxIterations: 6 }).ok).toBe(true);
  });
});

describe("a name", () => {
  it("is trimmed, and refused when blank or with control characters", () => {
    for (const [name, input] of [
      ["edit_material", { action: "add" }],
      ["edit_piezometric_lines", { action: "add", points: [[0, 5], [50, 5]] }],
      ["duplicate_model", {}],
    ] as const) {
      const before = JSON.stringify([store().materials, store().piezometricLine, store().models.length]);
      for (const bad of [" ", "\t", "Clay\nSand", "Clay\u0000"]) expect(call(name, { ...input, name: bad }), `${name} ${JSON.stringify(bad)}`).toMatchObject({ ok: false, inputIssues: [{ path: "/name" }] });
      expect(JSON.stringify([store().materials, store().piezometricLine, store().models.length])).toBe(before);
      expect(call(name, { ...input, name: "  Stiff clay " }).changes?.join()).toContain('"Stiff clay"');
    }
  });
});

describe("the parameter expressions of a material", () => {
  const first = () => store().materials[0];
  const model = () => first().model as unknown as { cohesion: number; frictionAngle: number };
  beforeEach(() => {
    store().updateMaterial(first().id, { modelExpressions: { cohesion: "c0", frictionAngle: "phi0" } });
    useAppStore.temporal.getState().clear();
  });

  it("keeps the expression of a field given with the value it has, and names the one a new value replaces", () => {
    const { cohesion, frictionAngle } = model();
    const r = call("edit_material", { action: "update", id: first().id, model: { cohesion, frictionAngle: frictionAngle + 1 } });
    expect(r.changes).toEqual([`Changed material "${first().name}": friction angle from ${frictionAngle} to ${frictionAngle + 1} (replacing the expression "phi0").`]);
    expect(first().modelExpressions).toEqual({ cohesion: "c0" });
  });

  it("changes nothing, and makes no undo step, when every value given is the one it has", () => {
    const before = modelSnapshot();
    const { cohesion, frictionAngle } = model();
    const r = runTurn([{ id: "c1", name: "edit_material", input: { action: "update", id: first().id, model: { cohesion, frictionAngle } } }]);
    expect(r.details[0]).toMatchObject({ ok: true, changes: [] });
    expect(modelSnapshot()).toBe(before);
    expect(pastSteps()).toBe(0);
  });

  it("says that a new kind of model replaces the expressions", () => {
    const r = call("edit_material", { action: "update", id: first().id, model: { kind: "undrained", undrainedShearStrength: 40 } });
    expect(r.changes[0]).toContain("model from Mohr-Coulomb to Undrained (replacing its expressions)");
    expect(first().modelExpressions).toEqual({});
  });
});

describe(tool("edit_interior_boundaries"), () => {
  it("adds, assigns, updates and removes a boundary", () => {
    const clay = (call("edit_material", { action: "add", name: "Clay", model: { kind: "undrained", undrainedShearStrength: 30 } }).data as { id: string }).id;
    const r = call("edit_interior_boundaries", { action: "add", points: [[0, 0], [60, -2]] });
    expect(r.changes).toEqual(["Added interior boundary 1 with 2 points."]);
    const id = (r.data as { id: string }).id;
    expect(store().materialBoundaries[0]).toMatchObject({ id, coordinates: [[0, 0], [60, -2]] });
    const a = call("edit_interior_boundaries", { action: "assign_material", point: [30, -8], materialId: clay });
    expect(a.changes).toEqual(['Assigned material "Clay" to the region at (30, -8).']);
    expect(store().regionMaterials).toContainEqual({ point: [30, -8], materialId: clay });
    // The region above the boundary has no assignment yet: the validation says so.
    expect(a.validation?.filter((i) => i.severity === "error").map((i) => i.code)).toEqual(["unassigned-region"]);
    const b = call("edit_interior_boundaries", { action: "assign_material", point: [10, 5], materialId: store().materials[0].id });
    expect(b.validation?.filter((i) => i.severity === "error")).toEqual([]);
    expect(call("edit_interior_boundaries", { action: "update", id, points: [[0, 1], [60, -3]] }).changes).toEqual(["Changed the points of interior boundary 1 (now 2 points)."]);
    expect(store().materialBoundaries[0].coordinates).toEqual([[0, 1], [60, -3]]);
    expect(call("edit_interior_boundaries", { action: "remove", id }).changes).toEqual(["Removed interior boundary 1."]);
    expect(store().materialBoundaries).toEqual([]);
  });

  it("turns down a point outside the model and an unknown material", () => {
    const before = modelSnapshot();
    expect(call("edit_interior_boundaries", { action: "assign_material", point: [100, 0], materialId: store().materials[0].id }).ok).toBe(false);
    expect(call("edit_interior_boundaries", { action: "assign_material", point: [30, -5], materialId: "nope" }).ok).toBe(false);
    expect(call("edit_interior_boundaries", { action: "remove", id: "nope" }).ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
  });
});

describe(tool("edit_piezometric_lines"), () => {
  it("adds, changes, assigns and removes lines and sets free water", () => {
    const r = call("edit_piezometric_lines", { action: "add", points: [[0, 5], [60, -2]], name: "Ground water" });
    expect(r.changes).toEqual(['Added piezometric line "Ground water" with 2 points.']);
    const id = (r.data as { id: string }).id;
    const second = (call("edit_piezometric_lines", { action: "add", points: [[0, 2], [60, -4]] }).data as { id: string }).id;
    const u = call("edit_piezometric_lines", { action: "update", id: second, points: [[0, 3], [30, 0], [60, -4]], main: true, name: "Perched" });
    expect(u.changes).toHaveLength(1);
    expect(u.changes[0]).toMatch(/^Changed piezometric line "Line 2": set its points \(now 3 points\), made it the main line and renamed it "Perched"\.$/);
    expect(store().piezometricLine.mainLineId).toBe(second);
    const mat = store().materials[0];
    expect(call("edit_piezometric_lines", { action: "assign_material", id, materialId: mat.id }).changes).toEqual([`Material "${mat.name}" now uses piezometric line "Ground water".`]);
    expect(store().piezometricLine.materialAssignment[mat.id]).toBe(id);
    expect(call("edit_piezometric_lines", { action: "set_free_water", enabled: false }).changes).toHaveLength(1);
    expect(store().piezometricLine.freeWater).toBe(false);
    expect(call("edit_piezometric_lines", { action: "remove", id: second }).changes).toEqual(['Removed piezometric line "Perched".']);
    expect(store().piezometricLine.lines.map((l) => l.id)).toEqual([id]);
  });

  it("turns down a line of one point", () => {
    const before = modelSnapshot();
    expect(call("edit_piezometric_lines", { action: "add", points: [[0, 5]] }).ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
  });
});

describe(tool("edit_loads"), () => {
  it("adds, changes and removes a distributed load", () => {
    const r = call("edit_loads", { kind: "distributed", action: "add", magnitude: 20, x1: 5, x2: 15 });
    expect(r.changes).toEqual(["Added a distributed load of 20 kPa from x 5 to 15 m."]);
    const id = (r.data as { id: string }).id;
    expect(store().udls[0]).toMatchObject({ id, magnitude: 20, x1: 5, x2: 15 });
    expect(call("edit_loads", { kind: "distributed", action: "update", id, magnitude: 25 }).changes).toEqual(["Changed distributed load 1: q (kPa) from 20 to 25."]);
    expect(call("edit_loads", { kind: "distributed", action: "remove", id }).changes).toEqual(["Removed distributed load 1."]);
    expect(store().udls).toEqual([]);
  });

  it("turns down a negative magnitude of either kind, added or changed, and says what to do instead", () => {
    for (const kind of ["distributed", "line"] as const) {
      const before = modelSnapshot();
      const added = call("edit_loads", { kind, action: "add", magnitude: -20 });
      expect(added.ok).toBe(false);
      expect(modelSnapshot()).toBe(before);
      expect(added.error).toBe(
        `The magnitude of a ${kind === "line" ? "line load" : "distributed load"} cannot be negative, got -20. Give a magnitude of 0 or more; to take away load, lower the magnitude of an existing load or remove it. ` +
          (kind === "line"
            ? "A line load acts along its angle, which this tool sets from -90 to 90°; for one that pulls upward, tell the user to enter an angle over 90° under Model › Loads & support › Line loads."
            : "A distributed load acts downward or into the ground at right angles to it; if the user wants an uplift pressure, say that it cannot be modeled as a distributed load."),
      );
      const id = (call("edit_loads", { kind, action: "add", magnitude: 20 }).data as { id: string }).id;
      const loaded = modelSnapshot();
      expect(call("edit_loads", { kind, action: "update", id, magnitude: -0.5 }).ok).toBe(false);
      expect(modelSnapshot()).toBe(loaded);
      expect(call("edit_loads", { kind, action: "update", id, magnitude: 0 }).ok).toBe(true);
    }
  });

  it("does not copy a negative magnitude to a new load, and leaves one the call does not name", () => {
    // as an imported file can give it
    store().addUdl();
    const id = store().udls[0].id;
    store().updateUdl(id, { magnitude: -20 });
    const before = modelSnapshot();
    const added = call("edit_loads", { kind: "distributed", action: "add" });
    expect(added.ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
    expect(added.error).toMatch(/^Give the magnitude of the new distributed load: without one it takes that of the last load, which is negative\. /);
    expect(call("edit_loads", { kind: "distributed", action: "add", magnitude: 5 }).ok).toBe(true);
    expect(call("edit_loads", { kind: "distributed", action: "update", id, x1: 1 }).ok).toBe(true);
    expect(call("edit_loads", { kind: "distributed", action: "remove", id }).ok).toBe(true);
  });

  it("adds an inclined line load and turns down fields of the other kind", () => {
    const r = call("edit_loads", { kind: "line", action: "add", magnitude: 40, x: 10, angle: 30 });
    expect(r.changes).toEqual(["Added a line load of 40 kN/m at x 10 m."]);
    expect(store().lineLoads[0]).toMatchObject({ magnitude: 40, x: 10, angle: 30 });
    const before = modelSnapshot();
    expect(call("edit_loads", { kind: "line", action: "add", x1: 3 }).ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
  });
});

describe("the parameter expressions of a load", () => {
  const update = (kind: "distributed" | "line", id: string, fields: object) => ({ id: `c${Math.random()}`, name: "edit_loads", input: { kind, action: "update", id, ...fields } });

  it("keeps the expression of a field given with the value it has, and names the one a new value replaces", () => {
    call("edit_loads", { kind: "distributed", action: "add", magnitude: 20, x1: 5, x2: 15 });
    const id = store().udls[0].id;
    store().updateUdl(id, { expressions: { magnitude: "q0", x1: "a" } });
    const r = call("edit_loads", { kind: "distributed", action: "update", id, magnitude: 25, x1: 5 });
    expect(r.changes).toEqual(['Changed distributed load 1: q (kPa) from 20 to 25 (replacing the expression "q0").']);
    expect(store().udls[0]).toMatchObject({ magnitude: 25, x1: 5, expressions: { x1: "a" } });
    expect(store().udls[0].expressions).toEqual({ x1: "a" });
  });

  it("changes nothing, and makes no undo step, when every value given is the one the load has", () => {
    call("edit_loads", { kind: "distributed", action: "add", magnitude: 20, x1: 5, x2: 15 });
    call("edit_loads", { kind: "line", action: "add", magnitude: 40, x: 10 });
    const udl = store().udls[0].id;
    const line = store().lineLoads[0].id;
    store().updateUdl(udl, { expressions: { magnitude: "q0" } });
    store().updateLineLoad(line, { expressions: { magnitude: "p0", x: "b" } });
    useAppStore.temporal.getState().clear();
    const before = modelSnapshot();
    const r = runTurn([update("distributed", udl, { magnitude: 20, x1: 5, x2: 15 }), update("line", line, { magnitude: 40, x: 10, y: null })]);
    expect(r.details).toMatchObject([{ ok: true, changes: [] }, { ok: true, changes: [] }]);
    expect(modelSnapshot()).toBe(before);
    expect(store().udls[0].expressions).toEqual({ magnitude: "q0" });
    expect(store().lineLoads[0].expressions).toEqual({ magnitude: "p0", x: "b" });
    expect(pastSteps()).toBe(0);
    expect(r.turn.hasStep).toBe(false);
  });

  it("names the replaced expression of a line load too", () => {
    call("edit_loads", { kind: "line", action: "add", magnitude: 40, x: 10 });
    const id = store().lineLoads[0].id;
    store().updateLineLoad(id, { expressions: { magnitude: "p0", x: "b" } });
    const r = call("edit_loads", { kind: "line", action: "update", id, magnitude: 40, x: 12 });
    expect(r.changes).toEqual(['Changed line load 1: x (m) from 10 to 12 (replacing the expression "b").']);
    expect(store().lineLoads[0].expressions).toEqual({ magnitude: "p0" });
  });
});

describe(tool("edit_reinforcement"), () => {
  it("adds a soil nail, changes its type and fields, and removes it", () => {
    const r = call("edit_reinforcement", { action: "add", type: "nail", tensileCapacity: 120 });
    const id = (r.data as { id: string }).id;
    expect(r.changes[0]).toMatch(/^Added reinforcement 1, soil nail, from \(.+\) to \(.+\)\.$/);
    expect(store().reinforcements[0]).toMatchObject({ id, type: "nail", tensileCapacity: 120 });
    const u = call("edit_reinforcement", { action: "update", id, type: "anchor", x1: 25 });
    expect(u.changes[0]).toContain("type from nail to anchor");
    expect(store().reinforcements[0]).toMatchObject({ type: "anchor", pullout: "none", x1: 25 });
    expect(call("edit_reinforcement", { action: "remove", id }).changes).toEqual(["Removed reinforcement 1 (anchor (end-anchored))."]);
    expect(store().reinforcements).toEqual([]);
  });

  it("turns down an unknown field", () => {
    expect(call("edit_reinforcement", { action: "add", force: 3 }).ok).toBe(false);
    expect(store().reinforcements).toEqual([]);
  });
});

describe(tool("edit_piles"), () => {
  it("adds a pile row, makes it a sheet pile wall and removes it", () => {
    const r = call("edit_piles", { action: "add", diameter: 0.8 });
    const id = (r.data as { id: string }).id;
    expect(r.changes[0]).toMatch(/^Added pile row P1 from/);
    expect(store().piles[0]).toMatchObject({ id, type: "pile", diameter: 0.8 });
    const u = call("edit_piles", { action: "update", id, type: "sheet-pile", force: 150 });
    expect(u.changes[0]).toContain("type from pile to sheet-pile");
    expect(store().piles[0]).toMatchObject({ type: "sheet-pile", mode: "force", spacing: 1, force: 150 });
    expect(call("edit_piles", { action: "remove", id }).changes).toEqual(["Removed sheet pile wall P1."]);
    expect(store().piles).toEqual([]);
  });
});

describe(tool("set_search_limits"), () => {
  it("sets the limits and lists each change", () => {
    const r = call("set_search_limits", { enabled: true, entryLeftX: 10, entryRightX: 20, exitLeftX: 35, exitRightX: 50 });
    expect(r.ok).toBe(true);
    expect(store().analysisLimits).toEqual({ enabled: true, entryLeftX: 10, entryRightX: 20, exitLeftX: 35, exitRightX: 50 });
    expect(call("set_search_limits", { entryLeftX: 12 }).changes).toEqual(["Changed the search limit Entry min x (m) from 10 to 12."]);
  });

  it("turns down a reversed range", () => {
    const before = modelSnapshot();
    const r = call("set_search_limits", { exitLeftX: 50, exitRightX: 40 });
    expect(r.ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
  });
});

describe(tool("set_analysis_options"), () => {
  it("lists every option it changed, and only those", () => {
    const o = store().options;
    const input = {
      method: o.method === "Bishop" ? "Janbu" : "Bishop",
      slices: o.slices + 10,
      seismicHorizontal: 0.1,
      tensionCrackDepth: 2,
      partialFactors: { cu: 1.5, cohesion: 1.3, tanPhi: 1.3, variableLoad: 1.3 },
      compositeSurfaces: o.compositeSurfaces ?? true, // unchanged
    };
    const r = call("set_analysis_options", input);
    expect(r.ok).toBe(true);
    const changed = ["method", "slices", "seismicHorizontal", "tensionCrackDepth", "partialFactors"] as const;
    expect(r.changes).toHaveLength(changed.length);
    changed.forEach((k, i) => expect(r.changes[i]).toContain(`Changed the analysis option ${OPTION_LABELS[k]} from `));
    expect(store().options).toMatchObject({ method: input.method, slices: input.slices, seismicHorizontal: 0.1, tensionCrackDepth: 2, partialFactors: input.partialFactors });
    expect(call("set_analysis_options", { partialFactors: null }).changes).toEqual([
      "Changed the analysis option Partial factors from γcu 1.5, γc′ 1.3, γφ′ 1.3, γQ 1.3 to off.",
    ]);
    expect(store().options.partialFactors).toBeUndefined();
  });

  it("turns down options out of range or unknown, changing nothing", () => {
    const before = modelSnapshot();
    expect(call("set_analysis_options", { slices: 5 }).ok).toBe(false);
    expect(call("set_analysis_options", { fem: { enabled: true } }).ok).toBe(false);
    expect(call("set_analysis_options", { method: "Spencer" }).ok).toBe(false);
    expect(modelSnapshot()).toBe(before);
  });

  it("names only options of the engine's schema", () => {
    const path = join(process.cwd(), "..", "engine", "schema", "analysis-options.json");
    const schema = JSON.parse(readFileSync(path, "utf8")) as { properties: Record<string, unknown> };
    for (const key of Object.keys(OPTION_LABELS)) expect(Object.keys(schema.properties)).toContain(key);
  });
});

describe("locks", () => {
  const lockedError = /is locked, so this (change|move) was not made\. Ask the user to unlock it with the unlock tool/;

  /** Locks an object as the canvas does (an undo step of its own), then empties the history. */
  function lock(ref: Parameters<ReturnType<typeof store>["setObjectLocked"]>[0]): void {
    store().setObjectLocked(ref, true);
    useAppStore.temporal.getState().clear();
  }

  function expectRefused(r: ReturnType<typeof call>, before: string): void {
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(lockedError);
    expect(modelSnapshot()).toBe(before);
    expect(pastSteps()).toBe(0);
  }

  it("get_model lists the locked objects", () => {
    const id = (call("edit_loads", { kind: "line", action: "add" }).data as { id: string }).id;
    lock({ type: "exterior" });
    lock({ type: "lineLoad", id });
    expect((call("get_model").data as { locked: unknown }).locked).toEqual([
      { kind: "exterior_boundary", name: "Exterior boundary" },
      { kind: "line_load", id, name: "Line load 1" },
    ]);
  });

  it("leaves a locked exterior boundary alone", () => {
    lock({ type: "exterior" });
    const before = modelSnapshot();
    expectRefused(call("edit_exterior_boundary", { action: "move", index: 2, point: [21, 10] }), before);
    expectRefused(call("edit_exterior_boundary", { action: "set", points: [[0, 0], [10, 0], [0, 10]] }), before);
    expectRefused(call("edit_exterior_boundary", { action: "insert", index: 1, point: [0, 5] }), before);
    expectRefused(call("edit_exterior_boundary", { action: "remove", index: 3 }), before);
  });

  it("does not move an exterior point that would drag a locked boundary or piezometric line along", () => {
    const b = (call("edit_interior_boundaries", { action: "add", points: [[0, 0], [40, 0]] }).data as { id: string }).id;
    const w = (call("edit_piezometric_lines", { action: "add", points: [[0, 10], [60, 0]] }).data as { id: string }).id;
    lock({ type: "boundary", id: b });
    const before = modelSnapshot();
    const r = call("edit_exterior_boundary", { action: "move", index: 3, point: [42, 0] });
    expectRefused(r, before);
    expect(r.error).toContain("Material boundary 1");
    store().setObjectLocked({ type: "boundary", id: b }, false);
    lock({ type: "waterLine", id: w });
    expectRefused(call("edit_exterior_boundary", { action: "move", index: 1, point: [0, 11] }), modelSnapshot());
    // A point no locked object sits on still moves.
    expect(call("edit_exterior_boundary", { action: "move", index: 2, point: [21, 10] }).ok).toBe(true);
  });

  it("leaves a locked interior boundary, piezometric line, load, element, pile and the search limits alone", () => {
    const b = (call("edit_interior_boundaries", { action: "add", points: [[0, 0], [60, -2]] }).data as { id: string }).id;
    const w = (call("edit_piezometric_lines", { action: "add", points: [[0, 5], [60, -2]] }).data as { id: string }).id;
    const u = (call("edit_loads", { kind: "distributed", action: "add" }).data as { id: string }).id;
    const l = (call("edit_loads", { kind: "line", action: "add" }).data as { id: string }).id;
    const r = (call("edit_reinforcement", { action: "add" }).data as { id: string }).id;
    const p = (call("edit_piles", { action: "add" }).data as { id: string }).id;
    lock({ type: "boundary", id: b });
    lock({ type: "waterLine", id: w });
    lock({ type: "udl", id: u });
    lock({ type: "lineLoad", id: l });
    lock({ type: "reinforcement", id: r });
    lock({ type: "pile", id: p });
    lock({ type: "searchLimits" });
    const before = modelSnapshot();
    expectRefused(call("edit_interior_boundaries", { action: "update", id: b, points: [[0, 1], [60, -1]] }), before);
    expectRefused(call("edit_interior_boundaries", { action: "remove", id: b }), before);
    expectRefused(call("edit_piezometric_lines", { action: "update", id: w, name: "Other" }), before);
    expectRefused(call("edit_piezometric_lines", { action: "remove", id: w }), before);
    expectRefused(call("edit_loads", { kind: "distributed", action: "update", id: u, magnitude: 99 }), before);
    expectRefused(call("edit_loads", { kind: "line", action: "remove", id: l }), before);
    expectRefused(call("edit_reinforcement", { action: "update", id: r, spacing: 3 }), before);
    expectRefused(call("edit_piles", { action: "remove", id: p }), before);
    expectRefused(call("set_search_limits", { enabled: !store().analysisLimits.enabled }), before);
    // New objects and materials are not locked.
    expect(call("edit_loads", { kind: "line", action: "add" }).ok).toBe(true);
  });
});

describe(tool("unlock"), () => {
  it("does not unlock when called outside the turn runner", () => {
    store().setObjectLocked({ type: "exterior" }, true);
    const r = call("unlock", { objects: [{ kind: "exterior_boundary" }], reason: "To move the crest." });
    expect(r.ok).toBe(false);
    expect(store().locks.exterior).toBe(true);
  });

  it("asks only about objects that exist and are locked", () => {
    const tool = ASSISTANT_TOOLS.find((t) => t.name === "unlock")!;
    expect(tool.confirm).toBe(true);
    expect(tool.confirmation!({ objects: [{ kind: "exterior_boundary" }], reason: "x" }, useAppStore)).toMatchObject({ ok: false });
    expect(tool.confirmation!({ objects: [{ kind: "pile", id: "nope" }], reason: "x" }, useAppStore)).toMatchObject({ ok: false });
    store().setObjectLocked({ type: "searchLimits" }, true);
    expect(tool.confirmation!({ objects: [{ kind: "search_limits" }], reason: "To widen the search." }, useAppStore)).toEqual({
      ok: true,
      question: "Unlock Search limits?",
      objects: ["Search limits"],
      reason: "To widen the search.",
    });
  });
});

describe("the analysis tools", () => {
  let worker: ReturnType<typeof installEngineWorker>;
  beforeEach(() => {
    worker = installEngineWorker();
    quickSearch();
    sheet.png = null;
    sheet.saved = [];
    sheet.framesUntilDrawn = 0;
  });
  afterEach(() => {
    store().cancelAnalysis();
    worker.restore();
  });

  describe(tool("run_analysis"), () => {
    it("runs the model, waits for the result and returns its summary", async () => {
      const r = await callAsync("run_analysis");
      expect(r.ok).toBe(true);
      expect(store().runState).toBe("done");
      const data = r.data as { minF: number; fos: number; method: string; fosText: string };
      expect(data.minF).toBe(store().result!.minFOS);
      expect(data.minF).toBeGreaterThan(0.3);
      expect(data.method).toMatch(/Morgenstern/);
      // What the panel shows comes from the store's result, and is not sent.
      expect(r.display).toEqual({ kind: "result", fos: store().result!.minFOS, method: store().result!.method, designValues: false });
      expect(r.changes).toEqual([]);
      expect(pastSteps()).toBe(0);
    });

    it("returns the run's error", async () => {
      worker.control.fail = "No valid slip surface was found.";
      const r = await callAsync("run_analysis");
      expect(r.ok).toBe(false);
      expect(r.error).toBe("The analysis failed: No valid slip surface was found.");
      expect(r.display).toEqual({ kind: "analysis-error", message: store().errorMessage });
    });

    it("stops the run when the user stops the turn", async () => {
      const stop = new AbortController();
      const running = callAsync("run_analysis", {}, false, stop.signal);
      expect(store().runState).toBe("running");
      stop.abort();
      const r = await running;
      expect(r.ok).toBe(false);
      expect(store().runState).toBe("idle");
    });

    it("runs only in a turn (it waits)", () => {
      expect(call("run_analysis").ok).toBe(false);
      expect(worker.control.runs).toBe(0);
    });
  });

  describe(tool("get_results"), () => {
    it("says there is no result before a run, and gives the summary after one", async () => {
      expect(call("get_results")).toMatchObject({ ok: false, error: expect.stringMatching(/run_analysis/) });
      await callAsync("run_analysis");
      const r = call("get_results");
      expect(r.ok).toBe(true);
      expect((r.data as { minF: number }).minF).toBe(store().result!.minFOS);
      // An edit drops the result.
      call("set_analysis_options", { slices: 40 });
      expect(call("get_results").ok).toBe(false);
    });
  });

  describe("a run the tools must not take for their own", () => {
    it("run_analysis is refused while Run all is going on, and starts no run", async () => {
      worker.control.hold = true;
      void store().runAllAnalyses();
      await vi.waitFor(() => expect(store().runAll?.running).toBe(true));
      const runs = worker.control.runs;
      const r = await callAsync("run_analysis");
      expect(r).toMatchObject({ ok: false, error: "Run all is going on; wait until it has ended, then run the analysis." });
      expect(r.display).toBeUndefined();
      expect(worker.control.runs).toBe(runs);
      expect(store().runAll?.running).toBe(true);
    });

    it("run_analysis reports no result when another model became active while it waited", async () => {
      // Model B has a result of its own; the run of model A never ends.
      store().addModel("Model B");
      await callAsync("run_analysis");
      const b = store().activeModelId;
      expect(store().result).not.toBeNull();
      store().switchModel(store().models.find((m) => m.id !== b)!.id);
      worker.control.hold = true;
      const running = callAsync("run_analysis");
      expect(store().runState).toBe("running");
      store().switchModel(b);
      const r = await running;
      expect(r).toMatchObject({ ok: false, error: "Another model became active while the analysis ran." });
      expect(r.data).toBeUndefined();
      expect(r.display).toBeUndefined();
    });

    it("get_results gives no result while a run is going on", async () => {
      await callAsync("run_analysis");
      worker.control.hold = true;
      store().runAnalysis();
      expect(store().runState).toBe("running");
      const r = call("get_results");
      expect(r).toMatchObject({ ok: false, error: "The analysis is running; call run_analysis to wait for its result." });
      expect(r.data).toBeUndefined();
    });

    it("get_results gives the error of a failed run", async () => {
      await callAsync("run_analysis");
      worker.control.fail = "No valid slip surface was found.";
      await callAsync("run_analysis");
      const r = call("get_results");
      expect(r).toMatchObject({ ok: false, error: "The last analysis failed: No valid slip surface was found." });
      expect(r.data).toBeUndefined();
    });
  });

  describe("the project information", () => {
    const fill = () => store().setProjectInfo({ title: "Road embankment", client: "A synthetic client", projectNumber: "S-1" });
    const modelOf = (o: Parameters<typeof toolSet>[0]) => callTool("get_model", {}, useAppStore, toolSet(o));

    it("is not in get_model, nor named by it, unless the user turned on sending it", () => {
      fill();
      for (const o of [{ basic: false, sendSheetImage: false }, { basic: false, sendSheetImage: true, sendProjectInfo: false }]) {
        const r = modelOf(o);
        expect(r.ok).toBe(true);
        expect(JSON.stringify(r)).not.toMatch(/Road embankment|A synthetic client|S-1|projectInformation/);
        expect(toolSet(o).find((x) => x.name === "get_model")!.description).not.toMatch(/projectInformation/);
      }
    });

    it("is in get_model when turned on: the texts that are filled in, not the sheet's size", () => {
      fill();
      const on = { basic: false, sendSheetImage: false, sendProjectInfo: true };
      const r = modelOf(on);
      expect((r.data as { projectInformation: Record<string, string> }).projectInformation).toEqual({
        ...Object.fromEntries(Object.entries(store().projectInfo).filter(([, v]) => typeof v === "string" && v.trim() !== "")),
        title: "Road embankment",
        client: "A synthetic client",
        projectNumber: "S-1",
      });
      expect(JSON.stringify(r)).not.toMatch(/canvasWidth/);
      expect(toolSet(on).find((x) => x.name === "get_model")!.description).toMatch(/projectInformation/);
      expect(toolSet(on).map((x) => x.name)).toEqual(toolSet({ basic: false, sendSheetImage: false }).map((x) => x.name));
    });

    it("is never sent with the basic tool set", () => {
      fill();
      const basic = toolSet({ basic: true, sendSheetImage: false, sendProjectInfo: true });
      const r = callTool("describe_model", {}, useAppStore, basic);
      expect(JSON.stringify(r)).not.toMatch(/Road embankment|A synthetic client/);
    });
  });

  describe(tool("get_sheet_image"), () => {
    it("is offered only when the user turned on sending the sheet, and not with the basic set", () => {
      const names = (o: Parameters<typeof toolSet>[0]) => toolSet(o).map((t) => t.name);
      expect(names({ basic: false, sendSheetImage: false })).not.toContain("get_sheet_image");
      expect(names({ basic: false, sendSheetImage: true })).toContain("get_sheet_image");
      expect(names({ basic: true, sendSheetImage: true })).not.toContain("get_sheet_image");
    });

    it("returns the sheet as a PNG beside the answer, once there is a result", async () => {
      expect((await callAsync("get_sheet_image")).ok).toBe(false);
      await callAsync("run_analysis");
      sheet.png = "data:image/png;base64,iVBORw0KGgo=";
      const r = await callAsync("get_sheet_image");
      expect(r.ok).toBe(true);
      expect(r.images).toEqual([{ mediaType: "image/png", data: "iVBORw0KGgo=" }]);
    });

    it("draws the sheet without the project information", async () => {
      await callAsync("run_analysis");
      sheet.png = "data:image/png;base64,iVBORw0KGgo=";
      vi.mocked(paperPngDataUrl).mockClear();
      await callAsync("get_sheet_image");
      expect(paperPngDataUrl).toHaveBeenCalledWith(expect.objectContaining({ withoutProjectInfo: true }));
    });

    it("shows the project information on the image only when the user turned on sending it", async () => {
      await callAsync("run_analysis");
      sheet.png = "data:image/png;base64,iVBORw0KGgo=";
      vi.mocked(paperPngDataUrl).mockClear();
      const withInfo = toolSet({ basic: false, sendSheetImage: true, sendProjectInfo: true });
      const r = await callToolAsync("get_sheet_image", {}, useAppStore, { signal: new AbortController().signal }, withInfo);
      expect(r.ok).toBe(true);
      expect(paperPngDataUrl).toHaveBeenCalledWith(expect.objectContaining({ withoutProjectInfo: false, withoutDrawings: true }));
    });

    it("draws the sheet without placed drawings (they are never sent)", async () => {
      await callAsync("run_analysis");
      sheet.png = "data:image/png;base64,iVBORw0KGgo=";
      vi.mocked(paperPngDataUrl).mockClear();
      await callAsync("get_sheet_image");
      expect(paperPngDataUrl).toHaveBeenCalledWith(expect.objectContaining({ withoutDrawings: true }));
    });
  });

  describe(tool("export_pdf"), () => {
    it("runs only after the user approved it, and saves the sheet of the result", async () => {
      await callAsync("run_analysis");
      expect((await callAsync("export_pdf")).ok).toBe(false);
      expect(sheet.saved).toEqual([]);
      const tool = ASSISTANT_TOOLS.find((t) => t.name === "export_pdf")!;
      expect(tool.confirmation!({}, useAppStore)).toMatchObject({ ok: true, question: expect.stringMatching(/^Export the result sheet of .* as a PDF\?$/) });
      const r = await callAsync("export_pdf", {}, true);
      expect(r.ok).toBe(true);
      expect(sheet.saved).toHaveLength(1);
      expect(sheet.saved[0]).toMatch(/\.pdf$/);
      // No file path goes back to the model.
      expect(JSON.stringify(r)).not.toMatch(/\.pdf/);
    });

    it("asks nothing without a result", () => {
      const tool = ASSISTANT_TOOLS.find((t) => t.name === "export_pdf")!;
      expect(tool.confirmation!({}, useAppStore)).toMatchObject({ ok: false });
    });

    it("reads the sheet only once the result view has drawn it, as the image does", async () => {
      await callAsync("run_analysis");
      store().setMode("edit");
      sheet.framesUntilDrawn = 4;
      vi.mocked(renderVectorPdf).mockClear();
      const exporting = callAsync("export_pdf", {}, true);
      // The result view is shown, and nothing is built from it before it has drawn.
      await vi.waitFor(() => expect(store().mode).toBe("result"));
      expect(renderVectorPdf).not.toHaveBeenCalled();
      expect((await exporting).ok).toBe(true);
      expect(sheet.framesUntilDrawn).toBeLessThan(0);
      expect(sheet.saved).toHaveLength(1);
    });

    it("exports nothing when the sheet is not drawn in time", async () => {
      await callAsync("run_analysis");
      sheet.framesUntilDrawn = Infinity;
      const r = await callAsync("export_pdf", {}, true);
      expect(r).toMatchObject({ ok: false, error: "The sheet could not be drawn; try again in the result view." });
      expect(sheet.saved).toEqual([]);
    });
  });
});

describe(tool("duplicate_model"), () => {
  it("copies the active model as a new model and stays on the active one", () => {
    const active = store().activeModelId;
    const name = store().models.find((m) => m.id === active)!.name;
    const r = call("duplicate_model", { name: "Before the change" });
    expect(r.ok).toBe(true);
    expect(store().activeModelId).toBe(active);
    expect(store().models.map((m) => m.name)).toEqual([name, "Before the change"]);
    expect(r.changes).toEqual([`Copied model "${name}" as "Before the change" (a new model in the Models panel; Undo does not remove it).`]);
    expect(store().models[1].coordinates).toEqual(store().coordinates);
    expect(pastSteps()).toBe(0);
  });
});

describe("coverage", () => {
  it("tests every tool", () => {
    freshModel();
    expect([...TESTED].sort()).toEqual(ASSISTANT_TOOLS.map((t) => t.name).sort());
  });
});
