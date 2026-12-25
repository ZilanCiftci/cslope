import { describe, expect, it } from "vitest";
import { dxfToGeometry, finishDrawing, parseDxf } from "./dxf";

/** Build DXF text from [code, value] pairs. */
const dxf = (pairs: (string | number)[][]) =>
  pairs.map(([c, v]) => `${c}\n${v}`).join("\n") + "\n";

const entities = (...body: (string | number)[][]) =>
  dxf([[0, "SECTION"], [2, "ENTITIES"], ...body, [0, "ENDSEC"], [0, "EOF"]]);

const withUnits = (units: number, ...body: (string | number)[][]) =>
  dxf([
    [0, "SECTION"], [2, "HEADER"], [9, "$INSUNITS"], [70, units], [0, "ENDSEC"],
    [0, "SECTION"], [2, "ENTITIES"], ...body, [0, "ENDSEC"], [0, "EOF"],
  ]);

const line = (layer: string, a: number[], b: number[]) => [
  [0, "LINE"], [8, layer], [10, a[0]], [20, a[1]], [11, b[0]], [21, b[1]],
];

const lw = (layer: string, closed: boolean, pts: number[][]) => [
  [0, "LWPOLYLINE"], [8, layer], [70, closed ? 1 : 0],
  ...pts.flatMap(([x, y]) => [[10, x], [20, y]]),
];

const polyline = (layer: string, flags: number, pts: (number | null)[][]) => [
  [0, "POLYLINE"], [8, layer], [66, 1], [70, flags],
  ...pts.flatMap(([x, y]) => [
    [0, "VERTEX"], [8, layer],
    ...(x === null ? [] : [[10, x]]),
    ...(y === null ? [] : [[20, y]]),
  ]),
  [0, "SEQEND"], [8, layer],
];

describe("parseDxf: old-style POLYLINE entities", () => {
  it("reads VERTEX entities up to SEQEND, closed by flag", () => {
    const d = parseDxf(
      entities(
        ...polyline("Outline", 1, [[0, 0], [10, 0], [10, 5]]),
        ...polyline("Layer", 0, [[0, 2], [10, 3]]),
      ),
    );
    expect(d.polylines).toEqual([
      { layer: "Outline", points: [[0, 0], [10, 0], [10, 5]], closed: true },
      { layer: "Layer", points: [[0, 2], [10, 3]], closed: false },
    ]);
    expect(d.skipped).toEqual({});
  });

  it("drops vertices without both coordinates", () => {
    const d = parseDxf(
      entities(...polyline("a", 0, [[0, 0], [5, null], [null, 7], [10, 1]])),
    );
    expect(d.polylines[0].points).toEqual([[0, 0], [10, 1]]);
  });

  it("closes a polyline drawn back to its start and drops repeated points", () => {
    const d = parseDxf(
      entities(...polyline("a", 0, [[0, 0], [0, 0], [4, 0], [4, 3], [0, 0]])),
    );
    expect(d.polylines[0]).toEqual({
      layer: "a",
      points: [[0, 0], [4, 0], [4, 3]],
      closed: true,
    });
  });

  it("ignores a polyline that ends up with fewer than two points", () => {
    const d = parseDxf(entities(...polyline("a", 0, [[1, 1], [1, 1]])));
    expect(d.polylines).toEqual([]);
  });
});

