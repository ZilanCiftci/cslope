/**
 * The result sheet as PDF, for the Python library: a model of a project
 * (the app's model entry, as the app holds it after opening the file) and
 * its result in, the PDF's bytes out, drawn by the app's own PDF export
 * (packages/desktop/src/features/pdf). scripts/build.ts bundles this file
 * into one script that the library runs in its embedded JavaScript engine
 * as `cslopeSheet.pdf(input)`.
 *
 * Not drawn here: the placed drawings (they need a PDF reader and a
 * canvas) and the finite element layers (not in the app's PDF either).
 */
import "./stand-ins";
import { jsPDF } from "jspdf";
// (by path, as the drawing's files are imported: the bundle maps the engine
// to this checkout's sources the same way)
import type { AnalysisResult } from "../../engine/src/index";
import type { ModelEntry } from "../../desktop/src/store/types";
import { renderVectorPdf } from "../../desktop/src/features/pdf/pdf-export";
import { pdfExportDataOf, pdfSourceOfModel, viewLockBounds } from "../../desktop/src/features/pdf/pdf-data";
import { fittedViewBounds } from "./fit";

/** What `cslopeSheet.pdf` takes. */
export interface SheetInput {
  /** The model, as `Model.data` in Python (models/<id>/model.json as the app reads it). */
  model: ModelEntry;
  /** Its result (`AnalysisResult`, the model's coordinates). */
  result: AnalysisResult;
  /** The result was computed for other input: page 1 and the summary say so. */
  outOfDate?: boolean;
  /**
   * Fit the model to the sheet, ignoring the sheet's view lock: its
   * exterior and, where they are drawn, the critical circle's center and F
   * label (fit.ts).
   */
  fit?: boolean;
  /** The summary pages after the drawing; absent: the sheet's setting (on by default). */
  summaryPages?: boolean;
  /** The title line above the drawing; absent: the sheet's setting (on by default). */
  titleLine?: boolean;
  /** The program and version written on the summary pages. */
  version?: string;
  /** The export date (ISO), on the summary pages. */
  date: string;
}

/** The sheet of `input.model` with `input.result`: the PDF, one character per byte. */
export function pdf(input: SheetInput): string {
  const source = pdfSourceOfModel({ ...input.model, result: input.result });
  let rvs = source.resultViewSettings;
  if (input.fit) {
    rvs = { ...rvs };
    delete rvs.viewLock;
  }
  if (input.summaryPages !== undefined) rvs = { ...rvs, pdfSummaryPages: input.summaryPages };
  if (input.titleLine !== undefined) rvs = { ...rvs, pdfTitleLine: input.titleLine };
  const data = pdfExportDataOf(
    { ...source, resultViewSettings: rvs },
    {
      viewBounds: input.fit ? fittedViewBounds(source.coordinates, source.result, rvs, () => new jsPDF({ unit: "mm" })) : viewLockBounds(rvs),
      modelName: input.model.name,
      version: input.version,
      date: input.date,
      outOfDate: input.outOfDate ?? false,
    },
  );
  if (!data) throw new Error("The model has no result to draw");
  return renderVectorPdf(data).output();
}

(globalThis as { cslopeSheet?: unknown }).cslopeSheet = { pdf };
