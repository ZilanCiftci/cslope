import { describe, expect, it } from "vitest";
import { DEFAULT_ANALYSIS_OPTIONS, type AnalysisResult } from "@cslope/engine";
import { buildAnalysisSummary, methodText, strengthText, type AnalysisSummaryInput } from "./analysisSummary";
import { pdfSafeText } from "../pdf/pdf-summary";
import { DEFAULT_ANALYSIS_LIMITS, DEFAULT_MATERIAL } from "../../store/defaults";

const RESULT = {
  minFOS: 1.2346,
  maxFOS: 3,
  method: "Bishop",
  criticalSurface: { cx: 10, cy: 20, radius: 15, fos: 1.2346, entryPoint: [1, 5], exitPoint: [20, 0] },
  allSurfaces: [{ fos: 0.9 }, { fos: 1.2346 }, { fos: 2 }],
  criticalSlices: [],
  elapsedMs: 1,
} as unknown as AnalysisResult;

function input(over: Partial<AnalysisSummaryInput> = {}): AnalysisSummaryInput {
  return {
    result: RESULT,
    options: { ...DEFAULT_ANALYSIS_OPTIONS },
    analysisLimits: { ...DEFAULT_ANALYSIS_LIMITS, enabled: false },
    orientation: "ltr",
    piezometricLine: { enabled: true, lines: [], activeLineId: null, materialAssignment: {} },
    materials: [{ ...DEFAULT_MATERIAL }],
    udls: [],
    lineLoads: [],
    ...over,
  };
}

const section = (s: ReturnType<typeof buildAnalysisSummary>, title: string) => s.find((x) => x.title === title)!;
const value = (s: ReturnType<typeof buildAnalysisSummary>, title: string, label: string) =>
  section(s, title).rows!.find((r) => r.label === label)?.value;