describe("parseDxf: LINE chaining", () => {
  it("chains lines drawn in any order and direction", () => {
    const d = parseDxf(
      entities(
        ...line("L", [10, 0], [20, 0]),
        // Reversed, attaches to the tail.
        ...line("L", [30, 0], [20, 0]),
        // Attaches to the head.
        ...line("L", [0, 0], [10, 0]),
        // Reversed, attaches to the new head.
        ...line("L", [0, 0], [-10, 0]),
      ),
    );
    expect(d.polylines).toEqual([
      { layer: "L", points: [[-10, 0], [0, 0], [10, 0], [20, 0], [30, 0]], closed: false },
    ]);
  });

  it("does not chain lines of different layers or that do not touch", () => {
    const d = parseDxf(
      entities(
        ...line("A", [0, 0], [1, 0]),
        ...line("B", [1, 0], [2, 0]),
        ...line("A", [5, 0], [6, 0]),
      ),
    );
    expect(d.polylines.map((p) => [p.layer, p.points])).toEqual([
      ["A", [[0, 0], [1, 0]]],
      ["B", [[1, 0], [2, 0]]],
      ["A", [[5, 0], [6, 0]]],
    ]);
  });

  it("a ring of lines becomes a closed polyline usable as the boundary", () => {
    const d = parseDxf(
      entities(
        ...line("P", [0, 0], [10, 0]),
        ...line("P", [10, 0], [10, 5]),
        ...line("P", [10, 5], [0, 5]),
        ...line("P", [0, 5], [0, 0]),
      ),
    );
    expect(d.polylines).toHaveLength(1);
    expect(d.polylines[0].closed).toBe(true);
    expect(dxfToGeometry(d).coordinates).toEqual([[0, 0], [10, 0], [10, 5], [0, 5]]);
  });

  it("drops lines with missing coordinates and uses layer 0 by default", () => {
    const d = parseDxf(
      entities(
        [0, "LINE"], [10, 0], [20, 0], [11, 1],
        [0, "LINE"], [10, 0], [20, 0], [11, 3], [21, 4],
      ),
    );
    expect(d.polylines).toEqual([
      { layer: "0", points: [[0, 0], [3, 4]], closed: false },
    ]);
  });
});

describe("parseDxf: units and sections", () => {
  it.each([
    [1, 0.0254, "inches"],
    [2, 0.3048, "feet"],
    [5, 0.01, "centimeters"],
    [7, 1000, "kilometers"],
  ])("$INSUNITS %i scales by %f (%s)", (units, scale, name) => {
    // 1000 drawing units across: large enough to be taken at face value.
    const d = parseDxf(withUnits(units, ...lw("a", false, [[0, 0], [1000, 0]])));
    expect(d.unitScale).toBe(scale);
    expect(d.unitNote).toBe(`Drawing units: ${name}, converted to meters.`);
    expect(d.polylines[0].points[1][0]).toBeCloseTo(1000 * scale, 9);
  });

  it("treats unknown or unitless $INSUNITS as metres without a note", () => {
    for (const units of [0, 3, 99]) {
      const d = parseDxf(withUnits(units, ...lw("a", false, [[0, 0], [2, 0]])));
      expect(d.unitScale).toBe(1);
      expect(d.unitNote).toBeUndefined();
    }
  });

  it("keeps the declared units for an empty drawing", () => {
    const d = parseDxf(withUnits(4));
    expect(d.polylines).toEqual([]);
    expect(d.unitScale).toBe(0.001);
    expect(d.unitNote).toMatch(/millimeters/);
  });

  it("a tiny drawing (under one unit) keeps its declared units", () => {
    const d = parseDxf(withUnits(2, ...lw("a", false, [[0, 0], [0.5, 0]])));
    expect(d.unitScale).toBe(0.3048);
  });

  it("reads entities only inside the ENTITIES section", () => {
    const text = dxf([
      [0, "SECTION"], [2, "BLOCKS"],
      ...lw("inblock", false, [[0, 0], [1, 1]]),
      [0, "ENDSEC"],
      [0, "SECTION"], [2, "ENTITIES"],
      ...lw("real", false, [[0, 0], [2, 2]]),
      [0, "SPLINE"], [8, "s"],
      [0, "INSERT"], [8, "i"],
      [0, "SPLINE"], [8, "s"],
      [0, "ENDSEC"], [0, "EOF"],
    ]);
    const d = parseDxf(text);
    expect(d.polylines.map((p) => p.layer)).toEqual(["real"]);
    expect(d.skipped).toEqual({ SPLINE: 2, INSERT: 1 });
  });

  it("accepts CR and CRLF line endings and padded codes", () => {
    const text = entities(...lw("a", false, [[0, 0], [3, 4]]))
      .split("\n")
      .map((l, i) => (i % 2 === 0 ? `  ${l}` : l))
      .join("\r");
    expect(parseDxf(text).polylines[0].points).toEqual([[0, 0], [3, 4]]);
    const crlf = entities(...lw("a", false, [[0, 0], [3, 4]])).replace(/\n/g, "\r\n");
    expect(parseDxf(crlf).polylines[0].points).toEqual([[0, 0], [3, 4]]);
  });
});

