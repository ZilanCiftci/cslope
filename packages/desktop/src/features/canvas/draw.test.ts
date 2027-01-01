import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalysisResult, SliceData, SlipSurfaceResult } from "@cslope/engine";
import { DEFAULT_ANALYSIS_OPTIONS } from "@cslope/engine";
import { drawCanvas, editOverlayBoxes, femMeshEdges, POINT_LABEL_PLATE_ALPHA, type DrawCanvasParams } from "./draw";
import { segmentHitsBox } from "./label-layout";
import { layoutLoads } from "./overlay-geometry";
import { createRecordingContext, pathPoints, type PaintedPath } from "../../test/recording-context";
import {
  DEFAULT_ANALYSIS_LIMITS,
  DEFAULT_MATERIAL,
  DEFAULT_PIEZO_LINE,
  DEFAULT_PROJECT_INFO,
  DEFAULT_RESULT_VIEW_SETTINGS,
} from "../../store/defaults";
import { surfaceYAtX } from "../view/surface";
import { POINT_COLOR, POINT_COLOR_HOVER, POINT_RADIUS, RULER_SIZE_PX } from "./constants";
import {
  ENTRY_DOT_COLOR,
  EXIT_DOT_COLOR,
  LINE_LOAD_COLOR,
  MARKER_COLOR,
  PIEZO_COLOR,
  POND_COLOR,
  POND_ARROW_OPACITY,
  POND_ARROW_WIDTH_PX,
  POND_OPACITY,
  SLIP_SURFACE_OPACITY,
  CUSTOM_SURFACE_COLOR,
  CRITICAL_SURFACE_COLOR,
  GRID_COLOR,
  UDL_LOAD_COLOR,
  FOS_LABEL_FONT_PT,
  MM_PER_PT,
  RULER_Y_LABEL_BASELINE_MM,
  SHEET_SANS_FAMILY,
  CRITICAL_SURFACE_LINE_WIDTH_PX,
  CUSTOM_SURFACE_LINE_WIDTH_PX,
  STYLE_PX_PER_MM,
} from "../rendering/style-spec";
import { REINFORCEMENT_COLOR, PILE_COLOR } from "./reinforcement-draw";
import { INK_TOKENS, PRINT_INK, themeInk, type CanvasInk } from "./ink";
import { newPile, newReinforcement } from "../../utils/reinforcement";
import { fosColor, fosColorIn } from "../../utils/fos-color";
import * as fosColors from "../../utils/fos-color";
import { colorScaleOfBar } from "../annotations/colorScale";
import type { Annotation, ResultViewSettings } from "../../store/types";
import { computeRegions } from "../../utils/regions";
import { computePaperFrame, virtualPaperFrame } from "../view/paper";

const W = 800;
const H = 600;
const SCALE = 20;
const CX = 15; // world x at the canvas centre
const CY = 5; // world y at the canvas centre

const COORDS: [number, number][] = [
  [0, 0],
  [0, 10],
  [10, 10],
  [20, 5],
  [30, 5],
  [30, 0],
];

const worldToCanvas = (wx: number, wy: number, w: number, h: number): [number, number] => [
  w / 2 + (wx - CX) * SCALE,
  h / 2 - (wy - CY) * SCALE,
];
const canvasToWorld = (cx: number, cy: number, w: number, h: number): [number, number] => [
  (cx - w / 2) / SCALE + CX,
  -(cy - h / 2) / SCALE + CY,
];
const toC = (x: number, y: number) => worldToCanvas(x, y, W, H);

function baseParams(over: Partial<DrawCanvasParams> = {}): DrawCanvasParams {
  const coordinates = over.coordinates ?? COORDS;
  return {
    w: W,
    h: H,
    mode: "edit",
    result: null,
    resultViewSettings: { ...DEFAULT_RESULT_VIEW_SETTINGS, annotations: [] },
    orientation: "ltr",
    coordinates,
    materials: [{ ...DEFAULT_MATERIAL }],
    materialBoundaries: [],
    regionMaterials: [],
    selectedRegionKey: null,
    selectedAnnotationIds: [],
    selectedResultObject: null,
    projectInfo: DEFAULT_PROJECT_INFO,
    parameters: [],
    analysisLimits: { ...DEFAULT_ANALYSIS_LIMITS, enabled: false },
    udls: [],
    lineLoads: [],
    reinforcements: [],
    piles: [],
    piezometricLine: DEFAULT_PIEZO_LINE,
    viewScale: SCALE,
    mouseWorld: null,
    hoverHit: null,
    worldToCanvas,
    canvasToWorld,
    surfaceYAtX: (x) => surfaceYAtX(coordinates, x),
    ...over,
  };
}

/** The exterior boundary selected on the canvas (its handles and labels drawn), or one of its points. */
const EXTERIOR: DrawCanvasParams["selection"] = { object: { type: "exterior" }, point: null };
const exteriorPoint = (i: number): DrawCanvasParams["selection"] => ({ object: { type: "exterior" }, point: i });

function draw(over: Partial<DrawCanvasParams> = {}) {
  const rec = createRecordingContext(W, H);
  drawCanvas(rec.ctx, baseParams(over));
  return rec;
}

const close = (a: [number, number], b: [number, number], eps = 1e-6) =>
  Math.abs(a[0] - b[0]) < eps && Math.abs(a[1] - b[1]) < eps;

const hasPoints = (p: PaintedPath, pts: [number, number][]) => {
  const got = pathPoints(p);
  return got.length === pts.length && pts.every((q, i) => close(got[i], q));
};

// ── Result fixture: a circle through (entryX, 10) on the crest and (22, 5) ──
const CIRCLE = { cx: 15, cy: 14 };
const R = Math.hypot(22 - CIRCLE.cx, 5 - CIRCLE.cy);
const ENTRY_X = CIRCLE.cx - Math.sqrt(R * R - (10 - CIRCLE.cy) ** 2);

function surface(over: Partial<SlipSurfaceResult> = {}): SlipSurfaceResult {
  return {
    cx: CIRCLE.cx,
    cy: CIRCLE.cy,
    radius: R,
    fos: 1.234,
    entryPoint: [ENTRY_X, 10],
    exitPoint: [22, 5],
    converged: true,
    ...over,
  };
}

function slice(xLeft: number, xRight: number, extra: Partial<SliceData> = {}): SliceData {
  return {
    x: (xLeft + xRight) / 2,
    xLeft,
    xRight,
    width: xRight - xLeft,
    yTop: 10,
    yBottom: 5,
    height: 5,
    area: 5,
    alpha: 0.2,
    baseLength: xRight - xLeft,
    weight: 90,
    cohesion: 12,
    frictionAngle: 0,
    normalForce: 80,
    shearForce: 12 * (xRight - xLeft),
    porePressure: 0,
    baseMaterial: {} as unknown as SliceData["baseMaterial"],
    ...extra,
  };
}

function result(over: Partial<AnalysisResult> = {}): AnalysisResult {
  const critical = surface();
  return {
    minFOS: 1.234,
    maxFOS: 1.8,
    criticalSurface: critical,
    allSurfaces: [critical],
    criticalSlices: [],
    method: "Bishop",
    elapsedMs: 1,
    ...over,
  };
}

/**
 * The paper zoom at which the sheet on this canvas is as wide as the PDF's
 * virtual page (sheetPxScale 1): the sizes the sheet gives in logical px
 * are drawn at those px.
 */
const UNIT_SHEET_ZOOM = virtualPaperFrame("A4", true).w / computePaperFrame(W, H, "A4", true).w;
/** Screen px per mm of the A4 paper at that zoom: the PDF's sizes in mm on this sheet. */
const PX_PER_MM = virtualPaperFrame("A4", true).w / 297;
/** A width or size in style px (1 px = 0.1 mm on the paper) on this sheet. */
const stylePx = (px: number) => (px / STYLE_PX_PER_MM) * PX_PER_MM;
/** Whether a path is stroked `px` style px wide. */
const strokedAt = (p: PaintedPath, px: number) => Math.abs(p.state.lineWidth - stylePx(px)) < 1e-9;

function rvs(over: Partial<ResultViewSettings> = {}): ResultViewSettings {
  return {
    ...DEFAULT_RESULT_VIEW_SETTINGS,
    paperFrame: { ...DEFAULT_RESULT_VIEW_SETTINGS.paperFrame, zoom: UNIT_SHEET_ZOOM },
    annotations: [],
    showSlices: false,
    showFosLabel: false,
    showCentreMarker: false,
    ...over,
  };
}

