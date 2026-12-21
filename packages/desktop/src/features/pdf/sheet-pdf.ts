/**
 * The result sheet as Results › Export › PDF draws it, for the menu and the
 * assistant's export_pdf: the part of the model in the sheet's plot frame
 * on screen (or its view lock), the drawings shown in results, the model's
 * name, the version and the date.
 */
import type { AppState } from "../../store/types";
import { isResultOutOfDate } from "../../store/out-of-date";
import { APP_VERSION } from "../../utils/app-version";
import type { PdfUnderlay } from "../drawings/pdf-underlay";
import { computeInnerFrame } from "../view/paper";
import { screenPaper } from "../view/screen-paper";
import { pdfExportDataOf, viewLockBounds } from "./pdf-data";
import type { PdfExportData } from "./pdf-export";

/** The world bounds of the sheet's plot frame as the result view shows it; undefined without a result view. */
export function innerFrameWorldBounds(state: AppState): { xMin: number; xMax: number; yMin: number; yMax: number } | undefined {
  if (state.resultViewScale <= 0) return undefined;
  const screen = screenPaper(state.resultViewSettings.paperFrame);
  if (!screen) return undefined;
  const { rect, pf } = screen;
  const inner = computeInnerFrame(pf);

  const vs = state.resultViewScale;
  const [ox, oy] = state.resultViewOffset;

  const xMin = (inner.x - rect.width / 2) / vs - ox;
  const xMax = (inner.x + inner.w - rect.width / 2) / vs - ox;
  const yMax = -(inner.y - rect.height / 2) / vs - oy;
  const yMin = -(inner.y + inner.h - rect.height / 2) / vs - oy;

  return { xMin, xMax, yMin, yMax };
}

/** Whether the export draws placed drawings (rendered first, which takes a moment). */
export function sheetHasUnderlays(state: AppState): boolean {
  return state.backgrounds.some((b) => b.visible && b.showInResults && b.opacity > 0);
}

/** What the PDF export draws of the active model; null without a result. */
export function sheetPdfData(state: AppState, underlays: PdfUnderlay[]): PdfExportData | null {
  return pdfExportDataOf(state, {
    viewBounds: viewLockBounds(state.resultViewSettings) ?? innerFrameWorldBounds(state),
    underlays,
    modelName: state.models.find((m) => m.id === state.activeModelId)?.name,
    version: APP_VERSION,
    date: new Date().toISOString().slice(0, 10),
    outOfDate: isResultOutOfDate(state.result),
  });
}