describe("dxfToGeometry", () => {
  const outline = lw("Outline", true, [[0, 0], [100, 0], [100, 50], [0, 50]]);

  it("picks the largest closed polyline as the boundary; smaller loops are lenses", () => {
    const g = dxfToGeometry(
      parseDxf(
        entities(
          ...lw("Lens", true, [[10, 10], [20, 10], [20, 20]]),
          ...outline,
        ),
      ),
    );
    expect(g.coordinates).toEqual([[0, 0], [100, 0], [100, 50], [0, 50]]);
    expect(g.materialBoundaries).toEqual([[[10, 10], [20, 10], [20, 20], [10, 10]]]);
  });

  it("ignores a closed polyline with fewer than three points for the boundary", () => {
    const d = parseDxf(entities(...lw("x", true, [[0, 0], [1, 1]])));
    expect(() => dxfToGeometry(d)).toThrow(/no closed polyline/);
  });

  it.each(["Water", "PIEZO_1", "gw", "GW-2", "Grundvatten", "vatten", "wt", "my wt"])(
    "layer %s is a water line",
    (layer) => {
      const g = dxfToGeometry(
        parseDxf(entities(...outline, ...lw(layer, false, [[50, 30], [0, 25], [100, 35]]))),
      );
      expect(g.waterLines).toEqual([[[0, 25], [50, 30], [100, 35]]]);
      expect(g.materialBoundaries).toEqual([]);
    },
  );

  it.each(["gwt", "growth", "Clay", "wtx"])("layer %s is a material boundary", (layer) => {
    const g = dxfToGeometry(
      parseDxf(entities(...outline, ...lw(layer, false, [[0, 25], [100, 35]]))),
    );
    expect(g.waterLines).toEqual([]);
    expect(g.materialBoundaries).toEqual([[[0, 25], [100, 35]]]);
  });

  it("a closed loop on a water layer is a lens, not a water line", () => {
    const g = dxfToGeometry(
      parseDxf(entities(...outline, ...lw("water", true, [[10, 10], [20, 10], [20, 20]]))),
    );
    expect(g.waterLines).toEqual([]);
    expect(g.materialBoundaries).toHaveLength(1);
  });
});

