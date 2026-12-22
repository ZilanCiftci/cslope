/**
 * The view of a sheet fitted to its model (`fit` of sheet.ts), when the
 * critical circle's center or its F label is drawn.
 *
 * The PDF export without a view fits the model's exterior alone, with 15 %
 * of it free on each side. A circle's center is mostly above the crest, so
 * for a low, wide slope the center and the label beside it landed outside
 * that fit: at the top of the sheet under the material table, or off it.
 * Here they are fitted with the model, as they are drawn (the Center and F
 * label layers of pdf-drawing.ts): the dot at the center and the label's
 * plate to the right of it are sizes on the paper (mm), whatever the scale,
 * so the scale is solved for, not read off a rectangle of the model.
 */
import type { AnalysisResult } from "../../engine/src/index";
import type { ResultViewSettings } from "../../desktop/src/store/types";
import type { PdfViewBounds } from "../../desktop/src/features/pdf/pdf-data";
import { fosLabelLayoutPdf } from "../../desktop/src/features/pdf/pdf-drawing";
import { CENTER_DOT_RADIUS_PX, styleMm } from "../../desktop/src/features/rendering/style-spec";
import { PLOT_MARGINS } from "../../desktop/src/store/defaults";
import { getPaperDimensions } from "../../desktop/src/features/view/paper";

/**
 * The share of the plot frame the fitted content takes in the direction
 * that decides the scale: the export's own fit of a model (pdf-export.ts,
 * `worldW * 1.3`).
 */
export const FIT_SPAN = 1.3;

/**
 * A PDF document to measure the label's text in (the caller makes it: jsPDF
 * is the app's package, which this file does not name).
 */
export type MeasureDocument = Parameters<typeof fosLabelLayoutPdf>[0];

/** Something drawn at a point of the model that reaches fixed distances on the paper from it (mm). */
interface Item {
  x: number;
  y: number;
  left: number;
  right: number;
  up: number;
  down: number;
}

/** The plot frame of a sheet on its paper (mm), as pdf-export.ts places it. */
export function plotFrameMm(paper: ResultViewSettings["paperFrame"]): { x: number; y: number; w: number; h: number } {
  const { width, height } = getPaperDimensions(paper.paperSize, paper.landscape);
  return {
    x: width * PLOT_MARGINS.L,
    y: height * PLOT_MARGINS.T,
    w: width * (1 - PLOT_MARGINS.L - PLOT_MARGINS.R),
    h: height * (1 - PLOT_MARGINS.T - PLOT_MARGINS.B),
  };
}

/**
 * How far the critical surface's F label reaches from its anchor on the
 * paper (mm), measured as the PDF draws it (its font, size and decimals).
 */
function labelReach(result: AnalysisResult, rvs: ResultViewSettings, measure: MeasureDocument): Omit<Item, "x" | "y"> {
  const identity = { worldToPdf: (x: number, y: number): [number, number] => [x, y], canvasToPdf: (x: number, y: number): [number, number] => [x, y], mmPerPx: 1, paperW: 0, paperH: 0 };
  const cs = result.criticalSurface!;
  const { box } = fosLabelLayoutPdf(measure, identity, cs, 0, rvs.layerStyles?.fosLabel);
  // (the identity transform: the box is about the anchor (cx, cy), y down)
  return { left: Math.max(0, cs.cx - box.left), right: Math.max(0, box.right - cs.cx), up: Math.max(0, cs.cy - box.top), down: Math.max(0, box.bottom - cs.cy) };
}

/**
 * What is drawn about the center of a circular critical surface, with the
 * layers that draw it on: the center's dot and the F label. Empty for a
 * non-circular surface (it has no center; its label stands on the ground)
 * and with both layers off.
 */
function centerItems(result: AnalysisResult, rvs: ResultViewSettings, measure: () => MeasureDocument): Item[] {
  const cs = result.criticalSurface;
  if (!cs || cs.points || !Number.isFinite(cs.cx) || !Number.isFinite(cs.cy)) return [];
  const items: Item[] = [];
  if (rvs.showCentreMarker) {
    const r = styleMm(rvs.layerStyles?.center?.size ?? CENTER_DOT_RADIUS_PX);
    items.push({ x: cs.cx, y: cs.cy, left: r, right: r, up: r, down: r });
  }
  if (rvs.showFosLabel) items.push({ x: cs.cx, y: cs.cy, ...labelReach(result, rvs, measure()) });
  return items;
}

/**
 * The largest scale (mm per m) at which the items span at most `room` mm
 * in one direction: `at` is an item's place (m), `before` and `after` how
 * far it reaches on the paper (mm) towards smaller and larger places.
 */
function largestScale(items: Item[], room: number, at: (i: Item) => number, before: (i: Item) => number, after: (i: Item) => number): number {
  let scale = Infinity;
  for (const a of items) {
    for (const b of items) {
      const d = at(a) - at(b);
      if (d > 0) scale = Math.min(scale, (room - after(a) - before(b)) / d);
    }
  }
  return scale;
}

/**
 * The part of the model a fitted sheet shows (m), so that the model's
 * exterior, the critical circle's center and its F label are all in the
 * plot frame, centered, with the margin of the export's own fit; undefined
 * when neither the center nor the label is drawn (the export then fits the
 * model as before) or nothing can be fitted. `measure` gives a PDF
 * document in mm to measure the label in, asked for only with a label.
 */
export function fittedViewBounds(
  coordinates: [number, number][],
  result: AnalysisResult | null,
  rvs: ResultViewSettings,
  measure: () => MeasureDocument,
): PdfViewBounds | undefined {
  if (!result || coordinates.length === 0) return undefined;
  const extra = centerItems(result, rvs, measure);
  if (extra.length === 0) return undefined;
  const xs = coordinates.map((c) => c[0]);
  const ys = coordinates.map((c) => c[1]);
  const corner = (x: number, y: number): Item => ({ x, y, left: 0, right: 0, up: 0, down: 0 });
  const items = [corner(Math.min(...xs), Math.min(...ys)), corner(Math.max(...xs), Math.max(...ys)), ...extra];

  const frame = plotFrameMm(rvs.paperFrame);
  const scale = Math.min(
    largestScale(items, frame.w / FIT_SPAN, (i) => i.x, (i) => i.left, (i) => i.right),
    largestScale(items, frame.h / FIT_SPAN, (i) => i.y, (i) => i.down, (i) => i.up),
  );
  if (!Number.isFinite(scale) || scale <= 0) return undefined;

  // The content's box on the paper (mm from the model's origin, y up), then the frame about its middle.
  const left = Math.min(...items.map((i) => i.x * scale - i.left));
  const right = Math.max(...items.map((i) => i.x * scale + i.right));
  const bottom = Math.min(...items.map((i) => i.y * scale - i.down));
  const top = Math.max(...items.map((i) => i.y * scale + i.up));
  const cx = (left + right) / 2;
  const cy = (bottom + top) / 2;
  return {
    xMin: (cx - frame.w / 2) / scale,
    xMax: (cx + frame.w / 2) / scale,
    yMin: (cy - frame.h / 2) / scale,
    yMax: (cy + frame.h / 2) / scale,
  };
}
