import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ANALYSIS_OPTIONS,
  DEFAULT_FEM_SETTINGS,
  toCanonicalSlopeDefinition,
  type AnalysisOptions,
  type SlopeDefinition,
} from "@cslope/engine";
import type { AnalysisResponse } from "./messages";

const posted: AnalysisResponse[] = [];

beforeAll(async () => {
  (self as unknown as { postMessage: unknown }).postMessage = vi.fn(
    (msg: AnalysisResponse) => posted.push(msg),
  );
  await import("./analysis.worker");
});

function run(
  slope: SlopeDefinition,
  extra: Partial<AnalysisOptions> = {},
): AnalysisResponse {
  posted.length = 0;
  const handler = (self as unknown as { onmessage: (e: unknown) => void })
    .onmessage;
  handler({
    data: {
      type: "run-analysis",
      id: "t",
      slope: toCanonicalSlopeDefinition(slope),
      options: { ...DEFAULT_ANALYSIS_OPTIONS, iterations: 500, ...extra },
    },
  });
  return posted[posted.length - 1];
}

const T_ACADS: SlopeDefinition = {
  coordinates: [
    [0, -15],
    [0, 0],
    [20, 0],
    [40, -10],
    [50, -10],
    [50, -15],
  ],
  materials: [{ name: "M1", unitWeight: 20, frictionAngle: 19.6, cohesion: 3 }],
  udls: [{ magnitude: 10, x1: 5, x2: 15 }],
};

// A 1:2 cut in clay with a load behind the crest, facing left: the 3D circle comes back in model space
const CUT_RTL: SlopeDefinition = {
  orientation: "rtl",
  coordinates: [[0, -12], [0, -4], [6, -4], [14, 0], [20, 0], [20, -12]],
  materials: [{ name: "clay", model: { kind: "undrained", unitWeight: 18, undrainedShearStrength: 15 } }],
  regionAssignments: [{ point: [10, -8], materialName: "clay" }],
  udls: [{ magnitude: 20, x1: 15, x2: 19 }],
} as unknown as SlopeDefinition;

describe("analysis worker: 3D effects (SGI)", () => {
  it("adds F3D over the circular surfaces when switched on, its circle in model space", () => {
    const off = run(CUT_RTL, { method: "Morgenstern-Price", iterations: 300 });
    if (off.type !== "analysis-complete") throw new Error("analysis failed");
    expect(off.result.sgi3d).toBeUndefined();
    const on = run(CUT_RTL, {
      method: "Morgenstern-Price",
      iterations: 300,
      sgi3d: { enabled: true, length: 10, overstrongF2D: null, excludeMaterials: [] },
    });
    if (on.type !== "analysis-complete") throw new Error("analysis failed");
    const g = on.result.sgi3d!;
    expect(g.factorOfSafety).toBeGreaterThan(on.result.minFOS);
    expect(g.f2dCritical).toBeCloseTo(on.result.minFOS, 6);
    // the slope faces left: the circle's centre over the slope as drawn, right of its middle
    expect(g.critical.cx).toBeGreaterThan(10);
    expect(g.equation).toBe("2-1");
    // a model saved before the limit of F3D gets it: 1.25 × F2D, with the value before it alongside
    expect(g.capped).toBe(true);
    expect(g.factorOfSafety).toBe(1.25 * g.f2dCritical);
    const free = run(CUT_RTL, {
      method: "Morgenstern-Price",
      iterations: 300,
      sgi3d: { enabled: true, length: 10, overstrongF2D: null, excludeMaterials: [], capF3D: false },
    });
    if (free.type !== "analysis-complete") throw new Error("analysis failed");
    expect(free.result.sgi3d).toMatchObject({ capped: false, factorOfSafety: g.f3dUncapped, f3dUncapped: g.f3dUncapped, critical: g.critical });
    // a bad length reports an error and keeps the 2D result
    const bad = run(CUT_RTL, { method: "Morgenstern-Price", iterations: 300, sgi3d: { enabled: true, length: 0, overstrongF2D: null, excludeMaterials: [] } });
    if (bad.type !== "analysis-complete") throw new Error("analysis failed");
    expect(bad.result.sgi3d).toBeUndefined();
    expect(bad.result.sgi3dError).toMatch(/length/);
  }, 120000);
});