describe("drawCanvas — edit mode", () => {
  it("keeps save/restore balanced", () => {
    const rec = draw({ selection: EXTERIOR });
    expect(rec.depth()).toBe(0);
  });

  it("strokes the exterior boundary through the transformed vertices", () => {
    const rec = draw();
    const outline = rec.strokes().find((p) => hasPoints(p, COORDS.map(([x, y]) => toC(x, y))));
    expect(outline).toBeDefined();
    expect(outline!.segments.at(-1)).toEqual({ op: "closePath" });
  });

  it("fills the material region with the material colour, clipped to the model", () => {
    const rec = draw();
    const fills = rec.fills(DEFAULT_MATERIAL.color);
    expect(fills).toHaveLength(1);
    const xs = pathPoints(fills[0]).map((p) => p[0]);
    expect(Math.min(...xs)).toBeCloseTo(toC(0, 0)[0], 6);
    expect(Math.max(...xs)).toBeCloseTo(toC(30, 0)[0], 6);
    expect(rec.callsOf("clip").length).toBeGreaterThan(0);
  });

  it("does not fill the soil when soil colours are hidden", () => {
    const rec = draw({ resultViewSettings: rvs({ showSoilColor: false }) });
    expect(rec.fills(DEFAULT_MATERIAL.color)).toHaveLength(0);
  });

  it("fills a ring around a closed lens even-odd and the lens in its own material", () => {
    const sand = { ...DEFAULT_MATERIAL, id: "sand", color: "#eedd88" };
    const lens = {
      id: "lens",
      coordinates: [
        [5, 2],
        [10, 2],
        [10, 4],
        [5, 4],
        [5, 2],
      ] as [number, number][],
    };
    const rec = draw({
      materials: [{ ...DEFAULT_MATERIAL }, sand],
      materialBoundaries: [lens],
      regionMaterials: [{ point: [7, 3], materialId: "sand" }],
    });
    const outer = rec.fills(DEFAULT_MATERIAL.color);
    expect(outer).toHaveLength(1);
    expect(outer[0].fillRule).toBe("evenodd");
    // The hole's vertices are part of the outer path.
    expect(pathPoints(outer[0]).some((p) => close(p, toC(5, 2)))).toBe(true);
    const inner = rec.fills("#eedd88");
    expect(inner).toHaveLength(1);
    expect(inner[0].fillRule).toBe("nonzero");
  });

  it("outlines the region whose material is being chosen (the picker is open)", () => {
    const lens = {
      id: "lens",
      coordinates: [
        [5, 2],
        [10, 2],
        [10, 4],
        [5, 4],
        [5, 2],
      ] as [number, number][],
    };
    const regions = computeRegions(COORDS, [lens], [], DEFAULT_MATERIAL.id);
    const ring = regions.find((r) => r.holes?.length)!;
    const selected = draw({ materialBoundaries: [lens], selectedRegionKey: ring.regionKey });
    const outline = selected.strokes().filter((p) => p.state.lineWidth === 6);
    expect(outline).toHaveLength(1);
    // Clipped to the region (even-odd so the hole stays clear).
    expect(selected.paths.some((p) => p.kind === "clip" && p.fillRule === "evenodd")).toBe(true);
    const idle = draw({ materialBoundaries: [lens], selectedRegionKey: null });
    expect(idle.strokes().filter((p) => p.state.lineWidth === 6)).toHaveLength(0);
    // Not in the result.
    const result = draw({ materialBoundaries: [lens], selectedRegionKey: ring.regionKey, mode: "result" });
    expect(result.strokes().filter((p) => p.state.lineWidth === 6)).toHaveLength(0);
  });

  it("hatches and labels high-strength materials", () => {
    const hs = {
      ...DEFAULT_MATERIAL,
      model: { kind: "high-strength", unitWeight: 20 },
    } as DrawCanvasParams["materials"][number];
    const rec = draw({ materials: [hs] });
    expect(rec.textStrings()).toContain("HS");
    // Two crossing line families, each a single path of many segments.
    const hatch = rec.strokes("#555555");
    expect(hatch).toHaveLength(2);
    for (const p of hatch) expect(pathPoints(p).length).toBeGreaterThan(10);
    const dir = ([a, b]: [number, number][]) => Math.atan2(b[1] - a[1], b[0] - a[0]) * (180 / Math.PI);
    expect(dir(pathPoints(hatch[0]))).toBeCloseTo(45, 6);
    expect(dir(pathPoints(hatch[1]))).toBeCloseTo(-45, 6);
  });

  it("draws vertices large with coordinate labels only while editing the exterior", () => {
    const editing = draw({ selection: EXTERIOR });
    const dots = editing.callsOf("arc");
    expect(dots).toHaveLength(COORDS.length);
    expect(dots.every((c) => c.args[2] === POINT_RADIUS)).toBe(true);
    expect(editing.textStrings()).toContain("(20.0, 5.0)");
    // Upper points are labelled above, outside the fill, clear of the
    // boundary next to the point (here up and right, off the slope face).
    const [px, py] = toC(20, 5);
    const label = editing.findText("(20.0, 5.0)")!;
    expect(label.y).toBeLessThan(py);
    expect(label.x).toBeGreaterThan(px - 60);
    // Points at the bottom of the boundary are labelled below, outside the fill.
    expect(editing.findText("(30.0, 0.0)")!.y).toBeGreaterThan(toC(30, 0)[1]);
    // No plate crosses a boundary edge.
    const plates = editing.callsOf("fillRect").filter((c) => c.state.globalAlpha === POINT_LABEL_PLATE_ALPHA);
    const edges = COORDS.map((a, i) => [...toC(...a), ...toC(...COORDS[(i + 1) % COORDS.length])] as const);
    for (const c of plates) {
      const [x, y, w, h] = c.args as number[];
      for (const e of edges) expect(segmentHitsBox(e, { left: x, top: y, right: x + w, bottom: y + h })).toBe(false);
    }

    const idle = draw();
    expect(idle.callsOf("arc").every((c) => c.args[2] === 3)).toBe(true);
    expect(idle.textStrings().some((t) => t.startsWith("("))).toBe(false);
  });

  it("keeps coordinate labels clear of the rulers and the canvas edge", () => {
    // Points pushed to the left and bottom edges of the canvas.
    const coordinates: [number, number][] = [
      canvasToWorld(4, H - 4, W, H),
      canvasToWorld(4, 300, W, H),
      canvasToWorld(W - 4, 300, W, H),
      canvasToWorld(W - 4, H - 4, W, H),
    ];
    const rec = draw({ selection: EXTERIOR, coordinates });
    const labels = rec.callsOf("fillText").filter((c) => String(c.args[0]).startsWith("("));
    expect(labels).toHaveLength(4);
    for (const c of labels) {
      const [, x, y] = c.args as [string, number, number];
      expect(x).toBeGreaterThanOrEqual(RULER_SIZE_PX);
      expect(x).toBeLessThan(W - 20);
      expect(y).toBeLessThan(H - RULER_SIZE_PX);
    }
  });

  /** Boxes of the drawn coordinate labels (6 px per character, 3 px padding). */
  const labelBoxes = (rec: ReturnType<typeof draw>) =>
    rec.texts
      .filter((t) => t.text.startsWith("("))
      .map((t) => ({ text: t.text, left: t.x - 3, right: t.x + t.text.length * 6 + 3, top: t.y - 7, bottom: t.y + 6 }));
  const overlap = (a: { left: number; right: number; top: number; bottom: number }, b: typeof a) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  it("places labels of close points so they don't overlap, leaving out those with no room", () => {
    // Steps 0.2 m (4 px) apart along the crest: the labels can't all fit.
    const crest = Array.from({ length: 14 }, (_, k) => [10 + 0.2 * k, 10] as [number, number]);
    const coordinates: [number, number][] = [[0, 0], [0, 10], ...crest, [20, 5], [30, 5], [30, 0]];
    const rec = draw({ selection: EXTERIOR, coordinates });
    const boxes = labelBoxes(rec);
    expect(boxes.length).toBeGreaterThan(5);
    expect(boxes.length).toBeLessThan(coordinates.length);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i], boxes[j])).toBe(false);
    }
    // Labels don't cover a vertex.
    for (const b of boxes) {
      for (const [x, y] of coordinates) {
        const [px, py] = toC(x, y);
        expect(overlap(b, { left: px - 5, right: px + 5, top: py - 5, bottom: py + 5 })).toBe(false);
      }
    }
    // A hovered point always shows its label.
    for (let i = 2; i <= 6; i++) {
      const hovered = draw({ selection: EXTERIOR, coordinates, hoverHit: { kind: "external", index: i } });
      expect(hovered.textStrings()).toContain(`(${coordinates[i][0].toFixed(1)}, ${coordinates[i][1].toFixed(1)})`);
      const selected = draw({ selection: exteriorPoint(i), coordinates });
      expect(selected.textStrings()).toContain(`(${coordinates[i][0].toFixed(1)}, ${coordinates[i][1].toFixed(1)})`);
    }
  });

  it("keeps coordinate labels off the ground line, its entry/exit dots and interior boundaries", () => {
    const rec = draw({
      selection: EXTERIOR,
      analysisLimits: { enabled: true, entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 },
      materialBoundaries: [{ id: "b", coordinates: [[0, 6], [16, 6], [30, 3]] }],
    });
    const dots = rec
      .fills()
      .filter((p) => p.segments[0].op === "arc" && [ENTRY_DOT_COLOR.hex, EXIT_DOT_COLOR.hex].includes(p.state.fillStyle))
      .map((p) => pathPoints(p)[0]);
    expect(dots.length).toBeGreaterThan(10);
    const boundary = [toC(0, 6), toC(16, 6), toC(30, 3)];
    const lines = [
      ...COORDS.map((a, i) => [...toC(...a), ...toC(...COORDS[(i + 1) % COORDS.length])] as const),
      [...boundary[0], ...boundary[1]] as const,
      [...boundary[1], ...boundary[2]] as const,
    ];
    const boxes = labelBoxes(rec);
    expect(boxes).toHaveLength(COORDS.length);
    for (const b of boxes) {
      for (const [x, y] of dots) expect(overlap(b, { left: x - 2.5, right: x + 2.5, top: y - 2.5, bottom: y + 2.5 })).toBe(false);
      for (const l of lines) expect(segmentHitsBox(l, b)).toBe(false);
    }
  });

  it("draws vertex dots over the search-limit markers, the triangle kept at its bar", () => {
    const rec = draw({
      selection: EXTERIOR,
      analysisLimits: { enabled: true, entryLeftX: 0, entryRightX: 8, exitLeftX: 21, exitRightX: 30 },
    });
    const [vx, vy] = toC(0, 10);
    // The tip at the bar (the limit), outside the range: it does not jump away from the dot.
    const triangle = rec.paths.findIndex((p) => p.kind === "fill" && p.segments.length === 4 && close(pathPoints(p)[0], [vx, vy]));
    const dot = rec.paths.findIndex((p) => p.kind === "fill" && p.segments[0].op === "arc" && close(pathPoints(p)[0], [vx, vy]));
    expect(triangle).toBeGreaterThanOrEqual(0);
    expect(Math.max(...pathPoints(rec.paths[triangle]).map((q) => q[0]))).toBeLessThanOrEqual(vx + 1e-9);
    // Drawn over it.
    expect(dot).toBeGreaterThan(triangle);
  });

  it("leaves out the labels of points off the screen instead of stacking them at the edge", () => {
    // Zoomed in on the toe: the crest corners are far outside the view.
    const zoom = 200;
    const toZ = (wx: number, wy: number, w: number, h: number): [number, number] => [w / 2 + (wx - 20) * zoom, h / 2 - (wy - 5) * zoom];
    const fromZ = (cx: number, cy: number, w: number, h: number): [number, number] => [(cx - w / 2) / zoom + 20, -(cy - h / 2) / zoom + 5];
    const rec = draw({ selection: EXTERIOR, worldToCanvas: toZ, canvasToWorld: fromZ, viewScale: zoom });
    expect(rec.textStrings().filter((t) => t.startsWith("("))).toEqual(["(20.0, 5.0)"]);
  });

  it("lets a hovered duplicate label show without taking space from the others", () => {
    // Two coincident vertices: one label; hovering the second doesn't move the rest.
    const coordinates: [number, number][] = [[0, 0], [0, 10], [10, 10], [10, 10], [20, 5], [30, 5], [30, 0]];
    const plain = draw({ selection: EXTERIOR, coordinates });
    const hovered = draw({ selection: EXTERIOR, coordinates, hoverHit: { kind: "external", index: 3 } });
    const pos = (rec: ReturnType<typeof draw>) =>
      rec.texts.filter((t) => t.text.startsWith("(") && t.text !== "(10.0, 10.0)").map((t) => [t.text, t.x, t.y]);
    expect(pos(hovered)).toEqual(pos(plain));
    expect(hovered.texts.filter((t) => t.text === "(10.0, 10.0)").length).toBe(2);
  });

  it("reserves the hovered UDL edge arrow drawn between the spaced arrows", () => {
    // Touching strips: the arrow at x = 4 is drawn only while hovered.
    const udls = [
      { id: "u1", x1: 1, x2: 4, magnitude: 10 },
      { id: "u2", x1: 4, x2: 8, magnitude: 10 },
    ];
    const p = baseParams({ udls, hoverHit: { kind: "udl", udlId: "u2", handle: "x1" } });
    const ctx = createRecordingContext(W, H).ctx;
    const loads = layoutLoads(ctx, { w: W, h: H, coordinates: COORDS, worldToCanvas, surfaceYAtX: p.surfaceYAtX }, udls, [], p.hoverHit);
    const hoveredArrow = loads.udlGroups[0].arrows.find((a) => a.hover)!;
    expect(hoveredArrow).toBeDefined();
    const boxes = editOverlayBoxes(ctx, p, { loads });
    expect(boxes.some((b) => b.left <= hoveredArrow.cx && b.right >= hoveredArrow.cx && b.bottom >= hoveredArrow.cy)).toBe(true);
  });

  it("keeps coordinate labels off search-limit markers, loads and water-table symbols", () => {
    const rec = draw({
      selection: EXTERIOR,
      analysisLimits: { enabled: true, entryLeftX: 10, entryRightX: 8, exitLeftX: 20, exitRightX: 28 },
      lineLoads: [{ id: "l1", x: 30, magnitude: 50 }],
      piezometricLine: {
        ...DEFAULT_PIEZO_LINE,
        lines: [{ id: "w1", name: "W1", color: "#1a3a8a", coordinates: [[0, 8], [20, 5]] }],
        activeLineId: "w1",
      },
    });
    const [mx, my] = toC(10, 10);
    const [lx, ly] = toC(30, 5);
    const [wx, wy] = toC(10, 6.5);
    const keepOut = [
      { left: mx - 1, right: mx + 1, top: my - 10, bottom: my + 10 }, // marker bar at the crest vertex
      { left: lx - 1, right: lx + 1, top: ly - 38, bottom: ly }, // line-load shaft at the toe vertex
      { left: wx - 6, right: wx + 6, top: wy - 10, bottom: wy }, // water-table symbol
    ];
    const boxes = labelBoxes(rec);
    expect(boxes.map((b) => b.text)).toContain("(10.0, 10.0)");
    for (const b of boxes) for (const k of keepOut) expect(overlap(b, k)).toBe(false);
  });

  it("draws the water before a rapid drawdown dashed, with its label, only when set", () => {
    const line: [number, number][] = [[0, 9], [30, 9]];
    const isBefore = (p: PaintedPath) => hasPoints(p, line.map(([x, y]) => toC(x, y)));
    const rec = draw({ piezometricLine: { ...DEFAULT_PIEZO_LINE, rapidDrawdown: { waterBefore: line } } });
    const stroke = rec.strokes(PIEZO_COLOR.hex).find(isBefore);
    expect(stroke?.state.lineDash.length).toBeGreaterThan(0);
    expect(rec.texts.map((t) => t.text)).toContain("before drawdown");
    const none = draw();
    expect(none.strokes(PIEZO_COLOR.hex).some(isBefore)).toBe(false);
    expect(none.texts.map((t) => t.text)).not.toContain("before drawdown");
  });

  it("draws imported head lines dash-dotted in their own colour with a label, reference lines faintly, only when set", () => {
    const head: [number, number][] = [[0, 7], [15, 6], [30, 3]];
    const ref: [number, number][] = [[0, 2], [30, 2]];
    const isHead = (p: PaintedPath) => hasPoints(p, head.map(([x, y]) => toC(x, y)));
    const isRef = (p: PaintedPath) => hasPoints(p, ref.map(([x, y]) => toC(x, y)));
    const rec = draw({ waternet: { headLines: [{ id: "PL1", points: head }], referenceLines: [{ points: ref, topHeadLineId: "PL1" }] } });
    // Not like the water lines or the drawdown line (blue, long dashes).
    expect(rec.strokes(PIEZO_COLOR.hex).some(isHead)).toBe(false);
    const stroke = rec.strokes().find(isHead);
    expect(stroke?.state.lineDash).toHaveLength(4);
    const refStroke = rec.strokes().find(isRef);
    expect(refStroke?.state.globalAlpha).toBeLessThan(1);
    expect(rec.callsOf("fillText").some((c) => c.args[0] === "head line 1")).toBe(true);
    // On a plate in the canvas colour, drawn just before it, so the ground
    // line and the soil fill do not strike through it.
    const at = rec.calls.findIndex((c) => c.name === "fillText" && c.args[0] === "head line 1");
    const plate = rec.calls.slice(0, at).filter((c) => c.name === "fillRect").at(-1)!;
    expect(plate.name).toBe("fillRect");
    expect(plate.state.globalAlpha).toBe(1);
    // Around the text, which is right-aligned at the line's end.
    const [px, , pw] = plate.args as number[];
    expect(px + pw).toBeGreaterThan(rec.calls[at].args[1] as number);
    expect(px).toBeLessThan((rec.calls[at].args[1] as number) - 10);
    const none = draw();
    expect(none.strokes().some(isHead)).toBe(false);
    expect(none.callsOf("fillText").some((c) => c.args[0] === "head line 1")).toBe(false);
  });

  it("puts each coordinate label on a near-opaque plate of the background colour", () => {
    const rec = draw({ selection: EXTERIOR });
    const plates = rec.callsOf("fillRect").filter((c) => c.state.globalAlpha === POINT_LABEL_PLATE_ALPHA);
    expect(plates).toHaveLength(COORDS.length);
    expect(POINT_LABEL_PLATE_ALPHA).toBeGreaterThanOrEqual(0.9);
  });

  it("clips interior boundaries to the model; outside parts only of the selected one", () => {
    // Runs from x = -5 to 35, past the model on both sides.
    const boundary = { id: "b1", coordinates: [[-5, 4], [35, 4]] as [number, number][] };
    const strokesOf = (rec: ReturnType<typeof draw>) =>
      rec.strokes().filter((p) => hasPoints(p, [toC(-5, 4), toC(35, 4)]));
    const idle = draw({ materialBoundaries: [boundary] });
    const inside = strokesOf(idle);
    expect(inside).toHaveLength(1);
    // Drawn inside a clip to the exterior boundary.
    const clipIndex = idle.paths.findIndex((p) => p.kind === "clip" && hasPoints(p, COORDS.map(([x, y]) => toC(x, y))));
    expect(clipIndex).toBeGreaterThanOrEqual(0);
    expect(idle.paths.indexOf(inside[0])).toBeGreaterThan(clipIndex);
    // Its end points off the model are hidden when not editing boundaries.
    expect(idle.callsOf("arc").filter((c) => c.args[0] === toC(-5, 4)[0])).toHaveLength(0);

    const editing = draw({ materialBoundaries: [boundary], selection: { object: { type: "boundary", id: "b1" }, point: null } });
    const both = strokesOf(editing);
    expect(both).toHaveLength(2);
    expect(both[1].state.lineDash.length).toBeGreaterThan(0);
    expect(both[1].state.globalAlpha).toBeLessThan(1);
    expect(editing.paths.some((p) => p.kind === "clip" && p.fillRule === "evenodd")).toBe(true);
    expect(editing.callsOf("arc").filter((c) => c.args[2] === POINT_RADIUS - 1)).toHaveLength(2);
  });

  it("draws prescribed slip surfaces dashed on a halo in the edit view only, a circle between its ground crossings", () => {
    const customSearchPlanes = [
      { id: "c1", cx: 15, cy: 14, radius: 10 },
      { id: "p1", cx: 0, cy: 0, radius: 0, points: [[5, 10], [15, 3], [25, 5]] as [number, number][] },
    ];
    const rec = draw({ customSearchPlanes });
    const dashed = rec.strokes().filter((p) => p.state.lineDash.length > 0 && p.state.lineWidth === 1.5);
    // The circle: an arc from where it enters the crest to where it leaves the slope.
    const [ccx, ccy] = toC(15, 14);
    const circle = dashed.find((p) => pathPoints(p).length > 20)!;
    const pts = pathPoints(circle);
    for (const [x, y] of pts) expect(Math.hypot(x - ccx, y - ccy)).toBeCloseTo(200, 6);
    const ends = [pts[0], pts[pts.length - 1]].map(([x, y]) => canvasToWorld(x, y, W, H));
    const entry = ends.find((e) => e[0] < 10)!;
    const exit = ends.find((e) => e[0] > 10)!;
    expect(entry[0]).toBeCloseTo(15 - Math.sqrt(84), 6);
    expect(entry[1]).toBeCloseTo(10, 6);
    expect(exit[1]).toBeCloseTo(surfaceYAtX(COORDS, exit[0])!, 6);
    expect(exit[0]).toBeGreaterThan(19);
    expect(exit[0]).toBeLessThan(20);
    expect(dashed.some((p) => hasPoints(p, [toC(5, 10), toC(15, 3), toC(25, 5)]))).toBe(true);
    // Each on a wider solid halo of the background colour.
    const halos = rec.strokes().filter((p) => p.state.lineDash.length === 0 && p.state.lineWidth === 4);
    expect(halos.length).toBe(2);
    const result = draw({ customSearchPlanes, mode: "result" });
    expect(result.strokes().some((p) => p.state.lineDash.length > 0 && p.state.lineWidth === 1.5)).toBe(false);
    // A circle the analysis can't use (it doesn't reach the ground) shows faint, whole.
    const miss = draw({ customSearchPlanes: [{ id: "c2", cx: 15, cy: 30, radius: 5 }] });
    const faint = miss.strokes().find((p) => p.state.lineDash.length > 0 && p.segments.some((g) => g.op === "arc"))!;
    expect(faint.state.globalAlpha).toBeLessThan(0.5);
    // So does a polyline that never reaches the crack depth, as it was given.
    const shallow = [[5, 10], [15, 9], [25, 5]] as [number, number][];
    const noCrack = draw({
      customSearchPlanes: [{ id: "p2", cx: 0, cy: 0, radius: 0, points: shallow }],
      options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackDepth: 2 },
    });
    const faintLine = noCrack.strokes().find((p) => p.state.lineDash.length > 0 && hasPoints(p, shallow.map(([x, y]) => toC(x, y))))!;
    expect(faintLine.state.globalAlpha).toBeLessThan(0.5);
  });

  it("starts a prescribed circle at a fixed-depth crack, the crack dimension standing there", () => {
    const customSearchPlanes = [{ id: "c1", cx: 15, cy: 14, radius: 10 }];
    const rec = draw({ customSearchPlanes, options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackDepth: 2 } });
    const circle = rec
      .strokes()
      .find((p) => p.state.lineDash.length > 0 && p.state.lineWidth === 1.5 && pathPoints(p).length > 20)!;
    const pts = pathPoints(circle).map(([x, y]) => canvasToWorld(x, y, W, H));
    // It enters where it lies 2 m below the crest: y = 8 on the circle, left of the centre.
    const start = pts.reduce((a, b) => (a[0] < b[0] ? a : b));
    expect(start[1]).toBeCloseTo(8, 4);
    expect(start[0]).toBeCloseTo(15 - Math.sqrt(64), 4);
    // The dimension from the crest down to it, labelled next to it (no leader).
    const dim = rec.strokes().find((p) => {
      const q = pathPoints(p);
      return q.length === 6 && q[0][0] === q[1][0] && Math.abs(q[1][1] - q[0][1] - 2 * SCALE) < 1e-6;
    })!;
    const [top] = pathPoints(dim).map(([x, y]) => canvasToWorld(x, y, W, H));
    expect(top[0]).toBeCloseTo(start[0], 4);
    expect(top[1]).toBeCloseTo(10, 6);
    const label = rec.findText("crack 2.0 m")!;
    expect(label).toBeDefined();
    const [dx] = toC(top[0], 0);
    expect(rec.strokes().some((p) => p.state.lineWidth === 0.75)).toBe(false);
    expect(Math.abs(label.x - dx)).toBeLessThan(90);
  });

  it("hides the search limits in edit view when only prescribed surfaces are analysed", () => {
    const analysisLimits = { enabled: true, entryLeftX: 2, entryRightX: 8, exitLeftX: 21, exitRightX: 28 };
    const marker = (rec: ReturnType<typeof draw>) =>
      rec.strokes().some((p) => close(pathPoints(p)[0], [toC(2, 10)[0], toC(2, 10)[1] - 10]));
    const circle = [{ id: "c1", cx: 15, cy: 14, radius: 10 }];
    expect(marker(draw({ analysisLimits }))).toBe(true);
    expect(marker(draw({ analysisLimits, customPlanesOnly: true }))).toBe(true);
    expect(marker(draw({ analysisLimits, customSearchPlanes: circle }))).toBe(true);
    expect(marker(draw({ analysisLimits, customPlanesOnly: true, customSearchPlanes: circle }))).toBe(false);
  });

  it("colours the selection's handles, rings its selected point and colours the hovered one", () => {
    const rec = draw({
      selection: exteriorPoint(2),
      hoverHit: { kind: "external", index: 3 },
    });
    const dotAt = (i: number) =>
      rec.fills().find((p) => p.segments[0].op === "arc" && close(pathPoints(p)[0], toC(...COORDS[i])))!;
    expect(dotAt(2).state.fillStyle).toBe(POINT_COLOR);
    expect(dotAt(3).state.fillStyle).toBe(POINT_COLOR_HOVER);
    expect(dotAt(0).state.fillStyle).toBe(POINT_COLOR);
    // A ring around the selected point only.
    const rings = rec.strokes().filter((p) => p.segments.some((s) => s.op === "arc" && s.r === POINT_RADIUS + 3.5));
    expect(rings).toHaveLength(1);
    expect(close(pathPoints(rings[0])[0], toC(...COORDS[2]))).toBe(true);
    // The exterior's outline in the selection colour.
    expect(rec.strokes(POINT_COLOR).some((p) => hasPoints(p, COORDS.map(([x, y]) => toC(x, y))))).toBe(true);
    // Unselected, its vertices are small and grey.
    const idle = draw();
    expect(idle.callsOf("arc").filter((c) => c.args[2] === POINT_RADIUS)).toHaveLength(0);
  });

  it("draws a locked selection's handles grey with a padlock, and no hover on them", () => {
    const rec = draw({
      selection: exteriorPoint(2),
      locks: { exterior: true },
      hoverHit: null,
    });
    const dotAt = (i: number) =>
      rec.fills().find((p) => p.segments[0].op === "arc" && close(pathPoints(p)[0], toC(...COORDS[i])))!;
    expect(dotAt(0).state.fillStyle).toBe("#9aa3ad");
    expect(dotAt(2).state.fillStyle).toBe("#9aa3ad");
    // The padlock's body, beside the selected point.
    const body = rec.callsOf("fillRect").find((c) => c.args[2] === 8 && c.args[3] === 5.5);
    expect(body).toBeDefined();
    const [px, py] = toC(...COORDS[2]);
    expect(body!.args[0]).toBeGreaterThan(px);
    expect(body!.args[1]).toBeLessThan(py);
    // Not locked: no padlock.
    expect(draw({ selection: exteriorPoint(2) }).callsOf("fillRect").some((c) => c.args[2] === 8 && c.args[3] === 5.5)).toBe(false);
  });

  it("draws a faint wide halo along the object under the pointer", () => {
    const boundary = { id: "b1", coordinates: [[0, 4], [30, 3]] as [number, number][] };
    const rec = draw({ materialBoundaries: [boundary], hoverObject: { object: { type: "boundary", id: "b1" }, point: null } });
    const halo = rec.strokes(POINT_COLOR).find((p) => p.state.lineWidth === 8);
    expect(halo).toBeDefined();
    expect(halo!.state.globalAlpha).toBeLessThan(0.5);
    expect(hasPoints(halo!, [toC(0, 4), toC(30, 3)])).toBe(true);
    expect(draw({ materialBoundaries: [boundary] }).strokes(POINT_COLOR).some((p) => p.state.lineWidth === 8)).toBe(false);
  });

  it("draws the handles of a selected load, the search limits and an element", () => {
    const handles = (rec: ReturnType<typeof draw>) =>
      rec.fills(POINT_COLOR).filter((p) => p.segments[0].op === "arc").map((p) => pathPoints(p)[0]);
    const udl = draw({ udls: [{ id: "u1", magnitude: 15, x1: 2, x2: 8 }], selection: { object: { type: "udl", id: "u1" }, point: "x2" } });
    expect(handles(udl).some((c) => close(c, toC(2, 10)))).toBe(true);
    expect(handles(udl).some((c) => close(c, toC(8, 10)))).toBe(true);
    const limits = draw({
      analysisLimits: { enabled: true, entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 },
      selection: { object: { type: "searchLimits" }, point: null },
    });
    expect(handles(limits)).toHaveLength(4);
    const el = { ...newReinforcement("r1", "nail", COORDS, "ltr"), x1: 22, y1: 4, x2: 12, y2: 1 };
    const element = draw({ reinforcements: [el], selection: { object: { type: "reinforcement", id: "r1" }, point: null } });
    expect(handles(element).some((c) => close(c, toC(22, 4)))).toBe(true);
    expect(handles(element).some((c) => close(c, toC(12, 1)))).toBe(true);
    // Unselected: none of these handles.
    expect(handles(draw({ udls: [{ id: "u1", magnitude: 15, x1: 2, x2: 8 }] }))).toHaveLength(0);
  });

  it("draws grid lines at round world steps and the axes through the origin", () => {
    const rec = draw();
    const vertical = rec
      .strokes("rgba(0, 0, 0, 0.1)")
      .map(pathPoints)
      .filter(([a, b]) => a[0] === b[0])
      .map(([a]) => canvasToWorld(a[0], 0, W, H)[0]);
    expect(vertical.length).toBeGreaterThan(3);
    const step = vertical[1] - vertical[0];
    expect(step).toBeGreaterThan(0);
    for (const x of vertical) expect(Math.abs(x / step - Math.round(x / step))).toBeLessThan(1e-6);
    // Axis line at world x = 0 spans the full height.
    const axis = rec.strokes().find((p) => hasPoints(p, [[toC(0, 0)[0], 0], [toC(0, 0)[0], H]]));
    expect(axis).toBeDefined();
  });

  it("highlights the selected interior boundary", () => {
    const boundary = {
      id: "b1",
      coordinates: [
        [0, 4],
        [30, 3],
      ] as [number, number][],
    };
    const rec = draw({
      materialBoundaries: [boundary],
      selection: { object: { type: "boundary", id: "b1" }, point: null },
    });
    const line = rec.strokes(POINT_COLOR).find((p) => hasPoints(p, [toC(0, 4), toC(30, 3)]));
    expect(line?.state.lineWidth).toBe(2);
    // Boundary vertices are drawn (selected colour, slightly smaller than exterior ones).
    const dots = rec.callsOf("arc").filter((c) => c.args[2] === POINT_RADIUS - 1);
    expect(dots).toHaveLength(2);

    const unselected = draw({ materialBoundaries: [boundary] });
    expect(unselected.strokes(POINT_COLOR)).toHaveLength(0);
  });

  it("draws a UDL with arrows ending on the ground and a label above", () => {
    const rec = draw({ udls: [{ id: "u1", magnitude: 15, x1: 2, x2: 8 }] });
    const label = rec.findText("q = 15 kPa")!;
    expect(label.x).toBeCloseTo((toC(2, 10)[0] + toC(8, 10)[0]) / 2, 6);
    expect(label.y).toBeCloseTo(toC(2, 10)[1] - 38 - 8, 6);
    const shafts = rec
      .strokes(UDL_LOAD_COLOR.hex)
      .filter((p) => p.state.lineWidth === 2)
      .map(pathPoints);
    expect(shafts).toEqual([
      [[toC(2, 10)[0], toC(2, 10)[1] - 38], toC(2, 10)],
      [[toC(8, 10)[0], toC(8, 10)[1] - 38], toC(8, 10)],
    ]);
    // Arrowheads have their tip on the ground.
    const heads = rec.fills(UDL_LOAD_COLOR.hex);
    expect(pathPoints(heads[0])[0]).toEqual(toC(2, 10));
  });

  it("follows the ground across a slope break and highlights a hovered UDL handle", () => {
    const rec = draw({
      udls: [{ id: "u1", magnitude: 5, x1: 8, x2: 14 }],
      hoverHit: { kind: "udl", udlId: "u1", handle: "x2" },
    });
    // Outline passes through the crest vertex (10, 10).
    const outline = rec.strokes(UDL_LOAD_COLOR.hex).find((p) => p.state.lineWidth === 1.5)!;
    expect(pathPoints(outline).some((p) => close(p, toC(10, 10)))).toBe(true);
    const hovered = rec.strokes("#ff0000");
    expect(hovered).toHaveLength(1);
    expect(hovered[0].state.lineWidth).toBe(3);
    expect(pathPoints(hovered[0])[1]).toEqual(toC(14, 8));
  });

  it("skips UDLs off the model", () => {
    const rec = draw({ udls: [{ id: "u1", magnitude: 5, x1: -5, x2: 2 }] });
    expect(rec.texts.some((t) => t.text.startsWith("q ="))).toBe(false);
  });

  it("draws a line load arrow at its x with the label above", () => {
    const rec = draw({ lineLoads: [{ id: "l1", magnitude: 50, x: 25 }] });
    const shaft = rec.strokes(LINE_LOAD_COLOR.hex)[0];
    expect(pathPoints(shaft)).toEqual([[toC(25, 5)[0], toC(25, 5)[1] - 38], toC(25, 5)]);
    expect(rec.findText("P = 50 kN/m")).toMatchObject({ x: toC(25, 5)[0], y: toC(25, 5)[1] - 42 });

    const hover = draw({
      lineLoads: [{ id: "l1", magnitude: 50, x: 25 }],
      hoverHit: { kind: "lineLoad", loadId: "l1" },
    });
    expect(hover.strokes("#3b82f6")).toHaveLength(1);
  });

  it("draws reinforcement and piles", () => {
    const rec = draw({
      reinforcements: [newReinforcement("r1", "anchor", COORDS, "ltr")],
      piles: [newPile("p1", "pile", COORDS)],
    });
    expect(rec.strokes(REINFORCEMENT_COLOR).length).toBeGreaterThan(0);
    expect(rec.strokes(PILE_COLOR)).toHaveLength(1);
    expect(rec.textStrings()).toEqual(expect.arrayContaining(["1", "P1"]));
  });

  it("draws piezometric lines with symbols, numbering only when there are several", () => {
    const line = (id: string, y: number) => ({
      id,
      name: id,
      color: "#000",
      coordinates: [
        [0, y],
        [30, y],
      ] as [number, number][],
    });
    const single = draw({
      piezometricLine: { ...DEFAULT_PIEZO_LINE, lines: [line("a", 4)], activeLineId: "a" },
    });
    const stroke = single.strokes(PIEZO_COLOR.hex).find((p) => p.state.lineWidth === 1.5)!;
    expect(pathPoints(stroke)).toEqual([toC(0, 4), toC(30, 4)]);
    // Inverted triangles with their tips on the line: at most two a line
    // (600 px here), one in each half.
    const tips = single
      .fills(PIEZO_COLOR.hex)
      .filter((p) => p.segments.length === 4)
      .map((p) => pathPoints(p)[2]);
    expect(tips).toHaveLength(2);
    for (const [, y] of tips) expect(y).toBeCloseTo(toC(0, 4)[1], 9);
    const xs = tips.map(([x]) => canvasToWorld(x, 0, W, H)[0]).sort((a, b) => a - b);
    expect(xs[0]).toBeCloseTo(7.5, 0);
    expect(xs[1]).toBeCloseTo(22.5, 0);
    expect(single.texts.some((t) => t.text === "1")).toBe(false);

    const multi = draw({
      piezometricLine: {
        ...DEFAULT_PIEZO_LINE,
        lines: [line("a", 4), line("b", 2)],
        activeLineId: "a",
      },
    });
    expect(multi.textStrings()).toEqual(expect.arrayContaining(["1", "2"]));
  });

  it("puts no water-table symbol on a steep segment and leaves out the bars at the ground", () => {
    const symbols = (coordinates: [number, number][]) =>
      draw({
        piezometricLine: {
          ...DEFAULT_PIEZO_LINE,
          lines: [{ id: "a", name: "a", color: "#000", coordinates }],
          activeLineId: "a",
        },
      });
    // A short flat part, then a vertical drop of 4 m (80 px): the symbol
    // goes on the flat part, not at the middle of the drop.
    const steep = symbols([
      [21, 4],
      [24, 4],
      [24, 0],
    ]);
    const tips = steep
      .fills(PIEZO_COLOR.hex)
      .filter((p) => p.segments.length === 4)
      .map((p) => pathPoints(p)[2]);
    expect(tips).toHaveLength(1);
    expect(tips[0][1]).toBeCloseTo(toC(0, 4)[1], 9);
    // Along the toe surface (y = 5) the bars would go into the ground.
    const atGround = symbols([
      [21, 5],
      [29, 5],
    ]);
    const bars = atGround.strokes(PIEZO_COLOR.hex).filter((p) => p.state.lineWidth === 1.2);
    expect(atGround.fills(PIEZO_COLOR.hex).filter((p) => p.segments.length === 4).length).toBeGreaterThan(0);
    expect(bars).toHaveLength(0);
  });

  it("keeps the water-table symbols on a mouse move and moves them with the view", () => {
    const piezometricLine = {
      ...DEFAULT_PIEZO_LINE,
      lines: [{ id: "a", name: "a", color: "#000", coordinates: [[0, 8], [30, 6]] as [number, number][] }],
      activeLineId: "a",
    };
    const tips = (rec: ReturnType<typeof draw>) =>
      rec
        .fills(PIEZO_COLOR.hex)
        .filter((p) => p.segments.length === 4)
        .map((p) => pathPoints(p)[2]);
    const first = tips(draw({ piezometricLine }));
    expect(first.length).toBeGreaterThan(0);
    // The layout is kept while only the mouse moves (a new transform function, the same view).
    expect(tips(draw({ piezometricLine, mouseWorld: [3, 4], worldToCanvas: (x, y, w, h) => worldToCanvas(x, y, w, h) }))).toEqual(first);
    // Panned by 40 px: laid out again for the new view.
    const panned = tips(draw({ piezometricLine, worldToCanvas: (x, y, w, h) => [worldToCanvas(x, y, w, h)[0] + 40, worldToCanvas(x, y, w, h)[1]] }));
    expect(panned).toHaveLength(first.length);
    panned.forEach((p, i) => expect(p[0]).toBeCloseTo(first[i][0] + 40, 6));
    // Another line: laid out again.
    const moved = { ...piezometricLine, lines: [{ ...piezometricLine.lines[0], coordinates: [[0, 7], [30, 5.5]] as [number, number][] }] };
    expect(tips(draw({ piezometricLine: moved }))).not.toEqual(first);
  });

  it("draws touching UDL strips as one load with one label and heights by magnitude", () => {
    // A ramp from 10 to 20 kPa in four strips on the toe (y = 5), and a
    // separate 40 kPa load on the crest.
    const ramp = [10, 13.33333, 16.66667, 20].map((q, i) => ({ id: `r${i}`, magnitude: q, x1: 21 + i, x2: 22 + i }));
    const rec = draw({ udls: [...ramp, { id: "c", magnitude: 40, x1: 2, x2: 6 }] });
    const labels = rec.texts.filter((t) => t.text.startsWith("q =")).map((t) => t.text);
    expect(labels.sort()).toEqual(["q = 10–20 kPa", "q = 40 kPa"]);
    // Arrows only at the ends of the ramp (4 strips of 20 px are closer than
    // the arrow spacing) and at the crest load.
    const shafts = rec.strokes(UDL_LOAD_COLOR.hex).filter((p) => p.state.lineWidth === 2).map(pathPoints);
    expect(shafts).toHaveLength(4);
    const lift = (x: number) => {
      const s = shafts.find(([[sx]]) => Math.abs(sx - toC(x, 5)[0]) < 1e-6 || Math.abs(sx - toC(x, 10)[0]) < 1e-6)!;
      return s[1][1] - s[0][1];
    };
    expect(lift(2)).toBeCloseTo(38, 6); // the largest load: full height
    expect(lift(25)).toBeCloseTo(38 * 0.5, 6); // 20 of 40 kPa
    expect(lift(21)).toBeCloseTo(38 * 0.4, 6); // 10 of 40, raised to the minimum
  });

  it("rounds load magnitudes and keeps overlapping load labels apart", () => {
    const rec = draw({
      udls: [
        { id: "a", magnitude: 23.94013, x1: 2, x2: 6 },
        { id: "b", magnitude: 11.97006, x1: 2, x2: 9 },
      ],
      lineLoads: [{ id: "l", magnitude: 12.3456, x: 25 }],
    });
    const a = rec.findText("q = 23.9 kPa")!;
    const b = rec.findText("q = 12.0 kPa")!;
    expect(rec.findText("P = 12.3 kN/m")).toBeDefined();
    expect(Math.abs(a.y - b.y)).toBeGreaterThanOrEqual(13);
  });

  it("highlights the selected water line and labels its vertices", () => {
    const rec = draw({
      selection: { object: { type: "waterLine", id: "a" }, point: null },
      piezometricLine: {
        ...DEFAULT_PIEZO_LINE,
        lines: [
          {
            id: "a",
            name: "a",
            color: "#000",
            coordinates: [
              [0, 4],
              [30, 4],
            ],
          },
        ],
        activeLineId: "a",
      },
    });
    const active = rec.strokes(POINT_COLOR).find((p) => p.state.lineWidth === 3);
    expect(active).toBeDefined();
    expect(rec.textStrings()).toEqual(expect.arrayContaining(["(0.0, 4.0)", "(30.0, 4.0)"]));
  });

  it("colours water-line vertices by selection and hover", () => {
    const line = (id: string, y: number) => ({
      id,
      name: id,
      color: "#000",
      coordinates: [
        [0, y],
        [30, y],
      ] as [number, number][],
    });
    const piezometricLine = {
      ...DEFAULT_PIEZO_LINE,
      freeWater: false,
      lines: [line("a", 4), line("b", 2), { ...line("c", 1), coordinates: [[3, 1]] as [number, number][] }],
      activeLineId: "a",
    };
    const dotColour = (rec: ReturnType<typeof draw>, x: number, y: number) =>
      rec.fills().find((p) => p.segments[0].op === "arc" && close(pathPoints(p)[0], toC(x, y)))?.state.fillStyle;
    const editing = draw({
      selection: { object: { type: "waterLine", id: "a" }, point: null },
      piezometricLine,
      hoverHit: { kind: "piezo", lineId: "a", index: 1 },
    });
    expect(dotColour(editing, 0, 4)).toBe(POINT_COLOR); // the selected line
    expect(dotColour(editing, 30, 4)).toBe(POINT_COLOR_HOVER);
    expect(dotColour(editing, 0, 2)).toBe(PIEZO_COLOR.hex + "99"); // another line
    // A hover on a line that is not selected colours no handle.
    const other = draw({ selection: { object: { type: "waterLine", id: "a" }, point: null }, piezometricLine, hoverHit: { kind: "piezo", lineId: "b", index: 1 } });
    expect(dotColour(other, 30, 2)).toBe(PIEZO_COLOR.hex + "99");
    // A line with a single point is not drawn.
    expect(dotColour(editing, 3, 1)).toBeUndefined();
    const idle = draw({ piezometricLine });
    expect(dotColour(idle, 0, 4)).toBe(PIEZO_COLOR.hex + "99");
    expect(idle.callsOf("arc").filter((c) => c.args[2] === 3).length).toBeGreaterThanOrEqual(4);
  });

  it("skips line loads off the model", () => {
    const rec = draw({ lineLoads: [{ id: "l", magnitude: 5, x: 45 }] });
    expect(rec.texts.some((t) => t.text.startsWith("P ="))).toBe(false);
  });

  it("fills free water standing above the ground", () => {
    const rec = draw({
      piezometricLine: {
        ...DEFAULT_PIEZO_LINE,
        lines: [
          {
            id: "a",
            name: "a",
            color: "#000",
            coordinates: [
              [0, 7],
              [30, 7],
            ],
          },
        ],
        activeLineId: "a",
      },
    });
    const water = rec.fills(POND_COLOR.hex).filter((p) => p.state.globalAlpha === POND_OPACITY);
    expect(water).toHaveLength(1);
    // The pond lies over the toe (x ≥ 16 where the ground is below y = 7).
    const xs = pathPoints(water[0]).map(([x]) => canvasToWorld(x, 0, W, H)[0]);
    expect(Math.min(...xs)).toBeCloseTo(16, 6);
    expect(Math.max(...xs)).toBeCloseTo(30, 6);
  });

  it("draws load arrows in the pond pointing at the ground", () => {
    const piezometricLine = {
      ...DEFAULT_PIEZO_LINE,
      lines: [{ id: "a", name: "a", color: "#000", coordinates: [[0, 7], [30, 7]] as [number, number][] }],
      activeLineId: "a",
    };
    const rec = draw({ piezometricLine });
    const heads = rec
      .fills(PIEZO_COLOR.hex)
      .filter((p) => p.state.globalAlpha === POND_ARROW_OPACITY && p.segments.length === 4);
    expect(heads.length).toBeGreaterThanOrEqual(4);
    for (const head of heads) {
      const [tx, ty] = canvasToWorld(...pathPoints(head)[0], W, H);
      expect(ty).toBeCloseTo(surfaceYAtX(COORDS, tx)!, 6); // tip on the ground
    }
    // Shafts: at most 20 px, within the 40 px deep water over the flat toe.
    const shafts = rec
      .strokes(PIEZO_COLOR.hex)
      .filter((p) => p.state.globalAlpha === POND_ARROW_OPACITY && p.state.lineWidth === POND_ARROW_WIDTH_PX);
    expect(shafts).toHaveLength(heads.length);
    for (const sh of shafts) {
      const [a, b] = pathPoints(sh);
      expect(Math.hypot(b[0] - a[0], b[1] - a[1])).toBeLessThanOrEqual(20);
      expect(canvasToWorld(...a, W, H)[1]).toBeLessThan(7);
    }
    // None without free water.
    const dry = draw({ piezometricLine: { ...piezometricLine, freeWater: false } });
    expect(dry.fills(PIEZO_COLOR.hex).filter((p) => p.state.globalAlpha === POND_ARROW_OPACITY)).toHaveLength(0);
  });

  it("draws entry/exit markers pointing into each range in any orientation and data order", () => {
    const limits = { enabled: true, entryLeftX: 2, entryRightX: 8, exitLeftX: 21, exitRightX: 28 };
    const tipOffset = (rec: ReturnType<typeof draw>, x: number, y: number) => {
      const [cx, cy] = toC(x, y);
      const head = rec
        .fills()
        .find((p) => p.segments.length === 4 && close(pathPoints(p)[0], [cx, cy]))!;
      return pathPoints(head)[1][0] - cx;
    };
    const swapped = { ...limits, entryLeftX: 8, entryRightX: 2, exitLeftX: 28, exitRightX: 21 };
    const ltr = draw({ analysisLimits: limits });
    for (const rec of [ltr, draw({ analysisLimits: limits, orientation: "rtl" }), draw({ analysisLimits: swapped })]) {
      expect(tipOffset(rec, 2, 10)).toBeLessThan(0); // ">|" at the start of the range
      expect(tipOffset(rec, 8, 10)).toBeGreaterThan(0); // "|<" at its end
      expect(tipOffset(rec, 21, 5)).toBeLessThan(0);
      expect(tipOffset(rec, 28, 5)).toBeGreaterThan(0);
    }

    // Dotted ranges: green between the entry handles, red between the exit handles.
    const entryDots = ltr.fills(ENTRY_DOT_COLOR.hex).filter((p) => p.segments[0].op === "arc");
    const exitDots = ltr.fills(EXIT_DOT_COLOR.hex).filter((p) => p.segments[0].op === "arc");
    expect(entryDots.length).toBeGreaterThan(3);
    expect(exitDots.length).toBeGreaterThan(3);
    for (const d of entryDots) {
      const [wx, wy] = canvasToWorld(...pathPoints(d)[0], W, H);
      expect(wx).toBeGreaterThan(2);
      expect(wx).toBeLessThan(8);
      expect(wy).toBeCloseTo(10, 6);
    }
  });

  it("reserves label space for the markers where they are drawn", () => {
    const limits = { enabled: true, entryLeftX: 8, entryRightX: 2, exitLeftX: 25, exitRightX: 25 };
    const p = baseParams({ analysisLimits: limits });
    const boxes = editOverlayBoxes(createRecordingContext(W, H).ctx, p);
    const [lx, ly] = toC(2, 10);
    const [rx] = toC(8, 10);
    // Triangles outside the entry range: left of x = 2, right of x = 8.
    expect(boxes.some((b) => b.right === lx && b.left === lx - 14 && b.top === ly - 7)).toBe(true);
    expect(boxes.some((b) => b.left === rx && b.right === rx + 14)).toBe(true);
    // The zero-width exit range has only its bar.
    const [ex] = toC(25, 5);
    expect(boxes.filter((b) => b.left <= ex && b.right >= ex)).toHaveLength(1);
  });

  it("draws a single bar, no bow-tie, for a range of zero width", () => {
    const rec = draw({
      analysisLimits: { enabled: true, entryLeftX: 2, entryRightX: 8, exitLeftX: 25, exitRightX: 25 },
    });
    const [cx, cy] = toC(25, 5);
    expect(rec.fills().filter((p) => p.segments.length === 4 && close(pathPoints(p)[0], [cx, cy]))).toHaveLength(0);
    const bars = rec.strokes().filter((p) => close(pathPoints(p)[0], [cx, cy - 10]));
    expect(bars).toHaveLength(1);
  });

  it("alternates entry and exit colours along coinciding ranges", () => {
    const rec = draw({
      analysisLimits: { enabled: true, entryLeftX: 2, entryRightX: 8, exitLeftX: 2, exitRightX: 8 },
    });
    const isDot = (p: PaintedPath) =>
      p.segments[0].op === "arc" && [ENTRY_DOT_COLOR.hex, EXIT_DOT_COLOR.hex].includes(p.state.fillStyle);
    const dots = rec.fills().filter(isDot);
    const colours = dots.map((d) => d.state.fillStyle);
    expect(colours).toContain(ENTRY_DOT_COLOR.hex);
    expect(colours).toContain(EXIT_DOT_COLOR.hex);
    for (let i = 1; i < colours.length; i++) expect(colours[i]).not.toBe(colours[i - 1]);
    // One row of dots, not two on top of each other.
    const xs = dots.map((d) => pathPoints(d)[0][0]);
    expect(new Set(xs).size).toBe(xs.length);
  });

  it("dots the range along both corners of a vertical face", () => {
    const stepped: [number, number][] = [
      [0, 0],
      [0, 4],
      [10, 4],
      [10, 10],
      [20, 10],
      [20, 0],
    ];
    const rec = draw({
      coordinates: stepped,
      surfaceYAtX: (x) => surfaceYAtX(stepped, x),
      analysisLimits: { enabled: true, entryLeftX: 2, entryRightX: 18, exitLeftX: 2, exitRightX: 18 },
    });
    const dots = rec
      .fills()
      .filter((p) => p.segments[0].op === "arc" && [ENTRY_DOT_COLOR.hex, EXIT_DOT_COLOR.hex].includes(p.state.fillStyle))
      .map((d) => canvasToWorld(...pathPoints(d)[0], W, H));
    // Some dots run down the face at x = 10, none float in the air left of it.
    expect(dots.some(([x, y]) => Math.abs(x - 10) < 1e-6 && y > 4.5 && y < 9.5)).toBe(true);
    for (const [x, y] of dots) if (x < 10 - 1e-6) expect(y).toBeCloseTo(4, 6);
  });

  it("shows a fixed-depth tension crack as a labelled dimension on the crest", () => {
    const rec = draw({ options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackDepth: 2 } });
    expect(rec.textStrings()).toContain("crack 2.0 m");
    // A vertical line from the crest down 2 m, a little in from the crest's
    // edge (x = 10, the slope falls to the right), with ticks at both ends.
    const dim = rec.strokes().find((p) => {
      const q = pathPoints(p);
      return q.length === 6 && q[0][0] === q[1][0] && q[1][1] - q[0][1] === 2 * SCALE;
    })!;
    const [top, bottom] = pathPoints(dim).map(([x, y]) => canvasToWorld(x, y, W, H));
    expect(top[1]).toBeCloseTo(10, 6);
    expect(bottom[1]).toBeCloseTo(8, 6);
    expect(top[0]).toBeCloseTo(10 - 30 / SCALE, 6);
    expect(dim.state.lineDash).toHaveLength(0);
    // Its label sits beside the line.
    const label = rec.findText("crack 2.0 m")!;
    expect(Math.abs(label.x - toC(top[0], 0)[0])).toBeLessThan(80);
    // Nothing without a crack, or with an automatic depth.
    expect(draw().textStrings().some((t) => t.startsWith("crack"))).toBe(false);
    const auto = draw({ options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackDepth: 2, tensionCrackAuto: true } });
    expect(auto.textStrings().some((t) => t.startsWith("crack"))).toBe(false);
  });

  it("highlights a hovered limit handle", () => {
    const rec = draw({
      analysisLimits: { enabled: true, entryLeftX: 2, entryRightX: 8, exitLeftX: 21, exitRightX: 28 },
      hoverHit: { kind: "limit", handle: "exitRightX" },
    });
    const bar = rec
      .strokes(EXIT_DOT_COLOR.hex)
      .find((p) => close(pathPoints(p)[0], [toC(28, 5)[0], toC(28, 5)[1] - 10]));
    expect(bar?.state.lineWidth).toBe(2.5);
  });

  it("draws a dashed crosshair through the mouse position", () => {
    const rec = draw({ mouseWorld: [12, 6] });
    const [mx, my] = toC(12, 6);
    const dashed = rec.strokes().filter((p) => p.state.lineDash.length === 2);
    expect(dashed.map(pathPoints)).toEqual(
      expect.arrayContaining([
        [
          [mx, 0],
          [mx, H],
        ],
        [
          [0, my],
          [W, my],
        ],
      ]),
    );
  });
});

