/**
 * The basic tool set, for small models (on a model server on this
 * computer), chosen in File › Assistant settings: six tools with short
 * descriptions and flat inputs, and the model described in a few lines of
 * text instead of the engine's definition and the full schemas (the
 * material models' schema alone is about 60 kB). The inputs are written
 * for strict mode (every key required, optional ones nullable, no other
 * keys), so a server that supports it holds the model's calls to the
 * schema (protocol.ts, `strict`).
 *
 * The editing tools hand their work to the full tools (edit_material,
 * edit_piezometric_lines, set_analysis_options), so locks, the engine's
 * checks and the change list are the same.
 */
import { MATERIAL_MODEL_LABELS } from "@cslope/engine";
import { getResultsTool, runAnalysisTool } from "./analysis";
import { lockedObjects } from "./locks";
import { editMaterialTool } from "./materials";
import { defineTool, num, pt, quoted, reject } from "./model-view";
import { setAnalysisOptionsTool } from "./options";
import type { AssistantTool, ToolContext, ToolOutcome, ToolStore } from "./types";
import { editWaterTool } from "./water";
import type { AppState } from "../../../store/types";

/** The active model in a few lines of text, with the names and ids the basic tools take. */
export function compactModelDescription(state: AppState): string {
  const lines: string[] = [];
  const model = state.models.find((m) => m.id === state.activeModelId);
  lines.push(`Model ${quoted(model?.name ?? "")}; coordinates in m, y up.`);
  const xs = state.coordinates.map((c) => c[0]);
  const ys = state.coordinates.map((c) => c[1]);
  if (xs.length > 0) {
    lines.push(`Ground (exterior boundary): ${state.coordinates.length} points, x ${num(Math.min(...xs))} to ${num(Math.max(...xs))}, y ${num(Math.min(...ys))} to ${num(Math.max(...ys))}.`);
  }
  lines.push("Materials:");
  for (const m of state.materials) {
    const fields = Object.entries(m.model)
      .filter(([k, v]) => k !== "kind" && typeof v === "number")
      .map(([k, v]) => `${k} ${num(v as number)}`);
    lines.push(`- ${quoted(m.name)} (id ${m.id}): ${MATERIAL_MODEL_LABELS[m.model.kind] ?? m.model.kind}${fields.length ? `; ${fields.join(", ")}` : ""}`);
  }
  const piezo = state.piezometricLine;
  const mainId = piezo.mainLineId && piezo.lines.some((l) => l.id === piezo.mainLineId) ? piezo.mainLineId : piezo.lines[0]?.id;
  if (piezo.lines.length === 0) lines.push("Water: no piezometric line.");
  else {
    lines.push("Water (piezometric lines):");
    for (const l of piezo.lines) {
      lines.push(`- ${quoted(l.name)} (id ${l.id}${l.id === mainId ? ", main" : ""}): ${l.coordinates.map(pt).join(" ")}`);
    }
  }
  const o = state.options;
  lines.push(
    `Options: method ${o.method}, ${o.slices} slices, partial factors ${o.partialFactors ? "on (F is the over-design factor)" : "off"}, ` +
      `${state.udls.length} distributed and ${state.lineLoads.length} line loads, ${state.reinforcements.length} reinforcements, ${state.piles.length} piles.`,
  );
  const locked = lockedObjects(state);
  if (locked.length > 0) lines.push(`Locked (the user must unlock them in the app): ${locked.map((l) => l.name).join(", ")}.`);
  return lines.join("\n");
}

/** Runs a full tool's `run` for a basic tool (both change the model the same way). */
function delegate(tool: AssistantTool, input: Record<string, unknown>, store: ToolStore, context: ToolContext): ToolOutcome {
  return tool.run(input, store, context) as ToolOutcome;
}

export const describeModelTool = defineTool<Record<string, never>>({
  name: "describe_model",
  description: "Describes the active model in a few lines: materials with their fields, water lines with their points, options.",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  mutates: false,
  run: (_input, store) => ({ ok: true, data: { model: compactModelDescription(store.getState()) }, changes: [] }),
});

const MATERIAL_PROPERTIES = ["unitWeight", "unitWeightSat", "cohesion", "frictionAngle", "undrainedShearStrength"] as const;