describe("analysis worker result", () => {
  it("passes on the result warnings: a boundary ending inside a region", () => {
    const msg = run(
      {
        ...T_ACADS,
        udls: [],
        materials: [
          { name: "M1", unitWeight: 20, frictionAngle: 19.6, cohesion: 3 },
          { name: "M2", unitWeight: 20, frictionAngle: 10, cohesion: 2 },
        ],
        materialBoundaries: [{ coordinates: [[0, -5], [45, -12]], materialName: "M2" }],
        regionAssignments: [{ point: [1, -1], materialName: "M1" }],
      },
      { method: "Bishop" },
    );
    expect(msg.type).toBe("analysis-complete");
    if (msg.type !== "analysis-complete") return;
    expect(msg.result.warnings?.map((w) => w.code)).toContain("dangling-boundary");
    expect(msg.result.warnings?.find((w) => w.code === "dangling-boundary")?.message).toBe(
      "Material boundary 1 ends inside a region and does not split it; check its end points.",
    );
  });

  it("passes on the warning of an exterior boundary that crosses itself, in the coordinates drawn", () => {
    // facing left: the analysis runs on the mirrored model
    const drawn = CUT_RTL.coordinates;
    const crossed = run({ ...CUT_RTL, coordinates: [drawn[0], drawn[1], drawn[2], drawn[4], drawn[3], drawn[5]] }, { method: "Bishop" });
    if (crossed.type !== "analysis-complete") throw new Error("analysis failed");
    expect(crossed.result.minFOS).toBeGreaterThan(0);
    expect(crossed.result.warnings?.[0]).toEqual({
      code: "outline-crosses-itself",
      message:
        "The exterior boundary crosses itself near (14.75, -1.5): the ground surface and the regions are not what its points show, and the factor of safety is not reliable. Check the order and the position of its points.",
    });
    const sound = run(CUT_RTL, { method: "Bishop" });
    if (sound.type !== "analysis-complete") throw new Error("analysis failed");
    expect(sound.result.warnings?.map((w) => w.code)).not.toContain("outline-crosses-itself");
  });

  it("sends the method's own effective normal force for each slice", () => {
    // Bishop on a circle, no loads: moment equilibrium about the centre
    // gives F = Σ (c·l + N′·tan φ) / Σ W·sin α with the solved N′ (the
    // ordinary-method estimate did not add up to the FOS).
    const msg = run({ ...T_ACADS, udls: [], lineLoads: [] }, { method: "Bishop" });
    expect(msg.type).toBe("analysis-complete");
    if (msg.type !== "analysis-complete") return;
    const slices = msg.result.criticalSlices;
    expect(slices.length).toBeGreaterThan(0);
    let resisting = 0;
    let driving = 0;
    for (const s of slices) {
      resisting += s.cohesion * s.baseLength + s.normalForce * Math.tan((s.frictionAngle * Math.PI) / 180);
      driving += (s.weight + (s.surfaceLoad ?? 0)) * Math.sin(s.alpha);
      expect(Number.isFinite(s.normalForce)).toBe(true);
    }
    // Within half a percent (the default solver tolerance is 0.001).
    expect(Math.abs(resisting / driving - msg.result.minFOS)).toBeLessThan(0.005 * msg.result.minFOS);
    const ordinary = slices.map((s) => (s.weight + (s.surfaceLoad ?? 0)) * Math.cos(s.alpha) - s.porePressure * s.baseLength);
    expect(slices.some((s, i) => Math.abs(s.normalForce - ordinary[i]) > 1)).toBe(true);
  });

  it("reports an error instead of FOS 0 when no surface is valid", () => {
    const msg = run({
      ...T_ACADS,
      udls: [],
      materials: [
        {
          name: "Rock",
          unitWeight: 25,
          frictionAngle: 0,
          cohesion: 0,
          model: { kind: "impenetrable", unitWeight: 25 },
        },
      ],
    });
    expect(msg.type).toBe("analysis-error");
  });
});

describe("both sliding directions", () => {
  // Ridge: steep 1:1 face on the left, gentle 2:1 face on the right; the
  // model's own direction (ltr) slides down the gentle face.
  const RIDGE: SlopeDefinition = {
    orientation: "ltr",
    coordinates: [[0, -10], [0, 0], [20, 0], [30, 10], [40, 10], [60, 0], [80, 0], [80, -10]],
    materials: [{ name: "S", unitWeight: 19, frictionAngle: 25, cohesion: 8 }],
    analysisLimits: { entryLeftX: 30, entryRightX: 40, exitLeftX: 60, exitRightX: 80 },
  };

  it("reports the steeper face, its direction and the other direction's FOS", () => {
    const one = run(RIDGE);
    const both = run(RIDGE, { bothDirections: true });
    if (one.type !== "analysis-complete" || both.type !== "analysis-complete") {
      throw new Error("analysis failed");
    }
    expect(one.result.slidingDirection).toBeUndefined();
    expect(both.result.slidingDirection).toBe("rtl");
    expect(both.result.minFOS).toBeLessThan(one.result.minFOS);
    expect(both.result.otherDirectionMinFOS).toBeCloseTo(one.result.minFOS, 9);
    const surf = both.result.criticalSurface!;
    expect(Math.max(surf.entryPoint[0], surf.exitPoint[0])).toBeLessThanOrEqual(40);
  });

  it("reports the error of the model's own direction instead of the other face", () => {
    // Limits that admit no surface: the user must see that, not a green
    // FOS from the opposite face.
    const noSurface = { ...RIDGE, analysisLimits: { entryLeftX: 70, entryRightX: 75, exitLeftX: 76, exitRightX: 80 } };
    expect(run(noSurface).type).toBe("analysis-error");
    expect(run(noSurface, { bothDirections: true }).type).toBe("analysis-error");
  });
});