describe("drawCanvas — result mode", () => {
  const drawResult = (over: Partial<DrawCanvasParams> = {}) =>
    draw({ mode: "result", result: result(), resultViewSettings: rvs(), ...over });

  it("keeps save/restore balanced with every option on", () => {
    const rec = drawResult({
      result: result({ criticalSlices: [slice(6, 8), slice(8, 10)] }),
      resultViewSettings: rvs({
        showSlices: true,
        showFosLabel: true,
        showCentreMarker: true,
        surfaceDisplay: "all",
        minorTicks: 1,
        annotations: [
          { id: "t", type: "text", x: 0.1, y: 0.1, text: "Hello" },
          { id: "c", type: "color-bar", x: 0.8, y: 0.2 },
          { id: "p", type: "plot", x: 0.5, y: 0.5 },
          { id: "m", type: "material-table", x: 0.9, y: 0.05, anchor: "top-right" },
        ],
      }),
      selectedAnnotationIds: ["t", "c", "p", "m"],
      selectedResultObject: "paper-frame",
    });
    expect(rec.depth()).toBe(0);
  });

  it("strokes the critical surface along the circle from entry to exit", () => {
    const rec = drawResult();
    const arc = rec.strokes().find((p) => strokedAt(p, CRITICAL_SURFACE_LINE_WIDTH_PX) && pathPoints(p).length > 20)!;
    const pts = pathPoints(arc).map(([x, y]) => canvasToWorld(x, y, W, H));
    expect(pts[0][0]).toBeCloseTo(ENTRY_X, 6);
    expect(pts[0][1]).toBeCloseTo(10, 6);
    expect(pts.at(-1)![0]).toBeCloseTo(22, 6);
    for (const [x, y] of pts) {
      expect(Math.hypot(x - CIRCLE.cx, y - CIRCLE.cy)).toBeCloseTo(R, 6);
      expect(y).toBeLessThan(CIRCLE.cy);
    }
  });

  it("fills the sliding mass between the ground and the surface", () => {
    const rec = drawResult();
    const mass = rec.fills().find((p) => p.state.globalAlpha === 0.12)!;
    const pts = pathPoints(mass).map(([x, y]) => canvasToWorld(x, y, W, H));
    // Top edge walks the ground entry → crest (10, 10) → exit.
    expect(pts[0][0]).toBeCloseTo(ENTRY_X, 6);
    expect(pts.some((p) => close(p, [10, 10]))).toBe(true);
  });

  it("fills the same sliding mass for a mirrored (right-to-left) model", () => {
    const massArea = (coords: [number, number][], cs: SlipSurfaceResult) => {
      const rec = drawResult({
        coordinates: coords,
        surfaceYAtX: (x) => surfaceYAtX(coords, x),
        result: result({ criticalSurface: cs, allSurfaces: [cs] }),
      });
      const pts = pathPoints(rec.fills().find((p) => p.state.globalAlpha === 0.12)!);
      let a = 0;
      for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[(i + 1) % pts.length];
        a += x1 * y2 - x2 * y1;
      }
      return Math.abs(a) / 2;
    };
    const mirror = ([x, y]: [number, number]): [number, number] => [30 - x, y];
    const cs = surface();
    const ltr = massArea(COORDS, cs);
    const rtl = massArea(COORDS.map(mirror).reverse(), {
      ...cs,
      cx: 30 - cs.cx,
      entryPoint: mirror(cs.entryPoint),
      exitPoint: mirror(cs.exitPoint),
    });
    expect(ltr).toBeGreaterThan(1000);
    expect(rtl).toBeCloseTo(ltr, 3);
  });

  it("marks the centre and draws radius lines when asked", () => {
    const rec = drawResult({ resultViewSettings: rvs({ showCentreMarker: true }) });
    const c = toC(CIRCLE.cx, CIRCLE.cy);
    const dot = rec.fills().find((p) => p.segments[0].op === "arc" && close(pathPoints(p)[0], c));
    expect(dot).toBeDefined();
    const radii = rec.strokes().filter((p) => pathPoints(p).length === 2 && close(pathPoints(p)[0], c));
    expect(radii.map((p) => pathPoints(p)[1])).toEqual([toC(ENTRY_X, 10), toC(22, 5)]);

    const off = drawResult();
    expect(off.fills().some((p) => p.segments[0].op === "arc" && close(pathPoints(p)[0], c))).toBe(false);
  });

  it("labels the FOS right of the centre with three decimals and underlines it", () => {
    const rec = drawResult({ resultViewSettings: rvs({ showFosLabel: true }) });
    const label = rec.findText("1.234")!;
    const [ccx, ccy] = toC(CIRCLE.cx, CIRCLE.cy);
    // As the PDF places it (mm on the paper): 3 mm right of the centre, 1 mm over its underline at the centre.
    expect(label.x).toBeCloseTo(ccx + 3 * PX_PER_MM, 9);
    expect(label.y).toBeCloseTo(ccy - 1 * PX_PER_MM, 9);
    expect(label.state.textAlign).toBe("left");
    const underline = rec
      .strokes()
      .find((p) => Math.abs(p.state.lineWidth - 0.2 * PX_PER_MM) < 1e-9 && close(pathPoints(p)[0], [ccx + 2.8 * PX_PER_MM, ccy]));
    expect(underline).toBeDefined();
  });

  it("places the FOS label of a non-circular surface above the middle of the mass and omits the centre", () => {
    const poly = surface({
      cx: 14,
      cy: 20,
      radius: 0,
      points: [
        [ENTRY_X, 10],
        [12, 6],
        [22, 5],
      ],
    });
    const rec = drawResult({
      result: result({ criticalSurface: poly, allSurfaces: [poly] }),
      resultViewSettings: rvs({ showFosLabel: true, showCentreMarker: true }),
    });
    const label = rec.findText("1.234")!;
    const [ax, ay] = toC((ENTRY_X + 22) / 2, 10);
    expect(label.x).toBeCloseTo(ax + 3 * PX_PER_MM, 9);
    expect(label.y).toBeCloseTo(ay - 1 * PX_PER_MM, 9);
    expect(rec.fills().some((p) => p.segments[0].op === "arc" && close(pathPoints(p)[0], toC(14, 20)))).toBe(false);
  });

  it("draws slice boundaries from the ground down to the surface", () => {
    const rec = drawResult({
      result: result({ criticalSlices: [slice(8, 12), slice(12, 16)] }),
      resultViewSettings: rvs({ showSlices: true }),
    });
    const lines = rec
      .strokes()
      .filter((p) => p.state.globalAlpha < 1 && pathPoints(p).length === 2)
      .map((p) => pathPoints(p).map(([x, y]) => canvasToWorld(x, y, W, H)));
    expect(lines).toHaveLength(3);
    const at12 = lines.find(([a]) => Math.abs(a[0] - 12) < 1e-9)!;
    expect(at12[0][1]).toBeCloseTo(9, 6); // ground on the slope
    expect(at12[1][1]).toBeCloseTo(CIRCLE.cy - Math.sqrt(R * R - 9), 6);
  });

  it("draws search limits as in the edit view, under the sliding mass, and none for prescribed surfaces only", () => {
    const limits = { enabled: true, entryLeftX: 2, entryRightX: 8, exitLeftX: 21, exitRightX: 28 };
    const rec = drawResult({ analysisLimits: limits });
    const massIndex = rec.paths.findIndex((p) => p.kind === "fill" && p.state.globalAlpha === 0.12);
    const dotIndex = rec.paths.findIndex((p) => p.kind === "fill" && p.state.fillStyle === EXIT_DOT_COLOR.hex);
    expect(dotIndex).toBeGreaterThanOrEqual(0);
    expect(dotIndex).toBeLessThan(massIndex);
    expect(rec.paths[dotIndex].state.globalAlpha).toBe(1);

    const only = drawResult({ analysisLimits: limits, customPlanesOnly: true });
    expect(only.fills(EXIT_DOT_COLOR.hex)).toHaveLength(0);
    // In edit mode the limits stay (they belong to the model).
    expect(draw({ analysisLimits: limits, customPlanesOnly: true }).fills(EXIT_DOT_COLOR.hex).length).toBeGreaterThan(0);
  });

  it("draws the search markers and dots over a result as in the edit view", () => {
    const limits = { enabled: true, entryLeftX: 2, entryRightX: 8, exitLeftX: 21, exitRightX: 28 };
    const triangles = (rec: ReturnType<typeof draw>) =>
      rec.fills().filter((p) => pathPoints(p).length === 3 && p.state.fillStyle === MARKER_COLOR.hex);
    const rec = drawResult({ analysisLimits: limits });
    const tris = triangles(rec);
    expect(tris).toHaveLength(4);
    // The same triangles as in the edit view.
    expect(tris.map(pathPoints)).toEqual(triangles(draw({ analysisLimits: limits })).map(pathPoints));
    // Dots along both ranges as in the edit view, also over the sliding mass (entry ≈ 4.3 to exit 22).
    const dots = rec.fills().filter((p) => p.segments[0].op === "arc" && (p.state.fillStyle === ENTRY_DOT_COLOR.hex || p.state.fillStyle === EXIT_DOT_COLOR.hex));
    const xs = dots.map((d) => canvasToWorld(pathPoints(d)[0][0], pathPoints(d)[0][1], W, H)[0]);
    expect(xs.some((x) => x > ENTRY_X && x < 8)).toBe(true);
    expect(xs.some((x) => x > 21 && x < 22)).toBe(true);
    // Coinciding ranges: as in the edit view.
    const same = { enabled: true, entryLeftX: 2, entryRightX: 28, exitLeftX: 2, exitRightX: 28 };
    expect(triangles(drawResult({ analysisLimits: same }))).toHaveLength(4);
  });

  it("fills the mass behind a vertical wall face without spilling into the air", () => {
    const stepped: [number, number][] = [
      [0, 0],
      [0, 4],
      [10, 4],
      [10, 10],
      [20, 10],
      [20, 0],
    ];
    const cs = surface({ points: [[16, 10], [10, 2], [4, 4]], entryPoint: [16, 10], exitPoint: [4, 4] });
    const rec = drawResult({
      coordinates: stepped,
      surfaceYAtX: (x) => surfaceYAtX(stepped, x),
      result: result({ criticalSurface: cs, allSurfaces: [cs] }),
    });
    const pts = pathPoints(rec.fills().find((p) => p.state.globalAlpha === 0.12)!).map(([x, y]) =>
      canvasToWorld(x, y, W, H),
    );
    expect(pts.some((p) => close(p, [10, 10]))).toBe(true);
    expect(pts.some((p) => close(p, [10, 4]))).toBe(true);
    for (const [x, y] of pts) if (x < 10 - 1e-6) expect(y).toBeLessThanOrEqual(4 + 1e-6);
  });

  it("draws a tension crack face as part of the critical surface, with the water in it", () => {
    // The analysis reports a crack at x = 6 from the ground (10) down to 7.
    const crack = { x: 6, top: 10, bottom: 7 };
    const cs = surface({ points: [[6, 7], [12, 4], [22, 5]], entryPoint: [6, 7], exitPoint: [22, 5], crack });
    const rec = drawResult({
      result: result({ criticalSurface: cs, allSurfaces: [cs] }),
      options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackDepth: 3, tensionCrackWater: 0.5 },
    });
    const line = rec.strokes().find((p) => strokedAt(p, CRITICAL_SURFACE_LINE_WIDTH_PX) && pathPoints(p).length === 4)!;
    expect(pathPoints(line)[0]).toEqual(toC(6, 10));
    expect(pathPoints(line)[1]).toEqual(toC(6, 7));
    // Water from the crack bottom up to half the crack depth, in the crack:
    // against the face on the side of the sliding mass.
    const water = rec.fills(POND_COLOR.hex).find((p) => p.segments[0].op === "rect")!;
    const seg = water.segments[0] as { x: number; y: number; w: number; h: number };
    expect(seg.x).toBeCloseTo(toC(6, 0)[0], 9);
    expect(seg.w).toBeGreaterThan(0);
    expect(seg.y).toBeCloseTo(toC(0, 8.5)[1], 9);
    expect(seg.y + seg.h).toBeCloseTo(toC(0, 7)[1], 9);

    const dry = drawResult({ result: result({ criticalSurface: cs, allSurfaces: [cs] }) });
    expect(dry.fills(POND_COLOR.hex)).toHaveLength(0);

    // An entry below the ground without a reported crack (a result saved
    // before cracks were reported, an entry on a face) draws no crack.
    const { crack: _omit, ...plain } = cs;
    void _omit;
    const none = drawResult({
      result: result({ criticalSurface: plain, allSurfaces: [plain] }),
      options: { ...DEFAULT_ANALYSIS_OPTIONS, tensionCrackDepth: 3, tensionCrackWater: 0.5 },
    });
    expect(none.strokes().some((p) => strokedAt(p, CRITICAL_SURFACE_LINE_WIDTH_PX) && pathPoints(p).length > 0 && close(pathPoints(p)[0], toC(6, 10)))).toBe(false);
    expect(none.fills(POND_COLOR.hex).filter((p) => p.segments[0].op === "rect")).toHaveLength(0);
  });

  it("gives a very shallow sliding mass a band of minimum width", () => {
    const slab = surface({ points: [[10, 10], [15, 7.49], [20, 5]], entryPoint: [10, 10], exitPoint: [20, 5] });
    const rec = drawResult({ result: result({ criticalSurface: slab, allSurfaces: [slab] }) });
    // The ground over the mass stroked twice as wide and clipped to the
    // soil: a band under the ground only, none of it in the air.
    const band = rec.strokes().find((p) => p.state.lineWidth === 10 && p.state.globalAlpha < 1)!;
    expect(band).toBeDefined();
    expect(pathPoints(band)[0]).toEqual(toC(10, 10));
    expect(pathPoints(band)[pathPoints(band).length - 1]).toEqual(toC(20, 5));
    const clipIndex = rec.paths.findIndex((p) => p.kind === "clip" && hasPoints(p, COORDS.map(([x, y]) => toC(x, y))));
    expect(clipIndex).toBeGreaterThanOrEqual(0);
    expect(rec.paths.indexOf(band)).toBeGreaterThan(clipIndex);
    // Not for a mass of normal depth.
    expect(drawResult().strokes().some((p) => p.state.lineWidth === 10)).toBe(false);
  });

  it("draws slice lines white over a dark material and thins dense slices", () => {
    const dark = { ...DEFAULT_MATERIAL, color: "#3a3a4a" };
    const rec = drawResult({
      materials: [dark],
      result: result({ criticalSlices: [slice(8, 12), slice(12, 16)] }),
      resultViewSettings: rvs({ showSlices: true }),
    });
    const sliceLines = rec.strokes().filter((p) => p.state.globalAlpha < 1 && pathPoints(p).length === 2);
    expect(sliceLines.length).toBe(3);
    for (const p of sliceLines) expect(p.state.strokeStyle).toBe("#ffffff");

    // 0.1 m slices are 2 px apart on screen: every other line, fainter.
    const dense = Array.from({ length: 40 }, (_, i) => slice(8 + i * 0.1, 8.1 + i * 0.1));
    const thin = drawResult({ result: result({ criticalSlices: dense }), resultViewSettings: rvs({ showSlices: true }) });
    const denseLines = thin.strokes().filter((p) => p.state.globalAlpha < 1 && pathPoints(p).length === 2);
    expect(denseLines.length).toBe(21);
    expect(denseLines[0].state.globalAlpha).toBeLessThan(0.6);

    // At paper zoom 2 (the model drawn twice as large, 4 px apart) the same lines: thinning goes by the paper.
    const zoomed = drawResult({
      result: result({ criticalSlices: dense }),
      resultViewSettings: rvs({ showSlices: true, paperFrame: { ...DEFAULT_RESULT_VIEW_SETTINGS.paperFrame, zoom: 2 * UNIT_SHEET_ZOOM } }),
      worldToCanvas: (x, y, w, h) => [w / 2 + (x - CX) * 2 * SCALE, h / 2 - (y - CY) * 2 * SCALE],
    });
    const zoomedLines = zoomed.strokes().filter((p) => p.state.globalAlpha < 1 && pathPoints(p).length === 2);
    expect(zoomedLines).toHaveLength(21);
    expect(zoomedLines[0].state.globalAlpha).toBeCloseTo(denseLines[0].state.globalAlpha, 9);

    // Coincident boundaries of neighbouring slices: one line, not two.
    const twin = drawResult({
      result: result({ criticalSlices: [slice(8, 12), slice(12 + 1e-7, 16)] }),
      resultViewSettings: rvs({ showSlices: true }),
    });
    expect(twin.strokes().filter((p) => p.state.globalAlpha < 1 && pathPoints(p).length === 2)).toHaveLength(3);
  });

  it("draws other surfaces by FOS colour, filters them, and never redraws the critical one", () => {
    const s2 = surface({ cx: 15, cy: 16, fos: 1.5 });
    const s3 = surface({ cx: 15, cy: 18, fos: 9 });
    const res = result({ allSurfaces: [surface(), s2, s3], maxFOS: 9 });
    const all = drawResult({ result: res, resultViewSettings: rvs({ surfaceDisplay: "all" }) });
    const faint = all.strokes().filter((p) => p.state.globalAlpha === SLIP_SURFACE_OPACITY);
    expect(faint).toHaveLength(2);
    // Highest FOS first so the lowest ends on top; the FOS 9 surface is past
    // the capped scale (max = 2 × 1.234) and gets its top colour.
    expect(faint[0].state.strokeStyle).toBe(fosColor(9, 1.234, 2.468));
    expect(faint[0].state.strokeStyle).toBe(fosColor(2.468, 1.234, 2.468));
    expect(faint[1].state.strokeStyle).toBe(fosColor(1.5, 1.234, 2.468));

    const filtered = drawResult({
      result: res,
      resultViewSettings: rvs({ surfaceDisplay: "filter", fosFilterMax: 2 }),
    });
    expect(filtered.strokes().filter((p) => p.state.globalAlpha === SLIP_SURFACE_OPACITY)).toHaveLength(1);

    const criticalOnly = drawResult({ result: res });
    expect(criticalOnly.strokes().filter((p) => p.state.globalAlpha === SLIP_SURFACE_OPACITY)).toHaveLength(0);
  });

  it("asks for the surfaces' colours in the order they are drawn, which decides their last digit", () => {
    // The scale remembers a colour per 1/10 000 of its range, the first asked
    // for. The top surface of the three, drawn first, sets it for the others.
    const range = { min: 1, max: 2 };
    const fos = [1.33331, 1.33335, 1.33339];
    const bar: Annotation = {
      id: "c", type: "color-bar", x: 0.8, y: 0.3, scaleMode: "fixed", scaleMin: range.min, scaleMax: range.max,
      // (a scheme of its own: no other test has asked it for a colour)
      scheme: "custom", schemeFrom: "#010203", schemeMid: "#fdfe02", schemeTo: "#0405fc",
    };
    const res = result({ allSurfaces: fos.map((f, i) => surface({ cy: 16 + i, fos: f })), maxFOS: 2 });
    const asked: number[] = [];
    const seen = vi.spyOn(fosColors, "fosColorIn").mockImplementation((_scheme, f) => {
      asked.push(f);
      return "#123456";
    });
    try {
      const view = rvs({ surfaceDisplay: "all", annotations: [bar] });
      const drawnWith = () => {
        asked.length = 0;
        drawResult({ result: res, resultViewSettings: view });
        return asked.filter((f) => fos.includes(f));
      };
      expect(drawnWith()).toEqual([...fos].reverse());
      // Remembered from then on.
      expect(drawnWith()).toEqual([]);
    } finally {
      seen.mockRestore();
    }
  });

  it("draws a result the same every time, and the next result with its own circles and colours", () => {
    const view = rvs({ surfaceDisplay: "all" });
    const faint = (res: AnalysisResult) =>
      drawResult({ result: res, resultViewSettings: view })
        .strokes()
        .filter((p) => p.state.globalAlpha === SLIP_SURFACE_OPACITY)
        .map((p) => ({ color: p.state.strokeStyle, points: pathPoints(p) }));
    const a = result({ allSurfaces: [surface(), surface({ cy: 16, fos: 1.5 })], maxFOS: 9 });
    const b = result({ allSurfaces: [surface(), surface({ cy: 18, fos: 2 })], maxFOS: 9 });
    const first = faint(a);
    expect(first).toHaveLength(1);
    // (the points and the colours are remembered from the first drawing)
    expect(faint(a)).toEqual(first);
    const next = faint(b);
    expect(next[0].color).toBe(fosColor(2, 1.234, 2.468));
    expect(next[0].points).not.toEqual(first[0].points);
    expect(faint(a)).toEqual(first);
  });

  it("draws the custom surfaces dashed with their own FOS labels only when asked, clear of the critical label", () => {
    const custom = surface({ cx: 15, cy: 16, fos: 1.5, customPlane: { kind: "circle", index: 0 } });
    // The same centre as the critical surface: its label would stand on the critical one's.
    const onCritical = surface({ radius: R + 1, fos: 1.75, customPlane: { kind: "circle", index: 1 } });
    const res = result({
      allSurfaces: [surface(), custom, onCritical],
      maxFOS: 1.75,
      customSurfaces: [
        { kind: "circle", index: 0, surface: custom },
        { kind: "circle", index: 1, surface: onCritical },
        { kind: "circle", index: 2, reason: "the circle does not cut the ground twice" },
        // The critical surface itself as a custom plane: drawn as critical, not again.
        { kind: "polyline", index: 0, surface: surface({ customPlane: { kind: "polyline", index: 0 } }) },
      ],
    });
    const dashed = (rec: ReturnType<typeof draw>) =>
      rec.strokes(CUSTOM_SURFACE_COLOR.hex).filter((p) => p.state.lineDash.length > 0 && strokedAt(p, CUSTOM_SURFACE_LINE_WIDTH_PX));
    // Off by default, whatever the surface display.
    expect(dashed(drawResult({ result: res }))).toHaveLength(0);
    expect(dashed(drawResult({ result: res, resultViewSettings: rvs({ surfaceDisplay: "all" }) }))).toHaveLength(0);
    expect(drawResult({ result: res, resultViewSettings: rvs({ showFosLabel: true }) }).findText("1.500")).toBeUndefined();

    const on = drawResult({ result: res, resultViewSettings: rvs({ showCustomSurfaces: true, showFosLabel: true }) });
    const lines = dashed(on);
    expect(lines).toHaveLength(2);
    expect(lines[0].state.lineDash).toEqual([8, 5]);
    const [ccx, ccy] = toC(15, 16);
    for (const [x, y] of pathPoints(lines[0])) expect(Math.hypot(x - ccx, y - ccy)).toBeCloseTo(R * SCALE, 6);
    // Each on a wider solid halo; the critical surface is still the one bold solid arc.
    expect(on.strokes().filter((p) => p.state.lineDash.length === 0 && p.state.lineWidth === 4)).toHaveLength(2);
    expect(on.strokes().filter((p) => strokedAt(p, CRITICAL_SURFACE_LINE_WIDTH_PX) && p.state.lineDash.length === 0 && pathPoints(p).length > 20)).toHaveLength(1);
    // Labels in the custom colour: the first at its centre, the second moved below the critical label.
    const label = on.findText("1.500")!;
    expect(label.state.fillStyle).toBe(CUSTOM_SURFACE_COLOR.hex);
    expect(label.x).toBeCloseTo(ccx + 3 * PX_PER_MM, 9);
    expect(label.y).toBeCloseTo(ccy - 1 * PX_PER_MM, 9);
    const critical = on.findText("1.234")!;
    const moved = on.findText("1.750")!;
    expect(moved.x).toBeCloseTo(critical.x, 9);
    // One label's plate (4.5 + 1 mm) and 0.5 mm lower, as the PDF stacks them.
    expect(moved.y).toBeCloseTo(critical.y + 6 * PX_PER_MM, 9);
    expect(on.depth()).toBe(0);
    // Without the FOS label, the surfaces but no labels.
    const noLabel = drawResult({ result: res, resultViewSettings: rvs({ showCustomSurfaces: true }) });
    expect(dashed(noLabel)).toHaveLength(2);
    expect(noLabel.findText("1.500")).toBeUndefined();
  });

  it("draws reinforcement forces on the critical surface", () => {
    const cs = surface({
      reinforcementForces: [{ index: 0, x: 12, y: 6, fx: -40, fy: 10, force: 41.2, passive: true }],
    });
    const rec = drawResult({ result: result({ criticalSurface: cs, allSurfaces: [cs] }) });
    const label = rec.findText(/41\.2 kN\/m$/)!;
    expect(label.state.textAlign).toBe("left");
    expect(label.x).toBeLessThan(toC(12, 6)[0]);
    // Passive: "F" after a drawn ÷.
    expect(rec.findText("F")!.x).toBeGreaterThan(label.x);
  });

  it("puts axis tick labels at round values inside the plot frame, with minor ticks", () => {
    const rec = drawResult({ resultViewSettings: rvs({ gridSpacing: 5, minorTicks: 4 }) });
    const xLabels = rec.texts.filter((t) => t.state.textAlign === "center" && /^-?\d+$/.test(t.text));
    expect(xLabels.length).toBeGreaterThan(2);
    for (const t of xLabels) {
      const wx = canvasToWorld(t.x, 0, W, H)[0];
      expect(wx).toBeCloseTo(Number(t.text), 6);
      expect(Math.abs(Number(t.text)) % 5).toBe(0);
    }
    const yLabels = rec.texts.filter((t) => t.state.textAlign === "right" && /^-?\d+$/.test(t.text));
    for (const t of yLabels) {
      // On its baseline, as the PDF writes it: RULER_Y_LABEL_BASELINE_MM below its tick.
      expect(canvasToWorld(0, t.y - RULER_Y_LABEL_BASELINE_MM * PX_PER_MM, W, H)[1]).toBeCloseTo(Number(t.text), 6);
    }
    // Minor ticks are 1 mm long, majors 2 mm (the PDF's).
    const tickLens = rec
      .strokes()
      .map(pathPoints)
      .filter((p) => p.length === 2 && p[0][0] === p[1][0])
      .map(([a, b]) => Math.abs(b[1] - a[1]));
    expect(tickLens.filter((l) => Math.abs(l - PX_PER_MM) < 1e-9).length).toBeGreaterThanOrEqual(xLabels.length * 3);
    expect(tickLens.filter((l) => Math.abs(l - 2 * PX_PER_MM) < 1e-9).length).toBeGreaterThanOrEqual(xLabels.length);
  });

  it("draws the frame as Layers › Frame says: off, no plot frame, ticks or labels; its style sets color, width, label size and labels", () => {
    const numbers = (rec: ReturnType<typeof drawResult>) => rec.texts.filter((t) => /^-?\d+(\.\d+)?$/.test(t.text));
    const frameRects = (rec: ReturnType<typeof drawResult>, widthMm: number) =>
      rec.calls.filter((c) => c.name === "strokeRect" && Math.abs(c.state.lineWidth - widthMm * PX_PER_MM) < 1e-9);
    const ticks = (rec: ReturnType<typeof drawResult>) =>
      rec
        .strokes()
        .map(pathPoints)
        .filter((p) => p.length === 2 && p[0][0] === p[1][0] && Math.abs(Math.abs(p[1][1] - p[0][1]) - 2 * PX_PER_MM) < 1e-9);
    const on = drawResult({ resultViewSettings: rvs() });
    expect(numbers(on).length).toBeGreaterThan(2);
    expect(frameRects(on, 0.4)).toHaveLength(1);
    expect(ticks(on).length).toBeGreaterThan(2);
    // Off: none of the three.
    const off = drawResult({ resultViewSettings: rvs({ paperFrame: { ...rvs().paperFrame, showFrame: false } }) });
    expect(numbers(off)).toHaveLength(0);
    expect(frameRects(off, 0.4)).toHaveLength(0);
    expect(ticks(off)).toHaveLength(0);
    // Styled: 8 px = 0.8 mm, red, 12 px labels (the F label's unit: 12 px = 10 pt).
    const styled = drawResult({ resultViewSettings: rvs({ layerStyles: { frame: { color: "#cc0000", width: 8, fontSize: 12 } } }) });
    const rect = frameRects(styled, 0.8);
    expect(rect).toHaveLength(1);
    expect(rect[0].state.strokeStyle).toBe("#cc0000");
    expect(numbers(styled).length).toBe(numbers(on).length);
    for (const t of numbers(styled)) {
      expect(t.state.fillStyle).toBe("#cc0000");
      expect(t.state.font).toBe(`${10 * MM_PER_PT * PX_PER_MM}px ${SHEET_SANS_FAMILY}`);
    }
    // Without labels: the ticks and the frame stay.
    const bare = drawResult({ resultViewSettings: rvs({ layerStyles: { frame: { labels: false } } }) });
    expect(numbers(bare)).toHaveLength(0);
    expect(ticks(bare).length).toBe(ticks(on).length);
    expect(frameRects(bare, 0.4)).toHaveLength(1);
  });

  it("draws a grid line at every labelled tick (one spacing for grid and ticks)", () => {
    for (const scale of [6, 10, 14, 20, 35]) {
      const w2c = (wx: number, wy: number, w: number, h: number): [number, number] => [
        w / 2 + (wx - CX) * scale,
        h / 2 - (wy - CY) * scale,
      ];
      const c2w = (cx: number, cy: number, w: number, h: number): [number, number] => [
        (cx - w / 2) / scale + CX,
        -(cy - h / 2) / scale + CY,
      ];
      const rec = drawResult({ worldToCanvas: w2c, canvasToWorld: c2w, viewScale: scale, resultViewSettings: rvs({ showGrid: true }) });
      // (the sheet's grid: GRID_COLOR, as the PDF; its lines in one path, a moveTo and a lineTo each)
      const gridX = rec
        .strokes(GRID_COLOR.hex)
        .flatMap((p) => {
          const pts = pathPoints(p);
          return pts.flatMap((a, i) => (i % 2 === 0 && pts[i + 1] && a[0] === pts[i + 1][0] ? [a[0]] : []));
        });
      const tickX = rec.texts.filter((t) => t.state.textAlign === "center" && /^-?\d+(\.\d+)?$/.test(t.text)).map((t) => t.x);
      expect(tickX.length, `scale ${scale}`).toBeGreaterThan(1);
      for (const x of tickX) {
        expect(gridX.some((g) => Math.abs(g - x) < 1e-6), `tick at ${x}px, scale ${scale}`).toBe(true);
      }
    }
  });

  it("hides the grid when switched off", () => {
    const on = drawResult({ resultViewSettings: rvs({ showGrid: true }) });
    const off = drawResult({ resultViewSettings: rvs({ showGrid: false }) });
    expect(on.strokes(GRID_COLOR.hex).length).toBeGreaterThan(0);
    expect(off.strokes(GRID_COLOR.hex)).toHaveLength(0);
  });

  it("renders text annotations with resolved placeholders, one line per row", () => {
    const anno: Annotation = { id: "t", type: "text", x: 0.2, y: 0.2, text: "FOS #FOS\nsecond", bold: true };
    const rec = drawResult({ resultViewSettings: rvs({ annotations: [anno] }) });
    const first = rec.texts.find((t) => t.text.startsWith("FOS "))!;
    expect(first.text).toContain("1.23");
    expect(first.state.font).toMatch(/^normal bold /);
    const second = rec.findText("second")!;
    expect(second.x).toBe(first.x);
    expect(second.y).toBeGreaterThan(first.y);
  });

  it("draws a colour bar with the F title and a capped top tick", () => {
    const anno: Annotation = { id: "c", type: "color-bar", x: 0.8, y: 0.3 };
    const capped = drawResult({
      result: result({ maxFOS: 10 }),
      resultViewSettings: rvs({ annotations: [anno] }),
    });
    expect(capped.textStrings()).toContain("F");
    expect(capped.textStrings()).toContain("≥ 2.47");
    expect(capped.textStrings()).toContain("1.23");
    // Top of the gradient is the high-FOS colour, bottom the critical colour.
    const bars = capped.callsOf("fillRect").filter((c) => c.args[3] === 2);
    expect(bars[0].state.fillStyle).toBe(fosColor(2.468, 1.234, 2.468));
    expect(bars.at(-1)!.state.fillStyle).toBe(fosColor(1.234, 1.234, 2.468));

    const uncapped = drawResult({ resultViewSettings: rvs({ annotations: [anno] }) });
    expect(uncapped.textStrings()).toContain("1.80");
    expect(uncapped.textStrings().some((t) => t.startsWith("≥"))).toBe(false);
  });

  it("colours the surfaces and the bar by the bar's range and scheme", () => {
    const s2 = surface({ cx: 15, cy: 16, fos: 1.5 });
    const s3 = surface({ cx: 15, cy: 18, fos: 9 });
    const res = result({ allSurfaces: [surface(), s2, s3], maxFOS: 9 });
    const faintOf = (rec: ReturnType<typeof drawResult>) =>
      rec.strokes().filter((p) => p.state.globalAlpha === SLIP_SURFACE_OPACITY);
    const barsOf = (rec: ReturnType<typeof drawResult>) => rec.callsOf("fillRect").filter((c) => c.args[3] === 2);

    // A fixed range 1–2 on a greyscale scheme: FOS 9 past the top is "≥ 2.00"
    // and light grey; FOS 1.5 is the middle grey; the critical FOS below the
    // bottom reads "≤ 1.00".
    const fixed: Annotation = {
      id: "c",
      type: "color-bar",
      x: 0.8,
      y: 0.3,
      scaleMode: "fixed",
      scaleMin: 1.3,
      scaleMax: 2,
      scheme: "greyscale",
    };
    const grey = drawResult({ result: res, resultViewSettings: rvs({ surfaceDisplay: "all", annotations: [fixed] }) });
    expect(grey.textStrings()).toContain("≥ 2.00");
    expect(grey.textStrings()).toContain("≤ 1.30");
    expect(grey.textStrings()).toContain("1.58");
    const scale = colorScaleOfBar(fixed, res);
    expect(faintOf(grey)[0].state.strokeStyle).toBe("#c8c8c8");
    expect(faintOf(grey)[1].state.strokeStyle).toBe(scale.colorOf(1.5));
    expect(faintOf(grey)[1].state.strokeStyle).toBe(fosColorIn({ id: "greyscale" }, 1.5, 1.3, 2));
    expect(barsOf(grey)[0].state.fillStyle).toBe("#c8c8c8");
    expect(barsOf(grey).at(-1)!.state.fillStyle).toBe("#000000");

    // Bounds out of order: the automatic range, with its own message in the panel.
    const bad = drawResult({
      result: res,
      resultViewSettings: rvs({ surfaceDisplay: "all", annotations: [{ ...fixed, scaleMin: 3, scheme: "classic" }] }),
    });
    expect(bad.textStrings()).toContain("≥ 2.47");
    expect(faintOf(bad)[1].state.strokeStyle).toBe(fosColor(1.5, 1.234, 2.468));

    // Following the filter: the scale ends at the filter's limit, also in "all" mode.
    const custom: Annotation = {
      ...fixed,
      scaleMode: "filter",
      scheme: "custom",
      schemeFrom: "#ff0000",
      schemeMid: "#ffffff",
      schemeTo: "#0000ff",
    };
    const follow = drawResult({
      result: res,
      resultViewSettings: rvs({ surfaceDisplay: "all", fosFilterMax: 1.766, annotations: [custom] }),
    });
    expect(follow.textStrings()).toContain("≥ 1.77");
    expect(follow.textStrings()).toContain("1.23");
    expect(faintOf(follow)[0].state.strokeStyle).toBe("#0000ff");
    expect(faintOf(follow)[1].state.strokeStyle).toBe("#ffffff");
    expect(barsOf(follow)[0].state.fillStyle).toBe("#0000ff");
    expect(barsOf(follow).at(-1)!.state.fillStyle).toBe("#ff0000");

    // The first colour bar sets the scale of the plot.
    const two = drawResult({
      result: res,
      resultViewSettings: rvs({ surfaceDisplay: "all", annotations: [fixed, { ...custom, id: "d" }] }),
    });
    expect(faintOf(two)[0].state.strokeStyle).toBe("#c8c8c8");
  });

  it("draws a slice plot with round ticks on both axes, or a placeholder without slices", () => {
    const anno: Annotation = { id: "p", type: "plot", x: 0.5, y: 0.5, plotAxisX: "slice", plotAxisY: "cohesion" };
    const empty = drawResult({ resultViewSettings: rvs({ annotations: [anno] }) });
    expect(empty.textStrings()).toContain("No slice data");

    const rec = drawResult({
      result: result({
        criticalSlices: [slice(6, 8, { cohesion: 10 }), slice(8, 10, { cohesion: 20 }), slice(10, 12, { cohesion: 30 })],
      }),
      resultViewSettings: rvs({ annotations: [anno] }),
    });
    expect(rec.textStrings()).not.toContain("No slice data");
    const line = rec.strokes("#26a69a")[0];
    const pts = pathPoints(line);
    expect(pts).toHaveLength(3);
    // Rising cohesion → rising curve (screen y decreasing).
    expect(pts[0][1]).toBeGreaterThan(pts[1][1]);
    expect(pts[1][1]).toBeGreaterThan(pts[2][1]);
    expect(rec.fills("#26a69a")).toHaveLength(3);
    // Cohesion 10–30 gets the ticks 10, 15, 20, 25, 30; the slices 1, 2, 3.
    const labels = rec.textStrings();
    for (const t of ["10", "15", "20", "25", "30", "1", "2", "3"]) expect(labels).toContain(t);
    // The x axis is titled, and the top tick value is clear of the plot title.
    expect(labels).toContain("Slice");
    const title = rec.texts.find((t) => t.text === "Cohesion (kPa)")!;
    const top = rec.texts.find((t) => t.text === "30")!;
    const titleSize = Number(title.state.font.match(/([\d.]+)px/)![1]);
    const tickSize = Number(top.state.font.match(/([\d.]+)px/)![1]);
    // (the tick value is centred on its tick)
    expect(top.y - tickSize / 2).toBeGreaterThan(title.y + titleSize);
  });

  it("outlines selected annotations and the paper frame with a dashed rectangle", () => {
    const anno: Annotation = { id: "t", type: "text", x: 0.2, y: 0.2, text: "Hi" };
    const none = drawResult({ resultViewSettings: rvs({ annotations: [anno] }) });
    expect(none.strokes("#0078d4")).toHaveLength(0);
    const selected = drawResult({
      resultViewSettings: rvs({ annotations: [anno] }),
      selectedAnnotationIds: ["t"],
      selectedResultObject: "paper-frame",
    });
    const outlines = selected.strokes("#0078d4");
    expect(outlines).toHaveLength(2);
    expect(outlines.every((p) => p.state.lineDash.join() === "4,3")).toBe(true);
  });

  it("does not draw edit affordances (vertices, crosshair) in result mode", () => {
    const rec = drawResult({ mouseWorld: [5, 5], selection: EXTERIOR });
    expect(rec.texts.some((t) => t.text.startsWith("("))).toBe(false);
    expect(rec.strokes().some((p) => p.state.lineDash.join() === "4,4")).toBe(false);
  });
});

