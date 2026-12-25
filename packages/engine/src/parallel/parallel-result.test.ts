/**
 * The whole result of an analysis on 2 and 4 threads (the coordinator and 1
 * or 3 evaluators) is that of runAnalysis on one, bit for bit, the sign of a
 * zero included: surfaces, critical slices, custom surfaces, warnings and
 * counts, in model coordinates, for models of different kinds sliding either
 * way.
 */
import { describe, expect, it } from "vitest";
import { runAnalysis, runAnalysisAsync } from "../api/run-analysis";
import { toCanonicalSlopeDefinition } from "../model/canonical";
import type { AnalysisOptions, AnalysisResult } from "../types/analysis";
import type { SlopeDefinition } from "../types/slope-definition";
import { verificationOptions } from "../verification/cases";
import { fakePool, problem, sameBits } from "./test-pool";

/** Clay on rock: the circles into the rock follow its surface (composite surfaces). */
const onRock = toCanonicalSlopeDefinition({
  coordinates: [[0, 0], [0, 20], [20, 20], [40, 10], [70, 10], [70, 0]],
  materials: [
    { name: "Clay", model: { kind: "undrained", unitWeight: 18, undrainedShearStrength: 30 } },
    { name: "Rock", model: { kind: "impenetrable", unitWeight: 24 } },
  ],
  materialBoundaries: [{ coordinates: [[-1, 4], [71, 4]], materialName: "" }],
  regionAssignments: [{ point: [1, 15], materialName: "Clay" }, { point: [1, 2], materialName: "Rock" }],
} as unknown as SlopeDefinition);

/** V012 on enough circles for the evaluators: level reinforcement, whose force has fy = −0. */
const reinforced: SlopeDefinition = {
  ...problem("V012"),
  customSearchPlanes: Array.from({ length: 24 }, (_, i) => ({ cx: -4.8, cy: 14, radius: 20 + 0.4 * i })),
  customPlanesOnly: true,
};

/** V001 with a circle to analyse, one that leaves the model and a polyline. */
const customs = {
  ...problem("V001"),
  customSearchPlanes: [{ cx: 40, cy: 60, radius: 40 }, { cx: 20, cy: 20, radius: 500 }],
  customSurfaces: [{ points: [[0, 30], [20, 18], [45, 18.5]] as [number, number][] }],
};

/** A 60° slope in clay: circles without equilibrium, some with a Bishop factor below the minimum. */
const steepClay = {
  coordinates: [[-30, -10], [-30, 10], [0, 10], [5.7735, 0], [35.7735, 0], [35.7735, -10]],
  materials: [{ name: "Clay", model: { kind: "undrained", unitWeight: 18, undrainedShearStrength: 40 } }],
} as unknown as SlopeDefinition;

/** A property of the result that shows the model is of its kind. */
type Shows = (r: AnalysisResult) => unknown;

const cases: [string, SlopeDefinition, Partial<AnalysisOptions>, Shows][] = [
  ["reinforcement", reinforced, { method: "Bishop" }, (r) => r.criticalSurface!.reinforcementForces?.some((f) => Object.is(f.fy, -0))],
  ["composite surfaces", onRock, { method: "Bishop", compositeSurfaces: true }, (r) => r.allSurfaces.some((s) => s.points)],
  ["custom surfaces, crack, minimum sizes", customs, { method: "Janbu", tensionCrackDepth: 3, minSlipArea: 40, minSlipDepth: 2 }, (r) => r.customSurfaces!.length === 3 && r.discardedBySize],
  ["water, Morgenstern-Price", problem("V063"), { method: "Morgenstern-Price" }, (r) => r.criticalSurface],
  ["circles left out with a lower Bishop factor", steepClay, { method: "Morgenstern-Price" }, (r) => r.warnings?.some((w) => w.code === "lower-bishop-factor")],
  ["non-circular", problem("V050b"), { method: "Morgenstern-Price", intersliceFunction: "constant", nonCircularOptimization: true }, (r) => r.criticalSurface!.points],
  ["both directions", problem("V001"), { method: "Bishop", bothDirections: true }, (r) => r.slidingDirection],
];

describe("an analysis on several threads gives the whole result of one thread", () => {
  for (const [label, canonical, extra, shows] of cases) {
    for (const orientation of ["ltr", "rtl"] as const) {
      it(`${label}, ${orientation}`, async () => {
        // (canonical coordinates slide to the right; "rtl": those of a model that slides to the left)
        const def: SlopeDefinition = { ...canonical, orientation };
        const options = { ...verificationOptions(extra.method!, extra), iterations: 200, refinedIterations: 100 } as AnalysisOptions;
        const one: AnalysisResult = runAnalysis(def, options);
        expect(shows(one)).toBeTruthy();
        for (const evaluators of [1, 3]) {
          const { pool, sent } = fakePool(evaluators, 41);
          const several = await runAnalysisAsync(def, options, (slope, d, o) => pool.analyse(slope, d, o));
          pool.close();
          expect(sent.planes).toBeGreaterThan(0);
          expect(sameBits({ ...one, elapsedMs: 0 }, { ...several, elapsedMs: 0 }, "", new Set())).toBeNull();
        }
      });
    }
  }
});
