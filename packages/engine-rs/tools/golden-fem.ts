// Writes golden/fem.json, the reference factors of safety of the finite
// element analyses that tests/fem_golden.rs compares the Rust engine with:
//
//   bun packages/engine-rs/tools/golden-fem.ts
//
// As tools/golden.ts, with the engine the app ships (the committed product
// WebAssembly build). The slopes are problems of the verification
// (golden/verification.json has their definitions), analysed on a coarse
// mesh: the values hold the engine to itself and are not verification
// results. Regenerate the file only for a deliberate change of results,
// recorded in VERIFICATION-LOG.md, never to make the test pass.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { initEngine } from "../../engine/src/index";
import { analyzeFem, type FemAnalysisOptions } from "../../engine/src/fem/analysis";
import { lowerBound, type LowerBoundOptions } from "../../engine/src/fem/lower-bound";
import { upperBound } from "../../engine/src/fem/upper-bound";
import { buildSlope } from "../../engine/src/model/build-slope";
import { toCanonicalSlopeDefinition } from "../../engine/src/model/canonical";
import { VERIFICATION_CASES } from "../../engine/src/verification/cases";
import { ENGINE_RS } from "./wasm-source-hash";

/** An analysis: the problem, what is computed and what the case covers. */
type Golden =
  | [id: string, analysis: "strength-reduction", covers: string, options: FemAnalysisOptions]
  | [id: string, analysis: "lower-bound" | "upper-bound", covers: string, options: LowerBoundOptions];

const ANALYSES: Golden[] = [
  // non-associated flow: the viscoplastic iteration
  ["V055", "strength-reduction", "non-associated", { flowRule: "non-associated" }],
  ["V003", "strength-reduction", "non-associated, water table", { flowRule: "non-associated" }],
  ["V099", "strength-reduction", "non-associated, seepage", { flowRule: "non-associated", porePressure: "seepage" }],
  ["V055", "strength-reduction", "non-associated, K0 initial stresses", { flowRule: "non-associated", initialStress: "k0" }],
  // Davis B (the default) and associated flow: Newton's method
  ["V093", "strength-reduction", "Davis B", { flowRule: "davis-b" }],
  ["V050b", "strength-reduction", "Davis B, weak layer", { flowRule: "davis-b" }],
  ["V003", "strength-reduction", "Davis B, water table", { flowRule: "davis-b" }],
  ["V020", "strength-reduction", "Davis B, one mesh refinement", { flowRule: "davis-b", adaptive: { levels: 1, tolerance: 1e-4 } }],
  ["V049", "strength-reduction", "Davis B, two construction stages", { flowRule: "davis-b", materialStages: { "Soil #1": 1 } }],
  ["V106a", "strength-reduction", "Davis B, reinforcement", { flowRule: "davis-b" }],
  ["V019", "strength-reduction", "associated", { flowRule: "associated" }],
  ["V068", "strength-reduction", "associated, layers", { flowRule: "associated" }],
  ["V013b", "strength-reduction", "associated, pile row", { flowRule: "associated" }],
  // limit analysis, one per way F is found: from one program (undrained),
  // by the secant search, by bisection (no cohesion)
  ["V077", "lower-bound", "undrained", {}],
  ["V077", "upper-bound", "undrained", {}],
  ["V055", "lower-bound", "friction and cohesion", {}],
  ["V055", "upper-bound", "friction and cohesion", {}],
  ["V055", "lower-bound", "Davis B strength", { strengthRule: "davis-b" }],
  ["V003", "lower-bound", "water table", {}],
  ["V003", "upper-bound", "water table", {}],
  ["V068", "upper-bound", "layers", {}],
  ["V052a", "upper-bound", "no cohesion", {}],
];

/** Element size: the domain's height divided by this (the default is 20). */
const ELEMENTS_IN_HEIGHT = 8;
/**
 * Resolution of the searches on F. A strength reduction factor is a trial
 * of its bisection, so a shift smaller than this can go unseen: 0.002 is
 * well below 0.5 % of every F here.
 */
const F_TOLERANCE = 0.002;

await initEngine();

const t0 = performance.now();
const cases: Record<string, unknown>[] = [];
for (const [id, analysis, covers, own] of ANALYSES) {
  const problem = VERIFICATION_CASES.find((c) => c.id === id);
  if (!problem) throw new Error(`No verification problem ${id}`);
  const ys = problem.definition.coordinates.map((p) => p[1]);
  const options = {
    elementSize: (Math.max(...ys) - Math.min(...ys)) / ELEMENTS_IN_HEIGHT,
    fTolerance: F_TOLERANCE,
    ...(problem.fem?.materialParameters ? { materialParameters: problem.fem.materialParameters } : {}),
    ...own,
  };
  const slope = buildSlope(toCanonicalSlopeDefinition(problem.definition));
  const r =
    analysis === "strength-reduction"
      ? analyzeFem(slope, options)
      : await (analysis === "lower-bound" ? lowerBound : upperBound)(slope, options as LowerBoundOptions);
  if (!Number.isFinite(r.factorOfSafety)) throw new Error(`${id} ${analysis}: F = ${r.factorOfSafety} (${r.warnings.join("; ")})`);
  cases.push({ id, analysis, covers, options, fos: r.factorOfSafety });
  slope.free();
}

const text =
  JSON.stringify(
    {
      $comment:
        "Reference factors of safety of finite element analyses on coarse meshes, from the engine the app ships (WebAssembly; tools/golden-fem.ts), of the problems defined in verification.json. tests/fem_golden.rs compares the native engine with them. Not verification results: they hold the engine to itself.",
      cases,
    },
    null,
    2,
  ) + "\n";
writeFileSync(join(ENGINE_RS, "golden", "fem.json"), text);
console.log(`golden/fem.json: ${cases.length} analyses, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
