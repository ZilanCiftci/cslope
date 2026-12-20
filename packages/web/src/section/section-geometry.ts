/**
 * What the section drawing draws, in model coordinates (m): the layers as
 * polygons (the outline clipped to each layer's band), the fill (the
 * excavation's road, the embankment), the water line (cut at the ground),
 * the critical surface and the slices from the result, and the ticks of
 * the axes. Pure TypeScript.
 */
import type { SliceData } from "@cslope/engine";
import type { Layer } from "../templates/common";
import { embankmentExterior, embankmentGeometry, type EmbankmentParams } from "../templates/embankment";
import { exteriorOf, geometry, levelBoundaries, type ExcavationParams } from "../templates/excavation";

export type Point = [number, number];

/** The part of a polygon with y between `lo` and `hi` (Sutherland–Hodgman against two half-planes). */
export function clipBand(poly: Point[], lo: number, hi: number): Point[] {
  const clip = (pts: Point[], inside: (p: Point) => boolean, y: number): Point[] => {
    const out: Point[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const ia = inside(a);
      const ib = inside(b);
      if (ia) out.push(a);
      if (ia !== ib) {
        const t = (y - a[1]) / (b[1] - a[1]);
        out.push([a[0] + t * (b[0] - a[0]), y]);
      }
    }
    return out;
  };
  return clip(
    clip(poly, (p) => p[1] <= hi, hi),
    (p) => p[1] >= lo,
    lo,
  );
}

/**
 * The water line: the level, cut at the ground where the ground is lower
 * (the template's water has no free water), from the model's left edge to
 * its right; empty below the model's base.
 */
export function waterLine(exterior: Point[], level: number): Point[] {
  const ys = exterior.map((p) => p[1]);
  if (level <= Math.min(...ys)) return [];
  const xs = [...new Set(exterior.map((p) => p[0]))].sort((a, b) => a - b);
  const out: Point[] = [];
  xs.forEach((x, i) => {
    const y = groundAt(exterior, x) ?? level;
    if (i > 0) {
      // Where the ground crosses the level between two vertices.
      const x0 = xs[i - 1];
      const y0 = groundAt(exterior, x0) ?? level;
      if ((y0 - level) * (y - level) < 0) out.push([x0 + ((level - y0) * (x - x0)) / (y - y0), level]);
    }
    out.push([x, Math.min(level, y)]);
  });
  return out;
}

/**
 * The water of a level: the line cut at the ground, or with `ponded` the
 * level across the model and the area between the ground and the level
 * (null where the ground is everywhere above the level).
 */
export function waterOf(exterior: Point[], level: number | null, ponded: boolean, lowestGround: number): { water: Point[]; pond: Point[] | null } {
  if (level === null) return { water: [], pond: null };
  const cut = waterLine(exterior, level);
  if (!ponded || level <= lowestGround || !cut.length) return { water: cut, pond: null };
  const left = cut[0][0];
  const right = cut[cut.length - 1][0];
  return {
    water: [
      [left, level],
      [right, level],
    ],
    pond: [...cut, [right, level], [left, level]],
  };
}

/** The height of a polyline (left to right) at x. */
export function lineAt(line: Point[], x: number): number | null {
  for (let i = 1; i < line.length; i++) {
    const [x1, y1] = line[i - 1];
    const [x2, y2] = line[i];
    if (x >= x1 && x <= x2) return x2 === x1 ? y1 : y1 + ((x - x1) * (y2 - y1)) / (x2 - x1);
  }
  return null;
}