describe("custom search plane handles", () => {
  const CIRCLE_PLANE = { id: "c1", cx: 15, cy: 14, radius: 10 };
  const LINE_PLANE = { id: "p1", cx: 0, cy: 0, radius: 0, points: [[5, 10], [15, 3], [25, 5]] as [number, number][] };
  const planes = [CIRCLE_PLANE, LINE_PLANE];
  const handleDots = (rec: ReturnType<typeof draw>) => rec.callsOf("arc").filter((c) => c.args[2] === POINT_RADIUS - 1);

  it("draws handles on the selected plane's vertices or centre (crossed), small dots on the others, in the edit view only", () => {
    const smallDots = (rec: ReturnType<typeof draw>) => rec.callsOf("arc").filter((c) => c.args[2] === 3);
    const at = (calls: { args: unknown[] }[]) => calls.map((c) => [c.args[0], c.args[1]] as [number, number]);
    const circle = draw({ customSearchPlanes: planes, selection: { object: { type: "customPlane", id: "c1" }, point: null } });
    expect(at(handleDots(circle)).some((c) => close(c, toC(15, 14)))).toBe(true);
    for (const [x, y] of LINE_PLANE.points) expect(at(smallDots(circle)).some((c) => close(c, toC(x, y)))).toBe(true);
    const [cx, cy] = toC(15, 14);
    const arm = POINT_RADIUS + 2;
    expect(circle.strokes().some((p) => hasPoints(p, [[cx - arm, cy], [cx + arm, cy], [cx, cy - arm], [cx, cy + arm]]))).toBe(true);
    const line = draw({ customSearchPlanes: planes, selection: { object: { type: "customPlane", id: "p1" }, point: null } });
    for (const [x, y] of LINE_PLANE.points) expect(at(handleDots(line)).some((c) => close(c, toC(x, y)))).toBe(true);
    expect(handleDots(draw({ customSearchPlanes: planes }))).toHaveLength(0);
    expect(handleDots(draw({ customSearchPlanes: planes, mode: "result", selection: { object: { type: "customPlane", id: "p1" }, point: null } }))).toHaveLength(0);
    expect(handleDots(draw({ customSearchPlanes: [] }))).toHaveLength(0);
  });

  it("highlights the hovered handle, the hovered rim and the picked plane", () => {
    const hover = draw({
      customSearchPlanes: planes,
      selection: { object: { type: "customPlane", id: "p1" }, point: null },
      hoverHit: { kind: "customVertex", planeId: "p1", pointIndex: 1 },
    });
    const [vx, vy] = toC(15, 3);
    expect(hover.fills(POINT_COLOR_HOVER).some((p) => p.segments.some((s) => s.op === "arc" && close([s.x, s.y], [vx, vy])))).toBe(true);
    // The whole rim as a ring while the pointer is on it (the dashed arc is clipped to the model).
    const rim = draw({ customSearchPlanes: planes, hoverHit: { kind: "customCircle", planeId: "c1", handle: "rim" } });
    expect(rim.strokes(POINT_COLOR_HOVER).some((p) => p.segments.some((s) => s.op === "arc" && s.r === 10 * SCALE))).toBe(true);
    expect(draw({ customSearchPlanes: planes }).strokes(POINT_COLOR_HOVER)).toHaveLength(0);
    // The selected plane: its dashed line and its handles in the selection colour.
    const picked = draw({ customSearchPlanes: planes, selection: { object: { type: "customPlane", id: "p1" }, point: null } });
    const line = picked.strokes(POINT_COLOR).find((p) => p.state.lineDash.length > 0)!;
    expect(line).toBeDefined();
    expect(hasPoints(line, LINE_PLANE.points.map(([x, y]) => toC(x, y)))).toBe(true);
    expect(picked.fills(POINT_COLOR)).toHaveLength(LINE_PLANE.points.length);
    expect(draw({ customSearchPlanes: planes }).strokes(POINT_COLOR)).toHaveLength(0);
  });
});

