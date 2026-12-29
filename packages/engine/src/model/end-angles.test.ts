/**
 * The largest entry and exit angles (`maxEntryAngle`, `maxExitAngle`)
 * through the TypeScript API; the engine's own tests are in
 * cslope-engine/tests/end_angles_unit.rs.
 */

import { describe, it, expect } from "vitest";
import type { SlopeDefinition } from "../types/slope-definition";
import { runAnalysis } from "../api/run-analysis";
import { buildSlope } from "./build-slope";
import { toCanonicalSlopeDefinition } from "./canonical";
import { analyseSlope } from "./solvers";
import { DEFAULT_ANALYSIS_OPTIONS, type AnalysisOptions } from "../types/analysis";

// Centre (16, 12), radius 15, through the toe (25, 0): enters at 82.3° and
// leaves at 36.9° (asin 9/15).
const def: SlopeDefinition = {
  orientation: "ltr",
  coordinates: [[-10, -10], [-10, 10], [10, 10], [25, 0], [45, 0], [45, -10]],
  materials: [{ name: "soil", model: { kind: "mohr-coulomb", unitWeight: 20, cohesion: 10, frictionAngle: 30 } }],
  regionAssignments: [{ point: [0, 0], materialName: "soil" }],
  customSearchPlanes: [{ cx: 16, cy: 12, radius: 15 }],
  customPlanesOnly: true,
};
const run = (o: Partial<AnalysisOptions> = {}) => {
  const s = buildSlope(toCanonicalSlopeDefinition(def));
  s.updateAnalysisOptions({ ...DEFAULT_ANALYSIS_OPTIONS, method: "Bishop", ...o });
  analyseSlope(s);
  return s.search[0];
};

describe("the largest entry and exit angles", () => {
  it("leave a steeper surface out, with the reason", () => {
    const free = run();
    expect(free.fos).toBeGreaterThan(0);
    expect(run({ maxEntryAngle: 80 })).toMatchObject({ fos: null, rejection: "entry-too-steep" });
    expect(run({ maxExitAngle: 35 })).toMatchObject({ fos: null, rejection: "exit-too-steep" });
    expect(run({ maxEntryAngle: 83, maxExitAngle: 37 }).fos).toBe(free.fos);
  });

  it("are 0, no limit, when not set, and below 90°", () => {
    const s = buildSlope(toCanonicalSlopeDefinition(def));
    expect([s.maxEntryAngle, s.maxExitAngle]).toEqual([0, 0]);
    s.updateAnalysisOptions({ maxEntryAngle: 60, maxExitAngle: 30 });
    expect([s.maxEntryAngle, s.maxExitAngle]).toEqual([60, 30]);
    expect(() => s.updateAnalysisOptions({ maxEntryAngle: 90 })).toThrow(/maxEntryAngle/);
    expect(() => s.updateAnalysisOptions({ maxExitAngle: -1 })).toThrow(/maxExitAngle/);
  });

  it("have a warning when they are not set", () => {
    const codes = (o: Partial<AnalysisOptions>) =>
      (runAnalysis(def, { ...DEFAULT_ANALYSIS_OPTIONS, method: "Bishop", ...o }).warnings ?? []).map((w) => w.code);
    expect(codes({})).toContain("steep-drained-end");
    expect(codes({ maxEntryAngle: 85, maxExitAngle: 40 })).not.toContain("steep-drained-end");
  });
});
