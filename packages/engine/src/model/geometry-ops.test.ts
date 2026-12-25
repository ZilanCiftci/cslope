/**
 * Tests for geometry operations (materialLayerTopAt, an internal function,
 * is tested in Rust: packages/engine-rs/crates/cslope-engine/tests/geometry_ops.rs).
 */

import { describe, it, expect } from "vitest";
import {
  getSurfaceLine,
  polygonizeRegions,
  lineSegmentIntersection,
} from "./geometry-ops";
import { calculatePolygonArea } from "../math/index";

// ── lineSegmentIntersection ───────────────────────────────────────

describe("lineSegmentIntersection", () => {
  it("finds intersection of crossing segments", () => {
    // (0,0)→(10,10) and (0,10)→(10,0) cross at (5,5)
    const pt = lineSegmentIntersection(0, 0, 10, 10, 0, 10, 10, 0);
    expect(pt).not.toBeNull();
    expect(pt![0]).toBeCloseTo(5, 6);
    expect(pt![1]).toBeCloseTo(5, 6);
  });

  it("returns null for parallel segments", () => {
    const pt = lineSegmentIntersection(0, 0, 10, 0, 0, 5, 10, 5);
    expect(pt).toBeNull();
  });

  it("returns null for non-intersecting segments", () => {
    // (0,0)→(1,0) and (5,5)→(10,5)
    const pt = lineSegmentIntersection(0, 0, 1, 0, 5, 5, 10, 5);
    expect(pt).toBeNull();
  });

  it("finds intersection at endpoint", () => {
    // (0,0)→(5,0) and (5,0)→(5,5)
    const pt = lineSegmentIntersection(0, 0, 5, 0, 5, 0, 5, 5);
    expect(pt).not.toBeNull();
    expect(pt![0]).toBeCloseTo(5, 6);
    expect(pt![1]).toBeCloseTo(0, 6);
  });
});

// ── getSurfaceLine ────────────────────────────────────────────────

describe("getSurfaceLine", () => {
  it("extracts surface of a rectangle", () => {
    // Rectangle: (0,0), (10,0), (10,-10), (0,-10), (0,0)
    // expected: x=[0, 10], y=[0, 0]
    const px = [0, 10, 10, 0, 0];
    const py = [0, 0, -10, -10, 0];
    const sl = getSurfaceLine(px, py);
    expect(sl.x).toEqual([0, 10]);
    expect(sl.y).toEqual([0, 0]);
  });

  it("extracts surface of a slope polygon", () => {
    // Slope: (0,0), (5,0), (25,-10), (30,-10), (30,-15), (0,-15), (0,0)
    // expected: x=[0, 5, 25, 30], y=[0, 0, -10, -10]
    const px = [0, 5, 25, 30, 30, 0, 0];
    const py = [0, 0, -10, -10, -15, -15, 0];
    const sl = getSurfaceLine(px, py);
    expect(sl.x).toEqual([0, 5, 25, 30]);
    expect(sl.y).toEqual([0, 0, -10, -10]);
  });

  it("extracts surface of the test slope", () => {
    // (0,0), (20,0), (40,-10), (50,-10), (50,-15), (0,-15), (0,0)
    // expected: x=[0, 20, 40, 50], y=[0, 0, -10, -10]
    const px = [0, 20, 40, 50, 50, 0, 0];
    const py = [0, 0, -10, -10, -15, -15, 0];
    const sl = getSurfaceLine(px, py);
    expect(sl.x).toEqual([0, 20, 40, 50]);
    expect(sl.y).toEqual([0, 0, -10, -10]);
  });

  it("handles a triangle", () => {
    const px = [0, 10, 5, 0];
    const py = [0, 0, -8, 0];
    const sl = getSurfaceLine(px, py);
    expect(sl.x).toEqual([0, 10]);
    expect(sl.y).toEqual([0, 0]);
  });

  it("throws for < 3 vertices", () => {
    expect(() => getSurfaceLine([0, 1], [0, 1])).toThrow();
  });
});

// ── polygonizeRegions ─────────────────────────────────────────────

/** Areas of the regions of the polygon cut by horizontal lines at `levels`, smallest first. */
function layerAreas(px: number[], py: number[], levels: number[]): number[] {
  const lines = levels.map((y): [number, number][] => [[0, y], [Math.max(...px), y]]);
  return polygonizeRegions(px, py, lines)
    .map((f) => Math.abs(calculatePolygonArea(f.outer.map((p) => p[0]), f.outer.map((p) => p[1]))))
    .sort((a, b) => a - b);
}

describe("polygonizeRegions", () => {
  it("splits a rectangle horizontally into two equal pieces", () => {
    // Rectangle: (0,0), (10,0), (10,-10), (0,-10), (0,0)
    // Cut at y=-5
    const areas = layerAreas([0, 10, 10, 0, 0], [0, 0, -10, -10, 0], [-5]);

    expect(areas.length).toBe(2);

    // Both pieces should have area ~50
    expect(areas[0]).toBeCloseTo(50, 1);
    expect(areas[1]).toBeCloseTo(50, 1);

    // Total area should equal original
    expect(areas[0] + areas[1]).toBeCloseTo(100, 1);
  });

  it("splits the slope polygon horizontally", () => {
    // Slope: (0,0), (20,0), (40,-10), (50,-10), (50,-15), (0,-15), (0,0)
    // Cut at y=-5
    const px = [0, 20, 40, 50, 50, 0, 0];
    const py = [0, 0, -10, -10, -15, -15, 0];
    const areas = layerAreas(px, py, [-5]);

    expect(areas.length).toBe(2);

    // Original area
    const origArea = Math.abs(calculatePolygonArea(px, py));
    expect(areas[0] + areas[1]).toBeCloseTo(origArea, 1);

    // Upper piece: trapezoid (0,0)→(20,0)→(30,-5)→(0,-5)
    // Area = 0.5 * (20 + 30) * 5 = 125
    expect(areas[0]).toBeCloseTo(125, 0);
    expect(areas[1]).toBeCloseTo(origArea - 125, 0);
  });

  it("returns original polygon if line does not intersect", () => {
    // Line above polygon
    expect(layerAreas([0, 10, 10, 0, 0], [0, 0, -10, -10, 0], [5]).length).toBe(1);
  });

  it("two boundaries give 3 material layers", () => {
    const areas = layerAreas([0, 10, 10, 0, 0], [0, 0, -15, -15, 0], [-5, -10]);
    expect(areas.length).toBe(3);

    // Each layer should have area 50
    for (const a of areas) {
      expect(a).toBeCloseTo(50, 0);
    }
  });
});
