/**
 * The analysis options and the search limits. The assistant changes them
 * only when the user asks (DECISIONS.md, AI assistant), and every change is
 * listed: each option that changed gets its own line.
 */
import type { AnalysisOptions } from "@cslope/engine";
import type { AnalysisLimitsState } from "../../../store/types";
import { activeModelEntry, defineTool, newErrorsAt, num, reject, val, validateEntry } from "./model-view";
import { lockedRejection } from "./locks";
import type { JsonSchema } from "./schema";

/** The options this tool sets, with the names the Analysis options panel gives them. */
export const OPTION_LABELS = {
  method: "Method",
  slices: "Slices",
  intersliceFunction: "Interslice function",
  tolerance: "Tolerance",
  maxIterations: "Maximum iterations",
  janbuCorrection: "Janbu correction factor",
  bothDirections: "Both sliding directions",
  compositeSurfaces: "Composite surfaces along bedrock",
  compositeBase: "Composite surfaces also along the model base",
  searchMethod: "Search method",
  iterations: "Iterations",
  refinedIterations: "Refined iterations",
  nonCircularOptimization: "Non-circular optimization",
  minSlipDepth: "Min. slip depth (m)",
  minSlipArea: "Min. slip area (m²)",
  maxEntryAngle: "Max. entry angle (°)",
  maxExitAngle: "Max. exit angle (°)",
  minFailureDist: "Min. entry–exit distance (m)",
  porePressureHead: "Pore pressure below an inclined water line",
  waterUnitWeight: "Unit weight of water (kN/m³)",
  tensionCrackAuto: "Tension crack depth from the soil (Rankine)",
  tensionCrackStrength: "Strength in the crack depth",
  tensionCrackDepth: "Tension crack depth (m)",
  tensionCrackAngle: "Crack at base angle (°)",
  tensionCrackWater: "Water in crack (part of its depth, 0–1)",
  seismicHorizontal: "kh",
  seismicVertical: "kv",
  partialFactors: "Partial factors",
} as const satisfies Partial<Record<keyof AnalysisOptions, string>>;

type OptionKey = keyof typeof OPTION_LABELS;

const OPTION_PROPERTIES: Record<OptionKey, JsonSchema> = {
  method: { type: "string", enum: ["Bishop", "Janbu", "Morgenstern-Price"] },
  slices: { type: "integer", minimum: 10, maximum: 500 },
  intersliceFunction: { type: "string", enum: ["constant", "half-sine", "clipped-sine", "trapezoidal"], description: "Morgenstern-Price only." },
  tolerance: { type: "number", minimum: 0.001, maximum: 0.1, description: "Convergence tolerance of F." },
  maxIterations: { type: "integer", minimum: 6, maximum: 1000, description: "Iterations of F per surface." },
  janbuCorrection: { type: "boolean", description: "Janbu's correction factor f0 (Janbu only)." },
  bothDirections: { type: "boolean", description: "Also analyze sliding in the opposite direction; the lower F governs." },
  compositeSurfaces: { type: "boolean", description: "Circles that reach impenetrable material follow its top." },
  compositeBase: { type: "boolean", description: "Composite circles also follow the model base." },
  searchMethod: { type: "string", enum: ["circular", "block"], description: "block needs block search objects in the model." },
  iterations: { type: "integer", minimum: 500, maximum: 100000, description: "Trial surfaces of the search." },
  refinedIterations: { type: "integer", minimum: 0, maximum: 100000, description: "Trial surfaces of the refinement around the best." },
  nonCircularOptimization: { type: "boolean", description: "Optimize the best circles as non-circular surfaces." },
  minSlipDepth: { type: "number", minimum: 0, description: "Shallower surfaces are not analyzed (m); 0: no limit." },
  minSlipArea: { type: "number", minimum: 0, description: "Smaller sliding masses are not analyzed (m²); 0: no limit." },
  maxEntryAngle: { type: "number", minimum: 0, maximum: 89, description: "Surfaces steeper than this (°) at their entry at the crest are not analyzed; 0: no limit." },
  maxExitAngle: { type: "number", minimum: 0, maximum: 89, description: "Surfaces steeper than this (°) at their exit at the toe are not analyzed; 0: no limit." },
  minFailureDist: { type: "number", minimum: 0, description: "Closer entry and exit points are not analyzed (m); 0: no limit." },
  porePressureHead: { type: "string", enum: ["vertical", "phreatic-correction"], description: "vertical (the usual) or the cos²θ correction." },
  waterUnitWeight: { type: "number", exclusiveMinimum: 0, description: "γw (kN/m³)." },
  tensionCrackAuto: { type: "boolean", description: "Crack depth from the soil at each entry (Rankine)." },
  tensionCrackStrength: { type: "string", enum: ["full", "developed"], description: "Strength in tensionCrackAuto's depth: full (the default), or developed, c/F and tan φ/F with each surface's F (EM 1110-2-1902)." },
  tensionCrackDepth: { type: "number", minimum: 0, description: "Crack depth (m); 0: none." },
  tensionCrackAngle: { type: "number", minimum: 0, maximum: 89, description: "Base inclination (°) above which the upper end is cut off at a crack; 0: none." },
  tensionCrackWater: { type: "number", minimum: 0, maximum: 1, description: "Part of the crack depth filled with water, 0–1." },
  seismicHorizontal: { type: "number", description: "Horizontal seismic coefficient kh, + in the sliding direction." },
  seismicVertical: { type: "number", description: "Vertical seismic coefficient kv, + downward." },
  partialFactors: {
    type: ["object", "null"],
    description: "Design values (Eurocode 7): F becomes the over-design factor. null: characteristic values.",
    properties: {
      cu: { type: "number", exclusiveMinimum: 0, description: "γcu on the undrained shear strength." },
      cohesion: { type: "number", exclusiveMinimum: 0, description: "γc′ on the effective cohesion." },
      tanPhi: { type: "number", exclusiveMinimum: 0, description: "γφ′ on tan φ′." },
      variableLoad: { type: "number", exclusiveMinimum: 0, description: "γQ on the variable loads (distributed and line loads)." },
    },
    required: ["cu", "cohesion", "tanPhi", "variableLoad"],
    additionalProperties: false,
  },
};