export const setMaterialTool = defineTool<{ material: string; property: (typeof MATERIAL_PROPERTIES)[number]; value: number }>({
  name: "set_material",
  description:
    "Sets one field of a material: unitWeight and unitWeightSat (kN/m³), cohesion (kPa), frictionAngle (°), " +
    "undrainedShearStrength (kPa). `material` is its name or id.",
  inputSchema: {
    type: "object",
    properties: {
      material: { type: "string", minLength: 1, description: "The material's name or id." },
      property: { type: "string", enum: [...MATERIAL_PROPERTIES] },
      value: { type: "number" },
    },
    required: ["material", "property", "value"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store, context) => {
    const materials = store.getState().materials;
    const m = materials.find((x) => x.id === input.material) ?? materials.find((x) => x.name.toLowerCase() === input.material.toLowerCase());
    if (!m) return reject(`There is no material ${quoted(input.material)}. The materials are ${materials.map((x) => quoted(x.name)).join(", ")}.`);
    if (input.property !== "unitWeightSat" && !(input.property in m.model)) {
      const fields = Object.keys(m.model).filter((k) => k !== "kind");
      return reject(`Material ${quoted(m.name)} (${MATERIAL_MODEL_LABELS[m.model.kind] ?? m.model.kind}) has no ${input.property}; its fields are ${fields.join(", ")}.`);
    }
    return delegate(editMaterialTool, { action: "update", id: m.id, model: { [input.property]: input.value } }, store, context);
  },
});

export const setWaterLineTool = defineTool<{ line: string | null; shift: number | null; points: [number, number][] | null }>({
  name: "set_water_line",
  description:
    "Changes a piezometric line (`line`: its name or id; null: the main line). `shift` moves all its points up (+) or " +
    "down (-) by that many m; or `points` [[x, y], ...] replace them, from left to right. Give one, the other null.",
  inputSchema: {
    type: "object",
    properties: {
      line: { type: ["string", "null"] },
      shift: { type: ["number", "null"], description: "m, + up, - down." },
      points: { type: ["array", "null"], items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, minItems: 2 },
    },
    required: ["line", "shift", "points"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store, context) => {
    const piezo = store.getState().piezometricLine;
    if (piezo.lines.length === 0) return reject("The model has no piezometric line.");
    const mainId = piezo.mainLineId && piezo.lines.some((l) => l.id === piezo.mainLineId) ? piezo.mainLineId : piezo.lines[0].id;
    const line =
      input.line === null
        ? piezo.lines.find((l) => l.id === mainId)
        : (piezo.lines.find((l) => l.id === input.line) ?? piezo.lines.find((l) => l.name.toLowerCase() === input.line!.toLowerCase()));
    if (!line) return reject(`There is no piezometric line ${quoted(input.line ?? "")}. The lines are ${piezo.lines.map((l) => quoted(l.name)).join(", ")}.`);
    if ((input.shift === null) === (input.points === null)) return reject("Give either `shift` or `points`, and the other null.");
    const points = input.points ?? line.coordinates.map(([x, y]) => [x, y + input.shift!] as [number, number]);
    return delegate(editWaterTool, { action: "update", id: line.id, points }, store, context);
  },
});

export const setOptionsTool = defineTool<{ method: string | null; slices: number | null }>({
  name: "set_options",
  description: "Changes the analysis method or the number of slices. Only when the user asks; null leaves one as it is.",
  inputSchema: {
    type: "object",
    properties: {
      method: { type: ["string", "null"], enum: ["Bishop", "Janbu", "Morgenstern-Price", null] },
      slices: { type: ["integer", "null"], minimum: 10, maximum: 500 },
    },
    required: ["method", "slices"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store, context) =>
    delegate(
      setAnalysisOptionsTool,
      { ...(input.method !== null ? { method: input.method } : {}), ...(input.slices !== null ? { slices: input.slices } : {}) },
      store,
      context,
    ),
});

/** The basic tool set, in the order a language model is shown them. */
export const BASIC_TOOLS: readonly AssistantTool[] = [
  describeModelTool,
  setMaterialTool,
  setWaterLineTool,
  setOptionsTool,
  runAnalysisTool,
  getResultsTool,
];
