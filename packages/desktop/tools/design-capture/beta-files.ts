#!/usr/bin/env bun
/**
 * Writes the beta-test folder that beta-checklist.ts reads, from the
 * prepared models (models.ts) and the engine of this checkout:
 *
 *   cd packages/desktop && npx vite-node tools/design-capture/beta-files.ts <beta-test folder>
 *
 * (under Node, not Bun: the .gsz reader needs a DOMParser, here jsdom's)
 *
 * - files/<key>.json: each feature model as a project file, with its fixed
 *   circle; alla-funktioner.json with all of them; 00-design-review.json.
 * - files/<key>.stix, .slim, .gsz: each model as the app exports it.
 * - expected.json: for each model the factor of safety on its circle, of
 *   the search, and of each exported file imported again (with the notes
 *   of the export and the import and the method the import gets).
 * - variants.json: the factors of safety after the checklist's edits.
 *
 * The values come from the engine the app runs, so the checklist checks
 * that the app's windows, files and undo lead to the same analysis as the
 * same change made here on the model; it is not an independent check of
 * the engine (the verification problems are).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { JSDOM } from "jsdom";
import { analyseSlope, buildSlope, initEngine, type SlopeDefinition } from "@cslope/engine";
import { buildSlopeDTOFromModel } from "../../src/store/helpers";
import { serializeProject } from "../../src/store/persistence";
import { modelFromDefinition } from "../../src/store/definition-model";
import { modelToStix } from "../../src/features/project/stix/stix-write";
import { modelToSlim } from "../../src/features/project/sli/sli-write";
import { modelToGsz } from "../../src/features/project/gsz/gsz-write";
import { stixImports } from "../../src/features/project/importStix";
import { sliImports } from "../../src/features/project/importSli";
import { gszImports } from "../../src/features/project/importGsz";
import type { ImportedModel } from "../../src/features/project/importedModels";
import type { AppState, ModelEntry } from "../../src/store/types";
import { FEATURE_MODELS, featureModel, designReviewModel, type FeatureModel } from "./models";

// The .gsz reader parses XML with the browser's DOMParser.
(globalThis as { DOMParser?: unknown }).DOMParser ??= new JSDOM("").window.DOMParser;

const OUT = resolve(process.argv[2] ?? "beta-test");
const FILES = join(OUT, "files");

/** The lowest factor of safety of a model, as the app's worker computes it. */
function fos(model: ModelEntry): number {
  const slope = buildSlope(buildSlopeDTOFromModel(model));
  slope.updateAnalysisOptions(model.options);
  analyseSlope(slope);
  const all = slope.search.map((s) => s.fos).filter((f): f is number => f != null);
  if (!all.length) throw new Error(`"${model.name}" gave no factor of safety`);
  return Math.min(...all);
}

const round = (f: number) => Number(f.toFixed(4));
const project = (models: ModelEntry[]) => JSON.stringify(serializeProject({ activeModelId: models[0].id, models } as unknown as AppState), null, 1);
const write = (name: string, data: string | Uint8Array) => writeFileSync(join(FILES, name), data);

/** A feature model with its definition (and options) changed, on its circle. */
function variant(key: string, change: (def: SlopeDefinition, f: FeatureModel) => Partial<FeatureModel> | void): number {
  const f = FEATURE_MODELS.find((m) => m.key === key)!;
  const def = structuredClone(f.definition);
  const more = change(def, f) ?? {};
  return round(fos(featureModel({ ...f, definition: def, ...more })));
}

type Format = "stix" | "slim" | "gsz";
const EXPORT: Record<Format, (m: ModelEntry, key: string) => { bytes: Uint8Array; notes: string[] }> = {
  stix: (m) => modelToStix(m),
  slim: (m, key) => modelToSlim(m, key),
  gsz: (m) => modelToGsz(m),
};
const IMPORT: Record<Format, (bytes: Uint8Array, name: string) => Promise<ImportedModel[]>> = { stix: stixImports, slim: sliImports, gsz: gszImports };