/** What the drawing draws of a template's section. */
export interface SectionShapes {
  exterior: Point[];
  /** One polygon per layer, from the top down. */
  layers: Point[][];
  /** The lines between materials: the layer levels and the fill's foot on the ground. */
  boundaries: [Point, Point][];
  /** The fill above the ground (the road, the embankment). */
  fill: Point[] | null;
  /** The water line: cut at the ground, or level across the model under ponded water. */
  water: Point[];
  /** Ponded water: the area above the ground up to the level; null when there is none. */
  pond: Point[] | null;
  /** The distributed loads: the span of each, the ground it stands on and q (kPa). */
  loads: { x1: number; x2: number; y: number; q: number }[];
  /** The model's extent. */
  extent: { left: number; right: number; base: number; top: number };
  /**
   * The part the drawing shows at least across (`x0` to `x1`), and the
   * margin it adds around that and the critical surface.
   */
  focus: { x0: number; x1: number; margin: number };
}

/** Each layer's band of the outline, from the top down (the last one's down to the base). */
function layerBands(exterior: Point[], layers: Layer[], ground: number, base: number): Point[][] {
  const out: Point[][] = [];
  let top = ground;
  layers.forEach((layer, i) => {
    const bottom = i === layers.length - 1 ? base : layer.bottomLevel;
    out.push(clipBand(exterior, bottom, top));
    top = layer.bottomLevel;
  });
  return out;
}

/** The shapes of an excavation whose geometry fields are valid (the materials may be empty). */
export function excavationShapes(params: ExcavationParams): SectionShapes {
  const g = geometry(params);
  const exterior = exteriorOf(params, g);
  const r = g.road;
  const fill: Point[] | null = r && [
    [r.farToe, g.ground],
    [r.topLeft, r.top],
    [r.topRight, r.top],
    [r.nearToe, g.ground],
  ];
  const boundaries = levelBoundaries(params, g);
  if (r) boundaries.push([
    [r.farToe, g.ground],
    [r.nearToe, g.ground],
  ]);
  const q = params.road?.trafficLoad;
  const H = params.excavationDepth;
  const loads: SectionShapes["loads"] = [];
  if (r && q) loads.push({ x1: r.topLeft, x2: r.topRight, y: r.top, q });
  const l = params.load;
  if (l && l.q > 0) {
    const x1 = -(l.distance + l.width);
    const x2 = -l.distance;
    // On the highest ground under it (the road's top where it reaches the road).
    const y = Math.max(...[x1, (x1 + x2) / 2, x2].map((x) => groundAt(exterior, x) ?? g.ground));
    loads.push({ x1, x2, y, q: l.q });
  }
  return {
    exterior,
    layers: layerBands(exterior, params.layers, g.ground, g.base),
    boundaries,
    fill,
    ...waterOf(exterior, params.waterLevel, params.ponded === true, g.bottom),
    loads,
    extent: { left: g.left, right: g.right, base: g.base, top: r ? r.top : g.ground },
    // The whole trench, with its opposite crest.
    focus: { x0: Math.min(r?.farToe ?? 0, l ? -(l.distance + l.width) : 0, -2 * H), x1: Math.max(g.toeX + 2 * H, g.trench ? g.trench.farCrest : 0), margin: H },
  };
}

/** The shapes of an embankment whose geometry fields are valid. */
export function embankmentShapes(params: EmbankmentParams): SectionShapes {
  const g = embankmentGeometry(params);
  const exterior = embankmentExterior(g);
  const h = params.embankmentHeight;
  return {
    exterior,
    layers: layerBands(exterior, params.layers, g.ground, g.base),
    boundaries: [
      ...g.levels.map((level): [Point, Point] => [
        [g.left, level],
        [g.right, level],
      ]),
      [
        [g.farToe, g.ground],
        [g.toeX, g.ground],
      ],
    ],
    fill: [
      [g.farToe, g.ground],
      [g.crestLeft, g.crest],
      [0, g.crest],
      [g.toeX, g.ground],
    ],
    ...waterOf(exterior, params.waterLevel, params.ponded === true, g.ground),
    loads: params.crestLoad ? [{ x1: g.crestLeft, x2: 0, y: g.crest, q: params.crestLoad }] : [],
    extent: { left: g.left, right: g.right, base: g.base, top: g.crest },
    focus: { x0: g.farToe, x1: g.toeX + 2 * h, margin: h },
  };
}