describe("non-circular surfaces", () => {
  // ACADS 3 weak-layer slope, drawn right-to-left as entered.
  const WEAK: SlopeDefinition = {
    orientation: "rtl",
    coordinates: [[20, 20], [20, 27.75], [43, 27.75], [67.5, 40], [84, 40], [84, 20]],
    materials: [
      { name: "Soil", unitWeight: 18.84, frictionAngle: 20, cohesion: 28.5 },
      { name: "Weak", unitWeight: 18.84, frictionAngle: 10, cohesion: 0 },
      { name: "Below", unitWeight: 18.84, frictionAngle: 20, cohesion: 28.5 },
    ],
    materialBoundaries: [
      { coordinates: [[19, 27], [85, 27]], materialName: "" },
      { coordinates: [[19, 26.5], [85, 26.5]], materialName: "" },
    ],
    regionAssignments: [
      { point: [70, 35], materialName: "Soil" },
      { point: [30, 26.75], materialName: "Weak" },
      { point: [30, 23], materialName: "Below" },
    ],
    waterTable: { mode: "custom", value: [[20, 26.5], [84, 26.5]] },
  };

  it("optimisation returns a polyline in model space along the weak layer", () => {
    const circle = run(WEAK, { method: "Morgenstern-Price", iterations: 1000 });
    const opt = run(WEAK, { method: "Morgenstern-Price", iterations: 1000, nonCircularOptimization: true });
    if (circle.type !== "analysis-complete" || opt.type !== "analysis-complete") {
      throw new Error("analysis failed");
    }
    const surf = opt.result.criticalSurface!;
    expect(surf.points!.length).toBeGreaterThan(2);
    expect(opt.result.minFOS).toBeLessThan(circle.result.minFOS - 0.1);
    // Model space: the surface slides left, entry (crest) on the right.
    expect(surf.entryPoint[0]).toBeGreaterThan(surf.exitPoint[0]);
    expect(surf.points![0]).toEqual(surf.entryPoint);
    const lowest = Math.min(...surf.points!.map((p) => p[1]));
    expect(lowest).toBeGreaterThan(26.4);
    expect(lowest).toBeLessThan(27.1);
  });

  it("analyses a user polyline given in model space", () => {
    const msg = run(
      {
        ...WEAK,
        customSurfaces: [{ points: [[73.31, 40], [63.5, 27], [44, 26.5], [41.85, 27.75]] }],
        customPlanesOnly: true,
      },
      { method: "Morgenstern-Price" },
    );
    if (msg.type !== "analysis-complete") throw new Error("analysis failed");
    expect(msg.result.minFOS).toBeCloseTo(1.26, 2);
  });
});

describe("analysis worker: finite elements", () => {
  const fem = { ...DEFAULT_FEM_SETTINGS, enabled: true, elementSize: 2, refinementLevels: 0, limitAnalysis: false };

  it("posts the limit equilibrium result first, then the stages and trials, then the whole result", () => {
    const last = run(CUT_RTL, { fem });
    const partial = posted.findIndex((m) => m.type === "analysis-partial");
    expect(partial).toBe(0);
    const first = posted[0] as Extract<AnalysisResponse, { type: "analysis-partial" }>;
    expect(first.result.minFOS).toBeGreaterThan(0);
    expect(first.result.fem).toBeUndefined();
    const stages = posted.flatMap((m) => (m.type === "analysis-progress" && m.stage ? [m.stage] : []));
    expect(stages[0]).toBe("Finite elements: mesh and initial stresses");
    expect(stages[1]).toBe("Finite elements: strength reduction");
    expect(stages.some((s) => /^Finite elements: strength reduction, trial F = \d\.\d\d \(\d+\)$/.test(s))).toBe(true);
    expect(last.type).toBe("analysis-complete");
    const result = (last as Extract<AnalysisResponse, { type: "analysis-complete" }>).result;
    expect(result.minFOS).toBe(first.result.minFOS);
    expect(result.fem!.factorOfSafety).toBeGreaterThan(0);
  });

  it("gives the mesh of a slope facing left in model space, inside the soil", () => {
    const last = run(CUT_RTL, { fem }) as Extract<AnalysisResponse, { type: "analysis-complete" }>;
    const { x, y } = last.result.fem!;
    // ground of CUT_RTL: −4 up to x = 6, 0 from x = 14, the face between
    const ground = (px: number) => (px <= 6 ? -4 : px >= 14 ? 0 : -4 + (px - 6) / 2);
    for (let i = 0; i < x.length; i++) {
      expect(x[i]).toBeGreaterThanOrEqual(-1e-4);
      expect(x[i]).toBeLessThanOrEqual(20 + 1e-4);
      expect(y[i]).toBeLessThanOrEqual(ground(x[i]) + 1e-4);
    }
  });
});