async function main() {
  await initEngine();
  mkdirSync(FILES, { recursive: true });
  const expected: unknown[] = [];

  for (const f of FEATURE_MODELS) {
    const model = featureModel(f);
    write(`${f.key}.json`, project([model]));
    const imports: Record<string, unknown> = {};
    for (const fmt of ["stix", "slim", "gsz"] as const) {
      const { bytes, notes } = EXPORT[fmt](model, f.key);
      const name = `${f.key}.${fmt}`;
      write(name, bytes);
      const [imp] = await IMPORT[fmt](bytes, name);
      const imported = modelFromDefinition(imp.definition, { id: "imported", name: imp.name, options: imp.options });
      imports[fmt] = {
        exportNotes: notes,
        importNotes: imp.notes,
        method: imported.options?.method ?? "",
        fAsImported: round(fos(imported)),
        planes: imp.definition.customSearchPlanes?.length ?? 0,
      };
    }
    // The search with the circle kept as a custom surface, as "Only analyze these surfaces" unchecked leaves it.
    const search = featureModel({ ...f, definition: { ...f.definition, customSearchPlanes: f.circle ? [f.circle] : [], customPlanesOnly: false }, circle: null });
    const e = { key: f.key, title: f.title, fCircle: round(fos(model)), fSearch: round(fos(search)), imports };
    expected.push(e);
    console.log(`${f.key}: circle ${e.fCircle}, search ${e.fSearch}`);
  }
  write("alla-funktioner.json", project(FEATURE_MODELS.map((f) => featureModel(f))));

  const review = designReviewModel();
  write("00-design-review.json", project([review]));
  expected.push({ key: "00-design-review", title: review.name, fSearch: round(fos(review)) });

  const material = (def: SlopeDefinition, name: string) => def.materials.find((m) => m.name === name)!.model as Record<string, unknown>;
  const variants: Record<string, number> = {
    "01 ru 0.5": variant("01-ru", (d) => void (material(d, "Clay ru").ru = 0.5)),
    "01 ru tom": variant("01-ru", (d) => void delete material(d, "Clay ru").ru),
    "02 B̄ 1.0": variant("02-bbar-fill", (d) => void (material(d, "Clay").bBar = 1)),
    "02 B̄ tom": variant("02-bbar-fill", (d) => void delete material(d, "Clay").bBar),
    "02 fyllning ej last": variant("02-bbar-fill", (d) => void delete material(d, "Fill").bBarLoad),
    "03 utan stighöjdslinjer": variant("03-waternet", (d) => void delete d.waternet),
    "04 POP 20": variant("04-shansep-excavation", (d) => void (material(d, "Soft clay").pop = 20)),
    "04 Remove earlier stage": variant("04-shansep-excavation", (d) => {
      delete d.earlierStage;
      delete material(d, "Soft clay").yieldFromEarlierStage;
    }),
    "04 Use OCR instead": variant("04-shansep-excavation", (d) => {
      const m = material(d, "Soft clay");
      delete m.pop;
      delete m.yieldStress;
      delete m.yieldFromEarlierStage;
    }),
    "05 kvot 1.0": variant("05-excess-pore-pressure", (d) => void (d.udls![0].excessPorePressure![0].ratio = 1)),
    "05 utan portryck under last": variant("05-excess-pore-pressure", (d) => void delete d.udls![0].excessPorePressure),
    "06 utan snabb avsänkning": variant("06-rapid-drawdown", (d) => void delete d.rapidDrawdown),
    "07 kh 0.10": variant("07-seismic", (_d, f) => ({ options: { ...f.options, seismicHorizontal: 0.1 } })),
    "07 kh 0": variant("07-seismic", (_d, f) => ({ options: { ...f.options, seismicHorizontal: 0 } })),
    "08 vinkel 0": variant("08-inclined-line-load", (d) => void (d.lineLoads![0].angle = 0)),
    "08 vinkel -30": variant("08-inclined-line-load", (d) => void (d.lineLoads![0].angle = -30)),
    "08 utan linjelast": variant("08-inclined-line-load", (d) => void delete d.lineLoads),
  };

  writeFileSync(join(OUT, "expected.json"), JSON.stringify(expected, null, 1));
  writeFileSync(join(OUT, "variants.json"), JSON.stringify(variants, null, 1));
  console.log(`Wrote ${FEATURE_MODELS.length} models with their exports, expected.json and variants.json (${Object.keys(variants).length}) to ${OUT}`);
}

await main();