/** The base of a slice at x, from its middle and its base angle (the slope slides to the right). */
const baseAt = (s: SliceData, x: number) => s.yBottom - Math.tan(s.alpha) * (x - s.x);

/** The critical surface from its slices: the base of each, left to right. */
export function surfaceLine(slices: SliceData[]): Point[] {
  if (!slices.length) return [];
  const pts: Point[] = slices.map((s) => [s.xLeft, baseAt(s, s.xLeft)]);
  const last = slices[slices.length - 1];
  pts.push([last.xRight, baseAt(last, last.xRight)]);
  return pts;
}

/** The ground surface's height at x: the top of the outline (the highest crossing of a vertical line). */
export function groundAt(exterior: Point[], x: number): number | null {
  let best: number | null = null;
  for (let i = 0; i < exterior.length; i++) {
    const [x1, y1] = exterior[i];
    const [x2, y2] = exterior[(i + 1) % exterior.length];
    if (x1 === x2 || x < Math.min(x1, x2) || x > Math.max(x1, x2)) continue;
    const y = y1 + ((x - x1) * (y2 - y1)) / (x2 - x1);
    if (best === null || y > best) best = y;
  }
  return best;
}

/** The slices' sides, from the base to the ground (the inner ones). */
export function sliceSides(slices: SliceData[], exterior: Point[]): [Point, Point][] {
  return slices.slice(1).map((s) => {
    const base = baseAt(s, s.xLeft);
    const top = groundAt(exterior, s.xLeft) ?? s.yTop;
    return [
      [s.xLeft, base],
      [s.xLeft, top],
    ];
  });
}

/** Round tick values from `lo` to `hi`, about `count` of them. */
export function ticks(lo: number, hi: number, count = 6): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  // The round step whose number of ticks is nearest to `count`.
  const step = [1, 2, 5, 10].map((m) => m * mag).reduce((a, b) => (Math.abs(span / b - count) < Math.abs(span / a - count) ? b : a));
  const out: number[] = [];
  for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + 1e-9; k++) out.push(Number((k * step).toPrecision(12)) + 0);
  return out;
}

/**
 * The part of the model the drawing shows: across, the slope, the fill and
 * the critical surface with some ground around them, not the whole width the
 * search needs (which would make the slope small, on a phone tiny); down,
 * always the whole depth to the model's firm base (the last layer's bottom),
 * so that the drawing does not change its scale when the result comes.
 */
export function viewOf(s: Pick<SectionShapes, "extent" | "focus">, surface: Point[] | null): { x0: number; x1: number; y0: number; y1: number } {
  const xs = surface?.map((p) => p[0]) ?? [];
  const { extent: e, focus: f } = s;
  const x0 = Math.max(e.left, Math.min(f.x0, ...xs) - f.margin);
  const x1 = Math.min(e.right, Math.max(f.x1, ...xs) + f.margin);
  return { x0, x1, y0: e.base, y1: e.top };
}

/**
 * A view that fits a plot of `width` by at most `maxHeight` (px): when the
 * whole depth would be taller than that, the scale follows the height and
 * the view shows more ground across (around its middle, within the model),
 * so that a deep model does not make the drawing tall and push F out of view.
 * Returns the view and its scale (px per m).
 */
export function fitView(view: { x0: number; x1: number; y0: number; y1: number }, extent: SectionShapes["extent"], width: number, maxHeight: number) {
  const byWidth = width / (view.x1 - view.x0);
  const byHeight = maxHeight / (view.y1 - view.y0);
  if (byHeight >= byWidth) return { view, scale: byWidth };
  const span = Math.min(width / byHeight, extent.right - extent.left);
  let x0 = (view.x0 + view.x1) / 2 - span / 2;
  x0 = Math.min(Math.max(x0, extent.left), extent.right - span);
  const x1 = x0 + span;
  return { view: { ...view, x0, x1 }, scale: Math.min(width / span, byHeight) };
}