describe("drawCanvas — finite element mesh", () => {
  // two elements sharing the edge (2, 1)–(6, 4)
  const fem = {
    factorOfSafety: 1.2, failedF: 1.21, flowRule: "davis-b" as const, levels: [{ elements: 2, fos: 1.2 }],
    warnings: [], elapsedMs: 1,
    x: [2, 6, 6, 2], y: [1, 1, 4, 4], triangles: [0, 1, 2, 0, 2, 3],
    plasticShear: [1, 0.5], displacement: [0, 0, 0, 0, 0, 0, 0, 0],
  };
  const drawFem = (over: Partial<ResultViewSettings>) =>
    draw({ mode: "result", result: result({ fem }), resultViewSettings: rvs(over) });
  const meshPath = (rec: ReturnType<typeof draw>) =>
    rec.strokes().find((p) => p.segments.filter((g) => g.op === "moveTo").length === 5 && p.state.globalAlpha === 0.35);

  it("lists each edge once", () => {
    expect(femMeshEdges([0, 1, 2, 0, 2, 3])).toEqual([[0, 1], [1, 2], [2, 0], [2, 3], [3, 0]]);
  });

  it("is off by default, drawn thin under the plastic zone when turned on", () => {
    expect(meshPath(drawFem({}))).toBeUndefined();
    const rec = drawFem({ showFemMesh: true });
    const mesh = meshPath(rec)!;
    expect(mesh).toBeDefined();
    expect(mesh.state.lineWidth).toBeLessThan(1);
    const moves = mesh.segments.filter((g) => g.op === "moveTo").map((g) => [g.x, g.y]);
    expect(moves).toContainEqual(toC(2, 1));
    // under the plastic zone
    const zone = rec.paths.findIndex((p) => p.kind === "fill" && p.state.fillStyle.startsWith("rgba(214, 40, 40"));
    expect(zone).toBeGreaterThan(rec.paths.indexOf(mesh));
  });

  it("draws the mesh without the plastic zone", () => {
    const rec = drawFem({ showFemMesh: true, showFemPlasticZone: false });
    expect(meshPath(rec)).toBeDefined();
    expect(rec.paths.some((p) => p.kind === "fill" && p.state.fillStyle.startsWith("rgba(214, 40, 40"))).toBe(false);
  });
});

