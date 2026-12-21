/// <reference types="node" />
/**
 * The Python library draws the result sheet with this PDF export, bundled
 * into one script (packages/render, committed in
 * packages/engine-rs/crates/cslope-py/sheet). These tests keep the two from
 * drifting apart:
 *
 * - the committed bundle was built from the sources as they are
 *   (`bun packages/render/scripts/build.ts` rebuilds it);
 * - the bundle, run on its own as the library runs it (the engine's
 *   geometry functions given to it), draws the same PDF as the app's
 *   export for the models of tests/data/app-sheets.cslp;
 * - the app's PDFs of those models have the digests in
 *   tests/data/app-sheets.json, which the Python tests hold the library to
 *   (tests/test_plot.py). After a change to the drawing:
 *   `npx vitest run -u src/features/pdf/sheet-library.test.ts`.
 *
 * Compared without the creation date and the file id, which differ on every
 * export; the digests also with long decimals rounded (digestText).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  calculatePolygonArea,
  getYAtXStrict,
  isPointInPolygon,
  polygonizeRegions,
  suctionAngle,
} from "@cslope/engine";
import { readProjectBytes } from "../project/cslp";
import { mapModelToState } from "../../store/slices/modelsSlice";
import { isResultOutOfDate } from "../../store/out-of-date";
import { pdfExportDataOf, viewLockBounds, type PdfSource } from "./pdf-data";
import { renderVectorPdf } from "./pdf-export";
import { packageVersion, sha256, sourceHash } from "../../../../render/scripts/source-hash";

// (vitest runs from packages/desktop)
const REPO = join(process.cwd(), "../..");
const CRATE = join(REPO, "packages/engine-rs/crates/cslope-py");
const DATE = "2026-12-21";
const VERSION = "test";

/** The PDF (one character per byte, jsPDF's output) without its creation date and file id. */
function comparable(pdf: string): string {
  return pdf.replace(/\/CreationDate \(D:[^)]*\)/g, "").replace(/\/ID \[ <[0-9A-Fa-f]*> <[0-9A-Fa-f]*> \]/g, "");
}

/**
 * The PDF as the digests take it (tests/test_plot.py does the same): also
 * without the streams' lengths and the byte offsets (the cross-reference
 * table, startxref), and each number of more than six decimals
 * rounded to six. A coordinate is printed with 16 digits, and JavaScript
 * engines differ in the last bit of `Math.sin` and `Math.cos` (V8 here,
 * QuickJS with the engine's libm in the library), a millionth of a point
 * and less.
 */
function digestText(pdf: string): string {
  return comparable(pdf)
    .replace(/\/Length \d+/g, "/Length")
    .replace(/^\d{10} \d{5} ([fn]) $/gm, "$1")
    .replace(/startxref\n\d+/g, "startxref")
    .replace(/-?\d+\.\d{7,}/g, (n) => Number(n).toFixed(6));
}

async function models() {
  const file = await readProjectBytes(new Uint8Array(readFileSync(join(CRATE, "tests/data/app-sheets.cslp"))));
  return file.models;
}

/** The app's PDF of a model (Results › Export › PDF with the model active, its sheet's view lock). */
function appPdf(model: Awaited<ReturnType<typeof models>>[number]): string {
  const state = mapModelToState(model) as PdfSource;
  const data = pdfExportDataOf(state, {
    viewBounds: viewLockBounds(state.resultViewSettings),
    modelName: model.name,
    version: VERSION,
    date: DATE,
    outOfDate: isResultOutOfDate(state.result),
  });
  return renderVectorPdf(data!).output();
}

describe("the result sheet of the Python library", () => {
  it("is drawn by a bundle built from the drawing's sources as they are", () => {
    const info = JSON.parse(readFileSync(join(CRATE, "sheet/BUILD-INFO.json"), "utf8")) as {
      sourceHash: string;
      bundleSha256: string;
      sources: string[];
    };
    const jspdf = packageVersion(createRequire(join(process.cwd(), "package.json")).resolve("jspdf"));
    const rebuild = "rebuild it: bun packages/render/scripts/build.ts";
    expect(sha256(readFileSync(join(CRATE, "sheet/sheet.js"))), `sheet.js is not the build BUILD-INFO.json records; ${rebuild}`).toBe(info.bundleSha256);
    expect(sourceHash(REPO, info.sources, jspdf), `the sheet's sources changed; ${rebuild}`).toBe(info.sourceHash);
  });

  it("draws the app's PDF of each model, run on its own with the engine's geometry functions", async () => {
    const script = readFileSync(join(CRATE, "sheet/sheet.js"), "utf8");
    const context: Record<string, unknown> = {
      cslopeGeometry: {
        calculate_polygon_area: calculatePolygonArea,
        get_y_at_x_strict: (xs: number[], ys: number[], x: number) => getYAtXStrict([xs, ys], x),
        is_point_in_polygon: isPointInPolygon,
        polygonize_regions: polygonizeRegions,
        suction_angle: suctionAngle,
      },
      // (QuickJS has these; a bare Node context does not)
      atob,
      btoa,
    };
    runInNewContext(script, context);
    const sheet = context.cslopeSheet as { pdf(input: unknown): string };
    const all = await models();
    expect(all.length).toBeGreaterThan(5);
    for (const model of all) {
      const library = sheet.pdf(JSON.parse(JSON.stringify({ model, result: model.result, version: VERSION, date: DATE })));
      expect(comparable(library), model.name).toBe(comparable(appPdf(model)));
    }
  });

  it("has the digests the Python library is held to", async () => {
    const digests: Record<string, string> = {};
    for (const model of await models()) digests[model.name] = sha256(digestText(appPdf(model)));
    await expect(`${JSON.stringify(digests, null, 2)}\n`).toMatchFileSnapshot(join(CRATE, "tests/data/app-sheets.json"));
  });
});