// Issue #285: an LWPOLYLINE vertex with an unreadable number was kept as NaN
// (or as Infinity) in the imported geometry.
describe("parseDxf: coordinates that are not finite numbers", () => {
  const frame = lw("Outline", true, [[-10, 0], [110, 0], [110, 40], [-10, 40]]);
  const across = lw("Layer", false, [[-10, 10], [110, 10]]);
  const allFinite = (lines: number[][][]) => lines.flat(2).every(Number.isFinite);

  it.each(["abc", "", "1e999", "-1e999", "NaN"])("skips an LWPOLYLINE vertex whose x is %j", (bad) => {
    const d = parseDxf(
      entities(...frame, ...across, [0, "LWPOLYLINE"], [8, "Layer"], [70, 0], [10, 0], [20, 10], [10, bad], [20, 10], [10, 110], [20, 20]),
    );
    const g = dxfToGeometry(d);
    expect(g.materialBoundaries).toEqual([[[-10, 10], [110, 10]], [[0, 10], [110, 20]]]);
    expect(allFinite([g.coordinates, ...g.materialBoundaries, ...g.waterLines])).toBe(true);
    expect(d.skippedVertices).toBe(1);
    expect(d.skippedLines ?? 0).toBe(0);
  });

  it.each(["abc", "", "1e999"])("skips an LWPOLYLINE vertex whose y is %j, in the outline too", (bad) => {
    const d = parseDxf(
      entities([0, "LWPOLYLINE"], [8, "Outline"], [70, 1], [10, -10], [20, 0], [10, 110], [20, 0], [10, 110], [20, 40], [10, 50], [20, bad], [10, -10], [20, 40]),
    );
    expect(dxfToGeometry(d).coordinates).toEqual([[-10, 0], [110, 0], [110, 40], [-10, 40]]);
    expect(d.skippedVertices).toBe(1);
  });

  it("counts the POLYLINE vertices and the LINEs it leaves out", () => {
    const d = parseDxf(
      entities(
        ...frame,
        ...polyline("a", 0, [[0, 5], [50, null], [100, 6]]),
        [0, "LINE"], [8, "b"], [10, 0], [20, 20], [11, "1e999"], [21, 20],
        [0, "LINE"], [8, "b"], [10, 0], [20, 30], [11, 100], [21, 30],
      ),
    );
    expect(d.polylines.find((p) => p.layer === "a")!.points).toEqual([[0, 5], [100, 6]]);
    expect(d.polylines.filter((p) => p.layer === "b").map((p) => p.points)).toEqual([[[0, 30], [100, 30]]]);
    expect(d.skippedVertices).toBe(1);
    expect(d.skippedLines).toBe(1);
  });

  // The lens would otherwise become the model.
  it.each([
    ["closed by its flag, left with two points", [[0, "LWPOLYLINE"], [8, "Edge"], [70, 1], [10, 0], [20, 0], [10, "x"], [20, 0], [10, 100], [20, "y"], [10, 0], [20, 40]]],
    ["drawn back to its start, which is lost", [...lw("Edge", false, [[0, 0], [100, 0], [100, 40], [0, 40]]), [10, "x"], [20, 0]]],
    ["drawn as lines, one of them lost", [...line("Edge", [0, 0], [100, 0]), ...line("Edge", [100, 0], [100, 40]), ...line("Edge", [100, 40], [0, 40]), [0, "LINE"], [8, "Edge"], [10, 0], [20, 40], [11, "x"], [21, 0]]],
  ])("stops when the outline is lost: %s", (_, outline) => {
    const lens = lw("Lens", true, [[20, 5], [30, 5], [30, 8], [20, 8]]);
    expect(() => dxfToGeometry(parseDxf(entities(...outline, ...lens)))).toThrow(
      'A line on layer "Edge", which may be the model boundary, has coordinates that could not be read.',
    );
    expect(() => dxfToGeometry(parseDxf(entities(...outline)))).toThrow(/layer "Edge"/);
  });

  it("counts a coordinate that leaves the range of numbers in the conversion to meters", () => {
    const d = parseDxf(withUnits(7, ...frame, ...lw("Layer", false, [[-10, 10], [1e306, 10], [110, 12]])));
    expect(d.skippedVertices).toBe(1);
    expect(d.skippedLayers).toEqual(["Layer"]);
    expect(d.polylines.find((p) => p.layer === "Layer")!.points).toHaveLength(2);
  });

  it("a drawing without such values has none skipped", () => {
    const d = parseDxf(entities(...frame, ...across));
    expect(d.skippedVertices ?? 0).toBe(0);
    expect(d.skippedLines ?? 0).toBe(0);
  });

  // The DWG reader's drawing arrives as JSON, where a number that is not
  // finite is null (and null × 1 is 0 in JavaScript).
  it("finishDrawing skips points and lines that are not finite numbers (a DWG reader's null)", () => {
    const nothing = null as unknown as number;
    const d = finishDrawing({
      polylines: [
        { layer: "Outline", points: [[-10, 0], [110, 0], [110, 40], [nothing, 40], [-10, 40]], closed: true },
        { layer: "Layer", points: [[-10, 10], [50, Number.NaN], [110, 12], [Number.POSITIVE_INFINITY, 12]], closed: false },
      ],
      segments: [
        { layer: "b", a: [0, 20], b: [nothing, 20] },
        { layer: "b", a: [0, 30], b: [100, 30] },
      ],
      skipped: {},
      insunits: 6,
    });
    expect(d.polylines.map((p) => p.points)).toEqual([
      [[-10, 0], [110, 0], [110, 40], [-10, 40]],
      [[-10, 10], [110, 12]],
      [[0, 30], [100, 30]],
    ]);
    expect(d.skippedVertices).toBe(3);
    expect(d.skippedLines).toBe(1);
  });
});