function optionValue(key: OptionKey, value: unknown): string {
  if (key === "partialFactors") {
    if (!value) return "off";
    const f = value as { cu: number; cohesion: number; tanPhi: number; variableLoad: number };
    return `γcu ${num(f.cu)}, γc′ ${num(f.cohesion)}, γφ′ ${num(f.tanPhi)}, γQ ${num(f.variableLoad)}`;
  }
  return val(value);
}

/** A partial factor set compared by its factors (a basis of the old set does not count). */
function sameValue(key: OptionKey, a: unknown, b: unknown): boolean {
  if (key === "partialFactors" && a && b) {
    const x = a as Record<string, number>;
    const y = b as Record<string, number>;
    return ["cu", "cohesion", "tanPhi", "variableLoad"].every((k) => x[k] === y[k]);
  }
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export const setAnalysisOptionsTool = defineTool<Partial<Record<OptionKey, unknown>>>({
  name: "set_analysis_options",
  description:
    "Changes analysis options of the active model (get_model options). Change them only when the user asks for it: the " +
    "method, the slices, the search, partial factors and the other options move the result. Give only the options to " +
    "change. The answer lists every option that changed, with its old and new value; tell the user each one. The engine " +
    "checks the result; options it rejects change nothing.",
  inputSchema: { type: "object", properties: OPTION_PROPERTIES, additionalProperties: false },
  mutates: true,
  run: (input, store) => {
    const s = store.getState();
    const keys = (Object.keys(input) as OptionKey[]).filter((k) => input[k] !== undefined);
    const changed = keys.filter((k) => !sameValue(k, s.options[k], input[k]));
    if (changed.length === 0) return { ok: true, changes: [] };
    const patch = Object.fromEntries(changed.map((k) => [k, input[k] === null ? undefined : input[k]])) as Partial<AnalysisOptions>;
    const entry = activeModelEntry(s);
    const errors = newErrorsAt(validateEntry(entry), validateEntry({ ...entry, options: { ...s.options, ...patch } }), changed.map((k) => `/options/${k}`));
    if (errors.length > 0) {
      return reject("The engine rejects these options; nothing was changed.", errors.map((e) => ({ path: e.path.replace(/^\/options/, ""), message: e.message })));
    }
    s.setOptions(patch);
    return {
      ok: true,
      changes: changed.map((k) => `Changed the analysis option ${OPTION_LABELS[k]} from ${optionValue(k, s.options[k])} to ${optionValue(k, input[k])}.`),
    };
  },
});

// ── Search limits ──────────────────────────────────────────────

const LIMIT_LABELS = {
  enabled: "Search limits",
  entryLeftX: "Entry min x (m)",
  entryRightX: "Entry max x (m)",
  exitLeftX: "Exit min x (m)",
  exitRightX: "Exit max x (m)",
} as const satisfies Record<keyof AnalysisLimitsState, string>;

export const setSearchLimitsTool = defineTool<Partial<AnalysisLimitsState>>({
  name: "set_search_limits",
  description:
    "Sets the search limits of the active model: the x range (m) where slip surfaces may enter the ground " +
    "(entryLeftX to entryRightX) and the range where they may exit (exitLeftX to exitRightX), used when `enabled`; " +
    "off, the search covers the whole slope. Give only what changes. Like the options, they move the result: change them " +
    "only when the user asks, and tell the user each change listed.",
  inputSchema: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      entryLeftX: { type: "number" },
      entryRightX: { type: "number" },
      exitLeftX: { type: "number" },
      exitRightX: { type: "number" },
    },
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store) => {
    const before = store.getState().analysisLimits;
    const next = { ...before, ...input };
    const issues = [
      ...(next.entryLeftX > next.entryRightX ? [{ path: "/entryLeftX", message: `The entry range runs from ${num(next.entryLeftX)} to ${num(next.entryRightX)}: its min x must not be above its max x.` }] : []),
      ...(next.exitLeftX > next.exitRightX ? [{ path: "/exitLeftX", message: `The exit range runs from ${num(next.exitLeftX)} to ${num(next.exitRightX)}: its min x must not be above its max x.` }] : []),
    ];
    if (issues.length > 0) return reject("A range of the search limits is reversed; nothing was changed.", issues);
    const keys = (Object.keys(LIMIT_LABELS) as (keyof AnalysisLimitsState)[]).filter((k) => input[k] !== undefined && input[k] !== before[k]);
    if (keys.length === 0) return { ok: true, changes: [] };
    const locked = lockedRejection(store.getState(), [{ type: "searchLimits" }]);
    if (locked) return locked;
    store.getState().setAnalysisLimits(Object.fromEntries(keys.map((k) => [k, input[k]])));
    return {
      ok: true,
      changes: keys.map((k) =>
        k === "enabled"
          ? input.enabled
            ? "Turned on the search limits."
            : "Turned off the search limits: the search covers the whole slope."
          : `Changed the search limit ${LIMIT_LABELS[k]} from ${num(before[k])} to ${num(input[k] as number)}.`,
      ),
    };
  },
});
