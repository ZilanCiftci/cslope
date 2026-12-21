/**
 * Write packages/engine-rs/crates/cslope-py/tests/data/app-sheets.cslp: the
 * examples with their sheets, and one synthetic model with water, loads,
 * reinforcement, a pile, search limits, a color bar and a slice plot, each
 * with the result the app computes (the engine the app ships, through
 * @cslope/engine; the first 40 trial surfaces kept), saved by the app's writer. The result sheets of these
 * models drawn by the app's PDF export (src/features/pdf/sheet-library.test.ts)
 * and by the Python library (tests/test_plot.py) must be the same PDF,
 * creation date and file id aside: both tests hold them to the digests in
 * tests/data/app-sheets.json (`npx vitest run -u src/features/pdf/sheet-library.test.ts`
 * writes them). Run this script again after a change that moves results,
 * and commit the file.
 *
 *   bun scripts/make-sheet-fixture.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { initEngineSync, runAnalysis } from "@cslope/engine";

const require = createRequire(import.meta.url);
initEngineSync(readFileSync(require.resolve("@cslope/engine/wasm")));
const engineDir = join(import.meta.dirname, "../../engine");
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
Object.assign(globalThis, {
  __APP_VERSION__: readJson(join(import.meta.dirname, "../package.json")).version,
  __ENGINE_BUILD__: { version: readJson(join(engineDir, "package.json")).version, sourceHash: readJson(join(engineDir, "src/wasm/BUILD-INFO.json")).sourceHash },
});
const { writeProjectArchive } = await import("../src/features/project/cslp");
const { parseProjectData } = await import("../src/store/persistence");
const { BENCHMARK_MODELS } = await import("../src/store/benchmarks");
const { buildSlopeDTOFromModel } = await import("../src/store/helpers");
const { DEFAULT_ANALYSIS_LIMITS, DEFAULT_MATERIAL, DEFAULT_RESULT_VIEW_SETTINGS } = await import("../src/store/defaults");
const { newPile, newReinforcement } = await import("../src/utils/reinforcement");

const COORDS: [number, number][] = [[0, 0], [0, 10], [10, 10], [20, 5], [30, 5], [30, 0]];
const synthetic = {
  id: "model-synthetic",
  name: "Synthetic sheet",
  orientation: "ltr",
  projectInfo: { title: "Synthetic sheet", subtitle: "Water, loads and reinforcement", date: "2026-12-21" },
  coordinates: COORDS,
  materials: [
    { ...DEFAULT_MATERIAL, id: "clay", name: "Clay" },
    { ...DEFAULT_MATERIAL, id: "rock", name: "Rock", color: "#777777", model: { kind: "mohr-coulomb", unitWeight: 22, cohesion: 40, frictionAngle: 38 } },
  ],
  materialBoundaries: [{ id: "b", coordinates: [[0, 2], [30, 2]] }],
  regionMaterials: [{ point: [15, 1], materialId: "rock" }],
  piezometricLine: { enabled: true, lines: [{ id: "w", name: "W", color: "#3b82f6", coordinates: [[0, 7], [30, 4]] }], activeLineId: "w", materialAssignment: {} },
  udls: [{ id: "u", x1: 2, x2: 8, magnitude: 10 }],
  lineLoads: [{ id: "l", x: 26, magnitude: 40 }],
  reinforcements: [newReinforcement("r", "nail", COORDS, "ltr")],
  piles: [newPile("p", "pile", COORDS)],
  analysisLimits: { ...DEFAULT_ANALYSIS_LIMITS, enabled: true, entryLeftX: 2, entryRightX: 9, exitLeftX: 21, exitRightX: 29 },
  options: { method: "Morgenstern-Price", slices: 30, iterations: 300, refinedIterations: 100 },
  resultViewSettings: {
    ...DEFAULT_RESULT_VIEW_SETTINGS,
    surfaceDisplay: "all",
    viewLock: { bottomLeft: [-2, -2], topRight: [32, 14] },
    annotations: [
      ...DEFAULT_RESULT_VIEW_SETTINGS.annotations,
      { id: "c", type: "color-bar", x: 0.85, y: 0.3 },
      { id: "p", type: "plot", x: 0.5, y: 0.6 },
    ],
  },
};

const saved: Record<string, unknown>[] = [
  ...BENCHMARK_MODELS.map((m, i) => {
    const { result: _r, runState: _s, progress: _p, errorMessage: _e, ...rest } = m;
    void [_r, _s, _p, _e];
    return { ...(JSON.parse(JSON.stringify(rest)) as Record<string, unknown>), id: `model-${i + 1}` };
  }),
  JSON.parse(JSON.stringify(synthetic)) as Record<string, unknown>,
];

const file = parseProjectData({ version: 3, activeModelId: "model-1", models: saved, units: "SI" });
for (const m of file.models) {
  try {
    m.result = runAnalysis(buildSlopeDTOFromModel(m), m.options);
  } catch (e) {
    throw new Error(`${m.name}: ${(e as Error).message}`, { cause: e });
  }
  // The first 40 of the trial surfaces (the file stays small; both drawings read the same)
  m.result = { ...m.result, allSurfaces: m.result.allSurfaces.slice(0, 40) };
  m.runState = "done";
  m.progress = 1;
  m.errorMessage = null;
}
const bytes = await writeProjectArchive(file, { modified: new Date("2026-12-21T12:00:00Z"), created: "2026-12-21T12:00:00.000Z" });
const out = join(import.meta.dirname, "../../engine-rs/crates/cslope-py/tests/data/app-sheets.cslp");
writeFileSync(out, bytes);
console.log(`${out}: ${bytes.length} bytes, ${file.models.length} models: ${file.models.map((m) => `${m.name} F ${m.result?.minFOS.toFixed(4)}`).join("; ")}`);