describe("drawCanvas — reference annotations", () => {
  const LINE: Annotation = {
    id: "l",
    type: "reference",
    shape: "polyline",
    points: [
      [2, 10],
      [12, 4],
      [22, 5],
    ],
    label: "F = 0.664 (other program)",
    dash: "dashed",
  };
  const CIRCLE: Annotation = { id: "c", type: "reference", shape: "circle", cx: 15, cy: 14, radius: 10, color: "#ff0000", label: "paper" };
  const drawRefs = (over: Partial<DrawCanvasParams> = {}, annotations: Annotation[] = [LINE, CIRCLE]) =>
    draw({ mode: "result", result: result(), resultViewSettings: rvs({ annotations, showFosLabel: true }), ...over });

  it("strokes a polyline through its points in the reference colour, dashed, under the critical surface", () => {
    const rec = drawRefs();
    const line = rec.strokes("#a21caf").find((p) => pathPoints(p).length === 3)!;
    expect(line).toBeDefined();
    expect(hasPoints(line, (LINE as { points: [number, number][] }).points.map(([x, y]) => toC(x, y)))).toBe(true);
    expect(line.state.lineDash).toEqual([21, 13].map((d) => expect.closeTo(stylePx(d), 9)));
    expect(line.state.lineWidth).toBeCloseTo(stylePx(4), 9);
    const critical = rec.strokes().find((p) => strokedAt(p, CRITICAL_SURFACE_LINE_WIDTH_PX) && pathPoints(p).length > 20)!;
    expect(rec.paths.indexOf(line)).toBeLessThan(rec.paths.indexOf(critical));
  });

  it("strokes a circle's arc below the ground in its own colour, with the lowest point on it", () => {
    const rec = drawRefs();
    const arc = rec.strokes("#ff0000").find((p) => pathPoints(p).length > 8)!;
    expect(arc).toBeDefined();
    const pts = pathPoints(arc).map(([x, y]) => canvasToWorld(x, y, W, H));
    for (const [x, y] of pts) {
      expect(Math.hypot(x - 15, y - 14)).toBeCloseTo(10, 6);
      expect(y).toBeLessThanOrEqual(surfaceYAtX(COORDS, x)! + 1e-6);
    }
    expect(pts.some(([x, y]) => Math.abs(x - 15) < 1e-9 && Math.abs(y - 4) < 1e-9)).toBe(true);
    // Drawn whole when not clipped: closed, above the ground too.
    const whole = drawRefs({}, [{ ...CIRCLE, clip: "none" }]);
    const ring = pathPoints(whole.strokes("#ff0000").find((p) => pathPoints(p).length > 100)!);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
  });

  it("labels the lines in their colour on a plate, the circle's below its lowest point, clear of the FOS label", () => {
    const rec = drawRefs();
    const paper = rec.findText("paper")!;
    expect(paper.state.fillStyle).toBe("#ff0000");
    const [ax, ay] = toC(15, 4);
    expect(paper.y).toBeGreaterThan(ay);
    expect(Math.abs(paper.x - ax)).toBeLessThan(60);
    const other = rec.findText("F = 0.664 (other program)")!;
    expect(other.state.fillStyle).toBe("#a21caf");
    expect(rec.callsOf("fillRect").filter((c) => c.state.globalAlpha === 0.85)).toHaveLength(2);
    // The FOS label is drawn before the reference labels, so they keep off it.
    const fos = rec.findText("1.234")!;
    expect(rec.texts.indexOf(fos)).toBeLessThan(rec.texts.indexOf(paper));
    // No label for a blank one.
    const blank = drawRefs({}, [{ ...LINE, label: "  " }]);
    expect(blank.callsOf("fillRect").filter((c) => c.state.globalAlpha === 0.85)).toHaveLength(0);
  });

  it("keeps the labels off the custom surfaces' FOS labels", () => {
    const plateOf = (rec: ReturnType<typeof draw>) => {
      const [left, top, w, h] = rec.callsOf("fillRect").find((c) => c.state.globalAlpha === 0.85)!.args as number[];
      return { left, top, right: left + w, bottom: top + h };
    };
    const alone = plateOf(drawRefs({}, [CIRCLE]));
    // A custom surface whose FOS label stands where the reference label went.
    const [ax, ay] = canvasToWorld(alone.left - 5, alone.top + 13, W, H);
    const custom = surface({ cx: ax, cy: ay, fos: 1.5, customPlane: { kind: "circle", index: 0 } });
    const res = result({ allSurfaces: [surface(), custom], customSurfaces: [{ kind: "circle", index: 0, surface: custom }] });
    const rec = draw({ mode: "result", result: res, resultViewSettings: rvs({ annotations: [CIRCLE], showFosLabel: true, showCustomSurfaces: true }) });
    const label = rec.findText("1.500")!;
    const tw = "1.500".length * 12 * 0.6 * 1.2; // generous: wider than the recorded measure
    const fosBox = { left: label.x - 1, top: label.y + 4 - 11, right: label.x + tw + 1, bottom: label.y + 4 + 3 };
    expect(fosBox.left < alone.right && alone.left < fosBox.right && fosBox.top < alone.bottom && alone.top < fosBox.bottom).toBe(true);
    const plate = plateOf(rec);
    const overlaps = plate.left < fosBox.right && fosBox.left < plate.right && plate.top < fosBox.bottom && fosBox.top < plate.bottom;
    expect(overlaps).toBe(false);
    expect(rec.texts.indexOf(label)).toBeLessThan(rec.texts.indexOf(rec.findText("paper")!));
  });

  it("draws handles for a selected reference annotation instead of the paper outline", () => {
    const rec = drawRefs({ selectedAnnotationIds: ["l", "c"] });
    expect(rec.strokes("#0078d4")).toHaveLength(0);
    // Three vertices and a centre.
    expect(rec.fills("#0078d4")).toHaveLength(4);
    const hovered = drawRefs({ selectedAnnotationIds: ["l"], hoverHit: { kind: "referenceVertex", annoId: "l", pointIndex: 1 } });
    expect(hovered.fills(POINT_COLOR_HOVER)).toHaveLength(1);
    expect(drawRefs().fills("#0078d4")).toHaveLength(0);
  });

  it("draws the selection's handles and outlines after every annotation, the objects in their place", () => {
    const text: Annotation = { id: "t", type: "text", x: 0.5, y: 0.4, text: "Over the centre" };
    const table: Annotation = { id: "m", type: "material-table", x: 0.9, y: 0.05, anchor: "top-right" };
    const rec = drawRefs({ selectedAnnotationIds: ["c", "m"] }, [LINE, CIRCLE, text, table]);
    const lastCall = (name: string, match: (c: (typeof rec.calls)[number]) => boolean) =>
      rec.calls.reduce((last, c, i) => (c.name === name && match(c) ? i : last), -1);
    const calls = rec.calls;
    const centreFill = calls.findIndex((c) => c.name === "fill" && c.state.fillStyle === "#0078d4");
    const outline = calls.findIndex((c) => c.name === "strokeRect" && c.state.strokeStyle === "#0078d4");
    const textDrawn = lastCall("fillText", (c) => c.args[0] === "Over the centre");
    const tableDrawn = lastCall("fillText", (c) => c.args[0] === DEFAULT_MATERIAL.name);
    const fosDrawn = lastCall("fillText", (c) => c.args[0] === "1.234");
    expect(Math.min(centreFill, outline, textDrawn, tableDrawn, fosDrawn)).toBeGreaterThanOrEqual(0);
    // The circle's centre handle and the table's outline after the text, the table and the F label.
    for (const drawn of [textDrawn, tableDrawn, fosDrawn]) {
      expect(centreFill).toBeGreaterThan(drawn);
      expect(outline).toBeGreaterThan(drawn);
    }
    // The circle's arc itself stays under the critical surface.
    const arc = rec.strokes("#ff0000").find((p) => pathPoints(p).length > 8)!;
    const critical = rec.strokes().find((p) => p !== arc && strokedAt(p, CRITICAL_SURFACE_LINE_WIDTH_PX) && pathPoints(p).length > 20)!;
    expect(critical).toBeDefined();
    expect(rec.paths.indexOf(arc)).toBeLessThan(rec.paths.indexOf(critical));
    expect(rec.depth()).toBe(0);
    // Nothing selected: no handles, no outline, and the same drawing otherwise.
    const none = drawRefs({}, [LINE, CIRCLE, text, table]);
    expect(none.fills("#0078d4")).toHaveLength(0);
    expect(none.strokes("#0078d4")).toHaveLength(0);
  });

  it("shows a reference annotation in the edit view only when asked, and keeps save/restore balanced", () => {
    const hidden = draw({ resultViewSettings: rvs({ annotations: [LINE] }) });
    expect(hidden.strokes("#a21caf")).toHaveLength(0);
    const shown = draw({ resultViewSettings: rvs({ annotations: [{ ...LINE, showInEdit: true }] }) });
    expect(shown.strokes("#a21caf")).toHaveLength(1);
    expect(shown.findText("F = 0.664 (other program)")).toBeDefined();
    expect(shown.depth()).toBe(0);
    expect(drawRefs({ selectedAnnotationIds: ["l", "c"] }).depth()).toBe(0);
  });
});

