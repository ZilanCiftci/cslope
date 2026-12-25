/**
 * Geometry operations through the facade: degenerate inputs and property
 * checks (area is conserved by every split, lenses become holes). The
 * internal functions (polylineYAtX, clipLineToSurface, keyholeRing,
 * materialLayerTopAt, the detailed split) are tested in Rust:
 * packages/engine-rs/crates/cslope-engine/tests/geometry_ops.rs.
 */
import { describe, it, expect } from "vitest";
import { lineSegmentIntersection, getSurfaceLine, polygonizeRegions } from "./geometry-ops";
import { calculatePolygonArea, isPointInPolygon } from "../math/polygon";
import { rng, uniform } from "./property-helpers";

const ringArea = (r: [number, number][]) => calculatePolygonArea(r.map((p) => p[0]), r.map((p) => p[1]));
const BOX: [number, number][] = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];

describe("line and polyline helpers", () => {
  it("segment intersection: crossing, touching ends, parallel, apart", () => {
    expect(lineSegmentIntersection(0, 0, 2, 2, 0, 2, 2, 0)).toEqual([1, 1]);
    expect(lineSegmentIntersection(0, 0, 1, 0, 1, 0, 1, 1)).toEqual([1, 0]);
    expect(lineSegmentIntersection(0, 0, 1, 0, 0, 1, 1, 1)).toBeNull();
    expect(lineSegmentIntersection(0, 0, 1, 0, 2, -1, 2, 1)).toBeNull();
  });

  it("surface line: needs 3 vertices; vertical faces and the top of the polygon", () => {
    expect(() => getSurfaceLine([0, 1], [0, 1])).toThrow(/at least 3/);
    const s = getSurfaceLine([0, 0, 5, 5, 10, 10, 0], [-5, 4, 4, 0, 0, -5, -5]);
    expect(s.x).toEqual([0, 5, 5, 10]);
    expect(s.y).toEqual([4, 4, 0, 0]);
    // Clockwise input gives the same surface.
    const cw = getSurfaceLine([0, 10, 10, 5, 5, 0], [-5, -5, 0, 0, 4, 4]);
    expect(cw).toEqual(s);
  });
});

describe("splitting polygons", () => {
  const px = BOX.map((p) => p[0]);
  const py = BOX.map((p) => p[1]);
  const inRing = (x: number, y: number, r: [number, number][]) => isPointInPolygon(x, y, r.map((p) => p[0]), r.map((p) => p[1]));
  /** Area of a region: outer − holes. */
  const faceArea = (f: ReturnType<typeof polygonizeRegions>[number]) =>
    ringArea(f.outer) - f.holes.reduce((a, h) => a + ringArea(h), 0);

  it("a line that misses and a single point leave the polygon whole", () => {
    expect(polygonizeRegions(px, py, [[[20, 0], [30, 0]]])).toHaveLength(1);
    expect(polygonizeRegions(px, py, [[[5, 5]]])).toHaveLength(1);
  });

  it("an open polygon is closed; the pieces add up", () => {
    const faces = polygonizeRegions([0, 10, 10, 0], [0, 0, 10, 10], [[[-1, 4], [11, 6]]]);
    expect(faces).toHaveLength(2);
    expect(faces.reduce((s, f) => s + faceArea(f), 0)).toBeCloseTo(100, 9);
  });

  it("a closed boundary inside (a lens) gives a lens and a piece with a hole", () => {
    const faces = polygonizeRegions(px, py, [[[3, 3], [7, 3], [7, 6], [3, 6], [3, 3]]]);
    expect(faces).toHaveLength(2);
    const areas = faces.map(faceArea).sort((a, b) => a - b);
    expect(areas[0]).toBeCloseTo(12, 9);
    expect(areas[1]).toBeCloseTo(88, 9);
    const outer = faces.find((f) => Math.abs(faceArea(f) - 88) < 1e-6)!;
    const inside = (x: number, y: number) => inRing(x, y, outer.outer) && !outer.holes.some((h) => inRing(x, y, h));
    expect(inside(5, 4.5)).toBe(false);
    expect(inside(1, 1)).toBe(true);
  });

  it("property: random polylines across random convex polygons conserve the area", () => {
    const r = rng(77);
    for (let i = 0; i < 40; i++) {
      const n = 3 + Math.floor(r() * 6);
      const ang = Array.from({ length: n }, () => r() * 2 * Math.PI).sort((a, b) => a - b);
      const rad = uniform(r, 5, 20);
      const px = ang.map((a) => rad * Math.cos(a));
      const py = ang.map((a) => rad * Math.sin(a));
      const k = 2 + Math.floor(r() * 3);
      const lx = Array.from({ length: k }, (_, j) => -30 + (60 * j) / (k - 1));
      const line = lx.map((x): [number, number] => [x, uniform(r, -rad, rad)]);
      const total = polygonizeRegions(px, py, [line]).reduce((s, f) => s + faceArea(f), 0);
      expect(total, `case ${i}`).toBeCloseTo(calculatePolygonArea(px, py), 6);
    }
  });
});

describe("regions cut by all boundaries", () => {
  it("degenerate inputs: no usable lines", () => {
    const whole = polygonizeRegions([0, 10, 10, 0], [0, 0, 10, 10], [[[1, 1]]]);
    expect(whole).toHaveLength(1);
    expect(whole[0].outer).toHaveLength(5);
  });

  it("property: faces (outer − holes) add up to the slope for random layered boundaries and lenses", () => {
    const r = rng(78);
    const slope: [number, number][] = [[0, -10], [0, 10], [10, 10], [25, 0], [40, 0], [40, -10]];
    const px = slope.map((p) => p[0]);
    const py = slope.map((p) => p[1]);
    const total = calculatePolygonArea(px, py);
    for (let i = 0; i < 25; i++) {
      const lines: [number, number][][] = [];
      const nLayers = 1 + Math.floor(r() * 3);
      for (let k = 0; k < nLayers; k++) {
        const y0 = uniform(r, -9, 8);
        lines.push([[-1, y0], [20, y0 + uniform(r, -3, 3)], [41, y0 + uniform(r, -4, 2)]]);
      }
      if (r() < 0.6) {
        const cx = uniform(r, 5, 35);
        const cy = uniform(r, -8, -3);
        const w = uniform(r, 1, 4);
        const h = uniform(r, 0.5, 1.5);
        lines.push([[cx - w, cy - h], [cx + w, cy - h], [cx + w, cy + h], [cx - w, cy + h], [cx - w, cy - h]]);
      }
      const faces = polygonizeRegions(px, py, lines);
      const sum = faces.reduce((s, f) => s + ringArea(f.outer) - f.holes.reduce((a, h) => a + ringArea(h), 0), 0);
      expect(sum, `case ${i}`).toBeCloseTo(total, 6);
    }
  });
});