describe("analysis summary", () => {
  it("lists the 3D effects with their options", () => {
    const sgi3d = {
      factorOfSafety: 1.034, f2dCritical: 0.92, equation: "2-4", capped: false, f3dUncapped: 1.034,
      critical: { cx: 4, cy: 2.5, radius: 6.8, f2d: 0.93, fp: 1.13, f3d: 1.034, drivingMoment: 917, endFaceArea: 23.5, endFaceMoment: 1020 },
      options: { length: 15, overstrongF2D: 2.49, excludeMaterials: ["Let"], capF3D: true }, warnings: [],
    };
    const s = buildAnalysisSummary(input({ result: { ...RESULT, sgi3d } as unknown as AnalysisResult }));
    expect(value(s, "3D effects (SGI Vägledning 8)", "F3D")).toBe("1.034");
    expect(value(s, "3D effects (SGI Vägledning 8)", "Adjacent stability")).toBe("finite, F2D,överstark,min = 2.49 (eq. 2-4)");
    expect(value(s, "3D effects (SGI Vägledning 8)", "Not in the end faces")).toBe("Let");
    expect(value(s, "3D effects (SGI Vägledning 8)", "Limit of F3D")).toBe("1.25 × F2D,krit,min");
    expect(value(s, "3D effects (SGI Vägledning 8)", "F3D without the limit")).toBeUndefined();
    const failed = buildAnalysisSummary(input({ result: { ...RESULT, sgi3dError: "No circular slip surface" } as unknown as AnalysisResult }));
    expect(value(failed, "3D effects (SGI Vägledning 8)", "Not computed")).toBe("No circular slip surface");
    expect(section(buildAnalysisSummary(input()), "3D effects (SGI Vägledning 8)")).toBeUndefined();
  });


  it("shows F3D before the limit when the limit took effect, and says when there is none", () => {
    const g = {
      factorOfSafety: 1.1, capped: true, f3dUncapped: 1.267, f2dCritical: 0.88, equation: "2-1",
      critical: { cx: 4, cy: 2.5, radius: 6.8, f2d: 0.904, fp: 1.388, f3d: 1.267, drivingMoment: 1300, endFaceArea: 43, endFaceMoment: 2202 },
      options: { length: 7, overstrongF2D: null, excludeMaterials: [], capF3D: true }, warnings: ["F3D was limited."],
    };
    const title = "3D effects (SGI Vägledning 8)";
    const summary = (sgi3d: object) => buildAnalysisSummary(input({ result: { ...RESULT, sgi3d } as unknown as AnalysisResult }));
    const s = summary(g);
    expect(value(s, title, "F3D")).toBe("1.100");
    expect(value(s, title, "F3D without the limit")).toBe("1.267");
    expect(value(s, title, "Limit of F3D")).toBe("1.25 × F2D,krit,min");
    expect(value(s, title, "Adjacent stability")).toBe("infinitely overstrong (eq. 2-1)");
    expect(value(s, title, "Warning")).toBe("F3D was limited.");
    const off = summary({ ...g, factorOfSafety: 1.267, capped: false, options: { ...g.options, capF3D: false } });
    expect(value(off, title, "F3D")).toBe("1.267");
    expect(value(off, title, "F3D without the limit")).toBeUndefined();
    expect(value(off, title, "Limit of F3D")).toBe("none");
  });

  it("lists the seismic coefficients, with a real minus sign", () => {
    const s = buildAnalysisSummary(input({ options: { ...DEFAULT_ANALYSIS_OPTIONS, seismicHorizontal: 0.1, seismicVertical: -0.05 } }));
    expect(value(s, "Loads and structures", "Seismic (pseudostatic)")).toBe("kh = 0.1 (+ in the sliding direction), kv = −0.05 (+ downward)");
    expect(section(buildAnalysisSummary(input()), "Loads and structures")).toBeUndefined();
  });

  it("shows the model's unit weight of water, 9.807 without a setting", () => {
    expect(value(buildAnalysisSummary(input()), "Water and tension crack", "Unit weight of water")).toBe("9.807 kN/m³");
    const s = buildAnalysisSummary(input({ options: { ...DEFAULT_ANALYSIS_OPTIONS, waterUnitWeight: 9.82 } }));
    expect(value(s, "Water and tension crack", "Unit weight of water")).toBe("9.82 kN/m³");
  });

  it("writes B̄ and rᵤ as the PDF font can print them", () => {
    expect(pdfSafeText("B̄ = 0.5; rᵤ = 0.2; x̄")).toBe("B̄ = 0.5; rᵤ = 0.2; x");
  });

  it("states the result, the method and characteristic values", () => {
    const s = buildAnalysisSummary(input());
    expect(value(s, "Result", "Minimum factor of safety")).toBe("1.235");
    expect(value(s, "Result", "Method")).toBe("Bishop simplified (moment equilibrium)");
    expect(value(s, "Result", "Critical surface")).toBe("circle, center (10, 20) m, radius 15 m");
    expect(value(s, "Result", "Surfaces analyzed")).toBe("3 (1 below 1.0)");
    expect(value(s, "Result", "Below minimum size")).toBeUndefined();
    const small = buildAnalysisSummary(input({ result: { ...RESULT, discardedBySize: 7 } }));
    expect(value(small, "Result", "Below minimum size")).toBe(
      "7 surfaces smaller than the minimum slip area or depth were skipped",
    );
    expect(value(s, "Search", "Search limits")).toBe("automatic");
    expect(value(s, "Partial factors", "Values")).toBe("characteristic (no partial factors)");
    expect(value(s, "Water and tension crack", "Piezometric lines")).toBe("none (no pore pressure)");
  });

  it("gives the crack depth of the critical surface and the strength in an automatic depth", () => {
    const crack = { x: 3, top: 10, bottom: 6.08, strength: "developed" as const };
    const options = { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackAuto: true, tensionCrackStrength: "developed" as const };
    const s = buildAnalysisSummary(input({ options, result: { ...RESULT, criticalSurface: { ...RESULT.criticalSurface!, crack } } }));
    expect(value(s, "Result", "Tension crack")).toBe("3.92 m (developed strength)");
    expect(value(s, "Water and tension crack", "Tension crack")).toBe(
      "Rankine depth from the soil at each entry, with developed strength (c/F, tan φ/F)",
    );
    const full = buildAnalysisSummary(input({ options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackAuto: true } }));
    expect(value(full, "Water and tension crack", "Tension crack")).toBe("Rankine depth from the soil at each entry");
    expect(value(full, "Result", "Tension crack")).toBeUndefined();
  });

  it("gives the largest entry and exit angles when they are set", () => {
    const s = buildAnalysisSummary(input({ options: { ...DEFAULT_ANALYSIS_OPTIONS, maxEntryAngle: 60, maxExitAngle: 27.5 } }));
    expect(value(s, "Search", "Largest entry angle")).toBe("60°");
    expect(value(s, "Search", "Largest exit angle")).toBe("27.5°");
    const none = buildAnalysisSummary(input({ options: DEFAULT_ANALYSIS_OPTIONS }));
    expect(value(none, "Search", "Largest entry angle")).toBeUndefined();
    expect(value(none, "Search", "Largest exit angle")).toBeUndefined();
  });

  it("warns of a Morgenstern-Price closest pair, not of an iteration limit", () => {
    const cs = { ...RESULT.criticalSurface!, converged: false, closestPair: true, equilibriumGap: 0.0196 };
    const s = buildAnalysisSummary(input({ result: { ...RESULT, criticalSurface: cs } }));
    const warnings = section(s, "Result").rows!.filter((r) => r.label === "Warning").map((r) => r.value);
    expect(warnings).toEqual(["No complete equilibrium: force equilibrium met within 0.020 (closest λ)"]);
    const unconverged = { ...RESULT.criticalSurface!, converged: false };
    const s2 = buildAnalysisSummary(input({ result: { ...RESULT, criticalSurface: unconverged } }));
    expect(value(s2, "Result", "Warning")).toBe("The critical surface did not converge within the iteration limit");
  });

  it("names the method options a checker needs", () => {
    expect(methodText({ ...DEFAULT_ANALYSIS_OPTIONS, method: "Janbu", janbuCorrection: true })).toContain("with correction factor f0");
    expect(methodText({ ...DEFAULT_ANALYSIS_OPTIONS, method: "Morgenstern-Price", intersliceFunction: "constant" })).toBe(
      "Morgenstern-Price (complete equilibrium), interslice function constant (Spencer)",
    );
  });

  it("marks design values and lists the partial factors", () => {
    const s = buildAnalysisSummary(
      input({
        options: { ...DEFAULT_ANALYSIS_OPTIONS, partialFactors: { cu: 1.5, cohesion: 1.3, tanPhi: 1.3, variableLoad: 1.3 } },
        udls: [{ x1: 8, x2: 2, magnitude: 10 }],
      }),
    );
    expect(value(s, "Result", "Over-design factor (design values)")).toBe("1.235");
    expect(value(s, "Partial factors", "γcu (undrained strength)")).toBe("1.5");
    expect(section(s, "Partial factors").note).toContain("material values in this summary are characteristic");
    const loads = section(s, "Loads and structures");
    expect(loads.table!.rows[0]).toEqual(["Distributed load", "x 2 to 8 m", "10 kPa"]);
    expect(loads.note).toContain("γQ = 1.3");
  });

  it("describes the water the analysis uses: complete lines, the main line, each material's line", () => {
    const line = (id: string, name: string, n = 2) => ({
      id,
      name,
      color: "#00f",
      coordinates: Array.from({ length: n }, (_, i) => [i * 10, 5] as [number, number]),
    });
    const clay = { ...DEFAULT_MATERIAL, id: "clay", name: "Clay" };
    const sand = { ...DEFAULT_MATERIAL, id: "sand", name: "Sand" };
    const s = buildAnalysisSummary(
      input({
        materials: [clay, sand],
        piezometricLine: {
          // "enabled" does not switch the water off in the analysis.
          enabled: false,
          lines: [line("a", "A"), line("b", "B"), line("c", "Unfinished", 1)],
          activeLineId: null,
          mainLineId: "b",
          materialAssignment: { clay: "a", sand: "c" },
          freeWater: false,
        },
        options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackDepth: 2, tensionCrackWater: 0.5 },
      }),
    );
    expect(value(s, "Water and tension crack", "Piezometric lines")).toBe("A, B");
    expect(value(s, "Water and tension crack", "Main line")).toContain("B");
    expect(value(s, "Water and tension crack", "Water above ground")).toBe("line clipped to the ground");
    expect(value(s, "Water and tension crack", "Tension crack")).toBe("2 m deep");
    expect(value(s, "Water and tension crack", "Water in crack")).toBe("50 % of the crack depth");
    const rows = section(s, "Materials (characteristic values)").table!.rows;
    expect(rows.map((r) => r[4])).toEqual(["A", "B"]);
  });

  it("reports both directions and custom surfaces", () => {
    const s = buildAnalysisSummary(
      input({
        result: { ...RESULT, slidingDirection: "rtl", otherDirectionMinFOS: 1.5 },
        options: { ...DEFAULT_ANALYSIS_OPTIONS, bothDirections: true },
      }),
    );
    expect(value(s, "Result", "Sliding direction")).toBe("towards -x (left)");
    expect(value(s, "Result", "Other direction")).toBe("1.500 (automatic search limits)");
    const custom = buildAnalysisSummary(input({ customPlanesOnly: true, customSurfaceCount: 2 }));
    expect(value(custom, "Search", "Surfaces")).toBe("custom surfaces only (2)");
    expect(value(custom, "Search", "Search limits")).toBeUndefined();
  });

  it("lists the result warnings", () => {
    const s = buildAnalysisSummary(
      input({
        result: {
          ...RESULT,
          warnings: [
            { code: "dangling-boundary", message: "Material boundary 2 ends inside a region and does not split it; check its end points.", boundaryIndex: 1 },
            { code: "low-m-alpha", message: "3 slices of the critical surface have m_α below 0.2 (steep base); the factor of safety may be unreliable.", count: 3 },
          ],
        },
      }),
    );
    const warnings = section(s, "Result").rows!.filter((r) => r.label === "Warning").map((r) => r.value);
    expect(warnings).toEqual([
      "Material boundary 2 ends inside a region and does not split it; check its end points.",
      "3 slices of the critical surface have m_α below 0.2 (steep base); the factor of safety may be unreliable.",
    ]);
  });

  it("writes the strength of each material model", () => {
    expect(strengthText({ kind: "mohr-coulomb", unitWeight: 18, cohesion: 5, frictionAngle: 30 })).toBe("c' = 5 kPa, φ' = 30°");
    expect(
      strengthText({ kind: "undrained", unitWeight: 16, undrainedShearStrength: 20, suRateOfChange: 1.5, suRefDepth: 3, suMax: 40 }),
    ).toBe("Su = 20 kPa, + 1.5 kPa/m below y = 3 m, maximum 40 kPa");
    expect(
      strengthText({ kind: "s-f-depth", unitWeight: 16, suRef: 10, depthRef: 0, rate: -1, suMax: 4, depthReference: "layer-top" }),
    ).toBe("Su = 10 kPa at 0 m below the layer top, -1 kPa/m with depth, minimum 4 kPa");
    expect(
      strengthText({ kind: "s-f-depth", unitWeight: 17, suRef: 11.4, depthRef: 0, rate: 1.14, depthReference: "layer-top", drainedCohesion: 1.14, drainedCohesionRate: 0.114, drainedFrictionAngle: 30 }),
    ).toBe("Su = 11.4 kPa at 0 m below the layer top, 1.14 kPa/m with depth; combined with c' = 1.14 kPa, 0.114 kPa/m with the same depth, φ' = 30°");
    expect(
      strengthText({ kind: "lime-cement-columns", unitWeight: 16, soilSu: 10, columnSu: 100, areaRatio: 0.2, columnCohesion: 20, columnFrictionAngle: 30 }),
    ).toBe("soil Su = 10 kPa; columns Su = 100 kPa, area ratio 0.2, drained c' = 20 kPa, φ' = 30°");
    expect(strengthText({ kind: "impenetrable", unitWeight: 22 })).toContain("impenetrable");
  });

  it("lists each custom surface with its factor of safety or why it has none", () => {
    const customSurfaces = [
      { kind: "circle", index: 0, surface: { ...RESULT.criticalSurface, fos: 0.664, customPlane: { kind: "circle", index: 0 } } },
      { kind: "circle", index: 1, reason: "the circle does not cut the ground twice" },
      { kind: "polyline", index: 0, surface: { ...RESULT.criticalSurface, radius: 0, fos: 1.5, points: [[1, 5], [8, 1], [20, 0]] } },
    ];
    const s = buildAnalysisSummary(input({ result: { ...RESULT, customSurfaces } as unknown as AnalysisResult }));
    expect(value(s, "Result", "Custom surface 1")).toBe("F = 0.664 (circle, center (10.00, 20.00) m, radius 15.00 m)");
    expect(value(s, "Result", "Custom surface 2")).toBe("no solution: the circle does not cut the ground twice");
    expect(value(s, "Result", "Custom surface 3")).toBe("F = 1.500 (non-circular, 3 points)");
    expect(section(buildAnalysisSummary(input()), "Result").rows!.some((r) => r.label.startsWith("Custom surface"))).toBe(false);
  });
});