// ── Dark theme: the drawing in the dark sheet's ink ──────────
describe("drawCanvas — dark theme ink", () => {
  /** The dark theme's ink tokens, as index.css sets them. */
  const DARK: Partial<Record<keyof CanvasInk, string>> = {
    critical: "#eef0f2",
    udl: "#ffa198",
    udlHatch: "#ffd2cc",
    lineLoad: "#9cc2ff",
    annotationText: "#eef0f2",
    colorBar: "#e6e8eb",
    tableText: "#e1e4e8",
    tableBg: "#30353b",
    waterLine: "#7ea8ff",
  };
  const root = () => document.documentElement;
  beforeEach(() => {
    root().dataset.theme = "dark";
    for (const [key, value] of Object.entries(DARK)) root().style.setProperty(INK_TOKENS[key as keyof CanvasInk], value);
  });
  afterEach(() => {
    delete root().dataset.theme;
    for (const key of Object.keys(DARK)) root().style.removeProperty(INK_TOKENS[key as keyof CanvasInk]);
  });

  const drawDark = (over: Partial<ResultViewSettings> = {}, params: Partial<DrawCanvasParams> = {}) =>
    draw({
      mode: "result",
      result: result({ criticalSlices: [slice(6, 8), slice(8, 10)] }),
      resultViewSettings: rvs({ showFosLabel: true, showCentreMarker: true, showSlices: true, ...over }),
      ...params,
    });
  const isArc = (p: PaintedPath) => strokedAt(p, CRITICAL_SURFACE_LINE_WIDTH_PX) && pathPoints(p).length > 20;

  it("reads the tokens (the print colours where none is set)", () => {
    expect(themeInk().critical).toBe("#eef0f2");
    expect(themeInk().udlHover).toBe(PRINT_INK.udlHover);
  });

  it("draws the critical surface, its radius lines, centre, slices and FOS label in the light ink over the sheet", () => {
    const rec = drawDark({ showSoilColor: false });
    const arcs = rec.strokes().filter(isArc);
    expect(arcs.map((p) => p.state.strokeStyle)).toEqual(["#eef0f2"]);
    expect(rec.findText("1.234")!.state.fillStyle).toBe("#eef0f2");
    // radius lines (to the entry and the exit) and the centre dot
    expect(rec.strokes("#eef0f2").filter((p) => p.state.lineWidth === 1 && pathPoints(p).length === 2).length).toBeGreaterThanOrEqual(2);
    expect(rec.fills("#eef0f2").length).toBeGreaterThanOrEqual(1);
    // nothing of it black on the dark sheet
    expect(rec.strokes(CRITICAL_SURFACE_COLOR.hex).filter((p) => isArc(p) || (pathPoints(p).length === 2 && p.state.lineWidth < 1))).toHaveLength(0);
  });

  it("draws the critical surface and the slices in the light ink over a light soil fill too, on a thin halo", () => {
    const rec = drawDark();
    const arcs = rec.strokes().filter(isArc);
    expect(arcs.map((p) => p.state.strokeStyle)).toEqual(["#eef0f2"]);
    // the halo: the same arc 2 px wider, in the sheet's colour, under it
    const halo = rec.strokes().filter((p) => Math.abs(p.state.lineWidth - (stylePx(CRITICAL_SURFACE_LINE_WIDTH_PX) + 2)) < 1e-9 && pathPoints(p).length > 20);
    expect(halo).toHaveLength(1);
    expect(halo[0].state.strokeStyle).not.toBe("#eef0f2");
    expect(rec.paths.indexOf(halo[0])).toBeLessThan(rec.paths.indexOf(arcs[0]));
    // one colour per line: no clip by the fills, nothing black or white over them
    expect(rec.paths.filter((p) => p.kind === "clip" && p.fillRule === "evenodd")).toHaveLength(0);
    expect(rec.strokes(CRITICAL_SURFACE_COLOR.hex).filter((p) => isArc(p) || (pathPoints(p).length === 2 && p.state.lineWidth < 1))).toHaveLength(0);
    // the slice lines: in the ink (not white over a dark fill), on their own wider halo
    const slices = rec.strokes("#eef0f2").filter((p) => p.state.lineWidth < 1 && pathPoints(p).length >= 2);
    expect(slices.length).toBeGreaterThan(0);
    const same = (p: PaintedPath) => JSON.stringify(pathPoints(p)) === JSON.stringify(pathPoints(slices[0]));
    const sliceHalo = rec.strokes().filter((p) => p !== slices[0] && same(p) && p.state.lineWidth > slices[0].state.lineWidth);
    expect(sliceHalo).toHaveLength(1);
    expect(rec.paths.indexOf(sliceHalo[0])).toBeLessThan(rec.paths.indexOf(slices[0]));
    expect(rec.depth()).toBe(0);
  });

  it("draws a water line in its light colour over the fills, on a halo", () => {
    const rec = drawDark(
      { showSoilColor: true },
      { piezometricLine: { ...DEFAULT_PIEZO_LINE, lines: [{ id: "w1", name: "Water 1", color: "#0000ff", coordinates: [[0, 6], [30, 6]] }], activeLineId: "w1" } },
    );
    const water = rec.strokes().filter((p) => pathPoints(p).length === 2 && pathPoints(p)[0][1] === pathPoints(p)[1][1] && p.state.lineDash.length === 0);
    const ink = water.filter((p) => p.state.strokeStyle === "#7ea8ff");
    expect(ink.length).toBeGreaterThan(0);
    expect(water.some((p) => p.state.strokeStyle !== "#7ea8ff" && p.state.lineWidth > ink[0].state.lineWidth)).toBe(true);
    expect(rec.strokes(PIEZO_COLOR.hex)).toHaveLength(0);
  });

  it("draws loads, text annotations without a colour, the colour bar and the material table in the dark ink", () => {
    const rec = drawDark(
      {
        showSoilColor: false,
        annotations: [
          { id: "t", type: "text", x: 0.1, y: 0.1, text: "Plain" },
          { id: "t2", type: "text", x: 0.1, y: 0.2, text: "Own colour", color: "#123456" },
          { id: "c", type: "color-bar", x: 0.8, y: 0.2 },
          { id: "m", type: "material-table", x: 0.9, y: 0.05, anchor: "top-right" },
        ],
      },
      { udls: [{ id: "u1", magnitude: 15, x1: 2, x2: 8 }], lineLoads: [{ id: "l1", magnitude: 50, x: 25 }] },
    );
    expect(rec.findText("q = 15 kPa")!.state.fillStyle).toBe("#ffa198");
    expect(rec.findText("P = 50 kN/m")!.state.fillStyle).toBe("#9cc2ff");
    expect(rec.strokes("#ffa198").length).toBeGreaterThan(0);
    expect(rec.strokes(UDL_LOAD_COLOR.hex)).toHaveLength(0);
    expect(rec.findText("Plain")!.state.fillStyle).toBe("#eef0f2");
    expect(rec.findText("Own colour")!.state.fillStyle).toBe("#123456");
    expect(rec.findText("F")!.state.fillStyle).toBe("#e6e8eb");
    expect(rec.findText(DEFAULT_MATERIAL.name)!.state.fillStyle).toBe("#e1e4e8");
    expect(rec.fills("#30353b").length).toBeGreaterThan(0);
  });

  it("keeps the print colours without the tokens (the light theme sets them to these)", () => {
    root().dataset.theme = "light";
    for (const key of Object.keys(DARK)) root().style.removeProperty(INK_TOKENS[key as keyof CanvasInk]);
    const rec = drawDark({}, { udls: [{ id: "u1", magnitude: 15, x1: 2, x2: 8 }] });
    expect(rec.strokes().filter(isArc).map((p) => p.state.strokeStyle)).toEqual([CRITICAL_SURFACE_COLOR.hex]);
    expect(rec.findText("1.234")!.state.fillStyle).toBe(CRITICAL_SURFACE_COLOR.hex);
    expect(rec.findText("q = 15 kPa")!.state.fillStyle).toBe(UDL_LOAD_COLOR.hex);
    // one pass: no even-odd clips for the lines over the fills, and no halo
    expect(rec.paths.filter((p) => p.kind === "clip" && p.fillRule === "evenodd")).toHaveLength(0);
    expect(rec.strokes().filter((p) => Math.abs(p.state.lineWidth - (stylePx(CRITICAL_SURFACE_LINE_WIDTH_PX) + 2)) < 1e-9 && pathPoints(p).length > 20)).toHaveLength(0);
  });
});

