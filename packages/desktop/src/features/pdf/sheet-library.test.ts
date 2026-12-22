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
 *
 * The library's own part of the drawing is the fit of a model without a
 * sheet of its own (packages/render/src/fit.ts): the last tests.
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
import { FIT_SPAN, fittedViewBounds, plotFrameMm } from "../../../../render/src/fit";
import { jsPDF } from "jspdf";
import type { AnalysisResult } from "@cslope/engine";
import type { ResultViewSettings } from "../../store/types";
import { DEFAULT_RESULT_VIEW_SETTINGS } from "../../store/defaults";
import { CENTER_DOT_RADIUS_PX, styleMm } from "../rendering/style-spec";
import { computeInnerFrame, getPaperDimensions, sheetMmPerPx, virtualPaperFrame, SHEET_VIRTUAL_CANVAS_W } from "../view/paper";
import { computeViewLockFit } from "../view/fit";
import { fosLabelLayoutPdf } from "./pdf-drawing";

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

describe("the fit of a model without a sheet of its own (fit of the library's sheet)", () => {
  // A low slope, 15 m by 5 m; its critical circle's center lies above the crest.
  const SLOPE: [number, number][] = [[0, 0], [0, 5], [5, 5], [10, 2], [15, 2], [15, 0]];
  const circle = { cx: 9.35, cy: 7.74, radius: 5.79, fos: 2.008, entryPoint: [4.26, 5], exitPoint: [10.05, 2] };
  const resultOf = (criticalSurface: object) => ({ criticalSurface }) as unknown as AnalysisResult;
  const RESULT = resultOf(circle);
  const fit = (coordinates: [number, number][], result: AnalysisResult | null, rvs: ResultViewSettings) =>
    fittedViewBounds(coordinates, result, rvs, () => new jsPDF({ unit: "mm" }));
  const RVS: ResultViewSettings = DEFAULT_RESULT_VIEW_SETTINGS;
  const FRAME = plotFrameMm(RVS.paperFrame);
  const { paperSize, landscape } = RVS.paperFrame;
  const PAPER = getPaperDimensions(paperSize, landscape);

  /** Where the export draws a point of the model (mm on the paper) for a view: its own placement of a view (pdf-export.ts). */
  function onPaper(view: { xMin: number; xMax: number; yMin: number; yMax: number }) {
    const paper = virtualPaperFrame(paperSize, landscape);
    const canvasW = SHEET_VIRTUAL_CANVAS_W;
    const canvasH = (canvasW * PAPER.height) / PAPER.width;
    const fit = computeViewLockFit(computeInnerFrame(paper), { bottomLeft: [view.xMin, view.yMin], topRight: [view.xMax, view.yMax] }, canvasW, canvasH)!;
    const mmPerPx = sheetMmPerPx(paperSize, landscape);
    return (x: number, y: number): [number, number] => [
      (canvasW / 2 + (x + fit.offset[0]) * fit.scale - paper.x) * mmPerPx,
      (canvasH / 2 - (y + fit.offset[1]) * fit.scale - paper.y) * mmPerPx,
    ];
  }

  /** The F label's plate on the paper (mm) for a view, as the PDF lays it out. */
  function labelBox(view: Parameters<typeof onPaper>[0], rvs = RVS) {
    const worldToPdf = onPaper(view);
    const tf = { worldToPdf, canvasToPdf: (x: number, y: number): [number, number] => [x, y], mmPerPx: 1, paperW: 0, paperH: 0 };
    return fosLabelLayoutPdf(new jsPDF({ unit: "mm" }), tf, RESULT.criticalSurface!, 0, rvs.layerStyles?.fosLabel).box;
  }

  it("places the paper as the export does (the test's own check)", () => {
    // The plot frame's corners of a view are the frame's on the paper.
    const view = { xMin: -2, xMax: 17, yMin: -4, yMax: -4 + (19 * FRAME.h) / FRAME.w };
    const at = onPaper(view);
    const [left, bottom] = at(view.xMin, view.yMin);
    const [right, top] = at(view.xMax, view.yMax);
    expect(left).toBeCloseTo(FRAME.x, 6);
    expect(top).toBeCloseTo(FRAME.y, 6);
    expect(right).toBeCloseTo(FRAME.x + FRAME.w, 6);
    expect(bottom).toBeCloseTo(FRAME.y + FRAME.h, 6);
  });

  it("takes in the critical circle's center and its F label, centered with the model in the frame", () => {
    const view = fit(SLOPE, RESULT, RVS)!;
    expect(view).toBeDefined();
    // The view is the plot frame's shape.
    expect((view.xMax - view.xMin) / (view.yMax - view.yMin)).toBeCloseTo(FRAME.w / FRAME.h, 9);
    const at = onPaper(view);
    const label = labelBox(view);
    const dot = styleMm(CENTER_DOT_RADIUS_PX);
    const [cx, cy] = at(circle.cx, circle.cy);
    const [x0, y0] = at(0, 0);
    const [x1, y1] = at(15, 5);
    // The content: the model's exterior, the center's dot and the label's plate.
    const content = {
      left: Math.min(x0, cx - dot, label.left),
      right: Math.max(x1, cx + dot, label.right),
      top: Math.min(y1, cy - dot, label.top),
      bottom: Math.max(y0, cy + dot, label.bottom),
    };
    // The label stands above the model, to the right of the center.
    expect(label.bottom).toBeLessThan(y1);
    expect(label.left).toBeGreaterThan(cx);
    // In the frame with the margin of the export's fit, which the wider direction fills ...
    const spanX = (content.right - content.left) / FRAME.w;
    const spanY = (content.bottom - content.top) / FRAME.h;
    expect(Math.max(spanX, spanY)).toBeCloseTo(1 / FIT_SPAN, 9);
    // ... and centered in it.
    expect((content.left + content.right) / 2).toBeCloseTo(FRAME.x + FRAME.w / 2, 6);
    expect((content.top + content.bottom) / 2).toBeCloseTo(FRAME.y + FRAME.h / 2, 6);
  });

  it("without it, the label of that slope stood in the top margin of the fit, where the material table is", () => {
    // The export's own fit of the model alone (no view): the model centered, 1.3 times its extent in the frame.
    const scale = Math.min(FRAME.w / (15 * FIT_SPAN), FRAME.h / (5 * FIT_SPAN));
    const alone = { xMin: 7.5 - FRAME.w / scale / 2, xMax: 7.5 + FRAME.w / scale / 2, yMin: 2.5 - FRAME.h / scale / 2, yMax: 2.5 + FRAME.h / scale / 2 };
    const before = labelBox(alone);
    const after = labelBox(fit(SLOPE, RESULT, RVS)!);
    // The default table's top is at 6 % of the paper's height and its heading 18 mm high:
    // the label was beside the heading, and is now well below.
    expect(before.top - 0.06 * PAPER.height).toBeLessThan(18);
    expect(after.top - before.top).toBeGreaterThan(20);
  });

  it("draws a model as large as the export's fit does when the center is over it, smaller when the center is far off", () => {
    const scaleOf = (v: { xMin: number; xMax: number }) => FRAME.w / (v.xMax - v.xMin);
    const alone = Math.min(FRAME.w / (15 * FIT_SPAN), FRAME.h / (5 * FIT_SPAN));
    // (this slope is as wide as the frame allows: the center above it moves it down, at the same scale)
    expect(scaleOf(fit(SLOPE, RESULT, RVS)!)).toBeCloseTo(alone, 9);
    const high = fit(SLOPE, resultOf({ ...circle, cy: 40, radius: 38 }), RVS)!;
    expect(scaleOf(high)).toBeLessThan(alone * 0.5);
    expect(high.yMax).toBeGreaterThan(40);
    const right = fit(SLOPE, resultOf({ ...circle, cx: 30 }), RVS)!;
    expect(scaleOf(right)).toBeLessThan(alone * 0.6);
    expect(right.xMax).toBeGreaterThan(30);
  });

  it("fits what is drawn: the center's dot without the label, the label without the dot, a larger label", () => {
    const top = (rvs: ResultViewSettings) => fit(SLOPE, RESULT, rvs)!.yMax;
    const both = top(RVS);
    const dotOnly = top({ ...RVS, showFosLabel: false });
    const labelOnly = top({ ...RVS, showCentreMarker: false });
    const large = top({ ...RVS, layerStyles: { ...RVS.layerStyles, fosLabel: { fontSize: 48 } } });
    // (the label's plate reaches higher above the center than the dot)
    expect(dotOnly).toBeLessThan(both);
    expect(labelOnly).toBeCloseTo(both, 9);
    expect(large).toBeGreaterThan(both);
  });

  it("leaves the export's own fit of the model when neither is drawn", () => {
    expect(fit(SLOPE, RESULT, { ...RVS, showCentreMarker: false, showFosLabel: false })).toBeUndefined();
    // A non-circular surface has no center: its (cx, cy) is the moment axis, and its label stands on the ground.
    expect(fit(SLOPE, resultOf({ ...circle, cy: 40, points: [[4.26, 5], [7, 3], [10.05, 2]] }), RVS)).toBeUndefined();
    expect(fit(SLOPE, null, RVS)).toBeUndefined();
    expect(fit(SLOPE, resultOf({ ...circle, cy: Number.NaN }), RVS)).toBeUndefined();
  });
});