describe("drawCanvas — layer order", () => {
  const ANNOS: Annotation[] = [
    { id: "m", type: "material-table", x: 0.9, y: 0.05, anchor: "top-right" },
    { id: "r", type: "reference", shape: "polyline", points: [[3, 9], [12, 3], [19, 4]], label: "other program" },
    { id: "t", type: "text", x: 0.1, y: 0.1, text: "Hello" },
  ];
  const view = (over: Partial<ResultViewSettings> = {}) =>
    rvs({ showSlices: true, showFosLabel: true, showCentreMarker: true, surfaceDisplay: "all", annotations: ANNOS, ...over });
  const drawOrdered = (over: Partial<ResultViewSettings> = {}) =>
    draw({
      mode: "result",
      result: result({ criticalSlices: [slice(6, 8), slice(8, 10), slice(10, 12), slice(12, 14)] }),
      resultViewSettings: view(over),
    });
  const log = (rec: ReturnType<typeof draw>) => JSON.stringify(rec.calls.map((c) => [c.name, c.args, c.state, c.depth]));
  const soilFill = (rec: ReturnType<typeof draw>) => rec.paths.findIndex((p) => p.kind === "fill" && p.state.fillStyle === DEFAULT_MATERIAL.color);
  /** The slice lines: vertical two-point strokes inside the sliding mass. */
  const sliceStrokes = (rec: ReturnType<typeof draw>) =>
    rec.paths.flatMap((p, i) => {
      const pts = pathPoints(p);
      if (p.kind !== "stroke" || pts.length !== 2 || pts[0][0] !== pts[1][0] || pts[0][1] === pts[1][1]) return [];
      const [[x, y1], [, y2]] = pts.map(([px, py]) => canvasToWorld(px, py, W, H));
      // at a slice boundary, between the slip surface and the ground (not a grid line)
      return [6, 8, 10, 12, 14].some((b) => Math.abs(x - b) < 1e-6) && Math.min(y1, y2) > 1 && Math.max(y1, y2) < 10.5 ? [i] : [];
    });
  const textIndex = (rec: ReturnType<typeof draw>, text: string) => rec.texts.findIndex((t) => t.text === text);

  it("draws exactly the same with the default order stored as without one", () => {
    const keys = ["soilColor", "r", "surfaces", "criticalSurface", "slices", "center", "fosLabel", "m", "t"];
    expect(log(drawOrdered({ layerOrder: keys }))).toBe(log(drawOrdered()));
  });

  it("draws the soil colours over the slices when they are moved above them", () => {
    const before = drawOrdered();
    expect(sliceStrokes(before).length).toBeGreaterThan(0);
    expect(soilFill(before)).toBeLessThan(sliceStrokes(before)[0]);
    const after = drawOrdered({ layerOrder: ["r", "surfaces", "criticalSurface", "slices", "soilColor", "center", "fosLabel", "m", "t"] });
    expect(soilFill(after)).toBeGreaterThan(Math.max(...sliceStrokes(after)));
    // drawn once (the other fill is the material table's swatch)
    const fills = (rec: ReturnType<typeof draw>) => rec.paths.filter((p) => p.kind === "fill" && p.state.fillStyle === DEFAULT_MATERIAL.color).length;
    expect(fills(after)).toBe(fills(before));
    expect(after.depth()).toBe(0);
  });

  it("draws a text annotation under the material table when it is moved below it", () => {
    const before = drawOrdered();
    expect(textIndex(before, "Hello")).toBeGreaterThan(textIndex(before, DEFAULT_MATERIAL.name));
    const after = drawOrdered({ layerOrder: ["soilColor", "r", "surfaces", "criticalSurface", "slices", "center", "fosLabel", "t", "m"] });
    expect(textIndex(after, "Hello")).toBeLessThan(textIndex(after, DEFAULT_MATERIAL.name));
  });

  it("draws the model's layers above a paper annotation clipped to the plot area again, save/restore balanced", () => {
    const rec = drawOrdered({ layerOrder: ["t", "soilColor", "r", "surfaces", "criticalSurface", "slices", "center", "m", "fosLabel"] });
    expect(rec.depth()).toBe(0);
    const hello = textIndex(rec, "Hello");
    const fos = textIndex(rec, "1.234");
    expect(hello).toBeGreaterThanOrEqual(0);
    expect(fos).toBeGreaterThan(hello);
    // The FOS label (on top) after the table; the reference label after the FOS label.
    expect(fos).toBeGreaterThan(textIndex(rec, DEFAULT_MATERIAL.name));
    expect(textIndex(rec, "other program")).toBeGreaterThan(fos);
    // The text is drawn unclipped: a clip of the plot area is set again after it.
    const clipsAfterText = rec.calls.slice(rec.calls.findIndex((c) => c.name === "fillText" && c.args[0] === "Hello")).filter((c) => c.name === "clip");
    expect(clipsAfterText.length).toBeGreaterThan(0);
  });

  it("draws the slices over the center when they are moved above it", () => {
    const rec = drawOrdered({ layerOrder: ["soilColor", "r", "surfaces", "criticalSurface", "center", "slices", "fosLabel", "m", "t"] });
    const c = toC(CIRCLE.cx, CIRCLE.cy);
    const dot = rec.paths.findIndex((p) => p.kind === "fill" && p.segments[0].op === "arc" && close(pathPoints(p)[0], c));
    expect(dot).toBeGreaterThanOrEqual(0);
    expect(Math.min(...sliceStrokes(rec))).toBeGreaterThan(dot);
  });
});

describe("drawCanvas — display layer styles", () => {
  const styled = (layerStyles: ResultViewSettings["layerStyles"], over: Partial<ResultViewSettings> = {}, res = result()) =>
    draw({ mode: "result", result: res, resultViewSettings: rvs({ layerStyles, ...over }) });
  const c = toC(CIRCLE.cx, CIRCLE.cy);

  it("draws the FOS label in its font, size, color and decimals", () => {
    const rec = styled({ fosLabel: { fontSize: 18, fontFamily: "serif", bold: false, color: "#0066cc", decimals: 2 } }, { showFosLabel: true });
    expect(rec.findText("1.234")).toBeUndefined();
    const label = rec.findText("1.23")!;
    // 18 px is 1.5 times the default size: 15 pt on the paper, as the PDF prints it.
    expect(label.state.font).toBe(`${FOS_LABEL_FONT_PT * 1.5 * MM_PER_PT * PX_PER_MM}px serif`);
    expect(label.state.fillStyle).toBe("#0066cc");
    // offsets scale with the size
    expect(label.y).toBeCloseTo(c[1] - 1 * 1.5 * PX_PER_MM, 9);
    expect(rec.strokes("#0066cc").some((p) => close(pathPoints(p)[0], [c[0] + 2.8 * PX_PER_MM, c[1]]))).toBe(true);
    // absent: bold 10 pt in the sheet's sans-serif (Arial metrics, the PDF's font), three decimals
    expect(styled(undefined, { showFosLabel: true }).findText("1.234")!.state.font).toBe(
      `bold ${FOS_LABEL_FONT_PT * MM_PER_PT * PX_PER_MM}px ${SHEET_SANS_FAMILY}`,
    );
  });

  it("draws the critical surface, the center and the slices in their colors and widths, over the soil and the sheet alike", () => {
    const rec = styled(
      {
        criticalSurface: { color: "#cc0000", width: 3 },
        center: { color: "#00cc00", size: 6, radiusLines: false },
        slices: { color: "#0066cc", width: 2 },
      },
      { showCentreMarker: true, showSlices: true },
      result({ criticalSlices: [slice(8, 12), slice(12, 16)] }),
    );
    const arcs = rec.strokes().filter((p) => pathPoints(p).length > 20 && strokedAt(p, 3));
    expect(arcs.map((p) => p.state.strokeStyle)).toEqual(["#cc0000"]);
    const dot = rec.fills("#00cc00").find((p) => p.segments[0].op === "arc")!;
    expect(dot.segments[0]).toMatchObject({ op: "arc", r: expect.closeTo(stylePx(6), 9) });
    // no radius lines
    expect(rec.strokes().filter((p) => pathPoints(p).length === 2 && close(pathPoints(p)[0], c))).toHaveLength(0);
    const slices = rec.strokes().filter((p) => p.state.globalAlpha < 1 && pathPoints(p).length === 2);
    expect(slices.length).toBeGreaterThan(0);
    expect(new Set(slices.map((p) => p.state.strokeStyle))).toEqual(new Set(["#0066cc"]));
    expect(slices.every((p) => p.state.lineWidth >= stylePx(2) * 0.6 - 1e-9)).toBe(true);
  });

  it("draws the other surfaces with their width and opacity, and the soil colors with their opacity", () => {
    const two = surface({ fos: 1.6, cy: 16 });
    const rec = styled(
      { surfaces: { width: 2.5, opacity: 0.3 }, soilColor: { opacity: 0.4 } },
      { surfaceDisplay: "all" },
      result({ allSurfaces: [surface(), two] }),
    );
    // 2.5 px: 0.25 mm on the paper, as the PDF prints it.
    const other = rec.strokes().filter((p) => pathPoints(p).length > 20 && strokedAt(p, 2.5));
    expect(other).toHaveLength(1);
    expect(other[0].state.globalAlpha).toBe(0.3);
    const soil = rec.fills(DEFAULT_MATERIAL.color);
    expect(soil.length).toBeGreaterThan(0);
    expect(soil.every((p) => p.state.globalAlpha === 0.4)).toBe(true);
    // In the edit view the soil stays opaque.
    const edit = draw({ resultViewSettings: rvs({ layerStyles: { soilColor: { opacity: 0.4 } } }) });
    expect(edit.fills(DEFAULT_MATERIAL.color).every((p) => p.state.globalAlpha === 1)).toBe(true);
  });

  it("draws the custom surfaces and their labels in their color, width and label size", () => {
    const custom = surface({ fos: 1.5, cy: 17, entryPoint: [ENTRY_X + 1, 10] });
    const res = result({ customSurfaces: [{ kind: "circle", index: 0, surface: custom }] });
    const rec = styled({ customSurfaces: { color: "#6600cc", width: 2.5, fontSize: 16 } }, { showCustomSurfaces: true, showFosLabel: true }, res);
    expect(rec.strokes("#6600cc").some((p) => strokedAt(p, 2.5) && p.state.lineDash.length > 0)).toBe(true);
    const label = rec.findText("1.500")!;
    expect(label.state.fillStyle).toBe("#6600cc");
    // 16 px: 4/3 of the default size, as the PDF prints it.
    expect(label.state.font).toBe(`bold ${FOS_LABEL_FONT_PT * (16 / 12) * MM_PER_PT * PX_PER_MM}px ${SHEET_SANS_FAMILY}`);
  });
});
